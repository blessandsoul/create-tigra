import { prisma } from '@libs/prisma.js';
import type { MetricBucket as StoredBucket } from '@prisma/client';
import type { MetricBucket } from './metrics.collector.js';
import type { MetricsQuery } from './metrics.schemas.js';

export async function persistMetricBuckets(rows: MetricBucket[]): Promise<void> {
  // One bounded transaction per sealed window. A retry with the same row IDs
  // is a no-op for rows that committed before a lost acknowledgement.
  await prisma.$transaction(async (tx) => {
    await tx.metricBucket.createMany({ data: rows, skipDuplicates: true });
  }, { maxWait: 500, timeout: 1_500 });
}

export async function readMetricBuckets(query: MetricsQuery): Promise<{
  buckets: Omit<StoredBucket, 'id'>[];
  nextCursor: string | null;
}> {
  const { from, to, kind, limit, cursor } = query;
  const rows = await prisma.metricBucket.findMany({
    where: {
      bucketStart: { gte: from, lt: to },
      ...(kind ? { kind } : {}),
      ...(cursor ? {
        OR: [
          { bucketStart: { gt: cursor[0] } },
          { bucketStart: cursor[0], id: { gt: cursor[1] } },
        ],
      } : {}),
    },
    orderBy: [{ bucketStart: 'asc' }, { id: 'asc' }],
    take: limit + 1,
    select: {
      id: true, bucketStart: true, kind: true, label: true, method: true,
      unit: true, count: true, sum: true, bounds: true, histogram: true, release: true,
    },
  });
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    buckets: page.map(({ id: _id, ...row }) => row),
    nextCursor: last && rows.length > limit
      ? Buffer.from(JSON.stringify([last.bucketStart.toISOString(), last.id])).toString('base64url')
      : null,
  };
}
