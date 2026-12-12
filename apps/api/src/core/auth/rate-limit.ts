/**
 * Rate limiting (docs/CONTRACTS.md section 13.3) via @fastify/rate-limit.
 *   global            RATE_LIMIT_MAX per RATE_LIMIT_WINDOW, keyed per user when authenticated, else per IP
 *   login             10 / 15 min per IP + email          (preHandler: needs the parsed body)
 *   candidate         60 / min per IP + candidate token
 *   candidate-message 20 / min per candidate token
 * Store: Redis when QUEUE_DRIVER=bullmq (shared across API replicas, same REDIS_URL as the queues), in-memory
 * otherwise. Routes pick a policy with `config: { rateLimitPolicy }`; this module translates it into the
 * plugin's per-route `config.rateLimit` (its onRoute hook must therefore be registered BEFORE the plugin).
 */
import rateLimit, { type RateLimitOptions } from '@fastify/rate-limit';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Redis } from 'ioredis';
import { sha256 } from '@platform/shared';
import type { AppConfig, RateLimitPolicy } from '../contracts';

function tokenParam(req: FastifyRequest): string {
  const token = (req.params as { token?: unknown } | undefined)?.token;
  // Hash so raw candidate tokens never become store keys (Redis keys are visible to operators).
  return typeof token === 'string' ? sha256(token).slice(0, 32) : '-';
}

function loginEmail(req: FastifyRequest): string {
  const email = (req.body as { email?: unknown } | undefined)?.email;
  return typeof email === 'string' ? sha256(email.trim().toLowerCase()).slice(0, 32) : '-';
}

const POLICIES: Record<RateLimitPolicy, RateLimitOptions> = {
  login: {
    max: 10,
    timeWindow: '15 minutes',
    hook: 'preHandler',
    groupId: 'login',
    keyGenerator: (req) => `login:${req.ip}:${loginEmail(req)}`,
  },
  candidate: {
    max: 60,
    timeWindow: '1 minute',
    groupId: 'candidate',
    keyGenerator: (req) => `cand:${req.ip}:${tokenParam(req)}`,
  },
  'candidate-message': {
    max: 20,
    timeWindow: '1 minute',
    groupId: 'candidate-message',
    keyGenerator: (req) => `candmsg:${tokenParam(req)}`,
  },
};

export async function registerRateLimit(app: FastifyInstance, config: AppConfig): Promise<void> {
  if (!config.security.rateLimit.enabled) return;

  app.addHook('onRoute', (route) => {
    const policy = route.config?.rateLimitPolicy;
    if (policy) route.config = { ...route.config, rateLimit: POLICIES[policy] };
  });

  let redis: Redis | undefined;
  if (config.queueDriver === 'bullmq') {
    redis = new Redis(config.redisUrl, { connectTimeout: 1000, maxRetriesPerRequest: 1, enableOfflineQueue: false, lazyConnect: false });
    redis.on('error', (err) => app.log.warn({ err }, 'rate-limit redis error'));
    app.addHook('onClose', async () => {
      await redis?.quit().catch(() => redis?.disconnect());
    });
  }

  await app.register(rateLimit, {
    global: true,
    max: config.security.rateLimit.max,
    timeWindow: config.security.rateLimit.window,
    // Route-level hook: runs after the global auth onRequest hook, so req.user is known here.
    hook: 'onRequest',
    keyGenerator: (req) => (req.user ? `user:${req.user.id}` : `ip:${req.ip}`),
    ...(redis ? { redis, nameSpace: 'ohm-rl:' } : {}),
    // A Redis outage must not take the API down: fail open (and log through the error event above).
    skipOnError: true,
    errorResponseBuilder: (_req, ctx) => {
      const err = new Error(`Rate limit exceeded, retry in ${ctx.after}`) as Error & { statusCode: number; code: string };
      err.statusCode = ctx.statusCode;
      err.code = 'RATE_LIMITED';
      return err;
    },
  });
}
