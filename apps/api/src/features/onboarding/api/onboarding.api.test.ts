import type { EventEnvelope, MemoryQueue } from '@platform/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { EVENTS_QUEUE, QUEUES } from '../../../core/contracts';
import { DEMO_RECRUITER } from '../../../core/seed/demo-data';
import { buildTestApp, type TestApp } from '../../../../test/helpers';
import { BACKEND_JD, ML_JD } from '../testing/jds';
import { DECOMPOSE_TOOL_NAME } from '../agent/prompts';
import { createOnboardingFeature } from '../index';
import { enqueueOnboarding } from '../workers/onboarding-worker';

let t: TestApp | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

/** Only the onboarding feature, so this suite is independent of sibling features' progress. */
const setup = async () => (t = await buildTestApp({ features: [createOnboardingFeature()] }));

const jobBody = {
  title: 'Senior Backend Engineer',
  client: 'Acme Pay',
  rawDescription: BACKEND_JD,
  constraints: { location: 'Berlin, Germany', remote: 'REMOTE', minYears: 5, salaryRange: { min: 90000, max: 120000, currency: 'EUR' } },
  createdBy: 'rita@recruit.test',
};

function publishedEvents(ctx: TestApp['ctx'], name: string) {
  const q = ctx.queue.queues.get(EVENTS_QUEUE) as MemoryQueue<EventEnvelope> | undefined;
  return (q?.allJobs() ?? []).map((j) => j.data).filter((e) => e.event === name);
}

