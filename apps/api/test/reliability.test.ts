/**
 * Reliability suite: transactional outbox + relay, per-subscriber delivery with retries and dead letters,
 * NotReady retries instead of burned idempotency keys, central transitionMatch (table + ownership + CAS +
 * atomic audit/outbox), and correlation ids from HTTP request to AgentRun rows.
 */
import { InvalidTransitionError } from '@platform/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestContext, type TestContext } from '../src/core/container';
import {
  EVENTS,
  Outbox,
  outboxMessage,
  transitionMatch,
  TransitionOwnershipError,
  type JobMatch,
  type MatchState,
} from '../src/core/contracts';
import { createOutboxRelay } from '../src/core/outbox';
import { DEMO_JOBS, DEMO_RECRUITER } from '../src/core/seed/demo-data';
import { approve, driveToSlotSelected, get, matchState, onboardDemoJobs, pendingMatches, post, strongScriptFor, type Json } from './flows';
import { buildTestApp, type TestApp } from './helpers';

let t: TestApp | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await t?.close();
  t = undefined;
});

const outboxRow = (ctx: TestContext, event: string, key: string) => ctx.memory.OutboxEvent.find((r) => r.idempotencyKey === `${event}:${key}`);

function seedMatch(ctx: TestContext, state: MatchState, id = 'match-x'): JobMatch {
  const now = ctx.clock();
  const row: JobMatch = {
    id,
    jobId: 'job-x',
    candidateId: 'cand-x',
    batchId: null,
    state,
    verdict: null,
    overallScore: null,
    vectorSimilarity: null,
    scores: null,
    evidence: null,
    fairnessNotes: null,
    redactedProfile: null,
    gaps: [],
    approvedBy: null,
    approvedAt: null,
    approvalNote: null,
    rejectedBy: null,
    rejectedAt: null,
    rejectedReason: null,
    stateChangedAt: now,
    createdAt: now,
    updatedAt: now,
  };
  ctx.memory.JobMatch.push(row);
  return row;
}

describe('transactional outbox', () => {
  it('a crash between the state change and the publish cannot lose the event (relay failure -> recovery)', async () => {
    t = await buildTestApp();
    await onboardDemoJobs(t);
    const [match] = await pendingMatches(t);
    const publish = vi.spyOn(t.ctx.eventBus, 'publish').mockRejectedValue(new Error('redis down'));

    await post(t, `/matches/${match!.id}/approve`, { recruiter: DEMO_RECRUITER }, 200);
    await t.ctx.settle(); // relay attempt #1 fails

    // The approval is committed AND its event is durably queued in the outbox (same transaction).
    const row = outboxRow(t.ctx, EVENTS.OUTREACH_APPROVED, match!.id)!;
    expect(row).toMatchObject({ status: 'PENDING', attempts: 1, lastError: 'redis down' });
    expect(row.availableAt.getTime()).toBeGreaterThan(t.ctx.clock().getTime()); // backoff
    expect(await matchState(t, match!.id)).toBe('PENDING_HITL_APPROVAL');
    // Before the outbox this match was stuck forever: re-approval is (still) rejected...
    await post(t, `/matches/${match!.id}/approve`, { recruiter: DEMO_RECRUITER }, 409);

    // ...but the relay recovers on its own once the broker is back.
    publish.mockRestore();
    await t.ctx.settle();
    expect(await matchState(t, match!.id)).toBe('PENDING_HITL_APPROVAL'); // still backing off
    t.ctx.advanceTime(1_000);
    await t.ctx.settle();
    expect(outboxRow(t.ctx, EVENTS.OUTREACH_APPROVED, match!.id)).toMatchObject({ status: 'PUBLISHED', attempts: 2, lastError: null });
    expect(await matchState(t, match!.id)).toBe('OUTREACH_SENT');
  });

  it('marks a row FAILED (dead letter) after maxAttempts, and enqueue is idempotent per (event, key)', async () => {
    const ctx = createTestContext();
    await Outbox.write(ctx, [outboxMessage(EVENTS.JOB_ONBOARDED, { jobId: 'j1' }, 'k1')]);
    await Outbox.write(ctx, [outboxMessage(EVENTS.JOB_ONBOARDED, { jobId: 'j1' }, 'k1')]);
    await Outbox.write(ctx, [outboxMessage(EVENTS.OUTREACH_APPROVED, { matchId: 'm1' }, 'k1')]); // same key, other event
    expect(ctx.memory.OutboxEvent).toHaveLength(2);

    vi.spyOn(ctx.eventBus, 'publish').mockRejectedValue(new Error('boom'));
    const relay = createOutboxRelay(ctx, { maxAttempts: 2, backoffMs: 10 });
    expect((await relay.drain()).retried).toBe(2);
    ctx.advanceTime(10);
    const second = await relay.drain();
    expect(second.failed).toBe(2);
    expect(ctx.memory.OutboxEvent.every((r) => r.status === 'FAILED' && r.attempts === 2)).toBe(true);
    await ctx.close();
  });
});

