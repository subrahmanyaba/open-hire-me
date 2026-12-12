/**
 * Live smoke test over real HTTP: walks the whole happy path against a running API, then (optionally) checks that
 * every web page route answers 200.
 *
 *   npm run smoke                                  # boots its own memory-mode API (workers + outbox relay
 *                                                  # in-process) on :4199, runs, shuts it down
 *   SMOKE_API_URL=http://localhost:4000/api npm run smoke     # use an already-running API
 *   SMOKE_WEB_URL=http://localhost:3000 npm run smoke         # also check the web page routes
 *
 * Exits non-zero on the first failed step.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXTRA_JOB, DEMO_RECRUITER, strongAnswerScript } from '../apps/api/src/core/seed/demo-data';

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

async function http<T = Json>(method: string, path: string, body?: unknown, expected?: number): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const ok2xx = expected === undefined ? res.status < 300 : res.status === expected;
  if (!ok2xx) fail(`${method} ${path} -> ${res.status} (expected ${expected ?? '2xx'}): ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : {}) as T;
}
const get = <T = Json>(p: string, expected?: number) => http<T>('GET', p, undefined, expected);
const post = <T = Json>(p: string, body: unknown = {}, expected?: number) => http<T>('POST', p, body, expected);

/** Polls until `fn` returns a truthy value (the API processes queues asynchronously). */
async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 150));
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
    const health = await get('/health');
    check(health.status === 'ok', 'health not ok');
    ok(`health: data=${health.dataDriver} queue=${health.queueDriver} llm=${health.llm.provider}/${health.llm.model}`);

    const ready = await get('/ready');
    check(ready.status === 'ready' && ready.checks.database.ok && ready.checks.queue.ok && ready.checks.llm.ok, 'not ready');
    ok(`ready: ${Object.entries(ready.checks as Record<string, Json>).map(([k, c]) => `${k}=${c.ok ? 'ok' : 'FAIL'}`).join(' ')}`);

    const seeded = (await get('/jobs')).items as Json[];
    ok(`seed present: ${seeded.length} job(s)`);

    // 1. create job (OnboardingAgent)
    const job = await post('/jobs', EXTRA_JOB, 201);
    check(job.state === 'ACTIVE_SOURCING' && job.hasEmbedding && job.rubric.length > 1, `job not onboarded: ${job.onboardingError ?? job.state}`);
    ok(`POST /jobs -> ${job.state}, ${job.criteria.mustHaveSkills.length} must-haves, ${job.rubric.length} rubric items, ${job.booleanQueries.length} boolean queries`);

    // 2. batch sourcing (manual trigger)
    const batch = await post('/sourcing/batches/run', { jobIds: [job.id], requestedBy: DEMO_RECRUITER }, 201);
    const done = await until('sourcing batch', async () => {
      const b = await get(`/sourcing/batches/${batch.id}`);
      return b.status === 'COMPLETED' || b.status === 'FAILED' ? b : null;
    });
    check(done.status === 'COMPLETED', `batch ${done.status}: ${done.error}`);
    ok(`batch ${batch.id.slice(0, 8)} (MANUAL) COMPLETED: ${done.candidatesFound} found, ${done.sourcedCandidateIds.length} staged`);

    // 3. matching -> pending approvals
    const pending = await until('matches awaiting approval', async () => {
      const all = (await get(`/matches?jobId=${job.id}`)).items as Json[];
      const settled = all.length > 0 && all.every((m) => m.state !== 'SOURCED' && m.state !== 'MATCHED');
      const p = all.filter((m) => m.state === 'PENDING_HITL_APPROVAL');
      return settled && p.length > 0 ? p.sort((a, b) => b.overallScore - a.overallScore) : null;
    });
    const match = pending[0]!;
    check(!JSON.stringify(match).includes('@'), 'match view leaks an email address');
    ok(`GET /matches?state=PENDING_HITL_APPROVAL: ${pending.length} pending; best ${match.verdict} ${match.overallScore}/100 (blind view)`);

    // 4. HITL gate 1
    await post(`/matches/${match.id}/approve`, { recruiter: DEMO_RECRUITER, note: 'smoke test' }, 200);
    await post(`/matches/${match.id}/approve`, { recruiter: DEMO_RECRUITER }, 409);
    ok('approve -> 200 (duplicate approve -> 409)');

    // 5. inbox has the outreach email
    const summary = await until('outreach email', async () => ((await get('/inbox')).items as Json[]).find((t) => t.matchId === match.id && t.state === 'OUTREACH_SENT'));
    const thread = await get(`/outreach/threads/${summary.id}`);
    check(thread.messages.filter((m: Json) => m.kind === 'INITIAL_OUTREACH').length === 1, 'expected exactly one initial email');
    ok(`inbox: "${thread.subject}" -> ${thread.candidateName} (OUTREACH_SENT)`);

    // 6. simulated positive reply -> ACKNOWLEDGED + schedule link
    const reply = await post(`/outreach/threads/${thread.id}/simulate-reply`, { intent: 'POSITIVE_ACK' }, 201);
    const acked = await until('schedule link', async () => {
      const t = await get(`/outreach/threads/${thread.id}`);
      return t.state === 'ACKNOWLEDGED' && t.scheduleToken ? t : null;
    });
    const intent = acked.messages.find((m: Json) => m.id === reply.message.id)?.intent;
    ok(`simulate-reply POSITIVE_ACK -> classified ${intent}, ACKNOWLEDGED, link ${acked.scheduleUrl}`);

    // 7. schedule link + booking
    const schedule = await get(`/schedule/${acked.scheduleToken}`);
    check(schedule.slots.length > 0 && schedule.expiresAt && schedule.job.id === job.id, 'bad schedule payload');
    const booking = await post(`/schedule/${acked.scheduleToken}`, { slotId: schedule.slots[0].id }, 200);
    check(booking.matchState === 'SLOT_SELECTED' && booking.interviewToken, 'booking failed');
    await get('/schedule/definitely-not-a-token', 404);
    ok(`GET /schedule/:token (${schedule.slots.length} slots) -> book "${booking.slot.label}" -> SLOT_SELECTED (unknown token -> 404)`);

    // 8. interview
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
    ok(`interview: start + ${answers} answers (budget ${view.maxTurns}) -> done`);

    // 9. score
    const score = await until('interview score', async () => get(`/interview/sessions/${turn.sessionId}/score`).catch(() => null));
    const b = score.breakdown;
    ok(`caliber score ${score.caliberScore}/100 (tech ${b.technicalDepth}, problem ${b.problemSolving}, comm ${b.communication}, fit ${b.roleFit})`);

    // 10. report (gate 2 on)
    const report = await until('client report', async () => ((await get(`/reports?jobId=${job.id}`)).items as Json[]).find((r) => r.matchId === match.id));
    const detail = await get(`/reports/${report.id}`);
    check(detail.auditTrail.length > 0 && detail.brief.headline, 'report missing brief/audit trail');
    ok(`report ${report.status}, recommendation ${report.recommendation}, audit trail ${detail.auditTrail.length} entries`);

    // 11. gate 2 sign-off -> CLIENT_NOTIFIED
    const gate = await get('/settings/hitl');
    if (report.status === 'PENDING_SIGNOFF') {
      check(gate.gate2Enabled, 'report pending although gate 2 is off');
      await post(`/reports/${match.id}/signoff`, { recruiter: DEMO_RECRUITER }, 200);
    }
    const notified = await until('CLIENT_NOTIFIED', async () => ((await get(`/matches/${match.id}`)).state === 'CLIENT_NOTIFIED' ? true : null));
    check(notified, 'not notified');
    ok(`gate 2 sign-off by ${DEMO_RECRUITER} -> DELIVERED, CLIENT_NOTIFIED`);

    // 12. decision -> HIRED
    await post(`/reports/${report.id}/decision`, { decision: 'HIRED', decidedBy: 'client' }, 200);
    const final = await get(`/matches/${match.id}`);
    check(final.state === 'HIRED', `final state ${final.state}`);
    ok('client decision -> HIRED');

    // 13. observability
    const runs = (await get(`/agent-runs?jobId=${job.id}&limit=500`)).items as Json[];
    const agents = [...new Set(runs.map((r) => r.agentName))].sort();
    check(agents.length === 6, `expected 6 agents in /agent-runs, got ${agents.join(', ')}`);
    const pipeline = await get('/pipeline/summary');
    check(pipeline.totals.agentRuns > 0 && pipeline.matches.HIRED >= 1, 'pipeline summary empty');
    const audit = (await get(`/audit-logs?entityId=${match.id}&limit=100`)).items as Json[];
    ok(`/agent-runs: ${runs.length} runs by ${agents.join(', ')}; /pipeline/summary: ${pipeline.totals.matches} matches, ${pipeline.matches.HIRED} hired; ${audit.length} audit logs`);

    // 14. web routes
    if (WEB) {
      const inbox = (await get('/inbox')).items as Json[];
      const details = await Promise.all(inbox.map((t) => get(`/outreach/threads/${t.id}`)));
      const scheduleToken = details.find((t) => t.state === 'ACKNOWLEDGED')?.scheduleToken ?? acked.scheduleToken;
      const interviewUrl = details.find((t) => t.state === 'SLOT_SELECTED')?.bookedSlot?.interviewUrl as string | undefined;
      const interviewToken = interviewUrl?.split('/interview/')[1] ?? booking.interviewToken;
      const routes = ['/', '/jobs', '/jobs/new', `/jobs/${job.id}`, '/sourcing', `/sourcing/${batch.id}`, '/approvals', '/reports', `/reports/${report.id}`, '/candidate/inbox', `/schedule/${scheduleToken}`, `/interview/${interviewToken}`];
      for (const r of routes) {
        const res = await fetch(`${WEB}${r}`);
        check(res.status === 200, `web ${r} -> ${res.status}`);
      }
      ok(`web: ${routes.length} routes -> 200 (${routes.join(' ')})`);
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
