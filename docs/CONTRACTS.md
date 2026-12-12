# Cross-Agent Build Contracts

The single source of truth that every build agent codes against. `plan.md` is the product spec; this file pins the
interfaces so features built in parallel fit together. If you must deviate, do NOT silently change it — report the
deviation in your final summary.

## 0. Environment constraints
- Node 20, **npm workspaces** (no pnpm). No Docker on the dev machine: `docker-compose.yml` must be correct, but
  `npm test` and `npm run typecheck` MUST pass with **no Postgres and no Redis running**.
- Infra-free mode: `QUEUE_DRIVER=memory` (in-process queue/event bus) and in-memory repository implementations.
  Vitest always runs in this mode. `MOCK_LLM_MODE=true` gives deterministic LLM output.
- Only the scaffold agent runs `npm install`. Feature/web agents must NOT run `npm install`; if a dependency is missing,
  say so in the final report.

## 1. Workspace layout
```
/package.json              npm workspaces: apps/*, packages/*; scripts: dev, build, test, typecheck, seed, smoke
/tsconfig.base.json
/docker-compose.yml        pgvector/pgvector:pg16, redis:7, api, web
/.env.example
/packages/shared           package name "@platform/shared"
/apps/api                  package name "@platform/api"   (Fastify, Prisma, BullMQ)
  prisma/schema.prisma
  prisma/seed.ts
  src/core/                composition root + cross-cutting contracts (NOT a feature)
    contracts.ts           event names, queue names, MatchState/JobState enums, FeatureContext, FeatureModule types
    container.ts           builds FeatureContext (prisma|memory, queue driver, llm, eventBus, auditLogger, agentRunLogger)
    observability/         GET /api/agent-runs, GET /api/audit-logs
    server.ts              Fastify bootstrap; registers every feature module
    workers.ts             starts the workers + cron of WORKER_FEATURES (declares the rest, see §12)
    outbox/                outbox relay (OutboxEvent rows -> EventBus)
  src/main.ts              HTTP entrypoint (+ in-process workers when RUN_WORKERS) + outbox relay
  src/worker.ts            worker entrypoint (no HTTP): WORKER_FEATURES workers + outbox relay
  src/features/<name>/{domain,agent,workers,repository,api}/ + index.ts
  test/                    cross-feature Vitest suites (the 4 required tests)
/apps/web                  package name "@platform/web"   (Next.js 15 App Router, Tailwind, shadcn/ui)
/apps/mcp                  package name "@platform/mcp"   (MCP server; talks only to the REST API)
```

### Import rules (enforced by test/architecture.test.ts)
- `packages/shared` imports nothing from `apps/*`.
- `apps/api/src/features/X/**` may import: `@platform/shared`, `../../core/contracts` (types/constants only), its own files,
  npm packages. NEVER `features/Y/**`.
- Only `src/core/server.ts`, `src/core/workers.ts`, `src/core/container.ts` and `test/**` may import feature `index.ts` files.
- Needed a DTO another feature has? Re-declare it in your own `domain/`.

## 2. `@platform/shared` exports
`BaseAgent`, `ToolRegistry`, `defineTool`, `LLMProvider` (interface) + `createLLMProvider({ mode })` with
`AnthropicProvider`, `OpenAIProvider`, `MockLLMProvider` (deterministic; supports registering per-tool/per-prompt
handlers so features can supply mock structured outputs), `embed(text) -> number[]` (1536-dim; mock = deterministic
hashed bag-of-words, normalized), `cosineSimilarity`, `QueuePrimitive` (BullMQ driver + memory driver; `add(name, data,
{ jobId })` dedupes on jobId in BOTH drivers; `repeat({ every })` for cron), `EventBus` (publish/subscribe, backed by
QueuePrimitive), `StateMachine<S, E>` (declarative transitions, throws `InvalidTransitionError`), `PIIRedactor`
(emails, phones, URLs, names-if-given, gender pronouns, age/DOB, photo URLs, addresses -> `[REDACTED_*]`, returns
`{ text, redactions }`), `AuditLogger` + `AgentRunLogger` interfaces (with memory + sink impls), Zod helpers
(`parseOrThrow`, `zId`, `zIsoDate`), `createId()`, `sha256`.

`BaseAgent` contract: `run(input, ctx)` -> wraps execution, measures `latency_ms`, sums `tokens_used`, captures
`tool_calls_json`, writes an AgentRun record (`agent_name, feature_name, batch_id, job_id, candidate_id, tool_calls_json,
tokens_used, latency_ms, status: SUCCESS|FAILED, error`) via the injected `AgentRunLogger`, rethrows on failure.

## 3. State machines (`src/core/contracts.ts`)
JobState: `DRAFT -> ACTIVE_SOURCING <-> PAUSED -> CLOSED` (ACTIVE_SOURCING -> CLOSED allowed).
MatchState: `SOURCED -> MATCHED -> PENDING_HITL_APPROVAL -> OUTREACH_SENT -> ACKNOWLEDGED -> SLOT_SELECTED ->
INTERVIEW_IN_PROGRESS -> SCORED -> CLIENT_NOTIFIED -> HIRED | REJECTED`. `REJECTED` reachable from MATCHED,
PENDING_HITL_APPROVAL, OUTREACH_SENT (candidate DECLINE), SCORED, CLIENT_NOTIFIED. Contracts export the transition table;
features build their own `StateMachine` from it.