describe('event bus: per-subscriber delivery', () => {
  it('a failing subscriber retries on its own queue without affecting others, then lands in the DLQ', async () => {
    t = await buildTestApp();
    const healthy = vi.fn();
    let flakyCalls = 0;
    const broken = vi.fn(() => {
      throw new Error('subscriber bug');
    });
    t.ctx.eventBus.subscribe(EVENTS.MATCH_PENDING_APPROVAL, broken, { name: 'test:broken' });
    t.ctx.eventBus.subscribe(
      EVENTS.MATCH_PENDING_APPROVAL,
      () => {
        flakyCalls += 1;
        if (flakyCalls < 3) throw new Error('transient');
      },
      { name: 'test:flaky' },
    );
    t.ctx.eventBus.subscribe(EVENTS.MATCH_PENDING_APPROVAL, healthy, { name: 'test:healthy' });

    await Outbox.write(t.ctx, [outboxMessage(EVENTS.MATCH_PENDING_APPROVAL, { matchId: 'm1', jobId: 'j1', candidateId: 'c1' }, 'm1')]);
    await t.ctx.settle();
    expect(healthy).toHaveBeenCalledTimes(1); // not blocked by the failing ones
    expect(broken).toHaveBeenCalledTimes(1);
    expect(flakyCalls).toBe(1);

    for (let i = 0; i < 6; i++) {
      t.ctx.advanceTime(60_000);
      await t.ctx.settle();
    }
    expect(healthy).toHaveBeenCalledTimes(1);
    expect(flakyCalls).toBe(3); // recovered on its 3rd attempt
    expect(broken).toHaveBeenCalledTimes(5); // default attempts

    const dead = t.ctx.memory.DeadLetter;
    expect(dead).toHaveLength(1);
    expect(dead[0]).toMatchObject({ queue: t.ctx.eventBus.deliveryQueueName('test:broken'), attempts: 5, error: 'subscriber bug' });
    expect((dead[0]!.payload as Json).envelope.payload).toEqual({ matchId: 'm1', jobId: 'j1', candidateId: 'c1' });
  });
});

describe('NotReady instead of skip-and-burn', () => {
  it('a report job that arrives before SCORED is retried and succeeds once the match is SCORED', async () => {
    t = await buildTestApp();
    await onboardDemoJobs(t);
    const [match] = await pendingMatches(t);
    const { interviewToken } = await driveToSlotSelected(t, match!.id);
    const answer = await strongScriptFor(t, match!.id);

    let turn = await post(t, `/interview/${interviewToken}/start`, {}, 200);
    expect(await matchState(t, match!.id)).toBe('INTERVIEW_IN_PROGRESS');

    // An early/out-of-order INTERVIEW_SCORED: previously the report job completed as "skipped" and burned report:{matchId}.
    await t.ctx.eventBus.publish(EVENTS.INTERVIEW_SCORED, { matchId: match!.id, sessionId: turn.sessionId }, { idempotencyKey: 'early' });
    await t.ctx.settle();
    const reports = async () => (await get<{ items: Json[] }>(t!, '/reports')).items.filter((r) => r.matchId === match!.id);
    expect(await reports()).toHaveLength(0);
    const job = () => t!.ctx.queue.queues.get('client-feedback')!.allJobs().find((j) => j.id === `report:${match!.id}`);
    expect(job()).toMatchObject({ state: 'delayed', attemptsMade: 1 });

    while (!turn.done) turn = await post(t, `/interview/${interviewToken}/messages`, { content: answer(turn.reply) }, 200);
    await t.ctx.settle();
    expect(await matchState(t, match!.id)).toBe('SCORED');

    t.ctx.advanceTime(1_000); // first retry backoff
    await t.ctx.settle();
    expect(job()).toMatchObject({ state: 'completed', attemptsMade: 1 });
    expect(await reports()).toHaveLength(1);
    expect(t.ctx.memory.DeadLetter).toHaveLength(0);
  });
});

