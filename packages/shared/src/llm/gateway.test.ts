import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { BaseAgent, type AgentExecution } from '../agent';
import type { AgentRunRecord } from '../logging';
import { defineTool, toolToSpec } from '../tools';
import { AnthropicProvider } from './anthropic-provider';
import { LLMGateway, type LLMGatewayOptions } from './gateway';
import { createLLMGateway, llmGatewayConfigFromEnv } from './gateway-config';
import { LLMError, normalizeProviderError } from './llm-error';
import { MockLLMProvider } from './mock-provider';
import { CircuitBreaker, InMemoryBudgetStore } from './resilience';
import type { LLMProvider, LLMRequest, LLMResponse } from './types';

class FakeAPIError extends Error {
  constructor(
    readonly status: number,
    readonly headers: Record<string, string> = {},
  ) {
    super(`HTTP ${status}`);
  }
}

type Impl = (req: LLMRequest, n: number) => Promise<LLMResponse> | LLMResponse;

class FakeProvider implements LLMProvider {
  readonly calls: LLMRequest[] = [];
  constructor(
    readonly name: string,
    private readonly impl: Impl,
    readonly model = `${name}-default`,
  ) {}
  async complete(req: LLMRequest): Promise<LLMResponse> {
    this.calls.push(req);
    return this.impl(req, this.calls.length);
  }
}

const ok = (req: LLMRequest, provider = 'anthropic', usage = { inputTokens: 10, outputTokens: 5 }): LLMResponse => ({
  text: 'ok',
  toolCalls: [],
  usage: { ...usage, totalTokens: usage.inputTokens + usage.outputTokens },
  model: req.model ?? 'unknown',
  provider,
});

const req = (metadata: Record<string, string> = {}, extra: Partial<LLMRequest> = {}): LLMRequest => ({
  messages: [{ role: 'user', content: 'hi' }],
  metadata,
  ...extra,
});

function gateway(providers: LLMProvider[], opts: Partial<LLMGatewayOptions> = {}): LLMGateway {
  return new LLMGateway({ providers, random: () => 0, retry: { baseDelayMs: 100, ...(opts.retry ?? {}) }, ...opts });
}