## 4. State ownership (who writes which transition)
| Transition | Owner feature |
|---|---|
| Job DRAFT -> ACTIVE_SOURCING (after decomposition), PAUSED/CLOSED | onboarding |
| create SourcingBatch, SourcedCandidate rows | sourcing |
| JobMatch create (SOURCED) -> MATCHED -> PENDING_HITL_APPROVAL, approve/reject (HITL 1) | matching |
| PENDING_HITL_APPROVAL(approved) -> OUTREACH_SENT -> ACKNOWLEDGED -> SLOT_SELECTED; DECLINE -> REJECTED | outreach |
| SLOT_SELECTED -> INTERVIEW_IN_PROGRESS -> SCORED | interview |
| SCORED -> CLIENT_NOTIFIED (HITL 2 sign-off if enabled) -> HIRED / REJECTED | client-feedback |

A feature may READ any table (persisted state is the integration surface) but only WRITES the rows/transitions it owns.
Since round 2 this is enforced in code: `MATCH_OWNERSHIP` (core/contracts) maps every `from -> to` match transition to
its owner, and every JobMatch state change goes through `transitionMatch(ctx, { feature, matchId, from, to, ... })`,
which rejects illegal (`InvalidTransitionError`, 409) and unowned (`TransitionOwnershipError`, 403) transitions and
commits state + audit row + outbox events atomically (see §12).
(Exception: the matching approve route records `approvedBy/approvedAt` and publishes `OUTREACH_APPROVED`; the state
moves to OUTREACH_SENT only when outreach actually sends.)

## 5. Events (EventBus) and queues
| Event | Payload | Publisher | Consumer |
|---|---|---|---|
| `JOB_ONBOARDED` | `{ jobId }` | onboarding | sourcing (batch threshold counter) |
| `SOURCING_BATCH_COMPLETED` | `{ batchId, jobIds, sourcedCandidateIds }` | sourcing | matching |
| `MATCH_PENDING_APPROVAL` | `{ matchId, jobId, candidateId }` | matching | (UI/audit) |
| `OUTREACH_APPROVED` | `{ matchId }` | matching (approve route) | outreach |
| `CANDIDATE_REPLIED` | `{ threadId, messageId }` | outreach (reply route) | outreach worker |
| `INTERVIEW_SLOT_SELECTED` | `{ matchId, slotId }` (no token since 13.5) | outreach | interview (optional pre-warm) |
| `INTERVIEW_SCORED` | `{ matchId, sessionId }` | interview | client-feedback |
| `CLIENT_REPORT_DELIVERED` | `{ matchId, reportId }` | client-feedback | (UI/audit) |

Queue names: `onboarding`, `sourcing`, `matching`, `outreach`, `interview`, `client-feedback`; the EventBus uses
`domain-events` plus one delivery queue per subscriber, `domain-events.<subscriber>` (see §12).
Idempotency jobIds: `source:{batchId}`, `match:{jobId}:{sourcedCandidateId}`, `outreach:{matchId}:initial`,
`reply:{messageId}`, `slotlink:{matchId}`, `report:{matchId}`. Re-running must never double-send email.

Sourcing triggers: repeatable cron `SOURCING_CRON_EVERY_MS` (default 300000), batch threshold
`SOURCING_BATCH_THRESHOLD` (default 3 JOB_ONBOARDED since last batch), and manual `POST /api/sourcing/batches/run`.

Interview token handoff: outreach generates `interviewToken` when the candidate picks a slot and stores its SHA-256
hash on the `InterviewSlot` row (`bookedMatchId`, `interviewTokenHash`). The interview feature resolves
`/interview/:token` by hashing the token, reading `InterviewSlot` and lazily creates the `InterviewSession`. Schedule
tokens: `OutreachThread.scheduleTokenHash`, expires after `SCHEDULE_LINK_TTL_HOURS` (default 72). See 13.5.

## 6. FeatureModule contract
```ts
export interface FeatureContext {
  db: PrismaClient | null;          // null in memory mode
  mode: 'prisma' | 'memory';
  memory: MemoryStore;              // shared in-memory tables (used when mode === 'memory')
  llm: LLMProvider; eventBus: EventBus; queue: QueueFactory;  // queue(name) -> QueuePrimitive
  audit: AuditLogger; agentRuns: AgentRunLogger; config: AppConfig; clock: () => Date;
}
export interface FeatureModule {
  name: string;
  registerRoutes(app: FastifyInstance, ctx: FeatureContext): Promise<void>;
  registerWorkers(ctx: FeatureContext): Promise<void>;   // subscribe to events / start workers / cron
}
```
Each `features/<name>/index.ts` exports `createXFeature()` (e.g. `createOnboardingFeature`) returning a FeatureModule.
Repositories are an interface in `repository/` with a `Prisma*Repository` and an `InMemory*Repository`; the memory impl
reads/writes `ctx.memory` (the `MemoryStore` type in `core/contracts.ts` has one array per Prisma model, same field names).
Pick the impl via `ctx.mode`.

