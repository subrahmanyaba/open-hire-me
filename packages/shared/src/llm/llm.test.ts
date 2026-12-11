import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { toolToSpec, defineTool } from '../tools';
import { cosineSimilarity, embed, EMBEDDING_DIMENSIONS, toPgVector } from './embedding';
import { createLLMProvider } from './factory';
import { defaultFromSchema, MockLLMProvider } from './mock-provider';

const extractTool = defineTool({
  name: 'extract_facts',
  description: 'Extract facts',
  schema: z.object({
    topics: z.array(z.string()),
    level: z.enum(['LOW', 'HIGH']),
    score: z.number().min(1),
    note: z.string().optional(),
  }),
});

describe('MockLLMProvider', () => {
  it('returns registered structured output for a forced tool', async () => {
    const mock = new MockLLMProvider();
    mock.onTool('extract_facts', ({ lastUserMessage }) => ({
      topics: lastUserMessage.split(' '),
      level: 'HIGH',
      score: 5,
    }));
    const res = await mock.complete({
      system: 'sys',
      messages: [{ role: 'user', content: 'alpha beta' }],
      tools: [toolToSpec(extractTool)],
      toolChoice: { name: 'extract_facts' },
    });
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]!.input).toEqual({ topics: ['alpha', 'beta'], level: 'HIGH', score: 5 });
    expect(res.text).toBe('');
    expect(res.usage.totalTokens).toBe(res.usage.inputTokens + res.usage.outputTokens);
    expect(res.usage.inputTokens).toBeGreaterThan(0);
  });

  it('is deterministic for identical requests across instances', async () => {
    const req = { messages: [{ role: 'user' as const, content: 'hello there' }] };
    const a = await new MockLLMProvider().complete(req);
    const b = await new MockLLMProvider().complete(req);
    expect(a).toEqual(b);
  });

  it('synthesizes schema-valid defaults when no handler is registered', async () => {
    const mock = new MockLLMProvider();
    const res = await mock.complete({
      messages: [{ role: 'user', content: 'x' }],
      tools: [toolToSpec(extractTool)],
      toolChoice: 'any',
    });
    expect(extractTool.schema.safeParse(res.toolCalls[0]!.input).success).toBe(true);
  });

  it('routes text via prompt handlers then default responder', async () => {
    const mock = new MockLLMProvider().onPrompt(/classify/i, 'POSITIVE').onText(({ lastUserMessage }) => `echo:${lastUserMessage}`);
    const a = await mock.complete({ system: 'Classify the reply', messages: [{ role: 'user', content: 'yes!' }] });
    const b = await mock.complete({ messages: [{ role: 'user', content: 'hi' }] });
    expect(a.text).toBe('POSITIVE');
    expect(b.text).toBe('echo:hi');
    expect(mock.calls).toHaveLength(2);
  });

  it("does not call tools under toolChoice 'auto' without a handler, nor under 'none'", async () => {
    const mock = new MockLLMProvider();
    const tools = [toolToSpec(extractTool)];
    const auto = await mock.complete({ messages: [{ role: 'user', content: 'q' }], tools });
    expect(auto.toolCalls).toHaveLength(0);
    mock.onTool('extract_facts', () => ({ topics: [], level: 'LOW', score: 1 }));
    const none = await mock.complete({ messages: [{ role: 'user', content: 'q' }], tools, toolChoice: 'none' });
    expect(none.toolCalls).toHaveLength(0);
    const auto2 = await mock.complete({ messages: [{ role: 'user', content: 'q' }], tools });
    expect(auto2.toolCalls[0]!.name).toBe('extract_facts');
  });

  it('throws when the forced tool is missing from the request', async () => {
    await expect(
      new MockLLMProvider().complete({ messages: [], tools: [], toolChoice: { name: 'nope' } }),
    ).resolves.toBeDefined(); // no tools -> plain text
    await expect(
      new MockLLMProvider().complete({ messages: [], tools: [toolToSpec(extractTool)], toolChoice: { name: 'nope' } }),
    ).rejects.toThrow(/nope/);
  });

  it('defaultFromSchema handles nullable unions and min items', () => {
    expect(defaultFromSchema({ anyOf: [{ type: 'null' }, { type: 'string' }] })).toBe('mock');
    expect(defaultFromSchema({ type: 'array', minItems: 2, items: { type: 'integer', minimum: 3 } })).toEqual([3, 3]);
  });
});

describe('createLLMProvider', () => {
  it('returns mock in mock mode and falls back when the key is missing', () => {
    expect(createLLMProvider({ mode: 'mock' }).name).toBe('mock');
    const reasons: string[] = [];
    expect(createLLMProvider({ mode: 'anthropic', onFallback: (r) => reasons.push(r) }).name).toBe('mock');
    expect(reasons).toHaveLength(1);
    expect(() => createLLMProvider({ mode: 'openai', fallbackToMock: false })).toThrow();
  });

  it('builds real providers when keys are present (no network on construction)', () => {
    const a = createLLMProvider({ mode: 'anthropic', apiKey: 'sk-test', model: 'claude-sonnet-5-5' });
    const o = createLLMProvider({ mode: 'openai', apiKey: 'sk-test', model: 'gpt-4o-mini' });
    expect([a.name, a.model]).toEqual(['anthropic', 'claude-sonnet-5-5']);
    expect([o.name, o.model]).toEqual(['openai', 'gpt-4o-mini']);
  });
});

describe('embed / cosineSimilarity', () => {
  it('produces normalized 1536-dim deterministic vectors', () => {
    const v = embed('Senior TypeScript engineer, Node.js, PostgreSQL');
    expect(v).toHaveLength(EMBEDDING_DIMENSIONS);
    const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
    expect(norm).toBeCloseTo(1, 6);
    expect(embed('Senior TypeScript engineer, Node.js, PostgreSQL')).toEqual(v);
  });

  it('ranks lexically related texts higher', () => {
    const q = embed('backend engineer typescript node.js postgres kubernetes');
    const close = embed('typescript node.js backend developer with postgres and kubernetes');
    const far = embed('pastry chef specialising in french desserts and bread');
    expect(cosineSimilarity(q, close)).toBeGreaterThan(cosineSimilarity(q, far));
    expect(cosineSimilarity(q, q)).toBeCloseTo(1, 6);
  });

  it('handles zero vectors and dimension mismatch', () => {
    expect(cosineSimilarity([0, 0], [1, 0])).toBe(0);
    expect(() => cosineSimilarity([1], [1, 2])).toThrow(/mismatch/);
    expect(embed('')).toEqual(new Array(EMBEDDING_DIMENSIONS).fill(0));
    expect(toPgVector([0.5, -1])).toBe('[0.5,-1]');
  });
});
