import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import { Redis } from 'ioredis';
import { currentCorrelationId, runWithCorrelation } from '../correlation';
import {
  DEFAULT_BACKOFF,
  DEFAULT_JOB_ATTEMPTS,
  type AddOptions,
  type AddResult,
  type ProcessOptions,
  type QueueCounts,
  type QueueErrorHandler,
  type QueueFactory,
  type QueueHandler,
  type QueuePrimitive,
  type RepeatOptions,
} from './types';

export interface BullMQQueueOptions {
  connection: Redis;
  prefix?: string;
  onError?: QueueErrorHandler;
}

/**
 * BullMQ forbids ':' in custom job ids (it is the Redis key separator). Our idempotency keys use ':'
 * (e.g. 'match:{jobId}:{candidateId}'), so they are encoded reversibly here.
 */
export function toBullJobId(jobId: string): string {
  return jobId.replace(/:/g, '__');
}

/** Job data as stored in Redis: the caller's payload plus transport metadata (correlation id). */
interface WrappedData<T> {
  __wrapped: 1;
  data: T;
  correlationId: string | null;
}

function unwrap<T>(raw: unknown): { data: T; correlationId: string | null } {
  if (raw && typeof raw === 'object' && (raw as WrappedData<T>).__wrapped === 1) {
    const w = raw as WrappedData<T>;
    return { data: w.data, correlationId: w.correlationId ?? null };
  }
  // Repeatable (scheduler) jobs and jobs enqueued before wrapping existed.
  return { data: raw as T, correlationId: null };
}

export class BullMQQueue<T = unknown> implements QueuePrimitive<T> {
  readonly driver = 'bullmq' as const;
  private readonly queue: Queue;
  private worker?: Worker;
  private readonly connection: Redis;
  private readonly prefix?: string;
  private readonly onError?: QueueErrorHandler;

  constructor(
    readonly name: string,
    options: BullMQQueueOptions,
  ) {
    this.connection = options.connection;
    this.prefix = options.prefix;
    this.onError = options.onError;
    this.queue = new Queue(name, {
      connection: this.connection as unknown as ConnectionOptions,
      prefix: this.prefix,
      defaultJobOptions: {
        // Keep completed job ids so jobId dedupe holds across re-runs. Failed jobs are kept for inspection, but
        // add() replaces a failed job with the same id, so a dead-lettered key can always be re-enqueued.
        removeOnComplete: { age: 7 * 24 * 3600, count: 50_000 },
        removeOnFail: { age: 14 * 24 * 3600 },
      },
    });
  }

  async add(name: string, data: T, options: AddOptions = {}): Promise<AddResult> {
    const jobId = options.jobId !== undefined ? toBullJobId(options.jobId) : undefined;
    if (jobId) {
      const existing = await this.queue.getJob(jobId);
      if (existing) {
        const state = await existing.getState();
        if (state !== 'failed') return { id: options.jobId!, deduped: true };
        await existing.remove(); // permanently failed (dead-lettered): allow a fresh run under the same key
      }
    }
    const backoff = options.backoff === undefined ? DEFAULT_BACKOFF : options.backoff;
    const wrapped: WrappedData<T> = {
      __wrapped: 1,
      data,
      correlationId: options.correlationId !== undefined ? options.correlationId : currentCorrelationId(),
    };
    const job = await this.queue.add(name, wrapped, {
      jobId,
      delay: options.delayMs,
      attempts: options.attempts ?? DEFAULT_JOB_ATTEMPTS,
      backoff: backoff ? { type: backoff.type, delay: backoff.delayMs } : undefined,
    });
    return { id: options.jobId ?? String(job.id), deduped: false };
  }

  async repeat(name: string, data: T, options: RepeatOptions): Promise<void> {
    const key = options.key ?? name;
    await this.queue.upsertJobScheduler(
      key,
      { every: options.every, immediately: options.immediately ?? false },
      { name, data },
    );
  }

  async removeRepeat(key: string): Promise<void> {
    await this.queue.removeJobScheduler(key);
  }

  process(handler: QueueHandler<T>, options: ProcessOptions = {}): void {
    if (this.worker) throw new Error(`Queue '${this.name}' already has a processor`);
    this.worker = new Worker(
      this.name,
      async (job) => {
        const { data, correlationId } = unwrap<T>(job.data);
        return runWithCorrelation(correlationId, () =>
          handler({ id: String(job.id), name: job.name, data, attemptsMade: job.attemptsMade, correlationId }),
        );
      },
      {
        // Workers need their own blocking connection.
        connection: this.connection.duplicate({ maxRetriesPerRequest: null }) as unknown as ConnectionOptions,
        prefix: this.prefix,
        concurrency: options.concurrency ?? 1,
      },
    );
    this.worker.on('failed', (job, error) => {
      if (!job) return;
      const attempts = job.opts.attempts ?? 1;
      const { data, correlationId } = unwrap<T>(job.data);
      this.onError?.({
        queue: this.name,
        jobId: String(job.id),
        name: job.name,
        error,
        attemptsMade: job.attemptsMade,
        final: job.attemptsMade >= attempts,
        data,
        correlationId,
      });
    });
  }

  async drain(timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const c = await this.counts();
      if (c.waiting + c.active === 0) return;
      if (Date.now() > deadline) throw new Error(`Queue '${this.name}' did not drain within ${timeoutMs}ms`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  async counts(): Promise<QueueCounts> {
    const c = await this.queue.getJobCounts('waiting', 'active', 'completed', 'failed', 'delayed');
    return {
      waiting: c.waiting ?? 0,
      active: c.active ?? 0,
      completed: c.completed ?? 0,
      failed: c.failed ?? 0,
      delayed: c.delayed ?? 0,
    };
  }

  async close(): Promise<void> {
    await this.worker?.close();
    await this.queue.close();
  }
}

export interface BullMQQueueFactory extends QueueFactory {
  closeAll(): Promise<void>;
  /** Round-trips a PING to Redis (readiness probes). Rejects when Redis is unreachable. */
  ping(): Promise<void>;
}

export function createBullMQQueueFactory(options: {
  redisUrl: string;
  prefix?: string;
  onError?: QueueErrorHandler;
}): BullMQQueueFactory {
  const connection = new Redis(options.redisUrl, { maxRetriesPerRequest: null, lazyConnect: false });
  const queues = new Map<string, BullMQQueue<unknown>>();
  const factory = (<T>(name: string): QueuePrimitive<T> => {
    let q = queues.get(name);
    if (!q) {
      q = new BullMQQueue<unknown>(name, { connection, prefix: options.prefix, onError: options.onError });
      queues.set(name, q);
    }
    return q as unknown as QueuePrimitive<T>;
  }) as BullMQQueueFactory;
  factory.closeAll = async () => {
    await Promise.all([...queues.values()].map((q) => q.close()));
    connection.disconnect();
  };
  factory.ping = async () => {
    await connection.ping();
  };
  return factory;
}