## 7. HTTP API (Fastify, prefix `/api`, JSON, Zod-validated)
- onboarding: `POST /jobs` {title, client, rawDescription, constraints{location, remote, minYears?, salaryRange?}} ->
  Job; `GET /jobs`; `GET /jobs/:id` (with criteria + rubric); `PATCH /jobs/:id/status` {status}
- sourcing: `POST /sourcing/batches/run` {jobIds?}; `GET /sourcing/batches`; `GET /sourcing/batches/:id`;
  `GET /sourcing/candidates?batchId=`
- matching: `GET /matches?jobId=&state=`; `GET /matches/:id` (evidence, rubric scores, verdict, fairness notes, redacted
  profile); `POST /matches/:id/approve` {recruiter, note?}; `POST /matches/:id/reject` {recruiter, reason}
- outreach: `GET /inbox` (all candidate threads, newest first); `GET /outreach/threads/:id`;
  `POST /outreach/threads/:id/reply` {body}; `POST /outreach/threads/:id/simulate-reply` {intent:
  POSITIVE_ACK|DECLINE|QUESTION}; `GET /schedule/:token` (slots, job, expiry); `POST /schedule/:token` {slotId}
- interview: `GET /interview/:token` (session, messages, status); `POST /interview/:token/start`;
  `POST /interview/:token/messages` {content} -> {reply, done, turn}; `GET /interview/sessions/:id/score`
- client-feedback: `GET /reports`; `GET /reports/:id`; `POST /reports/:matchId/signoff` {recruiter};
  `POST /reports/:id/decision` {decision: HIRED|REJECTED}; `GET /settings/hitl`; `PUT /settings/hitl` {gate2Enabled}
- core: `GET /health` (liveness); `GET /ready` (readiness: Postgres + Redis pings, LLM gateway breaker state; 503 when
  not ready); `GET /agent-runs?jobId=&candidateId=&batchId=&matchId=&agentName=&featureName=&correlationId=&limit=`;
  `GET /audit-logs?entityId=&entityType=&actor=&correlationId=&limit=`; `GET /pipeline/summary` (counts per
  MatchState and JobState)

Errors: `{ error: { code, message } }` with proper status codes (400 validation, 404, 409 invalid transition).

## 8. Prisma models (apps/api/prisma/schema.prisma)
`Job, SourcingBatch, SourcedCandidate, JobMatch, OutreachThread, OutreachMessage, InterviewSlot, InterviewSession,
InterviewMessage, ClientReport, AgentRun, AuditLog, AppSetting`, plus (round 2) `OutboxEvent` and `DeadLetter`. Embeddings: `Unsupported("vector(1536)")?` columns on
Job and SourcedCandidate with raw-SQL similarity; also store `embeddingJson Json?` so the memory path works.

## 9. Testing conventions
Vitest; tests live in `apps/api/src/features/<name>/**/*.test.ts` (feature unit tests) and `apps/api/test/` (the 4
required suites). All tests build context via `createTestContext()` from `src/core/container.ts`
(memory mode, mock LLM, fixed clock).

## 10. Scaffold notes (Phase 1) - binding for feature/web agents
**Module system:** ESM everywhere (`"type": "module"`), TS `moduleResolution: "Bundler"`, extensionless relative
imports, run with `tsx`. `@platform/shared` is consumed as TS source (its `exports` point at `src/index.ts`) - no build step.
Commands: `npm run typecheck`, `npm test` (root, all workspaces), `npm test -w @platform/api`.

**Deviations / additions vs. sections 1-9**
- `MATCH_TRANSITIONS` additionally allows `SOURCED -> REJECTED` (hard-constraint fail) and `ACKNOWLEDGED -> REJECTED`.
- Feature `*.test.ts` files may import `core/container` (`createTestContext`) and `apps/api/test/helpers.ts`; they still
  must not import sibling features. Non-test feature code imports only `core/contracts` from core.
- New env `DATA_DRIVER=prisma|memory` (defaults to prisma iff `DATABASE_URL` is set). Also `RUN_WORKERS`, `API_PORT`,
  `API_HOST`, `CORS_ORIGINS`.
- EventBus rides an internal queue named `domain-events` (`EVENTS_QUEUE`). ~~Subscriber errors are logged, not
  redelivered~~ - superseded in round 2 (§12): each subscriber has its own delivery queue, handler errors are rethrown
  and retried, and exhausted deliveries are dead-lettered. Subscribers should still just enqueue work on their own
  queue with an `IDEMPOTENCY.*` jobId.
- The BullMQ driver encodes `:` in jobIds as `__` (BullMQ forbids `:`); the memory driver keeps them as they are.
- AgentRun has extra columns: `matchId, model, input, output, startedAt, finishedAt`.
- `light-my-request` is pinned to 6.6.0 (the newer release needs `cookie@2`, which requires Node 22).

