import { afterEach, describe, expect, it } from 'vitest';
import { hashToken, type InterviewSlot, type Job, type JobMatch } from '../../core/contracts';
import { buildTestApp, type TestApp } from '../../../test/helpers';
import { createInterviewFeature } from './index';
import { calibrateScore } from './domain/scoring';
import type { TurnRecord } from './domain/types';

const TOKEN = 'itk_test_token_123456';

function seed(t: TestApp, opts: { state?: JobMatch['state']; token?: string; matchId?: string } = {}) {
  const now = t.ctx.clock();
  const matchId = opts.matchId ?? 'match-1';
  const token = opts.token ?? TOKEN;
  if (!t.ctx.memory.Job.some((j) => j.id === 'job-1')) {
    const job: Job = {
      id: 'job-1',
      title: 'Senior Backend Engineer',
      client: 'Acme Payments',
      rawDescription: 'Build event-driven payment services with TypeScript, Node.js, PostgreSQL and Kafka.',
      constraints: { location: 'Remote', remote: true, minYears: 5 },
      criteria: {
        mustHaveSkills: ['TypeScript', 'Node.js', 'PostgreSQL', 'Kafka'],
        niceToHaveSkills: ['Kubernetes'],
        minYearsExperience: 5,
        seniority: 'senior',
      },
      rubric: null,
      booleanQueries: [],
      state: 'ACTIVE_SOURCING',
      embeddingJson: null,
      onboardedAt: now,
      lastSourcedAt: null,
      createdBy: 'recruiter@acme.test',
      createdAt: now,
      updatedAt: now,
    };
    t.ctx.memory.Job.push(job);
  }
  const match: JobMatch = {
    id: matchId,
    jobId: 'job-1',
    candidateId: `cand-${matchId}`,
    batchId: 'batch-1',
    state: opts.state ?? 'SLOT_SELECTED',
    verdict: 'BORDERLINE',
    overallScore: 71,
    vectorSimilarity: 0.8,
    scores: { rubric: [{ key: 'design', label: 'System design', score: 2, weight: 0.3, rationale: 'thin evidence' }], hardConstraints: [] },
    evidence: [],
    fairnessNotes: null,
    redactedProfile: null,
    gaps: ['Kubernetes'],
    approvedBy: 'r@acme.test',
    approvedAt: now,
    approvalNote: null,
    rejectedBy: null,
    rejectedAt: null,
    rejectedReason: null,
    stateChangedAt: now,
    createdAt: now,
    updatedAt: now,
  };
  t.ctx.memory.JobMatch.push(match);
  const slot: InterviewSlot = {
    id: `slot-${matchId}`,
    jobId: 'job-1',
    startsAt: new Date(now.getTime() + 3600_000),
    durationMinutes: 30,
    bookedMatchId: matchId,
    interviewTokenHash: hashToken(token),
    bookedAt: now,
    createdAt: now,
  };
  t.ctx.memory.InterviewSlot.push(slot);
  return { matchId, token };
}

// ---------------------------------------------------------------------------
// Answer scripts (react to the question asked)
// ---------------------------------------------------------------------------

