# Role & Goal
You are a Staff Full-Stack & Applied AI Engineer. Build a production-grade, end-to-end **Agentic Talent Sourcing, Screening & Conversational Interview Platform** using a **Feature-Wise Shared-Primitive Architecture**.

Do not build a monolithic script or toy demo. Implement a deterministic, stateful, multi-agent platform with strict feature isolation, batch/cron sourcing pipelines, Human-in-the-Loop (HITL) guardrails, conversational AI interviewing, observability logs, and a full Recruiter + Candidate web UI.

---

# 1. Codebase Architecture: Feature-Wise Shared-Primitive Pattern
Enforce strict architectural boundaries across the monorepo (`/apps/api`, `/apps/web`, `/packages/shared`):

- **`/packages/shared` (Core Primitives Only):**
  - Houses pure, domain-agnostic primitives: `BaseAgent`, `ToolRegistry`, `LLMProvider` (supports real OpenAI/Anthropic API keys + deterministic `MOCK_LLM_MODE=true`), `QueuePrimitive` (BullMQ wrapper), `EventBus`, `StateMachine`, `PIIRedactor`, `AuditLogger`, and core Zod validation utilities.
  - **Rule:** `shared` must NEVER import from any feature module.
- **`/apps/api/src/features/*` (Self-Contained Feature Nests):**
  - Each domain capability lives in its own isolated feature folder (`onboarding`, `sourcing`, `matching`, `outreach`, `interview`, `client-feedback`).
  - **Rule:** Features NEVER import directly from sibling features. If two features need a similar domain DTO, adapter, or prompt helper (e.g., `CandidateProfileDTO` or `JobCriteriaAdapter`), **duplicate/adapt it locally inside that feature's own `domain/` folder** derived from `shared` primitives, and communicate across features strictly via persisted database state + domain events / BullMQ queues.
  - Each feature nest follows:
    ```text
    features/<feature-name>/
      ├── domain/        # Feature-local DTOs, Zod schemas, state rules (adapted from shared primitives)
      ├── agent/         # Agent definition, system prompt, and structured tool calls
      ├── workers/       # BullMQ async/batch consumers & cron triggers
      ├── repository/    # Scoped Prisma/Drizzle DB queries
      └── api/           # Fastify/Express route handlers
    ```

---

# 2. Tech Stack
- **Backend (`/apps/api`):** Node.js, TypeScript, Fastify, Zod, PostgreSQL + `pgvector` (Prisma or Drizzle ORM), Redis + BullMQ (with repeatable cron jobs + batch orchestration).
- **Frontend (`/apps/web`):** Next.js 15 (App Router), TypeScript, Tailwind CSS, shadcn/ui.
- **Infrastructure:** `docker-compose.yml` (Postgres with `pgvector`, Redis, API, Web) + `.env.example` + `README.md` with architecture and feature-boundary diagrams.

---

# 3. The 6-Agent Pipeline & State Machine
Track every job (`DRAFT` -> `ACTIVE_SOURCING` -> `PAUSED` -> `CLOSED`) and every candidate-job match (`SOURCED` -> `MATCHED` -> `PENDING_HITL_APPROVAL` -> `OUTREACH_SENT` -> `ACKNOWLEDGED` -> `SLOT_SELECTED` -> `INTERVIEW_IN_PROGRESS` -> `SCORED` -> `CLIENT_NOTIFIED` -> `HIRED` / `REJECTED`):

### Agent 1: `OnboardingAgent` (`features/onboarding`)
- **Trigger:** Recruiter submits raw Job Description (JD) + client constraints.
- **Action:** Uses structured tool calls to decompose the JD into searchable action items: boolean search queries, target titles, `must_have_skills`, `nice_to_have_skills`, `min_years_experience`, location/remote rules, weighted scoring rubric, and generates a `pgvector` embedding.
- **Output:** Publishes `JOB_ONBOARDED` event and marks the job eligible for batch sourcing.

### Agent 2: `ScreeningSourcingAgent` (`features/sourcing`)
- **Trigger:** Runs in **bulk for $N$ active jobs** via two mechanisms:
  1. Scheduled cron interval (e.g., every $X$ minutes via BullMQ repeatable job), OR
  2. Batch threshold trigger when a batch of newly onboarded jobs accumulates (plus a manual "Run Batch Sourcing Now" button in the UI for instant demoing).
- **Action:** Queries open social/professional recruitment sources via a clean `RecruitmentSourceAdapter` interface (implementing a realistic LinkedIn/GitHub/Open-Web talent search simulator with rich mock profiles + live web/API adapter hook).
- **Output:** Dumps raw discovered candidate profiles into a staging ingestion store (`sourced_candidates`) tagged with batch IDs and provenance metadata.

### Agent 3: `MatchingAgent` (`features/matching`)
- **Trigger:** Consumes newly dumped profiles from `sourced_candidates` in batch workers.
- **Action:**
  - Runs **PII Redaction** (`PIIRedactor` primitive) before scoring to prevent bias.
  - Performs hybrid verification against active jobs: vector similarity + hard constraint filtering + structured rubric evaluation with exact resume/profile evidence citations.
  - Flags `STRONG_MATCH`, `BORDERLINE`, or `REJECT` with bias/fairness audit notes.
