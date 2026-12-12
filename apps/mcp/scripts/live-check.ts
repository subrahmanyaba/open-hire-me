/**
 * Live smoke check: spawns this MCP server over stdio (exactly how Claude Desktop / Claude Code launch it),
 * connects an SDK client and calls get_pipeline_summary, list_pending_approvals and get_match against a running API.
 *
 *   PLATFORM_API_URL=http://localhost:4000/api npx tsx scripts/live-check.ts
 *
 * Auth: uses PLATFORM_API_TOKEN or PLATFORM_API_EMAIL/PLATFORM_API_PASSWORD when set; otherwise falls back to the
 * seeded demo recruiter (recruiter@demo.test / DEMO_USER_PASSWORD, default demo-pass-2026) - dev/demo API only.
 */
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

const appDir = fileURLToPath(new URL('..', import.meta.url));
const tsxCli = fileURLToPath(new URL('../../../node_modules/tsx/dist/cli.mjs', import.meta.url));
const text = (r: CallToolResult) => r.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');

function authEnv(): Record<string, string> {
  if (process.env.PLATFORM_API_TOKEN || process.env.PLATFORM_API_EMAIL) return {};
  return { PLATFORM_API_EMAIL: 'recruiter@demo.test', PLATFORM_API_PASSWORD: process.env.DEMO_USER_PASSWORD || 'demo-pass-2026' };
}

async function main() {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [tsxCli, 'src/main.ts'],
    cwd: appDir,
    env: { ...(process.env as Record<string, string>), ...authEnv(), MCP_TRANSPORT: 'stdio' },
    stderr: 'inherit',
  });
  const client = new Client({ name: 'live-check', version: '0' });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    console.log(`tools: ${tools.length}`);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const r = (await client.callTool({ name, arguments: args })) as CallToolResult;
      if (r.isError) throw new Error(`${name} failed: ${text(r)}`);
      console.log(`\n=== ${name} ===\n${text(r)}`);
      return r;
    };
    await call('get_pipeline_summary');
    const pending = await call('list_pending_approvals');
    const first = (pending.structuredContent as { items: Array<{ id: string }> }).items[0];
    if (!first) throw new Error('no pending approvals to inspect');
    const match = await call('get_match', { matchId: first.id });
    const leaked = JSON.stringify(match).match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
    if (leaked) throw new Error(`get_match leaked an e-mail address: ${leaked[0]}`);
    console.log('\nLIVE CHECK OK');
  } finally {
    await client.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
