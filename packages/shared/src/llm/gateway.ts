import { LLMError, normalizeProviderError } from './llm-error';
import {
  CircuitBreaker,
  DailyBudget,
  DEFAULT_MODEL_PRICING,
  estimateCostUsd,
  RateLimiter,
  sleep,
  type BudgetStore,
  type Clock,
  type ModelPrice,
} from './resilience';
import type { LLMEffort, LLMProvider, LLMRequest, LLMResponse } from './types';

// ---------------------------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------------------------

export type ModelTier = 'cheap' | 'strong';
/** Call classes set the per-attempt timeout: `interactive` = a human is waiting on the reply (live chat turn). */
export type CallClass = 'interactive' | 'batch';

export interface RouteConfig {
  /**
   * Inherit the settings of another route (normally a generic purpose such as `extract`).
   * This is how an app maps its agent names onto purposes, e.g. `{ 'MyAgent.turn': { purpose: 'converse' } }`.
   */
  purpose?: string;
  tier?: ModelTier;
  /** Explicit model per provider name, overriding the tier mapping (e.g. `{ anthropic: 'claude-opus-5-5' }`). */
  models?: Record<string, string>;
  /**
   * max_tokens budget for the route. Thinking is on by default on current Claude models and counts against
   * max_tokens, so this acts as default AND floor: smaller requests are raised to it; larger ones are honoured
   * up to MAX_TOKENS_CEILING.
   */
  maxTokens?: number;
  /** Anthropic `output_config.effort`. */
  effort?: LLMEffort;
  callClass?: CallClass;
  /** Overrides the call-class timeout. */
  timeoutMs?: number;
}

export interface ResolvedRoute {
  routeKey: string;
  tier: ModelTier;
  maxTokens: number;
  effort?: LLMEffort;
  callClass: CallClass;
  timeoutMs: number;
  models: Record<string, string>;
}

/** Hard ceiling for max_tokens on non-streaming calls (also the limit of the truncation retry). */
export const MAX_TOKENS_CEILING = 32_000;

/** Tier -> model per provider. Providers without an entry (e.g. `mock`) keep their own model. */
export const DEFAULT_TIER_MODELS: Record<string, Record<ModelTier, string>> = {
  anthropic: { cheap: 'claude-haiku-5-5', strong: 'claude-opus-5-5' },
  openai: { cheap: 'gpt-4o-mini', strong: 'gpt-4o' },
};

/**
 * Generic per-purpose routes (domain-agnostic). Apps add their own keys via config `routes`
 * (`<agent>`, `<agent>.<purpose>`, `<feature>`), usually as `{ purpose: '<one of these>' }`.
 */
export const DEFAULT_PURPOSE_ROUTES: Record<string, RouteConfig> = {
  default: { tier: 'strong', maxTokens: 16_000, effort: 'medium', callClass: 'batch' },
  /** Short labelling decisions. */
  classify: { tier: 'cheap', maxTokens: 4_000, effort: 'low', callClass: 'interactive' },
  /** Short factual replies. */
  answer: { tier: 'cheap', maxTokens: 4_000, effort: 'low', callClass: 'interactive' },
  /** Query / step planning. */
  plan: { tier: 'cheap', maxTokens: 4_000, effort: 'low', callClass: 'batch' },
  /** Structured decomposition of a long document. */
  extract: { tier: 'strong', maxTokens: 16_000, effort: 'medium', callClass: 'batch' },
  /** Long-form drafting (messages, briefs). */
  compose: { tier: 'strong', maxTokens: 16_000, effort: 'medium', callClass: 'batch' },
  /** Rubric-based evaluation where accuracy matters most. */
  score: { tier: 'strong', maxTokens: 16_000, effort: 'high', callClass: 'batch' },
  /** Live conversational turns: a person is waiting. */
  converse: { tier: 'strong', maxTokens: 8_000, effort: 'low', callClass: 'interactive' },
};

/** Per-attempt timeouts. Batch is generous because thinking runs before the answer. */
export const DEFAULT_CALL_CLASS_TIMEOUTS: Record<CallClass, number> = { interactive: 20_000, batch: 120_000 };

/**
 * Route keys tried in order: `metadata.routeKey` -> `<agent>.<purpose>` -> `<agent>.<forcedTool>` ->
 * `<purpose>` -> `<agent>` -> `<feature>` -> `default`. `purpose` reads `metadata.purpose` (aliases `task`, `op`).
 */
