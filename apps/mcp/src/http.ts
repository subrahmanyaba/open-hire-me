/**
 * Streamable HTTP transport (MCP spec 2025-03-26+), stateless: every POST /mcp gets a fresh server + transport,
 * so no session state lives in this process. Guarded by a constant-time bearer-token check.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { PlatformApiClient } from './api-client';
import type { McpConfig } from './config';
import { createApiClient, createPlatformMcpServer } from './server';

export const MCP_PATH = '/mcp';

export function isAuthorized(header: string | undefined, token: string | null): boolean {
  if (!token) return true;
  const m = /^Bearer\s+(.+)$/i.exec(header ?? '');
  if (!m) return false;
  const given = Buffer.from(m[1]!.trim());
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
}

const rpcError = (code: number, message: string) => ({ jsonrpc: '2.0', error: { code, message }, id: null });

export interface HttpServerOptions {
  config: McpConfig;
  api?: PlatformApiClient;
  log?: (line: string) => void;
}

export function createMcpHttpServer({ config, api, log = () => {} }: HttpServerOptions): Server {
  if (!config.authToken && !config.allowNoAuth) {
    throw new Error('MCP_TRANSPORT=http requires MCP_AUTH_TOKEN (or MCP_ALLOW_NO_AUTH=true for local experiments).');
  }
  // One API client (and so one platform login / JWT) shared by every request; never one login per request.
  const client = api ?? createApiClient(config);

  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? '/').split('?')[0];
    if (req.method === 'GET' && path === '/healthz') return sendJson(res, 200, { status: 'ok' });
    if (path !== MCP_PATH) return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: `Use ${MCP_PATH}` } });

    if (!isAuthorized(req.headers.authorization, config.authToken)) {
      return sendJson(res, 401, rpcError(-32001, 'Unauthorized: missing or invalid bearer token'), {
        'www-authenticate': 'Bearer realm="mcp"',
      });
    }
    // Stateless mode: no GET SSE stream and no session DELETE.
    if (req.method !== 'POST') return sendJson(res, 405, rpcError(-32000, 'Method not allowed'), { allow: 'POST' });

    const server = createPlatformMcpServer({ api: client, config });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      log(`[mcp-http] request failed: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) sendJson(res, 500, rpcError(-32603, 'Internal server error'));
    }
  });
}
