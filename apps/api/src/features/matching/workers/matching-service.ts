/**
 * Matching pipeline + HITL gate 1 commands. Owns JobMatch create (SOURCED) -> MATCHED -> PENDING_HITL_APPROVAL
 * (or -> REJECTED) and the approve / reject decisions.
 */
import { ConflictError, embed, MockLLMProvider, NotFoundError } from '@platform/shared';
import { EVENTS, type FeatureContext, type JobMatch, type MatchState } from '../../../core/contracts';
import { MatchingAgent } from '../agent/matching-agent';
import { mockEvaluateCandidate } from '../agent/mock-handler';
import { EVALUATE_TOOL_NAME } from '../agent/rubric-tool';
import { evaluateConstraints } from '../domain/constraints';
import { buildFairnessNotes } from '../domain/fairness';
import { jobEmbeddingText, toJobCriteria } from '../domain/job-criteria';
import { toCandidateProfile } from '../domain/profile';
import { redactProfile } from '../domain/redaction';
import { matchStateMachine } from '../domain/state';
import type { MatchingRepository, MatchPatch } from '../repository/matching-repository';

export const MATCHING_ACTOR = 'MatchingAgent';
const SKIP_JOB_STATES = new Set(['CLOSED', 'PAUSED']);

export interface MatchPairInput {
  jobId: string;
  candidateId: string;
  batchId: string | null;
}

export type ProcessOutcome =
  | { status: 'skipped'; reason: string; matchId?: string }
  | { status: 'processed'; matchId: string; state: MatchState };

/** Registers the deterministic mock rubric evaluator when running on MockLLMProvider. */
export function ensureMockHandler(ctx: Pick<FeatureContext, 'llm'>): void {
  if (ctx.llm instanceof MockLLMProvider && !ctx.llm.hasToolHandler(EVALUATE_TOOL_NAME)) {
    ctx.llm.onTool(EVALUATE_TOOL_NAME, (req) => mockEvaluateCandidate(req));
  }
}

function asVector(v: unknown): number[] | null {
  return Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'number') ? (v as number[]) : null;
}

export class MatchingService {
  private readonly agent: MatchingAgent;

  constructor(
    private readonly ctx: FeatureContext,
    private readonly repo: MatchingRepository,
  ) {
    ensureMockHandler(ctx);
    this.agent = new MatchingAgent({ llm: ctx.llm, agentRuns: ctx.agentRuns, clock: ctx.clock });
  }

  private async transition(match: JobMatch, to: MatchState, patch: MatchPatch, actor: string, metadata?: Record<string, unknown>) {
    matchStateMachine.assert(match.state, to);
    const updated = await this.repo.updateMatch(match.id, { ...patch, state: to, stateChangedAt: this.ctx.clock() }, { state: match.state });
    if (!updated) throw new ConflictError(`Match ${match.id} changed concurrently (expected ${match.state})`);
    await this.ctx.audit.log({
      actor,
      action: 'MATCH_STATE_CHANGED',
      entityType: 'JobMatch',
      entityId: match.id,
      before: { state: match.state },
      after: { state: to, verdict: updated.verdict, overallScore: updated.overallScore },
      metadata: { jobId: match.jobId, candidateId: match.candidateId, ...metadata },
    });
    return updated;
  }

