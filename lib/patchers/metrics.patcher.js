import fs from 'fs-extra';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const payload = fileURLToPath(new URL('../../modules/metrics/', import.meta.url));
const server = 'server/src/modules/metrics';
const client = 'client/src/features/metrics';
const schema = 'server/prisma/schema.prisma';
const marker = `${server}/installation.json`;
const migrations = 'server/prisma/migrations';
const coverage = 'src/modules/metrics/__tests__/metrics.integration.test.ts';
const instruction = [
  '## Performance metrics',
  '',
  'When metrics are installed, maintain performance coverage with every feature change. Verify request and Web Vitals coverage for new routes and pages. Add named timings for meaningful dependency calls and jobs, update page groups where needed, and verify that the affected measurements reach storage and the admin API. Use stable labels free of user data.',
  '',
  'See the [performance guide](server/docs/performance.md) for the collection and read contracts.',
].join('\n');

const transforms = {
  'server/src/app.ts': [
    ["import { env } from '@config/env.js';", `\nimport { registerMetrics } from '@modules/metrics/metrics.service.js';\nimport { webVitalsRoutes } from '@modules/metrics/metrics.routes.js';`],
    ['  const { onRoute } = options;', '\n  const metrics = registerMetrics(app);'],
    ["  await app.register(adminRoutes, { prefix: '/api/v1' });", "\n  await app.register(webVitalsRoutes, { prefix: '/api/v1', collector: metrics });"],
  ],
  'server/src/modules/admin/admin.routes.ts': [
    ["import { authenticate, authorize } from '@libs/auth.js';", "\nimport { registerAdminMetricsRoute } from '@modules/metrics/metrics.routes.js';"],
    ["  fastify.addHook('preValidation', authorize('ADMIN'));", '\n  registerAdminMetricsRoute(fastify);'],
  ],
  'server/src/config/env.ts': [
    ['const envSchema = z.object({', '\n  METRICS_ENABLED: envBoolean(true),'],
  ],
  'server/src/config/rate-limit.config.ts': [
    ["  ADMIN_DEFAULT: routeLimit('ADMIN_DEFAULT', 30, '1m'),", "\n  METRICS_INGESTION: routeLimit('METRICS_INGESTION', 120, '1m'),"],
  ],
  'server/src/config/__tests__/rate-limit.config.test.ts': [
    ['  ADMIN_DEFAULT: { max: 30, timeWindow: MIN },', '\n  METRICS_INGESTION: { max: 120, timeWindow: MIN },'],
  ],
  'server/src/__tests__/routes.integration.test.ts': [
    ['const COVERED_ELSEWHERE: Record<string, string> = {', `\n  'POST /api/v1/metrics/web-vitals': '${coverage}',\n  'GET /api/v1/admin/metrics': '${coverage}',`],
  ],
  'client/src/app/providers.tsx': [
    ["import { Toaster } from 'sonner';", "\nimport { WebVitalsReporter } from '@/features/metrics/WebVitalsReporter';"],
    ['          <Toaster position="top-right" richColors />', '\n          <WebVitalsReporter />'],
  ],
  'client/src/lib/env.ts': [
    ['const envSchema = z.object({', "\n  NEXT_PUBLIC_METRICS_SAMPLE_RATE: z.preprocess((value) => value === '' ? undefined : value, z.coerce.number().min(0).max(1).default(1)),"],
    ['  const result = envSchema.safeParse({', '\n    NEXT_PUBLIC_METRICS_SAMPLE_RATE: process.env.NEXT_PUBLIC_METRICS_SAMPLE_RATE,'],
  ],
  'client/Dockerfile': [
    ['ARG NEXT_PUBLIC_API_BASE_URL', '\nARG NEXT_PUBLIC_METRICS_SAMPLE_RATE=1'],
    ['ENV NEXT_PUBLIC_API_BASE_URL=$NEXT_PUBLIC_API_BASE_URL', '\nENV NEXT_PUBLIC_METRICS_SAMPLE_RATE=$NEXT_PUBLIC_METRICS_SAMPLE_RATE'],
  ],
};

async function payloadFiles(source, target) {
  const entries = await fs.readdir(path.join(payload, source), { withFileTypes: true });
  return (await Promise.all(entries.map((entry) => {
    const nextSource = `${source}/${entry.name}`;
    const nextTarget = `${target}/${entry.name}`;
    return entry.isDirectory() ? payloadFiles(nextSource, nextTarget) : [[nextSource, nextTarget]];
  }))).flat();
}

