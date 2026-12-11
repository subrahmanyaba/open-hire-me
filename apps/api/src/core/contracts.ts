/**
 * Cross-feature contracts: enums, transition tables, events, queues, FeatureContext/FeatureModule,
 * MemoryStore and AppConfig. Features may import THIS file (types + constants) but no other core file.
 * See docs/CONTRACTS.md.
 */
import type {
  AgentRun,
  AppSetting,
  AuditLog,
  ClientReport,
  InterviewMessage,
  InterviewSession,
  InterviewSlot,
  Job,
  JobMatch,
  OutreachMessage,
  OutreachThread,
  PrismaClient,
  SourcedCandidate,
  SourcingBatch,
} from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import type { AgentRunLogger, AuditLogger, EventBus, LLMProvider, QueueFactory, TransitionTable } from '@platform/shared';

// Re-export Prisma row types so features can type repositories without importing @prisma/client directly
// (importing @prisma/client in a feature is also allowed).
export type {
  AgentRun,
  AppSetting,
  AuditLog,
  ClientReport,
  InterviewMessage,
  InterviewSession,
  InterviewSlot,
  Job,
  JobMatch,
  OutreachMessage,
  OutreachThread,
  SourcedCandidate,
  SourcingBatch,
};

// ---------------------------------------------------------------------------
// Enums (string unions identical to the Prisma enums)
// ---------------------------------------------------------------------------

export const JobState = {
  DRAFT: 'DRAFT',
  ACTIVE_SOURCING: 'ACTIVE_SOURCING',
  PAUSED: 'PAUSED',
  CLOSED: 'CLOSED',
} as const;
export type JobState = (typeof JobState)[keyof typeof JobState];

export const MatchState = {
  SOURCED: 'SOURCED',
  MATCHED: 'MATCHED',
  PENDING_HITL_APPROVAL: 'PENDING_HITL_APPROVAL',
  OUTREACH_SENT: 'OUTREACH_SENT',
  ACKNOWLEDGED: 'ACKNOWLEDGED',
  SLOT_SELECTED: 'SLOT_SELECTED',
  INTERVIEW_IN_PROGRESS: 'INTERVIEW_IN_PROGRESS',
  SCORED: 'SCORED',
  CLIENT_NOTIFIED: 'CLIENT_NOTIFIED',
  HIRED: 'HIRED',
  REJECTED: 'REJECTED',
} as const;
export type MatchState = (typeof MatchState)[keyof typeof MatchState];

export const MatchVerdict = { STRONG_MATCH: 'STRONG_MATCH', BORDERLINE: 'BORDERLINE', REJECT: 'REJECT' } as const;
export type MatchVerdict = (typeof MatchVerdict)[keyof typeof MatchVerdict];

export const SourcingTrigger = { CRON: 'CRON', THRESHOLD: 'THRESHOLD', MANUAL: 'MANUAL' } as const;
export type SourcingTrigger = (typeof SourcingTrigger)[keyof typeof SourcingTrigger];

export const SourcingBatchStatus = {
  PENDING: 'PENDING',
  RUNNING: 'RUNNING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
} as const;
export type SourcingBatchStatus = (typeof SourcingBatchStatus)[keyof typeof SourcingBatchStatus];

export const MessageDirection = { OUTBOUND: 'OUTBOUND', INBOUND: 'INBOUND' } as const;
export type MessageDirection = (typeof MessageDirection)[keyof typeof MessageDirection];

export const ReplyIntent = { POSITIVE_ACK: 'POSITIVE_ACK', DECLINE: 'DECLINE', QUESTION: 'QUESTION' } as const;
export type ReplyIntent = (typeof ReplyIntent)[keyof typeof ReplyIntent];

export const InterviewSessionStatus = {
  NOT_STARTED: 'NOT_STARTED',
  IN_PROGRESS: 'IN_PROGRESS',
  COMPLETED: 'COMPLETED',
  ABANDONED: 'ABANDONED',
} as const;
export type InterviewSessionStatus = (typeof InterviewSessionStatus)[keyof typeof InterviewSessionStatus];

export const InterviewRole = { INTERVIEWER: 'INTERVIEWER', CANDIDATE: 'CANDIDATE', SYSTEM: 'SYSTEM' } as const;
export type InterviewRole = (typeof InterviewRole)[keyof typeof InterviewRole];

export const ClientReportStatus = {
  DRAFT: 'DRAFT',
  PENDING_SIGNOFF: 'PENDING_SIGNOFF',
  DELIVERED: 'DELIVERED',
} as const;
export type ClientReportStatus = (typeof ClientReportStatus)[keyof typeof ClientReportStatus];

