import { describe, expect, it } from 'vitest';
import { PlatformApiClient, PlatformApiError } from '../src/api-client';
import { loadConfig, normalizeApiUrl } from '../src/config';
import { API_BASE, always, fx, mockFetch } from './helpers';

describe('config', () => {
  it('normalises the API base URL to <origin>/api', () => {
    expect(normalizeApiUrl(undefined)).toBe('http://localhost:4000/api');
    expect(normalizeApiUrl('http://api:4000')).toBe('http://api:4000/api');
    expect(normalizeApiUrl('http://api:4000/api/')).toBe('http://api:4000/api');
  });

  it('reads transport, port, token and defaults', () => {
    expect(loadConfig({})).toMatchObject({ transport: 'stdio', port: 4100, host: '127.0.0.1', authToken: null, timeoutMs: 30_000 });
    expect(loadConfig({ MCP_TRANSPORT: 'HTTP', MCP_PORT: '5000', MCP_AUTH_TOKEN: ' s3cret ' })).toMatchObject({
      transport: 'http',
      port: 5000,
      authToken: 's3cret',
    });
    expect(loadConfig({ MCP_PORT: 'nope' }).port).toBe(4100);
    expect(() => loadConfig({ MCP_TRANSPORT: 'sse' })).toThrow(/MCP_TRANSPORT/);
  });
});

describe('PlatformApiClient', () => {
  it('unwraps { items } and drops empty query params', async () => {
    const m = mockFetch(always(fx.jobs));
    const api = new PlatformApiClient({ baseUrl: API_BASE, fetch: m.fetch });
    const jobs = await api.listJobs({ state: undefined, limit: 2 });
    expect(jobs).toHaveLength(2);
    expect(m.calls[0]!.query).toEqual({ limit: '2' });
    expect(m.calls[0]!.headers).toEqual({ accept: 'application/json' });
  });

  it('sends JSON bodies on writes', async () => {
    const m = mockFetch(always({ status: 200, body: { gate2Enabled: true } }));
    const api = new PlatformApiClient({ baseUrl: API_BASE, fetch: m.fetch });
    await api.setHitlGate2(true, 'me');
    expect(m.calls[0]).toMatchObject({ method: 'PUT', body: { gate2Enabled: true, updatedBy: 'me' } });
    expect(m.calls[0]!.headers['content-type']).toBe('application/json');
  });

  it('turns the error envelope into PlatformApiError', async () => {
    const api = new PlatformApiClient({ baseUrl: API_BASE, fetch: mockFetch(always(fx.errors.notFound)).fetch });
    const err = await api.getMatch('x').catch((e) => e);
    expect(err).toBeInstanceOf(PlatformApiError);
    expect(err).toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });

  it('reports network failures as NETWORK_ERROR', async () => {
    const api = new PlatformApiClient({
      baseUrl: API_BASE,
      fetch: (async () => {
        throw new TypeError('fetch failed');
      }) as typeof fetch,
    });
    await expect(api.health()).rejects.toMatchObject({ status: 0, code: 'NETWORK_ERROR' });
  });

  it('aborts slow requests with TIMEOUT', async () => {
    const hang = ((_u: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      })) as typeof fetch;
    const api = new PlatformApiClient({ baseUrl: API_BASE, fetch: hang, timeoutMs: 50 });
    await expect(api.pipelineSummary()).rejects.toMatchObject({ status: 0, code: 'TIMEOUT' });
  });
});
