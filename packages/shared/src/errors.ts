/**
 * Base error carrying a stable machine-readable `code` and an HTTP-ish `statusCode`.
 * HTTP layers map any AppError to `{ error: { code, message } }` with `statusCode`.
 */
export class AppError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly details?: unknown;

  constructor(code: string, message: string, statusCode = 500, details?: unknown) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export class ValidationError extends AppError {
  readonly issues: Array<{ path: string; message: string }>;

  constructor(message: string, issues: Array<{ path: string; message: string }> = []) {
    super('VALIDATION_ERROR', message, 400, issues);
    this.issues = issues;
  }
}

export class NotFoundError extends AppError {
  constructor(resource: string, id?: string) {
    super('NOT_FOUND', id ? `${resource} '${id}' not found` : `${resource} not found`, 404);
  }
}

export class ConflictError extends AppError {
  constructor(message: string, details?: unknown) {
    super('CONFLICT', message, 409, details);
  }
}

export class GoneError extends AppError {
  constructor(message: string) {
    super('GONE', message, 410);
  }
}

export class InvalidTransitionError extends AppError {
  readonly machine: string;
  readonly from: string;
  readonly event: string;

  constructor(machine: string, from: string, event: string) {
    super('INVALID_TRANSITION', `${machine}: cannot apply '${event}' from state '${from}'`, 409, {
      machine,
      from,
      event,
    });
    this.machine = machine;
    this.from = from;
    this.event = event;
  }
}

/**
 * Transient precondition failure: the work cannot run *yet* (e.g. an upstream state has not been reached).
 * Queue/event handlers throw it instead of skipping, so the job is retried with backoff and its
 * idempotency key is not burned.
 */
export class NotReadyError extends AppError {
  readonly retryable = true;

  constructor(message: string, details?: unknown) {
    super('NOT_READY', message, 409, details);
  }
}

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return typeof err === 'string' ? err : JSON.stringify(err);
}