const STRONG: Record<string, string[]> = {
  typescript: [
    'At my last company I led the migration of a 120k-line JavaScript monorepo to TypeScript strict mode. I designed a codemod with ts-morph and rolled it out package by package because a big-bang switch would have frozen feature work for weeks. We measured a 38% drop in production type errors over 6 months, and CI stayed under 9 minutes thanks to project references and incremental builds on GitHub Actions. I also wrote the lint rules that blocked new any usages.',
    'For a new TypeScript-heavy service I would model the domain with discriminated unions and branded ids so invalid states are unrepresentable, validate every boundary with zod, and generate the OpenAPI contract from the schemas. The trade-off is compile time versus safety, so I would split packages with project references. I validated this approach on our ledger service: 0 schema drift incidents in 14 months, and onboarding time for new engineers fell from 3 weeks to 8 days because the types documented the flows.',
  ],
  'node.js': [
    'I built the Node.js payment gateway at Finlo on Fastify, handling 4,500 requests per second at peak with p99 latency of 85ms. I profiled event-loop stalls with clinic.js and found synchronous JSON schema compilation on the hot path, so I precompiled the validators at boot, which cut p99 by 40%. I also moved PDF rendering to a worker thread pool because it blocked the loop. We deployed it in Docker on Kubernetes behind nginx and monitored it with Prometheus and Grafana.',
    'Designing a Node.js service from scratch I would keep request handlers stateless, push slow work to BullMQ queues backed by Redis, and set explicit timeouts plus circuit breakers on every outbound call. The key trade-off is throughput versus memory, so I would benchmark with k6 before choosing concurrency limits. On our notifications service this design processed 2 million jobs a day with 0.02% failure, and rolling deploys caused zero dropped jobs because workers drained gracefully on SIGTERM.',
  ],
  kubernetes: [
    'I ran our Kubernetes platform for two years: 14 services across 3 clusters on AWS EKS, managed with Helm and Terraform. I designed the autoscaling policy using HPA on custom Prometheus metrics instead of CPU because our Kafka consumers were IO-bound, which reduced consumer lag spikes by 70%. When a node pool upgrade caused evictions, I added PodDisruptionBudgets and readiness gates, and the next upgrade finished with zero customer-facing errors.',
    'If Kubernetes were the bottleneck at 10x traffic I would first check scheduler pressure and pod startup time, then image pull latency and node autoscaler reaction time, because those dominate burst behaviour. I measured this during a Black Friday load test with k6: cold starts took 95 seconds, so we pre-pulled images with a DaemonSet and kept a 20% warm buffer of nodes. Startup dropped to 18 seconds and the p95 error rate during scale-out went from 4% to 0.3%.',
  ],
  postgresql: [
    'I owned the PostgreSQL schema for a 2 TB orders database. I partitioned the orders table by month, added covering indexes after reading EXPLAIN ANALYZE output, and moved reporting queries to a read replica because they were competing with checkout traffic. Average checkout query time fell from 230ms to 35ms and we avoided a planned 60k dollar hardware upgrade. I also introduced pgbouncer in transaction mode, which let us cut connections from 900 to 120.',
  ],
  kafka: [
    'I designed our Kafka-based event backbone: 40 topics, 12 partitions each for the high-volume streams, idempotent producers and transactional consumers to get exactly-once semantics into PostgreSQL. I chose a transactional outbox with Debezium instead of dual writes because dual writes had caused 3 ledger mismatches. Consumer lag alerts in Grafana fire at 10k messages, and after the redesign we processed 25k events per second with zero reconciliation errors for a full year.',
  ],
  'system design': [
    'For system design I start from the write path and failure modes. On the payouts platform I split the synchronous API from settlement workers via Kafka, kept PostgreSQL as the source of truth, and made every step idempotent with request keys because retries were inevitable. We load-tested to 3x projected volume with k6, found the Redis rate limiter was the bottleneck at 9k rps, and sharded it, which held p99 under 120ms.',
  ],
  ownership: [
    'I owned a production incident where a bad Kafka consumer deploy duplicated 1,200 refunds. First I paused the consumer group, then I wrote a reconciliation script in TypeScript against PostgreSQL to identify the duplicates within 40 minutes, and we reversed them before settlement. Afterwards I led the postmortem, added idempotency keys on refund creation and a canary stage in our deploy pipeline, and we have had 0 duplicate refunds in the 18 months since.',
  ],
  collaboration: [
    'My lead wanted to adopt GraphQL federation for every service, and I disagreed because our clients only needed 4 aggregate endpoints. I wrote a one-page comparison with measured latency from a prototype: federation added 60ms per call. We agreed to use plain REST plus one BFF, and I documented the decision in an ADR so we could revisit it. Six months later we were still under our 200ms budget, and the lead later reused the comparison template for other decisions.',
  ],
  'role fit': [
    'I want this role because Acme Payments is moving to an event-driven ledger, which is exactly what I built at Finlo with Kafka and PostgreSQL. In my first 90 days I would map the critical payment flows, add SLOs with Grafana dashboards for the top 5 endpoints, and ship one reliability improvement such as idempotent retries, because measurable early wins build trust with the team and reduce on-call load by a target of 30%.',
  ],
};

