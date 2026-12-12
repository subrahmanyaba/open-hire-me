import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  type AgentExecution,
  BaseAgent,
  InvalidTransitionError,
  type MemoryQueue,
  NotFoundError,
  parseOrThrow,
  StateMachine,
} from '@platform/shared';
import { loadConfig } from '../src/core/config';
import { createContainer, TEST_NOW } from '../src/core/container';
import {
  EVENTS,
  IDEMPOTENCY,
  JOB_TRANSITIONS,
  MATCH_TRANSITIONS,
  QUEUES,
  byMode,
  type FeatureModule,
} from '../src/core/contracts';
import { buildTestApp, type TestApp } from './helpers';

class EchoAgent extends BaseAgent<{ q: string }, string> {
  readonly name = 'EchoAgent';
  readonly featureName = 'core-test';
  protected async execute(input: { q: string }, exec: AgentExecution) {
    const res = await exec.complete({ messages: [{ role: 'user', content: input.q }] });
    return res.text;
  }
}

/** A throwaway feature that exercises the platform the way real features will. */
const probeFeature: FeatureModule = {
  name: 'probe',
  async registerRoutes(app, ctx) {
    app.post('/probe/validate', async (req) => parseOrThrow(z.object({ n: z.number() }), req.body));
    app.get('/probe/missing', async () => {
      throw new NotFoundError('Thing', 'x1');
    });
    app.post('/probe/transition', async () => {
      StateMachine.fromTable('match', MATCH_TRANSITIONS).transition('SOURCED', 'HIRED');
    });
    app.post('/probe/agent', async (_req) => {
      const agent = new EchoAgent({ llm: ctx.llm, agentRuns: ctx.agentRuns, clock: ctx.clock });
      return { text: await agent.run({ q: 'hi' }, { jobId: 'job-1', candidateId: 'cand-1' }) };
    });
    app.post('/probe/empty', async (req) => ({ body: req.body ?? null }));
  },
  async registerWorkers(ctx) {
    ctx.eventBus.subscribe(EVENTS.JOB_ONBOARDED, async ({ jobId }) => {
      await ctx.queue(QUEUES.SOURCING).add('count', { jobId }, { jobId: `probe:${jobId}` });
    });
    ctx.queue<{ jobId: string }>(QUEUES.SOURCING).process(async (job) => {
      await ctx.audit.log({ actor: 'system', action: 'PROBED', entityType: 'Job', entityId: job.data.jobId });
    });
  },
};

describe('core platform', () => {
  let t: TestApp;
  afterEach(async () => {
    await t?.close();
  });

  it('GET /api/health reports memory mode and mock llm', async () => {
    t = await buildTestApp();
    const res = await t.app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'ok', dataDriver: 'memory', queueDriver: 'memory', llm: { provider: 'mock' }, time: TEST_NOW });
  });

  it('maps validation, not-found, invalid-transition and unknown routes to { error }', async () => {
    t = await buildTestApp({ features: [probeFeature] });
    const bad = await t.app.inject({ method: 'POST', url: '/api/probe/validate', payload: { n: 'x' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('VALIDATION_ERROR');

    const nf = await t.app.inject({ method: 'GET', url: '/api/probe/missing' });
    expect(nf.statusCode).toBe(404);
    expect(nf.json()).toMatchObject({ error: { code: 'NOT_FOUND', message: "Thing 'x1' not found" } });

    const conflict = await t.app.inject({ method: 'POST', url: '/api/probe/transition' });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe('INVALID_TRANSITION');

    const missing = await t.app.inject({ method: 'GET', url: '/api/nope' });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('NOT_FOUND');

    const empty = await t.app.inject({ method: 'POST', url: '/api/probe/empty', headers: { 'content-type': 'application/json' } });
    expect(empty.statusCode).toBe(200);

    const malformed = await t.app.inject({
      method: 'POST',
      url: '/api/probe/empty',
      headers: { 'content-type': 'application/json' },
      payload: '{nope',
    });
    expect(malformed.statusCode).toBe(400);
  });

  it('agent runs land in memory.AgentRun and are queryable via /api/agent-runs', async () => {
    t = await buildTestApp({ features: [probeFeature] });
    await t.app.inject({ method: 'POST', url: '/api/probe/agent' });
    expect(t.ctx.memory.AgentRun).toHaveLength(1);
    const res = await t.app.inject({ method: 'GET', url: '/api/agent-runs?candidateId=cand-1&limit=5' });
    const { items } = res.json();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ agentName: 'EchoAgent', featureName: 'core-test', jobId: 'job-1', status: 'SUCCESS' });
    expect(items[0].tokensUsed).toBeGreaterThan(0);
    const none = await t.app.inject({ method: 'GET', url: '/api/agent-runs?jobId=other' });
    expect(none.json().items).toEqual([]);
  });

  it('events flow through workers into queues and audit logs (settle)', async () => {
    t = await buildTestApp({ features: [probeFeature] });
    await t.ctx.eventBus.publish(EVENTS.JOB_ONBOARDED, { jobId: 'j1' });
    await t.ctx.eventBus.publish(EVENTS.JOB_ONBOARDED, { jobId: 'j1' }); // queue jobId dedupes the work
    await t.ctx.settle();
    expect(t.ctx.memory.AuditLog).toHaveLength(1);
    const res = await t.app.inject({ method: 'GET', url: '/api/audit-logs?entityId=j1' });
    expect(res.json().items[0]).toMatchObject({ action: 'PROBED', entityType: 'Job', createdAt: TEST_NOW });
  });

  it('pipeline summary counts every state (zero-filled)', async () => {
    t = await buildTestApp();
    const now = t.ctx.clock();
    t.ctx.memory.Job.push({
      id: 'j1', title: 'T', client: 'C', rawDescription: 'd', constraints: {}, criteria: null, rubric: null,
      booleanQueries: [], state: 'ACTIVE_SOURCING', embeddingJson: null, onboardedAt: now, lastSourcedAt: null,
      createdBy: null, createdAt: now, updatedAt: now,
    });
    const res = await t.app.inject({ method: 'GET', url: '/api/pipeline/summary' });
    const body = res.json();
    expect(body.jobs).toMatchObject({ DRAFT: 0, ACTIVE_SOURCING: 1, PAUSED: 0, CLOSED: 0 });
    expect(Object.keys(body.matches)).toHaveLength(11);
    expect(body.totals.jobs).toBe(1);
  });

  it('test context clock is fixed and controllable', async () => {
    t = await buildTestApp();
    expect(t.ctx.clock().toISOString()).toBe(TEST_NOW);
    t.ctx.advanceTime(3_600_000);
    expect(t.ctx.clock().toISOString()).toBe('2026-12-11T10:00:00.000Z');
  });

  it('memory queues expose repeatables for deterministic cron in tests', async () => {
    t = await buildTestApp();
    // Dedicated queue: feature queues (e.g. sourcing) already have their processors registered.
    const q = t.ctx.queue<{ n: number }>('core-test-cron');
    const seen: string[] = [];
    q.process((job) => {
      seen.push(job.id);
    });
    await q.repeat('sweep', { n: 1 }, { every: t.ctx.config.sourcingCronEveryMs, key: 'test-cron' });
    await (t.ctx.queue.queues.get('core-test-cron') as MemoryQueue).triggerRepeat('test-cron');
    await t.ctx.settle();
    expect(seen).toEqual(['repeat:test-cron:1']);
  });
});

