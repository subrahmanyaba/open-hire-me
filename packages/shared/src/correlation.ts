import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Correlation context (AsyncLocalStorage). An id set at the edge (HTTP request, relay publish, queue job)
 * follows every async continuation, so loggers / queues / event envelopes can stamp it without threading
 * it through every function signature.
 */
interface CorrelationStore {
  correlationId: string | null;
}

const storage = new AsyncLocalStorage<CorrelationStore>();

/** Runs `fn` with `correlationId` as the current id (null clears an inherited id). */
export function runWithCorrelation<T>(correlationId: string | null | undefined, fn: () => T): T {
  return storage.run({ correlationId: correlationId ?? null }, fn);
}

/** The correlation id of the current async context, or null. */
export function currentCorrelationId(): string | null {
  return storage.getStore()?.correlationId ?? null;
}

const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** Accepts a caller-supplied correlation id only when it is short and header-safe. */
export function sanitizeCorrelationId(raw: unknown): string | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' && SAFE_ID.test(value) ? value : null;
}
