/**
 * Composition root: builds the FeatureContext every feature receives.
 *   - createContainer(config): production/dev wiring (prisma|memory data, bullmq|memory queues, real|mock LLM)
 *   - createTestContext(overrides): infra-free wiring for Vitest (memory everything, MockLLM, fixed clock)
 */
import { Prisma, PrismaClient } from '@prisma/client';
import {
  createBullMQQueueFactory,
  createId,
  createLLMGateway,
  createLLMProvider,
  createMemoryQueueFactory,
  errorMessage,
  EventBus,
  MockLLMProvider,
  SinkAgentRunLogger,
  SinkAuditLogger,
  type AgentRunRecord,
  type AuditRecord,
  type EventEnvelope,
  type LLMGateway,
  type LLMProvider,
  type MemoryQueueFactory,
  type QueueFailure,
  type QueueFactory,
} from '@platform/shared';
import { createClientFeedbackFeature } from '../features/client-feedback/index';
import { createInterviewFeature } from '../features/interview/index';
import { createMatchingFeature } from '../features/matching/index';
import { createOnboardingFeature } from '../features/onboarding/index';
import { createOutreachFeature } from '../features/outreach/index';
import { createSourcingFeature } from '../features/sourcing/index';
import { testConfig } from './config';
import { createJsonLogger, createSwappableLogger, type CoreLogger, type LogLevel } from './logger';
import { createOutboxRelay, type OutboxRelay } from './outbox/relay';
import { createPrivacyModule } from './privacy/index';
import {
  createMemoryStore,
  EVENTS_QUEUE,
  type AgentRun,
  type AppConfig,
  type AuditLog,
  type EventPayloads,
  type FeatureContext,
  type FeatureModule,
  type MemoryStore,
} from './contracts';

/** Every feature module, in pipeline order (+ the core privacy module). server.ts and workers.ts consume this list. */
export function createFeatureModules(): FeatureModule[] {
  return [
    createOnboardingFeature(),
    createSourcingFeature(),
    createMatchingFeature(),
    createOutreachFeature(),
    createInterviewFeature(),
    createClientFeedbackFeature(),
    // Core module (not a feature): candidate erasure route + PII retention cron.
    createPrivacyModule(),
  ];
}

export interface Container extends FeatureContext {
  /** Core logger (pino-compatible). buildServer() swaps in Fastify's pino logger via useLogger(). */
  log: CoreLogger;
  useLogger(logger: CoreLogger): void;
  /**
   * Outbox relay bound to this container (NOT started). Tests drain it in settle(); the entrypoints (main.ts,
   * worker.ts) call `container.outbox.start()`; close() stops it.
   */
  outbox: OutboxRelay;
  /** The LLM gateway when running against a real provider (null in mock mode / when a provider is injected). */
  llmGateway: LLMGateway | null;
  /** Readiness probe: pings Postgres / Redis when in use and reports LLM gateway breaker state. */
  readiness(): Promise<Readiness>;
  /** Records a permanently failed queue job (DeadLetter row) and logs it. Wired into the queue error handler. */
  recordQueueFailure(failure: QueueFailure): Promise<void>;
  close(): Promise<void>;
}

export interface ReadinessCheck {
  ok: boolean;
  latencyMs?: number;
  error?: string;
  detail?: unknown;
}

export interface Readiness {
  ok: boolean;
  checks: Record<string, ReadinessCheck>;
}

export interface ContainerOptions {
  clock?: () => Date;
  llm?: LLMProvider;
  memory?: MemoryStore;
  queue?: QueueFactory & { closeAll?: () => Promise<void> };
  prisma?: PrismaClient;
  logger?: CoreLogger;
}

// ---------------------------------------------------------------------------
// Row mappers (shared/ logging records -> Prisma-shaped rows)
// ---------------------------------------------------------------------------

function json(v: unknown): Prisma.JsonValue {
  return v === undefined ? null : (JSON.parse(JSON.stringify(v)) as Prisma.JsonValue);
}

function jsonInput(v: unknown): Prisma.InputJsonValue | typeof Prisma.DbNull {
  return v === undefined || v === null ? Prisma.DbNull : (JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue);
}

export function agentRunToRow(r: AgentRunRecord): AgentRun {
  return {
    id: r.id,
    agentName: r.agentName,
    featureName: r.featureName,
    batchId: r.batchId,
    jobId: r.jobId,
    candidateId: r.candidateId,
    matchId: r.matchId,
    toolCallsJson: json(r.toolCalls) ?? [],
    tokensUsed: r.tokensUsed,
    latencyMs: r.latencyMs,
    status: r.status,
    error: r.error,
    model: r.model,
    input: json(r.input),
    output: json(r.output),
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
    correlationId: r.correlationId ?? null,
    createdAt: r.finishedAt,
  };
}

export function auditToRow(r: AuditRecord): AuditLog {
  return {
    id: r.id,
    actor: r.actor,
    action: r.action,
    entityType: r.entityType,
    entityId: r.entityId,
    before: json(r.before),
    after: json(r.after),
    metadata: json(r.metadata),
    correlationId: r.correlationId ?? null,
    createdAt: r.createdAt,
  };
}

