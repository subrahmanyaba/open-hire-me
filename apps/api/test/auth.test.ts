/**
 * Authentication, authorization and hardening (docs/CONTRACTS.md section 13).
 */
import { SignJWT } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';
import { DEV_JWT_SECRET, loadConfig, testConfig } from '../src/core/config';
import { DEMO_ADMIN, DEMO_JOBS, DEMO_RECRUITER } from '../src/core/seed/demo-data';
import { onboardDemoJobs, pendingMatches, type Json } from './flows';
import { buildTestApp, TEST_CLIENT_NAME, TEST_USER_PASSWORD, type TestApp } from './helpers';

let t: TestApp | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

const b64url = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

async function login(app: TestApp['app'], email: string, password: string) {
  return app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } });
}

/** Routes reachable without a JWT. Adding a public route must be a deliberate, reviewed change to this list. */
const PUBLIC_ROUTES = [
  'GET /api/health',
  'GET /api/ready',
  'POST /api/auth/login',
  'GET /api/schedule/:token',
  'POST /api/schedule/:token',
  'GET /api/interview/:token',
  'POST /api/interview/:token/start',
  'POST /api/interview/:token/messages',
].sort();

describe('auth: login', () => {
  it('issues a JWT for valid credentials (email case-insensitive) and /auth/me returns the principal', async () => {
    t = await buildTestApp({ auth: false });
    await t.tokenFor('admin'); // creates admin@demo.test with TEST_USER_PASSWORD
    const res = await login(t.app, '  Admin@Demo.TEST ', TEST_USER_PASSWORD);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ tokenType: 'Bearer', expiresIn: 8 * 3600, user: { email: DEMO_ADMIN, role: 'admin', clientName: null } });
    expect(body.user.passwordHash).toBeUndefined();
    expect(body.accessToken.split('.')).toHaveLength(3);

    const me = await t.app.inject({ method: 'GET', url: '/api/auth/me', headers: bearer(body.accessToken) });
    expect(me.statusCode).toBe(200);
    expect(me.json().user).toMatchObject({ email: DEMO_ADMIN, role: 'admin' });
    expect(t.ctx.memory.User.find((u) => u.email === DEMO_ADMIN)!.lastLoginAt).not.toBeNull();
  });

  it('bad password, unknown email and inactive user all get the same generic 401', async () => {
    t = await buildTestApp({ auth: false });
    await t.tokenFor('recruiter');
    const bad = await login(t.app, DEMO_RECRUITER, 'wrong-password-123');
    const unknown = await login(t.app, 'nobody@demo.test', TEST_USER_PASSWORD);
    t.ctx.memory.User.find((u) => u.email === DEMO_RECRUITER)!.active = false;
    const inactive = await login(t.app, DEMO_RECRUITER, TEST_USER_PASSWORD);
    for (const res of [bad, unknown, inactive]) {
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' } });
    }
  });
});

