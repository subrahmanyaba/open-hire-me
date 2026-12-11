/**
 * client-feedback - feature-local DTOs, schemas and lenient readers for sibling-owned JSON columns.
 * Sibling features (matching, interview) are built independently, so every JSON column is parsed
 * defensively with sensible fallbacks instead of importing their DTOs.
 */
import { z } from '@platform/shared';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const FEATURE_NAME = 'client-feedback';
export const DELIVERY_CHANNEL = 'CLIENT_PORTAL' as const;

export const HiringRecommendation = {
  ADVANCE_TO_FINAL: 'ADVANCE_TO_FINAL',
  HOLD: 'HOLD',
  DO_NOT_ADVANCE: 'DO_NOT_ADVANCE',
} as const;
export type HiringRecommendation = (typeof HiringRecommendation)[keyof typeof HiringRecommendation];
export const HIRING_RECOMMENDATIONS = Object.values(HiringRecommendation) as [HiringRecommendation, ...HiringRecommendation[]];

export const CALIBER_DIMENSIONS = ['technicalDepth', 'problemSolving', 'communication', 'roleFit'] as const;
export type CaliberDimension = (typeof CALIBER_DIMENSIONS)[number];
export const DIMENSION_LABELS: Record<CaliberDimension, string> = {
  technicalDepth: 'Technical Depth',
  problemSolving: 'Problem Solving',
  communication: 'Communication',
  roleFit: 'Role Fit',
};

// ---------------------------------------------------------------------------
// Feature-local read DTOs (adapted from sibling-owned rows)
// ---------------------------------------------------------------------------

export interface RubricScoreDTO {
  key: string;
  label: string;
  score: number | null;
  weight: number | null;
  rationale: string | null;
}

export interface MatchEvidenceDTO {
  criterion: string;
  quote: string;
}

export interface MatchSnapshotDTO {
  matchId: string;
  jobId: string;
  candidateId: string;
  state: string;
  verdict: string | null;
  overallScore: number | null;
  rubric: RubricScoreDTO[];
  evidence: MatchEvidenceDTO[];
  gaps: string[];
}

export interface CaliberSnapshotDTO {
  sessionId: string;
  caliberScore: number | null;
  dimensions: Record<CaliberDimension, number | null>;
  strengths: string[];
  redFlags: string[];
  evidence: Array<{ dimension: string; quote: string; turn: number | null }>;
  summary: string | null;
  completedAt: Date | null;
}

export interface TranscriptLineDTO {
  turn: number;
  role: string;
  content: string;
}

export interface JobSnapshotDTO {
  jobId: string;
  title: string;
  client: string;
  mustHaveSkills: string[];
}

// ---------------------------------------------------------------------------
// Brief (persisted in ClientReport.brief)
// ---------------------------------------------------------------------------

export interface TranscriptHighlight {
  quote: string;
  turn: number | null;
  dimension: string;
  whyItMatters: string;
  verified: true;
}

export interface BriefRisk {
  risk: string;
  severity: 'LOW' | 'MEDIUM' | 'HIGH';
  mitigation: string;
}

export interface AuditTrailEntry {
  kind: 'AGENT_RUN' | 'HITL_DECISION' | 'AUDIT';
  at: string;
  actor: string;
  action: string;
  detail: string;
  refId: string;
}

export interface ClientBrief {
  version: 1;
  headline: string;
  executiveSummary: string;
  candidate: { candidateId: string; firstName: string };
  job: { jobId: string; title: string; client: string };
  matchAssessment: {
    blindMatchScore: number | null;
    verdict: string | null;
    rubric: RubricScoreDTO[];
    note: string;
  };
  interviewAssessment: {
    caliberScore: number | null;
    dimensions: Array<{ key: CaliberDimension; label: string; score: number | null }>;
    summary: string | null;
  };
  topStrengths: string[];
  risks: BriefRisk[];
  transcriptHighlights: TranscriptHighlight[];
  recommendation: {
    action: HiringRecommendation;
    rationale: string;
    policyAction: HiringRecommendation;
    compositeScore: number | null;
  };
  highlightVerification: { proposed: number; verified: number; dropped: string[] };
  auditTrail: AuditTrailEntry[];
  delivery: { channel: typeof DELIVERY_CHANNEL };
  generatedAt: string;
}

// ---------------------------------------------------------------------------
// HTTP schemas
// ---------------------------------------------------------------------------

export const SignoffBody = z.object({ recruiter: z.string().trim().min(1, 'recruiter is required'), note: z.string().optional() });
export const DecisionBody = z.object({
  decision: z.enum(['HIRED', 'REJECTED']),
  decidedBy: z.string().trim().min(1).optional(),
  note: z.string().optional(),
});
export const HitlSettingsBody = z.object({ gate2Enabled: z.boolean(), updatedBy: z.string().optional() });
export const ListReportsQuery = z.object({
  status: z.enum(['DRAFT', 'PENDING_SIGNOFF', 'DELIVERED']).optional(),
  jobId: z.string().optional(),
});

// ---------------------------------------------------------------------------
// Lenient JSON readers
// ---------------------------------------------------------------------------

type Json = unknown;

const isObj = (v: Json): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

export function num(v: Json): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

