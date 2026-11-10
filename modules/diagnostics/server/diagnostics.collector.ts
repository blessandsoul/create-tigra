import { createHash, randomUUID } from 'node:crypto';
import type { DiagnosticSample } from './diagnostics.sample.js';

export const DIAGNOSTIC_WINDOW_MS = 5 * 60_000;
const HOUR_MS = 60 * 60_000;

export interface DiagnosticBucket extends DiagnosticSample {
  id: string;
  bucketStart: Date;
  hourStart: Date;
  firstSeen: Date;
  lastSeen: Date;
  occurrences: number;
  release: string | null;
}

type Contribution = Omit<DiagnosticBucket, 'id' | 'release'>;
type Writer = (rows: DiagnosticBucket[]) => Promise<void>;
interface CollectorOptions {
  clock?: () => number;
  release: string | null;
  maxPending?: number;
  maxSeries?: number;
}

/** A short flush can seal part of a five-minute window. Its process and batch
 * identity stay fixed across retries, while later contributions remain additive. */
export class DiagnosticCollector {
  private readonly instance = randomUUID();
  private readonly active = new Map<string, Contribution>();
  private readonly pending: DiagnosticBucket[][] = [];
  private readonly clock: () => number;
  private readonly maxPending: number;
  private readonly maxSeries: number;
  private sequence = 0;
  private writing: Promise<void> | undefined;
  private closed = false;
  droppedSamples = 0;

  constructor(private readonly write: Writer, private readonly options: CollectorOptions) {
    this.clock = options.clock ?? Date.now;
    this.maxPending = options.maxPending ?? 2;
    this.maxSeries = options.maxSeries ?? 256;
  }

  record(sample: DiagnosticSample): void {
    if (this.closed) return;
    if (this.pending.length >= this.maxPending) {
      this.droppedSamples++;
      return;
    }
    const now = this.clock();
    const start = Math.floor(now / DIAGNOSTIC_WINDOW_MS) * DIAGNOSTIC_WINDOW_MS;
    const key = `${start}:${sample.groupId}`;
    const current = this.active.get(key);
    const seen = new Date(now);
    if (current) {
      current.occurrences++;
      if (seen < current.firstSeen) current.firstSeen = seen;
      if (seen >= current.lastSeen) Object.assign(current, sample, { lastSeen: seen });
    } else if (this.active.size < this.maxSeries) {
      this.active.set(key, {
        ...sample, bucketStart: new Date(start), hourStart: new Date(Math.floor(now / HOUR_MS) * HOUR_MS),
        firstSeen: seen, lastSeen: seen, occurrences: 1,
      });
    } else {
      this.droppedSamples++;
    }
  }

  flush(): Promise<void> {
    if (this.writing) return this.writing;
    if (this.active.size && this.pending.length < this.maxPending) {
      const sequence = this.sequence++;
      this.pending.push([...this.active].map(([key, sample]) => ({
        ...sample,
        id: createHash('sha256').update(`${this.instance}:${sequence}:${key}`).digest('hex'),
        release: this.options.release,
      })));
      this.active.clear();
    }
    const batch = this.pending[0];
    if (!batch) return Promise.resolve();
    this.writing = Promise.resolve().then(() => this.write(batch)).then(() => {
      this.pending.shift();
    }).finally(() => { this.writing = undefined; });
    return this.writing;
  }

  /** Stop taking samples before draining. The caller owns the shutdown deadline. */
  async close(signal?: AbortSignal): Promise<void> {
    this.closed = true;
    while ((this.pending.length || this.active.size) && !signal?.aborted) await this.flush();
  }
}
