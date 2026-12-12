/**
 * Records real API responses into test/fixtures/api.json so the unit tests run against true wire shapes without
 * importing apps/api. Read-only: it only issues GETs plus requests that the API rejects (400/404/409).
 *
 *   PLATFORM_API_URL=http://localhost:4000/api npx tsx scripts/record-fixtures.ts
 *
 * Signs in as PLATFORM_API_EMAIL/PLATFORM_API_PASSWORD (default: the seeded demo recruiter) - dev/demo API only.
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { normalizeApiUrl } from '../src/config';

const base = normalizeApiUrl(process.env.PLATFORM_API_URL);
let token = '';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function call(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

const trim = <T>(r: { status: number; body: { items: T[] } }, n: number) => ({ ...r, body: { items: r.body.items.slice(0, n) } });

/** Keeps agent-run payloads small: long strings are cut and arrays capped (the tests only read their shape). */
function shrink(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return value.length > 80 ? `${value.slice(0, 80)}…` : value;
  if (Array.isArray(value)) return value.slice(0, 2).map((v) => shrink(v, depth + 1));
  if (value && typeof value === 'object') {
    if (depth > 3) return '[trimmed]';
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shrink(v, depth + 1)]));
  }
  return value;
}
const shrinkRuns = (r: { status: number; body: { items: Record<string, unknown>[] } }) => ({
  ...r,
  body: {
    items: r.body.items.map((run) => ({ ...run, input: shrink(run.input), output: shrink(run.output), toolCallsJson: shrink(run.toolCallsJson) })),
  },
});

async function main() {
  const login = await call('POST', '/auth/login', {
    email: process.env.PLATFORM_API_EMAIL || 'recruiter@demo.test',
    password: process.env.PLATFORM_API_PASSWORD || process.env.DEMO_USER_PASSWORD || 'demo-pass-2026',
  });
  if (login.status !== 200) throw new Error(`login failed: HTTP ${login.status}`);
  token = login.body.accessToken;
  const jobs = await call('GET', '/jobs');
  const job = await call('GET', `/jobs/${jobs.body.items[0].id}`);
  const batches = await call('GET', '/sourcing/batches');
  const batch = await call('GET', `/sourcing/batches/${batches.body.items[0].id}`);
  const pending = await call('GET', '/matches?state=PENDING_HITL_APPROVAL');
  const match = await call('GET', `/matches/${pending.body.items[0].id}`);
  const all = await call('GET', '/matches');
  const advanced = all.body.items.find((m: { state: string }) => !['PENDING_HITL_APPROVAL', 'MATCHED', 'SOURCED'].includes(m.state));
  const reports = await call('GET', '/reports');
  const report = reports.body.items[0] ? await call('GET', `/reports/${reports.body.items[0].id}`) : null;
  const fixtures = {
    recordedFrom: 'apps/api memory mode + seed (MOCK_LLM_MODE=true)',
    health: await call('GET', '/health'),
    pipelineSummary: await call('GET', '/pipeline/summary'),
    jobs: trim(jobs, 2),
    job,
    batches: trim(batches, 2),
    batch,
    pendingMatches: trim(pending, 2),
    match,
    reports: trim(reports, 2),
    report,
    hitl: await call('GET', '/settings/hitl'),
    agentRuns: shrinkRuns(await call('GET', '/agent-runs?limit=3')),
    errors: {
      notFound: await call('GET', '/matches/does-not-exist'),
      validation: await call('POST', '/jobs', { title: 'X', client: '', rawDescription: 'too short' }),
      conflict: advanced
        ? await call('POST', `/matches/${advanced.id}/approve`, {})
        : null,
      invalidTransition: await call('PATCH', `/jobs/${jobs.body.items[0].id}/status`, { status: 'DRAFT' }),
    },
  };
  const out = fileURLToPath(new URL('../test/fixtures/api.json', import.meta.url));
  // One compact line per fixture: small on disk, still diffable per endpoint.
  const lines = Object.entries(fixtures).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)}`);
  writeFileSync(out, `{\n${lines.join(',\n')}\n}\n`);
  console.log(`wrote ${out}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