**HTTP conventions**
- `FeatureModule.registerRoutes(app)` gets a scope that already has the `/api` prefix, so declare `app.get('/jobs')`.
- List endpoints return `{ items: T[] }`; single resources return the object itself.
- Throw shared errors (`NotFoundError` 404, `ValidationError` 400 via `parseOrThrow`, `ConflictError` 409,
  `InvalidTransitionError` 409, `GoneError` 410). Any `AppError` maps to `{ error: { code, message, details? } }`.
  Empty JSON bodies parse to `{}`.

**Platform cheat-sheet**
- Repository choice: `byMode(ctx, { prisma: (db) => new PrismaXRepo(db), memory: (m) => new InMemoryXRepo(m, ctx.clock) })`
  (from `core/contracts`). Memory rows are Prisma row types: fill every non-relation field (nullable -> `null`).
- State: `StateMachine.fromTable('match', MATCH_TRANSITIONS).transition(from, to)` throws `InvalidTransitionError`.
- Agents: `class X extends BaseAgent<I, O> { name; featureName; execute(input, exec) }` built from
  `{ llm: ctx.llm, agentRuns: ctx.agentRuns, clock: ctx.clock }`. Use `exec.structured(defineTool({...zod}), { system,
  messages })` for structured output; `exec.recordToolCall(...)` for non-LLM tools; `agent.run(input, { jobId,
  candidateId, batchId, matchId })`.
- Mock LLM: `ctx.llm` is a `MockLLMProvider` in mock mode. A feature registers its deterministic outputs during
  `registerWorkers`/construction when `ctx.llm instanceof MockLLMProvider` and `!ctx.llm.hasToolHandler(name)`:
  `ctx.llm.onTool('tool_name', ({ lastUserMessage, system, transcript }) => toolInput)`; text uses `onPrompt(regex, fn)` /
  `onText(fn)`. Without a handler, a forced tool returns a schema-derived default.
- Queues: `ctx.queue(QUEUES.X).add(name, data, { jobId: IDEMPOTENCY.x(...) })`, `.process(handler)` (once per queue),
  `.repeat(name, data, { every, key })`. In tests, timers are off; fire cron with
  `(ctx.queue.queues.get(name) as MemoryQueue).triggerRepeat(key)`.
- Tests: `const { app, ctx, close } = await buildTestApp()` (from `apps/api/test/helpers.ts`; workers registered),
  then `app.inject(...)`, then `await ctx.settle()` to drain all queues/events. `ctx.advanceTime(ms)` / `ctx.setNow()`.
  The clock is fixed at `2026-12-11T09:00:00Z`. Agent runs and audit logs land in `ctx.memory.AgentRun` / `ctx.memory.AuditLog`.
- Embeddings: `embed(text)` (1536-dim) + `cosineSimilarity`; store `embeddingJson`. In prisma mode, write the
  `vector` column with `$executeRaw` and `toPgVector(vec)`.
- PII: `new PIIRedactor().redact(text, { names: [fullName] })` / `.redactObject(obj, { names, dropKeys })`.

## 11. Integration notes (Phase 3) - as built
**Ownership exceptions / extra routes**
- sourcing writes `Job.lastSourcedAt` when a batch finishes (the only Job column not owned by onboarding).
- onboarding adds `POST /jobs/:id/onboard` (retry decomposition for a DRAFT job). `POST /jobs` runs the
  OnboardingAgent synchronously and returns the job with `onboardingError` (job stays DRAFT on LLM failure).
- client-feedback `GET /reports/:id`, `POST /reports/:id/signoff` and `POST /reports/:id/decision` accept a
  **reportId or a matchId**. `GET /reports/:id` embeds `auditTrail: {kind: AGENT_RUN|HITL_DECISION|AUDIT, at, actor,
  action, detail, refId}[]` (oldest first) and `brief` (ClientBrief v1). `recommendation` is
  `ADVANCE_TO_FINAL | HOLD | DO_NOT_ADVANCE`.

**Views**
- Match views (`GET /matches`, `/matches/:id`) are **blind**: no name/email/phone/links. They carry `jobTitle`,
  `rubricScores[]`, `hardConstraints[]`, `evidence[]`, `fairnessNotes`, `redactedProfile`, `candidate{headline,
  yearsExperience, skills}`, `gaps[]` (labelled, e.g. `"Missing must-have: NLP"`).
- `GET /interview/:token` is flat: `{sessionId, status, matchState, modality, currentTurn, maxTurns, done, job, slot,
  messages[]}`. `maxTurns` (6-8) is fixed when the session is created; start/messages return `{sessionId, reply, done,
  turn, maxTurns}`.
- `GET /schedule/:token` -> `{token, threadId, matchState, job{id,title,client}, candidateFirstName, expiresAt,
  slots[{id,startsAt,durationMinutes,label}], booked: null | {...slot, interviewToken, interviewUrl}}`; booking ->
  `{matchState, slot, interviewToken, interviewUrl}`. 404 unknown token, 410 expired, 409 already booked.
