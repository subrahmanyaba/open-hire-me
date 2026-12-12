/**
 * Response types mirroring apps/api/prisma/schema.prisma rows as serialized over JSON (dates -> ISO strings).
 * Json columns are typed loosely; the UI reads them defensively because features fill them independently.
 */

export const JOB_STATES = ['DRAFT', 'ACTIVE_SOURCING', 'PAUSED', 'CLOSED'] as const;
export type JobState = (typeof JOB_STATES)[number];

export const MATCH_STATES = [
  'SOURCED',
  'MATCHED',
  'PENDING_HITL_APPROVAL',
  'OUTREACH_SENT',
  'ACKNOWLEDGED',
  'SLOT_SELECTED',
  'INTERVIEW_IN_PROGRESS',
  'SCORED',
  'CLIENT_NOTIFIED',
  'HIRED',
  'REJECTED',
] as const;
export type MatchState = (typeof MATCH_STATES)[number];

export type MatchVerdict = 'STRONG_MATCH' | 'BORDERLINE' | 'REJECT';
export type SourcingTrigger = 'CRON' | 'THRESHOLD' | 'MANUAL';
export type SourcingBatchStatus = 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED';
export type ReplyIntent = 'POSITIVE_ACK' | 'DECLINE' | 'QUESTION';
export type InterviewSessionStatus = 'NOT_STARTED' | 'IN_PROGRESS' | 'COMPLETED' | 'ABANDONED';
export type InterviewRole = 'INTERVIEWER' | 'CANDIDATE' | 'SYSTEM';
export type ClientReportStatus = 'DRAFT' | 'PENDING_SIGNOFF' | 'DELIVERED';
export type HiringDecision = 'HIRED' | 'REJECTED';
export type RemotePolicy = 'REMOTE' | 'HYBRID' | 'ONSITE';

export type Json = unknown;

export interface JobConstraints {
  location?: string;
  remote?: RemotePolicy | string | boolean;
  minYears?: number;
  salaryRange?: string | { min?: number; max?: number; currency?: string };
}

export interface JobCriteria {
  targetTitles?: string[];
  mustHaveSkills?: string[];
  niceToHaveSkills?: string[];
  minYearsExperience?: number;
  location?: { city?: string; country?: string; remotePolicy?: RemotePolicy; timezones?: string[]; allowed?: string[] };
  seniority?: string;
  summary?: string;
}

/** Persisted rubric item (weights normalized to sum to 1). `label` and `criterion` are aliases. */
export interface RubricItem {
  key: string;
  label: string;
  criterion: string;
  weight: number;
  description: string;
}

