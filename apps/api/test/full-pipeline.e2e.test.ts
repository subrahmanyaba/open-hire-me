/**
 * End-to-end: POST /jobs -> batch sourcing -> blind matching -> HITL 1 -> outreach -> reply -> slot -> chat
 * interview -> caliber score -> client brief -> HITL 2 sign-off -> client decision -> HIRED, all over HTTP with
 * the six agents chained by events/queues. Also covers the reusable demo seed.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MATCH_STATES } from '../src/core/contracts';
import { DEMO_RECRUITER, EXTRA_JOB, strongAnswerScript } from '../src/core/seed/demo-data';
import { seedPlatform } from '../src/core/seed/seed-platform';
import { get, pendingMatches, post, runInterview, simulateReply, threadFor, type Json } from './flows';
import { buildTestApp, type TestApp } from './helpers';

let t: TestApp;
beforeEach(async () => {
  t = await buildTestApp();
});
afterEach(() => t.close());

describe('full pipeline e2e', () => {
  it('takes a brand-new job from POST /jobs to a HIRED candidate', async () => {
    // Agent 1 - OnboardingAgent
    const job = await post(t, '/jobs', EXTRA_JOB, 201);
    expect(job).toMatchObject({ state: 'ACTIVE_SOURCING', hasEmbedding: true, embeddingDimensions: 1536 });
    expect(job.criteria.mustHaveSkills.length).toBeGreaterThan(1);
    expect(job.rubric.length).toBeGreaterThan(1);
    expect(job.rubric.every((r: Json) => r.label && r.criterion && r.weight > 0)).toBe(true);
    expect(job.booleanQueries.length).toBeGreaterThan(0);
    expect(job.allowedTransitions).toEqual(['PAUSED', 'CLOSED']);

    // Agent 2 - ScreeningSourcingAgent (manual "Run Batch Now")
    const batch = await post(t, '/sourcing/batches/run', {}, 201);
    await t.ctx.settle();
    expect((await get(t, `/sourcing/batches/${batch.id}`)).status).toBe('COMPLETED');

    // Agent 3 - MatchingAgent -> HITL gate 1
    const [best] = await pendingMatches(t, job.id);
    expect(best, 'expected at least one candidate awaiting approval').toBeTruthy();
    expect(best!.batchId).toBe(batch.id);
    await post(t, `/matches/${best!.id}/approve`, { recruiter: DEMO_RECRUITER, note: 'Great platform background' }, 200);
    await t.ctx.settle();

    // Agent 4 - ReachoutAgent (4A send, 4B classify + slot link + booking)
    const thread = await threadFor(t, best!.id);
    expect(thread.messages[0].kind).toBe('INITIAL_OUTREACH');
    await simulateReply(t, thread.id, 'POSITIVE_ACK');
    const { scheduleToken } = await get(t, `/outreach/threads/${thread.id}`);
    const schedule = await get(t, `/schedule/${scheduleToken}`);
    const booking = await post(t, `/schedule/${scheduleToken}`, { slotId: schedule.slots[0].id }, 200);
    await t.ctx.settle();

    // Agent 5 - LiveInterviewAgent
    const { score, answers } = await runInterview(t, booking.interviewToken, strongAnswerScript(job.criteria.mustHaveSkills));
    expect(answers).toBeGreaterThanOrEqual(6);
    expect(score.caliberScore).toBeGreaterThanOrEqual(80);

    // Agent 6 - ClientFeedbackAgent -> HITL gate 2 -> decision
    const report = (await get<{ items: Json[] }>(t, `/reports?jobId=${job.id}`)).items[0]!;
    expect(report).toMatchObject({ matchId: best!.id, status: 'PENDING_SIGNOFF' });
    await post(t, `/reports/${report.id}/signoff`, { recruiter: DEMO_RECRUITER }, 200);
    await t.ctx.settle();
    await post(t, `/reports/${report.id}/decision`, { decision: 'HIRED' }, 200);
    expect((await get(t, `/matches/${best!.id}`)).state).toBe('HIRED');

    // The match walked every state in order (audit log), each transition by its owning feature.
    const states = t.ctx.memory.AuditLog.filter((a) => a.entityType === 'JobMatch' && a.entityId === best!.id)
      .map((a) => (a.after as Json | null)?.state)
      .filter((s, i, arr) => s && s !== arr[i - 1]);
    expect(states).toEqual([
      'MATCHED',
      'PENDING_HITL_APPROVAL',
      'OUTREACH_SENT',
      'ACKNOWLEDGED',
      'SLOT_SELECTED',
      'INTERVIEW_IN_PROGRESS',
      'SCORED',
      'CLIENT_NOTIFIED',
      'HIRED',
    ]);

    // Observability: every agent ran for this job and is visible via /agent-runs.
    const runs = (await get<{ items: Json[] }>(t, `/agent-runs?jobId=${job.id}&limit=500`)).items;
    const agents = new Set(runs.map((r) => r.agentName));
    for (const a of ['OnboardingAgent', 'ScreeningSourcingAgent', 'MatchingAgent', 'ReachoutAgent', 'LiveInterviewAgent', 'ClientFeedbackAgent']) {
      expect(agents, `missing AgentRun for ${a}`).toContain(a);
    }
    for (const r of runs) {
      expect(r.status).toBe('SUCCESS');
      expect(r.latencyMs).toBeGreaterThanOrEqual(0);
      expect(Array.isArray(r.toolCallsJson)).toBe(true);
    }
    const candidateRuns = (await get<{ items: Json[] }>(t, `/agent-runs?candidateId=${best!.candidateId}&limit=500`)).items;
    expect(new Set(candidateRuns.map((r) => r.agentName)).size).toBeGreaterThanOrEqual(4);

    const summary = await get(t, '/pipeline/summary');
    expect(summary.matches.HIRED).toBe(1);
    expect(summary.jobs.ACTIVE_SOURCING).toBe(1);
  });
});

describe('demo seed (seedPlatform)', () => {
  it('onboards 3 jobs through the pipeline and leaves candidates mid-pipeline at every stage', async () => {
    const summary = await seedPlatform(t.app, t.ctx);
    expect(summary.skipped).toBe(false);
    expect(summary.jobs).toHaveLength(3);
    expect(summary.jobs.every((j) => j.state === 'ACTIVE_SOURCING')).toBe(true);
    expect(summary.batchIds).toHaveLength(1);
    expect(summary.pendingApprovals).toBeGreaterThan(0);

    const byRole = Object.fromEntries(summary.candidates.map((c) => [c.role, c]));
    expect(byRole.interview).toMatchObject({ state: 'SLOT_SELECTED', interviewToken: expect.any(String) });
    expect(byRole.schedule).toMatchObject({ state: 'ACKNOWLEDGED', scheduleToken: expect.any(String) });
    expect(byRole.report).toMatchObject({ state: 'SCORED', reportId: expect.any(String) });
    expect(byRole.inbox).toMatchObject({ state: 'OUTREACH_SENT', threadId: expect.any(String) });

    // The demo links resolve.
    await get(t, summary.links.schedule!.replace(/^\/schedule/, '/schedule'));
    expect((await get(t, `/interview/${byRole.interview!.interviewToken}`)).status).toBe('NOT_STARTED');
    expect((await get(t, `/reports/${byRole.report!.reportId}`)).status).toBe('PENDING_SIGNOFF');
    expect(Object.keys((await get(t, '/pipeline/summary')).matches).every((s) => (MATCH_STATES as string[]).includes(s))).toBe(true);

    // Re-running is a no-op that reports the same demo links.
    const again = await seedPlatform(t.app, t.ctx);
    expect(again.skipped).toBe(true);
    expect(t.ctx.memory.Job).toHaveLength(3);
    expect(again.links).toEqual(summary.links);
  });
});
