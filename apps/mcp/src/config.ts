/**
 * MCP server configuration, read from the environment.
 *
 *   PLATFORM_API_URL     REST API base (origin or including /api)   default http://localhost:4000/api
 *   PLATFORM_API_TIMEOUT_MS  per-request timeout                     default 30000
 *   MCP_TRANSPORT        stdio | http                               default stdio
 *   MCP_PORT / MCP_HOST  HTTP transport bind                        default 4100 / 127.0.0.1
 *   MCP_AUTH_TOKEN       bearer token required by the HTTP transport (required unless MCP_ALLOW_NO_AUTH=true)
 *   MCP_RECRUITER        default actor recorded for state changes  default mcp.recruiter@agency.test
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
  defaultActor: string;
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
  return {
    apiUrl: normalizeApiUrl(env.PLATFORM_API_URL),
    timeoutMs: intOr(env.PLATFORM_API_TIMEOUT_MS, 30_000, 100, 300_000),
    transport,
    port: intOr(env.MCP_PORT, 4100, 1, 65_535),
    host: env.MCP_HOST?.trim() || '127.0.0.1',
    authToken: env.MCP_AUTH_TOKEN?.trim() || null,
    allowNoAuth: env.MCP_ALLOW_NO_AUTH === 'true',
    defaultActor: env.MCP_RECRUITER?.trim() || 'mcp.recruiter@agency.test',
  };
}
