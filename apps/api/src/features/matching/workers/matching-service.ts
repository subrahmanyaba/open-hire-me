/**
 * Matching pipeline + HITL gate 1 commands. Owns JobMatch create (SOURCED) -> MATCHED -> PENDING_HITL_APPROVAL
 * (or -> REJECTED) and the approve / reject decisions.
 */
import { ConflictError, embed, MockLLMProvider, NotFoundError } from '@platform/shared';
import {
  EVENTS,
  outboxMessage,
  patchMatch,
  transitionMatch,
  type FeatureContext,
  type JobMatch,
  type MatchPatchInput,
  type MatchState,
  type OutboxMessage,
} from '../../../core/contracts';
import { MatchingAgent } from '../agent/matching-agent';
import { mockEvaluateCandidate } from '../agent/mock-handler';
import { EVALUATE_TOOL_NAME } from '../agent/rubric-tool';
import { evaluateConstraints } from '../domain/constraints';
import { buildFairnessNotes } from '../domain/fairness';
import { jobEmbeddingText, toJobCriteria } from '../domain/job-criteria';
import { toCandidateProfile } from '../domain/profile';
import { redactProfile } from '../domain/redaction';
import type { MatchingRepository } from '../repository/matching-repository';

export const MATCHING_ACTOR = 'MatchingAgent';
/** Recorded as approvedBy / audit actor when HITL gate 1 runs in an auto mode. */
export const HITL_AUTO_ACTOR = 'system:hitl-gate1-auto';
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

  /** State change + audit row + outbox events, atomically (core transitionMatch). Lost CAS -> ConflictError (retried). */
  private async transition(
    match: JobMatch,
    to: MatchState,
    patch: MatchPatchInput,
    actor: string,
    metadata?: Record<string, unknown>,
    events?: OutboxMessage[],
  ) {
    const res = await transitionMatch(this.ctx, {
      feature: 'matching',
      matchId: match.id,
      from: match.state,
      to,
      patch,
      events,
      audit: {
        actor,
        action: 'MATCH_STATE_CHANGED',
        before: { state: match.state },
        after: {
          state: to,
          verdict: patch.verdict !== undefined ? patch.verdict : match.verdict,
          overallScore: patch.overallScore !== undefined ? patch.overallScore : match.overallScore,
        },
        metadata: { jobId: match.jobId, candidateId: match.candidateId, ...metadata },
      },
    });
    if (!res.ok) throw new ConflictError(`Match ${match.id} changed concurrently (expected ${match.state})`);
    return res.match;
  }

  /** MATCHED -> REJECTED (below threshold) or -> PENDING_HITL_APPROVAL (+ MATCH_PENDING_APPROVAL, same transaction). */
  private async finishMatched(match: JobMatch): Promise<ProcessOutcome> {
    if (match.verdict === 'REJECT') {
      const done = await this.transition(
        match,
        'REJECTED',
        { rejectedBy: MATCHING_ACTOR, rejectedAt: this.ctx.clock(), rejectedReason: `Score ${match.overallScore} below threshold` },
        MATCHING_ACTOR,
        { reason: 'BELOW_THRESHOLD' },
      );
      return { status: 'processed', matchId: done.id, state: done.state };
    }
    const pending = await this.transition(match, 'PENDING_HITL_APPROVAL', {}, MATCHING_ACTOR, undefined, [
      outboxMessage(EVENTS.MATCH_PENDING_APPROVAL, { matchId: match.id, jobId: match.jobId, candidateId: match.candidateId }, match.id),
    ]);
    if (this.isAutoApprovable(pending)) await this.autoApprove(pending);
    return { status: 'processed', matchId: pending.id, state: pending.state };
  }

  /** HITL gate 1 policy (HITL_GATE1_MODE / HITL_GATE1_AUTO_MIN_SCORE). */
  private isAutoApprovable(match: JobMatch): boolean {
    const { mode, autoMinScore } = this.ctx.config.hitlGate1;
    if (mode === 'manual' || match.state !== 'PENDING_HITL_APPROVAL' || match.approvedAt) return false;
    if (mode === 'auto_strong' && match.verdict !== 'STRONG_MATCH') return false;
    return (match.overallScore ?? 0) >= autoMinScore;
  }

  /** System approval through the same path as a recruiter's, so audit + OUTREACH_APPROVED stay identical. */
  private async autoApprove(match: JobMatch): Promise<void> {
    const { mode, autoMinScore } = this.ctx.config.hitlGate1;
    await this.approve(
      match.id,
      HITL_AUTO_ACTOR,
      `Auto-approved (HITL_GATE1_MODE=${mode}, verdict ${match.verdict}, score ${match.overallScore}, min ${autoMinScore})`,
    );
  }

  async processPair(input: MatchPairInput): Promise<ProcessOutcome> {
    const [job, candidate] = await Promise.all([this.repo.getJob(input.jobId), this.repo.getCandidate(input.candidateId)]);
    if (!job) return { status: 'skipped', reason: `job ${input.jobId} not found` };
    if (!candidate) return { status: 'skipped', reason: `candidate ${input.candidateId} not found` };
    if (SKIP_JOB_STATES.has(job.state)) return { status: 'skipped', reason: `job is ${job.state}` };

    let match = await this.repo.createMatch(input);
    // A retry after a crash between the MATCHED and the next transition resumes instead of stranding the match.
    if (match.state === 'MATCHED' && match.verdict) return this.finishMatched(match);
    // Same for a crash between PENDING_HITL_APPROVAL and the gate 1 auto-approval.
    if (this.isAutoApprovable(match)) {
      await this.autoApprove(match);
      return { status: 'processed', matchId: match.id, state: match.state };
    }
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

    const data: MatchPatchInput = {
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
    return this.finishMatched(match);
  }

  async approve(matchId: string, recruiter: string, note: string | null): Promise<JobMatch> {
    const match = await this.repo.getMatch(matchId);
    if (!match) throw new NotFoundError('Match', matchId);
    if (match.state !== 'PENDING_HITL_APPROVAL') {
      throw new ConflictError(`Match is ${match.state}; only PENDING_HITL_APPROVAL matches can be approved`, { state: match.state });
    }
    if (match.approvedAt) throw new ConflictError('Match already approved for outreach', { approvedBy: match.approvedBy });

    const now = this.ctx.clock();
    // Approval columns + audit row + OUTREACH_APPROVED outbox row commit together: a crash can no longer leave an
    // approved match whose event was never published (re-approve would be rejected and nothing would retry).
    const res = await patchMatch(this.ctx, {
      feature: 'matching',
      matchId,
      expectState: 'PENDING_HITL_APPROVAL',
      requireNotApproved: true,
      patch: { approvedBy: recruiter, approvedAt: now, approvalNote: note },
      audit: {
        actor: recruiter,
        action: 'MATCH_APPROVED_FOR_OUTREACH',
        before: { state: match.state, approvedAt: null },
        after: { state: match.state, approvedBy: recruiter, approvedAt: now.toISOString() },
        metadata: { note, jobId: match.jobId, candidateId: match.candidateId, verdict: match.verdict },
      },
      events: [outboxMessage(EVENTS.OUTREACH_APPROVED, { matchId }, matchId)],
    });
    if (!res.ok) throw new ConflictError('Match was modified concurrently; reload and retry');
    return res.match;
  }

  async reject(matchId: string, recruiter: string, reason: string): Promise<JobMatch> {
    const match = await this.repo.getMatch(matchId);
    if (!match) throw new NotFoundError('Match', matchId);
    if (match.state !== 'PENDING_HITL_APPROVAL' && match.state !== 'MATCHED') {
      throw new ConflictError(`Match is ${match.state}; only matches awaiting review can be rejected here`, { state: match.state });
    }
    if (match.approvedAt) throw new ConflictError('Match already approved for outreach', { approvedBy: match.approvedBy });

    const now = this.ctx.clock();
    const res = await transitionMatch(this.ctx, {
      feature: 'matching',
      matchId,
      from: match.state,
      to: 'REJECTED',
      requireNotApproved: true,
      patch: { rejectedBy: recruiter, rejectedAt: now, rejectedReason: reason },
      audit: {
        actor: recruiter,
        action: 'MATCH_REJECTED',
        before: { state: match.state },
        after: { state: 'REJECTED', rejectedBy: recruiter, rejectedReason: reason },
        metadata: { jobId: match.jobId, candidateId: match.candidateId, verdict: match.verdict, gate: 'HITL_1' },
      },
    });
    if (!res.ok) throw new ConflictError('Match was modified concurrently; reload and retry');
    return res.match;
  }
}
