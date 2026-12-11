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
/package.json              npm workspaces: apps/*, packages/*; scripts: dev, build, test, typecheck, seed, lint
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
    workers.ts             starts every feature's workers + cron
  src/features/<name>/{domain,agent,workers,repository,api}/ + index.ts
  test/                    cross-feature Vitest suites (the 4 required tests)
/apps/web                  package name "@platform/web"   (Next.js 15 App Router, Tailwind, shadcn/ui)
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
| `INTERVIEW_SLOT_SELECTED` | `{ matchId, slotId, interviewToken }` | outreach | interview (optional pre-warm) |
| `INTERVIEW_SCORED` | `{ matchId, sessionId }` | interview | client-feedback |
| `CLIENT_REPORT_DELIVERED` | `{ matchId, reportId }` | client-feedback | (UI/audit) |

Queue names: `onboarding`, `sourcing`, `matching`, `outreach`, `interview`, `client-feedback`.
Idempotency jobIds: `source:{batchId}`, `match:{jobId}:{sourcedCandidateId}`, `outreach:{matchId}:initial`,
`reply:{messageId}`, `slotlink:{matchId}`, `report:{matchId}`. Re-running must never double-send email.

Sourcing triggers: repeatable cron `SOURCING_CRON_EVERY_MS` (default 300000), batch threshold
`SOURCING_BATCH_THRESHOLD` (default 3 JOB_ONBOARDED since last batch), and manual `POST /api/sourcing/batches/run`.

Interview token handoff: outreach generates `interviewToken` when the candidate picks a slot and stores it on the
`InterviewSlot` row (`bookedMatchId`, `interviewToken`). The interview feature resolves `/interview/:token` by reading
`InterviewSlot` and lazily creates the `InterviewSession`. Schedule tokens: `OutreachThread.scheduleToken`, expires after
`SCHEDULE_LINK_TTL_HOURS` (default 72).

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
- core: `GET /health`; `GET /agent-runs?jobId=&candidateId=&batchId=&limit=`; `GET /audit-logs?entityId=&limit=`;
  `GET /pipeline/summary` (counts per MatchState and JobState)

Errors: `{ error: { code, message } }` with proper status codes (400 validation, 404, 409 invalid transition).

## 8. Prisma models (apps/api/prisma/schema.prisma)
`Job, SourcingBatch, SourcedCandidate, JobMatch, OutreachThread, OutreachMessage, InterviewSlot, InterviewSession,
InterviewMessage, ClientReport, AgentRun, AuditLog, AppSetting`. Embeddings: `Unsupported("vector(1536)")?` columns on
Job and SourcedCandidate with raw-SQL similarity; also store `embeddingJson Json?` so the memory path works.

## 9. Testing conventions
Vitest; tests live in `apps/api/src/features/<name>/**/*.test.ts` (feature unit tests) and `apps/api/test/` (the 4
required suites). All tests build context via `createTestContext()` from `src/core/container.ts`
(memory mode, mock LLM, fixed clock).
