import { afterEach, describe, expect, it, vi } from 'vitest';
import { currentCorrelationId, runWithCorrelation } from '../correlation';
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
    await q.add('j', null, { attempts: 3, backoff: false });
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
    await q.add('j', null, { attempts: 2, backoff: false });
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

  it('defaults to 5 attempts and lets a permanently failed jobId be re-enqueued', async () => {
    const finals: boolean[] = [];
    const q = new MemoryQueue<string>('requeue', { enableTimers: false, onError: (f) => finals.push(f.final) });
    let healthy = false;
    let calls = 0;
    q.process(() => {
      calls += 1;
      if (!healthy) throw new Error('downstream not ready');
    });
    await q.add('j', 'x', { jobId: 'report:1' });
    await q.drain();
    expect(calls).toBe(5);
    expect(finals).toEqual([false, false, false, false, true]);
    expect((await q.counts()).failed).toBe(1);

    healthy = true;
    const again = await q.add('j', 'x', { jobId: 'report:1' });
    await q.drain();
    expect(again.deduped).toBe(false);
    expect(calls).toBe(6);
    expect((await q.counts()).completed).toBe(1);
    expect((await q.add('j', 'x', { jobId: 'report:1' })).deduped).toBe(true);
  });

  it('timer-less queues with a virtual clock hold retries until the backoff has elapsed', async () => {
    let now = 0;
    const q = new MemoryQueue<null>('virtual', { enableTimers: false, clock: () => now, onError: () => undefined });
    let calls = 0;
    q.process(() => {
      calls += 1;
      if (calls === 1) throw new Error('first attempt fails');
    });
    await q.add('j', null, { backoff: { type: 'exponential', delayMs: 1000 } });
    await q.drain();
    expect(calls).toBe(1);
    expect((await q.counts()).delayed).toBe(1);
    now = 999;
    await q.drain();
    expect(calls).toBe(1);
    now = 1000;
    await q.drain();
    expect(calls).toBe(2);
    expect((await q.counts()).completed).toBe(1);
  });

  it('runs each job inside the correlation id captured at add() time', async () => {
    const q = new MemoryQueue<number>('corr');
    const seen: Array<string | null> = [];
    q.process(() => {
      seen.push(currentCorrelationId());
    });
    await runWithCorrelation('req-1', () => q.add('n', 1));
    await q.add('n', 2, { correlationId: 'explicit' });
    await q.add('n', 3);
    await q.drain();
    expect(seen).toEqual(['req-1', 'explicit', null]);
  });
});
