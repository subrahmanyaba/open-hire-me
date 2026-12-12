import { afterEach, describe, expect, it } from 'vitest';
import { buildTestApp, type TestApp } from '../../../test/helpers';
import type { InterviewMessage, InterviewSession, Job, JobMatch, MemoryStore, SourcedCandidate } from '../../core/contracts';
import { COMPOSE_CLIENT_BRIEF_TOOL, mockComposeClientBrief } from './agent/client-feedback-agent';
import type { ClientBrief } from './domain/types';
import { createClientFeedbackFeature } from './index';

const NOW = new Date('2026-12-11T09:00:00.000Z');

const ANSWERS = [
  'I led the migration of our payments ledger from a monolith to event-sourced services on Kafka, which cut reconciliation time from six hours to twenty minutes.',
  'For idempotency we keyed every consumer write on the event id and kept a dedupe table with a TTL, so replays after a rebalance were harmless.',
  'Honestly I have not used Kubernetes operators in production, but I have written Helm charts and debugged pod scheduling issues.',
  'When two senior engineers disagreed on schema design, I wrote up both options with load-test numbers and we picked the one with lower p99 latency.',
  'I would start by profiling the hot path with flame graphs before touching any caching layer, because premature caching hides the real bottleneck.',
  'Reach me at maria.lopez@example.com if needed.',
];

function seed(m: MemoryStore, opts: { matchState?: JobMatch['state']; caliber?: number; verdict?: JobMatch['verdict']; redFlags?: string[] } = {}) {
  const job: Job = {
    id: 'job_1',
    title: 'Senior Backend Engineer',
    client: 'Acme Fintech',
    rawDescription: 'Build event-driven payments systems.',
    constraints: { location: 'Remote', remote: true },
    criteria: { mustHaveSkills: ['TypeScript', 'Kafka', 'PostgreSQL'] },
    rubric: null,
    booleanQueries: [],
    state: 'ACTIVE_SOURCING',
    embeddingJson: null,
    onboardedAt: NOW,
    lastSourcedAt: NOW,
    createdBy: null,
    createdAt: NOW,
    updatedAt: NOW,
  } as Job;
  const candidate: SourcedCandidate = {
    id: 'cand_1',
    batchId: 'batch_1',
    jobId: 'job_1',
    source: 'LINKEDIN',
    externalId: 'li-1',
    dedupeKey: 'li-1',
    fullName: 'Maria Lopez',
    headline: 'Backend engineer',
    location: 'Madrid',
    email: 'maria.lopez@example.com',
    profileUrl: null,
    yearsExperience: 8,
    skills: ['TypeScript', 'Kafka'],
    rawProfile: {},
    provenance: {},
    embeddingJson: null,
    lastSeenAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  } as SourcedCandidate;
  const match: JobMatch = {
    id: 'match_1',
    jobId: 'job_1',
    candidateId: 'cand_1',
    batchId: 'batch_1',
    state: opts.matchState ?? 'SCORED',
    verdict: opts.verdict ?? 'STRONG_MATCH',
    overallScore: 84,
    vectorSimilarity: 0.81,
    scores: {
      rubric: [
        // MatchingAgent rubric scores are 0..5
        { key: 'core_skills', label: 'Core skills', score: 4.5, weight: 0.5, rationale: 'TypeScript + Kafka' },
        { key: 'seniority', label: 'Seniority', score: 3.9, weight: 0.3, rationale: '8 years' },
      ],
      hardConstraints: [],
    },
    evidence: [{ criterion: 'Kafka', quote: 'Built Kafka pipelines', source: 'experience' }],
    fairnessNotes: null,
    redactedProfile: null,
    gaps: ['Kubernetes'],
    approvedBy: 'rec@agency.test',
    approvedAt: NOW,
    approvalNote: null,
    rejectedBy: null,
    rejectedAt: null,
    rejectedReason: null,
    stateChangedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  };
  const session: InterviewSession = {
    id: 'sess_1',
    matchId: 'match_1',
    slotId: null,
    interviewTokenHash: 'hash_tok_1',
    linkExpiresAt: null,
    linkRevokedAt: null,
    linkRevokedBy: null,
    status: 'COMPLETED',
    modality: 'CHAT',
    currentTurn: 6,
    maxTurns: 7,
    plan: null,
    signals: null,
    caliberScore: opts.caliber ?? 82,
    scoreBreakdown: { technicalDepth: 86, problemSolving: 80, communication: { score: 84 }, roleFit: 76 } /* interview dimensions are 0..100 */,
    strengths: ['Deep event-sourcing experience', 'Clear trade-off reasoning'],
    redFlags: opts.redFlags ?? ['No production Kubernetes operator experience'],
    evidence: [
      { dimension: 'technicalDepth', quote: 'we keyed every consumer write on the event id', turn: 2 },
      { dimension: 'problemSolving', quote: 'This quote was never said by the candidate at all', turn: 4 },
    ],
    summary: 'Strong backend engineer; Maria Lopez showed depth in event-driven design.',
    startedAt: NOW,
    completedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  };
  const messages: InterviewMessage[] = [];
  ANSWERS.forEach((a, i) => {
    const turn = i + 1;
    messages.push({ id: `q${turn}`, sessionId: 'sess_1', role: 'INTERVIEWER', turn, content: `Question ${turn}?`, metadata: null, createdAt: NOW });
    messages.push({ id: `a${turn}`, sessionId: 'sess_1', role: 'CANDIDATE', turn, content: a, metadata: null, createdAt: NOW });
  });
  m.Job.push(job);
  m.SourcedCandidate.push(candidate);
  m.JobMatch.push(match);
  m.InterviewSession.push(session);
  m.InterviewMessage.push(...messages);
  m.AuditLog.push({
    id: 'aud_hitl1',
    actor: 'rec@agency.test',
    action: 'MATCH_APPROVED',
    entityType: 'JobMatch',
    entityId: 'match_1',
    before: { state: 'PENDING_HITL_APPROVAL' },
    after: { state: 'PENDING_HITL_APPROVAL' },
    metadata: null,
    correlationId: null,
    createdAt: new Date('2026-12-10T09:00:00.000Z'),
  });
}

