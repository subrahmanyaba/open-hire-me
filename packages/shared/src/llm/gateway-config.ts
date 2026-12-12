import { z } from 'zod';
import { AnthropicProvider } from './anthropic-provider';
import { LLMGateway, type LLMGatewayEvent } from './gateway';
import { MockLLMProvider } from './mock-provider';
import { OpenAIProvider } from './openai-provider';
import type { BudgetStore, Clock } from './resilience';
import type { LLMProvider } from './types';

const routeSchema = z.object({
  purpose: z.string().optional(),
  effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
  tier: z.enum(['cheap', 'strong']).optional(),
  models: z.record(z.string()).optional(),
  maxTokens: z.number().int().positive().optional(),
  callClass: z.enum(['interactive', 'batch']).optional(),
  timeoutMs: z.number().int().positive().optional(),
});

const providerSchema = z.object({
  apiKey: z.string().optional(),
  /** Model for `strong` routes (and the provider's default). */
  strongModel: z.string().optional(),
  /** Model for `cheap` routes. */
  cheapModel: z.string().optional(),
  baseURL: z.string().optional(),
});

export const llmGatewayConfigSchema = z.object({
  mode: z.enum(['mock', 'anthropic', 'openai']).default('mock'),
  fallbackProvider: z.enum(['anthropic', 'openai', 'none']).default('none'),
  anthropic: providerSchema.default({}),
  openai: providerSchema.default({}),
  promptCaching: z.boolean().default(true),
  timeouts: z
    .object({ interactiveMs: z.number().int().positive().default(20_000), batchMs: z.number().int().positive().default(120_000) })
    .default({}),
  retry: z
    .object({
      maxAttempts: z.number().int().min(1).default(3),
      baseDelayMs: z.number().int().min(0).default(500),
      maxDelayMs: z.number().int().min(0).default(20_000),
      maxRetryAfterMs: z.number().int().min(0).default(30_000),
    })
    .default({}),
  breaker: z
    .object({ failureThreshold: z.number().int().min(1).default(5), cooldownMs: z.number().int().min(0).default(30_000) })
    .default({}),
  limits: z
    .object({ requestsPerMinute: z.number().int().positive().optional(), maxInFlight: z.number().int().positive().optional() })
    .default({}),
  budget: z
    .object({ maxUsdPerDay: z.number().positive().optional(), maxTokensPerDay: z.number().int().positive().optional() })
    .default({}),
  /**
   * Merged over DEFAULT_PURPOSE_ROUTES. Keys: a purpose, `<Agent>`, `<Agent>.<purpose>`, `<feature>`;
   * values usually `{ purpose: 'classify' | 'plan' | 'extract' | 'compose' | 'score' | 'converse' | 'answer' }` + overrides.
   */
  routes: z.record(routeSchema).default({}),
});

export type LLMGatewayConfigInput = z.input<typeof llmGatewayConfigSchema>;
export type LLMGatewayConfig = z.output<typeof llmGatewayConfigSchema>;

