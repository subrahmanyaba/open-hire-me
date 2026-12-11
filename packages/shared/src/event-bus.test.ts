import { describe, expect, it, vi } from 'vitest';
import { EventBus, type EventEnvelope } from './event-bus';
import { MemoryQueue } from './queue/memory-queue';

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

  it('isolates failing subscribers', async () => {
    const errors: unknown[] = [];
    const { bus } = makeBus((e) => errors.push(e));
    const ok = vi.fn();
    bus.subscribe('THING_CREATED', () => {
      throw new Error('bad subscriber');
    });
    bus.subscribe('THING_CREATED', ok);
    await bus.publish('THING_CREATED', { id: '2' });
    await bus.drain();
    expect(ok).toHaveBeenCalledTimes(1);
    expect(errors).toHaveLength(1);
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
});