export function routeCandidates(request: LLMRequest): string[] {
  const m = request.metadata ?? {};
  const agent = m.agentName ?? m.agent;
  const purpose = m.purpose ?? m.task ?? m.op;
  const forcedTool = typeof request.toolChoice === 'object' ? request.toolChoice.name : undefined;
  const keys: Array<string | undefined> = [
    m.routeKey,
    agent && purpose ? `${agent}.${purpose}` : undefined,
    agent && forcedTool ? `${agent}.${forcedTool}` : undefined,
    purpose,
    agent,
    m.feature,
    'default',
  ];
  return [...new Set(keys.filter((k): k is string => !!k))];
}

// ---------------------------------------------------------------------------------------------
// Gateway
// ---------------------------------------------------------------------------------------------

export interface RetryPolicy {
  /** Attempts per provider (1 = no retry). Default 3. */
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Upper bound for an honoured `retry-after`; longer waits fail over instead. Default 30s. */
  maxRetryAfterMs?: number;
}

export interface ProviderLimits {
  requestsPerMinute?: number;
  maxInFlight?: number;
}

export interface LLMGatewayOptions {
  /** Ordered providers: [primary, ...fallbacks]. */
  providers: LLMProvider[];
  routes?: Record<string, RouteConfig>;
  /** Merged over DEFAULT_TIER_MODELS per provider. */
  tierModels?: Record<string, Partial<Record<ModelTier, string>>>;
  callClassTimeouts?: Partial<Record<CallClass, number>>;
  retry?: RetryPolicy;
  breaker?: { failureThreshold?: number; cooldownMs?: number };
  /** Applied to every provider unless overridden in `providerLimits`. */
  limits?: ProviderLimits;
  providerLimits?: Record<string, ProviderLimits>;
  budget?: { maxUsdPerDay?: number; maxTokensPerDay?: number; store?: BudgetStore };
  pricing?: Record<string, ModelPrice>;
  now?: Clock;
  /** Jitter source in [0,1) (tests inject a constant). */
  random?: () => number;
  onEvent?: (event: LLMGatewayEvent) => void;
}

export type LLMGatewayEvent =
  | { type: 'retry'; provider: string; attempt: number; delayMs: number; error: LLMError }
  | { type: 'fallback'; from: string; to: string; error: LLMError }
  | { type: 'circuit_open'; provider: string }
  | { type: 'budget_exceeded'; reason: string }
  | { type: 'truncated_retry'; provider: string; maxTokens: number };

interface ProviderSlot {
  provider: LLMProvider;
  breaker: CircuitBreaker;
  limiter: RateLimiter;
}

/**
 * LLMProvider decorator adding per-call timeouts, retries with backoff + jitter (honouring retry-after),
 * per-provider circuit breakers, provider fallback, RPM / in-flight limits, per-agent model routing,
 * max_tokens caps, a daily budget and usage accounting (`response.gateway`).
 */
export class LLMGateway implements LLMProvider {
  readonly name: string;
  readonly model: string;
  private readonly slots: ProviderSlot[];
  private readonly routes: Record<string, RouteConfig>;
  private readonly tierModels: Record<string, Partial<Record<ModelTier, string>>>;
  private readonly timeouts: Record<CallClass, number>;
  private readonly retry: Required<RetryPolicy>;
  private readonly budget: DailyBudget;
  private readonly pricing: Record<string, ModelPrice>;
  private readonly now: Clock;
  private readonly random: () => number;

  constructor(private readonly options: LLMGatewayOptions) {
    if (options.providers.length === 0) throw new Error('LLMGateway requires at least one provider');
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? Math.random;
    this.name = options.providers[0]!.name;
    this.model = options.providers[0]!.model;
    this.routes = { ...DEFAULT_PURPOSE_ROUTES, ...(options.routes ?? {}) };
    this.tierModels = { ...DEFAULT_TIER_MODELS };
    for (const [p, m] of Object.entries(options.tierModels ?? {})) this.tierModels[p] = { ...(this.tierModels[p] ?? {}), ...m };
    this.timeouts = { ...DEFAULT_CALL_CLASS_TIMEOUTS, ...(options.callClassTimeouts ?? {}) };
    this.retry = {
      maxAttempts: options.retry?.maxAttempts ?? 3,
      baseDelayMs: options.retry?.baseDelayMs ?? 500,
      maxDelayMs: options.retry?.maxDelayMs ?? 20_000,
      maxRetryAfterMs: options.retry?.maxRetryAfterMs ?? 30_000,
    };
    this.pricing = { ...DEFAULT_MODEL_PRICING, ...(options.pricing ?? {}) };
    this.budget = new DailyBudget({ ...(options.budget ?? {}), now: this.now });
    this.slots = options.providers.map((provider) => {
      const limits = { ...(options.limits ?? {}), ...(options.providerLimits?.[provider.name] ?? {}) };
      return {
        provider,
        breaker: new CircuitBreaker({ ...(options.breaker ?? {}), now: this.now }),
        limiter: new RateLimiter({ ...limits, now: this.now }),
      };
    });
  }

