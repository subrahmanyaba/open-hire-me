import cors from '@fastify/cors';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import { formatZodIssues } from '@platform/shared';
import { createFeatureModules } from './container';
import type { FeatureContext, FeatureModule } from './contracts';
import { registerObservabilityRoutes } from './observability/routes';

export interface BuildServerOptions {
  features?: FeatureModule[];
  logger?: boolean;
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
export async function buildServer(ctx: FeatureContext, options: BuildServerOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger ?? false,
    ajv: { customOptions: { coerceTypes: 'array', removeAdditional: false } },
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
    credentials: true,
  });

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
    req.log.error(err);
    if (ctx.config.nodeEnv !== 'production') console.error('[api] unhandled error', err);
    return reply.status(500).send(errorBody('INTERNAL_ERROR', ctx.config.nodeEnv === 'production' ? 'Internal error' : fe.message));
  });

  app.setNotFoundHandler((req, reply) => {
    reply.status(404).send(errorBody('NOT_FOUND', `Route ${req.method} ${req.url} not found`));
  });

  const features = options.features ?? createFeatureModules();
  await app.register(
    async (api) => {
      await registerObservabilityRoutes(api, ctx);
      for (const feature of features) {
        await api.register(async (scope) => feature.registerRoutes(scope, ctx));
      }
    },
    { prefix: '/api' },
  );

  return app;
}