- **HITL Gate 1:** Matched candidates enter `PENDING_HITL_APPROVAL`. Recruiter reviews evidence in the UI and clicks **Approve for Outreach** (or **Reject** with audit log).

### Agent 4: `ReachoutAgent` (`features/outreach`)
- **Trigger:** Recruiter approval (`OUTREACH_APPROVED`).
- **Two-Stage Conversational/Email Workflow:**
  - **Stage 4A (Initial Personalized Reachout):** Generates a tailored email referencing the candidate's specific background and the job's action items, dispatches it (persisted in an interactive **Candidate Inbox Simulator** in the UI), and sets state to `OUTREACH_SENT`.
  - **Stage 4B (Acknowledgement Detection $\rightarrow$ Slot Booking):** When the candidate replies/acknowledges interest (testable via a 1-click "Simulate Candidate Reply" or live reply box in the Candidate Inbox view), `ReachoutAgent` classifies intent (`POSITIVE_ACK` vs `DECLINE` vs `QUESTION`). On `POSITIVE_ACK`, it automatically sends a time-bound **Interview Slot Selection Link** (`/schedule/:token`). Once the candidate picks a slot, it schedules the chat interview and transitions state to `SLOT_SELECTED`.

### Agent 5: `LiveInterviewAgent` (`features/interview`)
- **Trigger:** Candidate opens the scheduled chat interview room (`/interview/:token`).
- **Action (MVP Conversational Chat Interviewer — architected with an extensible `InterviewModalityAdapter` so voice/video WebRTC can plug in later):**
  - Conducts an adaptive, multi-turn technical & behavioral chat interview (6–8 turns) tailored to the JD's `must_have_skills` and gaps flagged by `MatchingAgent`.
  - Probes deeper when answers are vague, steps up difficulty on strong answers, and tracks integrity/consistency signals.
  - Upon completion, computes a calibrated **Candidate Caliber Score** (0–100) across Technical Depth, Problem Solving, Communication, and Role Fit, along with strengths, red flags, and transcript evidence.

### Agent 6: `ClientFeedbackAgent` (`features/client-feedback`)
- **Trigger:** `LiveInterviewAgent` finalizes candidate scoring (with optional **HITL Gate 2** recruiter sign-off toggle).
- **Action:** Synthesizes the blind match score, interview caliber score, transcript highlights, and recommended hiring action into an executive **Client Brief**, delivers it to the Client Portal/Outbox, and logs the full audit trail.

---

# 4. Production Guardrails & Observability
- **Agent Traceability:** Every agent run logs `agent_name`, `feature_name`, `batch_id`, `job_id`, `candidate_id`, `tool_calls_json`, `tokens_used`, `latency_ms`, and `status` into `agent_runs`, viewable in a live **Agent Execution Trace Drawer**.
- **Idempotency:** BullMQ jobs enforce deterministic `jobId` keys so batch re-runs or duplicate webhook/reply events never double-email candidates.
- **Seed Data (`npm run seed`):** Pre-populate 3 active jobs, a simulated pool of 25 open-web/LinkedIn candidate profiles for the sourcing adapter to discover in batches, and 2 candidates already mid-pipeline so every stage can be demonstrated immediately.
- **Tests (Vitest):**
  1. Architectural boundary test verifying features do not cross-import sibling features.
  2. Batch sourcing + PII-stripped matching verification.
  3. Two-step outreach state machine (`OUTREACH_SENT` -> `ACKNOWLEDGED` -> `SLOT_SELECTED`).
  4. Multi-turn `LiveInterviewAgent` scoring & `ClientFeedbackAgent` report generation.

---

# 5. Execution Steps
1. **Plan & Scaffold:** Output the directory tree verifying strict feature-wise shared-primitive isolation, initialize the monorepo, `docker-compose.yml`, and `/packages/shared` primitives.
2. **Database & Seed:** Create Prisma/Drizzle models (`Job`, `SourcingBatch`, `SourcedCandidate`, `JobMatch`, `OutreachThread`, `InterviewSlot`, `InterviewSession`, `InterviewMessage`, `ClientReport`, `AgentRun`, `AuditLog`) and seed data.
3. **Implement the 6 Feature Nests:** Build `onboarding`, `sourcing`, `matching`, `outreach`, `interview`, and `client-feedback` sequentially, each wrapping `shared` primitives with feature-local domain adapters.
4. **Build the Frontend (`/apps/web`):**
   - **Recruiter & Client Command Center:** Job onboarding, Batch Sourcing monitor ("Trigger Batch Now"), HITL Approval Queue, Agent Trace Drawer, and Client Feedback Reports.
   - **Candidate Experience Simulator:** Interactive Candidate Email Inbox (to acknowledge outreach), Slot Picker (`/schedule/:token`), and Live AI Chat Interview Room (`/interview/:token`).
5. **Verify:** Run `npm test`, `npm run seed`, and confirm `docker-compose up` compiles cleanly with zero TypeScript errors.