/**
 * Live smoke test over real HTTP: walks the whole happy path against a running API, then (optionally) checks that
 * every web page route answers 200.
 *
 *   npm run smoke                                  # boots its own memory-mode API (workers + outbox relay
 *                                                  # in-process) on :4199, runs, shuts it down
 *   SMOKE_API_URL=http://localhost:4000/api npm run smoke     # use an already-running API
 *   SMOKE_WEB_URL=http://localhost:3000 npm run smoke         # also check the web page routes
 *
 * Auth (docs/CONTRACTS.md §13): every staff step runs with the JWT of the role that would really do it - recruiter
 * for the pipeline, admin for users/settings, a client user (created by the admin for the smoke job's client) for
 * the hiring decision - and negative checks prove default-deny: no token -> 401, wrong role -> 403, another
 * client's report -> 404. Demo accounts use DEMO_USER_PASSWORD (default demo-pass-2026), so an external API must
 * have the demo seed loaded.
 *
 * Exits non-zero on the first failed step.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_DEMO_USER_PASSWORD,
  DEMO_ADMIN,
  DEMO_CLIENT,
  DEMO_RECRUITER,
  EXTRA_JOB,
  strongAnswerScript,
} from '../apps/api/src/core/seed/demo-data';

// Responses are checked field by field below; a loose JSON type keeps those assertions readable.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped wire payloads in an end-to-end script
type Json = Record<string, any>;

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BOOT_PORT = Number(process.env.SMOKE_API_PORT ?? 4199);
let API = (process.env.SMOKE_API_URL ?? '').replace(/\/+$/, '');
const WEB = (process.env.SMOKE_WEB_URL ?? '').replace(/\/+$/, '');

let step = 0;
const ok = (msg: string) => console.log(`  ✓ ${String(++step).padStart(2)}. ${msg}`);
function fail(msg: string): never {
  throw new Error(`step ${step + 1}: ${msg}`);
}
function check(cond: unknown, msg: string): asserts cond {
  if (!cond) fail(msg);
}

/** Bearer token for the next calls: `as(token)` sets it, `as(null)` makes anonymous (public / negative) calls. */
let token: string | null = null;
const as = (t: string | null) => {
  token = t;
};

async function http<T = Json>(method: string, path: string, body?: unknown, expected?: number): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${API}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  const ok2xx = expected === undefined ? res.status < 300 : res.status === expected;
  if (!ok2xx) fail(`${method} ${path} -> ${res.status} (expected ${expected ?? '2xx'}): ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : {}) as T;
}
const get = <T = Json>(p: string, expected?: number) => http<T>('GET', p, undefined, expected);
const post = <T = Json>(p: string, body: unknown = {}, expected?: number) => http<T>('POST', p, body, expected);
const put = <T = Json>(p: string, body: unknown = {}, expected?: number) => http<T>('PUT', p, body, expected);
const patch = <T = Json>(p: string, body: unknown = {}, expected?: number) => http<T>('PATCH', p, body, expected);

/** Raw status of an anonymous / custom-header request (for negative checks). */
async function statusOf(method: string, path: string, headers: Record<string, string> = {}, body?: unknown): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: Json = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { raw: text };
  }
  return { status: res.status, body: parsed };
}

async function login(email: string, password: string): Promise<{ token: string; user: Json }> {
  const r = await statusOf('POST', '/auth/login', {}, { email, password });
  if (r.status !== 200) fail(`login ${email} -> ${r.status}: ${JSON.stringify(r.body).slice(0, 200)}`);
  check(r.body.tokenType === 'Bearer' && typeof r.body.accessToken === 'string', `login ${email}: no bearer token`);
  return { token: r.body.accessToken as string, user: r.body.user as Json };
}

/** Polls until `fn` returns a truthy value (the API processes queues asynchronously). */
async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) fail(`timed out waiting for ${what}`);
    // 300 ms keeps polling well inside the API's per-user rate limit (default 300 requests / minute).
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function bootApi(): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
    cwd: resolve(ROOT, 'apps/api'),
    env: {
      ...process.env,
      DATA_DRIVER: 'memory',
      QUEUE_DRIVER: 'memory',
      MOCK_LLM_MODE: 'true',
      SEED_ON_BOOT: 'true',
      API_PORT: String(BOOT_PORT),
      NODE_ENV: 'development',
      HITL_GATE2_ENABLED: 'true',
      // One process runs HTTP + every feature's workers + the outbox relay (memory queues are in-process).
      RUN_WORKERS: 'true',
      WORKER_FEATURES: '',
      LOG_LEVEL: 'warn',
      // Rate limiting stays ON (the default) so the smoke also proves the login limiter.
      RATE_LIMIT_ENABLED: 'true',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout?.on('data', (d) => (log += d));
  child.stderr?.on('data', (d) => (log += d));
  API = `http://127.0.0.1:${BOOT_PORT}/api`;
  try {
    await until('API to boot', async () => (await fetch(`${API}/health`).catch(() => null))?.ok, 90_000);
  } catch (err) {
    child.kill();
    console.error(log.slice(-3000));
    throw err;
  }
  return child;
}