const num = (v: string | undefined): number | undefined => {
  if (v === undefined || v.trim() === '') return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Invalid numeric LLM env value '${v}'`);
  return n;
};
const bool = (v: string | undefined): boolean | undefined =>
  v === undefined || v === '' ? undefined : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
const defined = <T extends object>(o: T): Partial<T> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;

/**
 * Env mapping (all optional):
 *  MOCK_LLM_MODE, LLM_PROVIDER, LLM_FALLBACK_PROVIDER,
 *  ANTHROPIC_API_KEY, ANTHROPIC_MODEL (strong), ANTHROPIC_MODEL_CHEAP,
 *  OPENAI_API_KEY, OPENAI_MODEL (strong), OPENAI_MODEL_CHEAP, OPENAI_BASE_URL,
 *  LLM_PROMPT_CACHING, LLM_TIMEOUT_INTERACTIVE_MS, LLM_TIMEOUT_BATCH_MS,
 *  LLM_MAX_ATTEMPTS, LLM_RETRY_BASE_MS, LLM_RETRY_MAX_MS,
 *  LLM_BREAKER_THRESHOLD, LLM_BREAKER_COOLDOWN_MS,
 *  LLM_RPM, LLM_MAX_INFLIGHT, LLM_DAILY_BUDGET_USD, LLM_DAILY_BUDGET_TOKENS,
 *  LLM_MODEL_ROUTES (JSON object of route overrides).
 */
export function llmGatewayConfigFromEnv(env: Record<string, string | undefined> = process.env): LLMGatewayConfig {
  const mock = bool(env.MOCK_LLM_MODE);
  let routes: unknown = {};
  if (env.LLM_MODEL_ROUTES?.trim()) {
    try {
      routes = JSON.parse(env.LLM_MODEL_ROUTES);
    } catch {
      throw new Error('LLM_MODEL_ROUTES must be a JSON object');
    }
  }
  return llmGatewayConfigSchema.parse({
    mode: mock === false ? (env.LLM_PROVIDER ?? 'anthropic') : 'mock',
    fallbackProvider: env.LLM_FALLBACK_PROVIDER || undefined,
    anthropic: defined({ apiKey: env.ANTHROPIC_API_KEY || undefined, strongModel: env.ANTHROPIC_MODEL, cheapModel: env.ANTHROPIC_MODEL_CHEAP }),
    openai: defined({
      apiKey: env.OPENAI_API_KEY || undefined,
      strongModel: env.OPENAI_MODEL,
      cheapModel: env.OPENAI_MODEL_CHEAP,
      baseURL: env.OPENAI_BASE_URL,
    }),
    promptCaching: bool(env.LLM_PROMPT_CACHING),
    timeouts: defined({ interactiveMs: num(env.LLM_TIMEOUT_INTERACTIVE_MS), batchMs: num(env.LLM_TIMEOUT_BATCH_MS) }),
    retry: defined({ maxAttempts: num(env.LLM_MAX_ATTEMPTS), baseDelayMs: num(env.LLM_RETRY_BASE_MS), maxDelayMs: num(env.LLM_RETRY_MAX_MS) }),
    breaker: defined({ failureThreshold: num(env.LLM_BREAKER_THRESHOLD), cooldownMs: num(env.LLM_BREAKER_COOLDOWN_MS) }),
    limits: defined({ requestsPerMinute: num(env.LLM_RPM), maxInFlight: num(env.LLM_MAX_INFLIGHT) }),
    budget: defined({ maxUsdPerDay: num(env.LLM_DAILY_BUDGET_USD), maxTokensPerDay: num(env.LLM_DAILY_BUDGET_TOKENS) }),
    routes,
  });
}

export interface CreateLLMGatewayDeps {
  /** Use these providers instead of building them from config (tests / custom wiring). */
  providers?: LLMProvider[];
  budgetStore?: BudgetStore;
  onEvent?: (event: LLMGatewayEvent) => void;
  /** Called when a configured provider is skipped (missing key) - e.g. log a warning. */
  onFallback?: (reason: string) => void;
  now?: Clock;
  random?: () => number;
}

function buildProvider(kind: 'anthropic' | 'openai', config: LLMGatewayConfig): LLMProvider | undefined {
  const p = config[kind];
  if (!p.apiKey) return undefined;
  // The gateway owns retries + timeouts; SDK-level timeout is only a backstop.
  const sdkTimeout = Math.max(config.timeouts.interactiveMs, config.timeouts.batchMs) + 5_000;
  if (kind === 'anthropic') {
    return new AnthropicProvider({
      apiKey: p.apiKey,
      model: p.strongModel,
      promptCaching: config.promptCaching,
      maxRetries: 0,
      timeoutMs: sdkTimeout,
    });
  }
  return new OpenAIProvider({ apiKey: p.apiKey, model: p.strongModel, baseURL: p.baseURL, maxRetries: 0, timeoutMs: sdkTimeout });
}

/**
 * Builds an LLMGateway from a (partial) config. Mock mode, or a primary without an API key,
 * yields a gateway over MockLLMProvider (deterministic, routing is a no-op for `mock`).
 */
export function createLLMGateway(input: LLMGatewayConfigInput = {}, deps: CreateLLMGatewayDeps = {}): LLMGateway {
  const config = llmGatewayConfigSchema.parse(input);
  let providers = deps.providers;
  if (!providers) {
    providers = [];
    if (config.mode !== 'mock') {
      const primary = buildProvider(config.mode, config);
      if (primary) providers.push(primary);
      else deps.onFallback?.(`No API key for LLM provider '${config.mode}'; using MockLLMProvider`);
      if (primary && config.fallbackProvider !== 'none' && config.fallbackProvider !== config.mode) {
        const secondary = buildProvider(config.fallbackProvider, config);
        if (secondary) providers.push(secondary);
        else deps.onFallback?.(`No API key for fallback LLM provider '${config.fallbackProvider}'; fallback disabled`);
      }
    }
    if (providers.length === 0) providers.push(new MockLLMProvider());
  }

  const tierModels: Record<string, { cheap?: string; strong?: string }> = {};
  for (const kind of ['anthropic', 'openai'] as const) {
    const p = config[kind];
    tierModels[kind] = defined({ cheap: p.cheapModel, strong: p.strongModel });
  }

  return new LLMGateway({
    providers,
    routes: config.routes,
    tierModels,
    callClassTimeouts: { interactive: config.timeouts.interactiveMs, batch: config.timeouts.batchMs },
    retry: config.retry,
    breaker: config.breaker,
    limits: config.limits,
    budget: { ...config.budget, ...(deps.budgetStore ? { store: deps.budgetStore } : {}) },
    now: deps.now,
    random: deps.random,
    onEvent: deps.onEvent,
  });
}
