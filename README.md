# Agentic Talent Sourcing, Screening & Conversational Interview Platform

A stateful, multi-agent recruiting platform: six LLM agents take a raw job description all the way to a hiring
decision. The stages are batch sourcing, PII-blind matching, personalised outreach, slot booking, an adaptive chat
interview and an executive client brief. Two human-in-the-loop gates sit along the way, and every agent run is
traced.

- **Backend** `apps/api`: Node 20, TypeScript, Fastify, Zod, Prisma + PostgreSQL/pgvector, BullMQ + Redis
- **Frontend** `apps/web`: Next.js 15 App Router, Tailwind, shadcn/ui (Recruiter Command Center + Candidate Experience Simulator)
- **Primitives** `packages/shared`: `BaseAgent`, `ToolRegistry`, `LLMProvider` (Anthropic / OpenAI / deterministic mock),
  `QueuePrimitive` (BullMQ + memory), `EventBus`, `StateMachine`, `PIIRedactor`, `AuditLogger`, Zod helpers
- **Runs without infrastructure**: `DATA_DRIVER=memory QUEUE_DRIVER=memory MOCK_LLM_MODE=true` runs the whole
  pipeline in one process, auto-seeded with demo data.

---

## Architecture

```mermaid
flowchart LR
  subgraph web["apps/web (Next.js 15)"]
    CC["Recruiter & Client<br/>Command Center"]
    CX["Candidate Experience<br/>Simulator"]
  end
  subgraph api["apps/api (Fastify)"]
    CORE["core/<br/>container · server · workers<br/>observability · seed"]
    subgraph features["features/* (isolated nests)"]
      ON[onboarding]
      SO[sourcing]
      MA[matching]
      OU[outreach]
      IN[interview]
      CF[client-feedback]
    end
  end
  SH["packages/shared<br/>BaseAgent · LLMProvider · QueuePrimitive<br/>EventBus · StateMachine · PIIRedactor · AuditLogger"]
  PG[("PostgreSQL + pgvector")]
  RD[("Redis / BullMQ")]
  LLM{{"Anthropic / OpenAI / Mock"}}

  CC -- "HTTP /api" --> CORE
  CX -- "HTTP /api" --> CORE
  CORE --> features
  features --> SH
  features -- "Prisma (scoped repos)" --> PG
  SH -- "queues + events" --> RD
  SH --> LLM
```

### Feature boundaries

Features **never import each other**. They integrate only through persisted state and domain events/queues.
`test/architecture.test.ts` enforces these rules on every `npm test`:

```mermaid
flowchart TB
  subgraph allowed["Allowed imports"]
    F1["features/X/**"] --> C["core/contracts.ts<br/>(types, enums, events, queue names)"]
    F1 --> S["@platform/shared"]
    F1 --> OWN["features/X/** (own files)"]
    ROOT["core/server.ts · workers.ts · container.ts · test/**"] --> IDX["features/*/index.ts"]
  end
  subgraph forbidden["Forbidden (fails the architecture test)"]
    FX["features/matching"] -. ✗ .-> FY["features/sourcing"]
    SHX["packages/shared"] -. ✗ .-> APPS["apps/*"]
    WEB["apps/web"] -. ✗ .-> APISRC["apps/api source"]
    FZ["features/X"] -. ✗ .-> CI["core internals (server, container…)"]
  end
```

Each nest has the same layout: `domain/` (feature-local DTOs and adapters re-declared from shared rows), `agent/`,
`workers/`, `repository/` (a Prisma implementation and an in-memory implementation behind one interface) and `api/`.
When two features need the same DTO (for example a candidate profile or job criteria), each declares its own copy
in its `domain/` folder.

---

## The 6-agent pipeline

