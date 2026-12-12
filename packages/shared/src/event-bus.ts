import { currentCorrelationId, runWithCorrelation } from './correlation';
import { createId } from './ids';
import { MemoryQueue } from './queue/memory-queue';
import { DEFAULT_JOB_ATTEMPTS, type Backoff, type QueueFactory, type QueuePrimitive } from './queue/types';

/** Envelope schema version. Bump when the envelope (not a payload) changes shape. */
export const EVENT_ENVELOPE_VERSION = 1;

export interface EventEnvelope<P = unknown> {
  /** Envelope schema version. */
  v: number;
  event: string;
  eventId: string;
  payload: P;
  publishedAt: string;
  /** Request/workflow correlation id (propagated to every handler and the jobs it enqueues). */
  correlationId: string | null;
}

export interface EventMeta {
  event: string;
  eventId: string;
  publishedAt: string;
  v: number;
  correlationId: string | null;
  /** Subscriber name receiving this delivery. */
  subscriber: string;
  /** 1-based delivery attempt for this subscriber. */
  attempt: number;
}

export type EventHandler<P> = (payload: P, meta: EventMeta) => Promise<void> | void;

export interface PublishOptions {
  /** Dedupe key: publishing twice with the same key delivers once. */
  idempotencyKey?: string;
  /** Correlation id for the envelope (default: the current async context's id). */
  correlationId?: string | null;
}

export interface HandlerErrorInfo {
  attempt: number;
  /** true when this was the last attempt (the delivery is dead-lettered by the queue's error handler). */
  final: boolean;
}

export interface EventBusOptions {
  clock?: () => Date;
  /** Called on every failed delivery attempt (the error is then rethrown so the delivery is retried). */
  onHandlerError?: (error: unknown, envelope: EventEnvelope, subscriber: string, info: HandlerErrorInfo) => void;
  /**
   * Creates the per-subscriber delivery queues. Required for the BullMQ driver; defaults to in-process
   * MemoryQueues when the bus queue is memory-backed.
   */
  queueFactory?: QueueFactory;
  /** Attempts per subscriber delivery (default DEFAULT_JOB_ATTEMPTS). */
  deliveryAttempts?: number;
  /** Backoff between delivery attempts (default: the queue driver's default exponential backoff). */
  deliveryBackoff?: Backoff | false;
}

export interface DeliveryJob {
  subscriber: string;
  envelope: EventEnvelope;
}

interface Subscription {
  name: string;
  event: string;
  fn: EventHandler<unknown>;
}

/** Name of the delivery queue that carries `subscriber`'s deliveries for the bus queue `busQueue`. */
export function deliveryQueueName(busQueue: string, subscriber: string): string {
  return `${busQueue}.${subscriber.replace(/[^A-Za-z0-9_.-]+/g, '-')}`;
}

function normalize(raw: EventEnvelope): EventEnvelope {
  return { ...raw, v: raw.v ?? EVENT_ENVELOPE_VERSION, correlationId: raw.correlationId ?? null };
}

/**
 * Typed publish/subscribe over QueuePrimitives, with per-subscriber delivery:
 *
 *   publish -> bus queue (one job per event, deduped by idempotency key)
 *           -> dispatcher fans out one delivery job per subscriber, each on that subscriber's OWN queue
 *           -> the subscriber runs with retries + backoff; its errors are rethrown (never swallowed), and after
 *              the last attempt the queue's error handler sees `final: true` (dead-letter).
 *
 * A failing or slow subscriber therefore retries independently and never blocks the others. Handlers run
 * inside the envelope's correlation id. Subscribers should still do small, idempotent work - typically
 * enqueue a job on their own queue with a deterministic jobId.
 *
 * Consumption starts lazily on the first `subscribe()` call, so a process that only publishes
 * (e.g. an API-only node) never steals events from the worker node.
 */
export class EventBus<Events extends Record<string, unknown> = Record<string, unknown>> {
  private readonly subscriptions = new Map<string, Subscription>();
  /** Subscribers handled by OTHER processes: dispatched to, never consumed here. */
  private readonly remote = new Map<string, { name: string; event: string }>();
  private readonly deliveryQueues = new Map<string, QueuePrimitive<DeliveryJob>>();
  private readonly consuming = new Set<string>();
  private started = false;
  private counter = 0;
  private readonly clock: () => Date;

  constructor(
    private readonly queue: QueuePrimitive<EventEnvelope>,
    private readonly options: EventBusOptions = {},
  ) {
    this.clock = options.clock ?? (() => new Date());
  }

  async publish<K extends keyof Events & string>(
    event: K,
    payload: Events[K],
    options: PublishOptions = {},
  ): Promise<{ eventId: string; deduped: boolean }> {
    const eventId = options.idempotencyKey ?? createId('evt');
    const correlationId = options.correlationId !== undefined ? options.correlationId : currentCorrelationId();
    const envelope: EventEnvelope<Events[K]> = {
      v: EVENT_ENVELOPE_VERSION,
      event,
      eventId,
      payload,
      publishedAt: this.clock().toISOString(),
      correlationId,
    };
    const res = await this.queue.add(event, envelope as EventEnvelope, {
      jobId: options.idempotencyKey ? `event:${event}:${options.idempotencyKey}` : undefined,
      correlationId,
    });
    return { eventId, deduped: res.deduped };
  }

