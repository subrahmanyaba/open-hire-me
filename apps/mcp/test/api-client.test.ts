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

  it('reads platform API auth (token or email + password, never half of a pair)', () => {
    expect(loadConfig({})).toMatchObject({ apiToken: null, apiCredentials: null });
    expect(loadConfig({ PLATFORM_API_TOKEN: ' jwt ' }).apiToken).toBe('jwt');
    expect(loadConfig({ PLATFORM_API_EMAIL: 'r@x.test', PLATFORM_API_PASSWORD: 'pw' }).apiCredentials).toEqual({ email: 'r@x.test', password: 'pw' });
    expect(() => loadConfig({ PLATFORM_API_EMAIL: 'r@x.test' })).toThrow(/must be set together/);
    expect(() => loadConfig({ PLATFORM_API_PASSWORD: 'pw' })).toThrow(/must be set together/);
  });
});

describe('PlatformApiClient auth', () => {
  const user = { id: 'u1', email: 'r@x.test', name: 'R', role: 'recruiter', clientName: null };
  const login = (token: string) => ({ status: 200, body: { accessToken: token, tokenType: 'Bearer', expiresIn: 28800, user } });

  it('sends a pre-issued token as a Bearer header', async () => {
    const m = mockFetch(always(fx.jobs));
    const api = new PlatformApiClient({ baseUrl: API_BASE, fetch: m.fetch, auth: { token: 'pre-issued' } });
    await api.listJobs();
    expect(api.authMode).toBe('token');
    expect(m.calls[0]!.headers.authorization).toBe('Bearer pre-issued');
  });

  it('logs in with credentials before the first call and re-logs in once on 401', async () => {
    let tokens = 0;
    let rejectNext = false;
    const m = mockFetch((c) => {
      if (c.path === '/api/auth/login') return login(`t${++tokens}`);
      if (rejectNext && c.headers.authorization === 'Bearer t1') {
        return { status: 401, body: { error: { code: 'UNAUTHENTICATED', message: 'expired' } } };
      }
      return fx.jobs;
    });
    const api = new PlatformApiClient({ baseUrl: API_BASE, fetch: m.fetch, auth: { credentials: { email: 'r@x.test', password: 'pw' } } });
    await api.listJobs();
    expect(m.calls.map((c) => c.path)).toEqual(['/api/auth/login', '/api/jobs']);
    expect(m.calls[0]!.body).toEqual({ email: 'r@x.test', password: 'pw' });
    expect(m.calls[0]!.headers.authorization).toBeUndefined();
    expect(m.calls[1]!.headers.authorization).toBe('Bearer t1');
    expect(api.user).toMatchObject({ email: 'r@x.test', role: 'recruiter' });

    rejectNext = true;
    await api.listJobs();
    expect(m.calls.slice(2).map((c) => [c.path, c.headers.authorization])).toEqual([
      ['/api/jobs', 'Bearer t1'],
      ['/api/auth/login', undefined],
      ['/api/jobs', 'Bearer t2'],
    ]);
  });

  it('does not loop when the re-login still yields 401, and never leaks secrets in errors', async () => {
    const m = mockFetch((c) =>
      c.path === '/api/auth/login' ? login('tok-secret') : { status: 401, body: { error: { code: 'UNAUTHENTICATED', message: 'nope' } } },
    );
    const api = new PlatformApiClient({ baseUrl: API_BASE, fetch: m.fetch, auth: { credentials: { email: 'r@x.test', password: 'pw-secret' } } });
    const err = await api.listJobs().catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 401, code: 'UNAUTHENTICATED' });
    expect(m.calls).toHaveLength(4); // login, call, re-login, call
    expect(JSON.stringify(err) + String(err)).not.toMatch(/pw-secret|tok-secret/);
  });

  it('surfaces bad credentials as 401 INVALID_CREDENTIALS', async () => {
    const m = mockFetch(always({ status: 401, body: { error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' } } }));
    const api = new PlatformApiClient({ baseUrl: API_BASE, fetch: m.fetch, auth: { credentials: { email: 'r@x.test', password: 'bad' } } });
    await expect(api.listJobs()).rejects.toMatchObject({ status: 401, code: 'INVALID_CREDENTIALS' });
  });

  it('shares one in-flight login between concurrent calls', async () => {
    const m = mockFetch((c) => (c.path === '/api/auth/login' ? login('t') : fx.jobs));
    const api = new PlatformApiClient({ baseUrl: API_BASE, fetch: m.fetch, auth: { credentials: { email: 'r@x.test', password: 'pw' } } });
    await Promise.all([api.listJobs(), api.listJobs(), api.listJobs()]);
    expect(m.calls.filter((c) => c.path === '/api/auth/login')).toHaveLength(1);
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
    await api.setHitlGate2(true);
    expect(m.calls[0]).toMatchObject({ method: 'PUT', body: { gate2Enabled: true } });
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