| # | Agent | Feature | Trigger | Does | Output |
|---|---|---|---|---|---|
| 1 | `OnboardingAgent` | onboarding | `POST /jobs` | Structured tool call decomposes the JD: boolean queries, target titles, must/nice-to-have skills, min years, location/remote rule, weighted rubric, summary; then embeds it (1536-d) | Job `ACTIVE_SOURCING`, `JOB_ONBOARDED` |
| 2 | `ScreeningSourcingAgent` | sourcing | cron (`SOURCING_CRON_EVERY_MS`), batch threshold (`SOURCING_BATCH_THRESHOLD` onboarded jobs), manual "Run Batch Now" | Query plan per job, searches the `RecruitmentSourceAdapter`s (LinkedIn / GitHub / Open-Web simulators over a 25-profile talent pool, plus an optional live web/API hook), screens, dedupes | `SourcedCandidate` rows tagged with `batchId` and provenance, `SOURCING_BATCH_COMPLETED` |
| 3 | `MatchingAgent` | matching | `SOURCING_BATCH_COMPLETED` | **PII redaction first**, then a hybrid score: vector similarity, hard constraints and LLM rubric evaluation with verified verbatim evidence. Verdict `STRONG_MATCH / BORDERLINE / REJECT` with fairness audit notes | `PENDING_HITL_APPROVAL` (HITL gate 1) |
| 4 | `ReachoutAgent` | outreach | `OUTREACH_APPROVED`, `CANDIDATE_REPLIED` | 4A: personalised email in the Candidate Inbox. 4B: classifies replies (`POSITIVE_ACK / DECLINE / QUESTION`), sends a time-bound `/schedule/:token` link, books the slot | `OUTREACH_SENT → ACKNOWLEDGED → SLOT_SELECTED` |
| 5 | `LiveInterviewAgent` | interview | candidate opens `/interview/:token` | Adaptive 6–8 turn chat: probes vague answers, steps up on strong ones, targets must-haves and matcher gaps, tracks integrity signals; calibrated **Caliber Score** (0–100) over Technical Depth, Problem Solving, Communication and Role Fit | `SCORED`, `INTERVIEW_SCORED` |
| 6 | `ClientFeedbackAgent` | client-feedback | `INTERVIEW_SCORED` | Executive Client Brief: blind match score, caliber score, verified transcript highlights, risks, recommendation (`ADVANCE_TO_FINAL / HOLD / DO_NOT_ADVANCE`), audit trail | Client portal, `CLIENT_NOTIFIED` (after HITL gate 2), then `HIRED / REJECTED` |

The interview runs through an `InterviewModalityAdapter` (chat today; voice and WebRTC video adapters are stubbed)
so other modalities can plug in later.

### State machines

```mermaid
stateDiagram-v2
  direction LR
  state "Job" as J {
    [*] --> DRAFT
    DRAFT --> ACTIVE_SOURCING: OnboardingAgent
    ACTIVE_SOURCING --> PAUSED
    PAUSED --> ACTIVE_SOURCING
    ACTIVE_SOURCING --> CLOSED
    PAUSED --> CLOSED
  }
```

```mermaid
stateDiagram-v2
  direction LR
  [*] --> SOURCED: sourcing batch
  SOURCED --> MATCHED: MatchingAgent
  SOURCED --> REJECTED: hard constraint fail
  MATCHED --> PENDING_HITL_APPROVAL
  MATCHED --> REJECTED: below threshold
  PENDING_HITL_APPROVAL --> OUTREACH_SENT: HITL gate 1 approve + email sent
  PENDING_HITL_APPROVAL --> REJECTED: recruiter reject
  OUTREACH_SENT --> ACKNOWLEDGED: POSITIVE_ACK
  OUTREACH_SENT --> REJECTED: DECLINE
  ACKNOWLEDGED --> SLOT_SELECTED: slot booked
  ACKNOWLEDGED --> REJECTED: DECLINE
  SLOT_SELECTED --> INTERVIEW_IN_PROGRESS: /start
  INTERVIEW_IN_PROGRESS --> SCORED: caliber score
  SCORED --> CLIENT_NOTIFIED: brief delivered (HITL gate 2)
  SCORED --> REJECTED
  CLIENT_NOTIFIED --> HIRED: client decision
  CLIENT_NOTIFIED --> REJECTED: client decision
```

Every transition belongs to exactly one feature (see [docs/CONTRACTS.md](docs/CONTRACTS.md) §4) and is applied as a
compare-and-set (`UPDATE … WHERE state = from`) through a `StateMachine` built from the shared transition table.

### Events and queues

| Event | Payload | Publisher → consumer | Queue job id (idempotency key) |
|---|---|---|---|
| `JOB_ONBOARDED` | `{jobId}` | onboarding → sourcing (threshold counter) | – |
| `SOURCING_BATCH_COMPLETED` | `{batchId, jobIds, sourcedCandidateIds}` | sourcing → matching | `source:{batchId}`, `match:{jobId}:{candidateId}` |
| `MATCH_PENDING_APPROVAL` | `{matchId, jobId, candidateId}` | matching → UI / audit | – |
| `OUTREACH_APPROVED` | `{matchId}` | matching (approve route) → outreach | `outreach:{matchId}:initial` |
| `CANDIDATE_REPLIED` | `{threadId, messageId}` | outreach route → outreach worker | `reply:{messageId}`, `slotlink:{matchId}` |
| `INTERVIEW_SLOT_SELECTED` | `{matchId, slotId, interviewToken}` | outreach → interview | – |
| `INTERVIEW_SCORED` | `{matchId, sessionId}` | interview → client-feedback | `report:{matchId}` |
| `CLIENT_REPORT_DELIVERED` | `{matchId, reportId}` | client-feedback → UI / audit | – |

