/**
 * Composition root: builds the FeatureContext every feature receives.
 *   - createContainer(config): production/dev wiring (prisma|memory data, bullmq|memory queues, real|mock LLM)
 *   - createTestContext(overrides): infra-free wiring for Vitest (memory everything, MockLLM, fixed clock)
 */
import { Prisma, PrismaClient } from '@prisma/client';
import {
  createBullMQQueueFactory,
  createLLMProvider,
  createMemoryQueueFactory,
  EventBus,
  MockLLMProvider,
  SinkAgentRunLogger,
  SinkAuditLogger,
  type AgentRunRecord,
  type AuditRecord,
  type EventEnvelope,
  type LLMProvider,
  type MemoryQueueFactory,
  type QueueErrorHandler,
  type QueueFactory,
} from '@platform/shared';
import { createClientFeedbackFeature } from '../features/client-feedback/index';
import { createInterviewFeature } from '../features/interview/index';
import { createMatchingFeature } from '../features/matching/index';
import { createOnboardingFeature } from '../features/onboarding/index';
import { createOutreachFeature } from '../features/outreach/index';
import { createSourcingFeature } from '../features/sourcing/index';
import { testConfig } from './config';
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

/** Every feature module, in pipeline order. server.ts and workers.ts consume this list. */
export function createFeatureModules(): FeatureModule[] {
  return [
    createOnboardingFeature(),
    createSourcingFeature(),
    createMatchingFeature(),
    createOutreachFeature(),
    createInterviewFeature(),
    createClientFeedbackFeature(),
  ];
}

export interface Container extends FeatureContext {
  close(): Promise<void>;
}

export interface ContainerOptions {
  clock?: () => Date;
  llm?: LLMProvider;
  memory?: MemoryStore;
  queue?: QueueFactory & { closeAll?: () => Promise<void> };
  prisma?: PrismaClient;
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
    createdAt: r.createdAt,
  };
}

const logQueueFailure: QueueErrorHandler = (f) => {
  const msg = f.error instanceof Error ? f.error.message : String(f.error);
  console.error(`[queue:${f.queue}] job ${f.jobId} (${f.name}) failed attempt ${f.attemptsMade}${f.final ? ' (final)' : ''}: ${msg}`);
};

// ---------------------------------------------------------------------------
// createContainer
// ---------------------------------------------------------------------------

export function createContainer(config: AppConfig, options: ContainerOptions = {}): Container {
  const clock = options.clock ?? (() => new Date());
  const memory = options.memory ?? createMemoryStore();

  const db =
    config.dataDriver === 'prisma'
      ? (options.prisma ?? new PrismaClient({ datasources: config.databaseUrl ? { db: { url: config.databaseUrl } } : undefined }))
      : null;

  const queue =
    options.queue ??
    (config.queueDriver === 'bullmq'
      ? createBullMQQueueFactory({ redisUrl: config.redisUrl, onError: logQueueFailure })
      : createMemoryQueueFactory({ onError: logQueueFailure }));

  const llm =
    options.llm ??
    createLLMProvider({
      mode: config.mockLlm ? 'mock' : config.llmProvider,
      apiKey: config.llmProvider === 'anthropic' ? config.anthropicApiKey : config.openaiApiKey,
      model: config.llmProvider === 'anthropic' ? config.anthropicModel : config.openaiModel,
      onFallback: (reason) => console.warn(`[llm] ${reason}`),
    });

  const eventBus = new EventBus<EventPayloads>(queue<EventEnvelope>(EVENTS_QUEUE), {
    clock,
    onHandlerError: (error, envelope, subscriber) =>
      console.error(`[event-bus] '${subscriber}' failed handling ${envelope.event} (${envelope.eventId})`, error),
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
        },
      });
    } else {
      memory.AgentRun.push(agentRunToRow(record));
    }
  });

  return {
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
    async close() {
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
  /** Drains every queue (incl. the event bus) until the whole pipeline is idle. */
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
  const queue = createMemoryQueueFactory({
    enableTimers: false,
    onError: (f) => {
      if (f.final) logQueueFailure(f);
    },
  });
  const container = createContainer(testConfig(overrides.config), {
    clock,
    llm,
    queue,
    memory: overrides.memory ?? createMemoryStore(),
  });
  return {
    ...container,
    db: null,
    mode: 'memory',
    llm,
    queue,
    settle: (timeoutMs?: number) => queue.drainAll(timeoutMs),
    setNow(at) {
      now = new Date(at).getTime();
    },
    advanceTime(ms) {
      now += ms;
    },
  };
}
