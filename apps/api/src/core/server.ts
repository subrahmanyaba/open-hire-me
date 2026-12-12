import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import Fastify, { LogController, type FastifyError, type FastifyInstance, type HTTPMethods } from 'fastify';
import { ZodError } from 'zod';
import { createId, formatZodIssues, runWithCorrelation, sanitizeCorrelationId } from '@platform/shared';
import { createFeatureModules } from './container';
import type { FeatureContext, FeatureModule } from './contracts';
import { registerAuthHook } from './auth/hook';
import { registerRateLimit } from './auth/rate-limit';
import { registerAuthRoutes } from './auth/routes';
import { UsersService } from './auth/users-service';
import { LOG_REDACT_PATHS, REDACT_CENSOR, type CoreLogger } from './logger';
import { registerObservabilityRoutes } from './observability/routes';

export interface BuildServerOptions {
  features?: FeatureModule[];
  /** true = Fastify's pino logger at LOG_LEVEL (default info); false = silent. */
  logger?: boolean;
  /** Destination for the pino logger (tests capture log lines with it). Default stdout. */
  logStream?: { write(line: string): void };
}

/** One registered route (collected by buildServer; tests iterate it to prove default-deny coverage). */
export interface RouteTableEntry {
  method: string;
  url: string;
  public: boolean;
  roles: readonly string[] | undefined;
}

declare module 'fastify' {
  interface FastifyInstance {
    /** Every route registered on this server (HEAD/OPTIONS shadows excluded). */
    routeTable: RouteTableEntry[];
    /** User administration + login service (section 13). */
    users: UsersService;
  }
}

interface ErrorBody {
  error: { code: string; message: string; details?: unknown };
}

function errorBody(code: string, message: string, details?: unknown): ErrorBody {
  return { error: details === undefined ? { code, message } : { code, message, details } };
}

/** Duck-typed AppError check (robust even if @platform/shared were loaded twice). */
function asAppError(err: unknown): { code: string; statusCode: number; message: string; details?: unknown } | null {
  if (!err || typeof err !== 'object') return null;
  const e = err as Record<string, unknown>;
  if (typeof e.code === 'string' && typeof e.statusCode === 'number' && typeof e.message === 'string' && /^[A-Z_]+$/.test(e.code)) {
    return { code: e.code, statusCode: e.statusCode, message: e.message, details: e.details };
  }
  return null;
}

/**
 * Fastify app with CORS, uniform `{ error: { code, message } }` errors, observability routes and every
 * feature module mounted under `/api`. Does not listen and does not start workers.
 */
export const CORRELATION_HEADER = 'x-correlation-id';

/** Container extras buildServer() understands (duck-typed so any FeatureContext still works). */
type MaybeContainer = FeatureContext & { log?: CoreLogger; useLogger?: (l: CoreLogger) => void };

