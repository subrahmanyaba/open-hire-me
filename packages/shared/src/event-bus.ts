import { createId } from './ids';
import type { QueuePrimitive } from './queue/types';

export interface EventEnvelope<P = unknown> {
  event: string;
  eventId: string;
  payload: P;
  publishedAt: string;
}

export interface EventMeta {
  event: string;
  eventId: string;
  publishedAt: string;
}

export type EventHandler<P> = (payload: P, meta: EventMeta) => Promise<void> | void;

export interface PublishOptions {
  /** Dedupe key: publishing twice with the same key delivers once. */
  idempotencyKey?: string;
}

export interface EventBusOptions {
  clock?: () => Date;
  /** Called when a subscriber throws. Other subscribers still run; the event is not redelivered. */
  onHandlerError?: (error: unknown, envelope: EventEnvelope, subscriber: string) => void;
}

/**
 * Typed publish/subscribe over a QueuePrimitive (one queue carries all events, so delivery is durable
 * with the BullMQ driver and in-process with the memory driver). Subscribers should do small, idempotent
 * work - typically enqueue a job on their own queue with a deterministic jobId.
 *
 * Consumption starts lazily on the first `subscribe()` call, so a process that only publishes
 * (e.g. an API-only node) never steals events from the worker node.
 */
export class EventBus<Events extends Record<string, unknown> = Record<string, unknown>> {
  private readonly handlers = new Map<string, Array<{ name: string; fn: EventHandler<unknown> }>>();
  private started = false;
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
    const envelope: EventEnvelope<Events[K]> = {
      event,
      eventId,
      payload,
      publishedAt: this.clock().toISOString(),
    };
    const res = await this.queue.add(event, envelope as EventEnvelope, {
      jobId: options.idempotencyKey ? `event:${event}:${options.idempotencyKey}` : undefined,
    });
    return { eventId, deduped: res.deduped };
  }

  /** Registers a handler; returns an unsubscribe function. */
  subscribe<K extends keyof Events & string>(
    event: K,
    handler: EventHandler<Events[K]>,
    options: { name?: string } = {},
  ): () => void {
    const list = this.handlers.get(event) ?? [];
    const entry = { name: options.name ?? `${event}#${list.length + 1}`, fn: handler as EventHandler<unknown> };
    list.push(entry);
    this.handlers.set(event, list);
    this.start();
    return () => {
      const current = this.handlers.get(event) ?? [];
      this.handlers.set(
        event,
        current.filter((h) => h !== entry),
      );
    };
  }

  subscriberCount(event: keyof Events & string): number {
    return this.handlers.get(event)?.length ?? 0;
  }

  /** Starts consuming events (idempotent). Called automatically by subscribe(). */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.queue.process(async (job) => {
      const envelope = job.data;
      const meta: EventMeta = {
        event: envelope.event,
        eventId: envelope.eventId,
        publishedAt: envelope.publishedAt,
      };
      for (const h of [...(this.handlers.get(envelope.event) ?? [])]) {
        try {
          await h.fn(envelope.payload, meta);
        } catch (error) {
          if (this.options.onHandlerError) this.options.onHandlerError(error, envelope, h.name);
          else console.error(`[event-bus] subscriber '${h.name}' failed for ${envelope.event}`, error);
        }
      }
    });
  }

  /** Waits until all published events have been dispatched. */
  async drain(timeoutMs?: number): Promise<void> {
    await this.queue.drain(timeoutMs);
  }
}
