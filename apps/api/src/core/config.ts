import { z } from 'zod';
import { llmGatewayConfigFromEnv, parseOrThrow, zBooleanish, type RouteConfig } from '@platform/shared';
import type { AppConfig } from './contracts';

const csv = z
  .string()
  .default('')
  .transform((s) =>
    s
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean),
  );

/** Every feature that owns background workers (also the default WORKER_FEATURES). */
export const WORKER_FEATURE_NAMES = ['onboarding', 'sourcing', 'matching', 'outreach', 'interview', 'client-feedback'] as const;

/**
 * Agent -> LLM gateway purpose. The gateway's generic purposes (classify, answer, plan, extract, compose, score,
 * converse) pick tier (cheap/strong model), effort, max_tokens and timeout class. ReachoutAgent (classify /
 * answer / compose) and LiveInterviewAgent.score route by their per-call `task`/`op` metadata.
 * LLM_MODEL_ROUTES (JSON) is merged over this map.
 */
export const AGENT_LLM_ROUTES: Record<string, RouteConfig> = {
  OnboardingAgent: { purpose: 'extract' },
  MatchingAgent: { purpose: 'extract' },
  ClientFeedbackAgent: { purpose: 'compose' },
  ScreeningSourcingAgent: { purpose: 'plan' },
  LiveInterviewAgent: { purpose: 'converse' },
  'LiveInterviewAgent.plan': { purpose: 'converse', effort: 'medium' },
};

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  API_HOST: z.string().default('0.0.0.0'),
  API_PORT: z.coerce.number().int().positive().default(4000),
  DATA_DRIVER: z.enum(['prisma', 'memory']).optional(),
  DATABASE_URL: z.string().optional(),
  QUEUE_DRIVER: z.enum(['bullmq', 'memory']).default('memory'),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  RUN_WORKERS: zBooleanish.default(true),
  WORKER_FEATURES: csv,
  OUTBOX_POLL_MS: z.coerce.number().int().positive().optional(),
  OUTBOX_BATCH_SIZE: z.coerce.number().int().positive().default(50),
  MOCK_LLM_MODE: zBooleanish.default(true),
  LLM_PROVIDER: z.enum(['anthropic', 'openai']).default('anthropic'),
  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_MODEL: z.string().default('claude-opus-5-5'),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_MODEL: z.string().default('gpt-4o-mini'),
  SOURCING_CRON_EVERY_MS: z.coerce.number().int().positive().default(300_000),
  SOURCING_BATCH_THRESHOLD: z.coerce.number().int().positive().default(3),
  SCHEDULE_LINK_TTL_HOURS: z.coerce.number().positive().default(72),
  HITL_GATE1_MODE: z.enum(['manual', 'auto_strong', 'auto']).default('manual'),
  HITL_GATE1_AUTO_MIN_SCORE: z.coerce.number().min(0).max(100).default(0),
  HITL_GATE2_MODE: z.enum(['manual', 'auto']).optional(),
  HITL_GATE2_ENABLED: zBooleanish.default(true),
  SOURCING_LIVE_WEB_ENABLED: zBooleanish.default(false),
  SOURCING_LIVE_WEB_ENDPOINT: z.string().url().optional(),
  SOURCING_LIVE_WEB_API_KEY: z.string().optional(),
  SEED_ON_BOOT: zBooleanish.optional(),
  WEB_BASE_URL: z.string().default('http://localhost:3000'),
  CORS_ORIGINS: csv,
});

/** Builds AppConfig from environment variables (empty strings are treated as unset). */
export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ''));
  const e = parseOrThrow(EnvSchema, cleaned, 'Invalid environment configuration');
  const dataDriver = e.DATA_DRIVER ?? (e.DATABASE_URL ? 'prisma' : 'memory');
  const corsOrigins = e.CORS_ORIGINS.length > 0 ? e.CORS_ORIGINS : [e.WEB_BASE_URL];
  const unknownFeatures = e.WORKER_FEATURES.filter((f) => !(WORKER_FEATURE_NAMES as readonly string[]).includes(f));
  if (unknownFeatures.length > 0) {
    throw new Error(`WORKER_FEATURES: unknown feature(s) ${unknownFeatures.join(', ')} (known: ${WORKER_FEATURE_NAMES.join(', ')})`);
  }
  const gateway = llmGatewayConfigFromEnv({ ...cleaned, ANTHROPIC_MODEL: e.ANTHROPIC_MODEL, OPENAI_MODEL: e.OPENAI_MODEL });
  return {
    nodeEnv: e.NODE_ENV,
    host: e.API_HOST,
    port: e.API_PORT,
    dataDriver,
    databaseUrl: e.DATABASE_URL,
    queueDriver: e.QUEUE_DRIVER,
    redisUrl: e.REDIS_URL,
    runWorkers: e.QUEUE_DRIVER === 'memory' ? true : e.RUN_WORKERS,
    // Memory queues live in-process, so a memory-mode process must run every feature's workers.
    workerFeatures: e.QUEUE_DRIVER === 'memory' || e.WORKER_FEATURES.length === 0 ? [...WORKER_FEATURE_NAMES] : e.WORKER_FEATURES,
    outbox: { intervalMs: e.OUTBOX_POLL_MS, batchSize: e.OUTBOX_BATCH_SIZE },
    mockLlm: e.MOCK_LLM_MODE,
    llmProvider: e.LLM_PROVIDER,
    anthropicApiKey: e.ANTHROPIC_API_KEY,
    anthropicModel: e.ANTHROPIC_MODEL,
    openaiApiKey: e.OPENAI_API_KEY,
    openaiModel: e.OPENAI_MODEL,
    llmGateway: { ...gateway, routes: { ...AGENT_LLM_ROUTES, ...gateway.routes } },
    sourcingCronEveryMs: e.SOURCING_CRON_EVERY_MS,
    sourcingBatchThreshold: e.SOURCING_BATCH_THRESHOLD,
    scheduleLinkTtlHours: e.SCHEDULE_LINK_TTL_HOURS,
    hitlGate1: { mode: e.HITL_GATE1_MODE, autoMinScore: e.HITL_GATE1_AUTO_MIN_SCORE },
    // HITL_GATE2_MODE (manual|auto) wins when set; HITL_GATE2_ENABLED stays for backward compatibility.
    hitlGate2Enabled: e.HITL_GATE2_MODE ? e.HITL_GATE2_MODE === 'manual' : e.HITL_GATE2_ENABLED,
    sourcingLiveWeb: {
      enabled: e.SOURCING_LIVE_WEB_ENABLED,
      endpoint: e.SOURCING_LIVE_WEB_ENDPOINT,
      apiKey: e.SOURCING_LIVE_WEB_API_KEY,
    },
    // Memory mode starts empty on every boot, so it auto-seeds the demo unless SEED_ON_BOOT=false.
    seedOnBoot: e.SEED_ON_BOOT ?? dataDriver === 'memory',
    webBaseUrl: e.WEB_BASE_URL.replace(/\/$/, ''),
    corsOrigins,
  };
}

/** Infra-free config used by tests. */
export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    ...loadConfig({ NODE_ENV: 'test' }),
    dataDriver: 'memory',
    queueDriver: 'memory',
    mockLlm: true,
    runWorkers: true,
    seedOnBoot: false,
    ...overrides,
  };
}
