import fs from 'fs-extra';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const payload = fileURLToPath(new URL('../../modules/diagnostics/', import.meta.url));
const moduleDir = 'server/src/modules/diagnostics';
const schema = 'server/prisma/schema.prisma';
const migrations = 'server/prisma/migrations';
const marker = `${moduleDir}/installation.json`;
const heading = '## Error and warning diagnostics';
const guide = 'server/docs/diagnostics.md';
const instruction = `${heading}\n\nWhen diagnostics is installed, use the [diagnostics guide](${guide}) to investigate error history through the read-only MySQL skill or admin API. Report observed failures separately from inferred causes. Verify automatic capture for new requests and jobs, and record handled failures or actionable warnings with stable codes and safe messages.\n`;

const transforms = {
  'server/src/app.ts': [
    ["import { registerErrorHandler } from '@libs/error-handler.js';", "import { registerErrorHandler } from '@libs/error-handler.js';\nimport { registerDiagnostics } from '@modules/diagnostics/diagnostics.service.js';"],
    ['  const { onRoute } = options;', '  const { onRoute } = options;\n  registerDiagnostics(app);'],
  ],
  'server/src/libs/error-handler.ts': [
    ["import { logger } from '@libs/logger.js';", "import { logger } from '@libs/logger.js';\nimport { captureRequestFailure } from '@modules/diagnostics/diagnostics.context.js';"],
    ['    if (isAppError(error)) {', '    if (isAppError(error)) {\n      if (error.statusCode >= 500) captureRequestFailure(error);'],
    ["    const requestId = request.id || 'unknown';", "    captureRequestFailure(error);\n    const requestId = request.id || 'unknown';"],
  ],
  'server/src/jobs/schedule.ts': [
    ["import { logger } from '@libs/logger.js';", "import { logger } from '@libs/logger.js';\nimport { captureJobFailure, withDiagnosticJob } from '@modules/diagnostics/diagnostics.context.js';"],
    ['  const tick = async (): Promise<void> => {', '  const tick = (): Promise<void> => withDiagnosticJob(app, job.name, async () => {'],
    ['    } catch (error) {', '    } catch (error) {\n      captureJobFailure(error);'],
    ['  };\n\n  const firstRun', '  });\n\n  const firstRun'],
  ],
  'server/src/modules/admin/admin.routes.ts': [
    ["import { authenticate, authorize } from '@libs/auth.js';", "import { authenticate, authorize } from '@libs/auth.js';\nimport { registerAdminDiagnosticsRoute } from '@modules/diagnostics/diagnostics.routes.js';"],
    ["  fastify.addHook('preValidation', authorize('ADMIN'));", "  fastify.addHook('preValidation', authorize('ADMIN'));\n  registerAdminDiagnosticsRoute(fastify);"],
  ],
  'server/src/__tests__/routes.integration.test.ts': [
    ['const COVERED_ELSEWHERE: Record<string, string> = {', "const COVERED_ELSEWHERE: Record<string, string> = {\n  'GET /api/v1/admin/diagnostics': 'src/modules/diagnostics/__tests__/diagnostics.integration.test.ts',"],
  ],
  'server/src/test/integration.global-setup.ts': [
    ['      const tables = await tx.$queryRaw<{ name: string }[]>', '      // The guarded test database reset must also remove the diagnostics view.\n      await tx.$executeRaw`DROP VIEW IF EXISTS diagnostic_hourly_top`;\n      const tables = await tx.$queryRaw<{ name: string }[]>'],
  ],
};

function patch(file, content, edits) {
  const newline = content.includes('\r\n') ? '\r\n' : '\n';
  let patched = content.replaceAll('\r\n', '\n');
  for (const [anchor, replacement] of edits) {
    const index = patched.indexOf(anchor);
    if (index === -1 || patched.indexOf(anchor, index + anchor.length) !== -1) {
      throw new Error(`Cannot install diagnostics: expected one integration point in ${file}.`);
    }
    patched = patched.replace(anchor, replacement);
  }
  return patched.replaceAll('\n', newline);
}