describe('central transitionMatch', () => {
  it('rejects illegal and unowned transitions without writing anything', async () => {
    const ctx = createTestContext();
    seedMatch(ctx, 'SCORED');
    await expect(transitionMatch(ctx, { feature: 'client-feedback', matchId: 'match-x', from: 'SCORED', to: 'HIRED' })).rejects.toBeInstanceOf(
      InvalidTransitionError,
    );
    await expect(transitionMatch(ctx, { feature: 'outreach', matchId: 'match-x', from: 'SCORED', to: 'CLIENT_NOTIFIED' })).rejects.toBeInstanceOf(
      TransitionOwnershipError,
    );
    await expect(transitionMatch(ctx, { feature: 'matching', matchId: 'match-x', from: 'SCORED', to: 'REJECTED' })).rejects.toMatchObject({
      code: 'TRANSITION_NOT_OWNED',
      details: { owner: 'client-feedback' },
    });
    expect(ctx.memory.JobMatch[0]!.state).toBe('SCORED');
    expect(ctx.memory.AuditLog).toHaveLength(0);
    expect(ctx.memory.OutboxEvent).toHaveLength(0);
    await ctx.close();
  });

  it('commits state + audit + outbox together, returns ok:false on a lost CAS, and rolls back when extra writes fail', async () => {
    const ctx = createTestContext();
    seedMatch(ctx, 'SCORED');
    const event = outboxMessage(EVENTS.CLIENT_REPORT_DELIVERED, { matchId: 'match-x', reportId: 'r1' }, 'report-delivered:r1');

    const failing = await transitionMatch(ctx, {
      feature: 'client-feedback',
      matchId: 'match-x',
      from: 'SCORED',
      to: 'CLIENT_NOTIFIED',
      events: [event],
      also: {
        memory: () => {
          throw new Error('report CAS failed');
        },
      },
    }).catch((e: Error) => e.message);
    expect(failing).toBe('report CAS failed');
    expect(ctx.memory.JobMatch[0]!.state).toBe('SCORED');
    expect(ctx.memory.AuditLog).toHaveLength(0);
    expect(ctx.memory.OutboxEvent).toHaveLength(0);

    const ok = await transitionMatch(ctx, { feature: 'client-feedback', matchId: 'match-x', from: 'SCORED', to: 'CLIENT_NOTIFIED', events: [event] });
    expect(ok).toMatchObject({ ok: true, match: { state: 'CLIENT_NOTIFIED' } });
    expect(ctx.memory.AuditLog).toEqual([expect.objectContaining({ action: 'MATCH_STATE_CHANGED', actor: 'client-feedback', entityId: 'match-x' })]);
    expect(ctx.memory.OutboxEvent).toEqual([expect.objectContaining({ event: 'CLIENT_REPORT_DELIVERED', status: 'PENDING' })]);

    const lost = await transitionMatch(ctx, { feature: 'client-feedback', matchId: 'match-x', from: 'SCORED', to: 'CLIENT_NOTIFIED' });
    expect(lost).toMatchObject({ ok: false, match: { state: 'CLIENT_NOTIFIED' } });
    expect(ctx.memory.AuditLog).toHaveLength(1);
    await ctx.close();
  });
});

describe('correlation id', () => {
  it('flows from the HTTP request through outbox, events and workers onto AgentRun / AuditLog rows', async () => {
    t = await buildTestApp();
    const inject = (method: 'GET' | 'POST', url: string, correlationId: string | undefined, payload?: object) =>
      t!.app.inject({ method, url: `/api${url}`, headers: correlationId ? { 'x-correlation-id': correlationId } : {}, ...(payload ? { payload } : {}) });

    for (const job of DEMO_JOBS) {
      const res = await inject('POST', '/jobs', 'corr-onboard', job);
      expect(res.statusCode).toBe(201);
      expect(res.headers['x-correlation-id']).toBe('corr-onboard');
    }
    await t.ctx.settle();
    const generated = await inject('GET', '/health', undefined);
    expect(generated.headers['x-correlation-id']).toMatch(/^corr_/);
    expect((await inject('GET', '/health', 'bad id with spaces')).headers['x-correlation-id']).toMatch(/^corr_/);

    const byFeature = (feature: string) => t!.ctx.memory.AgentRun.filter((r) => r.featureName === feature);
    for (const feature of ['onboarding', 'sourcing', 'matching']) {
      expect(byFeature(feature).length, feature).toBeGreaterThan(0);
      expect(new Set(byFeature(feature).map((r) => r.correlationId)), feature).toEqual(new Set(['corr-onboard']));
    }
    expect(t.ctx.memory.OutboxEvent.filter((r) => r.event === 'SOURCING_BATCH_COMPLETED').map((r) => r.correlationId)).toEqual(['corr-onboard']);

    const [match] = await pendingMatches(t);
    expect((await inject('POST', `/matches/${match!.id}/approve`, 'corr-approve', { recruiter: DEMO_RECRUITER })).statusCode).toBe(200);
    await t.ctx.settle();
    const outreachRuns = byFeature('outreach');
    expect(outreachRuns.length).toBeGreaterThan(0);
    expect(outreachRuns.every((r) => r.correlationId === 'corr-approve')).toBe(true);
    const audits = t.ctx.memory.AuditLog.filter((a) => a.entityId === match!.id && a.correlationId === 'corr-approve').map((a) => a.action);
    expect(audits).toEqual(expect.arrayContaining(['MATCH_APPROVED_FOR_OUTREACH', 'OUTREACH_SENT']));

    const viaApi = await get<{ items: Json[] }>(t, '/agent-runs?correlationId=corr-approve');
    expect(viaApi.items.length).toBe(outreachRuns.length);
  });

  it('approve() helper path still works end-to-end (regression guard for settle + relay)', async () => {
    t = await buildTestApp();
    await onboardDemoJobs(t);
    const [match] = await pendingMatches(t);
    await approve(t, match!.id);
    expect(await matchState(t, match!.id)).toBe('OUTREACH_SENT');
    expect(t.ctx.memory.OutboxEvent.every((r) => r.status === 'PUBLISHED')).toBe(true);
  });
});