export async function buildServer(ctx: FeatureContext, options: BuildServerOptions = {}): Promise<FastifyInstance> {
  const container = ctx as MaybeContainer;
  const security = ctx.config.security;
  const app = Fastify({
    logger: options.logger
      ? {
          level: process.env.LOG_LEVEL || 'info',
          redact: { paths: LOG_REDACT_PATHS, censor: REDACT_CENSOR },
          ...(options.logStream ? { stream: options.logStream } : {}),
        }
      : false,
    bodyLimit: security.bodyLimitBytes,
    // A hop count is valid at runtime (proxy-addr) but missing from Fastify's option types.
    trustProxy: security.trustProxy as boolean | string | string[],
    ajv: { customOptions: { coerceTypes: 'array', removeAdditional: false } },
    // Correlation id = Fastify request id: taken from `x-correlation-id` when it is header-safe, else generated.
    // Every req.log child logger carries it as `correlationId`.
    requestIdHeader: false,
    logController: new LogController({ requestIdLogLabel: 'correlationId' }),
    genReqId: (req) => sanitizeCorrelationId(req.headers[CORRELATION_HEADER]) ?? createId('corr'),
  });
  // Core components (relay, queues, event bus) log through Fastify's pino logger from now on.
  if (options.logger) container.useLogger?.(app.log as unknown as CoreLogger);
  if (ctx.config.auth.jwtSecretIsDevDefault && ctx.config.nodeEnv !== 'test') {
    const warnLog: CoreLogger | undefined = options.logger ? (app.log as unknown as CoreLogger) : container.log;
    warnLog?.warn(
      'JWT_SECRET is not set: using the built-in DEVELOPMENT secret. Tokens are forgeable - never run like this in production.',
    );
  }

  const routeTable: RouteTableEntry[] = [];
  app.decorate('routeTable', routeTable);
  app.addHook('onRoute', (route) => {
    const methods = (Array.isArray(route.method) ? route.method : [route.method]) as HTTPMethods[];
    for (const method of methods) {
      if (method === 'HEAD' || method === 'OPTIONS') continue;
      routeTable.push({ method, url: route.url, public: route.config?.public === true, roles: route.config?.roles });
    }
  });

  // Run the rest of the request inside the correlation id (AsyncLocalStorage): agent runs, audit rows,
  // outbox rows and queue jobs created by this request all carry it.
  app.addHook('onRequest', (req, reply, done) => {
    void reply.header(CORRELATION_HEADER, req.id);
    runWithCorrelation(req.id, done);
  });

  // Accept empty JSON bodies (e.g. POST /interview/:token/start sent with content-type json).
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = typeof body === 'string' ? body : body.toString('utf8');
    if (text.trim() === '') return done(null, {});
    try {
      done(null, JSON.parse(text));
    } catch {
      const err = new Error('Malformed JSON body') as FastifyError;
      err.statusCode = 400;
      (err as { code: string }).code = 'BAD_REQUEST';
      done(err, undefined);
    }
  });

  await app.register(cors, {
    origin: ctx.config.corsOrigins.includes('*') ? true : ctx.config.corsOrigins,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    exposedHeaders: [CORRELATION_HEADER],
    credentials: true,
  });

  // JSON-only API: helmet's strict defaults (CSP default-src 'self', nosniff, frameguard, HSTS, no x-powered-by...).
  await app.register(helmet, { global: true });

  // Authentication + default-deny authorization, then rate limiting (keyed per user once authenticated).
  const users = new UsersService(ctx);
  app.decorate('users', users);
  registerAuthHook(app, users);
  await registerRateLimit(app, ctx.config);

  app.setErrorHandler((err: unknown, req, reply) => {
    if (err instanceof ZodError) {
      const issues = formatZodIssues(err);
      return reply
        .status(400)
        .send(errorBody('VALIDATION_ERROR', issues.map((i) => `${i.path}: ${i.message}`).join('; '), issues));
    }
    const appErr = asAppError(err);
    if (appErr) {
      return reply.status(appErr.statusCode).send(errorBody(appErr.code, appErr.message, appErr.details));
    }
    const fe = err as FastifyError & { code?: string; meta?: unknown };
    // Prisma known request errors
    if (typeof fe.code === 'string' && /^P\d{4}$/.test(fe.code)) {
      if (fe.code === 'P2025') return reply.status(404).send(errorBody('NOT_FOUND', 'Record not found'));
      if (fe.code === 'P2002') return reply.status(409).send(errorBody('CONFLICT', 'Unique constraint violated', fe.meta));
    }
    if (fe.validation) return reply.status(400).send(errorBody('VALIDATION_ERROR', fe.message));
    const status = typeof fe.statusCode === 'number' ? fe.statusCode : 500;
    if (status < 500) {
      return reply.status(status).send(errorBody(fe.code && /^[A-Z_]+$/.test(fe.code) ? fe.code : 'BAD_REQUEST', fe.message));
    }
    const log: CoreLogger | undefined = options.logger ? (req.log as unknown as CoreLogger) : container.log?.child({ correlationId: req.id });
    log?.error({ err }, 'unhandled error');
    return reply.status(500).send(errorBody('INTERNAL_ERROR', ctx.config.nodeEnv === 'production' ? 'Internal error' : fe.message));
  });

  app.setNotFoundHandler((req, reply) => {
    reply.status(404).send(errorBody('NOT_FOUND', `Route ${req.method} ${req.url} not found`));
  });

  const features = options.features ?? createFeatureModules();
  await app.register(
    async (api) => {
      await registerObservabilityRoutes(api, ctx);
      await registerAuthRoutes(api, users);
      for (const feature of features) {
        await api.register(async (scope) => feature.registerRoutes(scope, ctx));
      }
    },
    { prefix: '/api' },
  );

  return app;
}
