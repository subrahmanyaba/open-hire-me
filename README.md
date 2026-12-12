# Agentic Talent Sourcing, Screening & Conversational Interview Platform

A multi-agent recruiting platform. Six LLM agents take a raw job description all the way to a hiring decision:
they decompose the JD, source candidates in batches, score them blind (PII removed), write personalised outreach,
book an interview slot, run an adaptive chat interview, and write an executive brief for the client. A recruiter
approves at two checkpoints, and every agent run is traced. It runs on a laptop with **no Docker, no database and no
API keys** (in-memory mode with a deterministic mock LLM), and the same code runs on Postgres + pgvector, Redis/BullMQ
and Claude through a production-style LLM gateway.

> The original brief is in [`plan.md`](plan.md). Cross-feature contracts (events, queues, ownership, API shapes) are
> in [`docs/CONTRACTS.md`](docs/CONTRACTS.md).

**Contents:** [How it works](#how-it-works-in-plain-english) ·
[Quick start](#quick-start-no-docker-2-commands) · [5-minute demo](#guided-5-minute-demo) ·
[Docker & real LLM](#full-setup-docker-compose-real-llm-env-reference) · [System architecture](#system-architecture) ·
[Code architecture](#code-architecture) · [The agents](#the-six-agents) ·
[Reliability & safety](#reliability-safety--observability) · [Security model](#security-model) · [Decisions & trade-offs](#architecture-decisions--trade-offs) ·
[Testing](#testing) · [MCP](#drive-it-from-claude-mcp) · [Status & roadmap](#project-status)

---

## How it works in plain English

Picture a small recruiting agency with **six AI teammates** standing along a **conveyor belt**. A **candidate folder**
moves down the belt, and each teammate does one job before passing it on:

1. **The intake specialist** (OnboardingAgent) reads the client's job description and turns it into a checklist:
   must-have skills, years of experience, location rules, a weighted scoring rubric and search queries.
2. **The sourcer** (ScreeningSourcingAgent) runs those searches over talent pools (simulated LinkedIn, GitHub and
   open-web sources here), removes duplicates and obvious non-fits, and drops a folder for every promising person on
   the belt. It works in **batches**: on a timer, when enough new jobs pile up, or when a recruiter presses a button.
3. **The screener** (MatchingAgent) first **blacks out** everything that could bias a decision (name, email, photo,
   pronouns, age, address, school names, graduation years), then scores the person against the rubric. Every claim
   must quote the profile word for word, or it is thrown out.
4. 🧍 **Checkpoint 1 (a human recruiter)** reviews the blind folder and decides: *contact this person, or not?* Nobody
   is ever contacted without this approval.
5. **The outreach coordinator** (ReachoutAgent) writes a personalised email, reads the candidate's reply (interested,
   not interested, or a question), answers questions and sends a link to pick an interview time.
6. **The interviewer** (LiveInterviewAgent) runs a 6-8 question chat interview that adapts as it goes: it digs
   deeper on vague answers, raises the difficulty on strong ones and targets the gaps the screener found. It then
   produces a 0-100 **Caliber Score**.
7. **The account manager** (ClientFeedbackAgent) writes a one-page brief for the client: scores, verified quotes from
   the interview, risks and a recommendation, with a full audit trail.
8. 🧍 **Checkpoint 2 (a human recruiter)** signs off the brief before the client sees it (this gate can be switched
   off). The client then records *Hired* or *Rejected*.

Two rules make this reliable. Teammates **never talk to each other directly**: they only read the folder (the
database) and ring a bell (a domain event) when they are done. And every move of the folder is **written down**: who
did what, with which model, how many tokens, how long it took, and why.

---

## Quick start (no Docker, 2 commands)

Requirements: **Node.js 20+** and npm (`.env` files are loaded with `process.loadEnvFile`, Node 20.12+; on older 20.x
use inline variables). Nothing else: no database, Redis or API key.

```bash
npm install
npm run dev
```

The commands are the same on Windows (PowerShell), macOS and Linux. `npm run dev` starts:

- the **API** on http://localhost:4000/api, in memory mode with in-process queues and a deterministic mock LLM. It
  seeds demo data through the real six-agent pipeline on every boot (about 5-10 s);
- the **web app** on http://localhost:3000. Open this one. The first page load compiles for a few seconds, then
  you land on the **sign-in page**.

Every staff page needs a login (JWT, see [Security model](#security-model)). The demo seed creates three accounts,
all with the password `demo-pass-2026` (`DEMO_USER_PASSWORD`). In development the sign-in page lists them with a
one-click **Fill** button (`NEXT_PUBLIC_DEMO_MODE=true`):

| Account | Role | Can do |
|---|---|---|
| `recruiter@demo.test` | recruiter | The whole pipeline: jobs, sourcing, approvals, candidate simulator, sign-off, traces |
| `client@demo.test` | client | Read-only view of **Acme Payments** jobs and their delivered reports; record Hired / Rejected |
| `admin@demo.test` | admin | Everything a recruiter can, plus **Users** (create, change role, deactivate) and the gate 2 setting |

Candidate pages (`/schedule/:token`, `/interview/:token`) need no login: the token in the link is the credential.

When the seed finishes, the API terminal prints a banner like this (ids and tokens are random on every boot):

```text
================ Demo data ================
  job   1ad68707-…  ACTIVE_SOURCING Frontend Engineer
  job   5cc65132-…  ACTIVE_SOURCING Machine Learning Engineer
  job   cd7d4106-…  ACTIVE_SOURCING Senior Backend Engineer
  sourcing batches: 1   pending HITL approvals: 11
  match 1ee6714a-…  SLOT_SELECTED   interview Frontend Engineer  interviewToken=GYNLkClw…
  match 011683e7-…  ACKNOWLEDGED    schedule  Senior Backend Engineer  scheduleToken=BvS-zAwd…
  match 1c5bf0da-…  SCORED          report    Machine Learning Engineer  interviewToken=uYFPcEve…
  match d44b16ad-…  OUTREACH_SENT   inbox     Frontend Engineer

  Recruiter command center : http://localhost:3000/
  HITL approvals           : http://localhost:3000/approvals
  Candidate inbox          : http://localhost:3000/candidate/inbox
  Slot picker (ACKNOWLEDGED): http://localhost:3000/schedule/<scheduleToken>
  Interview room (SLOT_SELECTED): http://localhost:3000/interview/<interviewToken>
  Client report            : http://localhost:3000/reports/<reportId>

  Demo users (POST /api/auth/login):
    admin     admin@demo.test        password: demo-pass-2026
    recruiter recruiter@demo.test    password: demo-pass-2026
    client    client@demo.test       password: demo-pass-2026  (client: Acme Payments)
===========================================
```

So you can jump into the middle of the pipeline straight away: one candidate is waiting for a reply, one can pick a
slot, one can be interviewed, and one has a finished brief awaiting sign-off. Eleven more are waiting for approval.

Run the two halves separately if you prefer: `npm run dev:api` and `npm run dev:web`.

### Optional: setting environment variables

No variables are needed for the demo. To change something (for example to use a real model, see
[Real LLM mode](#real-llm-mode)), either create a `.env` file in the repo root (works everywhere; see
[`.env.example`](.env.example)) or set variables inline. **The syntax differs by shell:**

| Shell | Example |
|---|---|
| macOS / Linux (bash, zsh) | `MOCK_LLM_MODE=false ANTHROPIC_API_KEY=sk-ant-... npm run dev` |
| Windows PowerShell | `$env:MOCK_LLM_MODE='false'; $env:ANTHROPIC_API_KEY='sk-ant-...'; npm run dev` |
| Windows cmd.exe | `set "MOCK_LLM_MODE=false" && set "ANTHROPIC_API_KEY=sk-ant-..." && npm run dev` |

PowerShell `$env:` variables persist for the rest of that terminal session. Close the terminal (or
`Remove-Item Env:MOCK_LLM_MODE`) to go back to the defaults.

---

## Guided 5-minute demo

Everything below happens in the browser at http://localhost:3000. The left sidebar switches between the
**Recruiter Command Center** (dashboard, jobs, sourcing, approvals, reports) and the **Candidate Experience** (inbox,
slot picker, interview room). On most pages a **Trace** button opens the agent execution drawer. The header shows who
is signed in, their role, and a sign-out button.

| # | Where | Click | What you should see |
|---|---|---|---|
| 0 | **Sign in** `/login` | **Fill** next to *Recruiter* → **Sign in** | You land on the dashboard as *Demo Recruiter*. Any page opened while signed out redirects here and back afterwards. |
| 1 | **Dashboard** `/` | – | Pipeline counts by state, recent agent runs, 3 seeded jobs. |
| 2 | Dashboard | **Run Batch Sourcing Now** | A MANUAL batch: the ScreeningSourcingAgent searches the 3 simulated sources and MatchingAgent scores new candidates. Open `/sourcing` to see each profile's provenance (adapter, query, URL, confidence). |
| 3 | *(optional)* **Jobs** → **New job** `/jobs/new` | paste any JD → submit | The OnboardingAgent returns boolean queries, must-have skills, a weighted rubric and an embedding within about a second (mock LLM). |
| 4 | **Approvals** `/approvals` | pick a candidate | The **blind** review: redacted profile with cited quotes highlighted, rubric bars, hard constraints, fairness audit, and no name or contact details. |
| 5 | Approvals | **Approve for Outreach** | HITL gate 1 is recorded. The ReachoutAgent writes and "sends" a personalised email. (Rejecting needs a reason. With `HITL_GATE1_MODE=auto_strong`/`auto` this step happens automatically.) |
| 6 | **Candidate inbox** `/candidate/inbox` | open the newest thread | The email the candidate received. |
| 7 | Inbox | **Simulate reply: Positive** (or type a reply) | The agent classifies the reply as `POSITIVE_ACK`, answers, and sends a time-limited **slot link**. Try *Question* too: it answers and waits. |
| 8 | Inbox → slot link `/schedule/:token` | choose a slot → **Book** | The match moves to `SLOT_SELECTED` and you get the interview link. Expired links return 410, double booking returns 409. |
| 9 | **Interview room** `/interview/:token` | **Start interview**, answer 6-8 questions | The interviewer adapts: vague answers get probed, strong answers get harder follow-ups. A *Turn x / N* counter shows progress. Detailed answers that mention the job's skills score high; one-liners score low. |
| 10 | **Reports** `/reports` → the new report | – | Caliber gauge and dimension bars, risks, verified transcript quotes, recommendation, full audit trail. |
| 11 | Report | **Sign off & deliver** | HITL gate 2. The match becomes `CLIENT_NOTIFIED`. (Gate 2 can be toggled on `/reports` or with `HITL_GATE2_MODE=auto`; when off, briefs deliver immediately.) |
| 12 | Report | **Hired** (or **Rejected**) | The client decision is recorded and the match ends in `HIRED`. The dashboard counts update. |
| 13 | *(roles)* sign out → sign in as **client** | **Client Reports** | The client portal: only Acme Payments jobs and delivered reports, no dashboard, approvals, traces or gate 2 control. Opening `/approvals` shows *You don't have access*. |
| 14 | *(roles)* sign in as **admin** | **Users** `/admin/users` | List users, create one (e.g. a client for *Lumen Health*), change a role, deactivate an account. Only the admin sees the gate 2 switch on `/reports`. |

Approvals, rejections and sign-offs are recorded under the signed-in user's e-mail (from the token): there is no
"recruiter name" field to fill in or spoof.

Shortcuts: steps 8-12 can start from the seeded candidates. Use the slot-picker, interview and report URLs from the
API banner, or open the seeded threads in the inbox.

---

## Full setup (Docker Compose, real LLM, env reference)

### Docker Compose

Compose has no built-in secrets: it refuses to start until `POSTGRES_PASSWORD`, `REDIS_PASSWORD` and `JWT_SECRET`
are in `.env`. For a local demo (seeded data + demo logins listed on `/login`):

```bash
printf 'POSTGRES_PASSWORD=%s\nREDIS_PASSWORD=%s\nJWT_SECRET=%s\nSEED_ON_START=true\nNEXT_PUBLIC_DEMO_MODE=true\n' \
  "$(openssl rand -hex 24)" "$(openssl rand -hex 24)" "$(openssl rand -hex 48)" > .env
docker compose up --build     # web http://localhost:3000, api http://localhost:4000/api (loopback only)
```

For a real deployment leave `SEED_ON_START` / `NEXT_PUBLIC_DEMO_MODE` unset (the demo seed creates users with a known
password) and see [SECURITY.md](SECURITY.md).

| Service | Image / command | Purpose | Health / restart |
|---|---|---|---|
| `postgres` | `pgvector/pgvector:pg16` | System of record + vector similarity (`vector(1536)` columns). Not published | `pg_isready`; `unless-stopped`; volume `pgdata` |
| `redis` | `redis:7-alpine`, `--requirepass`, `--appendonly yes` | BullMQ queues and the event bus, password-protected, **AOF persistence** so queued and delayed jobs survive restarts. Not published | `redis-cli ping`; volume `redisdata` |
| `api` | `apps/api/Dockerfile` (entrypoint script) | `prisma migrate deploy` → optional idempotent seed (`SEED_ON_START`) → `node dist/main.js` with `RUN_WORKERS=false` + outbox relay | `GET /api/ready` (DB + Redis + LLM) |
| `worker-pipeline` | same image, `node dist/worker.js` | `WORKER_FEATURES=onboarding,sourcing,matching,client-feedback` + outbox relay | starts after `api` is healthy |
| `worker-realtime` | same image, `node dist/worker.js` | `WORKER_FEATURES=outreach,interview` (latency-sensitive) + outbox relay | starts after `api` is healthy |
| `web` | `apps/web/Dockerfile` (Next.js standalone) | UI | `GET /`; after `api` is healthy |
| `mcp` *(profile `mcp`)* | `apps/mcp/Dockerfile` | MCP server over Streamable HTTP on :4100 | `/healthz`; needs `MCP_AUTH_TOKEN` |

MCP is opt-in: `MCP_AUTH_TOKEN=<secret> docker compose --profile mcp up --build` (plus `PLATFORM_API_EMAIL` /
`PLATFORM_API_PASSWORD` of a recruiter account, or `PLATFORM_API_TOKEN`).

**Images.** Multi-stage builds: `npm ci` from the lockfile, the API and MCP server are bundled with tsup
(`dist/*.js`, ESM, `@platform/shared` compiled in), and the runtime stage holds production dependencies only
(`npm ci --omit=dev`; the API image adds a pinned Prisma CLI for `migrate deploy`). Containers run as the non-root
`node` user with a `HEALTHCHECK`; Compose adds `init`, `no-new-privileges`, `cap_drop: ALL`, memory/CPU limits and log
rotation. Only `web` and `api` publish ports, on `PUBLISH_HOST` (default `127.0.0.1`).

**Database migrations.** The schema is versioned in `apps/api/prisma/migrations` (no `db push`):

```bash
npm run db:migrate:dev -- --name <change>   # dev: create + apply a migration from schema.prisma changes
npm run db:migrate:deploy                   # prod/CI: apply pending migrations (the api container does this on start)
npm run db:migrate:status                   # what is applied / pending
npm run db:migrate:diff                     # SQL needed to bring the DATABASE_URL database to schema.prisma
```

pgvector columns are `Unsupported("vector(1536)")` in the schema; the initial migration also runs
`CREATE EXTENSION IF NOT EXISTS vector`. Set `MIGRATE_ON_START=false` if a separate release job runs migrations.

**CI** (`.github/workflows/ci.yml`): typecheck, lint, tests, build and the memory-mode smoke test; `npm audit
--omit=dev --audit-level=critical`; an integration job against real Postgres (pgvector) + Redis (migrations, drift
check, seed, bundled API in prisma + bullmq mode, smoke test); and a build (no push) of every Docker image.

> **Not verified here:** the Compose stack was not run on the development machine (no Docker available). The file was
> checked for structure, and the API, worker and seed entrypoints it calls are exercised in memory mode. See
> [Project status](#project-status).

To run against your own Postgres/Redis without Docker:

```bash
# Postgres with the pgvector extension and Redis must be running.
# .env: DATABASE_URL=postgresql://... QUEUE_DRIVER=bullmq REDIS_URL=redis://localhost:6379
npm run db:migrate:deploy   # apply the versioned migrations
npm run seed           # idempotent; `npm run seed -- --force` seeds another round
npm run dev:api        # HTTP + all workers in one process (RUN_WORKERS=true)
# or split: RUN_WORKERS=false for the API, plus one or more `npm run worker -w @platform/api` with WORKER_FEATURES
```

### Real LLM mode

```bash
# macOS / Linux
MOCK_LLM_MODE=false ANTHROPIC_API_KEY=sk-ant-... npm run dev
# Windows PowerShell
$env:MOCK_LLM_MODE='false'; $env:ANTHROPIC_API_KEY='sk-ant-...'; npm run dev
```

All calls then go through the **LLM gateway**. Each agent maps to a *purpose*, and each purpose picks a model tier and
settings:

| Purpose | Used by | Tier (default model) | Effort | Call class |
|---|---|---|---|---|
| `extract` | OnboardingAgent, MatchingAgent | strong (`claude-opus-5-5`) | medium | batch (120 s) |
| `compose` | ClientFeedbackAgent, ReachoutAgent (email) | strong | medium | batch |
| `score` | LiveInterviewAgent (final scoring) | strong | high | batch |
| `converse` | LiveInterviewAgent (turns; `plan` op at medium effort) | strong | low | interactive (20 s) |
| `plan` | ScreeningSourcingAgent | cheap (`claude-haiku-5-5`) | low | batch |
| `classify`, `answer` | ReachoutAgent (reply intent, questions) | cheap | low | interactive |

Override with `LLM_MODEL_ROUTES` (JSON), for example `{"MatchingAgent":{"purpose":"score"}}`. Set
`LLM_PROVIDER=openai` + `OPENAI_API_KEY` for OpenAI, or `LLM_FALLBACK_PROVIDER=openai` to fall back to it when
Anthropic keeps failing. Whatever the model returns, the deterministic guardrails described below still apply (verbatim
evidence, score caps, integrity penalties, recommendation policy). With `MOCK_LLM_MODE=false` but no key, the API logs
a warning and uses the mock.

### Environment variable reference

Everything is optional. Grouped and commented in [`.env.example`](.env.example).

| Variable | Default | Purpose |
|---|---|---|
| `DATA_DRIVER` | `prisma` if `DATABASE_URL` set, else `memory` | Repository implementation |
| `DATABASE_URL` | – | PostgreSQL with pgvector |
| `QUEUE_DRIVER` | `memory` | `bullmq` (Redis) or in-process `memory` |
| `REDIS_URL` | `redis://localhost:6379` | BullMQ connection |
| `RUN_WORKERS` | `true` | Run workers inside the API process (forced on with memory queues) |
| `WORKER_FEATURES` | all | Comma list of features whose workers a process runs (bullmq only) |
| `OUTBOX_POLL_MS` / `OUTBOX_BATCH_SIZE` | 500 (memory) or 1000 (prisma) / 50 | Outbox relay polling |
| `MOCK_LLM_MODE` | `true` | Deterministic mock LLM (no network) |
| `LLM_PROVIDER` / `LLM_FALLBACK_PROVIDER` | `anthropic` / `none` | Primary and fallback provider |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`, `ANTHROPIC_MODEL_CHEAP` | –, `claude-opus-5-5`, `claude-haiku-5-5` | Anthropic strong/cheap tiers |
| `OPENAI_API_KEY`, `OPENAI_MODEL`, `OPENAI_MODEL_CHEAP`, `OPENAI_BASE_URL` | –, `gpt-4o-mini`, –, – | OpenAI |
| `LLM_PROMPT_CACHING` | `true` | Cache system prompt + tool definitions |
| `LLM_TIMEOUT_INTERACTIVE_MS` / `LLM_TIMEOUT_BATCH_MS` | 20000 / 120000 | Per-attempt timeouts |
| `LLM_MAX_ATTEMPTS`, `LLM_RETRY_BASE_MS`, `LLM_RETRY_MAX_MS` | 3, 500, 20000 | Retries with backoff + jitter |
| `LLM_BREAKER_THRESHOLD` / `LLM_BREAKER_COOLDOWN_MS` | 5 / 30000 | Circuit breaker per provider |
| `LLM_RPM` / `LLM_MAX_INFLIGHT` | unlimited | Client-side rate limits |
| `LLM_DAILY_BUDGET_USD` / `LLM_DAILY_BUDGET_TOKENS` | none | Daily spend guard |
| `LLM_MODEL_ROUTES` | – | JSON route overrides |
| `SOURCING_CRON_EVERY_MS` | 300000 | Sourcing cron interval |
| `SOURCING_BATCH_THRESHOLD` | 3 | Onboarded jobs that trigger a batch |
| `SOURCING_LIVE_WEB_ENABLED` / `_ENDPOINT` / `_API_KEY` | `false` | Optional live web/API sourcing adapter |
| `SCHEDULE_LINK_TTL_HOURS` | 72 | Slot-link expiry |
| `HITL_GATE1_MODE` | `manual` | Gate 1 (approve before outreach): `manual`, `auto_strong` (STRONG_MATCH auto-approved, BORDERLINE waits) or `auto` (all auto-approved) |
| `HITL_GATE1_AUTO_MIN_SCORE` | `0` | Score floor (0-100) for gate 1 auto-approval; below it the match waits for a recruiter |
| `HITL_GATE2_MODE` | `manual` | Gate 2 (sign off the client report): `manual` or `auto`. The `/reports` toggle overrides it at runtime |
| `HITL_GATE2_ENABLED` | `true` | Legacy boolean for gate 2, ignored when `HITL_GATE2_MODE` is set |
| `SEED_ON_BOOT` / `SEED_ON_START` | `true` in memory mode / `true` (Docker) | Seed the demo |
| `API_PORT`, `API_HOST`, `CORS_ORIGINS`, `WEB_BASE_URL` | 4000, 0.0.0.0, `WEB_BASE_URL`, `http://localhost:3000` | HTTP |
| `LOG_LEVEL` | `info` | pino log level |
| `JWT_SECRET`, `JWT_EXPIRES_IN`, `JWT_ISSUER`, `JWT_AUDIENCE` | dev secret (**required in production**), `8h`, `open-hire-me`, `open-hire-me-api` | Access tokens, see [Security model](#security-model) |
| `DEMO_USER_PASSWORD` | `demo-pass-2026` | Password of the seeded demo users (demo seed only) |
| `RATE_LIMIT_ENABLED`, `RATE_LIMIT_MAX`, `RATE_LIMIT_WINDOW` | `true`, 300, `1 minute` | Global API rate limit (login and candidate-link limits are fixed) |
| `TRUST_PROXY`, `API_BODY_LIMIT_BYTES` | `false`, 1 MiB | Proxy trust (client IPs for rate limits), request size cap |
| `INTERVIEW_LINK_TTL_HOURS`, `PII_RETENTION_DAYS` | 168, 180 (0 = off) | Interview link expiry; automatic erasure of finished candidates |
| `NEXT_PUBLIC_API_URL` | `http://localhost:4000/api` | Where the browser reaches the API (build time; also the CSP `connect-src`) |
| `NEXT_PUBLIC_DEMO_MODE` | `true` in `.env.example`, `false` in the Docker image | List the demo accounts on `/login`. **`false` in production** |
| `PLATFORM_API_URL`, `PLATFORM_API_EMAIL` / `PLATFORM_API_PASSWORD` or `PLATFORM_API_TOKEN`, `MCP_TRANSPORT`, `MCP_HOST`, `MCP_PORT`, `MCP_AUTH_TOKEN` | see [MCP](#drive-it-from-claude-mcp) | MCP server |

### Human checkpoints: manual or automatic

| Checkpoint | When | Manual (default) | Automatic |
|---|---|---|---|
| Gate 1 | After matching, **before the first outreach email** | `HITL_GATE1_MODE=manual` | `auto_strong` (only STRONG_MATCH) or `auto` (everything that passes screening), optionally with `HITL_GATE1_AUTO_MIN_SCORE` |
| Gate 2 | After the interview, **before the client sees the report** | `HITL_GATE2_MODE=manual` | `HITL_GATE2_MODE=auto` |

Fully hands-off pipeline: `HITL_GATE1_MODE=auto` and `HITL_GATE2_MODE=auto`. Automatic approvals go through the same
code path as a recruiter's (same audit row, same events), recorded with actor `system:hitl-gate1-auto`, so every
decision stays traceable. Matches left waiting can still be approved or rejected by hand.

---

## System architecture

### Deployed services

```mermaid
flowchart LR
  user(["Recruiter / client"]) --> web
  cand(["Candidate"]) --> web
  claude(["Claude Desktop / Code"]) -- "MCP (stdio / HTTP)" --> mcp
  web["web<br/>Next.js 15"] -- "REST /api" --> api
  mcp["mcp<br/>19 tools"] -- "REST /api" --> api
  subgraph backend["apps/api (one image)"]
    api["api<br/>Fastify, HTTP only<br/>+ outbox relay"]
    wp["worker-pipeline<br/>onboarding, sourcing,<br/>matching, client-feedback<br/>+ outbox relay"]
    wr["worker-realtime<br/>outreach, interview<br/>+ outbox relay"]
  end
  pg[("Postgres + pgvector<br/>state, OutboxEvent,<br/>AgentRun, AuditLog, DeadLetter")]
  rd[("Redis AOF<br/>BullMQ queues +<br/>domain-events.*")]
  gw{{"LLM gateway<br/>routing, retries, breaker,<br/>fallback, limits, budget"}}
  llm(["Anthropic / OpenAI<br/>(or mock)"])
  api --> pg
  wp --> pg
  wr --> pg
  api -- "relay publishes" --> rd
  rd -- "jobs + deliveries" --> wp
  rd -- "jobs + deliveries" --> wr
  api --> gw
  wp --> gw
  wr --> gw
  gw --> llm
```

In the local demo, all of this runs in **one Node process**: memory repositories, memory queues, the relay and the
workers. The code paths are the same; only the drivers change (`DATA_DRIVER`, `QUEUE_DRIVER`).

### One candidate, end to end

```mermaid
sequenceDiagram
  autonumber
  actor R as Recruiter
  participant API as API (routes)
  participant DB as Postgres
  participant OB as Outbox relay
  participant Q as Redis queues
  participant W as Workers (agents)
  actor C as Candidate
  R->>API: POST /jobs (JD)
  API->>API: OnboardingAgent decomposes the JD (in the request)
  API->>DB: Job ACTIVE_SOURCING + OutboxEvent JOB_ONBOARDED (one transaction)
  OB->>Q: publish JOB_ONBOARDED
  Q->>W: sourcing threshold reached -> ScreeningSourcingAgent batch
  W->>DB: SourcedCandidates + OutboxEvent SOURCING_BATCH_COMPLETED
  OB->>Q: publish
  Q->>W: MatchingAgent (redact -> score -> verify evidence)
  W->>DB: JobMatch PENDING_HITL_APPROVAL
  R->>API: POST /matches/:id/approve (gate 1)
  API->>DB: approvedBy + OutboxEvent OUTREACH_APPROVED
  OB->>Q: publish
  Q->>W: ReachoutAgent composes email -> OUTREACH_SENT
  C->>API: reply / book slot -> ACKNOWLEDGED -> SLOT_SELECTED
  C->>API: interview turns (LiveInterviewAgent answers each turn in the request)
  API->>DB: SCORED + OutboxEvent INTERVIEW_SCORED
  OB->>Q: publish
  Q->>W: ClientFeedbackAgent brief -> PENDING_SIGNOFF
  R->>API: POST /reports/:id/signoff (gate 2) -> CLIENT_NOTIFIED
  R->>API: POST /reports/:id/decision -> HIRED
```

### The match state machine

```mermaid
stateDiagram-v2
  direction LR
  [*] --> SOURCED: sourcing batch
  SOURCED --> MATCHED: MatchingAgent scored
  SOURCED --> REJECTED: hard constraint failed
  MATCHED --> PENDING_HITL_APPROVAL: STRONG_MATCH / BORDERLINE
  MATCHED --> REJECTED: REJECT verdict
  PENDING_HITL_APPROVAL --> OUTREACH_SENT: gate 1 approved + email sent
  PENDING_HITL_APPROVAL --> REJECTED: recruiter rejects
  OUTREACH_SENT --> ACKNOWLEDGED: POSITIVE_ACK
  OUTREACH_SENT --> REJECTED: DECLINE
  ACKNOWLEDGED --> SLOT_SELECTED: slot booked
  ACKNOWLEDGED --> REJECTED: DECLINE
  SLOT_SELECTED --> INTERVIEW_IN_PROGRESS: interview started
  INTERVIEW_IN_PROGRESS --> SCORED: caliber score
  SCORED --> CLIENT_NOTIFIED: brief delivered (gate 2)
  SCORED --> REJECTED
  CLIENT_NOTIFIED --> HIRED: client decision
  CLIENT_NOTIFIED --> REJECTED: client decision
```

Jobs have their own small machine: `DRAFT → ACTIVE_SOURCING ⇄ PAUSED → CLOSED`. Every match transition has exactly
**one owning feature** (`MATCH_OWNERSHIP` in `core/contracts.ts`) and goes through `transitionMatch()`, which checks the
transition table and the owner, applies a compare-and-set (`UPDATE … WHERE state = from`), and writes the audit row and
outbox events **in the same transaction**.

### Events and queues

| Event | Payload | Publisher → consumer | Work queue job id (idempotency key) |
|---|---|---|---|
| `JOB_ONBOARDED` | `{jobId}` | onboarding → sourcing (threshold counter) | – |
| `SOURCING_BATCH_COMPLETED` | `{batchId, jobIds, sourcedCandidateIds}` | sourcing → matching | `source:{batchId}`, `match:{jobId}:{candidateId}` |
| `MATCH_PENDING_APPROVAL` | `{matchId, jobId, candidateId}` | matching → UI / audit | – |
| `OUTREACH_APPROVED` | `{matchId}` | matching (approve route) → outreach | `outreach:{matchId}:initial` |
| `CANDIDATE_REPLIED` | `{threadId, messageId}` | outreach route → outreach worker | `reply:{messageId}`, `slotlink:{matchId}` |
| `INTERVIEW_SLOT_SELECTED` | `{matchId, slotId, interviewToken}` | outreach → interview (pre-warm) | – |
| `INTERVIEW_SCORED` | `{matchId, sessionId}` | interview → client-feedback | `report:{matchId}` |
| `CLIENT_REPORT_DELIVERED` | `{matchId, reportId}` | client-feedback → UI / audit | – |

Work queues: `onboarding`, `sourcing` (+ repeatable `sourcing-cron`), `matching`, `outreach`, `interview`,
`client-feedback`. The event bus uses `domain-events` plus one delivery queue per subscriber
(`domain-events.matching:enqueue-pairs`, …), so a slow or failing subscriber retries on its own.

### Data model

| Model | Owner | Holds |
|---|---|---|
| `Job` | onboarding | Raw JD, constraints, decomposed criteria, rubric, boolean queries, `vector(1536)` embedding |
| `SourcingBatch`, `SourcedCandidate` | sourcing | Batch trigger (CRON / THRESHOLD / MANUAL), profiles with provenance, embedding |
| `JobMatch` | matching → outreach → interview → client-feedback | The candidate-for-job folder: state, verdict, scores, verified evidence, fairness notes, redacted profile, approvals |
| `OutreachThread`, `OutreachMessage` | outreach | Emails, replies with classified intent, schedule token + expiry |
| `InterviewSlot`, `InterviewSession`, `InterviewMessage` | outreach (slots), interview | Bookings, interview token, transcript, caliber score + breakdown, integrity signals |
| `ClientReport` | client-feedback | Brief, recommendation, sign-off, delivery, decision |
| `AgentRun`, `AuditLog` | core | Trace of every agent run (tools, tokens, latency, model, input/output) and every state change / human decision |
| `OutboxEvent`, `DeadLetter` | core | Transactional outbox and permanently failed queue jobs |
| `AppSetting` | core | Gate 2 toggle, sourcing threshold counter |

---

## Code architecture

```text
.
├── apps/
│   ├── api/                        Fastify + Prisma + BullMQ
│   │   ├── prisma/                 schema.prisma (15 models), seed.ts
│   │   ├── src/main.ts             HTTP entrypoint (+ in-process workers when RUN_WORKERS) + outbox relay
│   │   ├── src/worker.ts           worker entrypoint (no HTTP): WORKER_FEATURES + outbox relay
│   │   ├── src/core/               composition root, NOT a feature
│   │   │   ├── contracts.ts        enums, transition tables, ownership, events, queues, Outbox, transitionMatch
│   │   │   ├── config.ts           env → AppConfig (incl. agent → LLM purpose routes)
│   │   │   ├── container.ts        builds the FeatureContext (drivers, LLM gateway, bus, loggers, readiness)
│   │   │   ├── server.ts           Fastify, error mapping, correlation ids, mounts every feature under /api
│   │   │   ├── workers.ts          registers WORKER_FEATURES' workers, declares the rest
│   │   │   ├── outbox/             relay: OutboxEvent → EventBus
│   │   │   ├── observability/      /health, /ready, /agent-runs, /audit-logs, /pipeline/summary
│   │   │   └── seed/               demo seed through the public API
│   │   ├── src/features/<name>/    onboarding · sourcing · matching · outreach · interview · client-feedback
│   │   │   ├── domain/             feature-local DTOs, rules, scoring (pure, unit-tested)
│   │   │   ├── agent/              the agent (BaseAgent subclass), prompts, tool schemas, mock handlers
│   │   │   ├── workers/            event subscriptions + queue processors
│   │   │   ├── repository/         one interface, Prisma + in-memory implementations
│   │   │   ├── api/                routes
│   │   │   └── index.ts            createXFeature(): FeatureModule (the only public entry)
│   │   └── test/                   cross-feature suites
│   ├── web/                        Next.js 15 App Router, Tailwind, shadcn/ui, react-query
│   └── mcp/                        MCP server (stdio + Streamable HTTP), REST client only
├── packages/shared/                domain-agnostic primitives (no imports from apps/*)
│   └── src/  agent.ts tools.ts llm/ queue/ event-bus.ts state-machine.ts pii-redactor.ts correlation.ts logging.ts …
├── scripts/smoke.ts                live HTTP smoke test
├── docker-compose.yml  infra/postgres/init.sql  .env.example  docs/CONTRACTS.md  plan.md
```

### The pattern: feature nests over shared primitives

- **`packages/shared`** contains reusable building blocks that know nothing about recruiting: `BaseAgent` (wraps every
  run with timing, token counting, tool-call capture and AgentRun logging), `ToolRegistry`/`defineTool` (Zod-typed
  structured output), the LLM providers + gateway, `QueuePrimitive` (BullMQ and memory drivers with the same jobId
  dedupe semantics), `EventBus`, `StateMachine`, `PIIRedactor`, correlation context, error types.
- **`apps/api/src/core`** is the composition root and holds the cross-feature *contracts*: state enums and transition
  tables, ownership, event names and payloads, queue names, idempotency keys, the outbox, and `transitionMatch`. It
  wires drivers together. It contains no business logic.
- **`apps/api/src/features/*`** are six self-contained nests, one per agent. Each has the same five folders and one
  `index.ts` that returns `{ name, registerRoutes, registerWorkers }`.

### Boundary rules (enforced by a test)

| Rule | Why |
|---|---|
| A feature never imports another feature | Features can be built, tested and deployed independently |
| A feature imports from core only `core/contracts` | Features depend on contracts, not on wiring |
| Only `core/server.ts`, `core/workers.ts`, `core/container.ts` (and tests) import feature `index.ts` files | One composition root |
| `packages/shared` never imports from `apps/*`; `apps/web` and `apps/mcp` never import API source | Shared stays generic; clients use HTTP only |

`apps/api/test/architecture.test.ts` parses every import in the repo on each `npm test`, fails with a list of
violations, and includes a self-test proving the detector catches each rule. `apps/mcp/test/boundaries.test.ts` does
the same for the MCP server. When two features need the same shape (a candidate profile, job criteria), each declares
its own DTO in `domain/` (see the trade-offs table).

---

## The six agents

Every agent extends `BaseAgent`, gets its output through a **forced, Zod-validated tool call**, and is wrapped by
deterministic code that the model cannot override.

### 1. OnboardingAgent (`features/onboarding`)
- **Input:** `POST /jobs` with title, client, raw JD, constraints (location, remote, min years, salary range).
- **Does:** decomposes the JD with the `decompose_job_description` tool: boolean search queries, target titles,
  must-have and nice-to-have skills, min years, location/remote rule, a weighted rubric and a summary. Normalises the
  rubric weights to sum to 1 and embeds the role (1536-d).
- **Output:** Job `ACTIVE_SOURCING` + `JOB_ONBOARDED`. On LLM failure the job stays `DRAFT` with `onboardingError`
  (retry: `POST /jobs/:id/onboard`).
- **Guardrails:** Zod schema, rubric normalisation, state machine.

### 2. ScreeningSourcingAgent (`features/sourcing`)
- **Input:** a batch: cron (every `SOURCING_CRON_EVERY_MS`), threshold (every `SOURCING_BATCH_THRESHOLD` onboarded
  jobs) or manual (`POST /sourcing/batches/run`).
- **Does:** plans per-channel queries (`plan_source_queries`), fans out to `RecruitmentSourceAdapter`s (LinkedIn,
  GitHub and Open-Web simulators over a 25-profile fictional talent pool, plus an optional live web/API adapter),
  de-duplicates people across channels, drops obvious non-fits, and never re-sources the same person for the same job.
- **Output:** `SourcedCandidate` rows with provenance (adapter, query, URL, confidence) + `SOURCING_BATCH_COMPLETED`.

### 3. MatchingAgent (`features/matching`)
- **Input:** `SOURCING_BATCH_COMPLETED` → one queue job per (job, candidate) pair.
- **Does:** **redacts PII first** (names, contacts, links/photos, pronouns, age/DOB, address, *institution names and
  graduation years*), checks hard constraints in code, then asks the model to score each rubric criterion 0-5 with
  verbatim quotes.
- **Scoring** (`matching/domain/scoring.ts`):

  ```text
  overall = 100 × (0.60 × rubricScore + 0.25 × similarityScore + 0.15 × mustHaveCoverage)
    rubricScore      = Σ weightᵢ × scoreᵢ / 5
    similarityScore  = clamp((cosine − 0.05) / (0.55 − 0.05), 0, 1)
    mustHaveCoverage = matched must-haves / total must-haves
  verdict: any hard constraint failed → REJECT; overall ≥ 70 → STRONG_MATCH; ≥ 50 → BORDERLINE; else REJECT
  ```
- **Output:** STRONG_MATCH / BORDERLINE → `PENDING_HITL_APPROVAL` (gate 1); REJECT → `REJECTED`. In an auto gate 1 mode the
  matching service then approves qualifying matches itself (actor `system:hitl-gate1-auto`, same audit row and
  `OUTREACH_APPROVED` event as a recruiter approval).
- **Guardrails:** every quoted piece of evidence must appear **verbatim** in the redacted profile (case- and
  whitespace-insensitive) or it is dropped. A criterion scored high with no verified quote is capped. Fairness notes
  record what was withheld and why. A test spies on the LLM provider to prove no PII reaches it.

### 4. ReachoutAgent (`features/outreach`)
- **Input:** `OUTREACH_APPROVED` (after gate 1) and `CANDIDATE_REPLIED`.
- **Does:** (4A) composes a personalised email grounded in the verified evidence; (4B) classifies replies as
  `POSITIVE_ACK / DECLINE / QUESTION` with a confidence, answers questions, and sends a time-limited `/schedule/:token`
  link; books the slot and issues the interview token.
- **Output:** `OUTREACH_SENT → ACKNOWLEDGED → SLOT_SELECTED` (or `REJECTED` on decline) + `INTERVIEW_SLOT_SELECTED`.
- **Guardrails:** idempotency keys per message (`initial`, `slotlink`, `confirmation`, …), so a double approve,
  replayed event or duplicate webhook never emails twice. Expired links return 410, double bookings 409.

### 5. LiveInterviewAgent (`features/interview`)
- **Input:** the candidate opens `/interview/:token`.
- **Does:** plans a 6-8 turn interview around the must-haves and the matcher's gaps. Each turn, deterministic code
  scores the answer's depth/vagueness and detects integrity signals (contradictions across turns, pasted boilerplate, implausibly fast
  answers, duplicates, buzzword-only answers); the model
  then chooses PROBE (vague), STEP_UP (strong) or NEW_TOPIC and writes the next question. An
  `InterviewModalityAdapter` isolates the channel (chat implemented; voice / video stubs).
- **Scoring** (`interview/domain/scoring.ts`):

  ```text
  weighted = 0.35 × TechnicalDepth + 0.25 × ProblemSolving + 0.20 × Communication + 0.20 × RoleFit   (each 0-100)
  penalty  = min(25, Σ integrity flags: HIGH 10 / MEDIUM 5 / LOW 2)
  caliber  = round(clamp(weighted − penalty, 0, 100))
  ```
- **Guardrails:** turn budget and difficulty are clamped. Evidence quotes must come from the candidate's own
  transcript. A dimension above 60 without verified evidence is capped at 60. The model can add integrity flags but
  never remove the deterministic ones.

### 6. ClientFeedbackAgent (`features/client-feedback`)
- **Input:** `INTERVIEW_SCORED`.
- **Does:** writes the Executive Client Brief: headline, blind match score, caliber score, verified transcript
  highlights, strengths, risks, recommendation, and the full audit trail across all agents.
- **Policy** (`client-feedback/domain/policy.ts`): `composite = 0.4 × matchScore + 0.6 × caliber`.
  `DO_NOT_ADVANCE` if the match verdict was REJECT, caliber < 55 or ≥ 3 red flags; `ADVANCE_TO_FINAL` if caliber ≥ 75,
  composite ≥ 70 and ≤ 1 red flag; otherwise `HOLD`. The model may be *more cautious* than the policy, never more
  favourable.
- **Output:** report `PENDING_SIGNOFF` (gate 2 on) or delivered → `CLIENT_NOTIFIED`, then `HIRED / REJECTED`.

---

## Reliability, safety & observability

| Concern | Mechanism | Where |
|---|---|---|
| **Lost events** | **Transactional outbox**: events are written as `OutboxEvent` rows in the same transaction as the state change; a relay publishes them (Postgres: `FOR UPDATE SKIP LOCKED`, so many relays are safe), retries with backoff, and marks rows `FAILED` after 10 attempts | `core/contracts.ts` (`Outbox`, `transitionMatch`), `core/outbox/relay.ts` |
| **Duplicate work** | Deterministic queue job ids (`match:{jobId}:{candidateId}`, `outreach:{matchId}:initial`, …) in both queue drivers; event idempotency keys; per-message idempotency keys; compare-and-set state changes | `core/contracts.ts` `IDEMPOTENCY` |
| **Retries / DLQ** | Each subscriber has its own delivery queue: 5 attempts with exponential backoff, the error is rethrown (never swallowed), and after the last attempt a `DeadLetter` row is written. Work that arrives too early throws `NotReadyError` and is retried rather than skipped | `packages/shared/src/event-bus.ts`, `core/container.ts` |
| **Ownership** | `MATCH_OWNERSHIP` + `transitionMatch()` reject illegal (409) and unowned (403) transitions before writing anything | `core/contracts.ts` |
| **Human in the loop** | Gate 1 before any contact; gate 2 before the client sees a brief (toggle). Both are audit-logged with the recruiter's identity | matching, client-feedback |
| **PII & bias** | `PIIRedactor` before every embedding/LLM call; prestige and age proxies withheld; blind match views (no name/contact) in UI, API and MCP | `packages/shared/src/pii-redactor.ts`, `matching/domain/redaction.ts` |
| **Hallucinated evidence** | Verbatim-quote verification in matching, interview and brief; unsupported high scores capped; deterministic recommendation policy | `*/domain/scoring.ts`, `client-feedback/domain/policy.ts` |
| **LLM failures & cost** | **LLM gateway**: per-call timeouts, retries with jitter (honours `retry-after`), per-provider circuit breaker, provider fallback, RPM/in-flight limits, daily USD/token budget, prompt caching, `REFUSAL` / `TRUNCATED` handling, strong vs cheap routing | `packages/shared/src/llm/gateway.ts` |
| **Tracing** | `x-correlation-id` (or a generated one) is echoed on responses and carried through outbox rows, events, queue jobs, `AgentRun` and `AuditLog` (`?correlationId=` filters). Structured pino logs carry it too | `server.ts`, `packages/shared/src/correlation.ts` |
| **Agent trace** | Every agent run writes an `AgentRun` row (tool calls, tokens, latency, model, input, output, status, error). The UI's **trace drawer** shows them by job, batch, match or candidate | `GET /api/agent-runs`, `apps/web/components/trace-drawer.tsx` |
| **Health** | `GET /api/health` = liveness; `GET /api/ready` = pings Postgres + Redis and reports the LLM gateway's circuit state (503 when not ready; used by the Compose healthcheck) | `core/observability/routes.ts` |

---

## Security model

Binding contract: [`docs/CONTRACTS.md`](docs/CONTRACTS.md) §13. Reporting and operator notes: [SECURITY.md](SECURITY.md).

**Authentication: JWT only.** `POST /api/auth/login` returns a short-lived HS256 access token (`JWT_EXPIRES_IN`,
default 8h) carrying `sub`, `email`, `name`, `role` and, for clients, `clientName`. Every client sends it as
`Authorization: Bearer <jwt>`; there are no cookies, server sessions or refresh tokens (log in again on expiry).
Passwords are hashed with scrypt and compared in constant time; a wrong password and an unknown e-mail return the same
`401 INVALID_CREDENTIALS` in the same time. Deactivated users can't log in, and their existing tokens stop working
within a minute.

- **Web app:** the token is kept in memory and `sessionStorage` (per tab, gone when the tab closes; never
  `localStorage` or cookies). The app decodes `exp` to sign out at expiry, signs out on any `401`, and returns to the
  page you were on via `/login?next=` (only same-origin relative paths are accepted, so it can't be used as an open
  redirect). Navigation and buttons follow the role, but the API is the authority: a hidden button is a convenience,
  not a control. The web server sends a nonce-based Content-Security-Policy (`default-src 'self'`, scripts only with
  the per-request nonce, `connect-src` = self + the API origin, `frame-ancestors 'none'`, `object-src 'none'`),
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, a restrictive
  `Permissions-Policy`, `X-Frame-Options: DENY`, and HSTS in production.
- **MCP server:** authenticates as one platform account (`PLATFORM_API_EMAIL`/`PLATFORM_API_PASSWORD`, re-login
  once on 401, or a pre-issued `PLATFORM_API_TOKEN`); actions are attributed to that account. Its own HTTP endpoint
  has a separate bearer token (`MCP_AUTH_TOKEN`).

**Authorization: default deny.** A global hook authenticates every `/api/*` route; only health/readiness, login and
the candidate token routes are public. Identity is read from the token, never from a request body (an `approvedBy`
in a body is ignored).

| Capability | admin | recruiter | client |
|---|:-:|:-:|:-:|
| Jobs: read | all | all | own client only (others: 404) |
| Jobs: create / change status; sourcing; matches; approve / reject (gate 1) | yes | yes | 403 |
| Outreach inbox and simulated replies; interviews (scores, revoke link) | yes | yes | 403 |
| Reports: read | all | all | own, delivered |
| Report sign-off (gate 2) | yes | yes | 403 |
| Hiring decision (Hired / Rejected) | yes | yes | own reports |
| Agent runs, audit logs, pipeline summary | yes | yes | 403 |
| Gate 2 setting (`PUT /settings/hitl`), users (`/api/users`), candidate erasure, DLQ replay | yes | 403 | 403 |

**Rate limits** (`@fastify/rate-limit`, Redis-backed with BullMQ, in-memory otherwise): global `RATE_LIMIT_MAX` per
`RATE_LIMIT_WINDOW` per user (per IP when anonymous); login 10 per 15 minutes per IP + e-mail; candidate links 60 per
minute per IP + token, interview messages 20 per minute per token. Over the limit: `429`, which the web app shows as
a "slow down" message. Set `TRUST_PROXY` only behind a proxy you control, otherwise clients could spoof their IP.

**Candidate links.** Schedule and interview tokens are random, shown once (in the e-mail) and stored only as SHA-256
hashes. Schedule links expire after `SCHEDULE_LINK_TTL_HOURS` (72), interview links after `INTERVIEW_LINK_TTL_HOURS`
(168), and a recruiter can revoke an interview link (`POST /api/interviews/:sessionId/revoke-link`). Dead links
answer `410` (`LINK_EXPIRED` / `LINK_REVOKED`) and the candidate pages explain what to do.

**Data erasure.** `DELETE /api/candidates/:id` (admin) anonymises a candidate's PII everywhere (profile, outreach
e-mails, interview transcript, report candidate section) while keeping scores and the audit trail with a tombstone
(`CANDIDATE_ERASED`). A retention job erases candidates whose matches all ended (`HIRED`/`REJECTED`) more than
`PII_RETENTION_DAYS` (180) ago. PII is also redacted before any LLM or embedding call, and logs redact
the `Authorization` header, passwords, tokens and e-mails in request bodies.

**Production checklist**

- Set `JWT_SECRET` (>= 32 random chars, e.g. `openssl rand -hex 48`); the API refuses to start in production without
  it. Rotating it signs everyone out.
- Build the web image with `NEXT_PUBLIC_DEMO_MODE=false` (the image default) and never seed demo data
  (`SEED_ON_START` / `SEED_ON_BOOT` off): the demo users have a published password. Create real users as admin on
  `/admin/users` (or `POST /api/users`).
- Set `CORS_ORIGINS` and `WEB_BASE_URL` to the real web origin, and `NEXT_PUBLIC_API_URL` to the public API URL (it
  is also the CSP `connect-src`).
- Terminate TLS in front of web and API; set `TRUST_PROXY` to that proxy (hop count or IPs) so rate limits see real
  client IPs.
- Give the MCP server its own recruiter account (`PLATFORM_API_EMAIL` / `PLATFORM_API_PASSWORD`) and a strong
  `MCP_AUTH_TOKEN`.

---

## Architecture decisions & trade-offs

| Decision | Why | Trade-off / cost | At scale we would… |
|---|---|---|---|
| Monorepo with **isolated feature nests**; features re-declare the DTOs they need instead of sharing a domain package | Each agent can change without breaking the others; the boundary is enforced by a test, not by goodwill | Duplicated DTO definitions that can drift; contracts live in one `core/contracts.ts` | Generate DTOs from a schema registry / OpenAPI and add contract tests per consumer |
| **Shared Postgres as the integration surface** (read anything, write only what you own) | One transaction can cover state + audit + outbox; simple to run and to query for reporting | Tables are a shared contract, so schema changes need coordination; there is no physical isolation | Split write ownership into schemas/services, expose read models, keep the outbox per service |
| **Outbox + Redis/BullMQ** instead of Kafka | Exactly the guarantees needed (atomic publish, retries, delays, cron, per-subscriber queues) with one small dependency | No long-term event log or replay from offset; Redis memory bounds the backlog | Move the bus to Kafka / Redpanda (the relay is the only publisher, so the swap is contained) and keep BullMQ for jobs |
| **In-memory mode + dual repositories** (Prisma and in-memory behind one interface) instead of testcontainers / PGlite | Tests and the demo run anywhere in seconds with no infrastructure; same code paths above the repository | Every repository is written twice; the in-memory version can diverge from SQL semantics (locking, raw pgvector SQL) | Run the suites against PGlite or testcontainers in CI; keep memory mode for the demo only |
| **Deterministic mock LLM** for tests and demo | Reproducible tests, offline demo, zero cost; guardrails are tested against adversarial mock output | Says nothing about real-model quality | Add an eval harness: golden JDs/profiles/transcripts, LLM-as-judge plus human review, run on prompt or model changes |
| **pgvector inside Postgres** instead of a dedicated vector DB | One store, transactional with the rest; the talent pool is small | Exact similarity per pair, no ANN index yet | HNSW index for ANN shortlisting; consider a dedicated vector store at tens of millions of profiles |
| **Polling** (react-query `refetchInterval`) instead of SSE/WebSockets | Simple and robust through proxies; fine for a recruiter console | Up to a few seconds of latency and some wasted requests | SSE driven by the outbox relay / event bus |
| **API / worker split by latency class** (`worker-pipeline`, `worker-realtime`) rather than one service per feature | Interactive work (replies, interview) is isolated from heavy batches with two processes, not six | Features in one group share a process and scale together | One worker deployment per feature with autoscaling on queue depth (`WORKER_FEATURES` already supports it) |
| **In-house LLM gateway** instead of LiteLLM / Portkey | No extra network hop or service; routing uses agent metadata; fully unit-tested | We own retries, breaker, budget and pricing tables | Adopt a managed gateway if many teams/models need central keys, quotas and analytics |
| **MCP server via the public REST API** rather than direct DB access | Same validation, state machines, HITL rules and blind views as the UI; no second write path | An extra hop; MCP can only do what the API exposes | Keep it; add OAuth per user and scoped tokens |
| **`prisma db push`** instead of migrations | Fast iteration on a take-home | No migration history or safe rollbacks | `prisma migrate` with reviewed SQL, expand/contract migrations |
| **Simulators** for email and sourcing (25 fictional profiles, inbox simulator) | The demo is self-contained and never contacts real people | Adapters are not exercised against real APIs (an optional live web adapter hook exists) | Real adapters (ATS, email provider, sourcing APIs) behind the same interfaces, with rate limits and consent tracking |
| **JWT access tokens only** (no cookies, sessions or refresh tokens), stored per tab in `sessionStorage` | Stateless API, no CSRF surface, one auth path for the web app, MCP and scripts | A stolen token is valid until it expires (deactivation takes up to a minute); XSS could read it, hence the strict nonce CSP; users log in again after `JWT_EXPIRES_IN` | SSO (OIDC) with short-lived tokens + refresh rotation, per-user MCP OAuth, tenant isolation |
| **Blind matching**: recruiters do not see names at gate 1 | Reduces bias at the moment of the contact decision | Recruiters can't use legitimate context (e.g. a referral) at that step | Keep blind-by-default and add an audited "reveal" action |
| **Chat-only interview** behind an `InterviewModalityAdapter` | Ships the adaptive logic now; voice and video plug into the same port | No voice/video yet; chat is easier to game (integrity signals help but are heuristic) | Voice (STT/TTS) and WebRTC adapters, proctoring signals as integrity metadata |
| **Strong vs cheap model routing** per purpose | Quality where it matters (extraction, scoring, drafting) and low latency/cost for classification and planning | Two models to evaluate and monitor; a cheap-tier misclassification is possible | Route on measured eval results, add confidence-based escalation to the strong tier |

---

## Testing

```bash
npm test                 # all workspaces (Vitest; infra-free: memory data, memory queues, mock LLM)
npm run typecheck        # tsc across shared, api, mcp, web
npm run build            # prisma generate + tsc (api), next build (web)
npm run smoke            # boots its own memory-mode API on :4199 and walks the whole happy path over real HTTP
SMOKE_API_URL=http://localhost:4000/api SMOKE_WEB_URL=http://localhost:3000 npm run smoke   # against running servers, incl. 14 web routes + security headers
```

**Results at the time of writing:** 300 tests, all passing: `@platform/shared` 75 (7 files), `@platform/api` 164
(20 files), `@platform/mcp` 61 (5 files). Smoke: 23 steps passed (24 with the web routes and security headers).
Web production build, `prisma validate` and the MCP live check (stdio, 19 tools) also pass.

The smoke test logs in as each role and checks default-deny along the way: no / garbage token → 401, bad password
and unknown e-mail → the same 401, recruiter → `/api/users` 403, client → approve / sign-off / pipeline 403, another
client's job and report → 404, `approvedBy` taken from the token even when the body says otherwise, revoked
interview link → 410, deactivated user → login 401, and the login rate limit → 429.

| Suite (`apps/api/test/`) | What it proves |
|---|---|
| `architecture.test.ts` | No feature-to-feature imports, shared is app-agnostic, a single composition root, web never imports API source; includes a self-test of the import detector |
| `batch-sourcing-matching.test.ts` | Cron, threshold and manual batches; provenance; an LLM-input spy proving no PII reaches the model; verdicts, evidence verification, fairness notes; idempotent replays and re-sourcing |
| `outreach-state-machine.test.ts` | `OUTREACH_SENT → ACKNOWLEDGED → SLOT_SELECTED`; duplicate approve and replayed events never double-email; DECLINE / QUESTION; schedule 404 / 410 / 409 |
| `interview-client-report.test.ts` | Adaptive interview (probe / step-up); a strong scripted candidate scores 85-92 and a weak one ≤ 30; briefs with gate 2 on and off; decisions |
| `full-pipeline.e2e.test.ts` | `POST /jobs` → … → `HIRED` through every state in order with all six agents traced; the demo seed |
| `reliability.test.ts` | Outbox survives a relay failure; FAILED after max attempts; a failing subscriber retries alone and lands in the DLQ; `NotReadyError` retry; `transitionMatch` ownership, CAS and rollback; correlation id from HTTP to AgentRun/AuditLog |
| `workers-split.test.ts` | `WORKER_FEATURES` parsing; a worker runs only its features and still fans events out to the others' queues; readiness; model/route defaults |
| `core.test.ts` | Error mapping, config defaults, agent-run and audit endpoints, pipeline summary, fixed test clock |

Each feature also has unit and API tests next to its code (`src/features/*/**/*.test.ts`). `packages/shared` tests
cover the queue drivers, event bus, state machine, PII redactor and the LLM gateway (retries, breaker, fallback,
budget, routing, refusal/truncation). `apps/mcp` tests run every tool against fixtures recorded from the real API.

---

## Drive it from Claude (MCP)

`apps/mcp` exposes the platform to Claude: **19 tools** (list/approve/reject matches, run sourcing, sign off reports,
read agent traces, …), **2 resources** and **2 prompts** (`triage_approvals`, `job_status_report`). It only calls the
public REST API, and match data stays blind. Start the API first (`npm run dev:api`).

The MCP server signs in to the API as one account: `PLATFORM_API_EMAIL` + `PLATFORM_API_PASSWORD` (it logs in at
start-up and again once if the token expires) or a pre-issued `PLATFORM_API_TOKEN`. Approvals and sign-offs are
recorded under that account, so the tools have no "recruiter" argument. Use a recruiter account (admin for the gate 2
tool); the demo recruiter works locally.

**Claude Code** (from the repo root):

```bash
claude mcp add talent-platform -e PLATFORM_API_URL=http://localhost:4000/api \
  -e PLATFORM_API_EMAIL=recruiter@demo.test -e PLATFORM_API_PASSWORD=demo-pass-2026 -- npx tsx apps/mcp/src/main.ts
```

**Claude Desktop** (`claude_desktop_config.json`, absolute paths):

```json
{
  "mcpServers": {
    "talent-platform": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/REPO/node_modules/tsx/dist/cli.mjs", "/ABSOLUTE/PATH/TO/REPO/apps/mcp/src/main.ts"],
      "env": {
        "PLATFORM_API_URL": "http://localhost:4000/api",
        "PLATFORM_API_EMAIL": "you@agency.test",
        "PLATFORM_API_PASSWORD": "your-password"
      }
    }
  }
}
```

**Over HTTP:** `npm run build -w @platform/mcp` once (`npm start` runs the bundled `dist/main.js`; the stdio
commands above use tsx and need no build), then `MCP_TRANSPORT=http MCP_AUTH_TOKEN=change-me npm start -w @platform/mcp`, then
`claude mcp add --transport http talent-platform http://localhost:4100/mcp --header "Authorization: Bearer change-me"`.
Try: *"Triage the pending approvals for the Frontend Engineer job."* More detail in
[`apps/mcp/README.md`](apps/mcp/README.md).

---

## Project status

### Done
- All six agents, both HITL gates, blind matching with verified evidence, the adaptive interview, the client brief and
  portal, the recruiter console and candidate simulator.
- Reliability: transactional outbox, per-subscriber retries + DLQ, central ownership-checked transitions, correlation
  ids, structured logging.
- LLM gateway with routing, retries, breaker, fallback, limits, budget and caching.
- API/worker split (`RUN_WORKERS`, `WORKER_FEATURES`, `src/worker.ts`), `/api/ready`, Compose topology with Redis
  persistence, an MCP server.

### Verified in CI (GitHub Actions, every push)
- typecheck, lint, 300 tests, build and the smoke test (memory mode); `npm audit` (critical, production deps).
- Docker builds of the api, web and mcp images.
- Integration on Postgres 16 (pgvector) + Redis 7: `prisma migrate deploy`, drift check, seed, bundled API in
  prisma + bullmq mode with `NODE_ENV=production`, `/health` + `/ready`, and the 23-step smoke test.

### Verified (on the development machine: Windows, Node 20)
- `npm run typecheck` (4 workspaces), `npm run lint` (0 problems), `npm test` (300 tests), `npm run build` (bundled API,
  worker and MCP via tsup + Next.js production build), `npx prisma validate`.
- `npm run smoke` (memory mode, 23 steps incl. the auth/role negative checks) and the same smoke against a running API
  + production web build including 14 web routes and their security headers.
- Headless Chrome (CDP) against the production web build: login, `next` redirect (and an open-redirect attempt),
  role-gated pages and controls, sign-out, expired-session logout, public candidate pages, and **no CSP violations**.
- MCP live check over stdio against a running API.

### Not verified (be aware)
- **Full Docker Compose stack**: CI builds all three images, but `docker compose up` with the multi-container worker
  split has not been run end to end.
- **Postgres + BullMQ beyond the smoke path**: CI's integration job applies the migrations on Postgres 16 + pgvector,
  checks for schema drift, runs the bundled API in prisma + bullmq mode with `NODE_ENV=production` and passes the
  23-step smoke test. The unit suites still run on the memory drivers, so prisma-only edge cases (erasure's raw SQL,
  retention, concurrency under load) are covered only by that smoke run. No load test.
- **Real-LLM mode**: the gateway is unit-tested with fake providers; no end-to-end run against the Anthropic/OpenAI
  APIs was done for this submission, so prompt quality with real models is unmeasured.
- **Browser E2E suite**: the auth and role flows were clicked through once in headless Chrome (see Verified), but there
  is no committed Playwright suite yet, so the full recruiter journey in the browser is not regression-tested.
- **Dependency advisories**: `npm install` reports 7 high / 1 moderate `npm audit` advisories, all in transitive
  dependencies of `prisma`, `next`, `zod` and `openai`. Every fix requires a major-version upgrade, so they are
  deferred (see Roadmap) rather than force-fixed; none affect the local memory-mode demo.

### Roadmap
- Realtime push (SSE from the event bus) instead of polling.
- Read replica / read models for the dashboards.
- HNSW (ANN) index for candidate shortlisting at scale.
- Object storage for resumes, transcripts and attachments.
- SSO (OIDC), refresh-token rotation and multi-tenancy; per-user MCP OAuth.
- OpenTelemetry traces and metrics (correlation ids are already in place).
- `prisma migrate` migrations instead of `db push`.
- Run the suites against PGlite / testcontainers so the Prisma paths are tested.
- A generated OpenAPI spec and typed client for web and MCP.
- An eval harness for real-model quality (golden sets, LLM-as-judge, regression gates).
- Real integrations (ATS, email, sourcing APIs) behind the existing adapters.
- Voice and video interview adapters.
- Dependency major upgrades (Prisma, Next.js 16, Zod 4, OpenAI SDK) to clear the `npm audit` advisories.

---

MIT licensed, see [LICENSE](LICENSE).
