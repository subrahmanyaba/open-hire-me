/**
 * Entry point. stdio (default) for Claude Desktop / Claude Code; MCP_TRANSPORT=http for Streamable HTTP.
 * In stdio mode stdout carries the protocol, so every log line goes to stderr.
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config';
import { createMcpHttpServer, MCP_PATH } from './http';
import type { PlatformApiClient } from './api-client';
import { createApiClient, createPlatformMcpServer } from './server';

const log = (line: string) => process.stderr.write(`${line}\n`);

/**
 * Logs in up front when a service account is configured so a bad password surfaces at start-up. Failure is not
 * fatal (the API may still be booting): the client logs in again lazily on the first tool call.
 * Only the account e-mail and role are ever printed - never the password or the token.
 */
async function authenticate(api: PlatformApiClient): Promise<void> {
  if (api.authMode === 'none') {
    log('[mcp] WARNING: no platform credentials configured (PLATFORM_API_TOKEN or PLATFORM_API_EMAIL/PASSWORD); ' +
      'every API call will fail with 401.');
    return;
  }
  if (api.authMode === 'token') {
    log('[mcp] platform auth: pre-issued token (PLATFORM_API_TOKEN)');
    return;
  }
  try {
    const user = await api.login();
    log(`[mcp] platform auth: signed in as ${user?.email ?? 'service account'} (${user?.role ?? 'unknown role'})`);
  } catch (err) {
    const status = err && typeof err === 'object' && 'status' in err ? ` ${String((err as { status: unknown }).status)}` : '';
    const code = err && typeof err === 'object' && 'code' in err ? ` ${String((err as { code: unknown }).code)}` : '';
    log(`[mcp] WARNING: platform login failed${status}${code}; will retry on the first tool call.`);
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  const api = createApiClient(config);
  await authenticate(api);

  if (config.transport === 'http') {
    const http = createMcpHttpServer({ config, api, log });
    http.listen(config.port, config.host, () => {
      log(`[mcp] Streamable HTTP on http://${config.host}:${config.port}${MCP_PATH} -> ${config.apiUrl}` +
        (config.authToken ? ' (bearer auth on)' : ' (AUTH DISABLED)'));
    });
    const stop = () => http.close(() => process.exit(0));
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return;
  }

  const server = createPlatformMcpServer({ api, config });
  await server.connect(new StdioServerTransport());
  log(`[mcp] stdio server ready -> ${config.apiUrl}`);
  const stop = () => void server.close().finally(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((err) => {
  log(`[mcp] fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  process.exit(1);
});
