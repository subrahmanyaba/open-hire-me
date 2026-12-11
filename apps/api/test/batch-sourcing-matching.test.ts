/**
 * Required suite #2: batch sourcing (cron, threshold, manual) -> SourcedCandidates with batch/provenance ->
 * PII-stripped matching -> verdicts + evidence -> PENDING_HITL_APPROVAL, idempotent re-runs.
 * Exercises onboarding + sourcing + matching together through HTTP + the event bus.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LLMRequest, MemoryQueue } from '@platform/shared';
import { EVENTS, QUEUES } from '../src/core/contracts';
import { DEMO_JOBS, EXTRA_JOB } from '../src/core/seed/demo-data';
import { agentRunsFor, createJob, get, matches, onboardDemoJobs, post, type Json } from './flows';
import { buildTestApp, type TestApp } from './helpers';

const EVALUATE_TOOL = 'evaluate_candidate_against_rubric';

let t: TestApp;
let llmRequests: LLMRequest[];

beforeEach(async () => {
  t = await buildTestApp();
  llmRequests = [];
  const original = t.ctx.llm.complete.bind(t.ctx.llm);
  vi.spyOn(t.ctx.llm, 'complete').mockImplementation(async (req) => {
    llmRequests.push(req);
    return original(req);
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await t.close();
});

const batches = async () => (await get<{ items: Json[] }>(t, '/sourcing/batches')).items;
const matchingRequests = () => llmRequests.filter((r) => r.tools?.some((tool) => tool.name === EVALUATE_TOOL));

describe('batch sourcing triggers', () => {
  it('THRESHOLD: the 3rd JOB_ONBOARDED starts one batch covering every active job', async () => {
    const jobs = await onboardDemoJobs(t);
    const all = await batches();
    expect(all).toHaveLength(1);
    const [batch] = all;
    expect(batch!.trigger).toBe('THRESHOLD');
    expect(batch!.status).toBe('COMPLETED');
    expect([...batch!.jobIds].sort()).toEqual(jobs.map((j) => j.id).sort());
    expect(batch!.candidatesNew).toBeGreaterThan(5);

    // sourcing stamps Job.lastSourcedAt (documented ownership exception)
    for (const j of jobs) expect((await get(t, `/jobs/${j.id}`)).lastSourcedAt).toBeTruthy();
    expect(agentRunsFor(t, 'ScreeningSourcingAgent').filter((r) => r.batchId === batch!.id)).toHaveLength(3);
  });

  it('CRON: the repeatable sourcing job creates a CRON batch for active jobs', async () => {
    await createJob(t, DEMO_JOBS[0]!); // below the threshold - no batch yet
    await t.ctx.settle();
    expect(await batches()).toHaveLength(0);

    const queue = t.ctx.queue.queues.get(QUEUES.SOURCING) as MemoryQueue;
    await queue.triggerRepeat('sourcing-cron');
    await t.ctx.settle();
    const [batch] = await batches();
    expect(batch!.trigger).toBe('CRON');
    expect(batch!.status).toBe('COMPLETED');
    expect(batch!.requestedBy).toBe('system:cron');
  });

  it('MANUAL: POST /sourcing/batches/run sources the requested job and tags candidates with batch provenance', async () => {
    const job = await createJob(t, EXTRA_JOB);
    const created = await post(t, '/sourcing/batches/run', { jobIds: [job.id] }, 201);
    expect(created.trigger).toBe('MANUAL');
    await t.ctx.settle();

    const batch = await get(t, `/sourcing/batches/${created.id}`);
    expect(batch.status).toBe('COMPLETED');
    expect(batch.sourcedCandidateIds.length).toBeGreaterThan(0);

    const candidates = (await get<{ items: Json[] }>(t, `/sourcing/candidates?batchId=${batch.id}`)).items;
    expect(candidates.length).toBe(batch.sourcedCandidateIds.length);
    for (const c of candidates) {
      expect(c.batchId).toBe(batch.id);
      expect(c.provenance.batchId).toBe(batch.id);
      expect(c.provenance.trigger).toBe('MANUAL');
      expect(c.provenance.adapter).toMatch(/simulator/);
      expect(c.provenance.matchedJobIds).toContain(job.id);
      expect(c.embeddingJson).toBeUndefined(); // vectors are not shipped over the API
    }
  });
});

describe('PII-stripped matching', () => {
  it('scores every (job, candidate) pair blind, with verdicts + verified evidence, into PENDING_HITL_APPROVAL', async () => {
    await onboardDemoJobs(t);
    const [batch] = await batches();
    const all = await matches(t);
    expect(all.length).toBe(batch!.jobIds.length * batch!.sourcedCandidateIds.length);
    expect(all.every((m) => m.batchId === batch!.id)).toBe(true);

    // Verdicts and states are consistent.
    const states = new Set(all.map((m) => m.state));
    expect([...states].every((s) => s === 'PENDING_HITL_APPROVAL' || s === 'REJECTED')).toBe(true);
    const pending = all.filter((m) => m.state === 'PENDING_HITL_APPROVAL');
    expect(pending.length).toBeGreaterThan(3);
    expect(pending.every((m) => m.verdict === 'STRONG_MATCH' || m.verdict === 'BORDERLINE')).toBe(true);
    expect(all.filter((m) => m.state === 'REJECTED').every((m) => m.verdict === 'REJECT')).toBe(true);
    expect(pending.some((m) => m.verdict === 'STRONG_MATCH')).toBe(true);

    // Scales: overallScore 0..100, vectorSimilarity 0..1, rubric scores 0..5.
    for (const m of all) {
      expect(m.overallScore).toBeGreaterThanOrEqual(0);
      expect(m.overallScore).toBeLessThanOrEqual(100);
      expect(m.vectorSimilarity).toBeGreaterThanOrEqual(-1);
      expect(m.vectorSimilarity).toBeLessThanOrEqual(1);
    }

    const detail = await get(t, `/matches/${pending[0]!.id}`);
    expect(detail.rubricScores.length).toBeGreaterThan(1);
    for (const r of detail.rubricScores) expect(r.score).toBeLessThanOrEqual(5);
    expect(detail.evidence.length).toBeGreaterThan(0);
    expect(detail.fairnessNotes).toBeTruthy();
    expect(detail.hardConstraints.length).toBeGreaterThan(0);

    // Blind review: the match view carries no name / contact details.
    const candidate = t.ctx.memory.SourcedCandidate.find((c) => c.id === detail.candidateId)!;
    const view = JSON.stringify(detail);
    expect(view).not.toContain(candidate.fullName);
    if (candidate.email) expect(view).not.toContain(candidate.email);

    // A MATCH_PENDING_APPROVAL event + audit trail per pending match.
    const audits = t.ctx.memory.AuditLog.filter((a) => a.entityId === detail.id).map((a) => (a.after as Json | null)?.state);
    expect(audits).toEqual(expect.arrayContaining(['MATCHED', 'PENDING_HITL_APPROVAL']));
  });

  it('never sends PII (names, emails, phones, profile URLs) to the LLM', async () => {
    await onboardDemoJobs(t);
    const reqs = matchingRequests();
    expect(reqs.length).toBeGreaterThan(5);
    expect(reqs.length).toBe(agentRunsFor(t, 'MatchingAgent').filter((r) => (r.toolCallsJson as Json[]).some((c) => c.name === EVALUATE_TOOL)).length);

    const payload = reqs.map((r) => JSON.stringify({ system: r.system, messages: r.messages })).join('\n');
    const sourced = t.ctx.memory.SourcedCandidate;
    expect(sourced.length).toBeGreaterThan(5);
    for (const c of sourced) {
      expect(payload).not.toContain(c.fullName);
      if (c.email) expect(payload).not.toContain(c.email);
      const phone = (c.rawProfile as Json | null)?.phone as string | undefined;
      if (phone) expect(payload).not.toContain(phone);
      if (c.profileUrl) expect(payload).not.toContain(c.profileUrl);
    }
    expect(payload).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/); // no email address at all
    expect(payload).toContain('[REDACTED'); // the redactor actually ran
  });
});

describe('idempotency', () => {
  it('re-delivered batch events and re-sourcing the same jobs never create duplicate matches or agent runs', async () => {
    const jobs = await onboardDemoJobs(t);
    const [batch] = await batches();
    const matchCount = t.ctx.memory.JobMatch.length;
    const matchingRuns = agentRunsFor(t, 'MatchingAgent').length;
    const llmCalls = matchingRequests().length;

    // 1. Duplicate SOURCING_BATCH_COMPLETED delivery (bypassing the bus's own dedupe key).
    await t.ctx.eventBus.publish(
      EVENTS.SOURCING_BATCH_COMPLETED,
      { batchId: batch!.id, jobIds: batch!.jobIds, sourcedCandidateIds: batch!.sourcedCandidateIds },
      { idempotencyKey: `replay:${batch!.id}` },
    );
    await t.ctx.settle();
    expect(t.ctx.memory.JobMatch.length).toBe(matchCount);
    expect(agentRunsFor(t, 'MatchingAgent').length).toBe(matchingRuns);

    // 2. A second manual batch over the same jobs: the same people are not re-sourced / re-matched.
    await post(t, '/sourcing/batches/run', { jobIds: jobs.map((j) => j.id) }, 201);
    await t.ctx.settle();
    const all = await batches();
    expect(all).toHaveLength(2);
    expect(all.find((b) => b.trigger === 'MANUAL')!.candidatesNew).toBe(0);
    expect(t.ctx.memory.JobMatch.length).toBe(matchCount);
    expect(matchingRequests().length).toBe(llmCalls);
  });
});
