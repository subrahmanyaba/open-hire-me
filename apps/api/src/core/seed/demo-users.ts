/**
 * Demo users for the demo seed (docs/CONTRACTS.md section 13.1): admin, recruiter and a client whose
 * clientName is a seeded demo job's client. Password = DEMO_USER_PASSWORD (default demo-pass-2026).
 * Never called outside the demo seed (memory-mode SEED_ON_BOOT / `npm run seed`).
 */
import type { FastifyInstance, InjectOptions } from 'fastify';
import { UsersService } from '../auth/users-service';
import type { AuthUser, FeatureContext, UserRole } from '../contracts';
import { DEFAULT_DEMO_USER_PASSWORD, DEMO_ADMIN, DEMO_CLIENT, DEMO_JOBS, DEMO_RECRUITER } from './demo-data';

export interface DemoUser {
  email: string;
  name: string;
  role: UserRole;
  clientName: string | null;
}

export const DEMO_USERS: DemoUser[] = [
  { email: DEMO_ADMIN, name: 'Demo Admin', role: 'admin', clientName: null },
  { email: DEMO_RECRUITER, name: 'Demo Recruiter', role: 'recruiter', clientName: null },
  { email: DEMO_CLIENT, name: 'Demo Client', role: 'client', clientName: DEMO_JOBS[0]!.client },
];

export interface SeededDemoUsers {
  users: DemoUser[];
  /** Printed by the banner only when it is the well-known default (a custom password is never logged). */
  password: string | null;
  /** Recruiter access token the seed uses to drive the API. */
  recruiterToken: string;
}

/** Idempotently creates the demo users and mints a recruiter token for the seed's API calls. */
export async function seedDemoUsers(ctx: FeatureContext): Promise<SeededDemoUsers> {
  const service = new UsersService(ctx);
  const password = ctx.config.auth.demoUserPassword;
  let recruiter: AuthUser | null = null;
  for (const u of DEMO_USERS) {
    const row = await service.ensure({ ...u, password });
    if (u.role === 'recruiter') recruiter = { id: row.id, email: row.email, name: row.name, role: 'recruiter', clientName: null };
  }
  const { accessToken } = await service.tokens.sign(recruiter!);
  return { users: DEMO_USERS, password: password === DEFAULT_DEMO_USER_PASSWORD ? password : null, recruiterToken: accessToken };
}

/** The same Fastify instance, with every inject() carrying `Authorization: Bearer <token>` unless set. */
export function withBearer(app: FastifyInstance, token: string): FastifyInstance {
  return new Proxy(app, {
    get(target, prop) {
      if (prop === 'inject') {
        return (opts: InjectOptions) =>
          target.inject({ ...opts, headers: { authorization: `Bearer ${token}`, ...((opts.headers as Record<string, string>) ?? {}) } });
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/** Banner lines for the demo users. */
export function formatDemoUsers(seeded: Pick<SeededDemoUsers, 'users' | 'password'>): string[] {
  const pw = seeded.password ?? '(value of DEMO_USER_PASSWORD)';
  return [
    '  Demo users (POST /api/auth/login):',
    ...seeded.users.map((u) => `    ${u.role.padEnd(9)} ${u.email.padEnd(22)} password: ${pw}${u.clientName ? `  (client: ${u.clientName})` : ''}`),
  ];
}