async function main() {
  let child: ChildProcess | null = null;
  if (!API) {
    console.log(`Booting a memory-mode API on :${BOOT_PORT} (auto-seeded)...`);
    child = await bootApi();
  }
  console.log(`Smoke test against ${API}\n`);
  try {
    const password = process.env.DEMO_USER_PASSWORD || DEFAULT_DEMO_USER_PASSWORD;
    as(null);
    const health = await get('/health');
    check(health.status === 'ok', 'health not ok');
    ok(`health (public): data=${health.dataDriver} queue=${health.queueDriver} llm=${health.llm.provider}/${health.llm.model}`);

    const ready = await get('/ready');
    check(ready.status === 'ready' && ready.checks.database.ok && ready.checks.queue.ok && ready.checks.llm.ok, 'not ready');
    ok(`ready (public): ${Object.entries(ready.checks as Record<string, Json>).map(([k, c]) => `${k}=${c.ok ? 'ok' : 'FAIL'}`).join(' ')}`);

    // ---- authentication: default deny ----
    const anon = await statusOf('GET', '/jobs');
    check(anon.status === 401 && anon.body.error?.code === 'UNAUTHENTICATED', `no token -> ${anon.status} ${anon.body.error?.code}`);
    const forged = await statusOf('GET', '/jobs', { authorization: 'Bearer not.a.jwt' });
    check(forged.status === 401, `garbage token -> ${forged.status}`);
    const wrong = await statusOf('POST', '/auth/login', {}, { email: DEMO_RECRUITER, password: 'definitely-wrong-password' });
    check(wrong.status === 401 && wrong.body.error?.code === 'INVALID_CREDENTIALS', `bad password -> ${wrong.status} ${wrong.body.error?.code}`);
    const ghost = await statusOf('POST', '/auth/login', {}, { email: 'nobody@demo.test', password: 'definitely-wrong-password' });
    check(ghost.status === 401 && ghost.body.error?.code === 'INVALID_CREDENTIALS', 'unknown email must look exactly like a bad password');
    ok('no token -> 401, garbage token -> 401, bad password / unknown email -> identical 401 INVALID_CREDENTIALS');

    const recruiter = await login(DEMO_RECRUITER, password);
    const admin = await login(DEMO_ADMIN, password);
    const demoClient = await login(DEMO_CLIENT, password);
    as(recruiter.token);
    const me = await get('/auth/me');
    check(me.user.email === DEMO_RECRUITER && me.user.role === 'recruiter', `/auth/me -> ${JSON.stringify(me.user)}`);
    check(admin.user.role === 'admin' && demoClient.user.role === 'client' && demoClient.user.clientName, 'demo users have wrong roles');
    ok(`login: recruiter, admin, client (${demoClient.user.clientName}) -> Bearer JWTs; /auth/me -> ${me.user.role}`);

    // ---- authorization: roles ----
    await get('/users', 403);
    await put('/settings/hitl', { gate2Enabled: false }, 403);
    as(demoClient.token);
    await get('/pipeline/summary', 403);
    await get('/matches', 403);
    as(admin.token);
    const users = (await get('/users')).items as Json[];
    check(users.some((u) => u.email === DEMO_RECRUITER) && users.every((u) => !('passwordHash' in u)), 'bad /users payload');
    ok(`roles: recruiter -> /users 403, PUT /settings/hitl 403; client -> /pipeline/summary 403, /matches 403; admin -> /users (${users.length})`);

    // The smoke job belongs to EXTRA_JOB.client; the admin creates that client's user (the demo client is someone else).
    const clientEmail = `smoke.client.${Date.now()}@smoke.test`;
    const clientPassword = `smoke-${Math.random().toString(36).slice(2)}-pass`;
    const created = await post('/users', { email: clientEmail, name: 'Smoke Client', role: 'client', clientName: EXTRA_JOB.client, password: clientPassword }, 201);
    check(created.role === 'client' && created.clientName === EXTRA_JOB.client && !('passwordHash' in created), 'bad created user');
    const client = await login(clientEmail, clientPassword);
    ok(`admin POST /users -> client user for "${EXTRA_JOB.client}"; it can log in`);

    // ---- 1. create job (OnboardingAgent) ----
    as(recruiter.token);
    const seeded = (await get('/jobs')).items as Json[];
    const job = await post('/jobs', EXTRA_JOB, 201);
    check(job.state === 'ACTIVE_SOURCING' && job.hasEmbedding && job.rubric.length > 1, `job not onboarded: ${job.onboardingError ?? job.state}`);
    ok(`recruiter POST /jobs (seed had ${seeded.length}) -> ${job.state}, ${job.criteria.mustHaveSkills.length} must-haves, ${job.rubric.length} rubric items`);

    as(client.token);
    const clientJobs = (await get('/jobs')).items as Json[];
    check(clientJobs.length >= 1 && clientJobs.every((j) => j.client === EXTRA_JOB.client), `client sees other clients' jobs: ${clientJobs.map((j) => j.client).join(', ')}`);
    await post('/jobs', EXTRA_JOB, 403);
    as(demoClient.token);
    await get(`/jobs/${job.id}`, 404);
    ok(`client scoping: sees only "${EXTRA_JOB.client}" jobs (${clientJobs.length}); cannot create jobs (403); other client -> 404`);

    // ---- 2. batch sourcing (manual trigger) ----
    as(recruiter.token);
    const batch = await post('/sourcing/batches/run', { jobIds: [job.id] }, 201);
    const done = await until('sourcing batch', async () => {
      const b = await get(`/sourcing/batches/${batch.id}`);
      return b.status === 'COMPLETED' || b.status === 'FAILED' ? b : null;
    });
    check(done.status === 'COMPLETED', `batch ${done.status}: ${done.error}`);
    ok(`batch ${batch.id.slice(0, 8)} (MANUAL) COMPLETED: ${done.candidatesFound} found, ${done.sourcedCandidateIds.length} staged`);

    // ---- 3. matching -> pending approvals ----
    const pending = await until('matches awaiting approval', async () => {
      const all = (await get(`/matches?jobId=${job.id}`)).items as Json[];
      const settled = all.length > 0 && all.every((m) => m.state !== 'SOURCED' && m.state !== 'MATCHED');
      const p = all.filter((m) => m.state === 'PENDING_HITL_APPROVAL');
      return settled && p.length > 0 ? p.sort((a, b) => b.overallScore - a.overallScore) : null;
    }, 30_000);
    const match = pending[0]!;
    check(!JSON.stringify(match).includes('@'), 'match view leaks an email address');
    ok(`GET /matches?state=PENDING_HITL_APPROVAL: ${pending.length} pending; best ${match.verdict} ${match.overallScore}/100 (blind view)`);

    // ---- 4. HITL gate 1: identity comes from the token, never from the body ----
    as(client.token);
    await post(`/matches/${match.id}/approve`, { note: 'client must not approve' }, 403);
    as(recruiter.token);
    const approved = await post(`/matches/${match.id}/approve`, { note: 'smoke test', recruiter: 'mallory@evil.test' }, 200);
    check(approved.approvedBy === DEMO_RECRUITER, `approvedBy is "${approved.approvedBy}", expected the token's ${DEMO_RECRUITER}`);
    await post(`/matches/${match.id}/approve`, {}, 409);
    ok(`client approve -> 403; recruiter approve -> 200, approvedBy=${approved.approvedBy} (body "recruiter" ignored); duplicate -> 409`);

    // ---- 5. inbox has the outreach email ----
    const summary = await until('outreach email', async () => ((await get('/inbox')).items as Json[]).find((t) => t.matchId === match.id && t.state === 'OUTREACH_SENT'));
    const thread = await get(`/outreach/threads/${summary.id}`);
    check(thread.messages.filter((m: Json) => m.kind === 'INITIAL_OUTREACH').length === 1, 'expected exactly one initial email');
    ok(`inbox: "${thread.subject}" -> ${thread.candidateName} (OUTREACH_SENT)`);

    // ---- 6. simulated positive reply -> ACKNOWLEDGED + schedule link ----
    const reply = await post(`/outreach/threads/${thread.id}/simulate-reply`, { intent: 'POSITIVE_ACK' }, 201);
    const acked = await until('schedule link', async () => {
      const t = await get(`/outreach/threads/${thread.id}`);
      return t.state === 'ACKNOWLEDGED' && t.scheduleToken ? t : null;
    });
    const intent = acked.messages.find((m: Json) => m.id === reply.message.id)?.intent;
    ok(`simulate-reply POSITIVE_ACK -> classified ${intent}, ACKNOWLEDGED, link ${acked.scheduleUrl}`);

    // ---- 7. schedule link + booking (public: the token is the credential) ----
    as(null);
    const schedule = await get(`/schedule/${acked.scheduleToken}`);
    check(schedule.slots.length > 0 && schedule.expiresAt && schedule.job.id === job.id, 'bad schedule payload');
    const booking = await post(`/schedule/${acked.scheduleToken}`, { slotId: schedule.slots[0].id }, 200);
    check(booking.matchState === 'SLOT_SELECTED' && booking.interviewToken, 'booking failed');
    await get('/schedule/definitely-not-a-token', 404);
    ok(`anonymous GET /schedule/:token (${schedule.slots.length} slots) -> book "${booking.slot.label}" -> SLOT_SELECTED (unknown token -> 404)`);

    // ---- 8. interview (public) ----
    const view = await get(`/interview/${booking.interviewToken}`);
    check(view.status === 'NOT_STARTED' && view.maxTurns >= 6 && view.maxTurns <= 8, 'bad interview view');
    const answer = strongAnswerScript(job.criteria.mustHaveSkills);
    let turn = await post(`/interview/${booking.interviewToken}/start`, {}, 200);
    let answers = 0;
    while (!turn.done) {
      turn = await post(`/interview/${booking.interviewToken}/messages`, { content: answer(turn.reply) }, 200);
      answers++;
      check(answers <= 8, 'interview did not finish within 8 answers');
    }
    check(answers === view.maxTurns, `answered ${answers} but budget was ${view.maxTurns}`);
    ok(`anonymous interview: start + ${answers} answers (budget ${view.maxTurns}) -> done`);

    // ---- 9. score (staff) ----
    as(recruiter.token);
    const score = await until('interview score', async () => get(`/interview/sessions/${turn.sessionId}/score`).catch(() => null));
    const b = score.breakdown;
    ok(`caliber score ${score.caliberScore}/100 (tech ${b.technicalDepth}, problem ${b.problemSolving}, comm ${b.communication}, fit ${b.roleFit})`);

    // ---- 10. report (gate 2 on) ----
    const report = await until('client report', async () => ((await get(`/reports?jobId=${job.id}`)).items as Json[]).find((r) => r.matchId === match.id));
    const detail = await get(`/reports/${report.id}`);
    check(detail.auditTrail.length > 0 && detail.brief.headline, 'report missing brief/audit trail');
    ok(`report ${report.status}, recommendation ${report.recommendation}, audit trail ${detail.auditTrail.length} entries`);

    // ---- 11. gate 2 sign-off (recruiter) -> CLIENT_NOTIFIED ----
    const gate = await get('/settings/hitl');
    if (report.status === 'PENDING_SIGNOFF') {
      check(gate.gate2Enabled, 'report pending although gate 2 is off');
      as(client.token);
      await post(`/reports/${match.id}/signoff`, {}, 403);
      as(recruiter.token);
      await post(`/reports/${match.id}/signoff`, { recruiter: 'mallory@evil.test' }, 200);
    }
    const notified = await until('CLIENT_NOTIFIED', async () => ((await get(`/matches/${match.id}`)).state === 'CLIENT_NOTIFIED' ? true : null));
    check(notified, 'not notified');
    const signed = await get(`/reports/${report.id}`);
    check(signed.status === 'DELIVERED', `report ${signed.status}`);
    check(!signed.signedOffBy || signed.signedOffBy === DEMO_RECRUITER, `signedOffBy "${signed.signedOffBy}" did not come from the token`);
    ok(`gate 2: client sign-off -> 403; recruiter sign-off -> DELIVERED by ${signed.signedOffBy ?? DEMO_RECRUITER}, CLIENT_NOTIFIED`);

    // ---- 12. the client sees only its report and records the decision ----
    as(demoClient.token);
    await get(`/reports/${report.id}`, 404);
    as(client.token);
    const clientReports = (await get('/reports')).items as Json[];
    check(clientReports.some((r) => r.id === report.id), 'client cannot see its delivered report');
    await get(`/reports/${report.id}`);
    await post(`/reports/${report.id}/decision`, { decision: 'HIRED' }, 200);
    as(recruiter.token);
    const final = await get(`/matches/${match.id}`);
    check(final.state === 'HIRED', `final state ${final.state}`);
    ok(`client: other client's report -> 404; own report visible; decision -> HIRED`);

    // ---- 13. observability (staff) ----
    const runs = (await get(`/agent-runs?jobId=${job.id}&limit=500`)).items as Json[];
    const agents = [...new Set(runs.map((r) => r.agentName))].sort();
    check(agents.length === 6, `expected 6 agents in /agent-runs, got ${agents.join(', ')}`);
    const pipeline = await get('/pipeline/summary');
    check(pipeline.totals.agentRuns > 0 && pipeline.matches.HIRED >= 1, 'pipeline summary empty');
    const audit = (await get(`/audit-logs?entityId=${match.id}&limit=100`)).items as Json[];
    const actors = new Set(audit.map((a) => a.actor));
    check(actors.has(DEMO_RECRUITER) && !actors.has('mallory@evil.test'), `audit actors: ${[...actors].join(', ')}`);
    ok(`/agent-runs: ${runs.length} runs by ${agents.join(', ')}; ${pipeline.matches.HIRED} hired; ${audit.length} audit logs, actors from tokens`);

    // ---- 14. candidate link revocation -> 410 LINK_REVOKED ----
    await post(`/interviews/${turn.sessionId}/revoke-link`, {}, 200);
    as(null);
    const revoked = await statusOf('GET', `/interview/${booking.interviewToken}`);
    check(revoked.status === 410 && revoked.body.error?.code === 'LINK_REVOKED', `revoked link -> ${revoked.status} ${revoked.body.error?.code}`);
    ok('recruiter revoke-link -> candidate GET /interview/:token -> 410 LINK_REVOKED');

    // ---- 15. deactivated users can no longer sign in ----
    as(admin.token);
    const deactivated = await patch(`/users/${created.id}`, { active: false }, 200);
    check(deactivated.active === false, 'user still active');
    const refused = await statusOf('POST', '/auth/login', {}, { email: clientEmail, password: clientPassword });
    check(refused.status === 401, `deactivated user login -> ${refused.status}`);
    ok('admin PATCH /users/:id active=false -> that user\'s login -> 401');

    // ---- 16. login rate limit (per IP + email; uses a throwaway e-mail so real accounts are untouched) ----
    const probe = `rate.limit.${Date.now()}@smoke.test`;
    let limited = 0;
    for (let i = 0; i < 12 && !limited; i++) {
      const r = await statusOf('POST', '/auth/login', {}, { email: probe, password: 'wrong-password-123' });
      if (r.status === 429) limited = i + 1;
    }
    if (child) check(limited > 0, 'login was never rate limited (expected 429 within 12 attempts)');
    ok(limited ? `login rate limit: attempt ${limited} -> 429` : 'login rate limit: not enabled on this external API (skipped)');

    // ---- 17. web routes ----
    if (WEB) {
      as(recruiter.token);
      const inbox = (await get('/inbox')).items as Json[];
      const details = await Promise.all(inbox.map((t) => get(`/outreach/threads/${t.id}`)));
      const scheduleToken = details.find((t) => t.state === 'ACKNOWLEDGED')?.scheduleToken ?? acked.scheduleToken;
      const interviewUrl = details.find((t) => t.state === 'SLOT_SELECTED')?.bookedSlot?.interviewUrl as string | undefined;
      const interviewToken = interviewUrl?.split('/interview/')[1] ?? booking.interviewToken;
      // Pages render a client-side auth guard, so they answer 200 without a token; data needs the JWT.
      const routes = ['/login', '/', '/jobs', '/jobs/new', `/jobs/${job.id}`, '/sourcing', `/sourcing/${batch.id}`, '/approvals', '/reports', `/reports/${report.id}`, '/admin/users', '/candidate/inbox', `/schedule/${scheduleToken}`, `/interview/${interviewToken}`];
      for (const r of routes) {
        const res = await fetch(`${WEB}${r}`);
        check(res.status === 200, `web ${r} -> ${res.status}`);
        const csp = res.headers.get('content-security-policy') ?? '';
        check(csp.includes("frame-ancestors 'none'") && csp.includes("object-src 'none'"), `web ${r}: missing CSP`);
        check(res.headers.get('x-content-type-options') === 'nosniff', `web ${r}: missing nosniff`);
      }
      ok(`web: ${routes.length} routes -> 200 with CSP + nosniff (${routes.join(' ')})`);
    }
    console.log(`\nSMOKE PASSED (${step} steps)`);
  } finally {
    child?.kill();
  }
}

main().catch((err) => {
  console.error(`\nSMOKE FAILED: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
