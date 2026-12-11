/**
 * Evidence verification + score blending + verdict.
 *
 * Evidence: every citation the LLM returns must be a verbatim quote of the redacted profile text the LLM saw.
 * Matching is case-insensitive and whitespace-normalised (surrounding quote marks / ellipses stripped).
 * Quotes that do not occur are dropped from evidence and reported as `unverifiedCitations`. A criterion scored
 * above UNSUPPORTED_SCORE_CAP with zero verified quotes is capped at UNSUPPORTED_SCORE_CAP.
 *
 * Overall score (0..100):
 *   overall = 100 * ( W_RUBRIC * rubricScore + W_SIMILARITY * similarityScore + W_COVERAGE * mustHaveCoverage )
 *   rubricScore      = sum_i(weight_i * score_i / 5)              (weights normalised to 1)
 *   similarityScore  = clamp((cosine - SIM_FLOOR) / (SIM_CEIL - SIM_FLOOR), 0, 1)
 *   mustHaveCoverage = matched must-have skills / total must-have skills
 *   with W_RUBRIC = 0.6, W_SIMILARITY = 0.25, W_COVERAGE = 0.15.
 *
 * Verdict: any hard constraint failed -> REJECT; overall >= 70 -> STRONG_MATCH; >= 50 -> BORDERLINE; else REJECT.
 */
import type { MatchVerdict } from '../../../core/contracts';
import type { RubricCriterion } from './job-criteria';

export const WEIGHTS = { rubric: 0.6, similarity: 0.25, coverage: 0.15 } as const;
export const SIM_FLOOR = 0.05;
export const SIM_CEIL = 0.55;
export const STRONG_THRESHOLD = 70;
export const BORDERLINE_THRESHOLD = 50;
export const UNSUPPORTED_SCORE_CAP = 2;

export interface RawCriterionEvaluation {
  key: string;
  score: number;
  rationale: string;
  evidence: string[];
}

export interface CriterionScore {
  key: string;
  label: string;
  weight: number;
  score: number;
  /** Score the LLM originally gave (differs when capped for missing evidence). */
  llmScore: number;
  rationale: string;
  capped: boolean;
}

export interface EvidenceItem {
  criterion: string;
  quote: string;
  source: 'redacted_profile';
  verified: true;
}

export interface UnverifiedCitation {
  criterion: string;
  quote: string;
  reason: string;
}

function norm(s: string): string {
  return s.replace(/\s+/g, ' ').trim().toLowerCase();
}

function cleanQuote(q: string): string {
  return q
    .trim()
    .replace(/^["'“‘`]+|["'”’`]+$/g, '')
    .replace(/^(\.\.\.|…)\s*|\s*(\.\.\.|…)$/g, '')
    .trim();
}

/** True when `quote` occurs verbatim (case/whitespace-insensitive) in `text`. */
export function quoteOccursIn(quote: string, text: string): boolean {
  const q = norm(cleanQuote(quote));
  return q.length >= 3 && norm(text).includes(q);
}

export function verifyEvidence(
  rubric: readonly RubricCriterion[],
  evaluations: readonly RawCriterionEvaluation[],
  profileText: string,
): { scores: CriterionScore[]; evidence: EvidenceItem[]; unverified: UnverifiedCitation[] } {
  const scores: CriterionScore[] = [];
  const evidence: EvidenceItem[] = [];
  const unverified: UnverifiedCitation[] = [];

  for (const criterion of rubric) {
    const ev = evaluations.find((e) => e.key === criterion.key);
    const llmScore = ev ? Math.max(0, Math.min(5, ev.score)) : 0;
    let verifiedCount = 0;
    for (const quote of ev?.evidence ?? []) {
      if (quoteOccursIn(quote, profileText)) {
        verifiedCount++;
        evidence.push({ criterion: criterion.key, quote: cleanQuote(quote), source: 'redacted_profile', verified: true });
      } else {
        unverified.push({ criterion: criterion.key, quote, reason: 'Quote not found verbatim in the redacted profile' });
      }
    }
    const capped = llmScore > UNSUPPORTED_SCORE_CAP && verifiedCount === 0;
    scores.push({
      key: criterion.key,
      label: criterion.label,
      weight: criterion.weight,
      score: capped ? UNSUPPORTED_SCORE_CAP : llmScore,
      llmScore,
      rationale: ev?.rationale ?? 'Criterion not evaluated by the model',
      capped,
    });
  }
  return { scores, evidence, unverified };
}

export function rubricScore(scores: readonly CriterionScore[]): number {
  const total = scores.reduce((s, c) => s + c.weight, 0);
  if (total <= 0) return 0;
  return scores.reduce((s, c) => s + c.weight * (c.score / 5), 0) / total;
}

export function similarityScore(cosine: number): number {
  return Math.max(0, Math.min(1, (cosine - SIM_FLOOR) / (SIM_CEIL - SIM_FLOOR)));
}

export function overallScore(parts: { rubric: number; cosine: number; coverage: number }): number {
  const v =
    100 * (WEIGHTS.rubric * parts.rubric + WEIGHTS.similarity * similarityScore(parts.cosine) + WEIGHTS.coverage * parts.coverage);
  return Math.round(v * 10) / 10;
}

export function verdictFor(overall: number, hardConstraintsPassed: boolean): MatchVerdict {
  if (!hardConstraintsPassed) return 'REJECT';
  if (overall >= STRONG_THRESHOLD) return 'STRONG_MATCH';
  if (overall >= BORDERLINE_THRESHOLD) return 'BORDERLINE';
  return 'REJECT';
}