describe('LLMGateway', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T12:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('retries a 429 after the server-advised retry-after', async () => {
    const p = new FakeProvider('anthropic', (r, n) => {
      if (n === 1) throw new FakeAPIError(429, { 'retry-after': '2' });
      return ok(r);
    });
    const events: string[] = [];
    const gw = gateway([p], { onEvent: (e) => events.push(e.type) });
    const pending = gw.complete(req());
    await vi.advanceTimersByTimeAsync(1999);
    expect(p.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    const res = await pending;
    expect(p.calls).toHaveLength(2);
    expect(res.gateway).toMatchObject({ attempts: 2, provider: 'anthropic', fallbackUsed: false });
    expect(events).toEqual(['retry']);
  });

  it('does not retry or fail over on a 400 validation error', async () => {
    const primary = new FakeProvider('anthropic', () => {
      throw new FakeAPIError(400);
    });
    const secondary = new FakeProvider('openai', (r) => ok(r, 'openai'));
    const gw = gateway([primary, secondary]);
    const err = await gw.complete(req()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LLMError);
    expect(err).toMatchObject({ kind: 'INVALID_REQUEST', retryable: false, provider: 'anthropic', status: 400 });
    expect(primary.calls).toHaveLength(1);
    expect(secondary.calls).toHaveLength(0);
  });

  it('times out an interactive call at its call-class budget and aborts the provider', async () => {
    let signal: AbortSignal | undefined;
    const p = new FakeProvider('anthropic', (r) => {
      signal = r.signal;
      return new Promise<LLMResponse>(() => {});
    });
    const gw = gateway([p], { retry: { maxAttempts: 1 } });
    const pending = gw.complete(req({ purpose: 'classify' })).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ kind: 'TIMEOUT', retryable: true });
    expect(signal?.aborted).toBe(true);
  });

  it('opens the circuit after N consecutive failures and half-opens after the cooldown', async () => {
    let healthy = false;
    const p = new FakeProvider('anthropic', (r) => {
      if (!healthy) throw new FakeAPIError(503);
      return ok(r);
    });
    const gw = gateway([p], { retry: { maxAttempts: 1 }, breaker: { failureThreshold: 2, cooldownMs: 10_000 } });
    await expect(gw.complete(req())).rejects.toMatchObject({ kind: 'SERVER' });
    await expect(gw.complete(req())).rejects.toMatchObject({ kind: 'SERVER' });
    expect(gw.health()[0]!.circuit).toBe('OPEN');
    await expect(gw.complete(req())).rejects.toMatchObject({ kind: 'CIRCUIT_OPEN', retryable: false });
    expect(p.calls).toHaveLength(2); // short-circuited

    vi.advanceTimersByTime(10_000);
    expect(gw.health()[0]!.circuit).toBe('HALF_OPEN');
    healthy = true;
    await expect(gw.complete(req())).resolves.toMatchObject({ text: 'ok' });
    expect(gw.health()[0]!.circuit).toBe('CLOSED');
  });

  it('re-opens when the half-open probe fails and admits only one probe at a time', () => {
    let t = 0;
    const b = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 100, now: () => t });
    b.onFailure();
    expect(b.tryAcquire()).toBe(false);
    t = 100;
    expect(b.tryAcquire()).toBe(true);
    expect(b.tryAcquire()).toBe(false); // second concurrent probe refused
    b.onFailure();
    expect(b.currentState).toBe('OPEN');
  });

  it('falls back to the secondary provider with the model mapped through the routing table', async () => {
    const primary = new FakeProvider('anthropic', () => {
      throw new FakeAPIError(529);
    });
    const secondary = new FakeProvider('openai', (r) => ok(r, 'openai'));
    const events: string[] = [];
    const gw = gateway([primary, secondary], { retry: { maxAttempts: 2 }, onEvent: (e) => events.push(e.type) });
    const pending = gw.complete(req({ agentName: 'MatchingAgent' }));
    await vi.runAllTimersAsync();
    const res = await pending;
    expect(primary.calls.map((c) => c.model)).toEqual(['claude-opus-5-5', 'claude-opus-5-5']);
    expect(secondary.calls[0]!.model).toBe('gpt-4o');
    expect(res.provider).toBe('openai');
    expect(res.gateway).toMatchObject({ attempts: 3, fallbackUsed: true, model: 'gpt-4o', routeKey: 'default' });
    expect(events).toEqual(['retry', 'fallback']);
  });

  it('fails over immediately while the primary circuit is open', async () => {
    const primary = new FakeProvider('anthropic', () => {
      throw new FakeAPIError(500);
    });
    const secondary = new FakeProvider('openai', (r) => ok(r, 'openai'));
    const gw = gateway([primary, secondary], { retry: { maxAttempts: 1 }, breaker: { failureThreshold: 1 } });
    await gw.complete(req());
    await gw.complete(req());
    expect(primary.calls).toHaveLength(1);
    expect(secondary.calls).toHaveLength(2);
  });

  it('routes by purpose (cheap vs strong), maps agent keys onto purposes, sets effort and max_tokens floors', async () => {
    const p = new FakeProvider('anthropic', (r) => ok(r));
    const gw = gateway([p], {
      routes: {
        // what the app integrator supplies: agent names -> generic purposes (+ overrides)
        'ScreeningAgent.plan_queries': { purpose: 'plan' },
        MatchAgent: { purpose: 'extract' },
        'ChatAgent.turn': { purpose: 'converse' },
        DecomposeAgent: { purpose: 'extract', models: { anthropic: 'claude-sonnet-5-5' }, effort: 'high' },
      },
    });
    const tool = { name: 'plan_queries', description: 'x', inputSchema: { type: 'object' } };

    await gw.complete(req({ agentName: 'ReplyAgent', task: 'classify' }, { maxTokens: 512 }));
    await gw.complete(req({ agentName: 'ScreeningAgent' }, { tools: [tool], toolChoice: { name: 'plan_queries' } }));
    await gw.complete(req({ agentName: 'MatchAgent' }, { maxTokens: 2000 }));
    await gw.complete(req({ agentName: 'ChatAgent', op: 'turn' }));
    await gw.complete(req({ agentName: 'ChatAgent', op: 'score' }));
    await gw.complete(req({ agentName: 'DecomposeAgent' }, { maxTokens: 99_999 }));
    await gw.complete(req({ agentName: 'Unknown' }));

    expect(p.calls.map((c) => [c.model, c.maxTokens, c.effort])).toEqual([
      ['claude-haiku-5-5', 4000, 'low'], // 512 raised to the route floor (thinking counts against max_tokens)
      ['claude-haiku-5-5', 4000, 'low'],
      ['claude-opus-5-5', 16_000, 'medium'],
      ['claude-opus-5-5', 8000, 'low'],
      ['claude-opus-5-5', 16_000, 'high'],
      ['claude-sonnet-5-5', 32_000, 'high'], // clamped to the ceiling
      ['claude-opus-5-5', 16_000, 'medium'],
    ]);
    expect(gw.resolveRoute(req({ agentName: 'ChatAgent', op: 'turn' }))).toMatchObject({
      routeKey: 'ChatAgent.turn',
      callClass: 'interactive',
      timeoutMs: 20_000,
    });
    expect(gw.resolveRoute(req({ agentName: 'X' })).timeoutMs).toBe(120_000);
  });

  it('turns a refusal into a non-retryable REFUSAL and falls back to the secondary provider', async () => {
    const primary = new FakeProvider('anthropic', (r) => ({ ...ok(r), stopReason: 'refusal', refusalCategory: 'cyber' }));
    const secondary = new FakeProvider('openai', (r) => ok(r, 'openai'));
    const res = await gateway([primary, secondary]).complete(req());
    expect(primary.calls).toHaveLength(1);
    expect(res.provider).toBe('openai');

    const err = await gateway([primary]).complete(req()).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'REFUSAL', retryable: false, category: 'cyber', provider: 'anthropic' });
  });

  it('retries a max_tokens truncation once with a doubled budget, then throws TRUNCATED', async () => {
    let truncate = 1;
    const p = new FakeProvider('anthropic', (r, n) => ({ ...ok(r), stopReason: n <= truncate ? 'max_tokens' : 'end_turn' }));
    const res = await gateway([p]).complete(req({ purpose: 'classify' }));
    expect(p.calls.map((c) => c.maxTokens)).toEqual([4000, 8000]);
    expect(res.gateway?.attempts).toBe(2);

    truncate = 99;
    const p2 = new FakeProvider('anthropic', (r) => ({ ...ok(r), stopReason: 'max_tokens' }));
    await expect(gateway([p2]).complete(req({ purpose: 'score' }))).rejects.toMatchObject({ kind: 'TRUNCATED' });
    expect(p2.calls.map((c) => c.maxTokens)).toEqual([16_000, 32_000]);
  });

  it('throws BUDGET_EXCEEDED once the daily USD budget is spent and resets the next day', async () => {
    const p = new FakeProvider('anthropic', (r) => ok(r, 'anthropic', { inputTokens: 1_000_000, outputTokens: 0 }));
    const store = new InMemoryBudgetStore();
    const gw = gateway([p], { budget: { maxUsdPerDay: 1, store } });
    const first = await gw.complete(req()); // opus: $4 / 1M input
    expect(first.gateway?.estimatedCostUsd).toBeCloseTo(4);
    await expect(gw.complete(req())).rejects.toMatchObject({ kind: 'BUDGET_EXCEEDED', retryable: false });
    expect(p.calls).toHaveLength(1);
    vi.setSystemTime(new Date('2026-06-02T00:00:01Z'));
    await expect(gw.complete(req())).resolves.toBeDefined();
  });

  it('enforces the token budget too', async () => {
    const p = new FakeProvider('anthropic', (r) => ok(r));
    const gw = gateway([p], { budget: { maxTokensPerDay: 20 } });
    await gw.complete(req());
    await gw.complete(req());
    await expect(gw.complete(req())).rejects.toMatchObject({ kind: 'BUDGET_EXCEEDED' });
  });

  it('respects max in-flight across concurrent callers', async () => {
    let active = 0;
    let peak = 0;
    const p = new FakeProvider('anthropic', async (r) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((res) => setTimeout(res, 100));
      active -= 1;
      return ok(r);
    });
    const gw = gateway([p], { limits: { maxInFlight: 2 } });
    const all = Promise.all(Array.from({ length: 6 }, () => gw.complete(req())));
    await vi.advanceTimersByTimeAsync(0);
    expect(gw.health()[0]).toMatchObject({ inFlight: 2, queued: 4 });
    await vi.advanceTimersByTimeAsync(300);
    await all;
    expect(peak).toBe(2);
    expect(p.calls).toHaveLength(6);
  });

  it('shares a requests-per-minute token bucket', async () => {
    const p = new FakeProvider('anthropic', (r) => ok(r));
    const gw = gateway([p], { limits: { requestsPerMinute: 2 } });
    const all = Promise.all([gw.complete(req()), gw.complete(req()), gw.complete(req())]);
    await vi.advanceTimersByTimeAsync(0);
    expect(p.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(p.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await all;
    expect(p.calls).toHaveLength(3);
  });

  it('passes non-provider errors through untouched (no retry)', async () => {
    const boom = new TypeError('handler bug');
    const p = new FakeProvider('mock', () => {
      throw boom;
    });
    await expect(gateway([p]).complete(req())).rejects.toBe(boom);
    expect(p.calls).toHaveLength(1);
  });

  it('serves MockLLMProvider unchanged (deterministic, no model override)', async () => {
    const tool = defineTool({ name: 'pick', description: 'd', schema: z.object({ a: z.string() }) });
    const r = { system: 's', messages: [{ role: 'user' as const, content: 'x' }], tools: [toolToSpec(tool)], toolChoice: { name: 'pick' } };
    const direct = await new MockLLMProvider().onTool('pick', () => ({ a: 'y' })).complete(r);
    const mock = new MockLLMProvider().onTool('pick', () => ({ a: 'y' }));
    const viaGw = await createLLMGateway({ mode: 'mock' }, { providers: [mock] }).complete(r);
    const { gateway: info, ...rest } = viaGw;
    expect(rest).toEqual(direct);
    expect(info).toMatchObject({ provider: 'mock', model: 'mock-llm-1', attempts: 1 });
    expect(mock.calls[0]!.request.model).toBeUndefined();
  });
});

