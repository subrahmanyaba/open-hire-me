/**
 * Cross-feature contracts: enums, transition tables, events, queues, FeatureContext/FeatureModule,
 * MemoryStore and AppConfig. Features may import THIS file (types + constants) but no other core file.
 * See docs/CONTRACTS.md.
 */
import { timingSafeEqual } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type {
  AgentRun,
  AppSetting,
  AuditLog,
  ClientReport,
  DeadLetter,
  OutboxEvent,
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
  User,
} from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import {
  AppError,
  createId,
  currentCorrelationId,
  InvalidTransitionError,
  sha256,
  type AgentRunLogger,
  type AuditLogger,
  type EventBus,
  type LLMGatewayConfig,
  type LLMProvider,
  type QueueFactory,
  type TransitionTable,
} from '@platform/shared';

// Re-export Prisma row types so features can type repositories without importing @prisma/client directly
// (importing @prisma/client in a feature is also allowed).
export type {
  AgentRun,
  AppSetting,
  AuditLog,
  ClientReport,
  DeadLetter,
  OutboxEvent,
  InterviewMessage,
  InterviewSession,
  InterviewSlot,
  Job,
  JobMatch,
  OutreachMessage,
  OutreachThread,
  SourcedCandidate,
  SourcingBatch,
  User,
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
  /** No token in the payload: tokens are never persisted raw (outbox rows included). */
  INTERVIEW_SLOT_SELECTED: { matchId: string; slotId: string };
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
  /** Features whose workers this process runs (WORKER_FEATURES; every feature in memory-queue mode). */
  workerFeatures: string[];
  /** Outbox relay polling (OUTBOX_POLL_MS: default 500 ms memory / 1000 ms prisma; OUTBOX_BATCH_SIZE). */
  outbox: { intervalMs?: number; batchSize: number };
  mockLlm: boolean;
  llmProvider: 'anthropic' | 'openai';
  anthropicApiKey?: string;
  anthropicModel: string;
  openaiApiKey?: string;
  openaiModel: string;
  /** LLM gateway settings (real-LLM mode): providers, fallback, routes, retries, breaker, limits, budget. */
  llmGateway: LLMGatewayConfig;
  sourcingCronEveryMs: number;
  sourcingBatchThreshold: number;
  scheduleLinkTtlHours: number;
  /** Interview link lifetime after booking (INTERVIEW_LINK_TTL_HOURS, default 168). */
  interviewLinkTtlHours: number;
  /** Erase PII of candidates whose matches are all terminal and idle this long (PII_RETENTION_DAYS, default 180; 0 = off). */
  piiRetentionDays: number;
  /**
   * HITL gate 1 (approve before outreach). manual: every match waits for a recruiter; auto_strong: STRONG_MATCH
   * verdicts are approved by the system, BORDERLINE still waits; auto: every match that reaches the queue is approved.
   * Auto-approval also requires overallScore >= autoMinScore.
   */
  hitlGate1: { mode: 'manual' | 'auto_strong' | 'auto'; autoMinScore: number };
  hitlGate2Enabled: boolean;
  /** Optional live web/API sourcing backend (sourcing's LiveWebSourceAdapter). */
  sourcingLiveWeb: { enabled: boolean; endpoint?: string; apiKey?: string };
  /** Authentication (docs/CONTRACTS.md section 13.1). */
  auth: AuthConfig;
  /** HTTP hardening (section 13.3). */
  security: SecurityConfig;
  /** Run the demo seed when the API boots (defaults to true in memory mode). */
  seedOnBoot: boolean;
  webBaseUrl: string;
  corsOrigins: string[];
}

export interface AuthConfig {
  /** HS256 signing secret (>= 32 chars; required in production). */
  jwtSecret: string;
  /** true when the built-in development secret is in use (never allowed in production). */
  jwtSecretIsDevDefault: boolean;
  /** Token lifetime, jose duration syntax ('8h', '30m', ...). */
  jwtExpiresIn: string;
  jwtIssuer: string;
  jwtAudience: string;
  /** Password of the seeded demo users (demo seed only). */
  demoUserPassword: string;
}

export interface SecurityConfig {
  bodyLimitBytes: number;
  /** Fastify trustProxy: false, true, a hop count or a comma list of trusted addresses/CIDRs. */
  trustProxy: boolean | number | string[];
  rateLimit: { enabled: boolean; max: number; window: string };
}

// ---------------------------------------------------------------------------
// Authentication / authorization (section 13) - route config + req.user typing
// ---------------------------------------------------------------------------

