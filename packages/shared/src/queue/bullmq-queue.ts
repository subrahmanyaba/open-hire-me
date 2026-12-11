import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import { Redis } from 'ioredis';
import type {
  AddOptions,
  AddResult,
  ProcessOptions,
  QueueCounts,
  QueueErrorHandler,
  QueueFactory,
  QueueHandler,
  QueuePrimitive,
  RepeatOptions,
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
        // Keep completed/failed job ids so jobId dedupe holds across re-runs.
        removeOnComplete: { age: 7 * 24 * 3600, count: 50_000 },
        removeOnFail: { age: 14 * 24 * 3600 },
      },
    });
  }

  async add(name: string, data: T, options: AddOptions = {}): Promise<AddResult> {
    const jobId = options.jobId !== undefined ? toBullJobId(options.jobId) : undefined;
    if (jobId) {
      const existing = await this.queue.getJob(jobId);
      if (existing) return { id: options.jobId!, deduped: true };
    }
    const job = await this.queue.add(name, data, {
      jobId,
      delay: options.delayMs,
      attempts: options.attempts ?? 1,
      backoff: options.attempts && options.attempts > 1 ? { type: 'exponential', delay: 1000 } : undefined,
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
      async (job) =>
        handler({ id: String(job.id), name: job.name, data: job.data as T, attemptsMade: job.attemptsMade }),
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
      this.onError?.({
        queue: this.name,
        jobId: String(job.id),
        name: job.name,
        error,
        attemptsMade: job.attemptsMade,
        final: job.attemptsMade >= attempts,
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
  return factory;
}