export const HiringDecision = { HIRED: 'HIRED', REJECTED: 'REJECTED' } as const;
export type HiringDecision = (typeof HiringDecision)[keyof typeof HiringDecision];

export const AgentRunStatus = { SUCCESS: 'SUCCESS', FAILED: 'FAILED' } as const;
export type AgentRunStatus = (typeof AgentRunStatus)[keyof typeof AgentRunStatus];

// ---------------------------------------------------------------------------
// Transition tables (features build their own StateMachine via StateMachine.fromTable)
// ---------------------------------------------------------------------------

export const JOB_TRANSITIONS: TransitionTable<JobState> = {
  DRAFT: ['ACTIVE_SOURCING', 'CLOSED'],
  ACTIVE_SOURCING: ['PAUSED', 'CLOSED'],
  PAUSED: ['ACTIVE_SOURCING', 'CLOSED'],
  CLOSED: [],
};

export const MATCH_TRANSITIONS: TransitionTable<MatchState> = {
  SOURCED: ['MATCHED', 'REJECTED'],
  MATCHED: ['PENDING_HITL_APPROVAL', 'REJECTED'],
  PENDING_HITL_APPROVAL: ['OUTREACH_SENT', 'REJECTED'],
  OUTREACH_SENT: ['ACKNOWLEDGED', 'REJECTED'],
  ACKNOWLEDGED: ['SLOT_SELECTED', 'REJECTED'],
  SLOT_SELECTED: ['INTERVIEW_IN_PROGRESS'],
  INTERVIEW_IN_PROGRESS: ['SCORED'],
  SCORED: ['CLIENT_NOTIFIED', 'REJECTED'],
  CLIENT_NOTIFIED: ['HIRED', 'REJECTED'],
  HIRED: [],
  REJECTED: [],
};

export const CLIENT_REPORT_TRANSITIONS: TransitionTable<ClientReportStatus> = {
  DRAFT: ['PENDING_SIGNOFF', 'DELIVERED'],
  PENDING_SIGNOFF: ['DELIVERED'],
  DELIVERED: [],
};

export const JOB_STATES = Object.values(JobState);
export const MATCH_STATES = Object.values(MatchState);

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export const EVENTS = {
  JOB_ONBOARDED: 'JOB_ONBOARDED',
  SOURCING_BATCH_COMPLETED: 'SOURCING_BATCH_COMPLETED',
  MATCH_PENDING_APPROVAL: 'MATCH_PENDING_APPROVAL',
  OUTREACH_APPROVED: 'OUTREACH_APPROVED',
  CANDIDATE_REPLIED: 'CANDIDATE_REPLIED',
  INTERVIEW_SLOT_SELECTED: 'INTERVIEW_SLOT_SELECTED',
  INTERVIEW_SCORED: 'INTERVIEW_SCORED',
  CLIENT_REPORT_DELIVERED: 'CLIENT_REPORT_DELIVERED',
} as const;
export type EventName = (typeof EVENTS)[keyof typeof EVENTS];

// (type alias, not interface, so it satisfies EventBus's Record<string, unknown> constraint)
export type EventPayloads = {
  JOB_ONBOARDED: { jobId: string };
  SOURCING_BATCH_COMPLETED: { batchId: string; jobIds: string[]; sourcedCandidateIds: string[] };
  MATCH_PENDING_APPROVAL: { matchId: string; jobId: string; candidateId: string };
  OUTREACH_APPROVED: { matchId: string };
  CANDIDATE_REPLIED: { threadId: string; messageId: string };
  INTERVIEW_SLOT_SELECTED: { matchId: string; slotId: string; interviewToken: string };
  INTERVIEW_SCORED: { matchId: string; sessionId: string };
  CLIENT_REPORT_DELIVERED: { matchId: string; reportId: string };
};

export type PlatformEventBus = EventBus<EventPayloads>;

// ---------------------------------------------------------------------------
// Queues & idempotency keys
// ---------------------------------------------------------------------------

export const QUEUES = {
  ONBOARDING: 'onboarding',
  SOURCING: 'sourcing',
  MATCHING: 'matching',
  OUTREACH: 'outreach',
  INTERVIEW: 'interview',
  CLIENT_FEEDBACK: 'client-feedback',
} as const;
export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

/** Queue carrying EventBus envelopes (internal to core). */
export const EVENTS_QUEUE = 'domain-events';

