import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from 'fastify';
import { hashPassword } from '../src/core/auth/password';
import { toAuthUser, UsersService } from '../src/core/auth/users-service';
import { normalizeEmail } from '../src/core/auth/users-repository';
import { createFeatureModules, createTestContext, type TestContext, type TestContextOverrides } from '../src/core/container';
import type { FeatureModule, UserRole } from '../src/core/contracts';
import { DEMO_ADMIN, DEMO_CLIENT, DEMO_JOBS, DEMO_RECRUITER } from '../src/core/seed/demo-data';
import { buildServer } from '../src/core/server';
import { startWorkers } from '../src/core/workers';

/** Password of every user the helper creates (so login tests can use them). */
export const TEST_USER_PASSWORD = 'test-password-2026!';
/** clientName of the default `client` test user (= the first demo job's client). */
export const TEST_CLIENT_NAME = DEMO_JOBS[0]!.client;

export type TestRole = UserRole;

export interface TokenOptions {
  /** Only for role 'client' (default TEST_CLIENT_NAME). */
  clientName?: string;
  email?: string;
}

export interface TestApp {
  app: FastifyInstance;
  ctx: TestContext;
  /** Signed JWT for a user that exists in the store (created on first use). */
  tokenFor(role: TestRole, opts?: TokenOptions): Promise<string>;
  /** `{ authorization: 'Bearer ...' }` for `tokenFor(role, opts)`. */
  authHeader(role: TestRole, opts?: TokenOptions): Promise<{ authorization: string }>;
  close(): Promise<void>;
}

export interface BuildTestAppOptions {
  overrides?: TestContextOverrides;
  withWorkers?: boolean;
  features?: FeatureModule[];
  /**
   * Default 'recruiter': `app.inject` adds a valid Bearer token for that role to every request that has no
   * `authorization` header. `false` = no automatic auth (requests go out exactly as written).
   */
  auth?: false | TestRole;
  /** Fastify pino logger on (default off) + optional destination (log-redaction tests). */
  logger?: boolean;
  logStream?: { write(line: string): void };
}

const DEFAULT_EMAIL: Record<TestRole, string> = { admin: DEMO_ADMIN, recruiter: DEMO_RECRUITER, client: DEMO_CLIENT };

let passwordHash: Promise<string> | null = null;

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'x';
}

/**
 * Inject-able Fastify app over createTestContext() (memory data, memory queues, MockLLM, fixed clock).
 * Workers are registered by default so events flow end-to-end; call `await ctx.settle()` after an
 * action to let queued jobs/events finish. Requests are authenticated as `auth` (default recruiter).
 *
 *   const { app, ctx, close } = await buildTestApp();
 *   ctx.llm.onTool('decompose_job', () => ({ ... }));
 *   const res = await app.inject({ method: 'POST', url: '/api/jobs', payload: {...} });
 *   await ctx.settle();
 */
export async function buildTestApp(options: BuildTestAppOptions = {}): Promise<TestApp> {
  const ctx = createTestContext(options.overrides);
  const features = options.features ?? createFeatureModules();
  if (options.withWorkers !== false) await startWorkers(ctx, features);
  const app = await buildServer(ctx, { features, logger: options.logger, logStream: options.logStream });
  await app.ready();

  const users = new UsersService(ctx);
  const tokens = new Map<string, string>();

  async function tokenFor(role: TestRole, opts: TokenOptions = {}): Promise<string> {
    const clientName = role === 'client' ? (opts.clientName ?? TEST_CLIENT_NAME) : null;
    const email = normalizeEmail(
      opts.email ??
        (role === 'client' && clientName !== TEST_CLIENT_NAME ? `client.${slug(clientName!)}@demo.test` : DEFAULT_EMAIL[role]),
    );
    const key = `${role}|${email}|${clientName ?? ''}`;
    const cached = tokens.get(key);
    if (cached) return cached;
    let row = await users.repo.findByEmail(email);
    if (!row) {
      passwordHash ??= hashPassword(TEST_USER_PASSWORD);
      row = await users.repo.create({ email, name: email.split('@')[0]!, role, clientName, passwordHash: await passwordHash });
    }
    const { accessToken } = await users.tokens.sign(toAuthUser(row));
    tokens.set(key, accessToken);
    return accessToken;
  }

  const authHeader = async (role: TestRole, opts?: TokenOptions) => ({ authorization: `Bearer ${await tokenFor(role, opts)}` });

  if (options.auth !== false) {
    const role: TestRole = options.auth ?? 'recruiter';
    const original = app.inject.bind(app);
    const wrapped = async (opts: InjectOptions | string): Promise<LightMyRequestResponse> => {
      const o: InjectOptions = typeof opts === 'string' ? { url: opts } : opts;
      const headers = { ...((o.headers as Record<string, string | string[] | undefined>) ?? {}) };
      if (!Object.keys(headers).some((h) => h.toLowerCase() === 'authorization')) {
        headers.authorization = `Bearer ${await tokenFor(role)}`;
      }
      return original({ ...o, headers });
    };
    // Chain form (`app.inject()` without options) is passed through untouched.
    (app as unknown as { inject: unknown }).inject = ((opts?: InjectOptions | string) =>
      opts === undefined ? original() : wrapped(opts)) as FastifyInstance['inject'];
  }

  return {
    app,
    ctx,
    tokenFor,
    authHeader,
    async close() {
      await app.close();
      await ctx.close();
    },
  };
}
