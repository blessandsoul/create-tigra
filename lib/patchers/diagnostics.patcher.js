import fs from 'fs-extra';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installModule } from '../installer-transaction.js';
import { nextModuleMigration } from '../project-files.js';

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
    ["import { RATE_LIMITS } from '@config/rate-limit.config.js';", "import { registerAdminDiagnosticsRoute } from '@modules/diagnostics/diagnostics.routes.js';", true],
    // Keep retrofits compatible with apps that still use the original admin hooks.
    [["  registerAdminAuthorization(fastify);", "  fastify.addHook('preValidation', authorize('ADMIN'));"], '  registerAdminDiagnosticsRoute(fastify);', true],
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
  for (const [anchors, replacement, append] of edits) {
    const matches = [anchors].flat().filter((anchor) => patched.includes(anchor));
    const [anchor] = matches;
    if (matches.length !== 1 || patched.indexOf(anchor, patched.indexOf(anchor) + anchor.length) !== -1) {
      throw new Error(`Cannot install diagnostics: expected one integration point in ${file}.`);
    }
    patched = patched.replace(anchor, append ? `${anchor}\n${replacement}` : replacement);
  }
  return patched.replaceAll('\n', newline);
}

export function applyDiagnosticsModule(root) {
  return installModule(root, planDiagnostics);
}

async function planDiagnostics({ read: readFile, exists, list }) {
  const read = (file) => readFile(file, 'utf8');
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

  if (await exists(marker)) {
    const { migration } = JSON.parse(await read(marker));
    const expected = typeof migration === 'string' && /^\d{14}_diagnostics$/.test(migration);
    const installedFiles = [...sources.map(([, file]) => file), `${migrations}/${migration}/migration.sql`];
    const integrations = await Promise.all(Object.entries(transforms).map(async ([file, edits]) => {
      const content = (await read(file)).replaceAll('\r\n', '\n');
      // Another module can insert lines between ours and a shared anchor.
      return edits.every(([, replacement]) => replacement.split('\n').every((line) => content.includes(line)));
    }));
    if (!expected || !originalSchema.includes('model DiagnosticBucket') || !agents.includes(heading) ||
        !integrations.every(Boolean) || !(await Promise.all(installedFiles.map((file) => exists(file)))).every(Boolean)) {
      throw new Error('The diagnostics installation is incomplete. Restore the missing integration or pre-install state.');
    }
    return false;
  }

  const existing = (await list(migrations))
    .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  if (!/provider\s*=\s*"mysql"/.test(originalSchema) || /DiagnosticBucket|diagnostic_buckets/.test(originalSchema) ||
      agents.includes(heading) || await exists(moduleDir) || existing.some((name) => name.endsWith('_diagnostics'))) {
    throw new Error('Diagnostics requires a compatible MySQL Tigra project with no partial diagnostics installation.');
  }

  const migration = nextModuleMigration(await list(migrations), 'diagnostics');
  const migrationFile = `${migrations}/${migration}/migration.sql`;
  sources.push([path.join(payload, 'prisma/migration.sql'), migrationFile]);
  const writes = new Map();
  for (const [source, file] of sources) {
    if (await exists(file)) throw new Error(`Cannot install diagnostics: ${file} already exists.`);
    writes.set(file, await fs.readFile(source));
  }
  // Keep the view SQL usable on its own for projects with an applied migration.
  const view = await fs.readFile(path.join(payload, 'prisma/diagnostic-hourly-view.sql'));
  writes.set(migrationFile, Buffer.concat([writes.get(migrationFile), Buffer.from('\n'), view]));
  for (const [file, edits] of Object.entries(transforms)) {
    const original = await read(file);
    if (original.includes('@modules/diagnostics/') || original.includes('GET /api/v1/admin/diagnostics')) {
      throw new Error(`Cannot install over partial diagnostics integration in ${file}.`);
    }
    writes.set(file, patch(file, original, edits));
  }
  const model = await fs.readFile(path.join(payload, 'prisma/diagnostic-bucket.prisma'), 'utf8');
  writes.set(schema, `${originalSchema.trimEnd()}\n\n${model}`);
  writes.set('AGENTS.md', `${agents.trimEnd()}\n\n${instruction}`);
  writes.set(marker, `${JSON.stringify({ migration }, null, 2)}\n`);

  return writes;
}