describe('onboarding API', () => {
  it('POST /jobs decomposes the JD, activates the job, publishes JOB_ONBOARDED and logs AgentRun + audit', async () => {
    const { app, ctx } = await setup();
    const res = await app.inject({ method: 'POST', url: '/api/jobs', payload: jobBody });
    await ctx.settle();

    expect(res.statusCode).toBe(201);
    const job = res.json();
    expect(job).toMatchObject({ title: 'Senior Backend Engineer', state: 'ACTIVE_SOURCING', onboardingError: null, hasEmbedding: true });
    expect(job.embeddingDimensions).toBe(1536);
    expect(job.criteria.mustHaveSkills).toEqual(expect.arrayContaining(['Go', 'PostgreSQL']));
    expect(job.criteria.location).toMatchObject({ city: 'Berlin', country: 'Germany', remotePolicy: 'REMOTE' });
    expect(job.booleanQueries.length).toBeGreaterThan(1);
    expect(job.rubric.reduce((s: number, r: { weight: number }) => s + r.weight, 0)).toBeCloseTo(1, 9);
    expect(job.allowedTransitions).toEqual(expect.arrayContaining(['PAUSED', 'CLOSED']));
    expect(job.onboardedAt).toBe('2026-12-11T09:00:00.000Z');

    // persisted row (memory store) carries the embedding for vector matching
    const row = ctx.memory.Job.find((j) => j.id === job.id)!;
    expect((row.embeddingJson as number[]).length).toBe(1536);
    expect(row.constraints).toMatchObject({ location: 'Berlin, Germany', remote: 'REMOTE', minYears: 5 });

    const events = publishedEvents(ctx, 'JOB_ONBOARDED');
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).toEqual({ jobId: job.id });

    expect(ctx.memory.AgentRun).toHaveLength(1);
    expect(ctx.memory.AgentRun[0]).toMatchObject({ agentName: 'OnboardingAgent', featureName: 'onboarding', jobId: job.id, status: 'SUCCESS' });

    const actions = ctx.memory.AuditLog.filter((a) => a.entityId === job.id).map((a) => a.action);
    expect(actions).toEqual(['JOB_CREATED', 'JOB_ONBOARDED']);
    // Identity comes from the JWT (default test user), never from the body's createdBy.
    expect(ctx.memory.AuditLog[0]!.actor).toBe(DEMO_RECRUITER);
  });

  it('GET /jobs lists newest first with state filter; GET /jobs/:id returns criteria + rubric; 404 for unknown', async () => {
    const { app, ctx } = await setup();
    const a = (await app.inject({ method: 'POST', url: '/api/jobs', payload: jobBody })).json();
    ctx.advanceTime(60_000);
    const b = (
      await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: { title: 'Machine Learning Engineer', client: 'Lumen Health', rawDescription: ML_JD, constraints: {} },
      })
    ).json();
    await app.inject({ method: 'PATCH', url: `/api/jobs/${a.id}/status`, payload: { status: 'PAUSED' } });

    const list = (await app.inject({ method: 'GET', url: '/api/jobs' })).json();
    expect(list.items.map((j: { id: string }) => j.id)).toEqual([b.id, a.id]);
    const paused = (await app.inject({ method: 'GET', url: '/api/jobs?state=paused' })).json();
    expect(paused.items.map((j: { id: string }) => j.id)).toEqual([a.id]);

    const one = (await app.inject({ method: 'GET', url: `/api/jobs/${b.id}` })).json();
    expect(one.criteria.location).toMatchObject({ remotePolicy: 'HYBRID', city: 'London' });
    expect(one.rubric.length).toBeGreaterThanOrEqual(4);
    expect(one.criteria.mustHaveSkills).not.toEqual(a.criteria.mustHaveSkills);

    const missing = await app.inject({ method: 'GET', url: '/api/jobs/nope' });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('NOT_FOUND');
  });

  it('PATCH /jobs/:id/status follows the state machine and audits; invalid -> 409', async () => {
    const { app, ctx } = await setup();
    const job = (await app.inject({ method: 'POST', url: '/api/jobs', payload: jobBody })).json();

    const pause = await app.inject({ method: 'PATCH', url: `/api/jobs/${job.id}/status`, payload: { status: 'PAUSED', actor: 'rita', reason: 'client hold' } });
    expect(pause.statusCode).toBe(200);
    expect(pause.json().state).toBe('PAUSED');

    const resume = await app.inject({ method: 'PATCH', url: `/api/jobs/${job.id}/status`, payload: { status: 'ACTIVE_SOURCING' } });
    expect(resume.json().state).toBe('ACTIVE_SOURCING');

    const close = await app.inject({ method: 'PATCH', url: `/api/jobs/${job.id}/status`, payload: { status: 'CLOSED' } });
    expect(close.json().state).toBe('CLOSED');

    const reopen = await app.inject({ method: 'PATCH', url: `/api/jobs/${job.id}/status`, payload: { status: 'ACTIVE_SOURCING' } });
    expect(reopen.statusCode).toBe(409);
    expect(reopen.json().error.code).toBe('INVALID_TRANSITION');

    const bad = await app.inject({ method: 'PATCH', url: `/api/jobs/${job.id}/status`, payload: { status: 'ARCHIVED' } });
    expect(bad.statusCode).toBe(400);

    await ctx.settle();
    const changes = ctx.memory.AuditLog.filter((l) => l.action === 'JOB_STATUS_CHANGED');
    expect(changes.map((c) => [(c.before as { state: string }).state, (c.after as { state: string }).state])).toEqual([
      ['ACTIVE_SOURCING', 'PAUSED'],
      ['PAUSED', 'ACTIVE_SOURCING'],
      ['ACTIVE_SOURCING', 'CLOSED'],
    ]);
    expect(changes[0]).toMatchObject({ actor: DEMO_RECRUITER, metadata: { reason: 'client hold' } });
    // resuming from PAUSED is not a new onboarding
    expect(publishedEvents(ctx, 'JOB_ONBOARDED')).toHaveLength(1);
  });

  it('400 on invalid create payload', async () => {
    const { app } = await setup();
    const res = await app.inject({ method: 'POST', url: '/api/jobs', payload: { title: 'X', client: '', rawDescription: 'short' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('keeps the job DRAFT when decomposition fails, then onboards on retry (single JOB_ONBOARDED)', async () => {
    const { app, ctx } = await setup();
    ctx.llm.onTool(DECOMPOSE_TOOL_NAME, () => ({ nonsense: true }));
    const res = await app.inject({ method: 'POST', url: '/api/jobs', payload: jobBody });
    expect(res.statusCode).toBe(201);
    const draft = res.json();
    expect(draft.state).toBe('DRAFT');
    expect(draft.onboardingError).toMatch(/invalid input/);
    expect(draft.criteria).toBeNull();
    expect(ctx.memory.AgentRun[0]!.status).toBe('FAILED');
    expect(ctx.memory.AuditLog.map((a) => a.action)).toContain('JOB_ONBOARDING_FAILED');

    // DRAFT -> PAUSED is not allowed
    const pause = await app.inject({ method: 'PATCH', url: `/api/jobs/${draft.id}/status`, payload: { status: 'PAUSED' } });
    expect(pause.statusCode).toBe(409);

    // restore the realistic mock and activate via PATCH (runs the decomposition)
    ctx.llm.reset();
    const { registerOnboardingMocks } = await import('../agent/onboarding-agent');
    registerOnboardingMocks(ctx.llm);
    const activate = await app.inject({ method: 'PATCH', url: `/api/jobs/${draft.id}/status`, payload: { status: 'ACTIVE_SOURCING' } });
    expect(activate.statusCode).toBe(200);
    expect(activate.json().state).toBe('ACTIVE_SOURCING');
    expect(activate.json().criteria.mustHaveSkills.length).toBeGreaterThan(0);

    // idempotent retry endpoint: no second agent run / event
    await app.inject({ method: 'POST', url: `/api/jobs/${draft.id}/onboard` });
    await ctx.settle();
    expect(ctx.memory.AgentRun.filter((r) => r.status === 'SUCCESS')).toHaveLength(1);
    expect(publishedEvents(ctx, 'JOB_ONBOARDED')).toHaveLength(1);
  });

  it('onboarding queue worker onboards DRAFT jobs idempotently (deterministic jobId)', async () => {
    const { ctx } = await setup();
    const { OnboardingPipeline } = await import('../workers/onboarding-pipeline');
    const pipeline = new OnboardingPipeline(ctx);
    const draft = await pipeline.repo.create({ title: 'Senior Backend Engineer', client: 'Acme', rawDescription: BACKEND_JD, constraints: {} });

    const first = await enqueueOnboarding(ctx, draft.id);
    const second = await enqueueOnboarding(ctx, draft.id);
    expect(first).toEqual({ id: `onboard:${draft.id}`, deduped: false });
    expect(second.deduped).toBe(true);
    await ctx.settle();

    expect(ctx.memory.Job.find((j) => j.id === draft.id)!.state).toBe('ACTIVE_SOURCING');
    expect(ctx.memory.AgentRun).toHaveLength(1);
    expect(publishedEvents(ctx, 'JOB_ONBOARDED')).toHaveLength(1);
    expect(ctx.queue.queues.has(QUEUES.ONBOARDING)).toBe(true);
  });
});
