export interface QueueJob<T = unknown> {
  /** Driver job id (equals the provided `jobId` when one was given). */
  id: string;
  /** Logical job name inside the queue (e.g. 'run-batch'). */
  name: string;
  data: T;
  /** Attempts already made before this one (0 on first run). */
  attemptsMade: number;
}

export type QueueHandler<T = unknown> = (job: QueueJob<T>) => Promise<unknown> | unknown;

export interface AddOptions {
  /** Idempotency key. A second add with the same jobId is a no-op in BOTH drivers. */
  jobId?: string;
  /** Delay before the job becomes runnable (ms). */
  delayMs?: number;
  /** Total attempts including the first (default 1). */
  attempts?: number;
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
}

export interface QueuePrimitive<T = unknown> {
  readonly name: string;
  readonly driver: 'memory' | 'bullmq';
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