export interface Job {
  id: string;
  title: string;
  client: string;
  rawDescription: string;
  constraints: JobConstraints | null;
  criteria: JobCriteria | null;
  rubric: RubricItem[] | null;
  booleanQueries: string[];
  state: JobState;
  /** Valid next states for the state controls (every job view carries it). */
  allowedTransitions: JobState[];
  hasEmbedding: boolean;
  embeddingDimensions: number;
  /** Present on POST /jobs when the OnboardingAgent failed (job stays DRAFT; retry via PATCH status). */
  onboardingError?: string | null;
  onboardedAt: string | null;
  lastSourcedAt: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SourcingBatch {
  id: string;
  trigger: SourcingTrigger;
  status: SourcingBatchStatus;
  jobIds: string[];
  requestedBy: string | null;
  jobsProcessed: number;
  candidatesFound: number;
  candidatesNew: number;
  candidatesDuplicate: number;
  stats: Json | null;
  error: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Optional: batch detail may embed its candidates. */
  candidates?: SourcedCandidate[];
}

export interface Provenance {
  adapter?: string;
  query?: string;
  sourceUrl?: string;
  fetchedAt?: string;
  batchId?: string;
  trigger?: string;
  confidence?: number;
  matchedJobIds?: string[];
  seenOn?: string[];
}

export interface SourcedCandidate {
  id: string;
  batchId: string;
  jobId: string | null;
  source: string;
  externalId: string;
  dedupeKey: string;
  fullName: string;
  headline: string | null;
  location: string | null;
  email: string | null;
  profileUrl: string | null;
  yearsExperience: number | null;
  skills: string[];
  rawProfile: Json;
  provenance: Provenance | null;
  lastSeenAt: string;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Matching (GET /matches, /matches/:id) - blind views: no name, no contact details.
// Scales: overallScore 0..100, vectorSimilarity cosine -1..1, rubric score 0..RUBRIC_MAX.
// ---------------------------------------------------------------------------

export const RUBRIC_MAX = 5;

export interface RubricScore {
  key: string;
  label: string;
  /** 0..RUBRIC_MAX */
  score: number;
  weight: number;
  rationale?: string;
  llmScore?: number;
  capped?: boolean;
}

export interface HardConstraint {
  name: string;
  passed: boolean;
  detail?: string;
}

export interface EvidenceCitation {
  criterion: string;
  quote: string;
  source?: string;
  verified?: boolean;
}

export interface RedactedProfile {
  text?: string;
  fields?: Record<string, unknown>;
  redactions?: { type: string; valueHash?: string }[];
  droppedFields?: string[];
  summary?: string;
}

export interface FairnessNotes {
  protectedAttributesExcluded?: boolean;
  statement?: string;
  redactionSummary?: Record<string, number>;
  droppedFields?: string[];
  llmInputHash?: string;
  llmInvoked?: boolean;
  proxySignalWarnings?: string[];
  unverifiedCitations?: string[];
  notes?: string[];
}

export interface ScoreComposition {
  rubricScore: number;
  similarityScore: number;
  mustHaveCoverage: number;
  weights: { rubric: number; similarity: number; coverage: number };
}

export interface JobMatch {
  id: string;
  jobId: string;
  jobTitle: string | null;
  jobClient: string | null;
  candidateId: string;
  batchId: string | null;
  state: MatchState;
  verdict: MatchVerdict | null;
  /** 0..100 */
  overallScore: number | null;
  /** cosine similarity, -1..1 (in practice 0..1) */
  vectorSimilarity: number | null;
  summary: string | null;
  rubricScores: RubricScore[];
  hardConstraints: HardConstraint[];
  scoreBreakdown: ScoreComposition | null;
  evidence: EvidenceCitation[];
  fairnessNotes: FairnessNotes | null;
  redactedProfile: RedactedProfile | null;
  /** Blind, job-relevant facts only. */
  candidate: { headline: string | null; yearsExperience: number | null; skills: string[] };
  gaps: string[];
  approvedBy: string | null;
  approvedAt: string | null;
  approvalNote: string | null;
  rejectedBy: string | null;
  rejectedAt: string | null;
  rejectedReason: string | null;
  stateChangedAt: string;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Outreach (GET /inbox, /outreach/threads/:id)
// ---------------------------------------------------------------------------

export interface OutreachMessage {
  id: string;
  threadId: string;
  direction: 'OUTBOUND' | 'INBOUND';
  kind: string;
  subject: string | null;
  body: string;
  intent: ReplyIntent | null;
  intentConfidence: number | null;
  metadata: Json | null;
  createdAt: string;
}

/** GET /inbox item. */
export interface InboxThread {
  id: string;
  matchId: string;
  jobId: string;
  candidateId: string;
  candidateName: string | null;
  candidateEmail: string | null;
  jobTitle: string | null;
  client: string | null;
  subject: string;
  status: string;
  state: MatchState | null;
  messageCount: number;
  lastMessage: Pick<OutreachMessage, 'id' | 'direction' | 'kind' | 'body' | 'intent' | 'createdAt'> | null;
  lastMessageAt: string;
  unread: boolean;
  unreadCount: number;
  scheduleUrl: string | null;
}

export interface SlotView {
  id: string;
  startsAt: string;
  durationMinutes: number;
  label: string;
}

/** GET /outreach/threads/:id */
export interface OutreachThread {
  id: string;
  matchId: string;
  jobId: string;
  candidateId: string;
  candidateName: string | null;
  candidateEmail: string | null;
  subject: string;
  status: string;
  scheduleToken: string | null;
  scheduleTokenExpiresAt: string | null;
  lastMessageAt: string;
  createdAt: string;
  updatedAt: string;
  jobTitle: string | null;
  client: string | null;
  state: MatchState | null;
  scheduleUrl: string | null;
  scheduleLinkExpired: boolean | null;
  bookedSlot: (SlotView & { interviewUrl: string | null }) | null;
  unreadCount: number;
  messages: OutreachMessage[];
}

/** POST /outreach/threads/:id/reply and /simulate-reply (201). */
export interface ReplyResult {
  message: OutreachMessage;
}

// ---------------------------------------------------------------------------
// Scheduling (GET/POST /schedule/:token) - 404 unknown, 410 expired, 409 already booked
// ---------------------------------------------------------------------------

export interface ScheduleInfo {
  token: string;
  threadId: string;
  matchState: MatchState;
  job: { id: string; title: string; client: string };
  jobTitle: string;
  candidateFirstName: string;
  expiresAt: string;
  slots: SlotView[];
  /** interviewToken / interviewUrl are null when the raw link is no longer recoverable (e.g. the candidate was erased). */
  booked: (SlotView & { interviewToken: string | null; interviewUrl: string | null }) | null;
}

export interface ScheduleBooking {
  matchState: MatchState;
  slot: SlotView;
  interviewToken: string;
  interviewUrl: string;
}

// ---------------------------------------------------------------------------
// Interview (GET /interview/:token, POST start/messages, GET /interview/sessions/:id/score)
// ---------------------------------------------------------------------------

export interface InterviewMessage {
  id: string;
  role: InterviewRole;
  turn: number;
  content: string;
  createdAt: string;
}

export interface InterviewView {
  sessionId: string;
  status: InterviewSessionStatus;
  matchState: MatchState;
  modality: string;
  currentTurn: number;
  /** Turn budget (6-8), fixed when the session is created. */
  maxTurns: number;
  done: boolean;
  startedAt: string | null;
  completedAt: string | null;
  job: { id: string; title: string; client: string };
  slot: { id: string; startsAt: string; durationMinutes: number };
  messages: InterviewMessage[];
}

export interface InterviewTurnResult {
  sessionId: string;
  reply: string;
  done: boolean;
  turn: number;
  maxTurns: number;
}

/** Caliber dimensions are 0..100. */
export interface ScoreBreakdown {
  technicalDepth: number;
  problemSolving: number;
  communication: number;
  roleFit: number;
  weights?: Record<string, number>;
  rawWeighted?: number;
  integrityPenalty?: number;
  cappedDimensions?: string[];
  formula?: string;
}

export interface IntegrityFlag {
  type: string;
  severity: 'LOW' | 'MEDIUM' | 'HIGH';
  turn: number;
  detail: string;
}

export interface InterviewScore {
  sessionId: string;
  matchId: string;
  status: InterviewSessionStatus;
  /** 0..100 */
  caliberScore: number;
  breakdown: ScoreBreakdown;
  strengths: string[];
  redFlags: string[];
  evidence: { dimension: string; quote: string; turn: number | null }[];
  summary: string | null;
  integrityFlags: IntegrityFlag[];
  turns: number;
  completedAt: string | null;
  transcript: { role: InterviewRole; turn: number; content: string; metadata: Json | null }[];
}

// ---------------------------------------------------------------------------
// Client feedback (GET /reports, /reports/:id). Routes accept a reportId OR a matchId.
// ---------------------------------------------------------------------------

export type HiringRecommendation = 'ADVANCE_TO_FINAL' | 'HOLD' | 'DO_NOT_ADVANCE';

export interface AuditTrailEntry {
  kind: 'AGENT_RUN' | 'HITL_DECISION' | 'AUDIT';
  at: string;
  actor: string;
  action: string;
  detail: string;
  refId: string;
}

export interface ClientBrief {
  version: number;
  headline: string;
  executiveSummary: string;
  candidate: { candidateId: string; firstName: string };
  job: { jobId: string; title: string; client: string };
  matchAssessment: {
    /** 0..100 */
    blindMatchScore: number | null;
    verdict: string | null;
    /** rubric scores re-expressed on 0..100 */
    rubric: { key: string; label: string; score: number | null; weight: number | null; rationale: string | null }[];
    note: string;
  };
  interviewAssessment: {
    caliberScore: number | null;
    dimensions: { key: string; label: string; score: number | null }[];
    summary: string | null;
  };
  topStrengths: string[];
  risks: { risk: string; severity: 'LOW' | 'MEDIUM' | 'HIGH'; mitigation: string }[];
  transcriptHighlights: { quote: string; turn: number | null; dimension: string; whyItMatters: string; verified: boolean }[];
  recommendation: { action: HiringRecommendation; rationale: string; policyAction: HiringRecommendation; compositeScore: number | null };
  highlightVerification?: { proposed: number; verified: number; dropped: string[] };
  delivery?: { channel: string };
  generatedAt: string;
}

/** GET /reports item. matchScore and caliberScore are 0..100. */
export interface ClientReport {
  id: string;
  matchId: string;
  jobId: string;
  jobTitle: string | null;
  client: string | null;
  candidateId: string;
  candidateFirstName: string | null;
  headline: string | null;
  matchScore: number | null;
  caliberScore: number | null;
  recommendation: HiringRecommendation | null;
  status: ClientReportStatus;
  matchState: MatchState | null;
  decision: HiringDecision | null;
  signedOffBy: string | null;
  signedOffAt: string | null;
  deliveredAt: string | null;
  deliveryChannel: string | null;
  createdAt: string;
}

/** GET /reports/:id */
export interface ClientReportDetail extends ClientReport {
  sessionId: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  brief: ClientBrief;
  auditTrail: AuditTrailEntry[];
}

export interface AgentRun {
  id: string;
  agentName: string;
  featureName: string;
  batchId: string | null;
  jobId: string | null;
  candidateId: string | null;
  matchId: string | null;
  toolCallsJson: Json;
  tokensUsed: number;
  latencyMs: number;
  status: 'SUCCESS' | 'FAILED';
  error: string | null;
  model: string | null;
  input: Json | null;
  output: Json | null;
  startedAt: string;
  finishedAt: string;
  createdAt: string;
}

export interface AuditLog {
  id: string;
  actor: string;
  action: string;
  entityType: string;
  entityId: string;
  before: Json | null;
  after: Json | null;
  metadata: Json | null;
  createdAt: string;
}

export interface PipelineSummary {
  jobs: Partial<Record<JobState, number>>;
  matches: Partial<Record<MatchState, number>>;
  totals?: {
    jobs?: number;
    matches?: number;
    sourcedCandidates?: number;
    sourcingBatches?: number;
    agentRuns?: number;
  };
}

export interface HitlSettings {
  gate2Enabled: boolean;
  source?: 'setting' | 'config';
}

export interface Health {
  status: string;
  time?: string;
  dataDriver?: string;
  queueDriver?: string;
  llm?: { provider?: string; model?: string };
  hitlGate2Enabled?: boolean;
}

export interface CreateJobInput {
  title: string;
  client: string;
  rawDescription: string;
  constraints: { location: string; remote: RemotePolicy; minYears?: number; salaryRange?: string };
}

export interface TraceFilter {
  jobId?: string;
  candidateId?: string;
  batchId?: string;
  matchId?: string;
  label?: string;
}