function defaultLogLevel(config: AppConfig): LogLevel {
  const env = process.env.LOG_LEVEL as LogLevel | undefined;
  if (env) return env;
  return config.nodeEnv === 'test' ? 'silent' : 'info';
}

// ---------------------------------------------------------------------------
// createContainer
// ---------------------------------------------------------------------------

export function createContainer(config: AppConfig, options: ContainerOptions = {}): Container {
  const clock = options.clock ?? (() => new Date());
  const memory = options.memory ?? createMemoryStore();
  const log = createSwappableLogger(options.logger ?? createJsonLogger(defaultLogLevel(config), { service: 'api' }));
  // Late-bound so the queue error handler can reach the dead-letter writer defined below.
  let onQueueFailure: (f: QueueFailure) => void = () => undefined;

  const db =
    config.dataDriver === 'prisma'
      ? (options.prisma ?? new PrismaClient({ datasources: config.databaseUrl ? { db: { url: config.databaseUrl } } : undefined }))
      : null;

  const queue =
    options.queue ??
    (config.queueDriver === 'bullmq'
      ? createBullMQQueueFactory({ redisUrl: config.redisUrl, onError: (f) => onQueueFailure(f) })
      : createMemoryQueueFactory({ onError: (f) => onQueueFailure(f) }));

  // Real-LLM mode goes through the LLM gateway (routing per agent, retries, breaker, fallback, limits, budget).
  // Mock mode (and tests, which inject a MockLLMProvider) use the deterministic provider directly.
  let llmGateway: LLMGateway | null = null;
  let llm: LLMProvider;
  if (options.llm) llm = options.llm;
  else if (config.mockLlm || !config.llmGateway[config.llmProvider]?.apiKey) {
    if (!config.mockLlm) log.warn({ component: 'llm' }, `No API key for LLM provider '${config.llmProvider}'; using MockLLMProvider`);
    llm = createLLMProvider({ mode: 'mock' });
  } else {
    const llmLog = log.child({ component: 'llm-gateway' });
    llmGateway = createLLMGateway({ ...config.llmGateway, mode: config.llmProvider }, {
      onFallback: (reason) => llmLog.warn(reason),
      onEvent: (event) => {
        const { error, ...rest } = event as { error?: unknown } & Record<string, unknown>;
        llmLog.warn({ ...rest, ...(error ? { err: error } : {}) }, `llm gateway: ${event.type}`);
      },
    });
    llm = llmGateway;
  }

  const eventBus = new EventBus<EventPayloads>(queue<EventEnvelope>(EVENTS_QUEUE), {
    clock,
    queueFactory: queue,
    onHandlerError: (error, envelope, subscriber, info) =>
      log
        .child({ correlationId: envelope.correlationId, component: 'event-bus' })
        .warn(
          { err: error, event: envelope.event, eventId: envelope.eventId, subscriber, attempt: info.attempt, final: info.final },
          `subscriber '${subscriber}' failed handling ${envelope.event}`,
        ),
  });

  const audit = new SinkAuditLogger(async (record) => {
    if (db) {
      await db.auditLog.create({
        data: {
          id: record.id,
          actor: record.actor,
          action: record.action,
          entityType: record.entityType,
          entityId: record.entityId,
          before: jsonInput(record.before),
          after: jsonInput(record.after),
          metadata: jsonInput(record.metadata),
          correlationId: record.correlationId,
          createdAt: record.createdAt,
        },
      });
    } else {
      memory.AuditLog.push(auditToRow(record));
    }
  }, clock);

  const agentRuns = new SinkAgentRunLogger(async (record) => {
    if (db) {
      await db.agentRun.create({
        data: {
          id: record.id,
          agentName: record.agentName,
          featureName: record.featureName,
          batchId: record.batchId,
          jobId: record.jobId,
          candidateId: record.candidateId,
          matchId: record.matchId,
          toolCallsJson: (jsonInput(record.toolCalls) as Prisma.InputJsonValue) ?? [],
          tokensUsed: record.tokensUsed,
          latencyMs: record.latencyMs,
          status: record.status,
          error: record.error,
          model: record.model,
          input: jsonInput(record.input),
          output: jsonInput(record.output),
          startedAt: record.startedAt,
          finishedAt: record.finishedAt,
          correlationId: record.correlationId ?? null,
        },
      });
    } else {
      memory.AgentRun.push(agentRunToRow(record));
    }
  });

  /** Dead-letter: a job that exhausted its attempts becomes a DeadLetter row (memory or Postgres). */
  async function recordQueueFailure(f: QueueFailure): Promise<void> {
    const l = log.child({ correlationId: f.correlationId ?? null, component: 'queue', queue: f.queue });
    if (!f.final) {
      l.warn({ err: f.error, jobId: f.jobId, name: f.name, attemptsMade: f.attemptsMade }, `job failed; will retry`);
      return;
    }
    l.error({ err: f.error, jobId: f.jobId, name: f.name, attemptsMade: f.attemptsMade }, `job failed permanently (dead-lettered)`);
    const row = {
      id: createId('dlq'),
      queue: f.queue,
      jobId: f.jobId,
      name: f.name,
      error: errorMessage(f.error).slice(0, 4000),
      attempts: f.attemptsMade,
      correlationId: f.correlationId ?? null,
      createdAt: clock(),
    };
    try {
      if (db) await db.deadLetter.create({ data: { ...row, payload: jsonInput(f.data) } });
      else memory.DeadLetter.push({ ...row, payload: json(f.data) });
    } catch (err) {
      l.error({ err }, 'could not persist dead letter');
    }
  }
  onQueueFailure = (f) => void recordQueueFailure(f);

  const ctx: FeatureContext = {
    db,
    mode: db ? 'prisma' : 'memory',
    memory,
    llm,
    eventBus,
    queue,
    audit,
    agentRuns,
    config,
    clock,
  };
  const outbox = createOutboxRelay({ ...ctx, log }, { intervalMs: config.outbox?.intervalMs, batchSize: config.outbox?.batchSize });

  async function probe(fn: () => Promise<unknown>): Promise<ReadinessCheck> {
    const started = Date.now();
    try {
      await Promise.race([fn(), new Promise((_, reject) => setTimeout(() => reject(new Error('timed out after 2000ms')), 2000).unref?.())]);
      return { ok: true, latencyMs: Date.now() - started };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - started, error: errorMessage(err) };
    }
  }

  async function readiness(): Promise<Readiness> {
    const checks: Record<string, ReadinessCheck> = {};
    checks.database = db ? await probe(() => db.$queryRaw`SELECT 1`) : { ok: true, detail: 'memory' };
    const ping = (queue as { ping?: () => Promise<void> }).ping;
    checks.queue = ping ? await probe(() => ping()) : { ok: true, detail: config.queueDriver };
    if (llmGateway) {
      const providers = llmGateway.health();
      // An open breaker on the primary is degraded-but-serving when a fallback is closed.
      checks.llm = { ok: providers.some((p) => p.circuit !== 'OPEN'), detail: { mode: 'gateway', providers } };
    } else {
      checks.llm = { ok: true, detail: { mode: llm.name } };
    }
    return { ok: Object.values(checks).every((c) => c.ok), checks };
  }

  return {
    ...ctx,
    log,
    useLogger: (next) => log.use(next),
    outbox,
    llmGateway,
    readiness,
    recordQueueFailure,
    async close() {
      await outbox.stop();
      await (queue as { closeAll?: () => Promise<void> }).closeAll?.();
      await db?.$disconnect();
    },
  };
}

