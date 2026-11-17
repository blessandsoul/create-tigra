import { Prisma } from '@prisma/client';
import { prisma } from '@libs/prisma.js';
import { ServiceUnavailableError } from '@shared/errors/errors.js';
import type { DiagnosticBucket } from './diagnostics.collector.js';
import type { DiagnosticFrame, DiagnosticSeverity, DiagnosticSource } from './diagnostics.sample.js';
import type { DiagnosticsQuery } from './diagnostics.schemas.js';

export async function persistDiagnosticBuckets(rows: DiagnosticBucket[]): Promise<void> {
  // A lost acknowledgement may follow a successful commit. The original
  // contribution IDs are unique, so retrying the batch leaves counts intact.
  await prisma.$transaction(async (tx) => {
    await tx.diagnosticBucket.createMany({
      data: rows.map(({ frames, ...row }) => ({ ...row, frames: frames.map((frame) => ({ ...frame })) })),
      skipDuplicates: true,
    });
  }, { maxWait: 300, timeout: 1_200 });
}

interface DiagnosticGroup {
  rank: number;
  groupId: string;
  count: number;
  firstSeen: Date;
  lastSeen: Date;
  severity: DiagnosticSeverity;
  source: DiagnosticSource;
  label: string;
  code: string | null;
  message: string;
  frames: DiagnosticFrame[];
  release: string | null;
}
type RankedRow = Omit<DiagnosticGroup, 'count' | 'rank'> & { occurrenceCount: bigint; groupRank: bigint };

export async function readDiagnosticGroups(query: DiagnosticsQuery): Promise<{
  groups: DiagnosticGroup[]; nextCursor: string | null;
}> {
  const { from, to, severity, groupId, limit, cursor } = query;
  // LIMIT bounds the response. The optimizer hint bounds the aggregation
  // that MySQL has to complete before it can return that response.
  const rows = await prisma.$queryRaw<RankedRow[]>`
    WITH summaries AS (
      SELECT group_id, CAST(SUM(occurrences) AS UNSIGNED) AS occurrence_count,
        MIN(first_seen) AS first_seen, MAX(last_seen) AS last_seen,
        MAX(CONCAT(DATE_FORMAT(last_seen, '%Y%m%d%H%i%s%f'), id)) AS sample_position
      FROM diagnostic_buckets
      WHERE bucket_start >= ${from} AND bucket_start < ${to}
        ${severity ? Prisma.sql`AND severity = ${severity}` : Prisma.empty}
        ${groupId ? Prisma.sql`AND group_id = ${groupId}` : Prisma.empty}
      GROUP BY group_id
    ), ranked AS (
      SELECT summaries.*, ROW_NUMBER() OVER (ORDER BY occurrence_count DESC, group_id ASC) AS group_rank
      FROM summaries
    )
    SELECT /*+ MAX_EXECUTION_TIME(1500) */ ranked.group_rank AS groupRank,
      ranked.group_id AS groupId, ranked.occurrence_count AS occurrenceCount,
      ranked.first_seen AS firstSeen, ranked.last_seen AS lastSeen,
      sample.severity, sample.source, sample.label, sample.code, sample.message, sample.frames, sample.release
    FROM ranked
    JOIN diagnostic_buckets AS sample ON sample.id = RIGHT(ranked.sample_position, 64)
    ${cursor ? Prisma.sql`WHERE ranked.occurrence_count < ${cursor[0]}
      OR (ranked.occurrence_count = ${cursor[0]} AND ranked.group_id > ${cursor[1]})` : Prisma.empty}
    ORDER BY ranked.group_rank ASC
    LIMIT ${limit + 1}`.catch((error: unknown) => {
      // Prisma wraps MySQL's statement-timeout code in raw-query metadata.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2010' && String(error.meta?.code) === '3024') {
        throw new ServiceUnavailableError('Diagnostics query timed out. Try a narrower interval.', 'DIAGNOSTICS_QUERY_TIMEOUT');
      }
      throw error;
    });
  const groups = rows.slice(0, limit).map(({ groupRank, occurrenceCount, ...row }) => ({
    ...row, rank: Number(groupRank), count: Number(occurrenceCount),
  }));
  const last = groups.at(-1);
  return {
    groups,
    nextCursor: last && rows.length > limit ? Buffer.from(JSON.stringify([last.count, last.groupId])).toString('base64url') : null,
  };
}