let t: TestApp | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

async function setup(gate2Enabled: boolean, seedOpts?: Parameters<typeof seed>[1]) {
  t = await buildTestApp({ features: [createClientFeedbackFeature()], overrides: { config: { hitlGate2Enabled: gate2Enabled } } });
  seed(t.ctx.memory, seedOpts);
  return t;
}

async function scored(app: TestApp) {
  await app.ctx.eventBus.publish('INTERVIEW_SCORED', { matchId: 'match_1', sessionId: 'sess_1' });
  await app.ctx.settle();
}

const match = (a: TestApp) => a.ctx.memory.JobMatch.find((x) => x.id === 'match_1')!;

describe('client-feedback: ClientFeedbackAgent report generation', () => {
  it('generates one brief per match on INTERVIEW_SCORED (duplicate events are idempotent) and logs an AgentRun', async () => {
    const a = await setup(true);
    await scored(a);
    await scored(a);
    await a.ctx.eventBus.publish('INTERVIEW_SCORED', { matchId: 'match_1', sessionId: 'sess_1' });
    await a.ctx.settle();

    expect(a.ctx.memory.ClientReport).toHaveLength(1);
    const report = a.ctx.memory.ClientReport[0]!;
    expect(report.status).toBe('PENDING_SIGNOFF');
    expect(report.caliberScore).toBe(82);
    expect(report.matchScore).toBe(84);
    expect(report.recommendation).toBe('ADVANCE_TO_FINAL');
    expect(match(a).state).toBe('SCORED');

    const brief = report.brief as unknown as ClientBrief;
    expect(brief.headline).toContain('Maria');
    expect(brief.candidate).toEqual({ candidateId: 'cand_1', firstName: 'Maria' });
    expect(brief.matchAssessment.blindMatchScore).toBe(84);
    expect(brief.matchAssessment.verdict).toBe('STRONG_MATCH');
    expect(brief.matchAssessment.rubric.find((r) => r.key === 'seniority')?.score).toBe(78);
    expect(brief.interviewAssessment.dimensions.map((d) => d.score)).toEqual([86, 80, 84, 76]);
    expect(brief.topStrengths.length).toBeGreaterThan(0);
    expect(brief.risks.some((r) => r.risk.includes('Kubernetes'))).toBe(true);
    expect(brief.recommendation.action).toBe('ADVANCE_TO_FINAL');
    expect(brief.recommendation.rationale.length).toBeGreaterThan(10);
    expect(brief.auditTrail.some((e) => e.kind === 'HITL_DECISION' && e.action === 'MATCH_APPROVED')).toBe(true);
    expect(brief.auditTrail.some((e) => e.kind === 'AGENT_RUN' && e.actor === 'ClientFeedbackAgent')).toBe(true);

    // No PII beyond first name + candidate id
    const serialized = JSON.stringify(brief);
    expect(serialized).not.toContain('Lopez');
    expect(serialized).not.toContain('maria.lopez@example.com');

    const runs = a.ctx.memory.AgentRun.filter((r) => r.agentName === 'ClientFeedbackAgent');
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ featureName: 'client-feedback', status: 'SUCCESS', matchId: 'match_1', jobId: 'job_1', candidateId: 'cand_1' });
    const toolNames = (runs[0]!.toolCallsJson as Array<{ name: string }>).map((c) => c.name);
    expect(toolNames).toEqual(expect.arrayContaining([COMPOSE_CLIENT_BRIEF_TOOL, 'verify_transcript_highlights', 'apply_recommendation_policy']));
    expect(a.ctx.memory.AuditLog.some((l) => l.action === 'CLIENT_REPORT_GENERATED')).toBe(true);
  });

  it('only keeps transcript highlights that exist verbatim in the transcript (3-5), dropping fabricated quotes', async () => {
    const a = await setup(true);
    a.ctx.llm.onTool(COMPOSE_CLIENT_BRIEF_TOOL, ({ lastUserMessage }) => {
      const base = mockComposeClientBrief(lastUserMessage);
      return {
        ...base,
        transcriptHighlights: [
          { quote: 'I single-handedly scaled the system to a billion users overnight.', turn: 1, dimension: 'technicalDepth', whyItMatters: 'x' },
          { quote: '"cut reconciliation time from six hours to twenty minutes."', turn: 1, dimension: 'roleFit', whyItMatters: 'impact' },
        ],
      };
    });
    await scored(a);
    const brief = a.ctx.memory.ClientReport[0]!.brief as unknown as ClientBrief;
    const candidateLines = a.ctx.memory.InterviewMessage.filter((x) => x.role === 'CANDIDATE').map((x) => x.content);
    expect(brief.transcriptHighlights.length).toBeGreaterThanOrEqual(3);
    expect(brief.transcriptHighlights.length).toBeLessThanOrEqual(5);
    for (const h of brief.transcriptHighlights) {
      expect(h.verified).toBe(true);
      expect(candidateLines.some((l) => l.includes(h.quote))).toBe(true);
    }
    expect(brief.transcriptHighlights.some((h) => h.quote.includes('six hours to twenty minutes'))).toBe(true);
    expect(JSON.stringify(brief.transcriptHighlights)).not.toContain('billion users');
    expect(brief.highlightVerification.dropped).toHaveLength(1);
  });

  it('default mock highlights are verbatim and never cite the fabricated interview evidence quote', async () => {
    const a = await setup(true);
    await scored(a);
    const brief = a.ctx.memory.ClientReport[0]!.brief as unknown as ClientBrief;
    expect(brief.transcriptHighlights.length).toBeGreaterThanOrEqual(3);
    expect(brief.transcriptHighlights[0]!.quote).toBeTruthy();
    expect(JSON.stringify(brief.transcriptHighlights)).not.toContain('never said by the candidate');
  });

  it('policy guardrail overrides an over-favourable model recommendation', async () => {
    const a = await setup(true, { caliber: 41, redFlags: ['Inconsistent answers', 'Could not explain own project', 'Copied text'] });
    a.ctx.llm.onTool(COMPOSE_CLIENT_BRIEF_TOOL, ({ lastUserMessage }) => ({ ...mockComposeClientBrief(lastUserMessage), recommendation: 'ADVANCE_TO_FINAL' }));
    await scored(a);
    expect(a.ctx.memory.ClientReport[0]!.recommendation).toBe('DO_NOT_ADVANCE');
  });

  it('skips generation when the match is not SCORED', async () => {
    const a = await setup(true, { matchState: 'INTERVIEW_IN_PROGRESS' });
    await scored(a);
    expect(a.ctx.memory.ClientReport).toHaveLength(0);
  });
});

