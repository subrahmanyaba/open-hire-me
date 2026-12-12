/**
 * Required suite #4: multi-turn LiveInterviewAgent scoring -> INTERVIEW_SCORED -> ClientFeedbackAgent report,
 * with HITL Gate 2 on (recruiter sign-off) and off (auto-delivery) -> CLIENT_NOTIFIED -> client decision.
 * The candidate reaches SLOT_SELECTED through the real onboarding/sourcing/matching/outreach pipeline.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EVENTS } from '../src/core/contracts';
import { DEMO_RECRUITER, weakAnswerScript } from '../src/core/seed/demo-data';
import { agentRunsFor, driveToSlotSelected, get, matchState, onboardDemoJobs, pendingMatches, post, runInterview, strongScriptFor, type Json } from './flows';
import { buildTestApp, type TestApp } from './helpers';

let t: TestApp;
let pending: Json[];

beforeEach(async () => {
  t = await buildTestApp();
  await onboardDemoJobs(t);
  pending = await pendingMatches(t);
});
afterEach(() => t.close());

const reportFor = async (matchId: string) => (await get<{ items: Json[] }>(t, '/reports')).items.find((r) => r.matchId === matchId);

describe('LiveInterviewAgent: adaptive multi-turn interview + calibrated caliber score', () => {
  it('a strong candidate scores ~85-92 over 6-8 turns; a weak one scores low with red flags', async () => {
    const [strongMatch, weakMatch] = pending;
    const strong = await driveToSlotSelected(t, strongMatch!.id);
    const weak = await driveToSlotSelected(t, weakMatch!.id);

    const view = await get(t, `/interview/${strong.interviewToken}`);
    expect(view.status).toBe('NOT_STARTED');
    expect(view.maxTurns).toBeGreaterThanOrEqual(6);
    expect(view.maxTurns).toBeLessThanOrEqual(8);

    const s = await runInterview(t, strong.interviewToken, await strongScriptFor(t, strongMatch!.id));
    const w = await runInterview(t, weak.interviewToken, weakAnswerScript());

    expect(s.maxTurns).toBe(view.maxTurns); // the budget shown before the start is the one used

    for (const r of [s, w]) {
      expect(r.answers).toBe(r.maxTurns);
      expect(r.answers).toBeGreaterThanOrEqual(6);
      expect(r.answers).toBeLessThanOrEqual(8);
    }
    expect(s.score.caliberScore).toBeGreaterThanOrEqual(85);
    expect(s.score.caliberScore).toBeLessThanOrEqual(92);
    expect(w.score.caliberScore).toBeLessThanOrEqual(30);
    for (const d of ['technicalDepth', 'problemSolving', 'communication', 'roleFit']) {
      expect(s.score.breakdown[d]).toBeGreaterThan(w.score.breakdown[d]);
      expect(s.score.breakdown[d]).toBeLessThanOrEqual(100);
    }
    expect(s.score.strengths.length).toBeGreaterThan(0);
    expect(s.score.evidence.length).toBeGreaterThan(0);
    expect(w.score.redFlags.some((f: string) => /vague|did not demonstrate/i.test(f))).toBe(true);

    // The interviewer adapted: probes after vague answers, steps up after strong ones.
    const intents = (sessionId: string) =>
      t.ctx.memory.InterviewMessage.filter((m) => m.sessionId === sessionId && m.role === 'INTERVIEWER').map((m) => (m.metadata as Json).intent);
    expect(intents(w.sessionId)).toContain('PROBE');
    expect(intents(s.sessionId)).toContain('STEP_UP');

    // GET view after completion reflects the session.
    const done = await get(t, `/interview/${strong.interviewToken}`);
    expect(done).toMatchObject({ status: 'COMPLETED', done: true, matchState: 'SCORED', currentTurn: s.maxTurns, maxTurns: s.maxTurns });
    expect(done.messages.filter((m: Json) => m.role === 'CANDIDATE')).toHaveLength(s.answers);
    expect(agentRunsFor(t, 'LiveInterviewAgent').every((r) => r.status === 'SUCCESS')).toBe(true);
    await post(t, `/interview/${strong.interviewToken}/messages`, { content: 'one more thing' }, 409);
  });
});

describe('ClientFeedbackAgent: client brief + HITL gate 2', () => {
  it('gate 2 ON: report waits for recruiter sign-off, then CLIENT_NOTIFIED -> HIRED', async () => {
    expect((await get(t, '/settings/hitl')).gate2Enabled).toBe(true);
    const match = pending[0]!;
    const { interviewToken } = await driveToSlotSelected(t, match.id);
    const { score } = await runInterview(t, interviewToken, await strongScriptFor(t, match.id));

    expect(await matchState(t, match.id)).toBe('SCORED');
    const listed = await reportFor(match.id);
    expect(listed).toMatchObject({ status: 'PENDING_SIGNOFF', matchState: 'SCORED', recommendation: 'ADVANCE_TO_FINAL', caliberScore: score.caliberScore });
    expect(listed!.matchScore).toBe(Math.round(match.overallScore)); // reports carry the blind score rounded

    // Full brief + audit trail spanning every agent that touched this candidate.
    const report = await get(t, `/reports/${listed!.id}`);
    expect(report.brief.interviewAssessment.caliberScore).toBe(score.caliberScore);
    expect(report.brief.matchAssessment.blindMatchScore).toBe(Math.round(match.overallScore));
    expect(report.brief.transcriptHighlights.length).toBeGreaterThan(0);
    const agents = new Set(report.auditTrail.filter((e: Json) => e.kind === 'AGENT_RUN').map((e: Json) => e.actor));
    for (const a of ['MatchingAgent', 'ReachoutAgent', 'LiveInterviewAgent', 'ClientFeedbackAgent']) expect(agents).toContain(a);
    expect(report.auditTrail.some((e: Json) => e.kind === 'HITL_DECISION' && e.actor === DEMO_RECRUITER)).toBe(true);
    // The brief never carries the candidate's contact details.
    const candidate = t.ctx.memory.SourcedCandidate.find((c) => c.id === match.candidateId)!;
    if (candidate.email) expect(JSON.stringify(report.brief)).not.toContain(candidate.email);

    // Decision before delivery is refused; a duplicate INTERVIEW_SCORED does not create a second report.
    await post(t, `/reports/${listed!.id}/decision`, { decision: 'HIRED' }, 409);
    await t.ctx.eventBus.publish(EVENTS.INTERVIEW_SCORED, { matchId: match.id, sessionId: report.sessionId }, { idempotencyKey: 'replay' });
    await t.ctx.settle();
    expect(t.ctx.memory.ClientReport.filter((r) => r.matchId === match.id)).toHaveLength(1);

    // Sign-off by matchId (the route accepts reportId or matchId).
    const signed = await post(t, `/reports/${match.id}/signoff`, { recruiter: DEMO_RECRUITER }, 200);
    expect(signed.status).toBe('DELIVERED');
    expect(signed.signedOffBy).toBe(DEMO_RECRUITER);
    await t.ctx.settle();
    expect(await matchState(t, match.id)).toBe('CLIENT_NOTIFIED');
    await post(t, `/reports/${match.id}/signoff`, { recruiter: DEMO_RECRUITER }, 409);

    const decided = await post(t, `/reports/${listed!.id}/decision`, { decision: 'HIRED' }, 200);
    expect(decided.decision).toBe('HIRED');
    expect(await matchState(t, match.id)).toBe('HIRED');
    expect((await reportFor(match.id))!.matchState).toBe('HIRED');
  });

  it('gate 2 OFF: the brief is delivered automatically (CLIENT_NOTIFIED) and the client can reject', async () => {
    const put = await t.app.inject({ method: 'PUT', url: '/api/settings/hitl', headers: await t.authHeader('admin'), payload: { gate2Enabled: false } });
    expect(put.statusCode, put.body).toBe(200);
    const settings = put.json();
    expect(settings.gate2Enabled).toBe(false);

    const match = pending[1]!;
    const { interviewToken } = await driveToSlotSelected(t, match.id);
    const { score } = await runInterview(t, interviewToken, weakAnswerScript());

    const listed = await reportFor(match.id);
    expect(listed).toMatchObject({ status: 'DELIVERED', matchState: 'CLIENT_NOTIFIED', recommendation: 'DO_NOT_ADVANCE', caliberScore: score.caliberScore });
    expect(listed!.signedOffBy).toBeNull();
    expect(listed!.deliveredAt).toBeTruthy();
    expect(agentRunsFor(t, 'ClientFeedbackAgent').filter((r) => r.matchId === match.id)).toHaveLength(1);

    // Decision addressed by matchId.
    const decided = await post(t, `/reports/${match.id}/decision`, { decision: 'REJECTED' }, 200);
    expect(decided.decision).toBe('REJECTED');
    expect(await matchState(t, match.id)).toBe('REJECTED');
    await post(t, `/reports/${match.id}/decision`, { decision: 'HIRED' }, 409);
  });
});