// ---------------------------------------------------------------------------
// createTestContext
// ---------------------------------------------------------------------------

export const TEST_NOW = '2026-12-11T09:00:00.000Z';

export interface TestContext extends Container {
  llm: MockLLMProvider;
  queue: MemoryQueueFactory;
  mode: 'memory';
  db: null;
  /**
   * Drains every queue (incl. the event bus and per-subscriber deliveries) AND the outbox relay until the
   * whole pipeline is idle. Retries waiting on backoff stay delayed until `advanceTime()` passes them.
   */
  settle(timeoutMs?: number): Promise<void>;
  /** Fixed-clock controls. */
  setNow(at: Date | string): void;
  advanceTime(ms: number): void;
}

export interface TestContextOverrides {
  config?: Partial<AppConfig>;
  now?: Date | string;
  llm?: MockLLMProvider;
  memory?: MemoryStore;
}

/**
 * Memory mode, MockLLMProvider, memory queues (timers disabled: fire cron with
 * `(ctx.queue.queues.get(name) as MemoryQueue).triggerRepeat(key)`), fixed clock 2026-12-11T09:00:00Z.
 * Agent runs/audit logs land in ctx.memory.AgentRun / ctx.memory.AuditLog.
 */
export function createTestContext(overrides: TestContextOverrides = {}): TestContext {
  let now = new Date(overrides.now ?? TEST_NOW).getTime();
  const clock = () => new Date(now);
  const llm = overrides.llm ?? new MockLLMProvider();
  // eslint-disable-next-line prefer-const -- assigned below, after the queue's onError closure has captured it
  let containerRef: Container | undefined;
  const queue = createMemoryQueueFactory({
    enableTimers: false,
    // Virtual time for retry backoff: a failed attempt waits until advanceTime() passes its retry time.
    clock: () => now,
    onError: (f) => void containerRef?.recordQueueFailure(f),
  });
  const container = createContainer(testConfig(overrides.config), {
    clock,
    llm,
    queue,
    memory: overrides.memory ?? createMemoryStore(),
  });
  containerRef = container;
  async function settle(timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      await queue.drainAll(Math.max(1, deadline - Date.now()));
      const flushed = await container.outbox.drain();
      if (flushed.processed === 0) return;
      if (Date.now() > deadline) throw new Error(`settle() timed out after ${timeoutMs}ms`);
    }
  }
  return {
    ...container,
    db: null,
    mode: 'memory',
    llm,
    queue,
    settle,
    setNow(at) {
      now = new Date(at).getTime();
    },
    advanceTime(ms) {
      now += ms;
    },
  };
}
