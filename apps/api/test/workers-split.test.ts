/**
 * API / worker split: WORKER_FEATURES selects which features' workers a process runs, and the subscriptions of
 * the other features are *declared* so events dispatched by this worker still reach them (in their own queue).
 */
import { describe, expect, it } from 'vitest';
import type { MemoryQueue } from '@platform/shared';
import { loadConfig, WORKER_FEATURE_NAMES } from '../src/core/config';
import { createTestContext } from '../src/core/container';
import { EVENTS } from '../src/core/contracts';
import { startWorkers } from '../src/core/workers';

describe('WORKER_FEATURES config', () => {
  it('defaults to every feature and forces all features with memory queues', () => {
    expect(loadConfig({}).workerFeatures).toEqual([...WORKER_FEATURE_NAMES]);
    expect(loadConfig({ QUEUE_DRIVER: 'memory', WORKER_FEATURES: 'outreach' }).workerFeatures).toEqual([...WORKER_FEATURE_NAMES]);
    expect(loadConfig({ QUEUE_DRIVER: 'bullmq', WORKER_FEATURES: 'outreach, interview' }).workerFeatures).toEqual(['outreach', 'interview']);
  });

  it('rejects unknown feature names', () => {
    expect(() => loadConfig({ QUEUE_DRIVER: 'bullmq', WORKER_FEATURES: 'outreach,billing' })).toThrow(/unknown feature/);
  });

  it('defaults the strong Anthropic model to claude-opus-5-5 and maps agents onto gateway purposes', () => {
    const config = loadConfig({});
    expect(config.anthropicModel).toBe('claude-opus-5-5');
    expect(config.llmGateway.routes.OnboardingAgent).toEqual({ purpose: 'extract' });
    expect(config.llmGateway.routes['LiveInterviewAgent.plan']).toEqual({ purpose: 'converse', effort: 'medium' });
    const overridden = loadConfig({ LLM_MODEL_ROUTES: '{"OnboardingAgent":{"purpose":"compose"}}' });
    expect(overridden.llmGateway.routes.OnboardingAgent).toEqual({ purpose: 'compose' });
  });
});

describe('startWorkers with a subset of features', () => {
  it('runs only the listed features and declares the others for fan-out', async () => {
    const ctx = createTestContext({ config: { workerFeatures: ['outreach', 'interview'] } });
    const handle = await startWorkers(ctx);
    expect(handle.features).toEqual(['outreach', 'interview']);
    expect(handle.declared).toEqual(['onboarding', 'sourcing', 'matching', 'client-feedback', 'privacy']);

    // matching runs elsewhere: its delivery waits in its own queue instead of being processed (or lost) here.
    await ctx.eventBus.publish(EVENTS.SOURCING_BATCH_COMPLETED, { batchId: 'b1', jobIds: [], sourcedCandidateIds: [] });
    await ctx.settle();
    const matchingQueue = ctx.queue.queues.get(ctx.eventBus.deliveryQueueName('matching:enqueue-pairs')) as MemoryQueue<unknown>;
    expect((await matchingQueue.counts()).waiting).toBe(1);
    // ...and no sourcing cron was registered by the dry run.
    expect([...ctx.queue.queues.values()].some((q) => (q as MemoryQueue<unknown>).isBusy())).toBe(false);
    await ctx.close();
  });
});

describe('readiness', () => {
  it('reports memory drivers and the mock LLM as ready', async () => {
    const ctx = createTestContext();
    const r = await ctx.readiness();
    expect(r.ok).toBe(true);
    expect(Object.keys(r.checks)).toEqual(['database', 'queue', 'llm']);
    await ctx.close();
  });
});
