/**
 * Typed, provider-neutral LLM failure. Every error that leaves the LLMGateway because of the
 * provider (HTTP status, timeout, network) or because of a gateway guard (budget, breaker) is an LLMError.
 * Errors that are NOT provider failures (e.g. a mock throwing for a missing tool handler) pass through untouched.
 */
export type LLMErrorKind =
  | 'RATE_LIMIT'
  | 'TIMEOUT'
  | 'SERVER'
  | 'INVALID_REQUEST'
  | 'BUDGET_EXCEEDED'
  | 'CIRCUIT_OPEN'
  /** Model declined (stop_reason 'refusal'); not retried on the same provider, eligible for fallback. */
  | 'REFUSAL'
  /** Output hit max_tokens (after the gateway's one doubled-budget retry). */
  | 'TRUNCATED';

export interface LLMErrorOptions {
  kind: LLMErrorKind;
  provider: string;
  retryable?: boolean;
  status?: number;
  /** Server-advised wait before retrying (ms), parsed from `retry-after` / `retry-after-ms`. */
  retryAfterMs?: number;
  /** Refusal category from `stop_details.category` (REFUSAL only). */
  category?: string | null;
  cause?: unknown;
}

const DEFAULT_RETRYABLE: Record<LLMErrorKind, boolean> = {
  RATE_LIMIT: true,
  TIMEOUT: true,
  SERVER: true,
  INVALID_REQUEST: false,
  BUDGET_EXCEEDED: false,
  CIRCUIT_OPEN: false,
  REFUSAL: false,
  TRUNCATED: false,
};

export class LLMError extends Error {
  readonly kind: LLMErrorKind;
  readonly provider: string;
  readonly retryable: boolean;
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly category?: string | null;

  constructor(message: string, options: LLMErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'LLMError';
    this.kind = options.kind;
    this.provider = options.provider;
    this.retryable = options.retryable ?? DEFAULT_RETRYABLE[options.kind];
    this.status = options.status;
    this.retryAfterMs = options.retryAfterMs;
    this.category = options.category;
  }
}

export function isLLMError(err: unknown): err is LLMError {
  return err instanceof LLMError;
}

/** Reads a header from either a fetch `Headers` (Anthropic SDK) or a plain record (OpenAI v4 SDK). */
function readHeader(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  const h = headers as { get?: (k: string) => string | null } & Record<string, unknown>;
  if (typeof h.get === 'function') return h.get(name) ?? undefined;
  const direct = h[name] ?? h[name.toLowerCase()];
  return typeof direct === 'string' ? direct : undefined;
}

/** Parses `retry-after-ms`, then `retry-after` (seconds or HTTP-date). */
export function parseRetryAfterMs(headers: unknown, now: number = Date.now()): number | undefined {
  const ms = readHeader(headers, 'retry-after-ms');
  if (ms !== undefined && Number.isFinite(Number(ms))) return Math.max(0, Number(ms));
  const ra = readHeader(headers, 'retry-after');
  if (ra === undefined) return undefined;
  const secs = Number(ra);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const date = Date.parse(ra);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

function ctorName(err: object): string {
  return (err as { constructor?: { name?: string } }).constructor?.name ?? '';
}

/**
 * Maps an SDK / fetch error to an LLMError. Returns `undefined` when the error does not look like a
 * provider/transport failure (callers should rethrow the original in that case).
 */
export function normalizeProviderError(err: unknown, provider: string): LLMError | undefined {
  if (err instanceof LLMError) return err;
  if (!err || typeof err !== 'object') return undefined;
  const e = err as { status?: unknown; headers?: unknown; name?: unknown; message?: unknown; code?: unknown };
  const names = `${typeof e.name === 'string' ? e.name : ''}|${ctorName(err)}`;
  const message = typeof e.message === 'string' ? e.message : String(err);

  if (/APIConnectionTimeoutError|TimeoutError/.test(names)) {
    return new LLMError(`${provider}: request timed out`, { kind: 'TIMEOUT', provider, cause: err });
  }
  if (/AbortError|APIUserAbortError/.test(names)) {
    return new LLMError(`${provider}: request aborted (timeout)`, { kind: 'TIMEOUT', provider, cause: err });
  }
  if (/APIConnectionError/.test(names) || (typeof e.code === 'string' && /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|UND_ERR)/.test(e.code))) {
    return new LLMError(`${provider}: connection error: ${message}`, { kind: 'SERVER', provider, cause: err });
  }

  const status = typeof e.status === 'number' ? e.status : undefined;
  if (status === undefined) return undefined;
  const retryAfterMs = parseRetryAfterMs(e.headers);
  if (status === 429) {
    return new LLMError(`${provider}: rate limited (429)`, { kind: 'RATE_LIMIT', provider, status, retryAfterMs, cause: err });
  }
  if (status === 408) return new LLMError(`${provider}: request timeout (408)`, { kind: 'TIMEOUT', provider, status, retryAfterMs, cause: err });
  if (status === 409 || status >= 500) {
    // 409 = lock conflict, 529 = Anthropic overloaded: both transient.
    return new LLMError(`${provider}: server error (${status}): ${message}`, { kind: 'SERVER', provider, status, retryAfterMs, cause: err });
  }
  if (status >= 400) {
    return new LLMError(`${provider}: invalid request (${status}): ${message}`, { kind: 'INVALID_REQUEST', provider, status, cause: err });
  }
  return undefined;
}
