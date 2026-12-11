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
  location?: { allowed?: string[]; remotePolicy?: string };
  seniority?: string;
  summary?: string;
}

export interface RubricItem {
  key: string;
  label?: string;
  criterion?: string;
  weight: number;
  description?: string;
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
  /** Returned by GET /jobs/:id - valid next states for the state controls. */
  allowedTransitions?: JobState[];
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

export interface RubricScore {
  key: string;
  label?: string;
  score: number;
  weight?: number;
  rationale?: string;
}

export interface HardConstraint {
  name: string;
  passed: boolean;
  detail?: string;
}

export interface MatchScores {
  rubric?: RubricScore[];
  hardConstraints?: HardConstraint[];
}

export interface EvidenceCitation {
  criterion?: string;
  quote: string;
  source?: string;
}

export interface RedactedProfile {
  text?: string;
  fields?: Record<string, unknown>;
  redactions?: { type: string; valueHash?: string }[];
}

export interface JobMatch {
  id: string;
  jobId: string;
  candidateId: string;
  batchId: string | null;
  state: MatchState;
  verdict: MatchVerdict | null;
  overallScore: number | null;
  vectorSimilarity: number | null;
  scores: MatchScores | null;
  evidence: EvidenceCitation[] | null;
  fairnessNotes: Json | null;
  redactedProfile: RedactedProfile | null;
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
  /** Optional relations the API may include. */
  job?: Partial<Job>;
  candidate?: Partial<SourcedCandidate>;
}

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
  messages?: OutreachMessage[];
  lastMessage?: OutreachMessage | null;
  job?: Partial<Job>;
}

export interface InterviewSlot {
  id: string;
  jobId: string | null;
  startsAt: string;
  durationMinutes: number;
  bookedMatchId: string | null;
  interviewToken: string | null;
  bookedAt: string | null;
}

export interface ScheduleInfo {
  slots: InterviewSlot[];
  job?: Partial<Job> | null;
  expiresAt?: string | null;
  candidateName?: string | null;
  /** Present once a slot is booked. */
  booked?: boolean;
  bookedSlot?: InterviewSlot | null;
  interviewToken?: string | null;
  interviewUrl?: string | null;
  thread?: Partial<OutreachThread>;
}

export interface ScheduleBooking {
  slot?: InterviewSlot;
  interviewToken?: string;
  interviewUrl?: string;
  [key: string]: unknown;
}

export interface InterviewMessage {
  id: string;
  sessionId: string;
  role: InterviewRole;
  turn: number;
  content: string;
  metadata: Json | null;
  createdAt: string;
}

export interface ScoreBreakdown {
  technicalDepth?: number;
  problemSolving?: number;
  communication?: number;
  roleFit?: number;
  [key: string]: number | undefined;
}

export interface InterviewSession {
  id: string;
  matchId: string;
  slotId: string | null;
  interviewToken: string;
  status: InterviewSessionStatus;
  modality: string;
  currentTurn: number;
  maxTurns: number;
  caliberScore: number | null;
  scoreBreakdown: ScoreBreakdown | null;
  strengths: string[];
  redFlags: string[];
  evidence: Json | null;
  summary: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

export interface InterviewView {
  session: InterviewSession | null;
  messages: InterviewMessage[];
  status: InterviewSessionStatus | string;
  job?: Partial<Job> | null;
  candidateName?: string | null;
  slot?: InterviewSlot | null;
}

export interface InterviewTurnResult {
  reply: string | null;
  done: boolean;
  turn: number;
}

export interface ClientBrief {
  headline?: string;
  summary?: string;
  matchScore?: number;
  caliberScore?: number;
  highlights?: string[];
  risks?: string[];
  strengths?: string[];
  redFlags?: string[];
  recommendation?: string;
  transcriptHighlights?: (string | { quote?: string; dimension?: string; turn?: number })[];
  scoreBreakdown?: ScoreBreakdown;
  [key: string]: unknown;
}

export interface ClientReport {
  id: string;
  matchId: string;
  jobId: string;
  candidateId: string;
  sessionId: string | null;
  status: ClientReportStatus;
  brief: ClientBrief | null;
  matchScore: number | null;
  caliberScore: number | null;
  recommendation: string | null;
  signedOffBy: string | null;
  signedOffAt: string | null;
  deliveredAt: string | null;
  decision: HiringDecision | null;
  decidedBy: string | null;
  decidedAt: string | null;
  createdAt: string;
  updatedAt: string;
  job?: Partial<Job>;
  candidate?: Partial<SourcedCandidate>;
  match?: Partial<JobMatch>;
  session?: Partial<InterviewSession>;
  auditTrail?: AuditLog[];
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