describe('auth: token verification', () => {
  it('rejects missing, malformed, expired, tampered, wrong-aud/iss, wrong-secret and alg:none tokens with 401', async () => {
    t = await buildTestApp({ auth: false });
    const good = await t.tokenFor('recruiter');
    const ok = await t.app.inject({ method: 'GET', url: '/api/jobs', headers: bearer(good) });
    expect(ok.statusCode).toBe(200);

    const user = t.ctx.memory.User.find((u) => u.email === DEMO_RECRUITER)!;
    const cfg = t.ctx.config.auth;
    const key = new TextEncoder().encode(cfg.jwtSecret);
    const now = Math.floor(t.ctx.clock().getTime() / 1000);
    const claims = { email: user.email, name: user.name, role: 'admin' };
    const sign = (opts: { aud?: string; iss?: string; secret?: Uint8Array; exp?: number }) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: 'HS256' })
        .setSubject(user.id)
        .setIssuer(opts.iss ?? cfg.jwtIssuer)
        .setAudience(opts.aud ?? cfg.jwtAudience)
        .setIssuedAt(now)
        .setExpirationTime(opts.exp ?? now + 3600)
        .sign(opts.secret ?? key);

    const [h, p, s] = good.split('.');
    const tampered = `${h}.${b64url({ ...JSON.parse(Buffer.from(p!, 'base64url').toString()), role: 'admin' })}.${s}`;
    const algNone = `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url({ ...claims, sub: user.id, iss: cfg.jwtIssuer, aud: cfg.jwtAudience, iat: now, exp: now + 3600 })}.`;
    const cases: Record<string, Record<string, string>> = {
      missing: {},
      'not bearer': { authorization: `Basic ${Buffer.from('a:b').toString('base64')}` },
      garbage: bearer('not-a-jwt'),
      tampered: bearer(tampered),
      'alg none': bearer(algNone),
      'wrong audience': bearer(await sign({ aud: 'someone-else' })),
      'wrong issuer': bearer(await sign({ iss: 'evil' })),
      'wrong secret': bearer(await sign({ secret: new TextEncoder().encode('x'.repeat(48)) })),
      expired: bearer(await sign({ exp: now - 60 })),
    };
    for (const [name, headers] of Object.entries(cases)) {
      const res = await t.app.inject({ method: 'GET', url: '/api/jobs', headers });
      expect(res.statusCode, name).toBe(401);
      expect(res.json().error.code, name).toBe('UNAUTHENTICATED');
      expect(res.headers['www-authenticate'], name).toMatch(/^Bearer/);
    }

    // A valid token expires with the clock (JWT_EXPIRES_IN default 8h).
    t.ctx.advanceTime(8 * 3600 * 1000 + 60_000);
    const late = await t.app.inject({ method: 'GET', url: '/api/jobs', headers: bearer(good) });
    expect(late.statusCode).toBe(401);
    expect(late.json().error.message).toBe('Token expired');
  });

  it('tokens of deactivated users stop working: immediately via PATCH /users, within 60s for out-of-band changes', async () => {
    t = await buildTestApp({ auth: false });
    const admin = await t.authHeader('admin');
    const recruiter = await t.authHeader('recruiter');
    expect((await t.app.inject({ method: 'GET', url: '/api/jobs', headers: recruiter })).statusCode).toBe(200);
    const id = t.ctx.memory.User.find((u) => u.email === DEMO_RECRUITER)!.id;
    const patch = await t.app.inject({ method: 'PATCH', url: `/api/users/${id}`, headers: admin, payload: { active: false } });
    expect(patch.statusCode, patch.body).toBe(200);
    expect((await t.app.inject({ method: 'GET', url: '/api/jobs', headers: recruiter })).statusCode).toBe(401);

    // Out-of-band (e.g. another replica / direct DB change): the cached user expires after <= 60s.
    const other = await t.authHeader('recruiter', { email: 'r2@demo.test' });
    expect((await t.app.inject({ method: 'GET', url: '/api/jobs', headers: other })).statusCode).toBe(200);
    t.ctx.memory.User.find((u) => u.email === 'r2@demo.test')!.active = false;
    t.ctx.advanceTime(61_000);
    expect((await t.app.inject({ method: 'GET', url: '/api/jobs', headers: other })).statusCode).toBe(401);
  });
});

describe('authorization: default deny', () => {
  it('every registered route except the explicit public allow-list returns 401 without a token', async () => {
    t = await buildTestApp({ auth: false });
    const routes = t.app.routeTable;
    expect(routes.length).toBeGreaterThan(30);
    const publicRoutes = routes.filter((r) => r.public).map((r) => `${r.method} ${r.url}`).sort();
    expect(publicRoutes).toEqual(PUBLIC_ROUTES);

    for (const r of routes.filter((x) => !x.public)) {
      const url = r.url.replace(/:(\w+)/g, 'x1');
      const res = await t.app.inject({ method: r.method as 'GET', url, payload: r.method === 'GET' || r.method === 'DELETE' ? undefined : {} });
      expect(res.statusCode, `${r.method} ${r.url}`).toBe(401);
    }
  });

  it('public routes stay reachable without a token', async () => {
    t = await buildTestApp({ auth: false });
    expect((await t.app.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'GET', url: '/api/ready' })).statusCode).toBe(200);
    // Unknown candidate token: the feature answers (404), not the auth hook (401).
    expect((await t.app.inject({ method: 'GET', url: '/api/schedule/nope' })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'GET', url: '/api/interview/nope' })).statusCode).toBe(404);
    // CORS preflight is never authenticated.
    const preflight = await t.app.inject({
      method: 'OPTIONS',
      url: '/api/jobs',
      headers: { origin: 'http://localhost:3000', 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' },
    });
    expect(preflight.statusCode).toBeLessThan(300);
  });
});

