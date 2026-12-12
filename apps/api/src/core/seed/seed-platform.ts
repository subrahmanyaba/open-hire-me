/**
 * Demo seed, driven entirely through the public HTTP API + the real event/queue pipeline (no hand-written rows):
 *
 *   1. POST /jobs x3          -> OnboardingAgent decomposes each JD (criteria, rubric, embedding) -> JOB_ONBOARDED
 *   2. 3rd JOB_ONBOARDED      -> sourcing THRESHOLD batch over the 25-profile talent-pool simulators
 *                                (falls back to a MANUAL batch if SOURCING_BATCH_THRESHOLD > 3)
 *   3. SOURCING_BATCH_COMPLETED -> MatchingAgent (PII-redacted) -> PENDING_HITL_APPROVAL queue
 *   4. Mid-pipeline candidates (HITL 1 approvals by the demo recruiter):
 *        interview  -> SLOT_SELECTED with a live /interview/:token
 *        schedule   -> ACKNOWLEDGED with a live /schedule/:token
 *        report     -> full chat interview -> SCORED -> ClientFeedbackAgent brief (PENDING_SIGNOFF when Gate 2 is on)
 *        inbox      -> OUTREACH_SENT, waiting for the candidate's reply in the inbox simulator
 *      Remaining matches stay in the HITL approval queue.
 *
 * Works against any FeatureContext (memory or prisma). With memory queues it drains them directly; otherwise it
 * polls the API until the pipeline is idle. Idempotent: if jobs already exist it only reports the demo links.
 */
import type { FastifyInstance, InjectOptions } from 'fastify';
import type { FeatureContext } from '../contracts';
import { DEMO_JOBS, strongAnswerScript } from './demo-data';
import { formatDemoUsers, seedDemoUsers, withBearer, type SeededDemoUsers } from './demo-users';

// Loosely-typed API payloads: the seed only reads a few well-known fields.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

export interface SeedOptions {
  /** Seed even when jobs already exist. */
  force?: boolean;
  log?: (line: string) => void;
  /** Max time to wait for the async pipeline at each step. */
  timeoutMs?: number;
}

export interface DemoCandidate {
  role: 'interview' | 'schedule' | 'report' | 'inbox';
  matchId: string;
  jobTitle: string;
  state: string;
  threadId?: string;
  scheduleToken?: string;
  interviewToken?: string;
  reportId?: string;
}

export interface SeedSummary {
  skipped: boolean;
  jobs: Array<{ id: string; title: string; state: string }>;
  batchIds: string[];
  pendingApprovals: number;
  candidates: DemoCandidate[];
  links: { schedule: string | null; interview: string | null; report: string | null; inbox: string };
  /** Demo logins (section 13.1). */
  demoUsers?: Pick<SeededDemoUsers, 'users' | 'password'>;
}

export class SeedError extends Error {}