- `GET /inbox` items are summaries (`lastMessage`, `unreadCount`, `state`); `GET /outreach/threads/:id` has `messages[]`,
  `scheduleToken`, `bookedSlot`. Reply / simulate-reply return `201 {message}`.

**Score scales (explicit - no consumer may guess)**
| Value | Scale |
|---|---|
| `JobMatch.overallScore`, `ClientReport.matchScore` (rounded) | 0..100 |
| `JobMatch.vectorSimilarity` | cosine, -1..1 |
| matching rubric criterion `score` | 0..5 |
| `InterviewSession.caliberScore` + dimensions, `ClientReport.caliberScore` | 0..100 |
| intent / provenance confidences | 0..1 |

**Config / seed**
- `AppConfig.sourcingLiveWeb {enabled, endpoint, apiKey}` from `SOURCING_LIVE_WEB_ENABLED/_ENDPOINT/_API_KEY`.
- `src/core/seed/seed-platform.ts` `seedPlatform(app, ctx)` seeds through the public API + events (no feature imports).
  `npm run seed` (Postgres, in-process memory queues, idempotent) and memory-mode boot (`SEED_ON_BOOT`, default true
  when `DATA_DRIVER=memory`) both use it.

## 12. Round 2 - reliability, LLM gateway, split deployment, MCP (as built)

**Transactional outbox.** Features never call `eventBus.publish` directly after a write. Events are written as
`OutboxEvent` rows in the same transaction as the state change (`transitionMatch({ events })`, `Outbox.enqueue(tx, ...)`,
`Outbox.write(ctx, ...)`); the relay (`core/outbox/relay.ts`) publishes `PENDING` rows and marks them `PUBLISHED`.
Failed publishes back off exponentially (`availableAt`) and become `FAILED` after 10 attempts. Postgres relays claim rows
with `FOR UPDATE SKIP LOCKED`, so any number of relays may run; main.ts and worker.ts both start one
(`OUTBOX_POLL_MS`, `OUTBOX_BATCH_SIZE`). The idempotency key is stored as `{event}:{key}` and doubles as the bus job id,
so a republish after a crash is deduped. Tests drain the relay deterministically via `ctx.settle()`.

**Event delivery semantics (replaces §10's "logged, not redelivered").** `publish -> domain-events` (one job per event,
deduped by idempotency key) `-> dispatcher -> one delivery job per subscriber on domain-events.<subscriber>`.
At-least-once per subscriber: 5 attempts with exponential backoff, the handler error is rethrown, and after the last
attempt the queue error handler writes a `DeadLetter` row (queue, jobId, payload, error, attempts, correlationId).
A failing subscriber never blocks the others. A job that is re-enqueued with the id of a permanently failed job
replaces it. Workers that receive work too early throw `NotReadyError` (retried) instead of silently skipping it.

**Correlation ids.** `x-correlation-id` (or a generated `corr_*`) is echoed on every response, carried by
AsyncLocalStorage into outbox rows, event envelopes, queue jobs and finally `AgentRun.correlationId` /
`AuditLog.correlationId` (`?correlationId=` filters on both endpoints).

**API / worker split.** `RUN_WORKERS=false` makes `main.ts` HTTP-only; `src/worker.ts` (`npm run worker -w
@platform/api`) runs the workers of `WORKER_FEATURES` (comma list; default all; needs `QUEUE_DRIVER=bullmq` +
`DATA_DRIVER=prisma`). Because all workers share one `domain-events` queue, whichever worker dequeues an event fans it
out, so `startWorkers()` *declares* the subscriptions of the features it does not run (`EventBus.declare(event, name)`)
and their deliveries wait in their own queues for the owning worker. Subscriptions must therefore be named.
docker-compose runs `api` (HTTP), `worker-pipeline` (onboarding, sourcing, matching, client-feedback) and
`worker-realtime` (outreach, interview) from one image.

**LLM gateway** (`packages/shared/src/llm/gateway*.ts`). With `MOCK_LLM_MODE=false` and an API key, `ctx.llm` is an
`LLMGateway`: per-route model tier (strong `claude-opus-5-5` / cheap `claude-haiku-5-5` by default), effort, max_tokens
floor, call-class timeouts, retries with jitter (honours retry-after), per-provider circuit breaker, optional fallback
provider, RPM / in-flight limits, daily USD / token budget, prompt caching. Routes resolve
`metadata.routeKey -> <agent>.<purpose> -> <purpose> -> <agent> -> <feature> -> default`; core maps agents onto
purposes (`AGENT_LLM_ROUTES` in core/config.ts: Onboarding/Matching -> extract, ClientFeedback -> compose,
ScreeningSourcing -> plan, LiveInterview -> converse, its `plan` op -> converse + medium effort; Reachout uses
classify/answer/compose and the interview `score` op uses score). `LLM_MODEL_ROUTES` (JSON) overrides. Mock mode, and
a real mode without an API key, use `MockLLMProvider` directly (agents only register mock handlers on it).