describe('contracts', () => {
  it('transition tables follow docs/CONTRACTS.md', () => {
    const job = StateMachine.fromTable('job', JOB_TRANSITIONS);
    expect(job.can('ACTIVE_SOURCING', 'PAUSED')).toBe(true);
    expect(job.can('PAUSED', 'ACTIVE_SOURCING')).toBe(true);
    expect(job.can('ACTIVE_SOURCING', 'CLOSED')).toBe(true);
    expect(job.isTerminal('CLOSED')).toBe(true);

    const match = StateMachine.fromTable('match', MATCH_TRANSITIONS);
    const happy = ['SOURCED', 'MATCHED', 'PENDING_HITL_APPROVAL', 'OUTREACH_SENT', 'ACKNOWLEDGED', 'SLOT_SELECTED',
      'INTERVIEW_IN_PROGRESS', 'SCORED', 'CLIENT_NOTIFIED', 'HIRED'] as const;
    for (let i = 0; i + 1 < happy.length; i++) expect(match.transition(happy[i]!, happy[i + 1]!)).toBe(happy[i + 1]);
    for (const s of ['MATCHED', 'PENDING_HITL_APPROVAL', 'OUTREACH_SENT', 'SCORED', 'CLIENT_NOTIFIED'] as const) {
      expect(match.can(s, 'REJECTED')).toBe(true);
    }
    expect(() => match.transition('OUTREACH_SENT', 'SLOT_SELECTED')).toThrow(InvalidTransitionError);
  });

  it('idempotency keys are deterministic', () => {
    expect(IDEMPOTENCY.match('j', 'c')).toBe('match:j:c');
    expect(IDEMPOTENCY.outreachInitial('m')).toBe('outreach:m:initial');
  });

  it('byMode picks the memory implementation in memory mode', () => {
    const ctx = createContainer(loadConfig({ DATA_DRIVER: 'memory', QUEUE_DRIVER: 'memory' }));
    expect(byMode(ctx, { prisma: () => 'prisma', memory: () => 'memory' })).toBe('memory');
    expect(ctx.mode).toBe('memory');
  });

  it('loadConfig applies defaults and infers the data driver', () => {
    const c = loadConfig({ DATABASE_URL: 'postgresql://x', QUEUE_DRIVER: 'bullmq', RUN_WORKERS: 'false', MOCK_LLM_MODE: 'false' });
    expect(c).toMatchObject({
      dataDriver: 'prisma',
      queueDriver: 'bullmq',
      runWorkers: false,
      mockLlm: false,
      sourcingCronEveryMs: 300000,
      sourcingBatchThreshold: 3,
      scheduleLinkTtlHours: 72,
      anthropicModel: 'claude-opus-5-5',
    });
    expect(loadConfig({}).dataDriver).toBe('memory');
  });
});
