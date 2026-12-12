import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildTestApp, type TestApp } from '../../../../test/helpers';
import { EVENTS, type JobMatch, type SourcedCandidate } from '../../../core/contracts';
import { EVALUATE_TOOL_NAME } from '../agent/rubric-tool';
import { createMatchingFeature } from '../index';
import { makeCandidate, makeJob } from './fixtures';

let t: TestApp;
const pending: Array<{ matchId: string }> = [];
const approved: Array<{ matchId: string }> = [];

beforeEach(async () => {
  t = await buildTestApp({ features: [createMatchingFeature()] });
  pending.length = 0;
  approved.length = 0;
  t.ctx.eventBus.subscribe(EVENTS.MATCH_PENDING_APPROVAL, (p) => void pending.push(p));
  t.ctx.eventBus.subscribe(EVENTS.OUTREACH_APPROVED, (p) => void approved.push(p));
});

afterEach(async () => {
  await t.close();
});

async function runBatch(jobIds: string[], candidates: SourcedCandidate[], batchId = 'batch_1') {
  await t.ctx.eventBus.publish(EVENTS.SOURCING_BATCH_COMPLETED, {
    batchId,
    jobIds,
    sourcedCandidateIds: candidates.map((c) => c.id),
  });
  await t.ctx.settle();
}

function matchFor(jobId: string, candidateId: string): JobMatch {
  const m = t.ctx.memory.JobMatch.find((x) => x.jobId === jobId && x.candidateId === candidateId);
  if (!m) throw new Error('match not found');
  return m;
}

