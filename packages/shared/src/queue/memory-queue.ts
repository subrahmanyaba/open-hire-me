import { currentCorrelationId, runWithCorrelation } from '../correlation';
import {
  backoffDelay,
  DEFAULT_BACKOFF,
  DEFAULT_JOB_ATTEMPTS,
  type Backoff,
  type AddOptions,
  type AddResult,
  type ProcessOptions,
  type QueueCounts,
  type QueueErrorHandler,
  type QueueFactory,
  type QueueHandler,
  type QueueJob,
  type QueuePrimitive,
  type RepeatOptions,
} from './types';

export interface MemoryQueueOptions {
  /**
   * When false, `repeat()` registers schedules but never starts real intervals, and `delayMs` is ignored
   * (jobs run immediately). Use in tests; fire schedules explicitly with `triggerRepeat(key)`.
   * Default true.
   */
  enableTimers?: boolean;
  onError?: QueueErrorHandler;
  /**
   * Virtual clock (ms) for retry backoff when timers are disabled: a failed attempt becomes 'delayed' until
   * `clock()` passes its retry time (call `promoteDue()` / `drainAll()` after advancing the clock).
   * Without timers AND without a clock, retries are immediate.
   */
  clock?: () => number;
}

interface JobRecord<T> {
  job: QueueJob<T>;
  attempts: number;
  backoff: Backoff | false;
  state: 'delayed' | 'waiting' | 'active' | 'completed' | 'failed';
  /** Virtual-clock retry time (timer-less mode). */
  readyAt?: number;
}

interface RepeatRecord<T> {
  key: string;
  name: string;
  data: T;
  every: number;
  ticks: number;
  timer?: ReturnType<typeof setInterval>;
}

/** In-process queue with the same semantics as the BullMQ driver (jobId dedupe, retries, repeatables). */
export class MemoryQueue<T = unknown> implements QueuePrimitive<T> {
  readonly driver = 'memory' as const;
  private readonly jobs = new Map<string, JobRecord<T>>();
  private readonly waiting: JobRecord<T>[] = [];
  private readonly repeats = new Map<string, RepeatRecord<T>>();
  private readonly delayTimers = new Set<ReturnType<typeof setTimeout>>();
  private idleWaiters: Array<() => void> = [];
  private handler?: QueueHandler<T>;
  private concurrency = 1;
  private active = 0;
  private counter = 0;
  private pumpScheduled = false;
  private closed = false;
  private readonly enableTimers: boolean;
  private readonly onError?: QueueErrorHandler;
  private readonly clock?: () => number;

  constructor(
    readonly name: string,
    options: MemoryQueueOptions = {},
  ) {
    this.enableTimers = options.enableTimers ?? true;
    this.onError = options.onError;
    this.clock = options.clock;
  }

  async add(name: string, data: T, options: AddOptions = {}): Promise<AddResult> {
    if (options.jobId !== undefined) {
      const existing = this.jobs.get(options.jobId);
      // A permanently failed job does not block re-enqueueing the same idempotency key.
      if (existing && existing.state !== 'failed') return { id: options.jobId, deduped: true };
    }
    const id = options.jobId ?? `${this.name}:${name}:${++this.counter}`;
    const correlationId = options.correlationId !== undefined ? options.correlationId : currentCorrelationId();
    const record: JobRecord<T> = {
      job: { id, name, data, attemptsMade: 0, correlationId },
      attempts: Math.max(1, options.attempts ?? DEFAULT_JOB_ATTEMPTS),
      backoff: options.backoff === undefined ? DEFAULT_BACKOFF : options.backoff,
      state: 'waiting',
    };
    this.jobs.set(id, record);

    if (options.delayMs && options.delayMs > 0 && this.enableTimers) {
      record.state = 'delayed';
      const timer = setTimeout(() => {
        this.delayTimers.delete(timer);
        record.state = 'waiting';
        this.waiting.push(record);
        this.schedulePump();
      }, options.delayMs);
      timer.unref?.();
      this.delayTimers.add(timer);
    } else {
      this.waiting.push(record);
      this.schedulePump();
    }
    return { id, deduped: false };
  }

