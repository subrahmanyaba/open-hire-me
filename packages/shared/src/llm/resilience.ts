/**
 * In-process resilience primitives used by LLMGateway: circuit breaker, rate limiter
 * (token-bucket RPM + max in-flight), and a daily budget guard with an injectable store.
 * All time comes from an injectable `now()` and waits use setTimeout, so Vitest fake timers drive them.
 */

export type Clock = () => number;
const systemClock: Clock = () => Date.now();

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

// ---------------------------------------------------------------------------------------------
// Circuit breaker
// ---------------------------------------------------------------------------------------------

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface CircuitBreakerOptions {
  /** Consecutive failures that open the circuit. Default 5. */
  failureThreshold?: number;
  /** How long the circuit stays open before a half-open probe is allowed (ms). Default 30s. */
  cooldownMs?: number;
  now?: Clock;
}

/** Classic three-state breaker. In HALF_OPEN exactly one probe is admitted at a time. */
export class CircuitBreaker {
  private state: CircuitState = 'CLOSED';
  private failures = 0;
  private openedAt = 0;
  private probeInFlight = false;
  private readonly threshold: number;
  private readonly cooldownMs: number;
  private readonly now: Clock;

  constructor(options: CircuitBreakerOptions = {}) {
    this.threshold = options.failureThreshold ?? 5;
    this.cooldownMs = options.cooldownMs ?? 30_000;
    this.now = options.now ?? systemClock;
  }

  get currentState(): CircuitState {
    if (this.state === 'OPEN' && this.now() - this.openedAt >= this.cooldownMs) return 'HALF_OPEN';
    return this.state;
  }

  /** Returns true when a call may proceed (and reserves the half-open probe slot). */
  tryAcquire(): boolean {
    const s = this.currentState;
    if (s === 'CLOSED') return true;
    if (s === 'OPEN') return false;
    if (this.probeInFlight) return false;
    this.state = 'HALF_OPEN';
    this.probeInFlight = true;
    return true;
  }

  /** Remaining open time (ms), 0 when not open. */
  remainingOpenMs(): number {
    return this.state === 'OPEN' ? Math.max(0, this.cooldownMs - (this.now() - this.openedAt)) : 0;
  }

  onSuccess(): void {
    this.state = 'CLOSED';
    this.failures = 0;
    this.probeInFlight = false;
  }

  onFailure(): void {
    this.probeInFlight = false;
    if (this.state === 'HALF_OPEN') {
      this.trip();
      return;
    }
    this.failures += 1;
    if (this.failures >= this.threshold) this.trip();
  }

  /** A call that ended without a verdict on provider health (e.g. INVALID_REQUEST) - frees the probe slot. */
  onNeutral(): void {
    if (this.state === 'HALF_OPEN') this.probeInFlight = false;
  }

  private trip(): void {
    this.state = 'OPEN';
    this.openedAt = this.now();
    this.failures = 0;
  }
}

// ---------------------------------------------------------------------------------------------
// Rate limiter: token bucket (requests/minute) + max in-flight, FIFO waiters
// ---------------------------------------------------------------------------------------------

export interface RateLimiterOptions {
  /** Requests per minute (bucket refill rate and capacity). 0/undefined = unlimited. */
  requestsPerMinute?: number;
  /** Max concurrent in-flight calls. 0/undefined = unlimited. */
  maxInFlight?: number;
  now?: Clock;
}

export class RateLimiter {
  private tokens: number;
  private lastRefill: number;
  private inFlightCount = 0;
  private readonly waiters: Array<() => void> = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly rpm: number;
  private readonly maxInFlight: number;
  private readonly now: Clock;

  constructor(options: RateLimiterOptions = {}) {
    this.rpm = options.requestsPerMinute && options.requestsPerMinute > 0 ? options.requestsPerMinute : Infinity;
    this.maxInFlight = options.maxInFlight && options.maxInFlight > 0 ? options.maxInFlight : Infinity;
    this.now = options.now ?? systemClock;
    this.tokens = this.rpm;
    this.lastRefill = this.now();
  }

  get inFlight(): number {
    return this.inFlightCount;
  }

  get queued(): number {
    return this.waiters.length;
  }