describe('matching pipeline', () => {
  it('scores a strong candidate, moves it to PENDING_HITL_APPROVAL and logs an AgentRun', async () => {
    const job = makeJob();
    const cand = makeCandidate();
    t.ctx.memory.Job.push(job);
    t.ctx.memory.SourcedCandidate.push(cand);

    await runBatch([job.id], [cand]);

    const m = matchFor(job.id, cand.id);
    expect(m.state).toBe('PENDING_HITL_APPROVAL');
    expect(m.verdict).toBe('STRONG_MATCH');
    expect(m.overallScore).toBeGreaterThanOrEqual(70);
    expect(m.vectorSimilarity).toBeGreaterThan(0);
    expect(m.batchId).toBe('batch_1');
    expect(pending).toEqual([{ matchId: m.id, jobId: job.id, candidateId: cand.id }]);

    const runs = t.ctx.memory.AgentRun.filter((r) => r.matchId === m.id);
    expect(runs).toHaveLength(1);
    const run = runs[0]!;
    expect(run.agentName).toBe('MatchingAgent');
    expect(run.featureName).toBe('matching');
    expect(run.status).toBe('SUCCESS');
    expect(run.jobId).toBe(job.id);
    expect(run.candidateId).toBe(cand.id);
    expect(run.batchId).toBe('batch_1');
    expect(run.tokensUsed).toBeGreaterThan(0);
    const toolNames = (run.toolCallsJson as Array<{ name: string }>).map((c) => c.name);
    expect(toolNames).toEqual(['vector_similarity', 'hard_constraint_filter', EVALUATE_TOOL_NAME]);

    // audit trail for the transitions
    const actions = t.ctx.memory.AuditLog.filter((a) => a.entityId === m.id).map((a) => (a.after as { state: string }).state);
    expect(actions).toEqual(['MATCHED', 'PENDING_HITL_APPROVAL']);

    // evidence is verbatim and fairness notes are recorded
    const evidence = m.evidence as Array<{ criterion: string; quote: string }>;
    expect(evidence.length).toBeGreaterThan(0);
    const text = (m.redactedProfile as { text: string }).text;
    for (const e of evidence) expect(text.toLowerCase()).toContain(e.quote.toLowerCase());
    const fairness = m.fairnessNotes as { protectedAttributesExcluded: boolean; proxySignalWarnings: string[]; llmInputHash: string };
    expect(fairness.protectedAttributesExcluded).toBe(true);
    expect(fairness.llmInputHash).toMatch(/^[0-9a-f]{64}$/);
    expect(fairness.proxySignalWarnings.join(' ')).toMatch(/Institution names withheld/);
    expect(fairness.proxySignalWarnings.join(' ')).toMatch(/Employment gap/);
  });

  it('never sends PII to the LLM', async () => {
    const job = makeJob();
    const cand = makeCandidate();
    t.ctx.memory.Job.push(job);
    t.ctx.memory.SourcedCandidate.push(cand);

    await runBatch([job.id], [cand]);

    const calls = t.ctx.llm.calls.filter((c) => c.request.tools?.some((tool) => tool.name === EVALUATE_TOOL_NAME));
    expect(calls).toHaveLength(1);
    const sent = JSON.stringify({ system: calls[0]!.request.system, messages: calls[0]!.request.messages });
    for (const forbidden of [
      'Ada',
      'Lovelace',
      'ada.lovelace@example.com',
      '415 555 0134',
      'github.com',
      'photos/ada.jpg',
      'Berlin',
      '34 years old',
      'Imperial',
      '2014',
    ]) {
      expect(sent, `LLM input leaked "${forbidden}"`).not.toContain(forbidden);
    }
    expect(sent).not.toMatch(/\bShe\b/);
    expect(sent).toContain('[REDACTED_NAME]');
    expect(sent).toContain('Node.js');

    // redacted profile persisted on the match; AgentRun input holds only the redacted text
    const m = matchFor(job.id, cand.id);
    const stored = JSON.stringify(m.redactedProfile);
    expect(stored).not.toContain('Lovelace');
    expect(stored).not.toContain('example.com');
    const runInput = JSON.stringify(t.ctx.memory.AgentRun[0]!.input);
    expect(runInput).not.toContain('Lovelace');
    expect((m.redactedProfile as { summary: Record<string, number> }).summary.NAME).toBeGreaterThan(0);
  });

  it('drops evidence citations that are not verbatim and caps unsupported scores', async () => {
    t.ctx.llm.onTool(EVALUATE_TOOL_NAME, () => ({
      criteria: [
        {
          key: 'technical_skills',
          score: 5,
          rationale: 'Strong TypeScript.',
          evidence: ['Designed TypeScript API platform used by 30 teams', 'Invented TypeScript single-handedly'],
        },
        { key: 'relevant_experience', score: 5, rationale: 'Long tenure.', evidence: ['20 years at Google'] },
        { key: 'scope_impact', score: 4, rationale: 'Impact.', evidence: ['"reducing p99 latency by 40%"'] },
      ],
      summary: 'ok',
      gaps: [],
    }));
    const job = makeJob();
    const cand = makeCandidate();
    t.ctx.memory.Job.push(job);
    t.ctx.memory.SourcedCandidate.push(cand);

    await runBatch([job.id], [cand]);
    const m = matchFor(job.id, cand.id);
    const evidence = m.evidence as Array<{ criterion: string; quote: string }>;
    expect(evidence.map((e) => e.quote)).toEqual(['Designed TypeScript API platform used by 30 teams', 'reducing p99 latency by 40%']);

    const rubric = (m.scores as { rubric: Array<{ key: string; score: number; llmScore: number; capped: boolean }> }).rubric;
    const exp = rubric.find((r) => r.key === 'relevant_experience')!;
    expect(exp).toMatchObject({ llmScore: 5, score: 2, capped: true });
    expect(rubric.find((r) => r.key === 'technical_skills')).toMatchObject({ score: 5, capped: false });

    const fairness = m.fairnessNotes as { unverifiedCitations: Array<{ quote: string }> };
    expect(fairness.unverifiedCitations.map((u) => u.quote)).toEqual(['Invented TypeScript single-handedly', '20 years at Google']);
  });

  it('rejects candidates failing hard constraints without calling the LLM', async () => {
    const job = makeJob();
    const junior = makeCandidate({ fullName: 'Jo Junior', email: 'jo@example.com', yearsExperience: 1 });
    const faraway = makeCandidate({ fullName: 'Kai Faraway', email: 'kai@example.com', location: 'Tokyo, Japan' });
    const noSkills = makeCandidate({
      fullName: 'Sam Frontend',
      email: 'sam@example.com',
      skills: ['CSS', 'Figma'],
      rawProfile: { summary: 'Frontend designer working with CSS and Figma.' },
    });
    t.ctx.memory.Job.push(job);
    t.ctx.memory.SourcedCandidate.push(junior, faraway, noSkills);

    await runBatch([job.id], [junior, faraway, noSkills]);

    for (const [c, failing] of [
      [junior, 'min_years'],
      [faraway, 'location'],
      [noSkills, 'must_have_skills'],
    ] as const) {
      const m = matchFor(job.id, c.id);
      expect(m.state).toBe('REJECTED');
      expect(m.verdict).toBe('REJECT');
      expect(m.rejectedBy).toBe('MatchingAgent');
      expect(m.rejectedReason).toMatch(/Hard constraints failed/);
      const hc = (m.scores as { hardConstraints: Array<{ name: string; passed: boolean }> }).hardConstraints;
      expect(hc.find((h) => h.name === failing)?.passed).toBe(false);
      expect((m.fairnessNotes as { llmInvoked: boolean }).llmInvoked).toBe(false);
    }
    expect(t.ctx.llm.calls).toHaveLength(0);
    expect(pending).toHaveLength(0);
    // still one AgentRun per pair
    expect(t.ctx.memory.AgentRun).toHaveLength(3);
  });

  it('lets remote jobs match candidates anywhere', async () => {
    const job = makeJob({
      constraints: { location: 'Anywhere', remote: true, minYears: 5 },
      criteria: { ...(makeJob().criteria as object), location: { allowed: [], remotePolicy: 'REMOTE' } },
    });
    const cand = makeCandidate({ location: 'Tokyo, Japan' });
    t.ctx.memory.Job.push(job);
    t.ctx.memory.SourcedCandidate.push(cand);
    await runBatch([job.id], [cand]);
    expect(matchFor(job.id, cand.id).state).toBe('PENDING_HITL_APPROVAL');
  });

  it('flags a partially matching candidate as BORDERLINE and still sends it to HITL', async () => {
    const job = makeJob();
    const cand = makeCandidate({
      fullName: 'Lin Partial',
      email: 'lin@example.com',
      skills: ['TypeScript', 'Node.js'],
      yearsExperience: 5,
      rawProfile: {
        summary: 'Fullstack developer, TypeScript and Node.js, some React.',
        experience: [{ title: 'Developer', company: 'X', start: '2021', end: 'present', description: 'Built web apps' }],
      },
    });
    t.ctx.memory.Job.push(job);
    t.ctx.memory.SourcedCandidate.push(cand);
    await runBatch([job.id], [cand]);
    const m = matchFor(job.id, cand.id);
    expect(m.verdict).toBe('BORDERLINE');
    expect(m.state).toBe('PENDING_HITL_APPROVAL');
    expect(m.gaps).toContain('Missing must-have: PostgreSQL');
  });

  it('routes low-scoring candidates that pass constraints to REJECTED via MATCHED', async () => {
    t.ctx.llm.onTool(EVALUATE_TOOL_NAME, () => ({
      criteria: [
        { key: 'technical_skills', score: 1, rationale: 'Thin.', evidence: [] },
        { key: 'relevant_experience', score: 1, rationale: 'Thin.', evidence: [] },
        { key: 'scope_impact', score: 0, rationale: 'None.', evidence: [] },
      ],
      summary: 'weak',
      gaps: [],
    }));
    const job = makeJob();
    const cand = makeCandidate();
    t.ctx.memory.Job.push(job);
    t.ctx.memory.SourcedCandidate.push(cand);
    await runBatch([job.id], [cand]);
    const m = matchFor(job.id, cand.id);
    expect(m.verdict).toBe('REJECT');
    expect(m.state).toBe('REJECTED');
    const states = t.ctx.memory.AuditLog.filter((a) => a.entityId === m.id).map((a) => (a.after as { state: string }).state);
    expect(states).toEqual(['MATCHED', 'REJECTED']);
  });

  it('is idempotent under event re-delivery', async () => {
    const job = makeJob();
    const cand = makeCandidate();
    t.ctx.memory.Job.push(job);
    t.ctx.memory.SourcedCandidate.push(cand);

    await runBatch([job.id], [cand]);
    await runBatch([job.id], [cand]);
    await runBatch([job.id], [cand], 'batch_2');

    expect(t.ctx.memory.JobMatch.filter((m) => m.jobId === job.id && m.candidateId === cand.id)).toHaveLength(1);
    expect(t.ctx.memory.AgentRun).toHaveLength(1);
    expect(t.ctx.llm.calls).toHaveLength(1);
    expect(pending).toHaveLength(1);
  });

  it('pairs every job with every candidate in the batch and skips closed jobs', async () => {
    const a = makeJob();
    const b = makeJob({ title: 'Backend Engineer' });
    const closed = makeJob({ state: 'CLOSED' });
    const c1 = makeCandidate();
    const c2 = makeCandidate({ fullName: 'Grace Hopper', email: 'grace@example.com' });
    t.ctx.memory.Job.push(a, b, closed);
    t.ctx.memory.SourcedCandidate.push(c1, c2);
    await runBatch([a.id, b.id, closed.id], [c1, c2]);
    expect(t.ctx.memory.JobMatch).toHaveLength(4);
    expect(t.ctx.memory.JobMatch.some((m) => m.jobId === closed.id)).toBe(false);
  });
});