  /** Breaker state per provider (for health endpoints). */
  health(): Array<{ provider: string; circuit: string; inFlight: number; queued: number }> {
    return this.slots.map((s) => ({
      provider: s.provider.name,
      circuit: s.breaker.currentState,
      inFlight: s.limiter.inFlight,
      queued: s.limiter.queued,
    }));
  }

  resolveRoute(request: LLMRequest): ResolvedRoute {
    const routeKey = routeCandidates(request).find((k) => this.routes[k]) ?? 'default';
    const route = this.flatten(routeKey);
    const tier = route.tier ?? 'strong';
    const callClass = route.callClass ?? 'batch';
    const models: Record<string, string> = {};
    for (const slot of this.slots) {
      const explicit = route.models?.[slot.provider.name];
      const tiered = this.tierModels[slot.provider.name]?.[tier];
      if (explicit ?? tiered) models[slot.provider.name] = (explicit ?? tiered)!;
    }
    return {
      routeKey,
      tier,
      callClass,
      maxTokens: route.maxTokens ?? 16_000,
      ...(route.effort ? { effort: route.effort } : {}),
      timeoutMs: route.timeoutMs ?? this.timeouts[callClass],
      models,
    };
  }

  /** default <- purpose chain <- route (cycle-safe). */
  private flatten(key: string, seen: Set<string> = new Set()): RouteConfig {
    const route = this.routes[key] ?? {};
    if (seen.has(key)) return route;
    seen.add(key);
    const parent = route.purpose && route.purpose !== key ? this.flatten(route.purpose, seen) : key === 'default' ? {} : this.flatten('default', seen);
    const merged: RouteConfig = { ...parent, ...route };
    delete merged.purpose;
    return merged;
  }

  async complete(request: LLMRequest): Promise<LLMResponse> {
    const started = this.now();
    const route = this.resolveRoute(request);

    const overBudget = this.budget.enabled ? await this.budget.exceeded() : null;
    if (overBudget) {
      this.emit({ type: 'budget_exceeded', reason: overBudget });
      throw new LLMError(overBudget, { kind: 'BUDGET_EXCEEDED', provider: this.name });
    }

    let maxTokens = Math.min(MAX_TOKENS_CEILING, Math.max(request.maxTokens ?? 0, route.maxTokens));
    const effort = request.effort ?? route.effort;
    let truncationRetried = false;
    let attempts = 0;
    let lastError: LLMError | undefined;

    for (let i = 0; i < this.slots.length; i++) {
      const slot = this.slots[i]!;
      const pname = slot.provider.name;
      const model = route.models[pname];
      if (i > 0 && lastError) this.emit({ type: 'fallback', from: this.slots[i - 1]!.provider.name, to: pname, error: lastError });

      for (let attempt = 1; attempt <= this.retry.maxAttempts; attempt++) {
        if (!slot.breaker.tryAcquire()) {
          this.emit({ type: 'circuit_open', provider: pname });
          lastError = new LLMError(`${pname}: circuit open`, { kind: 'CIRCUIT_OPEN', provider: pname });
          break;
        }
        attempts += 1;
        let response: LLMResponse;
        try {
          response = await this.attempt(
            slot,
            { ...request, maxTokens, ...(model ? { model } : {}), ...(effort ? { effort } : {}) },
            route.timeoutMs,
          );
        } catch (raw) {
          const err = normalizeProviderError(raw, pname);
          if (!err) {
            // Not a provider/transport failure (e.g. programming error in a mock): no verdict, rethrow as-is.
            slot.breaker.onNeutral();
            throw raw;
          }
          if (err.kind === 'INVALID_REQUEST') {
            slot.breaker.onNeutral();
            throw err; // the request itself is bad: neither retry nor fail over
          }
          slot.breaker.onFailure();
          lastError = err;
          if (!err.retryable || attempt === this.retry.maxAttempts) break;
          if (err.retryAfterMs !== undefined && err.retryAfterMs > this.retry.maxRetryAfterMs) break; // fail over instead
          const delayMs = this.backoff(attempt, err.retryAfterMs);
          this.emit({ type: 'retry', provider: pname, attempt, delayMs, error: err });
          await sleep(delayMs);
          continue;
        }

        slot.breaker.onSuccess();
        if (response.stopReason === 'refusal') {
          // Same model would refuse again: no retry; another provider may answer.
          await this.recordSpend(response);
          lastError = new LLMError(`${pname}: model refused (${response.refusalCategory ?? 'uncategorised'})`, {
            kind: 'REFUSAL',
            provider: pname,
            category: response.refusalCategory ?? null,
          });
          break;
        }
        if (response.stopReason === 'max_tokens') {
          await this.recordSpend(response);
          if (!truncationRetried && maxTokens < MAX_TOKENS_CEILING) {
            truncationRetried = true;
            maxTokens = Math.min(MAX_TOKENS_CEILING, maxTokens * 2);
            this.emit({ type: 'truncated_retry', provider: pname, maxTokens });
            attempt -= 1; // not a failure: does not consume a retry
            continue;
          }
          throw new LLMError(`${pname}: output truncated at max_tokens=${maxTokens}`, { kind: 'TRUNCATED', provider: pname });
        }
        return this.finish(response, route, { attempts, fallbackUsed: i > 0, started });
      }
    }
    throw lastError ?? new LLMError('LLM call failed', { kind: 'SERVER', provider: this.name });
  }