function migrationName(existing) {
  const timestamp = (date) => date.toISOString().slice(0, 19).replace(/\D/g, '');
  const now = new Date();
  let name = `${timestamp(now)}_diagnostics`;
  const last = existing.at(-1);
  if (!last || last < name) return name;
  const date = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})_/.exec(last);
  if (date) {
    const [, year, month, day, hour, minute, second] = date;
    const lastTime = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`);
    if (Number.isFinite(lastTime)) name = `${timestamp(new Date(lastTime + 1_000))}_diagnostics`;
  }
  if (last >= name) throw new Error('Cannot place the diagnostics migration after the existing migrations.');
  return name;
}

export async function applyDiagnosticsModule(root) {
  const at = (file) => path.join(root, file);
  const read = (file) => fs.readFile(at(file), 'utf8');
  const originalSchema = await read(schema);
  const agents = await read('AGENTS.md');
  const serverPayload = path.join(payload, 'server');
  const sources = (await fs.readdir(serverPayload, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const source = path.join(entry.parentPath, entry.name);
      return [source, path.join(moduleDir, path.relative(serverPayload, source))];
    });
  sources.push([path.join(payload, 'diagnostics.md'), guide]);

  if (await fs.pathExists(at(marker))) {
    const { migration } = await fs.readJson(at(marker));
    const expected = typeof migration === 'string' && /^\d{14}_diagnostics$/.test(migration);
    const installedFiles = [...sources.map(([, file]) => file), `${migrations}/${migration}/migration.sql`];
    const integrations = await Promise.all(Object.entries(transforms).map(async ([file, edits]) => {
      const content = (await read(file)).replaceAll('\r\n', '\n');
      // Another module can insert lines between ours and a shared anchor.
      return edits.every(([, replacement]) => replacement.split('\n').every((line) => content.includes(line)));
    }));
    if (!expected || !originalSchema.includes('model DiagnosticBucket') || !agents.includes(heading) ||
        !integrations.every(Boolean) || !(await Promise.all(installedFiles.map((file) => fs.pathExists(at(file))))).every(Boolean)) {
      throw new Error('The diagnostics installation is incomplete. Restore the missing integration or pre-install state.');
    }
    return false;
  }

  const existing = (await fs.readdir(at(migrations), { withFileTypes: true }))
    .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  if (!/provider\s*=\s*"mysql"/.test(originalSchema) || /DiagnosticBucket|diagnostic_buckets/.test(originalSchema) ||
      agents.includes(heading) || await fs.pathExists(at(moduleDir)) || existing.some((name) => name.endsWith('_diagnostics'))) {
    throw new Error('Diagnostics requires a compatible MySQL Tigra project with no partial diagnostics installation.');
  }

  // Prepare the full change before writing any file. If a write fails, restore
  // the original files in reverse order and leave the completion marker absent.
  const migration = migrationName(existing);
  sources.push([path.join(payload, 'prisma/migration.sql'), `${migrations}/${migration}/migration.sql`]);
  const writes = [];
  for (const [source, file] of sources) {
    if (await fs.pathExists(at(file))) throw new Error(`Cannot install diagnostics: ${file} already exists.`);
    writes.push({ file, next: await fs.readFile(source) });
  }
  for (const [file, edits] of Object.entries(transforms)) {
    const original = await read(file);
    if (original.includes('@modules/diagnostics/') || original.includes('GET /api/v1/admin/diagnostics')) {
      throw new Error(`Cannot install over partial diagnostics integration in ${file}.`);
    }
    writes.push({ file, original, next: patch(file, original, edits) });
  }
  const model = await fs.readFile(path.join(payload, 'prisma/diagnostic-bucket.prisma'), 'utf8');
  writes.push({ file: schema, original: originalSchema, next: `${originalSchema.trimEnd()}\n\n${model}` });
  writes.push({ file: 'AGENTS.md', original: agents, next: `${agents.trimEnd()}\n\n${instruction}` });
  writes.push({ file: marker, next: `${JSON.stringify({ migration }, null, 2)}\n` });

  // An exclusive directory creation keeps two diagnostics installers from
  // writing the same checkout after both complete preflight.
  await fs.mkdir(at(moduleDir));
  const attempted = [];
  try {
    for (const write of writes) {
      attempted.push(write);
      await fs.outputFile(at(write.file), write.next);
    }
  } catch (error) {
    for (const { file, original } of attempted.reverse()) {
      if (original === undefined) await fs.unlink(at(file)).catch((failure) => { if (failure.code !== 'ENOENT') throw failure; });
      else await fs.writeFile(at(file), original);
    }
    for (const file of [`${moduleDir}/__tests__`, moduleDir, `${migrations}/${migration}`]) {
      await fs.rmdir(at(file)).catch(() => {}); // Only empty directories created by this installer.
    }
    throw error;
  }
  return true;
}