describe('normalizeProviderError', () => {
  it('classifies statuses and parses retry-after headers', () => {
    expect(normalizeProviderError(new FakeAPIError(529), 'anthropic')).toMatchObject({ kind: 'SERVER', retryable: true });
    expect(normalizeProviderError(new FakeAPIError(429, { 'retry-after-ms': '1500' }), 'openai')).toMatchObject({
      kind: 'RATE_LIMIT',
      retryAfterMs: 1500,
    });
    const headers = new Headers({ 'retry-after': '3' });
    expect(normalizeProviderError(Object.assign(new Error('x'), { status: 429, headers }), 'anthropic')?.retryAfterMs).toBe(3000);
    expect(normalizeProviderError(new FakeAPIError(401), 'anthropic')).toMatchObject({ kind: 'INVALID_REQUEST', retryable: false });
    class APIConnectionTimeoutError extends Error {}
    expect(normalizeProviderError(new APIConnectionTimeoutError('t'), 'anthropic')?.kind).toBe('TIMEOUT');
    expect(normalizeProviderError(new Error('plain'), 'anthropic')).toBeUndefined();
  });
});

describe('AnthropicProvider payload', () => {
  function fakeClient() {
    const create = vi.fn(async (params: { model: string }) => ({
      model: params.model,
      content: [{ type: 'tool_use', id: 't1', name: 'extract', input: { a: 1 } }],
      stop_reason: 'tool_use',
      usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 900, cache_creation_input_tokens: 50 },
    }));
    return { client: { messages: { create } } as never, create };
  }
  const tools = [{ name: 'extract', description: 'd', inputSchema: { type: 'object' } }];

  it('marks system prompt and cacheable prefix with cache_control and reports cache usage', async () => {
    const { client, create } = fakeClient();
    const provider = new AnthropicProvider({ apiKey: 'k', client });
    const res = await provider.complete({
      system: 'You are an analyst.',
      cacheablePrefix: 'REFERENCE DOCUMENT ...',
      messages: [{ role: 'user', content: 'go' }],
    });
    const params = create.mock.calls[0]![0] as Record<string, unknown>;
    expect(params.model).toBe('claude-opus-5-5');
    expect(params.system).toEqual([
      { type: 'text', text: 'You are an analyst.', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'REFERENCE DOCUMENT ...', cache_control: { type: 'ephemeral' } },
    ]);
    expect(res.usage).toEqual({ inputTokens: 100, outputTokens: 20, totalTokens: 1070, cacheReadTokens: 900, cacheWriteTokens: 50 });
  });

  it('never sends temperature; uses auto + strict tools + a steering line; sends effort and the routed model', async () => {
    const { client, create } = fakeClient();
    const provider = new AnthropicProvider({ apiKey: 'k', client });
    const controller = new AbortController();
    for (const model of ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5']) {
      await provider.complete({
        system: 'sys',
        messages: [{ role: 'user', content: 'go' }],
        tools: [{ name: 'extract', description: 'd', inputSchema: { type: 'object', properties: { a: { type: 'object', properties: {} } } } }],
        toolChoice: { name: 'extract' },
        temperature: 0,
        effort: 'low',
        model,
        signal: controller.signal,
      });
    }
    for (const [i, call] of create.mock.calls.entries()) {
      const [params, opts] = call as unknown as [Record<string, any>, { signal: AbortSignal }];
      expect(params.model).toBe(['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'][i]);
      expect(params).not.toHaveProperty('temperature');
      expect(params.tool_choice).toEqual({ type: 'auto' });
      expect(params.output_config).toEqual({ effort: 'low' });
      expect(params.tools[0]).toMatchObject({
        strict: true,
        input_schema: {
          additionalProperties: false,
          required: [],
          properties: { a: { additionalProperties: false, required: [] } },
        },
      });
      expect(params.system.at(-1)).toEqual({ type: 'text', text: expect.stringContaining('`extract` tool') });
      expect(opts.signal).toBe(controller.signal);
    }
  });

  it('passes tool_choice none through and maps refusal stop_details', async () => {
    const create = vi.fn(async () => ({
      model: 'claude-opus-5-5',
      content: [],
      stop_reason: 'refusal',
      stop_details: { type: 'refusal', category: 'bio', explanation: 'x' },
      usage: { input_tokens: 1, output_tokens: 0 },
    }));
    const provider = new AnthropicProvider({ apiKey: 'k', client: { messages: { create } } as never });
    const res = await provider.complete({
      messages: [{ role: 'user', content: 'go' }],
      tools: [{ name: 't', description: 'd', inputSchema: { type: 'object' } }],
      toolChoice: 'none',
    });
    expect((create.mock.calls[0] as unknown as [Record<string, unknown>])[0].tool_choice).toEqual({ type: 'none' });
    expect(res).toMatchObject({ stopReason: 'refusal', refusalCategory: 'bio' });
  });

  it('can disable prompt caching', () => {
    const { client } = fakeClient();
    const provider = new AnthropicProvider({ apiKey: 'k', client, promptCaching: false });
    expect(provider.buildParams({ system: 'sys', messages: [] }).system).toBe('sys');
  });
});

