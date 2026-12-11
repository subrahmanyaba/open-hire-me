/**
 * Interview feature - local DTOs and Zod schemas (tool I/O for LiveInterviewAgent).
 * Job / JobMatch shapes are re-declared here (never imported from sibling features) and parsed leniently
 * by `context.ts`, because those JSON columns are owned and evolved by onboarding/matching.
 */
import { z } from 'zod';

export const MIN_TURNS = 6;
export const MAX_TURNS = 8;
export const DEFAULT_MAX_TURNS = 7;

export const TOPIC_KINDS = ['TECHNICAL', 'GAP', 'BEHAVIORAL', 'ROLE_FIT'] as const;
export type TopicKind = (typeof TOPIC_KINDS)[number];

/** OPEN = first question, CLOSE = wrap-up after the final answer. */
export const TURN_INTENTS = ['OPEN', 'PROBE', 'STEP_UP', 'NEW_TOPIC', 'CLOSE'] as const;
export type TurnIntent = (typeof TURN_INTENTS)[number];

export const INTEGRITY_FLAG_TYPES = ['CONTRADICTION', 'PASTE_LIKE', 'GENERIC', 'DUPLICATE', 'FAST_ANSWER'] as const;
export type IntegrityFlagType = (typeof INTEGRITY_FLAG_TYPES)[number];
export const SEVERITIES = ['LOW', 'MEDIUM', 'HIGH'] as const;
export type Severity = (typeof SEVERITIES)[number];

export const DIMENSIONS = ['technicalDepth', 'problemSolving', 'communication', 'roleFit'] as const;
export type Dimension = (typeof DIMENSIONS)[number];

/**
 * Candidate Caliber Score weights (sum = 1). Technical depth dominates because the interview is
 * primarily a technical screen; the other three share the remainder.
 */
export const CALIBER_WEIGHTS: Record<Dimension, number> = {
  technicalDepth: 0.35,
  problemSolving: 0.25,
  communication: 0.2,
  roleFit: 0.2,
};

/** Points deducted from the weighted score per integrity flag severity (total capped). */
export const INTEGRITY_PENALTY: Record<Severity, number> = { HIGH: 10, MEDIUM: 5, LOW: 2 };
export const INTEGRITY_PENALTY_CAP = 25;
/** A dimension scored above this without any verified transcript evidence is capped to it. */
export const UNSUPPORTED_DIMENSION_CAP = 60;

// ---------------------------------------------------------------------------
// Tool schemas
// ---------------------------------------------------------------------------

export const zTopic = z.object({
  id: z.string().min(1),
  kind: z.enum(TOPIC_KINDS),
  skill: z.string().min(1),
  rationale: z.string(),
  startDifficulty: z.number().int().min(1).max(3),
});
export type InterviewTopic = z.infer<typeof zTopic>;

export const zPlan = z.object({
  maxTurns: z.number().int().min(MIN_TURNS).max(MAX_TURNS),
  topics: z.array(zTopic).min(1),
  focusAreas: z.array(z.string()),
  rationale: z.string(),
});
export type InterviewPlan = z.infer<typeof zPlan>;

export const zIntegrityFlag = z.object({
  type: z.enum(INTEGRITY_FLAG_TYPES),
  severity: z.enum(SEVERITIES),
  turn: z.number().int().min(0),
  detail: z.string(),
});
export type IntegrityFlag = z.infer<typeof zIntegrityFlag>;

export const zAssessment = z.object({
  /** 0 (no substance) .. 5 (expert-level, specific, reasoned) */
  depth: z.number().min(0).max(5),
  /** 0 (concrete) .. 1 (entirely vague) */
  vagueness: z.number().min(0).max(1),
  vague: z.boolean(),
  skillsDemonstrated: z.array(z.string()),
  consistent: z.boolean(),
  integrityFlags: z.array(zIntegrityFlag),
  notes: z.string(),
});
export type AnswerAssessment = z.infer<typeof zAssessment>;

export const zNextTurn = z.object({
  /** Assessment of the answer just given (null for the opening question). */
  assessment: zAssessment.nullable(),
  decision: z.object({
    intent: z.enum(TURN_INTENTS),
    topicId: z.string().nullable(),
    difficulty: z.number().int().min(1).max(3),
    reason: z.string(),
  }),
  question: z.string().min(1),
  done: z.boolean(),
});
export type NextTurn = z.infer<typeof zNextTurn>;

export const zEvidence = z.object({
  dimension: z.enum(DIMENSIONS),
  quote: z.string().min(1),
  turn: z.number().int().min(0),
});
export type EvidenceQuote = z.infer<typeof zEvidence>;

export const zScore = z.object({
  dimensions: z.object({
    technicalDepth: z.number(),
    problemSolving: z.number(),
    communication: z.number(),
    roleFit: z.number(),
  }),
  strengths: z.array(z.string()),
  redFlags: z.array(z.string()),
  evidence: z.array(zEvidence),
  summary: z.string(),
});
export type RawScore = z.infer<typeof zScore>;

// ---------------------------------------------------------------------------
// Feature-local DTOs
// ---------------------------------------------------------------------------

/** Blind interview context (no candidate PII) built from Job + JobMatch rows. */
export interface InterviewContext {
  sessionId: string;
  matchId: string;
  jobId: string;
  candidateId: string;
  jobTitle: string;
  client: string;
  seniority: string | null;
  minYears: number | null;
  mustHaveSkills: string[];
  niceToHaveSkills: string[];
  /** Skill gaps flagged by matching (JobMatch.gaps). */
  gaps: string[];
  /** Rubric criteria the matcher scored low / BORDERLINE. */
  borderlineCriteria: string[];
  matchVerdict: string | null;
  matchScore: number | null;
}

/** Deterministic, code-computed features of an answer (never trusted from the LLM). */
export interface AnswerFeatures {
  words: number;
  chars: number;
  numbers: number;
  tools: string[];
  skillHit: boolean;
  reasoning: number;
  hedges: number;
  buzzwords: number;
}

/** One question/answer exchange. */
export interface TurnRecord {
  turn: number;
  topicId: string | null;
  kind: TopicKind | null;
  skill: string | null;
  difficulty: number;
  intent: TurnIntent;
  question: string;
  answer: string | null;
  latencyMs: number | null;
  features: AnswerFeatures | null;
  assessment: AnswerAssessment | null;
}

/** Shape persisted in InterviewSession.signals. */
export interface SessionSignals {
  integrityFlags: IntegrityFlag[];
  turnLog: Array<{ turn: number; intent: TurnIntent; topicId: string | null; depth: number | null; vague: boolean | null }>;
}

export interface CalibratedScore {
  caliberScore: number;
  breakdown: {
    technicalDepth: number;
    problemSolving: number;
    communication: number;
    roleFit: number;
    weights: Record<Dimension, number>;
    rawWeighted: number;
    integrityPenalty: number;
    cappedDimensions: Dimension[];
    unverifiedEvidenceDropped: number;
    formula: string;
  };
  strengths: string[];
  redFlags: string[];
  evidence: EvidenceQuote[];
  summary: string;
  integrityFlags: IntegrityFlag[];
}