Queues: `onboarding`, `sourcing` (plus the repeatable `sourcing-cron`), `matching`, `outreach`, `interview`,
`client-feedback`, and the internal `domain-events` queue that carries the EventBus.

---

## Guardrails

### HITL gates
- **Gate 1 (before any contact):** matched candidates wait in `PENDING_HITL_APPROVAL`. The recruiter reviews the
  blind evidence in `/approvals`: redacted profile, rubric scores, verified quotes, hard constraints and the fairness
  audit. They then approve (`POST /matches/:id/approve`) or reject with a reason, and the decision is audit-logged.
  Approving records the decision only; the state moves to `OUTREACH_SENT` once the email is actually sent.
- **Gate 2 (before the client sees a brief):** when enabled (`HITL_GATE2_ENABLED`, toggle in `/reports` →
  `PUT /settings/hitl`), each brief waits in `PENDING_SIGNOFF` until a recruiter signs off. When disabled, briefs are
  delivered immediately.

### Bias and PII
`PIIRedactor` strips names, emails, phones, URLs/photos, pronouns, age/DOB and addresses before any embedding or LLM
call. Matching also withholds institution names and graduation years, which act as prestige and age proxies. The
LLM-input hash, redaction summary and proxy warnings are stored in `fairnessNotes`. Match views stay blind in the
UI, and a test spies on the LLM provider to prove that no PII reaches it.

### Observability
Every agent run writes an `AgentRun` row: `agent_name, feature_name, batch_id, job_id, candidate_id, match_id,
tool_calls_json, tokens_used, latency_ms, status, error, model, input, output`. You can inspect runs with
`GET /api/agent-runs?jobId=&candidateId=&batchId=&matchId=` and in the **Agent Execution Trace Drawer** in the UI.
State changes and human decisions go to `AuditLog` (`GET /api/audit-logs?entityId=`), and each client report
embeds its full audit trail. `GET /api/pipeline/summary` returns counts per state.

### Idempotency
- Deterministic queue job ids (table above) work in both the BullMQ driver and the memory driver.
- Outbound messages have unique idempotency keys (`initial`, `slotlink`, `confirmation`, …).
- Every state change is a compare-and-set.

As a result, re-running a batch, replaying an event, double-clicking approve or sending a duplicate reply webhook
never emails a candidate twice and never creates a second match or report. `test/outreach-state-machine.test.ts`
and `test/batch-sourcing-matching.test.ts` cover these cases.

---

## Running it

### Option A: Docker Compose (Postgres + pgvector, Redis, API, Web)

```bash
cp .env.example .env            # optional: set MOCK_LLM_MODE=false + ANTHROPIC_API_KEY for real LLM calls
docker compose up --build
```

On start, the API container runs `prisma db push` (pgvector is enabled by `infra/postgres/init.sql` and the schema),
then the idempotent seed (`SEED_ON_START=true`), then the API with BullMQ workers in-process. Open
http://localhost:3000; the API is at http://localhost:4000/api.

### Option B: no Docker (everything in memory)

```bash
npm install
# terminal 1 - API on :4000, auto-seeds the demo and prints the demo links/tokens
DATA_DRIVER=memory QUEUE_DRIVER=memory MOCK_LLM_MODE=true npm run dev:api
# terminal 2 - web on :3000
npm run dev:web
```

(On Windows PowerShell, set the env vars first: `$env:DATA_DRIVER='memory'; $env:QUEUE_DRIVER='memory'; $env:MOCK_LLM_MODE='true'`.)
Memory mode starts empty on every boot, so `SEED_ON_BOOT` defaults to true and seeds the same demo data through the
real pipeline.

### Seeding Postgres

```bash
npm run db:push        # sync the Prisma schema
npm run seed           # idempotent; `npm run seed -- --force` seeds another round
```

The seed (`apps/api/src/core/seed/seed-platform.ts`) goes through the public API and event bus, not hand-written
rows. It creates:
- **3 active jobs** (Senior Backend Engineer at Acme Payments, Machine Learning Engineer at Lumen Health, Frontend
  Engineer at Northwind Commerce), each onboarded by the OnboardingAgent with real criteria, rubric and embedding.
  The third `JOB_ONBOARDED` trips the batch threshold.
