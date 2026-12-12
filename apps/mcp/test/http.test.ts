import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { PlatformApiClient } from '../src/api-client';
import { loadConfig } from '../src/config';
import { createMcpHttpServer, isAuthorized } from '../src/http';
import { API_BASE, fx, mockFetch, on } from './helpers';

const TOKEN = 'test-token-123';
let http: Server | undefined;
afterEach(async () => {
  await new Promise<void>((r) => (http ? http.close(() => r()) : r()));
  http = undefined;
});

async function start(token: string | null = TOKEN) {
  const api = new PlatformApiClient({ baseUrl: API_BASE, fetch: mockFetch(on('GET', '/pipeline/summary', fx.pipelineSummary)).fetch });
  const config = { ...loadConfig({ MCP_TRANSPORT: 'http' }), authToken: token, allowNoAuth: token === null };
  http = createMcpHttpServer({ config, api });
  await new Promise<void>((r) => http!.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
}

const initBody = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'curl', version: '0' } },
};

describe('Streamable HTTP transport', () => {
  it('checks bearer tokens in constant time', () => {
    expect(isAuthorized('Bearer abc', 'abc')).toBe(true);
    expect(isAuthorized('bearer abc', 'abc')).toBe(true);
    expect(isAuthorized('Bearer abd', 'abc')).toBe(false);
    expect(isAuthorized('Bearer abcd', 'abc')).toBe(false);
    expect(isAuthorized(undefined, 'abc')).toBe(false);
    expect(isAuthorized(undefined, null)).toBe(true);
  });

  it('refuses to start without a token unless explicitly allowed', () => {
    expect(() => createMcpHttpServer({ config: loadConfig({ MCP_TRANSPORT: 'http' }) })).toThrow(/MCP_AUTH_TOKEN/);
  });

  it('rejects unauthenticated requests with 401', async () => {
    const base = await start();
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify(initBody),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toMatch(/Bearer/);
    const wrong = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { authorization: 'Bearer nope', 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify(initBody),
    });
    expect(wrong.status).toBe(401);
  });

  it('serves /healthz without auth and 404s other paths', async () => {
    const base = await start();
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect((await fetch(`${base}/other`)).status).toBe(404);
  });

  it('runs a full SDK client session over HTTP with the token', async () => {
    const base = await start();
    const client = new Client({ name: 'http-test', version: '0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${TOKEN}` } },
    });
    await client.connect(transport);
    const { tools } = await client.listTools();
    expect(tools.length).toBe(19);
    const res = await client.callTool({ name: 'get_pipeline_summary', arguments: {} });
    expect(res.structuredContent).toEqual(fx.pipelineSummary.body);
    await client.close();
  });
});