const WEAK = [
  'I think I used it a bit, it was fine.',
  'Not sure, maybe some stuff like that.',
  'I guess it depends, kind of.',
  'Basically I did things like that, etc.',
  'Probably, I would google it.',
  'Hmm, not sure really.',
  'Some things, I think it was ok.',
  'Maybe, I guess so.',
];

function topicOf(question: string): string {
  const q = question.toLowerCase();
  if (q.includes('first 90 days')) return 'role fit';
  if (q.includes('production incident')) return 'ownership';
  if (q.includes('disagreed')) return 'collaboration';
  for (const k of ['typescript', 'node.js', 'kubernetes', 'postgresql', 'kafka', 'system design']) if (q.includes(k)) return k;
  return 'typescript';
}

function strongScript() {
  const used = new Map<string, number>();
  return (question: string) => {
    const topic = topicOf(question);
    const n = used.get(topic) ?? 0;
    used.set(topic, n + 1);
    const variants = STRONG[topic]!;
    return variants[Math.min(n, variants.length - 1)]!;
  };
}

function weakScript() {
  let i = 0;
  return () => WEAK[i++ % WEAK.length]!;
}

async function runInterview(t: TestApp, token: string, answer: (q: string) => string, beforeEach?: (turn: number) => void) {
  const start = await t.app.inject({ method: 'POST', url: `/api/interview/${token}/start` });
  expect(start.statusCode).toBe(200);
  let { reply, done, turn } = start.json() as { reply: string; done: boolean; turn: number };
  const sessionId = start.json().sessionId as string;
  let answers = 0;
  while (!done) {
    beforeEach?.(turn);
    const res = await t.app.inject({ method: 'POST', url: `/api/interview/${token}/messages`, payload: { content: answer(reply) } });
    expect(res.statusCode, res.body).toBe(200);
    ({ reply, done, turn } = res.json());
    answers++;
    expect(answers).toBeLessThanOrEqual(8);
  }
  await t.ctx.settle();
  const score = await t.app.inject({ method: 'GET', url: `/api/interview/sessions/${sessionId}/score` });
  expect(score.statusCode).toBe(200);
  return { sessionId, answers, score: score.json() };
}

const interviewerMsgs = (t: TestApp, sessionId: string) =>
  t.ctx.memory.InterviewMessage.filter((m) => m.sessionId === sessionId && m.role === 'INTERVIEWER');
const metaOf = (m: { metadata: unknown }) => m.metadata as { intent: string; topicId: string | null; difficulty: number };

let t: TestApp;
afterEach(async () => {
  await t?.close();
});