  private async attempt(slot: ProviderSlot, request: LLMRequest, timeoutMs: number): Promise<LLMResponse> {
    const release = await slot.limiter.acquire();
    const controller = new AbortController();
    const onOuterAbort = () => controller.abort(request.signal?.reason);
    request.signal?.addEventListener('abort', onOuterAbort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new LLMError(`${slot.provider.name}: timed out after ${timeoutMs}ms`, { kind: 'TIMEOUT', provider: slot.provider.name }));
      }, timeoutMs);
    });
    try {
      return await Promise.race([slot.provider.complete({ ...request, signal: controller.signal }), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
      request.signal?.removeEventListener('abort', onOuterAbort);
      release();
    }
  }

  /** Exponential backoff with full jitter; a server `retry-after` acts as a floor. */
  private backoff(attempt: number, retryAfterMs?: number): number {
    const ceiling = Math.min(this.retry.maxDelayMs, this.retry.baseDelayMs * 2 ** (attempt - 1));
    const jittered = Math.round(ceiling / 2 + (this.random() * ceiling) / 2);
    return retryAfterMs !== undefined ? Math.max(retryAfterMs, jittered) : jittered;
  }

  private async finish(
    response: LLMResponse,
    route: ResolvedRoute,
    meta: { attempts: number; fallbackUsed: boolean; started: number },
  ): Promise<LLMResponse> {
    const cacheReadTokens = response.usage.cacheReadTokens ?? 0;
    const cacheWriteTokens = response.usage.cacheWriteTokens ?? 0;
    const estimatedCostUsd = await this.recordSpend(response);
    return {
      ...response,
      gateway: {
        provider: response.provider,
        model: response.model,
        routeKey: route.routeKey,
        callClass: route.callClass,
        ...(route.effort ? { effort: route.effort } : {}),
        attempts: meta.attempts,
        fallbackUsed: meta.fallbackUsed,
        cacheReadTokens,
        cacheWriteTokens,
        latencyMs: Math.max(0, this.now() - meta.started),
        estimatedCostUsd,
      },
    };
  }

  /** Refused / truncated calls are billed too, so every completed provider call counts against the budget. */
  private async recordSpend(response: LLMResponse): Promise<number> {
    const usd = estimateCostUsd(response.model, response.usage, this.pricing);
    if (this.budget.enabled) await this.budget.record(usd, response.usage.totalTokens);
    return usd;
  }

  private emit(event: LLMGatewayEvent): void {
    try {
      this.options.onEvent?.(event);
    } catch {
      /* observers must not break calls */
    }
  }
}
