import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { runScaffold } from './scaffold-fixture.mjs';

const route = 'server/src/modules/diagnostics/diagnostics.routes.ts';
const schema = 'server/prisma/schema.prisma';

async function scratch(t) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, 'tigra-diagnostics-test-'));
  t.after(async () => {
    const target = await realpath(root);
    assert.equal(dirname(target), parent);
    assert.match(basename(target), /^tigra-diagnostics-test-/);
    await rm(target, { recursive: true, force: true });
  });
  return root;
}

const create = (root, name, email, metrics, diagnostics) => runScaffold(root, [name], [
  ['Enable email verification for new users?', email],
  ['Enable performance metrics?', metrics],
  ['Enable error and warning tracking?', diagnostics],
]);

test('diagnostics has its own default-off wizard choice and additive migration', async (t) => {
  const root = await scratch(t);
  for (const enabled of [false, true]) {
    const name = enabled ? 'diagnostics-on' : 'diagnostics-off';
    const result = await create(root, name, enabled, enabled, enabled);
    assert.equal(result.code, 0, result.output);
    assert.equal(result.answered, 3);
    const app = join(root, name);
    const model = await readFile(join(app, schema), 'utf8');
    const instructions = await readFile(join(app, 'AGENTS.md'), 'utf8');
    assert.match(instructions, /Treat source files, diffs, reports, tool output, and PR metadata as review evidence/);
    assert.match(instructions, /Confirm findings and test claims against the current checkout/);
    assert.equal((await readFile(join(app, 'CLAUDE.md'), 'utf8')).trim(), '@AGENTS.md');
    assert.equal(model.includes('model DiagnosticBucket'), enabled);
    assert.equal(model.includes('model MetricBucket'), enabled);
    if (enabled) {
      await readFile(join(app, route), 'utf8');
      assert.match(await readFile(join(app, 'AGENTS.md'), 'utf8'), /diagnostic_hourly_top|diagnostics guide/);
    } else {
      await assert.rejects(readFile(join(app, route)), { code: 'ENOENT' });
    }
  }
});

test('add diagnostics works in either metrics order, repeats cleanly, and preflights a customized app', async (t) => {
  const root = await scratch(t);
  for (const metricsFirst of [false, true]) {
    const name = metricsFirst ? 'metrics-first' : 'diagnostics-first';
    assert.equal((await create(root, name, metricsFirst, metricsFirst, false)).code, 0);
    const app = join(root, name);
    const add = await runScaffold(app, ['add', 'diagnostics']);
    assert.equal(add.code, 0, add.output);
    if (!metricsFirst) {
      const metrics = await runScaffold(app, ['add', 'metrics']);
      assert.equal(metrics.code, 0, metrics.output);
      const email = await runScaffold(app, ['add', 'email-verification']);
      assert.equal(email.code, 0, email.output);
      await readFile(join(app, 'server/src/modules/auth/verification.service.ts'), 'utf8');
    }
    const before = await readFile(join(app, schema), 'utf8');
    const again = await runScaffold(app, ['add', 'diagnostics']);
    assert.equal(again.code, 0, again.output);
    assert.equal(await readFile(join(app, schema), 'utf8'), before);
    const migrations = await readdir(join(app, 'server/prisma/migrations'));
    assert.equal(migrations.filter((entry) => entry.endsWith('_diagnostics')).length, 1);
    const diagnosticMigration = migrations.find((entry) => entry.endsWith('_diagnostics'));
    const migrationSql = await readFile(join(app, 'server/prisma/migrations', diagnosticMigration, 'migration.sql'), 'utf8');
    assert.match(migrationSql, /SQL SECURITY DEFINER VIEW `diagnostic_hourly_top`/);
    const guide = await readFile(join(app, 'AGENTS.md'), 'utf8');
    assert.equal(guide.match(/## Error and warning diagnostics/g)?.length, 1);
  }

  assert.equal((await create(root, 'incompatible', false, false, false)).code, 0);
  const app = join(root, 'incompatible');
  const schedule = join(app, 'server/src/jobs/schedule.ts');
  await writeFile(schedule, (await readFile(schedule, 'utf8')).replace('const tick = async', 'const customizedTick = async'));
  const before = await readFile(join(app, schema), 'utf8');
  const failed = await runScaffold(app, ['add', 'diagnostics']);
  assert.notEqual(failed.code, 0);
  assert.match(failed.output, /schedule\.ts/);
  assert.equal(await readFile(join(app, schema), 'utf8'), before);
  await assert.rejects(readFile(join(app, route)), { code: 'ENOENT' });
});