  /** Resolves with a release function once a slot and a token are available. */
  acquire(): Promise<() => void> {
    return new Promise((resolve) => {
      this.waiters.push(() => {
        this.inFlightCount += 1;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          this.inFlightCount -= 1;
          this.drain();
        });
      });
      this.drain();
    });
  }

  private refill(): void {
    if (this.rpm === Infinity) return;
    const t = this.now();
    const elapsed = t - this.lastRefill;
    if (elapsed <= 0) return;
    this.tokens = Math.min(this.rpm, this.tokens + (elapsed * this.rpm) / 60_000);
    this.lastRefill = t;
  }

  private drain(): void {
    this.refill();
    while (this.waiters.length > 0 && this.inFlightCount < this.maxInFlight && this.tokens >= 1) {
      if (this.rpm !== Infinity) this.tokens -= 1;
      this.waiters.shift()!();
    }
    if (this.waiters.length > 0 && this.inFlightCount < this.maxInFlight && this.tokens < 1 && !this.timer) {
      const waitMs = Math.ceil(((1 - this.tokens) * 60_000) / this.rpm);
      this.timer = setTimeout(() => {
        this.timer = null;
        this.drain();
      }, waitMs);
      (this.timer as { unref?: () => void }).unref?.();
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Daily budget
// ---------------------------------------------------------------------------------------------

/** Pluggable counter store (in-memory by default; a Redis/DB implementation can be injected). */
export interface BudgetStore {
  get(key: string): Promise<number>;
  add(key: string, amount: number): Promise<number>;
}

export class InMemoryBudgetStore implements BudgetStore {
  private readonly values = new Map<string, number>();
  async get(key: string): Promise<number> {
    return this.values.get(key) ?? 0;
  }
  async add(key: string, amount: number): Promise<number> {
    const next = (this.values.get(key) ?? 0) + amount;
    this.values.set(key, next);
    return next;
  }
}

export interface ModelPrice {
  /** USD per 1M uncached input tokens. */
  input: number;
  /** USD per 1M output tokens. */
  output: number;
  /** USD per 1M cache-read tokens (defaults to 0.1x input). */
  cacheRead?: number;
  /** USD per 1M cache-write tokens (defaults to 1.25x input). */
  cacheWrite?: number;
}

/** Default list prices (USD / 1M tokens). Override via gateway config `pricing`. */
export const DEFAULT_MODEL_PRICING: Record<string, ModelPrice> = {
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
  'gpt-4o': { input: 2.5, output: 10, cacheRead: 1.25 },
  'gpt-4o-mini': { input: 0.15, output: 0.6, cacheRead: 0.075 },
};

export interface CostUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/** Estimated USD for one call; unknown models cost 0 (mock) unless a `fallbackPrice` is given. */
export function estimateCostUsd(
  model: string,
  usage: CostUsage,
  pricing: Record<string, ModelPrice> = DEFAULT_MODEL_PRICING,
  fallbackPrice?: ModelPrice,
): number {
  const p = pricing[model] ?? Object.entries(pricing).find(([k]) => model.startsWith(k))?.[1] ?? fallbackPrice;
  if (!p) return 0;
  const cacheRead = p.cacheRead ?? p.input * 0.1;
  const cacheWrite = p.cacheWrite ?? p.input * 1.25;
  return (
    (usage.inputTokens * p.input +
      usage.outputTokens * p.output +
      (usage.cacheReadTokens ?? 0) * cacheRead +
      (usage.cacheWriteTokens ?? 0) * cacheWrite) /
    1_000_000
  );
}

export interface DailyBudgetOptions {
  /** Max estimated USD per UTC day. */
  maxUsdPerDay?: number;
  /** Max total tokens per UTC day. */
  maxTokensPerDay?: number;
  store?: BudgetStore;
  now?: Clock;
}

export class DailyBudget {
  private readonly store: BudgetStore;
  private readonly now: Clock;

  constructor(private readonly options: DailyBudgetOptions) {
    this.store = options.store ?? new InMemoryBudgetStore();
    this.now = options.now ?? systemClock;
  }

  get enabled(): boolean {
    return this.options.maxUsdPerDay !== undefined || this.options.maxTokensPerDay !== undefined;
  }

  private day(): string {
    return new Date(this.now()).toISOString().slice(0, 10);
  }

  /** Returns a human-readable reason when the budget is exhausted, else null. */
  async exceeded(): Promise<string | null> {
    const d = this.day();
    if (this.options.maxUsdPerDay !== undefined) {
      const spent = await this.store.get(`llm:usd:${d}`);
      if (spent >= this.options.maxUsdPerDay) return `daily LLM budget exhausted: $${spent.toFixed(4)} >= $${this.options.maxUsdPerDay}`;
    }
    if (this.options.maxTokensPerDay !== undefined) {
      const used = await this.store.get(`llm:tokens:${d}`);
      if (used >= this.options.maxTokensPerDay) return `daily LLM token budget exhausted: ${used} >= ${this.options.maxTokensPerDay}`;
    }
    return null;
  }

  async record(usd: number, tokens: number): Promise<void> {
    const d = this.day();
    if (this.options.maxUsdPerDay !== undefined && usd > 0) await this.store.add(`llm:usd:${d}`, usd);
    if (this.options.maxTokensPerDay !== undefined && tokens > 0) await this.store.add(`llm:tokens:${d}`, tokens);
  }
}