describe('interview feature: session lifecycle', () => {
  it('resolves token, lazily creates a session, 404s unknown tokens', async () => {
    t = await buildTestApp({ features: [createInterviewFeature()] });
    seed(t);
    expect((await t.app.inject({ method: 'GET', url: '/api/interview/nope-unknown' })).statusCode).toBe(404);
    const res = await t.app.inject({ method: 'GET', url: `/api/interview/${TOKEN}` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ status: 'NOT_STARTED', matchState: 'SLOT_SELECTED', job: { title: 'Senior Backend Engineer' }, messages: [] });
    expect(t.ctx.memory.InterviewSession).toHaveLength(1);
    await t.app.inject({ method: 'GET', url: `/api/interview/${TOKEN}` });
    expect(t.ctx.memory.InterviewSession).toHaveLength(1);
    // messages before start -> 409
    const early = await t.app.inject({ method: 'POST', url: `/api/interview/${TOKEN}/messages`, payload: { content: 'hi' } });
    expect(early.statusCode).toBe(409);
  });

  it('start transitions SLOT_SELECTED -> INTERVIEW_IN_PROGRESS, posts opening question, and is idempotent', async () => {
    t = await buildTestApp({ features: [createInterviewFeature()] });
    const { matchId } = seed(t);
    const res = await t.app.inject({ method: 'POST', url: `/api/interview/${TOKEN}/start` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ done: false, turn: 1 });
    expect(body.maxTurns).toBeGreaterThanOrEqual(6);
    expect(body.maxTurns).toBeLessThanOrEqual(8);
    expect(body.reply).toMatch(/TypeScript/);
    expect(t.ctx.memory.JobMatch.find((m) => m.id === matchId)!.state).toBe('INTERVIEW_IN_PROGRESS');
    const again = await t.app.inject({ method: 'POST', url: `/api/interview/${TOKEN}/start` });
    expect(again.statusCode).toBe(200);
    expect(again.json().reply).toBe(body.reply);
    expect(t.ctx.memory.InterviewMessage).toHaveLength(1);
    expect(t.ctx.memory.AuditLog.some((a) => a.action === 'INTERVIEW_STARTED' && a.entityId === matchId)).toBe(true);
    // plan built from mustHaveSkills + matcher gaps / BORDERLINE criteria
    const plan = t.ctx.memory.InterviewSession[0]!.plan as { topics: Array<{ id: string; kind: string }> };
    expect(plan.topics.map((x) => x.id)).toEqual(expect.arrayContaining(['tech-typescript', 'tech-kafka', 'gap-kubernetes', 'gap-system-design', 'role-fit']));
  });

  it('refuses to start when the match is not SLOT_SELECTED', async () => {
    t = await buildTestApp({ features: [createInterviewFeature()] });
    seed(t, { state: 'ACKNOWLEDGED' });
    const res = await t.app.inject({ method: 'POST', url: `/api/interview/${TOKEN}/start` });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('INVALID_TRANSITION');
  });
});

describe('interview feature: adaptive behaviour', () => {
  it('probes deeper on a vague answer once, then moves on', async () => {
    t = await buildTestApp({ features: [createInterviewFeature()] });
    seed(t);
    await t.app.inject({ method: 'POST', url: `/api/interview/${TOKEN}/start` });
    const r1 = await t.app.inject({ method: 'POST', url: `/api/interview/${TOKEN}/messages`, payload: { content: 'I think I used it a bit, it was fine.' } });
    expect(r1.json()).toMatchObject({ done: false, turn: 2 });
    expect(r1.json().reply).toMatch(/make that concrete/i);
    const sessionId = t.ctx.memory.InterviewSession[0]!.id;
    let msgs = interviewerMsgs(t, sessionId);
    expect(metaOf(msgs[1]!).intent).toBe('PROBE');
    expect(metaOf(msgs[1]!).topicId).toBe(metaOf(msgs[0]!).topicId);

    await t.app.inject({ method: 'POST', url: `/api/interview/${TOKEN}/messages`, payload: { content: 'Not sure, maybe some stuff.' } });
    msgs = interviewerMsgs(t, sessionId);
    expect(metaOf(msgs[2]!).intent).toBe('NEW_TOPIC');
    expect(metaOf(msgs[2]!).topicId).not.toBe(metaOf(msgs[0]!).topicId);
    const cand = t.ctx.memory.InterviewMessage.find((m) => m.role === 'CANDIDATE')!;
    expect((cand.metadata as { assessment: { vague: boolean; depth: number } }).assessment).toMatchObject({ vague: true });
  });

  it('steps up difficulty on a strong answer', async () => {
    t = await buildTestApp({ features: [createInterviewFeature()] });
    seed(t);
    await t.app.inject({ method: 'POST', url: `/api/interview/${TOKEN}/start` });
    const r1 = await t.app.inject({ method: 'POST', url: `/api/interview/${TOKEN}/messages`, payload: { content: STRONG.typescript![0] } });
    expect(r1.json().reply).toMatch(/go deeper/i);
    const msgs = interviewerMsgs(t, t.ctx.memory.InterviewSession[0]!.id);
    expect(metaOf(msgs[1]!)).toMatchObject({ intent: 'STEP_UP', topicId: 'tech-typescript', difficulty: 2 });
    const cand = t.ctx.memory.InterviewMessage.find((m) => m.role === 'CANDIDATE')!;
    expect((cand.metadata as { assessment: { depth: number } }).assessment.depth).toBeGreaterThanOrEqual(4);
  });
});