  async repeat(name: string, data: T, options: RepeatOptions): Promise<void> {
    if (!(options.every > 0)) throw new Error(`repeat(): 'every' must be > 0 (got ${options.every})`);
    const key = options.key ?? name;
    const existing = this.repeats.get(key);
    if (existing?.timer) clearInterval(existing.timer);
    const record: RepeatRecord<T> = { key, name, data, every: options.every, ticks: existing?.ticks ?? 0 };
    this.repeats.set(key, record);
    if (this.enableTimers) {
      record.timer = setInterval(() => void this.triggerRepeat(key), options.every);
      record.timer.unref?.();
    }
    if (options.immediately) await this.triggerRepeat(key);
  }

  async removeRepeat(key: string): Promise<void> {
    const r = this.repeats.get(key);
    if (r?.timer) clearInterval(r.timer);
    this.repeats.delete(key);
  }

  /** Memory-only: fires one tick of a repeatable schedule (deterministic cron in tests). */
  async triggerRepeat(key: string): Promise<AddResult> {
    const r = this.repeats.get(key);
    if (!r) throw new Error(`No repeatable '${key}' on queue '${this.name}'`);
    r.ticks += 1;
    return this.add(r.name, r.data, { jobId: `repeat:${key}:${r.ticks}` });
  }

  /** Memory-only: registered repeatable schedules. */
  repeatables(): Array<{ key: string; name: string; every: number; ticks: number }> {
    return [...this.repeats.values()].map(({ key, name, every, ticks }) => ({ key, name, every, ticks }));
  }

  /** Memory-only: snapshot of all jobs ever added (including completed/failed). */
  allJobs(): Array<QueueJob<T> & { state: JobRecord<T>['state'] }> {
    return [...this.jobs.values()].map((r) => ({ ...r.job, state: r.state }));
  }

  process(handler: QueueHandler<T>, options: ProcessOptions = {}): void {
    if (this.handler) throw new Error(`Queue '${this.name}' already has a processor`);
    this.handler = handler;
    this.concurrency = Math.max(1, options.concurrency ?? 1);
    this.schedulePump();
  }

  /** true while jobs are waiting or running and a processor exists to make progress. */
  isBusy(): boolean {
    return this.handler !== undefined && (this.waiting.length > 0 || this.active > 0);
  }

  /** Timer-less mode: moves retries whose virtual retry time has passed back to 'waiting'. Returns how many. */
  promoteDue(): number {
    if (!this.clock) return 0;
    const now = this.clock();
    let n = 0;
    for (const r of this.jobs.values()) {
      if (r.state === 'delayed' && r.readyAt !== undefined && r.readyAt <= now) {
        r.state = 'waiting';
        r.readyAt = undefined;
        this.waiting.push(r);
        n += 1;
      }
    }
    if (n > 0) this.schedulePump();
    return n;
  }