**MCP server** (`apps/mcp`): 19 tools, 2 resources, 2 prompts over stdio or Streamable HTTP (bearer token). It calls
only the public REST API (`PLATFORM_API_URL`); `test/boundaries.test.ts` forbids importing api/web source.

## 13. Round 3 - authentication, authorization and production hardening (BINDING)

### 13.1 Authentication: JWT only
- Stateless **JWT access tokens** (HS256, `jose`). No server sessions, no cookies, no refresh tokens: when a
  token expires the client logs in again.
- Env: `JWT_SECRET` (>= 32 chars, **required when NODE_ENV=production**; process refuses to start otherwise; in
  development/test a fixed dev secret is used with a startup warning), `JWT_EXPIRES_IN` (default `8h`),
  `JWT_ISSUER` (default `open-hire-me`), `JWT_AUDIENCE` (default `open-hire-me-api`).
- Claims: `sub` (user id), `email`, `name`, `role` (`admin` | `recruiter` | `client`), `clientName`
  (only for role `client`; equals `Job.client`), `iss`, `aud`, `iat`, `exp`. Verification checks alg, iss, aud, exp.
- Transport: `Authorization: Bearer <jwt>` only.
- Passwords: Node `crypto.scrypt` (N=16384,r=8,p=1, 16-byte salt, 64-byte key) stored as
  `scrypt$N$r$p$saltB64$hashB64`; compared with `timingSafeEqual`. Login failures return a generic 401
  (`INVALID_CREDENTIALS`) and spend equal time for unknown emails.
- Endpoints:
  - `POST /api/auth/login` `{ email, password }` -> `200 { accessToken, tokenType: 'Bearer', expiresIn, user }`
  - `GET /api/auth/me` -> `{ user }` where `user = { id, email, name, role, clientName|null }`
  - `GET/POST /api/users` (admin): list / create users; `PATCH /api/users/:id` (admin): role, active flag.
- `User` model: `id, email (unique, lower-cased), name, role, clientName?, passwordHash, active (default true),
  lastLoginAt?, createdAt, updatedAt`. Inactive users cannot log in and their tokens are rejected (the auth
  hook re-loads the user, cached at most 60s).
- Demo users are seeded **only** by the demo seed (memory mode / SEED_ON_BOOT / prisma seed), never in
  production unless explicitly seeded: `admin@demo.test`, `recruiter@demo.test`, `client@demo.test`
  (clientName = the seeded demo job's client), password from `DEMO_USER_PASSWORD` (default `demo-pass-2026`).
  The boot banner prints them.

### 13.2 Authorization: default deny
- A global `onRequest` hook in `core/server.ts` authenticates every `/api/*` route. Routes opt out with
  `config: { public: true }`. Roles per route via `config: { roles: [...] }`. **Default when `roles` is absent:
  `['admin', 'recruiter']`**. Clients only reach routes that list `'client'` explicitly.
- `req.user` (typed via Fastify declaration merging) = `{ id, email, name, role, clientName }`.
- Public routes (no JWT): `GET /health`, `GET /ready`, `POST /api/auth/login`, candidate token routes
  (`GET/POST /api/schedule/:token`, `GET /api/interview/:token`, `POST /api/interview/:token/start`,
  `POST /api/interview/:token/messages`). Candidate tokens are the credential for those.
- Role matrix:
  - admin: everything, incl. `/api/users`, settings (gate 2 toggle), DLQ replay, data deletion.
  - recruiter: jobs, sourcing, matches, approve/reject, outreach (incl. simulated candidate replies),
    interviews, reports sign-off, agent runs, audit logs. NOT users / settings / deletion.
  - client: read jobs where `job.client === user.clientName`, their delivered reports, and record their
    HIRED/REJECTED decision for those. Anything else is 403; another client's job is **404** (no existence leak).
- **Identity comes from the token, never from the body.** `recruiter` fields in approve/reject/sign-off bodies
  are removed (ignored if sent); `approvedBy`/`rejectedBy`/audit `actor` = `req.user.email`.
- 401 `UNAUTHENTICATED` (missing/invalid/expired token), 403 `FORBIDDEN` (role). Same `errorBody` shape as today.

### 13.3 Hardening
- `@fastify/helmet` (API is JSON-only: strict defaults), explicit `bodyLimit` (`API_BODY_LIMIT_BYTES`, default
  1 MiB), `trustProxy` via `TRUST_PROXY` (default false).
- `@fastify/rate-limit`: global `RATE_LIMIT_MAX` per `RATE_LIMIT_WINDOW` (default 300 / 1 minute) per IP (per user
  when authenticated); login 10 / 15 min per IP+email; public candidate routes 60 / min per IP+token, interview
  messages 20 / min per token. Redis store when `QUEUE_DRIVER=bullmq`, in-memory otherwise.
  `RATE_LIMIT_ENABLED` (default true; tests set it false except the rate-limit tests).
- pino `redact`: `req.headers.authorization`, `req.headers.cookie`, `*.password`, `*.passwordHash`,
  `*.accessToken`, `*.token`, `*.email` inside request bodies.
- Candidate links: interview tokens get `expiresAt` (`INTERVIEW_LINK_TTL_HOURS`, default 168) and can be
  revoked (`POST /api/interviews/:sessionId/revoke-link`, recruiter); schedule + interview tokens are stored as
  SHA-256 hashes (raw token only ever returned once, at creation, to the code that emails it).
- Privacy: `DELETE /api/candidates/:id` (admin) erases a candidate's PII (anonymises SourcedCandidate, outreach
  message bodies, interview transcripts, report candidate sections), keeps scores/audit with a tombstone, writes an
  audit row `CANDIDATE_ERASED`. Retention job: `PII_RETENTION_DAYS` (default 180, 0 = off) erases candidates whose
  matches are all terminal (REJECTED/HIRED) and older than the window.