describe('interview feature: full interviews and Candidate Caliber Score', () => {
  it('strong vs weak scripts produce clearly different calibrated scores, within 6-8 turns', async () => {
    t = await buildTestApp({ features: [createInterviewFeature()] });
    const strongMatch = seed(t, { matchId: 'm-strong', token: 'tok-strong-0001' });
    const weakMatch = seed(t, { matchId: 'm-weak', token: 'tok-weak-00001' });
    const published: Array<{ matchId: string; sessionId: string; matchStateAtPublish: string | undefined }> = [];
    t.ctx.eventBus.subscribe('INTERVIEW_SCORED', (p) => {
      published.push({ ...p, matchStateAtPublish: t.ctx.memory.JobMatch.find((m) => m.id === p.matchId)?.state });
    });

    const strong = await runInterview(t, strongMatch.token, strongScript());
    const weak = await runInterview(t, weakMatch.token, weakScript());

    for (const r of [strong, weak]) {
      expect(r.answers).toBeGreaterThanOrEqual(6);
      expect(r.answers).toBeLessThanOrEqual(8);
    }
    expect(strong.score.caliberScore).toBeGreaterThanOrEqual(75);
    expect(weak.score.caliberScore).toBeLessThanOrEqual(30);
    expect(strong.score.caliberScore - weak.score.caliberScore).toBeGreaterThan(40);
    expect(strong.score.breakdown.technicalDepth).toBeGreaterThan(weak.score.breakdown.technicalDepth);
    expect(strong.score.strengths.length).toBeGreaterThan(0);
    expect(weak.score.redFlags.some((f: string) => /vague/i.test(f))).toBe(true);
    expect(strong.score.integrityFlags).toEqual([]);

    // evidence quotes are verbatim candidate words
    const candidateText = (sid: string) =>
      t.ctx.memory.InterviewMessage.filter((m) => m.sessionId === sid && m.role === 'CANDIDATE').map((m) => m.content.replace(/\s+/g, ' ').toLowerCase()).join('\n');
    expect(strong.score.evidence.length).toBeGreaterThan(0);
    for (const e of strong.score.evidence as Array<{ quote: string }>) {
      expect(candidateText(strong.sessionId)).toContain(e.quote.replace(/\s+/g, ' ').toLowerCase());
    }

    // state + event + audit
    for (const [mid, r] of [[strongMatch.matchId, strong], [weakMatch.matchId, weak]] as const) {
      expect(t.ctx.memory.JobMatch.find((m) => m.id === mid)!.state).toBe('SCORED');
      expect(published).toContainEqual({ matchId: mid, sessionId: r.sessionId, matchStateAtPublish: 'SCORED' });
      expect(t.ctx.memory.AuditLog.some((a) => a.action === 'INTERVIEW_SCORED' && a.entityId === mid)).toBe(true);
      const s = t.ctx.memory.InterviewSession.find((x) => x.id === r.sessionId)!;
      expect(s.status).toBe('COMPLETED');
      expect(s.caliberScore).toBe(r.score.caliberScore);
    }
    expect(published).toHaveLength(2);

    // AgentRun rows: start + one per answer + score, all SUCCESS, correlated to the match
    const runs = t.ctx.memory.AgentRun.filter((r) => r.agentName === 'LiveInterviewAgent' && r.matchId === strongMatch.matchId);
    expect(runs).toHaveLength(1 + strong.answers + 1);
    expect(runs.every((r) => r.status === 'SUCCESS' && r.featureName === 'interview' && r.jobId === 'job-1')).toBe(true);
    const toolNames = runs.flatMap((r) => (r.toolCallsJson as Array<{ name: string }>).map((c) => c.name));
    expect(toolNames).toEqual(expect.arrayContaining(['plan_interview', 'next_interviewer_turn', 'score_interview', 'calibrate_caliber_score']));

    // idempotency: no messages after completion, scoring happened once
    const after = await t.app.inject({ method: 'POST', url: `/api/interview/${strongMatch.token}/messages`, payload: { content: 'one more thing' } });
    expect(after.statusCode).toBe(409);
    const restart = await t.app.inject({ method: 'POST', url: `/api/interview/${strongMatch.token}/start` });
    expect(restart.statusCode).toBe(409);
    await t.ctx.settle();
    expect(published).toHaveLength(2);
    const view = (await t.app.inject({ method: 'GET', url: `/api/interview/${strongMatch.token}` })).json();
    expect(view).toMatchObject({ status: 'COMPLETED', done: true, matchState: 'SCORED' });
  });

  it('flags integrity issues (contradiction, pasted boilerplate, implausibly fast answers) and penalises the score', async () => {
    t = await buildTestApp({ features: [createInterviewFeature()] });
    const clean = seed(t, { matchId: 'm-clean', token: 'tok-clean-0001' });
    const dirty = seed(t, { matchId: 'm-dirty', token: 'tok-dirty-0001' });
    const cleanRun = await runInterview(t, clean.token, strongScript());

    const base = strongScript();
    let n = 0;
    const dirtyAnswer = (q: string) => {
      n++;
      if (n === 1) return `${base(q)} Overall I have 6 years of experience with Kafka in production.`;
      if (n === 3) return `${base(q)} To be honest I have never used Kafka myself.`;
      if (n === 5) return `Certainly! ${base(q)} In conclusion, this approach is best.`;
      return base(q);
    };
    const dirtyRun = await runInterview(t, dirty.token, dirtyAnswer, (turn) => {
      // turn 7: a long answer arrives 3s after the question (tracked latency)
      if (turn === 7) t.ctx.advanceTime(3000);
    });
    const types = (dirtyRun.score.integrityFlags as Array<{ type: string }>).map((f) => f.type);
    expect(types).toEqual(expect.arrayContaining(['CONTRADICTION', 'PASTE_LIKE', 'FAST_ANSWER']));
    expect(dirtyRun.score.redFlags.some((f: string) => /never used kafka/i.test(f))).toBe(true);
    expect(dirtyRun.score.breakdown.integrityPenalty).toBeGreaterThanOrEqual(20);
    expect(dirtyRun.score.breakdown.integrityPenalty).toBeLessThanOrEqual(25);
    expect(dirtyRun.score.caliberScore).toBeLessThan(cleanRun.score.caliberScore - 15);
  });
});

