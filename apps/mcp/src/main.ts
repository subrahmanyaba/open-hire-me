/**
 * Entry point. stdio (default) for Claude Desktop / Claude Code; MCP_TRANSPORT=http for Streamable HTTP.
 * In stdio mode stdout carries the protocol, so every log line goes to stderr.
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config';
import { createMcpHttpServer, MCP_PATH } from './http';
import { createPlatformMcpServer } from './server';

const log = (line: string) => process.stderr.write(`${line}\n`);

async function main(): Promise<void> {
  const config = loadConfig();

  if (config.transport === 'http') {
    const http = createMcpHttpServer({ config, log });
    http.listen(config.port, config.host, () => {
      log(`[mcp] Streamable HTTP on http://${config.host}:${config.port}${MCP_PATH} -> ${config.apiUrl}` +
        (config.authToken ? ' (bearer auth on)' : ' (AUTH DISABLED)'));
    });
    const stop = () => http.close(() => process.exit(0));
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return;
  }

  const server = createPlatformMcpServer({ config });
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