describe('authorization: role matrix', () => {
  it('recruiters cannot administer users or change settings; admins can', async () => {
    t = await buildTestApp();
    const admin = await t.authHeader('admin');
    expect((await t.app.inject({ method: 'GET', url: '/api/users' })).statusCode).toBe(403);
    expect((await t.app.inject({ method: 'POST', url: '/api/users', payload: {} })).statusCode).toBe(403);
    expect((await t.app.inject({ method: 'PUT', url: '/api/settings/hitl', payload: { gate2Enabled: false } })).json().error.code).toBe('FORBIDDEN');

    expect((await t.app.inject({ method: 'GET', url: '/api/users', headers: admin })).statusCode).toBe(200);
    expect((await t.app.inject({ method: 'PUT', url: '/api/settings/hitl', headers: admin, payload: { gate2Enabled: false } })).statusCode).toBe(200);
  });

  it('admin user management: create, login, duplicate 409, client needs clientName, no self-lockout, no hashes', async () => {
    t = await buildTestApp({ auth: 'admin' });
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/users',
      payload: { email: 'New.User@Demo.test', name: 'New User', role: 'recruiter', password: 'a-long-password-1' },
    });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json()).toMatchObject({ email: 'new.user@demo.test', role: 'recruiter', active: true });
    expect(JSON.stringify(created.json())).not.toContain('scrypt');
    expect((await login(t.app, 'new.user@demo.test', 'a-long-password-1')).statusCode).toBe(200);

    const dup = await t.app.inject({ method: 'POST', url: '/api/users', payload: { email: 'new.user@demo.test', name: 'x', role: 'admin', password: 'a-long-password-1' } });
    expect(dup.statusCode).toBe(409);
    const noClient = await t.app.inject({ method: 'POST', url: '/api/users', payload: { email: 'c@demo.test', name: 'c', role: 'client', password: 'a-long-password-1' } });
    expect(noClient.statusCode).toBe(400);
    const weak = await t.app.inject({ method: 'POST', url: '/api/users', payload: { email: 'w@demo.test', name: 'w', role: 'admin', password: 'short' } });
    expect(weak.statusCode).toBe(400);

    const list = await t.app.inject({ method: 'GET', url: '/api/users' });
    expect(JSON.stringify(list.json())).not.toMatch(/passwordHash|scrypt/);
    const self = list.json().items.find((u: Json) => u.email === DEMO_ADMIN);
    const lockout = await t.app.inject({ method: 'PATCH', url: `/api/users/${self.id}`, payload: { active: false } });
    expect(lockout.statusCode).toBe(409);
    expect(t.ctx.memory.AuditLog.some((a) => a.action === 'USER_CREATED' && a.actor === DEMO_ADMIN)).toBe(true);
  });

  it('clients see only their own jobs (others are 404) and cannot reach staff routes', async () => {
    t = await buildTestApp();
    const own = (await t.app.inject({ method: 'POST', url: '/api/jobs', payload: DEMO_JOBS[0] })).json();
    const foreign = (await t.app.inject({ method: 'POST', url: '/api/jobs', payload: DEMO_JOBS[1] })).json();
    expect(own.client).toBe(TEST_CLIENT_NAME);
    expect(foreign.client).not.toBe(TEST_CLIENT_NAME);
    const client = await t.authHeader('client');

    const list = await t.app.inject({ method: 'GET', url: '/api/jobs', headers: client });
    expect(list.json().items.map((j: Json) => j.id)).toEqual([own.id]);
    expect((await t.app.inject({ method: 'GET', url: `/api/jobs/${own.id}`, headers: client })).statusCode).toBe(200);
    const hidden = await t.app.inject({ method: 'GET', url: `/api/jobs/${foreign.id}`, headers: client });
    expect(hidden.statusCode).toBe(404);
    expect(hidden.json().error.code).toBe('NOT_FOUND');

    for (const [method, url] of [
      ['GET', '/api/matches'],
      ['POST', '/api/matches/x1/approve'],
      ['POST', '/api/matches/x1/reject'],
      ['POST', '/api/jobs'],
      ['GET', '/api/inbox'],
      ['GET', '/api/agent-runs'],
      ['GET', '/api/users'],
      ['POST', '/api/reports/x1/signoff'],
    ] as const) {
      const res = await t.app.inject({ method, url, headers: client, payload: method === 'POST' ? {} : undefined });
      expect(res.statusCode, `${method} ${url}`).toBe(403);
    }
    expect((await t.app.inject({ method: 'GET', url: '/api/reports', headers: client })).json()).toEqual({ items: [] });
  });

  it('approve records approvedBy from the token even when the body names another recruiter', async () => {
    t = await buildTestApp();
    await onboardDemoJobs(t);
    const [m] = await pendingMatches(t);
    expect(m).toBeTruthy();
    const res = await t.app.inject({ method: 'POST', url: `/api/matches/${m!.id}/approve`, payload: { recruiter: 'mallory@evil.test', note: 'ok' } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().approvedBy).toBe(DEMO_RECRUITER);
    const audit = t.ctx.memory.AuditLog.filter((a) => a.entityId === m!.id).map((a) => a.actor);
    expect(audit).toContain(DEMO_RECRUITER);
    expect(audit).not.toContain('mallory@evil.test');
  });
});