### 13.4 Auth & hardening - as built (API)
- **Code:** `src/core/auth/` (`password.ts` scrypt, `jwt.ts` jose HS256 signer/verifier, `users-repository.ts`
  prisma|memory via `byMode`, `users-service.ts` login/authenticate/user admin + 60s user cache, `hook.ts`
  default-deny `onRequest`, `routes.ts` `/auth/*` + `/users`, `rate-limit.ts`). Prisma `User` model + `UserRole`
  enum; `MemoryStore.User`.
- **Feature-facing API (`core/contracts.ts`):** `AuthUser`, `UserRole`, `USER_ROLES`, `DEFAULT_ROUTE_ROLES`,
  `requireUser(req)`, `canSeeClientJob(user, job.client)`; Fastify declaration merging adds `req.user` and route
  `config: { public?, roles?, rateLimitPolicy?: 'login' | 'candidate' | 'candidate-message' }`. Features never
  import `@fastify/rate-limit`: they name a policy and core maps it.
- **Principal from the store, not the claims:** after JWT verification the hook re-loads the user (cache <= 60s,
  invalidated on `PATCH /users/:id`), so role changes / deactivation apply without waiting for expiry.
  Admin passes every role check. Unmatched URLs fall through to 404; `OPTIONS` (CORS preflight) is never
  authenticated. 401 responses carry `WWW-Authenticate: Bearer`.
- **Deviation:** `GET /api/settings/hitl` is readable by staff (admin + recruiter: the recruiter UI shows the gate
  state); `PUT /api/settings/hitl` is admin-only.
- **Identity fields removed from bodies** (ignored if sent): approve/reject `recruiter`, sign-off `recruiter`,
  decision `decidedBy`, settings `updatedBy`, sourcing `requestedBy`. `POST /jobs` `createdBy` and
  `PATCH /jobs/:id/status` `actor` are still accepted by the schema but overwritten with `req.user.email`.
- **Client scoping:** `GET /jobs` filters by `Job.client` in the repository (`JobListFilter.client`);
  `GET /jobs/:id` -> 404 for other clients; `GET /reports` / `GET /reports/:id` / `POST /reports/:id/decision`
  only for DELIVERED reports of the client's jobs (else 404). Clients get 403 on everything else.
- **Extra user-admin rules:** passwords >= 12 chars (`POST /users`, `PATCH` password); `role: client` requires
  `clientName`; an admin cannot change their own role or deactivate themselves (409); password hashes are never
  returned; `USER_CREATED` / `USER_UPDATED` audit rows.
- **Config:** `AppConfig.auth { jwtSecret, jwtSecretIsDevDefault, jwtExpiresIn, jwtIssuer, jwtAudience,
  demoUserPassword }`, `AppConfig.security { bodyLimitBytes, trustProxy, rateLimit { enabled, max, window } }`.
  `loadConfig` throws in production when `JWT_SECRET` is missing, < 32 chars or equals the built-in dev secret.
  `TRUST_PROXY` accepts true/false, a hop count or a CIDR/IP list. `testConfig()` disables rate limiting.
- **Rate limiting:** global limit keyed `user:<id>` when authenticated else `ip:<ip>`; candidate tokens and login
  emails are SHA-256 hashed before they become store keys. Redis store (`REDIS_URL`) when `QUEUE_DRIVER=bullmq`,
  fail-open on Redis errors (`skipOnError`). 429 body: `{ error: { code: 'RATE_LIMITED', message } }`.