describe('interview scoring calibration', () => {
  it('drops unverifiable evidence, caps unsupported dimensions, clamps and applies the integrity penalty', () => {
    const history: TurnRecord[] = [
      { turn: 1, topicId: 't', kind: 'TECHNICAL', skill: 'Kafka', difficulty: 1, intent: 'OPEN', question: 'q', answer: 'I designed the Kafka outbox and cut lag by 70%.', latencyMs: null, features: null, assessment: null },
    ];
    const res = calibrateScore(
      {
        dimensions: { technicalDepth: 140, problemSolving: 90, communication: 50, roleFit: -5 },
        strengths: [],
        redFlags: [],
        evidence: [
          { dimension: 'technicalDepth', quote: 'designed the Kafka outbox', turn: 1 },
          { dimension: 'problemSolving', quote: 'I invented Kafka', turn: 1 },
        ],
        summary: '',
      },
      history,
      [{ type: 'CONTRADICTION', severity: 'HIGH', turn: 1, detail: 'x' }],
    );
    expect(res.breakdown.technicalDepth).toBe(100);
    expect(res.breakdown.problemSolving).toBe(60);
    expect(res.breakdown.roleFit).toBe(0);
    expect(res.breakdown.cappedDimensions).toEqual(['problemSolving']);
    expect(res.breakdown.unverifiedEvidenceDropped).toBe(1);
    expect(res.evidence).toHaveLength(1);
    // 0.35*100 + 0.25*60 + 0.2*50 + 0.2*0 = 60 ; -10 HIGH flag
    expect(res.caliberScore).toBe(50);
  });
});
