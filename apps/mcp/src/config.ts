/**
 * MCP server configuration, read from the environment.
 *
 *   PLATFORM_API_URL     REST API base (origin or including /api)   default http://localhost:4000/api
 *   PLATFORM_API_TIMEOUT_MS  per-request timeout                     default 30000
 *   MCP_TRANSPORT        stdio | http                               default stdio
 *   MCP_PORT / MCP_HOST  HTTP transport bind                        default 4100 / 127.0.0.1
 *   MCP_AUTH_TOKEN       bearer token required by the HTTP transport (required unless MCP_ALLOW_NO_AUTH=true)
 *
 * Authentication to the platform API (docs/CONTRACTS.md §13) - one of:
 *   PLATFORM_API_TOKEN                         a pre-issued JWT (used as-is; re-issue it when it expires)
 *   PLATFORM_API_EMAIL + PLATFORM_API_PASSWORD a service account; logs in on start-up and again once after a 401
 * The API derives the acting identity (approvedBy, audit actor) from that account, so use a recruiter account
 * (an admin account if the gate 2 setting tool must work). Secrets are never logged.
 */
export type TransportKind = 'stdio' | 'http';

export interface McpConfig {
  apiUrl: string;
  timeoutMs: number;
  transport: TransportKind;
  port: number;
  host: string;
  authToken: string | null;
  allowNoAuth: boolean;
  /** Pre-issued platform JWT, or null. */
  apiToken: string | null;
  /** Service-account credentials, or null. */
  apiCredentials: { email: string; password: string } | null;
}

/** Accepts the API origin or a URL already ending in /api; always returns `<origin>/api` without a trailing slash. */
export function normalizeApiUrl(raw: string | undefined): string {
  const base = (raw && raw.trim() ? raw.trim() : 'http://localhost:4000/api').replace(/\/+$/, '');
  return base.endsWith('/api') ? base : `${base}/api`;
}

function intOr(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): McpConfig {
  const transport = (env.MCP_TRANSPORT ?? 'stdio').trim().toLowerCase();
  if (transport !== 'stdio' && transport !== 'http') {
    throw new Error(`MCP_TRANSPORT must be "stdio" or "http" (got "${env.MCP_TRANSPORT}")`);
  }
  const email = env.PLATFORM_API_EMAIL?.trim() || '';
  const password = env.PLATFORM_API_PASSWORD ?? '';
  if ((email && !password) || (!email && password)) {
    throw new Error('PLATFORM_API_EMAIL and PLATFORM_API_PASSWORD must be set together');
  }
  return {
    apiUrl: normalizeApiUrl(env.PLATFORM_API_URL),
    timeoutMs: intOr(env.PLATFORM_API_TIMEOUT_MS, 30_000, 100, 300_000),
    transport,
    port: intOr(env.MCP_PORT, 4100, 1, 65_535),
    host: env.MCP_HOST?.trim() || '127.0.0.1',
    authToken: env.MCP_AUTH_TOKEN?.trim() || null,
    allowNoAuth: env.MCP_ALLOW_NO_AUTH === 'true',
    apiToken: env.PLATFORM_API_TOKEN?.trim() || null,
    apiCredentials: email && password ? { email, password } : null,
  };
}
