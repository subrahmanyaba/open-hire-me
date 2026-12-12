/**
 * MatchingAgent: hybrid verification of one (job, candidate) pair.
 *   (1) vector similarity  -> recorded as tool call `vector_similarity` (computed by the caller/repository)
 *   (2) hard constraints   -> recorded as tool call `hard_constraint_filter` (computed by the caller on the full profile)
 *   (3) rubric evaluation  -> LLM structured call `evaluate_candidate_against_rubric` on the REDACTED text only
 * then evidence verification, score blending, verdict and fairness notes.
 *
 * PII boundary: the agent's input type carries only the RedactedProfile + constraint outcomes; it never
 * receives the raw profile, so nothing identifying can reach the LLM from here.
 */
import { BaseAgent, type AgentExecution, type AgentDeps } from '@platform/shared';
import type { MatchVerdict } from '../../../core/contracts';
import type { ConstraintEvaluation } from '../domain/constraints';
import type { JobCriteria } from '../domain/job-criteria';
import type { RedactedProfile } from '../domain/redaction';
import {
  overallScore,
  rubricScore,
  similarityScore,
  verdictFor,
  verifyEvidence,
  WEIGHTS,
  type CriterionScore,
  type EvidenceItem,
  type UnverifiedCitation,
} from '../domain/scoring';
import { buildUserMessage, evaluateCandidateTool, MATCHING_SYSTEM_PROMPT } from './rubric-tool';

/** Display precision for breakdown components (the overall score is computed before rounding). */
const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;

export interface MatchingAgentInput {
  criteria: JobCriteria;
  redacted: RedactedProfile;
  vectorSimilarity: number;
  constraints: ConstraintEvaluation;
}

export interface MatchEvaluation {
  verdict: MatchVerdict;
  overallScore: number;
  vectorSimilarity: number;
  llmInvoked: boolean;
  rubric: CriterionScore[];
  evidence: EvidenceItem[];
  unverified: UnverifiedCitation[];
  gaps: string[];
  summary: string;
  breakdown: { rubricScore: number; similarityScore: number; mustHaveCoverage: number; weights: typeof WEIGHTS };
}

export class MatchingAgent extends BaseAgent<MatchingAgentInput, MatchEvaluation> {
  readonly name = 'MatchingAgent';
  readonly featureName = 'matching';

  constructor(deps: AgentDeps) {
    super(deps);
  }

  protected override summarizeInput(input: MatchingAgentInput): unknown {
    return {
      jobId: input.criteria.jobId,
      redactedProfileText: input.redacted.text,
      redactionSummary: input.redacted.summary,
      vectorSimilarity: input.vectorSimilarity,
      hardConstraintsPassed: input.constraints.passed,
    };
  }

  protected async execute(input: MatchingAgentInput, exec: AgentExecution): Promise<MatchEvaluation> {
    const { criteria, redacted, constraints } = input;

    exec.recordToolCall({
      name: 'vector_similarity',
      input: { embedding: 'redacted_profile vs job', metric: 'cosine' },
      output: { cosine: input.vectorSimilarity, normalized: similarityScore(input.vectorSimilarity) },
    });
    exec.recordToolCall({
      name: 'hard_constraint_filter',
      input: { minYears: criteria.minYears, mustHaveSkills: criteria.mustHaveSkills, remotePolicy: criteria.remotePolicy },
      output: { passed: constraints.passed, results: constraints.results, mustHaveCoverage: constraints.mustHaveCoverage },
    });

    const gapsFromConstraints = [
      ...constraints.missingMustHave.map((s) => `Missing must-have: ${s}`),
      ...constraints.missingNiceToHave.map((s) => `Nice-to-have not evidenced: ${s}`),
    ];

    if (!constraints.passed) {
      const rubric = criteria.rubric.map((r) => ({
        key: r.key,
        label: r.label,
        weight: r.weight,
        score: 0,
        llmScore: 0,
        rationale: 'Not evaluated: hard constraints failed',
        capped: false,
      }));
      const overall = overallScore({ rubric: 0, cosine: input.vectorSimilarity, coverage: constraints.mustHaveCoverage });
      return {
        verdict: 'REJECT',
        overallScore: overall,
        vectorSimilarity: input.vectorSimilarity,
        llmInvoked: false,
        rubric,
        evidence: [],
        unverified: [],
        gaps: gapsFromConstraints,
        summary: `Rejected by hard constraints: ${constraints.results.filter((r) => !r.passed).map((r) => r.detail).join('; ')}`,
        breakdown: {
          rubricScore: 0,
          similarityScore: round4(similarityScore(input.vectorSimilarity)),
          mustHaveCoverage: round4(constraints.mustHaveCoverage),
          weights: WEIGHTS,
        },
      };
    }

    const output = await exec.structured(evaluateCandidateTool, {
      system: MATCHING_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: buildUserMessage(criteria, redacted.text) }],
      temperature: 0,
      maxTokens: 2000,
      metadata: { agent: this.name },
    });

    const { scores, evidence, unverified } = verifyEvidence(criteria.rubric, output.criteria, redacted.text);
    const rScore = rubricScore(scores);
    const overall = overallScore({ rubric: rScore, cosine: input.vectorSimilarity, coverage: constraints.mustHaveCoverage });
    return {
      verdict: verdictFor(overall, true),
      overallScore: overall,
      vectorSimilarity: input.vectorSimilarity,
      llmInvoked: true,
      rubric: scores,
      evidence,
      unverified,
      gaps: [...new Set([...gapsFromConstraints, ...output.gaps])],
      summary: output.summary,
      breakdown: {
        rubricScore: round4(rScore),
        similarityScore: round4(similarityScore(input.vectorSimilarity)),
        mustHaveCoverage: round4(constraints.mustHaveCoverage),
        weights: WEIGHTS,
      },
    };
  }
}
