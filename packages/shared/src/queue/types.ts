export interface QueueJob<T = unknown> {
  /** Driver job id (equals the provided `jobId` when one was given). */
  id: string;
  /** Logical job name inside the queue (e.g. 'run-batch'). */
  name: string;
  data: T;
  /** Attempts already made before this one (0 on first run). */
  attemptsMade: number;
  /** Correlation id captured when the job was added (the handler runs inside it). */
  correlationId?: string | null;
}

export type QueueHandler<T = unknown> = (job: QueueJob<T>) => Promise<unknown> | unknown;

export interface AddOptions {
  /** Idempotency key. A second add with the same jobId is a no-op in BOTH drivers. */
  jobId?: string;
  /** Delay before the job becomes runnable (ms). */
  delayMs?: number;
  /** Total attempts including the first (default DEFAULT_JOB_ATTEMPTS = 5). */
  attempts?: number;
  /** Delay between attempts (default exponential from 1s). `false` retries immediately. */
  backoff?: Backoff | false;
  /** Correlation id stored with the job (default: the current async context's id). */
  correlationId?: string | null;
}

export interface Backoff {
  type: 'exponential' | 'fixed';
  /** Base delay in ms (exponential: delayMs * 2^(attempt-1)). */
  delayMs: number;
}

export const DEFAULT_JOB_ATTEMPTS = 5;
export const DEFAULT_BACKOFF: Backoff = { type: 'exponential', delayMs: 1000 };

/** Delay before the next attempt after `attemptsMade` failed attempts (>= 1). */
export function backoffDelay(backoff: Backoff | false | undefined, attemptsMade: number): number {
  if (!backoff) return 0;
  if (backoff.type === 'fixed') return backoff.delayMs;
  return backoff.delayMs * 2 ** Math.max(0, attemptsMade - 1);
}

export interface AddResult {
  id: string;
  /** true when an existing job with the same jobId was found and nothing was enqueued. */
  deduped: boolean;
}

export interface RepeatOptions {
  /** Interval in ms. */
  every: number;
  /** Stable key for the repeatable schedule (default: job name). Re-registering the same key is idempotent. */
  key?: string;
  /** Fire one run immediately upon registration (default false). */
  immediately?: boolean;
}

export interface ProcessOptions {
  concurrency?: number;
}

export interface QueueCounts {
  waiting: number;
  active: number;
  completed: number;
  failed: number;
  delayed: number;
}

export interface QueueFailure {
  queue: string;
  jobId: string;
  name: string;
  error: unknown;
  attemptsMade: number;
  final: boolean;
  /** Job payload (for dead-letter records). */
  data?: unknown;
  correlationId?: string | null;
}

export interface QueuePrimitive<T = unknown> {
  readonly name: string;
  readonly driver: 'memory' | 'bullmq';
  /**
   * Enqueues a job. With a `jobId`, a job that is waiting/active/delayed/completed dedupes the add; a job that
   * FAILED permanently is replaced (re-enqueue after a dead-letter never gets stuck on its old id).
   */
  add(name: string, data: T, options?: AddOptions): Promise<AddResult>;
  /** Registers a repeatable (cron-like) job. Idempotent per key. */
  repeat(name: string, data: T, options: RepeatOptions): Promise<void>;
  removeRepeat(key: string): Promise<void>;
  /** Starts consuming jobs with `handler`. Only one handler per queue (per process). */
  process(handler: QueueHandler<T>, options?: ProcessOptions): void;
  /** Resolves once no job is waiting or active (memory: exact; bullmq: polls counts). */
  drain(timeoutMs?: number): Promise<void>;
  counts(): Promise<QueueCounts>;
  close(): Promise<void>;
}

export type QueueFactory = <T = unknown>(name: string) => QueuePrimitive<T>;

export type QueueErrorHandler = (failure: QueueFailure) => void;