  /** Registers a handler; returns an unsubscribe function. `name` must be unique per bus (it names the queue). */
  subscribe<K extends keyof Events & string>(
    event: K,
    handler: EventHandler<Events[K]>,
    options: { name?: string } = {},
  ): () => void {
    const name = options.name ?? `${event}#${++this.counter}`;
    if (this.subscriptions.has(name)) throw new Error(`EventBus: subscriber name '${name}' is already registered`);
    const sub: Subscription = { name, event, fn: handler as EventHandler<unknown> };
    this.subscriptions.set(name, sub);
    this.remote.delete(name);
    this.ensureDeliveryQueue(name, true);
    this.start();
    return () => {
      if (this.subscriptions.get(name) === sub) this.subscriptions.delete(name);
    };
  }

  /**
   * Declares a subscriber that runs in ANOTHER process (split worker deployment). The dispatcher here fans
   * events out to its delivery queue, but this process never consumes that queue - the owning worker does.
   * Without this, a worker group that dispatches an event would only deliver it to its own subscribers.
   */
  declare<K extends keyof Events & string>(event: K, name: string): void {
    if (this.subscriptions.has(name)) return;
    this.remote.set(name, { name, event });
    this.ensureDeliveryQueue(name, false);
  }

  subscriberCount(event: keyof Events & string): number {
    return [...this.subscriptions.values()].filter((s) => s.event === event).length;
  }

  /** Delivery queue name for a subscriber (for tests / dead-letter inspection). */
  deliveryQueueName(subscriber: string): string {
    return deliveryQueueName(this.queue.name, subscriber);
  }

  /** Starts consuming events (idempotent). Called automatically by subscribe(). */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.queue.process(async (job) => {
      const envelope = normalize(job.data);
      const targets = [...this.subscriptions.values(), ...this.remote.values()].filter((s) => s.event === envelope.event);
      for (const sub of targets) {
        await this.ensureDeliveryQueue(sub.name, this.subscriptions.has(sub.name)).add(
          'deliver',
          { subscriber: sub.name, envelope },
          {
            jobId: `${envelope.event}:${envelope.eventId}`,
            attempts: this.options.deliveryAttempts ?? DEFAULT_JOB_ATTEMPTS,
            ...(this.options.deliveryBackoff !== undefined ? { backoff: this.options.deliveryBackoff } : {}),
            correlationId: envelope.correlationId,
          },
        );
      }
    });
  }

  /** Waits until all published events have been dispatched and delivered (retries pending backoff excluded). */
  async drain(timeoutMs?: number): Promise<void> {
    for (let i = 0; i < 100; i++) {
      await this.queue.drain(timeoutMs);
      // Only queues consumed here: a declared (remote) subscriber's queue is drained by its own process.
      const local = [...this.deliveryQueues.entries()].filter(([name]) => this.consuming.has(name)).map(([, q]) => q);
      for (const q of local) await q.drain(timeoutMs);
      const counts = await Promise.all([this.queue, ...local].map((q) => q.counts()));
      if (counts.every((c) => c.waiting + c.active === 0)) return;
    }
  }

  private ensureDeliveryQueue(subscriber: string, consume = true): QueuePrimitive<DeliveryJob> {
    let q = this.deliveryQueues.get(subscriber);
    if (!q) {
      const name = deliveryQueueName(this.queue.name, subscriber);
      if (this.options.queueFactory) q = this.options.queueFactory<DeliveryJob>(name);
      else if (this.queue.driver === 'memory') q = new MemoryQueue<DeliveryJob>(name, { onError: () => undefined });
      else throw new Error('EventBus: a queueFactory is required for non-memory bus queues');
      this.deliveryQueues.set(subscriber, q);
    }
    if (!consume || this.consuming.has(subscriber)) return q;
    this.consuming.add(subscriber);
    q.process(async (job) => {
      const sub = this.subscriptions.get(job.data.subscriber);
      if (!sub) return; // unsubscribed since dispatch
      const envelope = normalize(job.data.envelope);
      const attempt = job.attemptsMade + 1;
      const maxAttempts = this.options.deliveryAttempts ?? DEFAULT_JOB_ATTEMPTS;
      const meta: EventMeta = {
        event: envelope.event,
        eventId: envelope.eventId,
        publishedAt: envelope.publishedAt,
        v: envelope.v,
        correlationId: envelope.correlationId,
        subscriber: sub.name,
        attempt,
      };
      await runWithCorrelation(envelope.correlationId, async () => {
        try {
          await sub.fn(envelope.payload, meta);
        } catch (error) {
          this.options.onHandlerError?.(error, envelope, sub.name, { attempt, final: attempt >= maxAttempts });
          throw error; // redelivered by the queue (retries + backoff), dead-lettered after the last attempt
        }
      });
    });
    return q;
  }
}
