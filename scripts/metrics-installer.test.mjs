import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { createFixture, runScaffold } from './scaffold-fixture.mjs';

const metricsFile = 'server/src/modules/metrics/metrics.routes.ts';
const verificationFile = 'server/src/modules/auth/verification.service.ts';
const exists = (file) => access(file).then(() => true, () => false);
const read = (folder, file) => readFile(join(folder, file), 'utf8');

async function scratch(t) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, 'tigra-metrics-test-'));
  t.after(async () => {
    const target = await realpath(root);
    assert.equal(dirname(target), parent);
    assert.match(basename(target), /^tigra-metrics-test-/);
    await rm(target, { recursive: true, force: true });
  });
  return root;
}

test('the two wizard choices independently control the generated modules', async (t) => {
  const root = await scratch(t);
  for (const email of [false, true]) {
    for (const metrics of [false, true]) {
      const name = `fixture-${Number(email)}-${Number(metrics)}`;
      const result = await createFixture(root, name, email, metrics);
      assert.equal(result.code, 0, result.output);
      assert.equal(result.answered, 3, 'the wizard must ask all optional module questions');
      const app = join(root, name);
      assert.equal(await exists(join(app, metricsFile)), metrics);
      assert.equal(await exists(join(app, verificationFile)), email);
      assert.equal((await read(app, 'server/prisma/schema.prisma')).includes('model MetricBucket'), metrics);
      assert.equal((await read(app, 'AGENTS.md')).includes('maintain performance coverage'), metrics);
    }
  }
});

test('add metrics works in both module orders, is repeatable, and preflights incompatibility', async (t) => {
  const root = await scratch(t);
  for (const emailFirst of [false, true]) {
    const name = emailFirst ? 'email-first' : 'metrics-first';
    assert.equal((await createFixture(root, name, emailFirst, false)).code, 0);
    const app = join(root, name);
    const first = await runScaffold(app, ['add', 'metrics']);
    assert.equal(first.code, 0, first.output);
    const schema = await read(app, 'server/prisma/schema.prisma');
    const guide = await read(app, 'AGENTS.md');
    const again = await runScaffold(app, ['add', 'metrics']);
    assert.equal(again.code, 0, again.output);
    assert.equal(await read(app, 'server/prisma/schema.prisma'), schema);
    assert.equal(await read(app, 'AGENTS.md'), guide);
    if (!emailFirst) {
      const result = await runScaffold(app, ['add', 'email-verification']);
      assert.equal(result.code, 0, result.output);
      assert.equal(await exists(join(app, verificationFile)), true);
    }
  }
  assert.equal((await createFixture(root, 'unsupported', false, false)).code, 0);
  const app = join(root, 'unsupported');
  const providers = 'client/src/app/providers.tsx';
  const changed = (await read(app, providers)).replace('<Toaster position="top-right" richColors />', '{/* customized */}');
  await writeFile(join(app, providers), changed);
  const schema = await read(app, 'server/prisma/schema.prisma');
  const result = await runScaffold(app, ['add', 'metrics']);
  assert.notEqual(result.code, 0);
  assert.match(result.output, /providers\.tsx/i);
  assert.equal(await exists(join(app, metricsFile)), false);
  assert.equal(await read(app, 'server/prisma/schema.prisma'), schema);
  assert.equal(await read(app, providers), changed);
});