export function str(v: Json): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v : null;
}

export function strArray(v: Json): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .map((x) => (typeof x === 'string' ? x : isObj(x) ? (str(x.text) ?? str(x.label) ?? str(x.description) ?? '') : ''))
    .filter((s) => s.trim() !== '');
}

/**
 * Score scales are explicit platform-wide (no guessing - a real 2/100 must never become 20/100):
 *   JobMatch.overallScore 0..100, InterviewSession.caliberScore + dimensions 0..100, matching rubric scores 0..5.
 */
export const RUBRIC_MAX = 5;

/** A 0..100 score, clamped and rounded. */
export function to100(v: number | null): number | null {
  if (v === null || !Number.isFinite(v)) return null;
  return Math.round(Math.max(0, Math.min(100, v)));
}

/** A matching rubric score (0..RUBRIC_MAX) expressed on the 0..100 scale. */
export function rubricTo100(v: number | null): number | null {
  return v === null ? null : to100((v / RUBRIC_MAX) * 100);
}

/** JobMatch.scores: `{ rubric: [...] }` | `[...]` | `{ key: number }`. */
export function readRubric(scores: Json): RubricScoreDTO[] {
  const list: Json[] = Array.isArray(scores)
    ? scores
    : isObj(scores) && Array.isArray(scores.rubric)
      ? scores.rubric
      : isObj(scores)
        ? Object.entries(scores)
            .filter(([, v]) => typeof v === 'number')
            .map(([key, score]) => ({ key, score }))
        : [];
  return list.filter(isObj).map((r, i) => {
    const key = str(r.key) ?? str(r.criterion) ?? str(r.name) ?? `criterion_${i + 1}`;
    return {
      key,
      label: str(r.label) ?? key,
      score: num(r.score),
      weight: num(r.weight),
      rationale: str(r.rationale) ?? str(r.reason) ?? null,
    };
  });
}

export function readMatchEvidence(evidence: Json): MatchEvidenceDTO[] {
  if (!Array.isArray(evidence)) return [];
  return evidence
    .filter(isObj)
    .map((e) => ({ criterion: str(e.criterion) ?? str(e.key) ?? 'general', quote: str(e.quote) ?? str(e.text) ?? '' }))
    .filter((e) => e.quote !== '');
}

/** InterviewSession.scoreBreakdown: `{ technicalDepth: 80 }` | `{ technicalDepth: { score: 80 } }` | `[{ dimension, score }]`. */
export function readDimensions(breakdown: Json): Record<CaliberDimension, number | null> {
  const out = Object.fromEntries(CALIBER_DIMENSIONS.map((d) => [d, null])) as Record<CaliberDimension, number | null>;
  const pick = (v: Json) => (isObj(v) ? num(v.score) : num(v));
  if (Array.isArray(breakdown)) {
    for (const item of breakdown.filter(isObj)) {
      const key = normaliseDimension(str(item.dimension) ?? str(item.key) ?? '');
      if (key) out[key] = to100(pick(item));
    }
  } else if (isObj(breakdown)) {
    for (const [k, v] of Object.entries(breakdown)) {
      const key = normaliseDimension(k);
      if (key) out[key] = to100(pick(v));
    }
  }
  return out;
}

export function normaliseDimension(raw: string): CaliberDimension | null {
  const k = raw.replace(/[\s_-]/g, '').toLowerCase();
  if (k.startsWith('technical')) return 'technicalDepth';
  if (k.startsWith('problem')) return 'problemSolving';
  if (k.startsWith('communic')) return 'communication';
  if (k.startsWith('rolefit') || k === 'fit' || k.startsWith('role')) return 'roleFit';
  return null;
}

export function readSessionEvidence(evidence: Json): Array<{ dimension: string; quote: string; turn: number | null }> {
  if (!Array.isArray(evidence)) return [];
  return evidence
    .filter(isObj)
    .map((e) => ({ dimension: str(e.dimension) ?? 'general', quote: str(e.quote) ?? str(e.text) ?? '', turn: num(e.turn) }))
    .filter((e) => e.quote !== '');
}

export function readMustHaveSkills(criteria: Json): string[] {
  if (!isObj(criteria)) return [];
  return strArray(criteria.mustHaveSkills ?? criteria.must_have_skills);
}

/** First name only - the brief never carries more candidate PII than first name + candidate id. */
export function firstNameOf(fullName: string | null | undefined): string {
  const first = (fullName ?? '').trim().split(/\s+/)[0];
  return first && first.length > 0 ? first : 'Candidate';
}

/** All name parts except the first (scrubbed from quotes). */
export function otherNamePartsOf(fullName: string | null | undefined): string[] {
  return (fullName ?? '').trim().split(/\s+/).slice(1).filter((p) => p.length > 1);
}

export function readBooleanSetting(value: Json): boolean | null {
  if (typeof value === 'boolean') return value;
  if (isObj(value) && typeof value.enabled === 'boolean') return value.enabled;
  if (typeof value === 'string') return ['true', '1', 'yes', 'on'].includes(value.toLowerCase());
  return null;
}

export function readBrief(brief: Json): Partial<ClientBrief> {
  return isObj(brief) ? (brief as Partial<ClientBrief>) : {};
}
