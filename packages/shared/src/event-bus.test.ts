import { describe, expect, it, vi } from 'vitest';
import { currentCorrelationId, runWithCorrelation } from './correlation';
import { EventBus, type EventEnvelope } from './event-bus';
import { createMemoryQueueFactory, MemoryQueue } from './queue/memory-queue';
import type { QueueFailure } from './queue/types';

type Events = { THING_CREATED: { id: string }; THING_DELETED: { id: string } };

function makeBus(onHandlerError?: (e: unknown) => void) {
  const queue = new MemoryQueue<EventEnvelope>('events');
  const bus = new EventBus<Events>(queue, {
    clock: () => new Date('2026-01-01T00:00:00Z'),
    onHandlerError: onHandlerError ? (e) => onHandlerError(e) : undefined,
  });
  return { bus, queue };
}

describe('EventBus', () => {
  it('delivers payloads to every subscriber of the event only', async () => {
    const { bus } = makeBus();
    const a = vi.fn();
    const b = vi.fn();
    const other = vi.fn();
    bus.subscribe('THING_CREATED', a);
    bus.subscribe('THING_CREATED', b);
    bus.subscribe('THING_DELETED', other);
    await bus.publish('THING_CREATED', { id: '1' });
    await bus.drain();
    expect(a).toHaveBeenCalledWith({ id: '1' }, expect.objectContaining({ event: 'THING_CREATED', publishedAt: '2026-01-01T00:00:00.000Z' }));
    expect(b).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
  });

  it('dedupes publishes that share an idempotency key', async () => {
    const { bus } = makeBus();
    const h = vi.fn();
    bus.subscribe('THING_CREATED', h);
    const first = await bus.publish('THING_CREATED', { id: '1' }, { idempotencyKey: 'k1' });
    const second = await bus.publish('THING_CREATED', { id: '1' }, { idempotencyKey: 'k1' });
    await bus.drain();
    expect(first.deduped).toBe(false);
    expect(second.deduped).toBe(true);
    expect(h).toHaveBeenCalledTimes(1);
  });

  it('isolates failing subscribers: the failure is retried on its own queue and dead-lettered after max attempts', async () => {
    const failures: QueueFailure[] = [];
    const factory = createMemoryQueueFactory({ enableTimers: false, onError: (f) => failures.push(f) });
    const errors: Array<{ subscriber: string; attempt: number; final: boolean }> = [];
    const bus = new EventBus<Events>(factory<EventEnvelope>('events'), {
      queueFactory: factory,
      deliveryAttempts: 3,
      onHandlerError: (_e, _env, subscriber, info) => errors.push({ subscriber, ...info }),
    });
    const ok = vi.fn();
    const bad = vi.fn(() => {
      throw new Error('bad subscriber');
    });
    bus.subscribe('THING_CREATED', bad, { name: 'bad' });
    bus.subscribe('THING_CREATED', ok, { name: 'ok' });
    await bus.publish('THING_CREATED', { id: '2' });
    await factory.drainAll();
    expect(ok).toHaveBeenCalledTimes(1);
    expect(bad).toHaveBeenCalledTimes(3);
    expect(errors.map((e) => e.final)).toEqual([false, false, true]);
    const final = failures.filter((f) => f.final);
    expect(final).toHaveLength(1);
    expect(final[0]!.queue).toBe(bus.deliveryQueueName('bad'));
    expect((final[0]!.data as { envelope: EventEnvelope }).envelope.payload).toEqual({ id: '2' });
  });

  it('stamps envelopes with a schema version and the correlation id, and runs handlers inside it', async () => {
    const { bus } = makeBus();
    const seen: Array<{ meta: string | null; ctx: string | null; v: number }> = [];
    bus.subscribe('THING_CREATED', (_p, meta) => {
      seen.push({ meta: meta.correlationId, ctx: currentCorrelationId(), v: meta.v });
    });
    await runWithCorrelation('corr-1', () => bus.publish('THING_CREATED', { id: '1' }));
    await bus.publish('THING_CREATED', { id: '2' }, { correlationId: 'corr-2' });
    await bus.drain();
    expect(seen).toEqual([
      { meta: 'corr-1', ctx: 'corr-1', v: 1 },
      { meta: 'corr-2', ctx: 'corr-2', v: 1 },
    ]);
  });

  it('supports unsubscribe and buffers events published before subscription', async () => {
    const { bus } = makeBus();
    await bus.publish('THING_DELETED', { id: 'early' });
    const h = vi.fn();
    const off = bus.subscribe('THING_DELETED', h);
    await bus.drain();
    expect(h).toHaveBeenCalledWith({ id: 'early' }, expect.anything());
    off();
    await bus.publish('THING_DELETED', { id: 'late' });
    await bus.drain();
    expect(h).toHaveBeenCalledTimes(1);
    expect(bus.subscriberCount('THING_DELETED')).toBe(0);
  });

  it('fans out to declared (remote) subscribers without consuming their queue', async () => {
    const factory = createMemoryQueueFactory({ enableTimers: false });
    const bus = new EventBus<Events>(factory<EventEnvelope>('events'), { queueFactory: factory });
    const local = vi.fn();
    bus.subscribe('THING_CREATED', local, { name: 'local' });
    bus.declare('THING_CREATED', 'remote');
    bus.declare('THING_DELETED', 'remote-other');
    await bus.publish('THING_CREATED', { id: '1' });
    await bus.drain();
    expect(local).toHaveBeenCalledTimes(1);
    // The remote subscriber's delivery waits in its own queue for the process that owns it.
    expect((await factory(bus.deliveryQueueName('remote')).counts()).waiting).toBe(1);
    expect((await factory(bus.deliveryQueueName('remote-other')).counts()).waiting).toBe(0);
  });
});
