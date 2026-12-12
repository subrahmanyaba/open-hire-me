/**
 * Demo fixtures shared by the seed, the live smoke test and the cross-feature Vitest suites:
 * three realistic job descriptions and a deterministic "strong candidate" answer script for the chat interview.
 * (The 25-profile talent pool lives with the sourcing feature's simulator adapters.)
 */

export interface DemoJobInput {
  title: string;
  client: string;
  rawDescription: string;
  constraints: { location: string; remote: 'REMOTE' | 'HYBRID' | 'ONSITE'; minYears?: number; salaryRange?: string };
  createdBy?: string;
}

/** Demo users (docs/CONTRACTS.md section 13.1) - seeded by the demo seed only; see demo-users.ts. */
export const DEMO_ADMIN = 'admin@demo.test';
export const DEMO_RECRUITER = 'recruiter@demo.test';
export const DEMO_CLIENT = 'client@demo.test';
export const DEFAULT_DEMO_USER_PASSWORD = 'demo-pass-2026';

export const DEMO_JOBS: DemoJobInput[] = [
  {
    title: 'Senior Backend Engineer',
    client: 'Acme Payments',
    rawDescription: `Acme Payments is building real-time payment rails used by 2,000+ merchants.
We are hiring a Senior Backend Engineer to design and scale our ledger and settlement services.

Requirements:
- 5+ years of professional backend engineering experience
- Strong Node.js and TypeScript skills
- Deep PostgreSQL experience (schema design, query tuning, partitioning)
- Experience designing event-driven, distributed systems

Nice to have:
- Kafka or another event streaming platform
- Redis, Docker and Kubernetes
- Payments or fintech domain experience

Remote-first (Europe / Americas time zones). You will own services end to end, from design docs to on-call.`,
    constraints: { location: 'Remote (Europe / Americas)', remote: 'REMOTE', minYears: 5, salaryRange: 'USD 160k-190k' },
    createdBy: DEMO_RECRUITER,
  },
  {
    title: 'Machine Learning Engineer',
    client: 'Lumen Health',
    rawDescription: `Join Lumen Health as a Machine Learning Engineer on our clinical NLP team.
You will train, evaluate and deploy models that summarize medical notes for 400 hospitals.

What you'll need:
- 3+ years building production ML systems in Python
- Hands-on PyTorch and experience with LLMs (fine-tuning, RAG pipelines, evaluation)
- Experience shipping models behind APIs with Docker

Bonus: MLOps tooling (MLflow, Airflow), Kubernetes, GCP, healthcare data privacy.
Remote-first: anywhere between UTC-8 and UTC+4, with a quarterly week together in London.`,
    constraints: { location: 'Remote (UTC-8 to UTC+4)', remote: 'REMOTE', minYears: 3, salaryRange: 'USD 150k-180k' },
    createdBy: DEMO_RECRUITER,
  },
  {
    title: 'Frontend Engineer',
    client: 'Northwind Commerce',
    rawDescription: `Northwind Commerce is rebuilding its storefront and merchant dashboard.
We are looking for a Frontend Engineer who cares about performance and accessibility.

Requirements:
- 3+ years of professional frontend experience
- Strong React and Next.js (App Router, server components)
- TypeScript everywhere
- Experience with design systems and accessibility (WCAG)

Nice to have: Tailwind CSS, GraphQL, testing with Playwright/Vitest, Core Web Vitals tuning.
Remote within North America.`,
    constraints: { location: 'Remote (North America)', remote: 'REMOTE', minYears: 3, salaryRange: 'USD 130k-155k' },
    createdBy: DEMO_RECRUITER,
  },
];

/** A fourth JD used by the smoke test / e2e suites to exercise POST /jobs on a fresh job. */
export const EXTRA_JOB: DemoJobInput = {
  title: 'Staff Platform Engineer',
  client: 'Orbit Logistics',
  rawDescription: `Orbit Logistics moves 1M parcels a day and needs a Staff Platform Engineer for its routing platform.

Requirements:
- 7+ years of backend/platform engineering
- Node.js, TypeScript and PostgreSQL in production
- Kubernetes and Docker; you have run services at scale

Nice to have: Kafka, Terraform, AWS, Redis.
Fully remote, US time zones.`,
  constraints: { location: 'Remote (US)', remote: 'REMOTE', minYears: 5 },
  createdBy: DEMO_RECRUITER,
};

// ---------------------------------------------------------------------------
// Strong-candidate interview script
// ---------------------------------------------------------------------------

