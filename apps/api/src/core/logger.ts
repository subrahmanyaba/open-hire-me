/**
 * Core logging. `CoreLogger` is the pino method subset, so Fastify's pino logger (`app.log`, `req.log`) is a
 * drop-in: buildServer() hands it to the container (`useLogger`) and every core component then logs through
 * pino child loggers that carry `correlationId`. Before a server exists (scripts, tests) a minimal JSON-lines
 * logger with the same shape is used - no console.* in core.
 */
export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal' | 'silent';

export interface LogFn {
  (obj: object, msg?: string): void;
  (msg: string): void;
}

export interface CoreLogger {
  trace: LogFn;
  debug: LogFn;
  info: LogFn;
  warn: LogFn;
  error: LogFn;
  fatal: LogFn;
  child(bindings: Record<string, unknown>): CoreLogger;
}

const LEVELS: Record<Exclude<LogLevel, 'silent'>, number> = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60 };

function serialize(value: unknown): unknown {
  if (value instanceof Error) return { type: value.name, message: value.message, stack: value.stack };
  return value;
}

/** pino-compatible JSON-lines logger (stdout for < warn, stderr otherwise). */
export function createJsonLogger(level: LogLevel = 'info', bindings: Record<string, unknown> = {}): CoreLogger {
  const threshold = level === 'silent' ? Infinity : LEVELS[level];
  const make =
    (name: Exclude<LogLevel, 'silent'>): LogFn =>
    (objOrMsg: object | string, msg?: string) => {
      if (LEVELS[name] < threshold) return;
      const fields = typeof objOrMsg === 'string' ? { msg: objOrMsg } : { ...objOrMsg, ...(msg !== undefined ? { msg } : {}) };
      const line = JSON.stringify(
        { level: LEVELS[name], time: Date.now(), ...bindings, ...fields },
        (_k, v: unknown) => serialize(v),
      );
      (LEVELS[name] >= LEVELS.warn ? process.stderr : process.stdout).write(`${line}\n`);
    };
  return {
    trace: make('trace'),
    debug: make('debug'),
    info: make('info'),
    warn: make('warn'),
    error: make('error'),
    fatal: make('fatal'),
    child: (extra) => createJsonLogger(level, { ...bindings, ...extra }),
  };
}

/** A logger whose target can be swapped later (container default -> Fastify's pino logger). */
export function createSwappableLogger(initial: CoreLogger): CoreLogger & { use(next: CoreLogger): void } {
  let target = initial;
  const fwd =
    (name: Exclude<LogLevel, 'silent'>): LogFn =>
    (a: object | string, b?: string) =>
      (target[name] as (x: object | string, y?: string) => void)(a, b);
  return {
    trace: fwd('trace'),
    debug: fwd('debug'),
    info: fwd('info'),
    warn: fwd('warn'),
    error: fwd('error'),
    fatal: fwd('fatal'),
    child: (bindings) => target.child(bindings),
    use(next) {
      target = next;
    },
  };
}
