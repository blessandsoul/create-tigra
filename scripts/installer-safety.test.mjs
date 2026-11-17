import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import test from 'node:test';
import { createFixture, runScaffold } from './scaffold-fixture.mjs';
import { installModule } from '../lib/installer-transaction.js';

async function scratch(t) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, 'tigra-installer-'));
  t.after(async () => {
    const location = relative(parent, await realpath(root));
    assert.ok(location.startsWith('tigra-installer-') && !location.includes(sep));
    await rm(root, { recursive: true });
  });
  return root;
}

test('an incompatible email integration leaves source and module files unchanged', async (t) => {
  const root = await scratch(t);
  assert.equal((await createFixture(root, 'fixture', false, false, false)).code, 0);
  const app = join(root, 'fixture');
  const service = join(app, 'server/src/modules/auth/auth.service.ts');
  const routes = join(app, 'server/src/modules/auth/auth.routes.ts');
  const originalRoutes = await readFile(routes);
  const customized = (await readFile(service, 'utf8'))
    .replace('  if (requiresVerification) {', '  if (Boolean(requiresVerification)) {');
  await writeFile(service, customized);

  const result = await runScaffold(app, ['add', 'email-verification']);
  assert.notEqual(result.code, 0);
  assert.ok((await readFile(routes)).equals(originalRoutes), 'auth routes changed after incompatible preflight');
  assert.equal(await readFile(service, 'utf8'), customized);
  await assert.rejects(access(join(app, 'server/src/modules/auth/verification.service.ts')), { code: 'ENOENT' });
});

test('rejects a linked scaffold destination before generation', async (t) => {
  const root = await scratch(t);
  const existing = join(root, 'existing');
  await mkdir(existing);
  await symlink(existing, join(root, 'fixture'), process.platform === 'win32' ? 'junction' : 'dir');
  const result = await createFixture(root, 'fixture', false, false, false);
  assert.notEqual(result.code, 0);
  assert.match(result.output, /unsafe project path/i);
  await assert.rejects(access(join(existing, 'server')), { code: 'ENOENT' });
});