describe('config: JWT secret', () => {
  it('production refuses to start without a strong JWT_SECRET; dev/test fall back to the dev secret', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(/JWT_SECRET is required/);
    expect(() => loadConfig({ NODE_ENV: 'production', JWT_SECRET: 'too-short' })).toThrow(/at least 32/);
    expect(() => loadConfig({ NODE_ENV: 'production', JWT_SECRET: DEV_JWT_SECRET })).toThrow(/development secret/);
    const prod = loadConfig({ NODE_ENV: 'production', JWT_SECRET: 'p'.repeat(48) });
    expect(prod.auth).toMatchObject({ jwtSecret: 'p'.repeat(48), jwtSecretIsDevDefault: false, jwtExpiresIn: '8h' });
    expect(loadConfig({ NODE_ENV: 'development' }).auth).toMatchObject({ jwtSecret: DEV_JWT_SECRET, jwtSecretIsDevDefault: true });
    expect(() => loadConfig({ JWT_EXPIRES_IN: 'forever' })).toThrow(/Invalid duration/);
    expect(loadConfig({ TRUST_PROXY: '1' }).security.trustProxy).toBe(1);
  });
});

describe('hardening', () => {
  it('rate-limits login attempts per IP + email (429 RATE_LIMITED)', async () => {
    const base = testConfig();
    t = await buildTestApp({
      auth: false,
      overrides: { config: { security: { ...base.security, rateLimit: { enabled: true, max: 1000, window: '1 minute' } } } },
    });
    for (let i = 0; i < 10; i++) expect((await login(t.app, 'victim@demo.test', `guess-${i}`)).statusCode).toBe(401);
    const blocked = await login(t.app, 'victim@demo.test', 'guess-11');
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.code).toBe('RATE_LIMITED');
    // Different account from the same IP has its own budget.
    expect((await login(t.app, 'someone@demo.test', 'guess')).statusCode).toBe(401);
  });

  it('rate-limits public candidate token routes', async () => {
    const base = testConfig();
    t = await buildTestApp({
      auth: false,
      overrides: { config: { security: { ...base.security, rateLimit: { enabled: true, max: 1000, window: '1 minute' } } } },
    });
    for (let i = 0; i < 20; i++) {
      expect((await t.app.inject({ method: 'POST', url: '/api/interview/tok/messages', payload: { content: 'hi' } })).statusCode).not.toBe(429);
    }
    expect((await t.app.inject({ method: 'POST', url: '/api/interview/tok/messages', payload: { content: 'hi' } })).statusCode).toBe(429);
  });

  it('sets security headers and enforces the body limit', async () => {
    const base = testConfig();
    t = await buildTestApp({ overrides: { config: { security: { ...base.security, bodyLimitBytes: 1024 } } } });
    const res = await t.app.inject({ method: 'GET', url: '/api/health' });
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBeDefined();
    expect(res.headers['x-powered-by']).toBeUndefined();
    const big = await t.app.inject({ method: 'POST', url: '/api/jobs', payload: { ...DEMO_JOBS[0], rawDescription: 'x'.repeat(5000) } });
    expect(big.statusCode).toBe(413);
  });

  it('never logs credentials: authorization headers, passwords and tokens are redacted', async () => {
    const lines: string[] = [];
    t = await buildTestApp({ auth: false, logger: true, logStream: { write: (l: string) => void lines.push(l) } });
    const token = await t.tokenFor('admin');
    await t.app.inject({ method: 'GET', url: '/api/auth/me', headers: bearer(token) });
    await login(t.app, DEMO_ADMIN, TEST_USER_PASSWORD);
    // Anything that logs a request-shaped object (custom serializers, error paths) is redacted too.
    t.app.log.info({ req: { headers: { authorization: `Bearer ${token}`, cookie: 'sid=1' }, body: { email: DEMO_ADMIN, password: TEST_USER_PASSWORD } } }, 'probe');
    t.app.log.info({ accessToken: token, user: { password: TEST_USER_PASSWORD } }, 'probe2');

    const all = lines.join('\n');
    expect(all).toContain('probe2');
    expect(all).not.toContain(token);
    expect(all).not.toContain(TEST_USER_PASSWORD);
    expect(all).not.toContain('sid=1');
    expect(all).toContain('[REDACTED]');
  });
});
