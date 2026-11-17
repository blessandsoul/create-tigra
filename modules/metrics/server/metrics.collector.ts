import { createHash, randomUUID } from 'node:crypto';

export const WINDOW_MS = 5 * 60_000;
const timings = [1, 5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 60_000];
const memory = [32, 64, 128, 256, 512, 1_024, 2_048, 4_096].map((mb) => mb * 1024 * 1024);

/** Bounds are inclusive and each histogram ends with an overflow bucket. */
export const METRICS = {
  request: { unit: 'ms', bounds: timings },
  operation: { unit: 'ms', bounds: timings },
  rss: { unit: 'bytes', bounds: memory },
  heap: { unit: 'bytes', bounds: memory },
  cpu: { unit: 'percent', bounds: [1, 5, 10, 25, 50, 100, 200, 400] },
  'event-loop-delay': { unit: 'ms', bounds: timings },
  lcp: { unit: 'ms', bounds: timings },
  inp: { unit: 'ms', bounds: timings },
  cls: { unit: 'score', bounds: [0, 0.01, 0.05, 0.1, 0.25, 0.5, 1] },
} as const;

export type MetricKind = keyof typeof METRICS;
export interface MetricBucket {
  id: string;
  bucketStart: Date;
  kind: MetricKind;
  label: string;
  method: string;
  unit: string;
  count: number;
  sum: number;
  bounds: number[];
  histogram: number[];
  release: string | null;
}

type Series = Pick<MetricBucket, 'kind' | 'label' | 'method' | 'count' | 'sum' | 'histogram'>;
type Writer = (rows: MetricBucket[]) => Promise<void>;
interface CollectorOptions {
  release: string | null;
  clock?: () => number;
  maxSeries?: number;
  maxPending?: number;
}

/** Only sealed windows reach the writer. Their immutable, process-specific
 * IDs make an ambiguous database commit safe to retry and keep replicas additive. */
export class MetricCollector {
  private readonly instance = randomUUID();
  private readonly clock: () => number;
  private readonly maxSeries: number;
  private readonly maxPending: number;
  private readonly series = new Map<string, Series>();
  private readonly pending: MetricBucket[][] = [];
  private window = -1;
  private writing: Promise<void> | undefined;
  private closed = false;
  droppedSamples = 0;

  constructor(private readonly write: Writer, private readonly options: CollectorOptions) {
    this.clock = options.clock ?? Date.now;
    this.maxSeries = options.maxSeries ?? 512;
    this.maxPending = options.maxPending ?? 2;
  }

  record(kind: MetricKind, label: string, value: number, method = ''): void {
    if (this.closed || !Number.isFinite(value) || value < 0) return;
    this.rotate();
    const key = `${kind}\0${method}\0${label}`;
    const { bounds } = METRICS[kind];
    let series = this.series.get(key);
    if (!series) {
      if (this.series.size >= this.maxSeries) {
        this.droppedSamples++;
        return;
      }
      series = { kind, label, method, count: 0, sum: 0, histogram: Array<number>(bounds.length + 1).fill(0) };
      this.series.set(key, series);
    }
    const index = bounds.findIndex((bound) => value <= bound);
    series.histogram[index === -1 ? bounds.length : index]++;
    series.count++;
    series.sum += value;
  }

  private rotate(): void {
    const window = Math.floor(this.clock() / WINDOW_MS) * WINDOW_MS;
    // A backward wall-clock adjustment must not reopen a sealed window.
    if (window <= this.window) return;
    this.seal();
    this.window = window;
  }

  private seal(): void {
    if (this.series.size === 0) return;
    if (this.pending.length < this.maxPending) {
      const bucketStart = new Date(this.window);
      this.pending.push([...this.series].map(([key, value]) => ({
        ...value,
        id: createHash('sha256').update(`${this.instance}\0${this.window}\0${key}`).digest('hex'),
        bucketStart,
        unit: METRICS[value.kind].unit,
        bounds: [...METRICS[value.kind].bounds],
        release: value.kind === 'lcp' || value.kind === 'inp' || value.kind === 'cls'
          ? null : this.options.release,
      })));
    } else {
      // Preserve the oldest immutable retry batch and cap memory during outages.
      for (const series of this.series.values()) this.droppedSamples += series.count;
    }
    this.series.clear();
  }

  flush(): Promise<void> {
    if (!this.closed) this.rotate();
    if (this.writing) return this.writing;
    const batch = this.pending[0];
    if (!batch) return Promise.resolve();
    this.writing = Promise.resolve().then(() => this.write(batch)).then(() => {
      this.pending.shift();
    }).finally(() => { this.writing = undefined; });
    return this.writing;
  }

  /** Publish a partial final window only while the shutdown budget allows it. */
  async close(signal?: AbortSignal): Promise<void> {
    this.closed = true;
    while (this.pending.length && !signal?.aborted) await this.flush();
    // An already-running transaction has its own timeout. On return from it,
    // the close hook must avoid starting any additional database work.
    if (signal?.aborted) return;
    this.seal();
    await this.flush();
  }
}