async function call<T = Json>(app: FastifyInstance, method: InjectOptions['method'], url: string, payload?: unknown): Promise<T> {
  const res = await app.inject({ method, url: `/api${url}`, ...(payload !== undefined ? { payload: payload as object } : {}) });
  if (res.statusCode >= 400) throw new SeedError(`${method} ${url} -> ${res.statusCode}: ${res.body}`);
  return (res.body ? res.json() : {}) as T;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Waits for the pipeline: flushes the container's outbox relay (when ctx is a Container) and drains memory
 * queues when available, until both are quiet; then polls `done()`.
 */
async function settle(ctx: FeatureContext, done: () => Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const drain = (ctx.queue as { drainAll?: (t?: number) => Promise<void> }).drainAll;
  const outbox = (ctx as { outbox?: { drain(): Promise<{ processed: number }> } }).outbox;
  for (;;) {
    for (let round = 0; round < 100; round++) {
      const flushed = outbox ? (await outbox.drain()).processed : 0;
      if (drain) await drain(timeoutMs);
      if (flushed === 0) break;
    }
    if (await done()) return;
    if (Date.now() > deadline) throw new SeedError(`Timed out waiting for ${what}`);
    await sleep(drain ? 25 : 500);
  }
}

export async function seedPlatform(app: FastifyInstance, ctx: FeatureContext, options: SeedOptions = {}): Promise<SeedSummary> {
  const log = options.log ?? (() => {});
  const timeoutMs = options.timeoutMs ?? 60_000;
  // Auth (section 13): ensure the demo users, then drive the API as the demo recruiter.
  const demo = await seedDemoUsers(ctx);
  const demoUsers = { users: demo.users, password: demo.password };
  app = withBearer(app, demo.recruiterToken);
  const get = <T = Json>(url: string) => call<T>(app, 'GET', url);
  const post = <T = Json>(url: string, body: unknown = {}) => call<T>(app, 'POST', url, body);

  const existing = (await get<{ items: Json[] }>('/jobs')).items;
  if (existing.length > 0 && !options.force) {
    log(`[seed] ${existing.length} job(s) already present - skipping (use --force to seed again)`);
    return { ...(await describeDemo(app)), skipped: true, demoUsers };
  }

  // 1. Onboard three jobs through the real OnboardingAgent.
  const jobs: Json[] = [];
  for (const input of DEMO_JOBS) {
    const job = await post('/jobs', input);
    if (job.state !== 'ACTIVE_SOURCING') throw new SeedError(`Job '${input.title}' was not activated: ${job.onboardingError ?? job.state}`);
    jobs.push(job);
    log(`[seed] onboarded job "${job.title}" (${job.id}) - ${job.criteria?.mustHaveSkills?.length ?? 0} must-haves, ${job.rubric?.length ?? 0} rubric items`);
  }
  const jobIds = new Set(jobs.map((j) => j.id as string));

  // 2. Sourcing: the 3rd JOB_ONBOARDED trips the batch threshold (default 3); otherwise run a manual batch.
  const batchesFor = async () =>
    (await get<{ items: Json[] }>('/sourcing/batches')).items.filter((b) => (b.jobIds as string[]).some((id) => jobIds.has(id)));
  await settle(ctx, async () => true, timeoutMs, 'onboarding events');
  if ((await batchesFor()).length === 0) {
    log('[seed] batch threshold not reached - triggering a MANUAL sourcing batch');
    await post('/sourcing/batches/run', { jobIds: [...jobIds] });
  }
  await settle(ctx, async () => (await batchesFor()).every((b) => b.status === 'COMPLETED' || b.status === 'FAILED'), timeoutMs, 'sourcing batch');
  const batches = await batchesFor();
  for (const b of batches) log(`[seed] sourcing batch ${b.id} (${b.trigger}) ${b.status}: ${b.candidatesFound} found, ${b.candidatesNew} new`);

  // 3. Matching settles when no pair is left in SOURCED / MATCHED.
  const matchesOf = async (state?: string) =>
    (await get<{ items: Json[] }>(`/matches${state ? `?state=${state}` : ''}`)).items.filter((m) => jobIds.has(m.jobId));
  await settle(
    ctx,
    async () => (await matchesOf()).length > 0 && (await matchesOf()).every((m) => m.state !== 'SOURCED' && m.state !== 'MATCHED'),
    timeoutMs,
    'matching',
  );
  const pending = (await matchesOf('PENDING_HITL_APPROVAL')).sort((a, b) => (b.overallScore ?? 0) - (a.overallScore ?? 0));
  log(`[seed] matching done: ${pending.length} candidate(s) awaiting HITL approval`);

  // 4. Pick mid-pipeline candidates, spreading them across jobs (round-robin over jobs, best score first).
  const roles: DemoCandidate['role'][] = ['interview', 'schedule', 'report', 'inbox'];
  const byJob = new Map<string, Json[]>();
  for (const m of pending) byJob.set(m.jobId, [...(byJob.get(m.jobId) ?? []), m]);
  const picks: Json[] = [];
  while (picks.length < roles.length && [...byJob.values()].some((l) => l.length > 0)) {
    for (const list of byJob.values()) {
      const m = list.shift();
      if (m && picks.length < roles.length) picks.push(m);
    }
  }
  if (picks.length === 0) throw new SeedError('Matching produced no candidates awaiting approval');

  const candidates: DemoCandidate[] = picks.map((m, i) => ({ role: roles[i]!, matchId: m.id, jobTitle: m.jobTitle ?? '', state: m.state }));
  const stateOf = async (matchId: string) => (await get(`/matches/${matchId}`)).state as string;
  const threadOf = async (matchId: string) => (await get<{ items: Json[] }>('/inbox')).items.find((t) => t.matchId === matchId);

  for (const c of candidates) {
    await post(`/matches/${c.matchId}/approve`, { note: 'Seeded demo approval' });
  }
  await settle(ctx, async () => (await Promise.all(candidates.map((c) => threadOf(c.matchId)))).every(Boolean), timeoutMs, 'initial outreach');
  for (const c of candidates) c.threadId = (await threadOf(c.matchId))!.id;

  // Stage 4B: positive replies -> ACKNOWLEDGED + schedule link.
  const replying = candidates.filter((c) => c.role !== 'inbox');
  for (const c of replying) await post(`/outreach/threads/${c.threadId}/simulate-reply`, { intent: 'POSITIVE_ACK' });
  await settle(
    ctx,
    async () => (await Promise.all(replying.map((c) => get(`/outreach/threads/${c.threadId}`)))).every((t) => !!t.scheduleToken),
    timeoutMs,
    'schedule links',
  );
  for (const c of replying) c.scheduleToken = (await get(`/outreach/threads/${c.threadId}`)).scheduleToken;

  // Book slots -> SLOT_SELECTED + interview token.
  for (const c of candidates.filter((x) => x.role === 'interview' || x.role === 'report')) {
    const schedule = await get(`/schedule/${c.scheduleToken}`);
    const slot = (schedule.slots as Json[])[0];
    if (!slot) throw new SeedError(`No free interview slots for match ${c.matchId}`);
    const booking = await post(`/schedule/${c.scheduleToken}`, { slotId: slot.id });
    c.interviewToken = booking.interviewToken;
  }

  // Full chat interview for the "report" candidate -> SCORED -> client brief.
  const reportCandidate = candidates.find((c) => c.role === 'report');
  if (reportCandidate?.interviewToken) {
    const match = await get(`/matches/${reportCandidate.matchId}`);
    const job = await get(`/jobs/${match.jobId}`);
    const answer = strongAnswerScript((job.criteria?.mustHaveSkills as string[] | undefined) ?? []);
    let turn = await post(`/interview/${reportCandidate.interviewToken}/start`);
    for (let i = 0; !turn.done && i < 12; i++) {
      turn = await post(`/interview/${reportCandidate.interviewToken}/messages`, { content: answer(turn.reply) });
    }
    await settle(
      ctx,
      async () => (await get<{ items: Json[] }>('/reports')).items.some((r) => r.matchId === reportCandidate.matchId),
      timeoutMs,
      'client report',
    );
    reportCandidate.reportId = (await get<{ items: Json[] }>('/reports')).items.find((r) => r.matchId === reportCandidate.matchId)!.id;
  }

  for (const c of candidates) c.state = await stateOf(c.matchId);
  const summary = await describeDemo(app, candidates);
  log(`[seed] done: ${summary.jobs.length} jobs, ${summary.pendingApprovals} pending approvals, ${candidates.length} mid-pipeline candidates`);
  return { ...summary, skipped: false, demoUsers };
}

/** Collects demo links/tokens from the current data (also used when the seed is skipped). */
async function describeDemo(app: FastifyInstance, known?: DemoCandidate[]): Promise<Omit<SeedSummary, 'skipped'>> {
  const get = <T = Json>(url: string) => call<T>(app, 'GET', url);
  const jobs = (await get<{ items: Json[] }>('/jobs')).items.map((j) => ({ id: j.id, title: j.title, state: j.state }));
  const batchIds = (await get<{ items: Json[] }>('/sourcing/batches')).items.map((b) => b.id as string);
  const pendingApprovals = (await get<{ items: Json[] }>('/matches?state=PENDING_HITL_APPROVAL')).items.length;

  let candidates = known;
  if (!candidates) {
    candidates = [];
    for (const t of (await get<{ items: Json[] }>('/inbox')).items) {
      const detail = await get(`/outreach/threads/${t.id}`);
      const interviewToken = (detail.bookedSlot?.interviewUrl as string | undefined)?.split('/interview/')[1];
      const report = (await get<{ items: Json[] }>('/reports')).items.find((r) => r.matchId === t.matchId);
      const role: DemoCandidate['role'] = report ? 'report' : interviewToken ? 'interview' : detail.scheduleToken ? 'schedule' : 'inbox';
      candidates.push({
        role,
        matchId: t.matchId,
        jobTitle: t.jobTitle ?? '',
        state: t.state ?? '',
        threadId: t.id,
        scheduleToken: detail.scheduleToken ?? undefined,
        interviewToken,
        reportId: report?.id,
      });
    }
  }
  const pick = (pred: (c: DemoCandidate) => boolean) => candidates!.find(pred);
  const openInterview = pick((c) => !!c.interviewToken && c.state === 'SLOT_SELECTED');
  const openSchedule = pick((c) => !!c.scheduleToken && c.state === 'ACKNOWLEDGED');
  const report = pick((c) => !!c.reportId);
  return {
    jobs,
    batchIds,
    pendingApprovals,
    candidates,
    links: {
      schedule: openSchedule ? `/schedule/${openSchedule.scheduleToken}` : null,
      interview: openInterview ? `/interview/${openInterview.interviewToken}` : null,
      report: report ? `/reports/${report.reportId}` : null,
      inbox: '/candidate/inbox',
    },
  };
}

/** Human-readable summary printed by `npm run seed` and on memory-mode boot. */
export function formatSeedSummary(s: SeedSummary, webBaseUrl: string): string {
  const url = (p: string | null) => (p ? `${webBaseUrl}${p}` : '(none)');
  const lines = [
    '',
    '================ Demo data ================',
    ...s.jobs.map((j) => `  job   ${j.id}  ${j.state.padEnd(15)} ${j.title}`),
    `  sourcing batches: ${s.batchIds.length}   pending HITL approvals: ${s.pendingApprovals}`,
    ...s.candidates.map(
      (c) =>
        `  match ${c.matchId}  ${c.state.padEnd(21)} ${c.role.padEnd(9)} ${c.jobTitle}` +
        (c.interviewToken ? `  interviewToken=${c.interviewToken}` : c.scheduleToken ? `  scheduleToken=${c.scheduleToken}` : ''),
    ),
    '',
    `  Recruiter command center : ${webBaseUrl}/`,
    `  HITL approvals           : ${webBaseUrl}/approvals`,
    `  Candidate inbox          : ${url(s.links.inbox)}`,
    `  Slot picker (ACKNOWLEDGED): ${url(s.links.schedule)}`,
    `  Interview room (SLOT_SELECTED): ${url(s.links.interview)}`,
    `  Client report            : ${url(s.links.report)}`,
    ...(s.demoUsers ? ['', ...formatDemoUsers(s.demoUsers)] : []),
    '===========================================',
    '',
  ];
  return lines.join('\n');
}