describe('HITL gate 1 API', () => {
  async function pendingMatch(): Promise<JobMatch> {
    const job = makeJob();
    const cand = makeCandidate();
    t.ctx.memory.Job.push(job);
    t.ctx.memory.SourcedCandidate.push(cand);
    await runBatch([job.id], [cand]);
    const m = matchFor(job.id, cand.id);
    expect(m.state).toBe('PENDING_HITL_APPROVAL');
    return m;
  }

  it('GET /matches/:id returns the blind review payload', async () => {
    const m = await pendingMatch();
    const res = await t.app.inject({ method: 'GET', url: `/api/matches/${m.id}` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({
      id: m.id,
      jobTitle: 'Senior Backend Engineer',
      state: 'PENDING_HITL_APPROVAL',
      verdict: 'STRONG_MATCH',
    });
    expect(body.vectorSimilarity).toBeGreaterThan(0);
    expect(body.rubricScores).toHaveLength(3);
    expect(body.hardConstraints).toHaveLength(3);
    expect(body.evidence.length).toBeGreaterThan(0);
    expect(body.fairnessNotes.protectedAttributesExcluded).toBe(true);
    expect(body.redactedProfile.text).toContain('[REDACTED_NAME]');
    expect(JSON.stringify(body)).not.toContain('Lovelace');

    const list = await t.app.inject({ method: 'GET', url: `/api/matches?state=PENDING_HITL_APPROVAL&jobId=${m.jobId}` });
    expect(list.statusCode).toBe(200);
    expect(list.json().items.map((i: { id: string }) => i.id)).toEqual([m.id]);

    expect((await t.app.inject({ method: 'GET', url: '/api/matches?state=NOPE' })).statusCode).toBe(400);
    expect((await t.app.inject({ method: 'GET', url: '/api/matches/missing' })).statusCode).toBe(404);
  });

  it('approve records the decision, audits, publishes OUTREACH_APPROVED once and 409s on repeat', async () => {
    const m = await pendingMatch();
    const res = await t.app.inject({
      method: 'POST',
      url: `/api/matches/${m.id}/approve`,
      // Identity comes from the JWT; a spoofed body `recruiter` is ignored.
      headers: await t.authHeader('recruiter', { email: 'rita@globex.test' }),
      payload: { recruiter: 'mallory@evil.test', note: 'Great fit' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ state: 'PENDING_HITL_APPROVAL', approvedBy: 'rita@globex.test', approvalNote: 'Great fit' });
    await t.ctx.settle();

    expect(approved).toEqual([{ matchId: m.id }]);
    const row = matchFor(m.jobId, m.candidateId);
    expect(row.approvedAt?.toISOString()).toBe('2026-12-11T09:00:00.000Z');
    const audit = t.ctx.memory.AuditLog.find((a) => a.entityId === m.id && a.action === 'MATCH_APPROVED_FOR_OUTREACH');
    expect(audit?.actor).toBe('rita@globex.test');

    const again = await t.app.inject({ method: 'POST', url: `/api/matches/${m.id}/approve`, payload: { recruiter: 'rita@globex.test' } });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('CONFLICT');

    const rejectAfter = await t.app.inject({ method: 'POST', url: `/api/matches/${m.id}/reject`, payload: { recruiter: 'x', reason: 'y' } });
    expect(rejectAfter.statusCode).toBe(409);
    await t.ctx.settle();
    expect(approved).toHaveLength(1);
  });

  it('reject moves to REJECTED with reason + audit; approving a rejected match is 409', async () => {
    const m = await pendingMatch();
    const bad = await t.app.inject({ method: 'POST', url: `/api/matches/${m.id}/reject`, payload: { recruiter: 'rita' } });
    expect(bad.statusCode).toBe(400);

    const res = await t.app.inject({
      method: 'POST',
      url: `/api/matches/${m.id}/reject`,
      headers: await t.authHeader('recruiter', { email: 'rita@globex.test' }),
      payload: { recruiter: 'mallory@evil.test', reason: 'Not enough domain depth' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ state: 'REJECTED', rejectedBy: 'rita@globex.test', rejectedReason: 'Not enough domain depth' });
    const audit = t.ctx.memory.AuditLog.find((a) => a.entityId === m.id && a.action === 'MATCH_REJECTED');
    expect(audit).toMatchObject({ actor: 'rita@globex.test' });

    const approve = await t.app.inject({ method: 'POST', url: `/api/matches/${m.id}/approve`, payload: { recruiter: 'rita' } });
    expect(approve.statusCode).toBe(409);
    const missing = await t.app.inject({ method: 'POST', url: '/api/matches/nope/approve', payload: { recruiter: 'rita' } });
    expect(missing.statusCode).toBe(404);
    await t.ctx.settle();
    expect(approved).toHaveLength(0);
  });
});