- **a THRESHOLD sourcing batch** over the **25-profile talent pool** in the sourcing simulators
  (`features/sourcing/domain/talent-pool.fixture.ts`), followed by blind matching with about 10 candidates left
  awaiting HITL approval.
- **mid-pipeline candidates**, one per stage:
  - `OUTREACH_SENT`: an inbox thread waiting for a reply
  - `ACKNOWLEDGED`: a live `/schedule/:token` link
  - `SLOT_SELECTED`: a live `/interview/:token`
  - `SCORED`: a completed interview with a client brief awaiting gate 2 sign-off

The seed prints the tokens and URLs when it finishes.

### Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `DATA_DRIVER` | `prisma` if `DATABASE_URL` is set, else `memory` | Repository implementation |
| `DATABASE_URL` | – | PostgreSQL (with pgvector) |
| `QUEUE_DRIVER` | `memory` | `bullmq` (Redis) or in-process `memory` |
| `REDIS_URL` | `redis://localhost:6379` | BullMQ connection |
| `RUN_WORKERS` | `true` | Run feature workers inside the API process (always on for memory queues) |
| `MOCK_LLM_MODE` | `true` | Deterministic `MockLLMProvider` (no keys, no network) |
| `LLM_PROVIDER` | `anthropic` | `anthropic` or `openai` when mock mode is off |
| `ANTHROPIC_API_KEY` / `ANTHROPIC_MODEL` | – / `claude-sonnet-5-5` | Real Anthropic calls |
| `OPENAI_API_KEY` / `OPENAI_MODEL` | – / `gpt-4o-mini` | Real OpenAI calls |
| `SOURCING_CRON_EVERY_MS` | `300000` | Repeatable sourcing cron |
| `SOURCING_BATCH_THRESHOLD` | `3` | `JOB_ONBOARDED` events that trigger a batch |
| `SOURCING_LIVE_WEB_ENABLED` / `_ENDPOINT` / `_API_KEY` | `false` | Optional live web/API sourcing adapter (`POST {query, keywords…}` → `{profiles}`) |
| `SCHEDULE_LINK_TTL_HOURS` | `72` | Slot-link expiry |
| `HITL_GATE2_ENABLED` | `true` | Default for the gate 2 toggle (the UI setting overrides it) |
| `SEED_ON_BOOT` | `true` in memory mode | Seed the demo when the API starts |
| `API_PORT` / `API_HOST` / `CORS_ORIGINS` | `4000` / `0.0.0.0` / `WEB_BASE_URL` | HTTP |
| `WEB_BASE_URL` | `http://localhost:3000` | Used to build links in emails |
| `NEXT_PUBLIC_API_URL` | `http://localhost:4000/api` | Where the browser reaches the API (`/api` is appended if missing) |

### Real LLM mode

Set `MOCK_LLM_MODE=false`, `LLM_PROVIDER=anthropic` and `ANTHROPIC_API_KEY=…` (default model `claude-sonnet-5-5`;
override it with `ANTHROPIC_MODEL`). OpenAI works the same way through `LLM_PROVIDER=openai`. Every agent uses forced
structured tool calls validated by Zod. Deterministic guardrails sit around the model:
- rubric evidence must be a verbatim substring of the redacted profile
- the turn budget and difficulty are clamped
- unsupported interview scores are capped
- integrity penalties are always applied

These guardrails keep the output safe when the model misbehaves. If a provider is unavailable, the API logs the
reason and falls back to the mock.

---

## Demo walkthrough

1. **Dashboard** (`/`): pipeline counts by state, recent agent runs, and **Run Batch Sourcing Now**.
2. **Onboard a job** (`/jobs/new` → `/jobs/:id`): paste a JD and watch the OnboardingAgent's boolean queries,
   skills, weighted rubric and embedding. Pause, resume or close the job with the state controls.
3. **Sourcing** (`/sourcing`, `/sourcing/:id`): batches by trigger (CRON / THRESHOLD / MANUAL), each staged profile
   with its provenance (adapter, query, source URL, confidence).
4. **HITL gate 1** (`/approvals`): blind review of the redacted profile with cited quotes highlighted, rubric bars,
   hard constraints and the fairness audit. Click **Approve for Outreach**.
5. **Candidate inbox** (`/candidate/inbox`): the personalised email arrives. Click **Simulate reply → Positive**
   (or type a reply) and the ReachoutAgent classifies it and sends the slot link.