  async processPair(input: MatchPairInput): Promise<ProcessOutcome> {
    const [job, candidate] = await Promise.all([this.repo.getJob(input.jobId), this.repo.getCandidate(input.candidateId)]);
    if (!job) return { status: 'skipped', reason: `job ${input.jobId} not found` };
    if (!candidate) return { status: 'skipped', reason: `candidate ${input.candidateId} not found` };
    if (SKIP_JOB_STATES.has(job.state)) return { status: 'skipped', reason: `job is ${job.state}` };

    let match = await this.repo.createMatch(input);
    if (match.state !== 'SOURCED') return { status: 'skipped', reason: `already ${match.state}`, matchId: match.id };

    // 1. PII redaction - before ANY scoring / embedding / LLM call.
    const profile = toCandidateProfile(candidate);
    const redacted = redactProfile(profile);
    const stored = await this.repo.updateMatch(match.id, { redactedProfile: redacted }, { state: 'SOURCED' });
    if (!stored) throw new ConflictError(`Match ${match.id} changed concurrently`);
    match = stored;

    // 2. Hybrid verification inputs.
    const criteria = toJobCriteria(job);
    const jobVec = asVector(job.embeddingJson) ?? embed(jobEmbeddingText(job, criteria));
    const candidateVec = embed(redacted.text);
    const similarity = await this.repo.vectorSimilarity(job.id, jobVec, candidateVec);
    const constraints = evaluateConstraints(profile, redacted.text, criteria);

    // 3. Agent (records AgentRun).
    const evaluation = await this.agent.run(
      { criteria, redacted, vectorSimilarity: similarity, constraints },
      { jobId: job.id, candidateId: candidate.id, batchId: input.batchId, matchId: match.id },
    );

    const fairness = buildFairnessNotes({
      profile,
      redacted,
      llmInvoked: evaluation.llmInvoked,
      rationales: evaluation.rubric.map((r) => r.rationale),
      unverified: evaluation.unverified,
    });

    const data: MatchPatch = {
      verdict: evaluation.verdict,
      overallScore: evaluation.overallScore,
      vectorSimilarity: Math.round(similarity * 10000) / 10000,
      scores: {
        rubric: evaluation.rubric,
        hardConstraints: constraints.results,
        breakdown: evaluation.breakdown,
        summary: evaluation.summary,
      },
      evidence: evaluation.evidence,
      fairnessNotes: fairness,
      gaps: evaluation.gaps,
    };

    if (!evaluation.llmInvoked) {
      const failed = constraints.results.filter((r) => !r.passed).map((r) => r.detail).join('; ');
      const done = await this.transition(
        match,
        'REJECTED',
        { ...data, rejectedBy: MATCHING_ACTOR, rejectedAt: this.ctx.clock(), rejectedReason: `Hard constraints failed: ${failed}` },
        MATCHING_ACTOR,
        { reason: 'HARD_CONSTRAINT_FAILED' },
      );
      return { status: 'processed', matchId: done.id, state: done.state };
    }

    match = await this.transition(match, 'MATCHED', data, MATCHING_ACTOR, { verdict: evaluation.verdict });
    if (evaluation.verdict === 'REJECT') {
      const done = await this.transition(
        match,
        'REJECTED',
        { rejectedBy: MATCHING_ACTOR, rejectedAt: this.ctx.clock(), rejectedReason: `Score ${evaluation.overallScore} below threshold` },
        MATCHING_ACTOR,
        { reason: 'BELOW_THRESHOLD' },
      );
      return { status: 'processed', matchId: done.id, state: done.state };
    }

    const pending = await this.transition(match, 'PENDING_HITL_APPROVAL', {}, MATCHING_ACTOR);
    await this.ctx.eventBus.publish(
      EVENTS.MATCH_PENDING_APPROVAL,
      { matchId: pending.id, jobId: pending.jobId, candidateId: pending.candidateId },
      { idempotencyKey: pending.id },
    );
    return { status: 'processed', matchId: pending.id, state: pending.state };
  }

  async approve(matchId: string, recruiter: string, note: string | null): Promise<JobMatch> {
    const match = await this.repo.getMatch(matchId);
    if (!match) throw new NotFoundError('Match', matchId);
    if (match.state !== 'PENDING_HITL_APPROVAL') {
      throw new ConflictError(`Match is ${match.state}; only PENDING_HITL_APPROVAL matches can be approved`, { state: match.state });
    }
    if (match.approvedAt) throw new ConflictError('Match already approved for outreach', { approvedBy: match.approvedBy });

    const now = this.ctx.clock();
    const updated = await this.repo.updateMatch(
      matchId,
      { approvedBy: recruiter, approvedAt: now, approvalNote: note },
      { state: 'PENDING_HITL_APPROVAL', notApproved: true },
    );
    if (!updated) throw new ConflictError('Match was modified concurrently; reload and retry');

    await this.ctx.audit.log({
      actor: recruiter,
      action: 'MATCH_APPROVED_FOR_OUTREACH',
      entityType: 'JobMatch',
      entityId: matchId,
      before: { state: match.state, approvedAt: null },
      after: { state: updated.state, approvedBy: recruiter, approvedAt: now.toISOString() },
      metadata: { note, jobId: match.jobId, candidateId: match.candidateId, verdict: match.verdict },
    });
    await this.ctx.eventBus.publish(EVENTS.OUTREACH_APPROVED, { matchId }, { idempotencyKey: matchId });
    return updated;
  }

  async reject(matchId: string, recruiter: string, reason: string): Promise<JobMatch> {
    const match = await this.repo.getMatch(matchId);
    if (!match) throw new NotFoundError('Match', matchId);
    if (match.state !== 'PENDING_HITL_APPROVAL' && match.state !== 'MATCHED') {
      throw new ConflictError(`Match is ${match.state}; only matches awaiting review can be rejected here`, { state: match.state });
    }
    if (match.approvedAt) throw new ConflictError('Match already approved for outreach', { approvedBy: match.approvedBy });

    const now = this.ctx.clock();
    matchStateMachine.assert(match.state, 'REJECTED');
    const updated = await this.repo.updateMatch(
      matchId,
      { state: 'REJECTED', stateChangedAt: now, rejectedBy: recruiter, rejectedAt: now, rejectedReason: reason },
      { state: match.state, notApproved: true },
    );
    if (!updated) throw new ConflictError('Match was modified concurrently; reload and retry');

    await this.ctx.audit.log({
      actor: recruiter,
      action: 'MATCH_REJECTED',
      entityType: 'JobMatch',
      entityId: matchId,
      before: { state: match.state },
      after: { state: 'REJECTED', rejectedBy: recruiter, rejectedReason: reason },
      metadata: { jobId: match.jobId, candidateId: match.candidateId, verdict: match.verdict, gate: 'HITL_1' },
    });
    return updated;
  }
}