export const USER_ROLES = ['admin', 'recruiter', 'client'] as const;
export type UserRole = (typeof USER_ROLES)[number];

/** The authenticated principal (req.user). Identity always comes from here, never from request bodies. */
export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  /** Only for role 'client': equals Job.client of the jobs the user may see. */
  clientName: string | null;
}

/**
 * login: 10 / 15 min per IP+email; candidate: 60 / min per IP+token; candidate-message: 20 / min per token.
 */
export type RateLimitPolicy = 'login' | 'candidate' | 'candidate-message';

/** Roles that reach a route when its config declares no `roles`. */
export const DEFAULT_ROUTE_ROLES: readonly UserRole[] = ['admin', 'recruiter'];

declare module 'fastify' {
  interface FastifyContextConfig {
    /** true = no JWT required (candidate token routes, login, health). */
    public?: boolean;
    /** Roles allowed on this route; default DEFAULT_ROUTE_ROLES. */
    roles?: readonly UserRole[];
    /** Named rate-limit policy core applies to this route (section 13.3); default = the global limit. */
    rateLimitPolicy?: RateLimitPolicy;
  }
  interface FastifyRequest {
    /** Set by the core auth hook on every non-public route; null on public routes without a token. */
    user: AuthUser | null;
  }
}

/** The authenticated user of a protected route (throws if a route forgot to be protected). */
export function requireUser(req: { user: AuthUser | null }): AuthUser {
  if (!req.user) throw new AppError('UNAUTHENTICATED', 'Authentication required', 401);
  return req.user;
}

/**
 * Client scoping: a client user may only see resources of jobs whose `client` equals their clientName.
 * Staff (admin, recruiter) see everything.
 */
