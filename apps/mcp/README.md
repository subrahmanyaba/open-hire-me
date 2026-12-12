# @platform/mcp - MCP server for the hiring platform

Lets a recruiter drive the pipeline from Claude (Desktop or Code): review blind matches, approve or reject them,
run sourcing, sign off client reports and read agent traces.

The server is decoupled from the platform. It talks **only** to the public REST API (`docs/CONTRACTS.md` §7, §10-§11)
and imports nothing from `apps/api` or `apps/web` (enforced by `test/boundaries.test.ts`).

```
Claude ──MCP (stdio | Streamable HTTP)──> apps/mcp ──HTTP/JSON──> apps/api (/api/*)
```

## Run

```bash
npm run dev:api                                  # API via tsx (memory mode, demo seed); no build needed
export PLATFORM_API_EMAIL=recruiter@demo.test PLATFORM_API_PASSWORD=demo-pass-2026   # seeded demo account (dev only)
npm run build -w @platform/mcp                   # `npm start` runs the bundle (node dist/main.js): build it first
npm start -w @platform/mcp                       # stdio (what Claude launches)
MCP_TRANSPORT=http MCP_AUTH_TOKEN=change-me npm start -w @platform/mcp   # http://127.0.0.1:4100/mcp
```

### Authentication to the platform API

Every non-public API route requires `Authorization: Bearer <jwt>` (`docs/CONTRACTS.md` §13). The MCP server
authenticates as **one platform account**, configured in one of two ways:

- `PLATFORM_API_TOKEN`: a pre-issued JWT, sent as-is. It cannot be refreshed: when it expires (default 8h) calls fail
  with 401 until you set a new one. Good for short sessions.
- `PLATFORM_API_EMAIL` + `PLATFORM_API_PASSWORD`: a service account. The server logs in at start-up (a failure there
  is a warning, not fatal), logs in lazily if needed, and logs in **once** more when the API answers 401 (expired
  token); a second 401 is returned to the model as an error. Concurrent calls share one login.

The password and the token are never logged or included in tool errors; start-up prints only the account e-mail and
role. Identity is taken from the token by the API, so tools have **no** `recruiter` / `actor` / `decidedBy`
arguments: approvals, sign-offs and audit rows are attributed to the MCP account. Use a dedicated **recruiter**
account (only an admin account can use `set_hitl_gate2`; a client account can only read its own jobs/reports and record
decisions). A 401/403/429 from the API comes back as a tool error with a hint.

The `MCP_AUTH_TOKEN` below is a different secret: it protects the MCP HTTP endpoint itself from its callers.

| Env | Default | Meaning |
|---|---|---|
| `PLATFORM_API_URL` | `http://localhost:4000/api` | API base URL. The origin alone also works; `/api` is appended. |
| `PLATFORM_API_TIMEOUT_MS` | `30000` | Timeout per API request. |
| `MCP_TRANSPORT` | `stdio` | `stdio` or `http` (stateless Streamable HTTP, `POST /mcp`, `GET /healthz`). |
| `MCP_HOST` / `MCP_PORT` | `127.0.0.1` / `4100` | HTTP bind address. |
| `PLATFORM_API_TOKEN` | - | Pre-issued platform JWT (see above). |
| `PLATFORM_API_EMAIL` / `PLATFORM_API_PASSWORD` | - | Platform service account; must be set together. Takes precedence over `PLATFORM_API_TOKEN` because it can re-login. |
| `MCP_AUTH_TOKEN` | - | Bearer token callers must send to the MCP HTTP endpoint. **Required** for `http` unless `MCP_ALLOW_NO_AUTH=true`. |

## Connect Claude

**Claude Code** (stdio, from the repo root):

```bash
claude mcp add talent-platform -e PLATFORM_API_URL=http://localhost:4000/api \
  -e PLATFORM_API_EMAIL=recruiter@demo.test -e PLATFORM_API_PASSWORD=demo-pass-2026 -- npx tsx apps/mcp/src/main.ts
# or over HTTP:
claude mcp add --transport http talent-platform http://localhost:4100/mcp --header "Authorization: Bearer change-me"
```

**Claude Desktop** (`claude_desktop_config.json`, use absolute paths):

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

## Surface

**Tools** (each returns a compact text summary plus `structuredContent` JSON. API errors come back as `isError` results
with the API's `code`/`message` and a hint, so they never crash the server):

| Tool | REST call | Annotations |
|---|---|---|
| `list_jobs`, `get_job` | `GET /jobs`, `GET /jobs/:id` | read-only |
| `create_job` | `POST /jobs` | write, non-destructive |
| `set_job_status` | `PATCH /jobs/:id/status` | **destructive** (CLOSED is terminal) |
| `run_sourcing_batch` | `POST /sourcing/batches/run` | write, open-world |
| `list_sourcing_batches`, `get_sourcing_batch` | `GET /sourcing/batches[/:id]` | read-only |
| `list_pending_approvals` | `GET /matches?state=PENDING_HITL_APPROVAL` | read-only |
| `get_match` | `GET /matches/:id` | read-only, blind |
| `approve_match` | `POST /matches/:id/approve` | write, open-world (sends outreach) |
| `reject_match` | `POST /matches/:id/reject` | **destructive** |
| `list_reports`, `get_report` | `GET /reports[/:id]` | read-only |
| `signoff_report` | `POST /reports/:id/signoff` | write, open-world (delivers to client) |
| `record_hiring_decision` | `POST /reports/:id/decision` | **destructive** |
| `get_hitl_settings`, `set_hitl_gate2` | `GET`/`PUT /settings/hitl` | read-only / **destructive**, idempotent (admin account only) |
| `get_pipeline_summary` | `GET /pipeline/summary` | read-only |
| `get_agent_trace` | `GET /agent-runs` | read-only. Rows are summarised; add `verbose` to include tool calls. |

**Resources:** `platform://pipeline/summary`, `platform://jobs/{id}` (template; lists the current jobs).
**Prompts:** `triage_approvals` (jobId?) loads the pending queue and walks the recruiter through each match
with its evidence, waiting for explicit approve/reject. `job_status_report` (jobId) covers the funnel, pending
decisions, reports and next actions.

**PII:** match views are blind in the API. `get_match` and `list_pending_approvals` go further: they whitelist
fields, drop contact-like keys (name, email, phone, links, location, ...) and redaction hashes, and mask
e-mail/phone/URL patterns. An API regression therefore cannot leak contact details to the model.

## Test

```bash
npm test -w @platform/mcp        # Vitest: fetch is mocked with fixtures recorded from the real API
npm run typecheck -w @platform/mcp
npx tsx apps/mcp/scripts/record-fixtures.ts   # re-record test/fixtures/api.json from a running API (read-only; logs in as the demo recruiter)
npx tsx apps/mcp/scripts/live-check.ts        # stdio round-trip against a running API (PLATFORM_API_* or the demo recruiter)
```
