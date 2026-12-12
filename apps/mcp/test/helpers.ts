import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { PlatformApiClient } from '../src/api-client';
import { createPlatformMcpServer } from '../src/server';

export const API_BASE = 'http://api.test/api';
export const ACTOR = 'test.recruiter@agency.test';

type Recorded = { status: number; body: unknown };
// Real responses recorded from apps/api (memory mode + seed) by scripts/record-fixtures.ts.
export const fx = JSON.parse(readFileSync(new URL('./fixtures/api.json', import.meta.url), 'utf8')) as Record<string, any>;

export interface Call {
  method: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
  headers: Record<string, string>;
}

export type Route = (call: Call) => Recorded | undefined;

/** A fetch double: records every call and answers from the first route that returns a response (404 otherwise). */
export function mockFetch(...routes: Route[]) {
  const calls: Call[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const call: Call = {
      method: (init?.method ?? 'GET').toUpperCase(),
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      headers: Object.fromEntries(Object.entries((init?.headers as Record<string, string>) ?? {})),
    };
    calls.push(call);
    const hit = routes.map((r) => r(call)).find(Boolean) ?? {
      status: 404,
      body: { error: { code: 'NOT_FOUND', message: `no fixture for ${call.method} ${call.path}` } },
    };
    return new Response(typeof hit.body === 'string' ? hit.body : JSON.stringify(hit.body), {
      status: hit.status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { fetch: impl, calls };
}

/** Route helper: exact method + path (after the /api base). */
export const on =
  (method: string, path: string | RegExp, res: Recorded | ((c: Call) => Recorded)): Route =>
  (c) => {
    const rel = c.path.replace(/^\/api/, '');
    const ok = c.method === method && (typeof path === 'string' ? rel === path : path.test(rel));
    if (!ok) return undefined;
    return typeof res === 'function' ? res(c) : res;
  };

/** Answers every request with the same response. */
export const always = (res: Recorded): Route => () => res;

export async function connect(...routes: Route[]) {
  const mock = mockFetch(...routes);
  const api = new PlatformApiClient({ baseUrl: API_BASE, fetch: mock.fetch, timeoutMs: 2000 });
  const server = createPlatformMcpServer({ api, config: { apiUrl: API_BASE, timeoutMs: 2000, defaultActor: ACTOR } });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  const callTool = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as CallToolResult;
  const textOf = (r: CallToolResult) => r.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
  return {
    client,
    server,
    calls: mock.calls,
    callTool,
    textOf,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}