- **Demo users:** `src/core/seed/demo-users.ts`; `DEMO_RECRUITER` is now `recruiter@demo.test` (was
  `demo.recruiter@agency.test`); `DEMO_ADMIN`, `DEMO_CLIENT` (clientName = `DEMO_JOBS[0].client`, "Acme
  Payments"). `seedPlatform()` ensures them and drives the API with a recruiter token; the banner lists them
  (the password is printed only when it is the default).
- **Tests:** `buildTestApp({ auth })` (default `'recruiter'`) auto-adds a Bearer token to `app.inject` calls that
  have no `authorization` header; `t.tokenFor(role, { clientName?, email? })`, `t.authHeader(...)`. The users it
  creates share `TEST_USER_PASSWORD`. `app.routeTable` lists every route (`test/auth.test.ts` asserts every
  non-public route is 401 without a token and pins the public allow-list).

### 13.5 Candidate links & privacy - as built (API)
- **Token hashing.** Schedule and interview tokens (`createToken(24)`) are persisted only as SHA-256 hex:
  `OutreachThread.scheduleTokenHash`, `InterviewSlot.interviewTokenHash`, `InterviewSession.interviewTokenHash`
  (`hashToken()` / constant-time `tokenHashEquals()` in `core/contracts`; prisma looks up by the unique hash column).
  The raw token exists in the booking response and in the delivered email only (`OutreachMessage` body + metadata
  `scheduleUrl` / `interviewUrl` - the email copy is the delivery channel; it is wiped on erasure). Views
  (`GET /outreach/threads/:id` `scheduleToken`/`scheduleUrl`/`bookedSlot.interviewUrl`, `GET /inbox` `scheduleUrl`,
  `GET /schedule/:token` `booked.interviewToken|interviewUrl`) recover the link from the delivered message and return
  it only while its hash is still the live one; hashes are never returned. `INTERVIEW_SLOT_SELECTED` carries no token
  (pre-warm resolves the slot by id). A slot-link retry never rotates the token under an already-sent email.
- **Interview link lifetime.** `InterviewSession.linkExpiresAt` = max(booking + `INTERVIEW_LINK_TTL_HOURS` (168),
  slot end + 24h), computed from the slot even before the session exists. `linkRevokedAt` / `linkRevokedBy`.
  Candidate routes answer **410 `LINK_EXPIRED`** / **410 `LINK_REVOKED`**; expired schedule links now answer
  410 `LINK_EXPIRED` (was `GONE`). Staff routes (`/interview/sessions/:id/score`, reports, matches) are unaffected.
- **`POST /api/interviews/:sessionId/revoke-link`** (roles admin, recruiter; `features/interview/api/link-routes.ts`)
  -> `200 { sessionId, matchId, status, linkExpiresAt, linkRevokedAt, linkRevokedBy, alreadyRevoked }`; idempotent;
  audit `INTERVIEW_LINK_REVOKED` (actor = `req.user.email`) written once.
- **Erasure design: core privacy module** (`src/core/privacy/`: `erasure.ts`, `scrub.ts`, `routes.ts`, `index.ts`).
  Erasure is a cross-cutting compliance write owned by core (like the outbox): one transaction (prisma) / one
  synchronous step (memory) over every table, so a candidate is never half-erased and no feature imports another.
  It is mounted like a FeatureModule (`createPrivacyModule()` in `createFeatureModules()`, name `privacy`, also a
  `WORKER_FEATURES` value - docker-compose runs it on `worker-pipeline`).
- **`DELETE /api/candidates/:id`** (role admin) -> `200 { candidateId, erasedAt, alreadyErased, activeMatches, counts }`;
  404 unknown; a second call returns `alreadyErased: true` and writes nothing. It anonymises: SourcedCandidate
  (name -> `Erased candidate`, email/profileUrl/headline/location null, externalId `erased:<id>`, rawProfile
  `{ erased: true }`, provenance scrubbed, embedding + embeddingJson null, **`erasedAt` tombstone**), JobMatch JSON
  (evidence/redactedProfile/... scrubbed; scores, verdict, state kept), OutreachThread (name/email null, schedule hash
  cleared), every OutreachMessage body (`[erased]`, metadata dropped, intent kept), InterviewSlot token hash cleared,
  InterviewSession (link revoked, plan/evidence/summary scrubbed; caliber score + breakdown kept), candidate
  InterviewMessages (`[erased]`; interviewer turns scrubbed), ClientReport `brief.candidate` -> `{ candidateId,
  firstName: 'Erased candidate', erased: true }` + transcript highlights dropped, and scrubs identifiers (name, email,
  links, external id, contact fields of the raw profile) out of AgentRun input/output/toolCalls, AuditLog (rows kept),
  OutboxEvent, DeadLetter and SourcingBatch stats. Audit row `CANDIDATE_ERASED` (entity SourcedCandidate, actor =
  `req.user.email`, metadata `{ reason, activeMatches, counts }`, no PII). `dedupeKey` (SHA-256) is kept as a
  suppression key: sourcing skips erased people and outreach never contacts an erased candidate.
- **Retention:** `PII_RETENTION_DAYS` (default 180; 0 = off). Repeatable job `pii-retention-sweep` on queue `privacy`
  (key `pii-retention`, daily) erases candidates (actor `system:pii-retention`, reason `retention`) that are not
  erased, last seen/updated before the cutoff and whose matches are all terminal (REJECTED / HIRED, or CLIENT_NOTIFIED
  with a recorded client decision) and untouched since the cutoff; a candidate without matches qualifies once stale.
- **Schema:** `SourcedCandidate.erasedAt`; `OutreachThread.scheduleToken` -> `scheduleTokenHash`;
  `InterviewSlot.interviewToken` -> `interviewTokenHash`; `InterviewSession.interviewToken` -> `interviewTokenHash`,
  + `linkExpiresAt`, `linkRevokedAt`, `linkRevokedBy`. Config: `AppConfig.interviewLinkTtlHours`, `piiRetentionDays`.
