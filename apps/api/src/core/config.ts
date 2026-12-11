import { z } from 'zod';
import { parseOrThrow, zBooleanish } from '@platform/shared';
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

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  API_HOST: z.string().default('0.0.0.0'),
  API_PORT: z.coerce.number().int().positive().default(4000),
  DATA_DRIVER: z.enum(['prisma', 'memory']).optional(),
  DATABASE_URL: z.string().optional(),
  QUEUE_DRIVER: z.enum(['bullmq', 'memory']).default('memory'),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  RUN_WORKERS: zBooleanish.default(true),
  MOCK_LLM_MODE: zBooleanish.default(true),
  LLM_PROVIDER: z.enum(['anthropic', 'openai']).default('anthropic'),
  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_MODEL: z.string().default('claude-sonnet-5-5'),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_MODEL: z.string().default('gpt-4o-mini'),
  SOURCING_CRON_EVERY_MS: z.coerce.number().int().positive().default(300_000),
  SOURCING_BATCH_THRESHOLD: z.coerce.number().int().positive().default(3),
  SCHEDULE_LINK_TTL_HOURS: z.coerce.number().positive().default(72),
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
  return {
    nodeEnv: e.NODE_ENV,
    host: e.API_HOST,
    port: e.API_PORT,
    dataDriver,
    databaseUrl: e.DATABASE_URL,
    queueDriver: e.QUEUE_DRIVER,
    redisUrl: e.REDIS_URL,
    runWorkers: e.QUEUE_DRIVER === 'memory' ? true : e.RUN_WORKERS,
    mockLlm: e.MOCK_LLM_MODE,
    llmProvider: e.LLM_PROVIDER,
    anthropicApiKey: e.ANTHROPIC_API_KEY,
    anthropicModel: e.ANTHROPIC_MODEL,
    openaiApiKey: e.OPENAI_API_KEY,
    openaiModel: e.OPENAI_MODEL,
    sourcingCronEveryMs: e.SOURCING_CRON_EVERY_MS,
    sourcingBatchThreshold: e.SOURCING_BATCH_THRESHOLD,
    scheduleLinkTtlHours: e.SCHEDULE_LINK_TTL_HOURS,
    hitlGate2Enabled: e.HITL_GATE2_ENABLED,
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