test('linked module inputs are rejected without edits', async (t) => {
  const root = await scratch(t);
  const app = join(root, 'app');
  const files = join(root, 'fixture-files');
  await mkdir(app);
  await mkdir(files);
  await writeFile(join(files, 'note.txt'), 'sample text');
  await symlink(files, join(app, 'files'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(installModule(app, async ({ read }) => {
    await read('files/note.txt');
    return new Map([['other.txt', 'never written']]);
  }), /unsafe project path/i);
  assert.equal(await readFile(join(files, 'note.txt'), 'utf8'), 'sample text');
  await assert.rejects(access(join(app, 'other.txt')), { code: 'ENOENT' });
});

test('preserves a complete email install and rejects a partial one', async (t) => {
  const root = await scratch(t);
  assert.equal((await createFixture(root, 'fixture', true, false, false)).code, 0);
  const app = join(root, 'fixture');
  const service = join(app, 'server/src/modules/auth/verification.service.ts');
  const snapshot = await readFile(service);
  const repeat = await runScaffold(app, ['add', 'email-verification']);
  assert.equal(repeat.code, 0, repeat.output);
  assert.deepEqual(await readFile(service), snapshot);
  const job = join(app, 'server/src/jobs/index.ts');
  const contents = (await readFile(job, 'utf8')).replace('startEmailVerificationJob(app);', '');
  await writeFile(job, contents);
  const incomplete = await runScaffold(app, ['add', 'email-verification']);
  assert.notEqual(incomplete.code, 0);
  assert.match(incomplete.output, /installation is incomplete/i);
  assert.equal(await readFile(job, 'utf8'), contents);
});

/** Stop a real child immediately after its first complete publication. The
 * fixture wraps only rename and keeps the production transaction and disk state. */
async function stopInstallerAfterFirstWrite(root, after = 'first.txt') {
  const code = `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { basename } from 'node:path';
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      await rename(from, to);
      if (basename(to) === ${JSON.stringify(after)}) {
        console.log('publication complete');
        await new Promise(() => setInterval(() => {}, 500));
      }
    };
    syncBuiltinESMExports();
    const { installModule } = await import(${JSON.stringify(new URL('../lib/installer-transaction.js', import.meta.url).href)});
    await installModule(process.cwd(), () => new Map([['first.txt', 'installer version'], ['second.txt', 'next']]));
  `;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', code], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const exit = once(child, 'exit');
  try {
    const ready = await Promise.race([once(child.stdout, 'data'), exit]);
    assert.match(String(ready[0]), /publication complete/);
    await assert.rejects(installModule(root, () => new Map([['other.txt', 'never written']])), /another installer owns/i);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit;
  }
}

test('a retry restores interrupted writes before planning the next install', async (t) => {
  const root = await scratch(t);
  await writeFile(join(root, 'first.txt'), 'original');
  await writeFile(join(root, 'unrelated.txt'), 'independent');
  await stopInstallerAfterFirstWrite(root);
  assert.equal(await readFile(join(root, 'first.txt'), 'utf8'), 'installer version');

  const installed = await installModule(root, async ({ read }) => {
    assert.equal(await read('first.txt', 'utf8'), 'original');
    return new Map([['second.txt', 'later install']]);
  });
  assert.equal(installed, true);
  assert.equal(await readFile(join(root, 'unrelated.txt'), 'utf8'), 'independent');
  assert.equal(await readFile(join(root, 'second.txt'), 'utf8'), 'later install');
  await assert.rejects(access(join(root, 'other.txt')), { code: 'ENOENT' });
});

test('recovery leaves an intervening edit and the remaining files intact', async (t) => {
  const root = await scratch(t);
  await stopInstallerAfterFirstWrite(root);
  await writeFile(join(root, 'first.txt'), 'editor version');
  await assert.rejects(installModule(root, () => new Map([['new.txt', 'no write']])), /preserving intervening edit/i);
  assert.equal(await readFile(join(root, 'first.txt'), 'utf8'), 'editor version');
  await assert.rejects(access(join(root, 'second.txt')), { code: 'ENOENT' });
  await assert.rejects(access(join(root, 'new.txt')), { code: 'ENOENT' });
});

test('npm includes dotenv examples and excludes runtime files and recovery contents', async (t) => {
  const root = await scratch(t);
  const manifest = await readFile(new URL('../package.json', import.meta.url));
  const policy = await readFile(new URL('../template/.npmignore', import.meta.url));
  await writeFile(join(root, 'package.json'), manifest);
  await mkdir(join(root, 'template/server'), { recursive: true });
  await mkdir(join(root, 'template/.env.create-tigra-install.local'));
  await writeFile(join(root, 'template/.npmignore'), policy);
  for (const file of [
    'template/server/.env.example',
    'template/server/.env.example.production',
    'template/server/.env.production',
    'template/.env.create-tigra-install.local/journal.json',
  ]) await writeFile(join(root, file), 'TIGRA_FIXTURE=fake-only');

  // The arguments are fixed. Windows runs npm's command shim through cmd.
  const args = ['pack', '--dry-run', '--ignore-scripts', '--json'];
  const child = process.platform === 'win32'
    ? spawn('cmd.exe', ['/d', '/c', 'npm.cmd', ...args], { cwd: root, windowsHide: true })
    : spawn('npm', args, { cwd: root });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
  const [code] = await once(child, 'close');
  assert.equal(code, 0);
  const [tarball] = JSON.parse(output);
  const packed = new Set(tarball.files.map(({ path }) => path));
  assert.ok(packed.has('template/server/.env.example'));
  assert.ok(packed.has('template/server/.env.example.production'));
  assert.ok(!packed.has('template/server/.env.production'));
  assert.ok(!packed.has('template/.env.create-tigra-install.local/journal.json'));
});