  async drain(timeoutMs = 10_000): Promise<void> {
    this.promoteDue();
    if (!this.isBusy()) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.idleWaiters = this.idleWaiters.filter((w) => w !== done);
        reject(new Error(`Queue '${this.name}' did not drain within ${timeoutMs}ms`));
      }, timeoutMs);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      this.idleWaiters.push(done);
    });
  }

  async counts(): Promise<QueueCounts> {
    const c: QueueCounts = { waiting: 0, active: 0, completed: 0, failed: 0, delayed: 0 };
    for (const r of this.jobs.values()) c[r.state] += 1;
    return c;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const r of this.repeats.values()) if (r.timer) clearInterval(r.timer);
    for (const t of this.delayTimers) clearTimeout(t);
    this.delayTimers.clear();
    this.handler = undefined;
    this.notifyIdle();
  }

  private schedulePump(): void {
    if (this.pumpScheduled || this.closed) return;
    this.pumpScheduled = true;
    // Microtask (not setImmediate) so fake timers in tests never stall the queue.
    void Promise.resolve().then(() => {
      this.pumpScheduled = false;
      this.pump();
    });
  }

  private pump(): void {
    const handler = this.handler;
    if (!handler || this.closed) return;
    while (this.active < this.concurrency && this.waiting.length > 0) {
      const record = this.waiting.shift()!;
      this.active += 1;
      record.state = 'active';
      void this.runJob(handler, record);
    }
    this.notifyIdle();
  }

  private async runJob(handler: QueueHandler<T>, record: JobRecord<T>): Promise<void> {
    try {
      await runWithCorrelation(record.job.correlationId, () => handler({ ...record.job }));
      record.state = 'completed';
    } catch (error) {
      record.job.attemptsMade += 1;
      const final = record.job.attemptsMade >= record.attempts;
      try {
        this.onError?.({
          queue: this.name,
          jobId: record.job.id,
          name: record.job.name,
          error,
          attemptsMade: record.job.attemptsMade,
          final,
          data: record.job.data,
          correlationId: record.job.correlationId ?? null,
        });
      } catch {
        // an error reporter must never wedge the queue
      }
      if (final) {
        record.state = 'failed';
      } else {
        this.scheduleRetry(record);
      }
    } finally {
      this.active -= 1;
      this.schedulePump();
      this.notifyIdle();
    }
  }

  private scheduleRetry(record: JobRecord<T>): void {
    const delay = backoffDelay(record.backoff, record.job.attemptsMade);
    if (delay > 0 && this.enableTimers && !this.closed) {
      record.state = 'delayed';
      const timer = setTimeout(() => {
        this.delayTimers.delete(timer);
        record.state = 'waiting';
        this.waiting.push(record);
        this.schedulePump();
      }, delay);
      timer.unref?.();
      this.delayTimers.add(timer);
      return;
    }
    if (delay > 0 && this.clock) {
      record.state = 'delayed';
      record.readyAt = this.clock() + delay;
      return;
    }
    record.state = 'waiting';
    this.waiting.push(record);
  }

  private notifyIdle(): void {
    if (this.isBusy() && !this.closed) return;
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const w of waiters) w();
  }
}

export interface MemoryQueueFactory extends QueueFactory {
  /** All queues created so far (by name). */
  readonly queues: ReadonlyMap<string, MemoryQueue<unknown>>;
  /** Drains every queue repeatedly until the whole system is idle (jobs may enqueue more jobs). */
  drainAll(timeoutMs?: number): Promise<void>;
  closeAll(): Promise<void>;
}

/** Queue factory that returns the SAME MemoryQueue instance per name (producers and consumers share it). */
export function createMemoryQueueFactory(options: MemoryQueueOptions = {}): MemoryQueueFactory {
  const queues = new Map<string, MemoryQueue<unknown>>();
  const factory = (<T>(name: string): QueuePrimitive<T> => {
    let q = queues.get(name);
    if (!q) {
      q = new MemoryQueue<unknown>(name, options);
      queues.set(name, q);
    }
    return q as unknown as QueuePrimitive<T>;
  }) as MemoryQueueFactory;

  Object.defineProperty(factory, 'queues', { get: () => queues });
  factory.drainAll = async (timeoutMs = 10_000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      // Let any scheduled microtask pumps run before inspecting state.
      for (const q of queues.values()) q.promoteDue();
      await Promise.resolve();
      const busy = [...queues.values()].filter((q) => q.isBusy());
      if (busy.length === 0) {
        // Flush a few microtask turns (timer-free so fake timers cannot stall us) and re-check.
        for (let i = 0; i < 10; i++) await Promise.resolve();
        if (![...queues.values()].some((q) => q.isBusy())) return;
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`drainAll timed out; busy: ${busy.map((q) => q.name).join(', ')}`);
      await Promise.all(busy.map((q) => q.drain(remaining)));
    }
  };
  factory.closeAll = async () => {
    await Promise.all([...queues.values()].map((q) => q.close()));
  };
  return factory;
}