/** Deterministic BullMQ jobIds - re-running must never double-send. */
export const IDEMPOTENCY = {
  source: (batchId: string) => `source:${batchId}`,
  match: (jobId: string, sourcedCandidateId: string) => `match:${jobId}:${sourcedCandidateId}`,
  outreachInitial: (matchId: string) => `outreach:${matchId}:initial`,
  reply: (messageId: string) => `reply:${messageId}`,
  slotLink: (matchId: string) => `slotlink:${matchId}`,
  report: (matchId: string) => `report:${matchId}`,
} as const;

/** AppSetting keys. */
export const SETTINGS = {
  HITL_GATE2_ENABLED: 'hitl.gate2Enabled',
  SOURCING_THRESHOLD_COUNTER: 'sourcing.jobsSinceLastBatch',
} as const;

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production';
  host: string;
  port: number;
  dataDriver: 'prisma' | 'memory';
  databaseUrl?: string;
  queueDriver: 'bullmq' | 'memory';
  redisUrl: string;
  runWorkers: boolean;
  mockLlm: boolean;
  llmProvider: 'anthropic' | 'openai';
  anthropicApiKey?: string;
  anthropicModel: string;
  openaiApiKey?: string;
  openaiModel: string;
  sourcingCronEveryMs: number;
  sourcingBatchThreshold: number;
  scheduleLinkTtlHours: number;
  hitlGate2Enabled: boolean;
  /** Optional live web/API sourcing backend (sourcing's LiveWebSourceAdapter). */
  sourcingLiveWeb: { enabled: boolean; endpoint?: string; apiKey?: string };
  /** Run the demo seed when the API boots (defaults to true in memory mode). */
  seedOnBoot: boolean;
  webBaseUrl: string;
  corsOrigins: string[];
}

// ---------------------------------------------------------------------------
// In-memory store: one array per Prisma model, same field names (Prisma row types).
// ---------------------------------------------------------------------------

export interface MemoryStore {
  Job: Job[];
  SourcingBatch: SourcingBatch[];
  SourcedCandidate: SourcedCandidate[];
  JobMatch: JobMatch[];
  OutreachThread: OutreachThread[];
  OutreachMessage: OutreachMessage[];
  InterviewSlot: InterviewSlot[];
  InterviewSession: InterviewSession[];
  InterviewMessage: InterviewMessage[];
  ClientReport: ClientReport[];
  AgentRun: AgentRun[];
  AuditLog: AuditLog[];
  AppSetting: AppSetting[];
}

export type MemoryTableName = keyof MemoryStore;

export function createMemoryStore(): MemoryStore {
  return {
    Job: [],
    SourcingBatch: [],
    SourcedCandidate: [],
    JobMatch: [],
    OutreachThread: [],
    OutreachMessage: [],
    InterviewSlot: [],
    InterviewSession: [],
    InterviewMessage: [],
    ClientReport: [],
    AgentRun: [],
    AuditLog: [],
    AppSetting: [],
  };
}

// ---------------------------------------------------------------------------
// Feature module contract
// ---------------------------------------------------------------------------

export type DataMode = 'prisma' | 'memory';

export interface FeatureContext {
  /** null in memory mode */
  db: PrismaClient | null;
  mode: DataMode;
  /** Shared in-memory tables (authoritative when mode === 'memory'). */
  memory: MemoryStore;
  llm: LLMProvider;
  eventBus: PlatformEventBus;
  /** queue(name) -> QueuePrimitive; same name returns the same queue. */
  queue: QueueFactory;
  audit: AuditLogger;
  agentRuns: AgentRunLogger;
  config: AppConfig;
  clock: () => Date;
}

export interface FeatureModule {
  name: string;
  /** Routes are registered inside a Fastify scope prefixed with '/api' - declare e.g. app.get('/jobs'). */
  registerRoutes(app: FastifyInstance, ctx: FeatureContext): Promise<void>;
  /** Subscribe to events / start queue processors / register repeatable cron jobs. */
  registerWorkers(ctx: FeatureContext): Promise<void>;
}

/**
 * Picks the repository implementation for the current data mode:
 *   const repo = byMode(ctx, { prisma: (db) => new PrismaJobRepository(db), memory: (m) => new InMemoryJobRepository(m, ctx.clock) });
 */
export function byMode<T>(
  ctx: Pick<FeatureContext, 'mode' | 'db' | 'memory'>,
  impls: { prisma: (db: PrismaClient) => T; memory: (memory: MemoryStore) => T },
): T {
  if (ctx.mode === 'prisma') {
    if (!ctx.db) throw new Error("FeatureContext.mode is 'prisma' but ctx.db is null");
    return impls.prisma(ctx.db);
  }
  return impls.memory(ctx.memory);
}