export function canSeeClientJob(user: AuthUser | null, jobClient: string | null | undefined): boolean {
  if (!user) return false;
  if (user.role !== 'client') return true;
  return !!user.clientName && jobClient === user.clientName;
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
  OutboxEvent: OutboxEvent[];
  DeadLetter: DeadLetter[];
  User: User[];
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
    OutboxEvent: [],
    DeadLetter: [],
    User: [],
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

// ---------------------------------------------------------------------------
// State ownership (docs/CONTRACTS.md section 4)
// ---------------------------------------------------------------------------

export const FEATURE_NAMES = {
  ONBOARDING: 'onboarding',
  SOURCING: 'sourcing',
  MATCHING: 'matching',
  OUTREACH: 'outreach',
  INTERVIEW: 'interview',
  CLIENT_FEEDBACK: 'client-feedback',
} as const;
export type FeatureName = (typeof FEATURE_NAMES)[keyof typeof FEATURE_NAMES];

/**
 * Target MatchState -> the only feature allowed to write that transition. REJECTED has several owners, so it
 * is keyed by the source state (matching: screening + HITL 1, outreach: candidate DECLINE, client-feedback:
 * client decision).
 */
export const MATCH_OWNERSHIP: {
  readonly [To in MatchState]: FeatureName | Readonly<Partial<Record<MatchState, FeatureName>>>;
} = {
  SOURCED: 'matching',
  MATCHED: 'matching',
  PENDING_HITL_APPROVAL: 'matching',
  OUTREACH_SENT: 'outreach',
  ACKNOWLEDGED: 'outreach',
  SLOT_SELECTED: 'outreach',
  INTERVIEW_IN_PROGRESS: 'interview',
  SCORED: 'interview',
  CLIENT_NOTIFIED: 'client-feedback',
  HIRED: 'client-feedback',
  REJECTED: {
    SOURCED: 'matching',
    MATCHED: 'matching',
    PENDING_HITL_APPROVAL: 'matching',
    OUTREACH_SENT: 'outreach',
    ACKNOWLEDGED: 'outreach',
    SCORED: 'client-feedback',
    CLIENT_NOTIFIED: 'client-feedback',
  },
};

/** Owner of the `from -> to` match transition (null when nobody may write it). */
export function matchTransitionOwner(from: MatchState, to: MatchState): FeatureName | null {
  const owner = MATCH_OWNERSHIP[to];
  return typeof owner === 'string' ? owner : (owner[from] ?? null);
}

/** Features that own the state `state` (i.e. write some transition INTO it). */
export function matchStateOwners(state: MatchState): FeatureName[] {
  const owner = MATCH_OWNERSHIP[state];
  return typeof owner === 'string' ? [owner] : [...new Set(Object.values(owner))];
}

export class TransitionOwnershipError extends AppError {
  constructor(feature: string, from: string, to: string, owner: string | null) {
    super(
      'TRANSITION_NOT_OWNED',
      `match: feature '${feature}' does not own ${from} -> ${to}${owner ? ` (owner: ${owner})` : ''}`,
      403,
      { feature, from, to, owner },
    );
  }
}

/** Pure check: throws InvalidTransitionError (illegal) or TransitionOwnershipError (not this feature's). */
export function assertMatchTransition(feature: FeatureName, from: MatchState, to: MatchState): void {
  if (!(MATCH_TRANSITIONS[from] ?? []).includes(to)) throw new InvalidTransitionError('match', from, to);
  const owner = matchTransitionOwner(from, to);
  if (owner !== feature) throw new TransitionOwnershipError(feature, from, to, owner);
}

// ---------------------------------------------------------------------------
// Transactional outbox
// ---------------------------------------------------------------------------

export const OutboxStatus = { PENDING: 'PENDING', PUBLISHED: 'PUBLISHED', FAILED: 'FAILED' } as const;
export type OutboxStatus = (typeof OutboxStatus)[keyof typeof OutboxStatus];

/** One domain event to publish once the surrounding write commits. */
export interface OutboxMessage<K extends EventName = EventName> {
  event: K;
  payload: EventPayloads[K];
  /** Logical dedupe key (scoped per event: stored as '{event}:{key}'). */
  idempotencyKey: string;
  correlationId?: string | null;
}

/** Helper that keeps `event` and `payload` type-aligned. */
export function outboxMessage<K extends EventName>(event: K, payload: EventPayloads[K], idempotencyKey: string): OutboxMessage<K> {
  return { event, payload, idempotencyKey };
}

/** Prisma client or interactive-transaction client. */
export type PrismaWriter = Prisma.TransactionClient | PrismaClient;
export type OutboxTarget = PrismaWriter | MemoryStore;

/** Extra writes committed atomically with a match transition (prisma: same transaction; memory: same tick). */
export interface TxWrites {
  prisma?: (tx: Prisma.TransactionClient) => Promise<void>;
  /** Synchronous; validate BEFORE mutating (a throw aborts the whole write, nothing is applied). */
  memory?: (memory: MemoryStore) => void;
}

function isMemoryStore(target: OutboxTarget): target is MemoryStore {
  return Array.isArray((target as MemoryStore).OutboxEvent);
}

function toJsonValue(v: unknown): Prisma.JsonValue {
  return v === undefined ? null : (JSON.parse(JSON.stringify(v)) as Prisma.JsonValue);
}

function toJsonInput(v: unknown): Prisma.InputJsonValue | typeof Prisma.DbNull | undefined {
  if (v === undefined) return undefined;
  if (v === null) return Prisma.DbNull;
  return JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue;
}

function outboxRows(messages: OutboxMessage[], now: Date, correlationId: string | null) {
  return messages.map((m) => ({
    id: createId('obx'),
    event: m.event,
    payload: JSON.parse(JSON.stringify(m.payload)) as Prisma.InputJsonValue,
    idempotencyKey: `${m.event}:${m.idempotencyKey}`,
    correlationId: m.correlationId ?? correlationId,
    status: OutboxStatus.PENDING,
    attempts: 0,
    availableAt: now,
    publishedAt: null,
    lastError: null,
    createdAt: now,
  }));
}

/**
 * The outbox primitive. Write events with the SAME transaction (prisma) / in the same synchronous step
 * (memory) as the state change that causes them; the relay (core/outbox) publishes them afterwards.
 */
export const Outbox = {
  /** Enqueues one event. Duplicate idempotency keys are ignored. */
  enqueue<K extends EventName>(
    target: OutboxTarget,
    event: K,
    payload: EventPayloads[K],
    opts: { idempotencyKey: string; correlationId?: string | null; now?: Date },
  ): Promise<number> {
    return Outbox.enqueueMany(target, [{ event, payload, idempotencyKey: opts.idempotencyKey, correlationId: opts.correlationId }], {
      now: opts.now,
    });
  },

  /**
   * Enqueues several events; returns how many rows were inserted. In memory mode the insert happens
   * synchronously (before the returned promise), so it is atomic with the caller's surrounding mutations.
   */
  enqueueMany(target: OutboxTarget, messages: OutboxMessage[], opts: { now?: Date; correlationId?: string | null } = {}): Promise<number> {
    if (messages.length === 0) return Promise.resolve(0);
    const rows = outboxRows(messages, opts.now ?? new Date(), opts.correlationId !== undefined ? opts.correlationId : currentCorrelationId());
    if (isMemoryStore(target)) {
      let inserted = 0;
      for (const row of rows) {
        if (target.OutboxEvent.some((r) => r.idempotencyKey === row.idempotencyKey)) continue;
        target.OutboxEvent.push({ ...row, payload: row.payload as Prisma.JsonValue });
        inserted += 1;
      }
      return Promise.resolve(inserted);
    }
    // ON CONFLICT DO NOTHING: a duplicate must not abort the surrounding transaction.
    return target.outboxEvent.createMany({ data: rows, skipDuplicates: true }).then((r) => r.count);
  },

  /** Standalone write (own transaction) for events that are not tied to another row change. */
  write(ctx: Pick<FeatureContext, 'mode' | 'db' | 'memory' | 'clock'>, messages: OutboxMessage[]): Promise<number> {
    return Outbox.enqueueMany(ctx.mode === 'prisma' && ctx.db ? ctx.db : ctx.memory, messages, { now: ctx.clock() });
  },
};

/**
 * Runs `impl.prisma` inside one interactive transaction, or `impl.memory` synchronously (atomic in-process).
 */
export async function atomically<T>(
  ctx: Pick<FeatureContext, 'mode' | 'db' | 'memory'>,
  impl: { prisma: (tx: Prisma.TransactionClient) => Promise<T>; memory: (memory: MemoryStore) => T },
): Promise<T> {
  if (ctx.mode === 'prisma') {
    if (!ctx.db) throw new Error("FeatureContext.mode is 'prisma' but ctx.db is null");
    return ctx.db.$transaction((tx) => impl.prisma(tx));
  }
  return impl.memory(ctx.memory);
}

// ---------------------------------------------------------------------------
// Central JobMatch writes: transition table + ownership + CAS + audit + outbox, atomically
// ---------------------------------------------------------------------------

/** JobMatch columns a feature may set alongside a transition. */
export interface MatchPatchInput {
  verdict?: MatchVerdict | null;
  overallScore?: number | null;
  vectorSimilarity?: number | null;
  scores?: unknown;
  evidence?: unknown;
  fairnessNotes?: unknown;
  redactedProfile?: unknown;
  gaps?: string[];
  approvedBy?: string | null;
  approvedAt?: Date | null;
  approvalNote?: string | null;
  rejectedBy?: string | null;
  rejectedAt?: Date | null;
  rejectedReason?: string | null;
}

export interface MatchAuditInput {
  actor: string;
  /** Default 'MATCH_STATE_CHANGED'. */
  action?: string;
  /** Default { state: from }. */
  before?: unknown;
  /** Default { state: to }. */
  after?: unknown;
  metadata?: Record<string, unknown>;
}

interface MatchWriteCommon {
  feature: FeatureName;
  matchId: string;
  patch?: MatchPatchInput;
  /** AuditLog row written in the same transaction. Default: { actor: feature, action: 'MATCH_STATE_CHANGED' }; false = none. */
  audit?: MatchAuditInput | false;
  /** Outbox rows written in the same transaction. */
  events?: OutboxMessage[];
  /** Extra compare-and-set guard: approvedAt must still be null. */
  requireNotApproved?: boolean;
  /** Extra writes committed in the same transaction, after the CAS succeeded. */
  also?: TxWrites;
  /** Default: the current async context's correlation id. */
  correlationId?: string | null;
}

export interface TransitionMatchInput extends MatchWriteCommon {
  from: MatchState;
  to: MatchState;
}

export interface PatchMatchInput extends MatchWriteCommon {
  /** The match must still be in this state (compare-and-set). */
  expectState: MatchState;
}

/** ok:false = lost the compare-and-set (the match is not in `from` any more, or the guard failed). */
export type MatchWriteResult = { ok: true; match: JobMatch } | { ok: false; match: JobMatch | null };

type WriteCtx = Pick<FeatureContext, 'mode' | 'db' | 'memory' | 'clock'>;

const MATCH_JSON_FIELDS = ['scores', 'evidence', 'fairnessNotes', 'redactedProfile'] as const;

/**
 * THE way to move a JobMatch between states. Validates the transition table and ownership (throws
 * InvalidTransitionError / TransitionOwnershipError), then - in ONE transaction (prisma) or one synchronous
 * step (memory) - does compare-and-set `state = from -> to` (+ `patch`), writes the AuditLog row and the
 * outbox rows. Returns { ok: false } when the compare-and-set loses.
 */
export async function transitionMatch(ctx: WriteCtx, input: TransitionMatchInput): Promise<MatchWriteResult> {
  assertMatchTransition(input.feature, input.from, input.to);
  const now = ctx.clock();
  return writeMatch(ctx, input, input.from, { ...(input.patch ?? {}), state: input.to, stateChangedAt: now }, {
    action: 'MATCH_STATE_CHANGED',
    before: { state: input.from },
    after: { state: input.to },
  });
}

/**
 * Non-transition JobMatch update (e.g. recording the HITL approval) with the same CAS + audit + outbox
 * atomicity. The feature must own `expectState`.
 */
export async function patchMatch(ctx: WriteCtx, input: PatchMatchInput): Promise<MatchWriteResult> {
  const owners = matchStateOwners(input.expectState);
  if (!owners.includes(input.feature)) {
    throw new TransitionOwnershipError(input.feature, input.expectState, input.expectState, owners.join('|'));
  }
  return writeMatch(ctx, input, input.expectState, { ...(input.patch ?? {}) }, {
    action: 'MATCH_UPDATED',
    before: { state: input.expectState },
    after: { state: input.expectState },
  });
}

async function writeMatch(
  ctx: WriteCtx,
  input: MatchWriteCommon,
  expectState: MatchState,
  data: MatchPatchInput & { state?: MatchState; stateChangedAt?: Date },
  auditDefaults: { action: string; before: unknown; after: unknown },
): Promise<MatchWriteResult> {
  const now = ctx.clock();
  const correlationId = input.correlationId !== undefined ? input.correlationId : currentCorrelationId();
  const events = input.events ?? [];
  const audit =
    input.audit === false
      ? null
      : {
          id: createId(),
          actor: input.audit?.actor ?? input.feature,
          action: input.audit?.action ?? auditDefaults.action,
          entityType: 'JobMatch',
          entityId: input.matchId,
          before: input.audit?.before ?? auditDefaults.before,
          after: input.audit?.after ?? auditDefaults.after,
          metadata: input.audit?.metadata,
          correlationId,
          createdAt: now,
        };

  if (ctx.mode === 'prisma') {
    const db = ctx.db;
    if (!db) throw new Error("FeatureContext.mode is 'prisma' but ctx.db is null");
    return db.$transaction(async (tx) => {
      const { scores, evidence, fairnessNotes, redactedProfile, ...rest } = data;
      const res = await tx.jobMatch.updateMany({
        where: { id: input.matchId, state: expectState, ...(input.requireNotApproved ? { approvedAt: null } : {}) },
        data: {
          ...rest,
          scores: toJsonInput(scores),
          evidence: toJsonInput(evidence),
          fairnessNotes: toJsonInput(fairnessNotes),
          redactedProfile: toJsonInput(redactedProfile),
        },
      });
      if (res.count === 0) return { ok: false as const, match: await tx.jobMatch.findUnique({ where: { id: input.matchId } }) };
      await input.also?.prisma?.(tx);
      if (audit) {
        await tx.auditLog.create({
          data: {
            ...audit,
            before: toJsonInput(audit.before),
            after: toJsonInput(audit.after),
            metadata: toJsonInput(audit.metadata),
          },
        });
      }
      await Outbox.enqueueMany(tx, events, { now, correlationId });
      return { ok: true as const, match: await tx.jobMatch.findUniqueOrThrow({ where: { id: input.matchId } }) };
    });
  }

  // Memory: everything below runs synchronously (no await before the last mutation) => atomic in-process.
  const m = ctx.memory;
  const row = m.JobMatch.find((r) => r.id === input.matchId);
  if (!row || row.state !== expectState || (input.requireNotApproved && row.approvedAt !== null)) {
    return { ok: false, match: row ?? null };
  }
  input.also?.memory?.(m);
  const clean = Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined)) as Record<string, unknown>;
  for (const k of MATCH_JSON_FIELDS) if (k in clean) clean[k] = clean[k] === null ? null : toJsonValue(clean[k]);
  Object.assign(row, clean, { updatedAt: now });
  if (audit) {
    m.AuditLog.push({
      ...audit,
      before: toJsonValue(audit.before),
      after: toJsonValue(audit.after),
      metadata: audit.metadata === undefined ? null : toJsonValue(audit.metadata),
    });
  }
  void Outbox.enqueueMany(m, events, { now, correlationId });
  return { ok: true, match: row };
}

// ---------------------------------------------------------------------------
// Candidate link tokens (section 13.3): only SHA-256 hashes are persisted
// ---------------------------------------------------------------------------

/** SHA-256 hex of a candidate link token - the only form stored (OutreachThread / InterviewSlot / InterviewSession). */
export function hashToken(rawToken: string): string {
  return sha256(rawToken);
}

/** Constant-time comparison of two token hashes (hex strings). */
export function tokenHashEquals(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}