describe('client-feedback: HITL Gate 2, delivery and decisions', () => {
  it('gate 2 ON: report waits for recruiter sign-off, then is delivered and match -> CLIENT_NOTIFIED', async () => {
    const a = await setup(true);
    const delivered: unknown[] = [];
    a.ctx.eventBus.subscribe('CLIENT_REPORT_DELIVERED', (p) => void delivered.push(p));
    await scored(a);
    expect(delivered).toHaveLength(0);

    const list = await a.app.inject({ method: 'GET', url: '/api/reports' });
    expect(list.statusCode).toBe(200);
    expect(list.json().items[0]).toMatchObject({
      matchId: 'match_1',
      jobTitle: 'Senior Backend Engineer',
      candidateFirstName: 'Maria',
      caliberScore: 82,
      recommendation: 'ADVANCE_TO_FINAL',
      status: 'PENDING_SIGNOFF',
      deliveryChannel: null,
    });

    // decision before delivery -> 409
    const early = await a.app.inject({ method: 'POST', url: `/api/reports/${list.json().items[0].id}/decision`, payload: { decision: 'HIRED' } });
    expect(early.statusCode).toBe(409);

    // Sign-off is staff-only: a client (even of this job) gets 403.
    const clientHeaders = await a.authHeader('client', { clientName: 'Acme Fintech' });
    const bad = await a.app.inject({ method: 'POST', url: '/api/reports/match_1/signoff', headers: clientHeaders, payload: {} });
    expect(bad.statusCode).toBe(403);
    // ...and a client never sees a report before it is delivered.
    expect((await a.app.inject({ method: 'GET', url: '/api/reports/match_1', headers: clientHeaders })).statusCode).toBe(404);

    const res = await a.app.inject({
      method: 'POST',
      url: '/api/reports/match_1/signoff',
      headers: await a.authHeader('recruiter', { email: 'rec@agency.test' }),
      payload: { recruiter: 'spoofed@evil.test' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'DELIVERED', signedOffBy: 'rec@agency.test' });
    await a.ctx.settle();
    expect(match(a).state).toBe('CLIENT_NOTIFIED');
    expect(delivered).toEqual([{ matchId: 'match_1', reportId: res.json().id }]);
    expect(a.ctx.memory.AuditLog.map((l) => l.action)).toEqual(
      expect.arrayContaining(['CLIENT_REPORT_SIGNED_OFF', 'CLIENT_REPORT_DELIVERED', 'MATCH_STATE_CHANGED']),
    );

    const again = await a.app.inject({ method: 'POST', url: '/api/reports/match_1/signoff', payload: { recruiter: 'rec@agency.test' } });
    expect(again.statusCode).toBe(409);

    const detail = await a.app.inject({ method: 'GET', url: `/api/reports/${res.json().id}` });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({ status: 'DELIVERED', deliveryChannel: 'CLIENT_PORTAL', deliveredAt: NOW.toISOString() });
    expect(detail.json().brief.headline).toBeTruthy();
    expect(detail.json().auditTrail.some((e: { action: string }) => e.action === 'CLIENT_REPORT_SIGNED_OFF')).toBe(true);
  });

  it('gate 2 OFF (via PUT /settings/hitl): report is delivered immediately', async () => {
    const a = await setup(true);
    expect((await a.app.inject({ method: 'GET', url: '/api/settings/hitl' })).json()).toEqual({ gate2Enabled: true, source: 'config' });
    // Changing settings is admin-only (section 13.2).
    const denied = await a.app.inject({ method: 'PUT', url: '/api/settings/hitl', payload: { gate2Enabled: false } });
    expect(denied.statusCode).toBe(403);
    const put = await a.app.inject({ method: 'PUT', url: '/api/settings/hitl', headers: await a.authHeader('admin'), payload: { gate2Enabled: false } });
    expect(put.json()).toEqual({ gate2Enabled: false, source: 'setting' });
    expect((await a.app.inject({ method: 'GET', url: '/api/settings/hitl' })).json().gate2Enabled).toBe(false);
    expect(a.ctx.memory.AppSetting.find((s) => s.key === 'hitl.gate2Enabled')?.value).toBe(false);

    await scored(a);
    const report = a.ctx.memory.ClientReport[0]!;
    expect(report.status).toBe('DELIVERED');
    expect(report.deliveredAt).toEqual(NOW);
    expect(report.signedOffBy).toBeNull();
    expect(match(a).state).toBe('CLIENT_NOTIFIED');
  });

  it('config default OFF delivers immediately; decision HIRED/REJECTED transitions the match and invalid ones 409', async () => {
    const a = await setup(false);
    await scored(a);
    const reportId = a.ctx.memory.ClientReport[0]!.id;

    const invalid = await a.app.inject({ method: 'POST', url: `/api/reports/${reportId}/decision`, payload: { decision: 'MAYBE' } });
    expect(invalid.statusCode).toBe(400);

    // The client of the job records the decision; decidedBy comes from its token, not from the body.
    const client = await a.authHeader('client', { clientName: 'Acme Fintech', email: 'client@acme.test' });
    const other = await a.authHeader('client', { clientName: 'Globex', email: 'client@globex.test' });
    const foreign = await a.app.inject({ method: 'POST', url: `/api/reports/${reportId}/decision`, headers: other, payload: { decision: 'HIRED' } });
    expect(foreign.statusCode).toBe(404);
    const res = await a.app.inject({
      method: 'POST',
      url: `/api/reports/${reportId}/decision`,
      headers: client,
      payload: { decision: 'HIRED', decidedBy: 'spoofed@evil.test' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ decision: 'HIRED', decidedBy: 'client@acme.test' });
    expect(match(a).state).toBe('HIRED');
    expect(a.ctx.memory.AuditLog.some((l) => l.action === 'CLIENT_HIRING_DECISION')).toBe(true);

    const twice = await a.app.inject({ method: 'POST', url: `/api/reports/${reportId}/decision`, payload: { decision: 'REJECTED' } });
    expect(twice.statusCode).toBe(409);

    expect((await a.app.inject({ method: 'GET', url: '/api/reports/nope' })).statusCode).toBe(404);
  });

  it('decision REJECTED moves CLIENT_NOTIFIED -> REJECTED', async () => {
    const a = await setup(false);
    await scored(a);
    const res = await a.app.inject({ method: 'POST', url: '/api/reports/match_1/decision', payload: { decision: 'REJECTED' } });
    expect(res.statusCode).toBe(200);
    expect(match(a).state).toBe('REJECTED');
  });
});
