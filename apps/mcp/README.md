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
npm run dev:api                                  # or: DATA_DRIVER=memory QUEUE_DRIVER=memory MOCK_LLM_MODE=true npm start -w @platform/api
npm start -w @platform/mcp                       # stdio (what Claude launches)
MCP_TRANSPORT=http MCP_AUTH_TOKEN=change-me npm start -w @platform/mcp   # http://127.0.0.1:4100/mcp
```

| Env | Default | Meaning |
|---|---|---|
| `PLATFORM_API_URL` | `http://localhost:4000/api` | API base URL. The origin alone also works; `/api` is appended. |
| `PLATFORM_API_TIMEOUT_MS` | `30000` | Timeout per API request. |
| `MCP_TRANSPORT` | `stdio` | `stdio` or `http` (stateless Streamable HTTP, `POST /mcp`, `GET /healthz`). |
| `MCP_HOST` / `MCP_PORT` | `127.0.0.1` / `4100` | HTTP bind address. |
| `MCP_AUTH_TOKEN` | - | Bearer token. **Required** for `http` unless `MCP_ALLOW_NO_AUTH=true`. |
| `MCP_RECRUITER` | `mcp.recruiter@agency.test` | Default actor for `create_job`, `set_job_status`, `run_sourcing_batch` and `set_hitl_gate2`. |

## Connect Claude

**Claude Code** (stdio, from the repo root):

```bash
claude mcp add talent-platform -e PLATFORM_API_URL=http://localhost:4000/api -- npx tsx apps/mcp/src/main.ts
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
      "env": { "PLATFORM_API_URL": "http://localhost:4000/api", "MCP_RECRUITER": "you@agency.test" }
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
| `get_hitl_settings`, `set_hitl_gate2` | `GET`/`PUT /settings/hitl` | read-only / **destructive**, idempotent |
| `get_pipeline_summary` | `GET /pipeline/summary` | read-only |
| `get_agent_trace` | `GET /agent-runs` | read-only. Rows are summarised; add `verbose` to include tool calls. |

**Resources:** `platform://pipeline/summary`, `platform://jobs/{id}` (template; lists the current jobs).
**Prompts:** `triage_approvals` (jobId?, recruiter?) loads the pending queue and walks the recruiter through each match
with its evidence, waiting for explicit approve/reject. `job_status_report` (jobId) covers the funnel, pending
decisions, reports and next actions.

**PII:** match views are blind in the API. `get_match` and `list_pending_approvals` go further: they whitelist
fields, drop contact-like keys (name, email, phone, links, location, ...) and redaction hashes, and mask
e-mail/phone/URL patterns. An API regression therefore cannot leak contact details to the model.

## Test

```bash
npm test -w @platform/mcp        # Vitest: fetch is mocked with fixtures recorded from the real API
npm run typecheck -w @platform/mcp
npx tsx apps/mcp/scripts/record-fixtures.ts   # re-record test/fixtures/api.json from a running API (read-only)
npx tsx apps/mcp/scripts/live-check.ts        # stdio round-trip against a running API
```
