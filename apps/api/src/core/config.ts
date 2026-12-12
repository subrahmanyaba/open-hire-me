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

/**
 * Every module that owns background workers (also the default WORKER_FEATURES). 'privacy' is the core privacy
 * module (core/privacy: candidate erasure + PII retention cron), not a feature.
 */
export const WORKER_FEATURE_NAMES = ['onboarding', 'sourcing', 'matching', 'outreach', 'interview', 'client-feedback', 'privacy'] as const;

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

/**
 * Development/test-only JWT secret. Never valid in production: loadConfig() refuses to start with it (or with no
 * JWT_SECRET at all) when NODE_ENV=production.
 */
export const DEV_JWT_SECRET = 'dev-only-insecure-jwt-secret-change-me-0123456789';
export const MIN_JWT_SECRET_LENGTH = 32;

/** '8h' / '30m' / '45s' / '7d' / '3600' -> seconds. */
export function durationToSeconds(value: string): number {
  const m = /^(\d+)\s*(s|m|h|d)?$/i.exec(value.trim());
  if (!m) throw new Error(`Invalid duration '${value}' (use e.g. 3600, 45s, 30m, 8h, 7d)`);
  const n = Number(m[1]);
  const unit = (m[2] ?? 's').toLowerCase();
  return n * ({ s: 1, m: 60, h: 3600, d: 86_400 } as Record<string, number>)[unit]!;
}

function parseTrustProxy(raw: string | undefined): boolean | number | string[] {
  if (raw === undefined) return false;
  const v = raw.trim().toLowerCase();
  if (v === 'true') return true;
  if (v === 'false' || v === '') return false;
  if (/^\d+$/.test(v)) return Number(v);
  return raw.split(',').map((p) => p.trim()).filter(Boolean);
}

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
  INTERVIEW_LINK_TTL_HOURS: z.coerce.number().positive().default(168),
  PII_RETENTION_DAYS: z.coerce.number().min(0).default(180),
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
  // --- Auth & security (section 13) ---
  JWT_SECRET: z.string().optional(),
  JWT_EXPIRES_IN: z.string().default('8h'),
  JWT_ISSUER: z.string().min(1).default('open-hire-me'),
  JWT_AUDIENCE: z.string().min(1).default('open-hire-me-api'),
  DEMO_USER_PASSWORD: z.string().min(8).default('demo-pass-2026'),
  RATE_LIMIT_ENABLED: zBooleanish.default(true),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(300),
  RATE_LIMIT_WINDOW: z.string().default('1 minute'),
  API_BODY_LIMIT_BYTES: z.coerce.number().int().positive().max(50 * 1024 * 1024).default(1024 * 1024),
  TRUST_PROXY: z.string().optional(),
});

function resolveJwtSecret(nodeEnv: string, secret: string | undefined): { jwtSecret: string; jwtSecretIsDevDefault: boolean } {
  if (secret === undefined) {
    if (nodeEnv === 'production') {
      throw new Error(
        `JWT_SECRET is required when NODE_ENV=production (>= ${MIN_JWT_SECRET_LENGTH} chars). Generate one with: ` +
          `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`,
      );
    }
    return { jwtSecret: DEV_JWT_SECRET, jwtSecretIsDevDefault: true };
  }
  if (secret.length < MIN_JWT_SECRET_LENGTH) {
    throw new Error(`JWT_SECRET must be at least ${MIN_JWT_SECRET_LENGTH} characters`);
  }
  if (nodeEnv === 'production' && secret === DEV_JWT_SECRET) {
    throw new Error('JWT_SECRET must not be the built-in development secret in production');
  }
  return { jwtSecret: secret, jwtSecretIsDevDefault: secret === DEV_JWT_SECRET };
}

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
  const jwt = resolveJwtSecret(e.NODE_ENV, e.JWT_SECRET);
  durationToSeconds(e.JWT_EXPIRES_IN); // validate early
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
    interviewLinkTtlHours: e.INTERVIEW_LINK_TTL_HOURS,
    piiRetentionDays: e.PII_RETENTION_DAYS,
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
    auth: {
      ...jwt,
      jwtExpiresIn: e.JWT_EXPIRES_IN,
      jwtIssuer: e.JWT_ISSUER,
      jwtAudience: e.JWT_AUDIENCE,
      demoUserPassword: e.DEMO_USER_PASSWORD,
    },
    security: {
      bodyLimitBytes: e.API_BODY_LIMIT_BYTES,
      trustProxy: parseTrustProxy(e.TRUST_PROXY),
      rateLimit: { enabled: e.RATE_LIMIT_ENABLED, max: e.RATE_LIMIT_MAX, window: e.RATE_LIMIT_WINDOW },
    },
  };
}

/** Infra-free config used by tests (rate limiting off unless a test enables it). */
export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const base = loadConfig({ NODE_ENV: 'test' });
  return {
    ...base,
    security: { ...base.security, rateLimit: { ...base.security.rateLimit, enabled: false } },
    dataDriver: 'memory',
    queueDriver: 'memory',
    mockLlm: true,
    runWorkers: true,
    seedOnBoot: false,
    ...overrides,
  };
}