describe('gateway config + BaseAgent integration', () => {
  it('parses env into a gateway config', () => {
    const cfg = llmGatewayConfigFromEnv({
      MOCK_LLM_MODE: 'false',
      LLM_PROVIDER: 'anthropic',
      LLM_FALLBACK_PROVIDER: 'openai',
      LLM_RPM: '120',
      LLM_MAX_INFLIGHT: '8',
      LLM_DAILY_BUDGET_USD: '25',
      ANTHROPIC_MODEL_CHEAP: 'claude-haiku-5-5',
      LLM_MODEL_ROUTES: '{"MatchAgent":{"purpose":"extract","effort":"high"}}',
    });
    expect(cfg).toMatchObject({
      mode: 'anthropic',
      fallbackProvider: 'openai',
      limits: { requestsPerMinute: 120, maxInFlight: 8 },
      budget: { maxUsdPerDay: 25 },
      timeouts: { interactiveMs: 20_000, batchMs: 120_000 },
      routes: { MatchAgent: { purpose: 'extract', effort: 'high' } },
    });
    expect(llmGatewayConfigFromEnv({}).mode).toBe('mock');
  });

  it('falls back to a mock-backed gateway when the API key is missing', () => {
    const reasons: string[] = [];
    const gw = createLLMGateway({ mode: 'anthropic' }, { onFallback: (r) => reasons.push(r) });
    expect(gw.name).toBe('mock');
    expect(reasons[0]).toMatch(/No API key/);
  });

  it('BaseAgent forwards agentName/feature metadata and records gateway accounting in tool calls', async () => {
    const tool = defineTool({ name: 'classify_reply', description: 'd', schema: z.object({ label: z.string() }) });
    const mock = new MockLLMProvider().onTool('classify_reply', () => ({ label: 'POSITIVE' }));
    const llm = createLLMGateway({}, { providers: [mock] });
    const runs: AgentRunRecord[] = [];
    class ReachoutAgent extends BaseAgent<string, string> {
      readonly name = 'ReachoutAgent';
      readonly featureName = 'outreach';
      protected async execute(input: string, exec: AgentExecution): Promise<string> {
        const out = await exec.structured(tool, { messages: [{ role: 'user', content: input }], metadata: { task: 'classify' } });
        return out.label;
      }
    }
    const agent = new ReachoutAgent({ llm, agentRuns: { log: async (r) => void runs.push(r) } });
    expect(await agent.run('yes please')).toBe('POSITIVE');
    expect(mock.calls[0]!.request.metadata).toEqual({ agentName: 'ReachoutAgent', feature: 'outreach', task: 'classify' });
    expect(runs[0]!.toolCalls[0]).toMatchObject({
      name: 'classify_reply',
      llm: { provider: 'mock', routeKey: 'classify', attempts: 1, callClass: 'interactive', effort: 'low' },
    });
    expect(runs[0]!.model).toBe('mock-llm-1');
  });
});