6. **Slot picker** (`/schedule/:token`): pick a time (with an expiry countdown; expired links show 410). You get the
   interview link.
7. **Interview room** (`/interview/:token`): a 6–8 turn adaptive chat with a *Turn x / N* counter.
8. **Reports** (`/reports`, `/reports/:id`): the caliber gauge, dimension bars, risks, verified transcript highlights
   and the audit trail across all agents. **Sign off & deliver** (gate 2), then record **Hired / Rejected**. Toggle
   gate 2 on the reports page.
9. Open the **trace drawer** anywhere to see each agent run's tool calls, tokens, latency and status.

---

## Testing

```bash
npm test               # all workspaces (Vitest, infra-free: memory data + memory queues + mock LLM)
npm run typecheck      # tsc across shared, api, web
npm run smoke          # boots a memory-mode API and walks the whole happy path over real HTTP
SMOKE_API_URL=http://localhost:4000/api SMOKE_WEB_URL=http://localhost:3000 npm run smoke   # against running servers, incl. web routes
```

Cross-feature suites in `apps/api/test/` (each drives several features through `buildTestApp()` + HTTP inject + events):

| Suite | Covers |
|---|---|
| `architecture.test.ts` | No sibling-feature imports, shared imports no apps, only the composition root imports feature indexes, web never imports API source, plus a self-test of the detector |
| `batch-sourcing-matching.test.ts` | Cron, threshold and manual batches; batch provenance; LLM-input PII spy; verdicts, evidence and fairness; idempotent replays and re-sourcing |
| `outreach-state-machine.test.ts` | `OUTREACH_SENT → ACKNOWLEDGED → SLOT_SELECTED`; duplicate approve and replayed events never double-email; DECLINE/QUESTION; schedule 404/410/409 |
| `interview-client-report.test.ts` | Adaptive multi-turn interview (probe / step-up); a strong candidate scores 85–92 and a weak one ≤30; brief with gate 2 on and off; decisions |
| `full-pipeline.e2e.test.ts` | `POST /jobs` → … → `HIRED`, visiting every state in order with all six agents traced; the demo seed |

Each feature also has its own unit and API tests next to its code.

---

## Project tree

```text
.
├── docker-compose.yml            postgres(pgvector) · redis · api · web
├── .env.example
├── docs/CONTRACTS.md             cross-feature contracts (events, queues, ownership, API, scales)
├── scripts/smoke.ts              live HTTP smoke test
├── infra/postgres/init.sql       CREATE EXTENSION vector
├── packages/shared/src           domain-agnostic primitives
│   ├── agent.ts tools.ts         BaseAgent, ToolRegistry, defineTool
│   ├── llm/                      LLMProvider, Anthropic/OpenAI/Mock providers, embed + cosine
│   ├── queue/                    QueuePrimitive: BullMQ + memory drivers (jobId dedupe, repeat)
│   ├── event-bus.ts state-machine.ts pii-redactor.ts logging.ts zod.ts errors.ts ids.ts
├── apps/api
│   ├── prisma/schema.prisma      Job, SourcingBatch, SourcedCandidate, JobMatch, OutreachThread/Message,
│   │                             InterviewSlot/Session/Message, ClientReport, AgentRun, AuditLog, AppSetting
│   ├── prisma/seed.ts            npm run seed
│   ├── src/core/                 contracts · config · container · server · workers · observability/ · seed/
│   ├── src/features/
│   │   ├── onboarding/           OnboardingAgent       {domain,agent,workers,repository,api}
│   │   ├── sourcing/             ScreeningSourcingAgent + RecruitmentSourceAdapters + 25-profile pool
│   │   ├── matching/             MatchingAgent + redaction, constraints, fairness, HITL gate 1
│   │   ├── outreach/             ReachoutAgent + inbox simulator, slot links, booking
│   │   ├── interview/            LiveInterviewAgent + planner, analysis, calibrated scoring, modality adapters
│   │   └── client-feedback/      ClientFeedbackAgent + policy, HITL gate 2, audit trail
│   └── test/                     the cross-feature suites + helpers
└── apps/web
    ├── app/(command)/            dashboard, jobs, sourcing, approvals, reports
    ├── app/(candidate)/          candidate/inbox, schedule/[token], interview/[token]
    ├── components/               shadcn/ui, trace drawer, data viz
    └── lib/                      typed API client (lib/api.ts, lib/types.ts), react-query hooks
```
