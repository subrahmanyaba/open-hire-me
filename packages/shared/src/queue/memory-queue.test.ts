import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryQueueFactory, MemoryQueue } from './memory-queue';

describe('MemoryQueue', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('processes jobs in order and drains', async () => {
    const q = new MemoryQueue<number>('nums');
    const seen: number[] = [];
    q.process(async (job) => {
      seen.push(job.data);
    });
    await q.add('n', 1);
    await q.add('n', 2);
    await q.add('n', 3);
    await q.drain();
    expect(seen).toEqual([1, 2, 3]);
    expect((await q.counts()).completed).toBe(3);
  });

  it('dedupes on jobId, including after completion', async () => {
    const q = new MemoryQueue<string>('dedupe');
    const handler = vi.fn();
    q.process(handler);
    const a = await q.add('send', 'x', { jobId: 'send:1' });
    const b = await q.add('send', 'x', { jobId: 'send:1' });
    await q.drain();
    const c = await q.add('send', 'x', { jobId: 'send:1' });
    await q.drain();
    expect(a).toEqual({ id: 'send:1', deduped: false });
    expect(b.deduped).toBe(true);
    expect(c.deduped).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('retries failed jobs up to attempts and reports failures', async () => {
    const failures: boolean[] = [];
    const q = new MemoryQueue<null>('retry', { onError: (f) => failures.push(f.final) });
    let calls = 0;
    q.process(async () => {
      calls += 1;
      if (calls < 3) throw new Error('boom');
    });
    await q.add('j', null, { attempts: 3 });
    await q.drain();
    expect(calls).toBe(3);
    expect(failures).toEqual([false, false]);
    expect((await q.counts()).completed).toBe(1);
  });

  it('marks jobs failed after exhausting attempts', async () => {
    const q = new MemoryQueue<null>('fail', { onError: () => undefined });
    q.process(() => {
      throw new Error('always');
    });
    await q.add('j', null, { attempts: 2 });
    await q.drain();
    expect((await q.counts()).failed).toBe(1);
  });

  it('holds jobs until a processor is attached', async () => {
    const q = new MemoryQueue<number>('late');
    await q.add('n', 7);
    await q.drain(); // no processor -> resolves immediately
    const seen: number[] = [];
    q.process((job) => {
      seen.push(job.data);
    });
    await q.drain();
    expect(seen).toEqual([7]);
  });

  it('repeat() fires on interval with real timers semantics (fake timers)', async () => {
    vi.useFakeTimers();
    const q = new MemoryQueue<{ tick: string }>('cron');
    const seen: string[] = [];
    q.process((job) => {
      seen.push(job.id);
    });
    await q.repeat('tick', { tick: 'x' }, { every: 1000, key: 'tick-cron' });
    await q.repeat('tick', { tick: 'x' }, { every: 1000, key: 'tick-cron' }); // idempotent
    expect(q.repeatables()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3000);
    await q.drain();
    expect(seen).toEqual(['repeat:tick-cron:1', 'repeat:tick-cron:2', 'repeat:tick-cron:3']);
    await q.removeRepeat('tick-cron');
    await vi.advanceTimersByTimeAsync(5000);
    expect(seen).toHaveLength(3);
    await q.close();
  });

  it('repeat() without timers can be triggered manually', async () => {
    const q = new MemoryQueue<number>('manual', { enableTimers: false });
    const seen: string[] = [];
    q.process((job) => {
      seen.push(job.name);
    });
    await q.repeat('sweep', 1, { every: 50, immediately: true });
    await q.triggerRepeat('sweep');
    await q.drain();
    expect(seen).toEqual(['sweep', 'sweep']);
  });

  it('factory shares instances per name and drainAll settles chained work', async () => {
    const factory = createMemoryQueueFactory();
    const a = factory<number>('a');
    const b = factory<number>('b');
    expect(factory<number>('a')).toBe(a);
    const out: number[] = [];
    a.process(async (job) => {
      await b.add('next', job.data * 10);
    });
    b.process((job) => {
      out.push(job.data);
    });
    await a.add('first', 1);
    await a.add('first', 2);
    await factory.drainAll();
    expect(out).toEqual([10, 20]);
    await factory.closeAll();
  });
});