const TECH_TEMPLATES: Array<(skill: string) => string> = [
  (s) =>
    `At my last company I led the migration of our order service to ${s}. I designed the rollout package by package because a big-bang switch would have frozen feature work for weeks. We measured a 38% drop in production incidents over 6 months, and p99 latency fell from 240ms to 90ms after I profiled the hot path and moved serialization off the request thread.`,
  (s) =>
    `With ${s} I built the ingestion pipeline that handles 4,500 requests per second at peak. First I benchmarked three designs with k6, then I chose a queue-based approach with Redis because it isolated slow consumers. As a result we cut timeouts by 70%, and I wrote the runbook plus Grafana dashboards so on-call could see consumer lag within 2 minutes.`,
  (s) =>
    `If ${s} became the bottleneck at 10x traffic I would first measure where time goes with tracing in OpenTelemetry, then fix the biggest contributor. On a previous project the root cause was N+1 queries against PostgreSQL, so I batched them and added a covering index; median latency dropped from 180ms to 35ms and we avoided a 60k dollar hardware upgrade. The trade-off was more complex caching, which I documented in an ADR.`,
  (s) =>
    `For a new ${s} service I would model the domain explicitly, validate every boundary, and make writes idempotent with request keys because retries are inevitable. I used this design on our ledger: 0 reconciliation errors in 14 months while processing 2 million events a day, and onboarding time for new engineers fell from 3 weeks to 8 days because the contracts documented the flows.`,
  (s) =>
    `Testing ${s} code well was a big part of my previous role. I wrote contract tests in Vitest and a nightly load suite, which caught 11 regressions before release in one quarter. I decided to run them in GitHub Actions on every merge instead of weekly because the feedback loop mattered more than the 4 extra CI minutes, and our change-failure rate dropped from 12% to 3%.`,
  (s) =>
    `The hardest ${s} bug I fixed was a memory leak that crashed pods every 36 hours. I took heap snapshots under Docker, compared them, and found an unbounded cache keyed by request id. I replaced it with an LRU capped at 50k entries and added a Prometheus alert on heap growth; the crashes stopped completely and memory per pod went from 1.8 GB to 600 MB.`,
  (s) =>
    `When I evaluate ${s} trade-offs I write a short design doc with measured numbers. For our search feature I compared two approaches on a 5 GB sample: the simpler one was 15% slower but halved operational cost, so we shipped it and set a benchmark gate in CI. Eight months later it still met the 200ms budget while traffic grew 3x.`,
  (s) =>
    `I also mentored two engineers on ${s}. I paired with them on a real migration, reviewed every PR within 24 hours, and wrote a 10-page internal guide with examples. Within a quarter both owned components on their own, and the guide is still the onboarding default because it explains why each convention exists, not just what it is.`,
];

const BEHAVIORAL_TEMPLATES: string[] = [
  `I owned a production incident where a bad deploy duplicated 1,200 refunds. First I paused the consumers, then I wrote a reconciliation script to identify the duplicates within 40 minutes, and we reversed them before settlement. Afterwards I led the postmortem, added idempotency keys and a canary stage to the pipeline, and we have had 0 duplicate refunds in the 18 months since.`,
  `My lead wanted to adopt a new framework for every service and I disagreed because our clients only needed 4 aggregate endpoints. I wrote a one-page comparison with measured latency from a prototype: the new layer added 60ms per call. We agreed on a simpler design, I documented the decision in an ADR, and six months later we were still under our 200ms budget.`,
  `I want this role because the team is solving exactly the problems I enjoy: reliability at scale with a small, senior group. In my first 90 days I would map the critical flows, add SLOs with dashboards for the top 5 endpoints, and ship one measurable reliability improvement, because early wins build trust and I would target a 30% reduction in on-call pages.`,
  `When I mentor engineers I pair on real tickets instead of lecturing, because people learn faster with context. I set up a weekly design review where juniors present trade-offs; within 2 quarters three of them led features end to end, and our review turnaround dropped from 3 days to under 1 day as a result.`,
];

const BEHAVIORAL_RE = /(incident|disagree|conflict|90 days|why (?:this|do you)|motivat|mentor|team|stakeholder|mistake|proud|challenge you faced)/i;

/**
 * Returns a detailed, quantified answer for an interviewer question. Deterministic and varied per call (no two
 * answers are near-duplicates), which the interview feature scores as a strong candidate (~85-92 caliber).
 */
export function strongAnswerScript(skills: string[]) {
  let tech = 0;
  let soft = 0;
  const used = new Set<string>();
  return (question: string): string => {
    const q = question.toLowerCase();
    if (BEHAVIORAL_RE.test(q) && !skills.some((s) => q.includes(s.toLowerCase()))) {
      return BEHAVIORAL_TEMPLATES[soft++ % BEHAVIORAL_TEMPLATES.length]!;
    }
    const mentioned = skills.find((s) => q.includes(s.toLowerCase()));
    const skill = mentioned ?? skills.find((s) => !used.has(s)) ?? skills[tech % Math.max(1, skills.length)] ?? 'the platform';
    used.add(skill);
    const others = skills.filter((x) => x !== skill);
    const breadth = others.length ? ` Day to day that work also relied on ${others.join(', ')}.` : '';
    return TECH_TEMPLATES[tech++ % TECH_TEMPLATES.length]!(skill) + breadth;
  };
}

/** Short, hedging answers - scored as a weak candidate. */
export function weakAnswerScript() {
  const answers = [
    'I think I used it a bit, it was fine.',
    'Not sure, maybe some stuff like that.',
    'I guess it depends, kind of.',
    'Basically I did things like that, etc.',
    'Probably, I would google it.',
    'Hmm, not sure really.',
    'Some things, I think it was ok.',
    'Maybe, I guess so.',
  ];
  let i = 0;
  return () => answers[i++ % answers.length]!;
}