function patchAnchor(content, file, anchor, addition) {
  const index = content.indexOf(anchor);
  if (index === -1 || content.indexOf(anchor, index + anchor.length) !== -1) {
    throw new Error(`Cannot install metrics: expected one integration anchor in ${file}. Review the module guide and integrate that customization manually.`);
  }
  const newline = content.includes('\r\n') ? '\r\n' : '\n';
  return content.replace(anchor, anchor + addition.replaceAll('\n', newline));
}

export async function applyMetricsModule(root) {
  const read = (file) => fs.readFile(path.join(root, file), 'utf8');
  const exists = (file) => fs.pathExists(path.join(root, file));
  const copies = [
    ...await payloadFiles('server', server),
    ...await payloadFiles('client', client),
    ['performance.md', 'server/docs/performance.md'],
  ];
  const originalSchema = await read(schema);
  const agents = await read('AGENTS.md');
  if (await exists(marker)) {
    const install = JSON.parse(await read(marker));
    const migration = typeof install.migration === 'string' && /^\d{14}_metrics$/.test(install.migration)
      ? `${migrations}/${install.migration}/migration.sql` : null;
    if (!migration || !await exists(migration) || !originalSchema.includes('model MetricBucket') ||
        !agents.includes('## Performance metrics') ||
        !(await Promise.all(copies.map(([, file]) => exists(file)))).every(Boolean)) {
      throw new Error('The metrics installation is incomplete. Restore the missing module files or restore the pre-install state.');
    }
    for (const [file, anchors] of Object.entries(transforms)) {
      const content = (await read(file)).replaceAll('\r\n', '\n');
      if (anchors.some(([, addition]) => !content.includes(addition.trim()))) {
        throw new Error(`The metrics installation is incomplete at ${file}. Restore its metrics integration before continuing.`);
      }
    }
    return false;
  }
  if (!/provider\s*=\s*"mysql"/.test(originalSchema) || /\bMetricBucket\b|metric_buckets/.test(originalSchema) ||
      agents.includes('## Performance metrics') || await exists(server) || await exists(client)) {
    throw new Error('Metrics needs a compatible MySQL Tigra project with no partial metrics installation.');
  }

  // Build the entire write set first. A missing/ambiguous anchor or migration
  // collision must not leave a customized app half patched.
  const existingMigrations = (await fs.readdir(path.join(root, migrations), { withFileTypes: true }))
    .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const migration = `${new Date().toISOString().slice(0, 19).replace(/\D/g, '')}_metrics`;
  if (existingMigrations.some((name) => name.endsWith('_metrics') || name >= migration)) {
    throw new Error('Cannot place the metrics migration after the existing migrations. Check the migration history.');
  }
  copies.push(['prisma/migration.sql', `${migrations}/${migration}/migration.sql`]);
  const writes = new Map();
  for (const [source, target] of copies) {
    if (await exists(target)) throw new Error(`Cannot install metrics: ${target} already exists.`);
    writes.set(target, await fs.readFile(path.join(payload, source)));
  }
  for (const [file, anchors] of Object.entries(transforms)) {
    let content = await read(file);
    for (const [anchor, addition] of anchors) {
      if (content.replaceAll('\r\n', '\n').includes(addition.trim())) {
        throw new Error(`Cannot install metrics over an incomplete installation at ${file}.`);
      }
      content = patchAnchor(content, file, anchor, addition);
    }
    writes.set(file, content);
  }
  writes.set(schema, `${originalSchema.trimEnd()}\n\n${await fs.readFile(path.join(payload, 'prisma/metric-bucket.prisma'), 'utf8')}`);
  writes.set('AGENTS.md', `${agents.trimEnd()}\n\n${instruction}\n`);
  for (const side of ['server', 'client']) {
    const setting = side === 'server' ? 'METRICS_ENABLED=true' : 'NEXT_PUBLIC_METRICS_SAMPLE_RATE=1';
    for (const example of ['.env.example', '.env.example.production']) {
      const file = `${side}/${example}`;
      const content = await read(file);
      if (content.includes(setting.split('=')[0])) throw new Error(`Metrics configuration already exists in ${file}.`);
      writes.set(file, `${content.trimEnd()}\n\n# Optional performance metrics\n${setting}\n`);
    }
  }
  for (const [file, content] of writes) await fs.outputFile(path.join(root, file), content);
  // Only a finished installation gets a completion marker.
  await fs.outputJson(path.join(root, marker), { migration }, { spaces: 2 });
  return true;
}
