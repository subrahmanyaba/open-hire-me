import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AgentExecution, BaseAgent } from './agent';
import { ValidationError } from './errors';
import { MockLLMProvider } from './llm/mock-provider';
import { MemoryAgentRunLogger, MemoryAuditLogger, SinkAgentRunLogger, type AgentRunRecord } from './logging';
import { defineTool, ToolRegistry } from './tools';
import { parseOrThrow, zId, zIsoDate } from './zod';

const summarizeTool = defineTool({
  name: 'summarize',
  description: 'Summarize a document',
  schema: z.object({ summary: z.string().min(1), keywords: z.array(z.string()) }),
});

const lookupTool = defineTool<{ key: string }, string, { prefix: string }>({
  name: 'lookup',
  description: 'Look up a value',
  schema: z.object({ key: z.string() }),
  execute: (input, ctx) => `${ctx.prefix}${input.key}`,
});

class SummarizerAgent extends BaseAgent<{ text: string }, { summary: string; keywords: string[] }> {
  readonly name = 'SummarizerAgent';
  readonly featureName = 'docs';

  protected async execute(input: { text: string }, exec: AgentExecution) {
    exec.recordToolCall({ name: 'fetch_source', input: { len: input.text.length }, output: 'ok' });
    exec.scope.candidateId = 'subject-1';
    return exec.structured(summarizeTool, { system: 'Summarize.', messages: [{ role: 'user', content: input.text }] });
  }
}

class FailingAgent extends BaseAgent<null, never> {
  readonly name = 'FailingAgent';
  readonly featureName = 'docs';
  protected async execute(_input: null, exec: AgentExecution): Promise<never> {
    await exec.complete({ messages: [{ role: 'user', content: 'x' }] });
    throw new Error('downstream exploded');
  }
}

describe('BaseAgent', () => {
  const clock = () => new Date('2026-12-11T09:00:00Z');

  it('logs a SUCCESS run with tokens, tool calls, latency and scope ids', async () => {
    const llm = new MockLLMProvider().onTool('summarize', ({ lastUserMessage }) => ({
      summary: lastUserMessage.slice(0, 5),
      keywords: ['a'],
    }));
    const runs = new MemoryAgentRunLogger();
    const agent = new SummarizerAgent({ llm, agentRuns: runs, clock });
    const out = await agent.run({ text: 'hello world' }, { batchId: 'b1', jobId: 'j1' });

    expect(out).toEqual({ summary: 'hello', keywords: ['a'] });
    expect(runs.records).toHaveLength(1);
    const r = runs.records[0]!;
    expect(r).toMatchObject({
      agentName: 'SummarizerAgent',
      featureName: 'docs',
      batchId: 'b1',
      jobId: 'j1',
      candidateId: 'subject-1',
      status: 'SUCCESS',
      error: null,
      model: 'mock-llm-1',
    });
    expect(r.tokensUsed).toBe(llm.calls[0]!.response.usage.totalTokens);
    expect(r.toolCalls.map((t) => t.name)).toEqual(['fetch_source', 'summarize']);
    expect(r.latencyMs).toBeGreaterThanOrEqual(0);
    expect(r.startedAt.toISOString()).toBe('2026-12-11T09:00:00.000Z');
    expect(r.output).toEqual(out);
  });

  it('logs a FAILED run and rethrows', async () => {
    const runs = new MemoryAgentRunLogger();
    const agent = new FailingAgent({ llm: new MockLLMProvider(), agentRuns: runs, clock });
    await expect(agent.run(null)).rejects.toThrow('downstream exploded');
    expect(runs.records[0]).toMatchObject({ status: 'FAILED', error: 'downstream exploded', output: null });
    expect(runs.records[0]!.tokensUsed).toBeGreaterThan(0);
  });

  it('fails the run when structured output violates the schema', async () => {
    const runs: AgentRunRecord[] = [];
    const llm = new MockLLMProvider().onTool('summarize', () => ({ summary: '', keywords: 'nope' }));
    const agent = new SummarizerAgent({ llm, agentRuns: new SinkAgentRunLogger((r) => void runs.push(r)), clock });
    await expect(agent.run({ text: 'x' })).rejects.toBeInstanceOf(ValidationError);
    expect(runs[0]!.status).toBe('FAILED');
  });
});

describe('ToolRegistry', () => {
  it('validates, executes and exposes specs', async () => {
    const reg = new ToolRegistry<{ prefix: string }>([lookupTool, summarizeTool]);
    expect(reg.specs().map((s) => s.name)).toEqual(['lookup', 'summarize']);
    expect(reg.specs(['lookup'])[0]!.inputSchema).toMatchObject({
      type: 'object',
      properties: { key: { type: 'string' } },
      required: ['key'],
    });
    const res = await reg.execute({ id: 'c1', name: 'lookup', input: { key: 'k' } }, { prefix: 'v:' });
    expect(res.output).toBe('v:k');
    expect(() => reg.parse({ name: 'lookup', input: { key: 1 } })).toThrow(ValidationError);
    expect(() => reg.register(lookupTool)).toThrow(/already/);
    expect(() => reg.get('missing')).toThrow(/Unknown/);
  });

  it('rejects invalid tool names', () => {
    expect(() => defineTool({ name: 'bad name', description: '', schema: z.object({}) })).toThrow();
  });

  it('executeToolCalls runs registry tools and records outputs', async () => {
    const llm = new MockLLMProvider().onTool('lookup', () => ({ key: 'z' }));
    const reg = new ToolRegistry<{ prefix: string }>([lookupTool]);
    const exec = new AgentExecution(llm, {}, reg);
    const res = await exec.complete({ messages: [{ role: 'user', content: 'go' }], tools: reg.specs() });
    const results = await exec.executeToolCalls(res, { prefix: 'p-' });
    expect(results).toEqual([{ name: 'lookup', output: 'p-z' }]);
    expect(exec.toolCalls[0]!.output).toBe('p-z');
  });
});

describe('loggers and zod helpers', () => {
  it('MemoryAuditLogger stamps id and time', async () => {
    const audit = new MemoryAuditLogger(() => new Date('2026-12-11T09:00:00Z'));
    const rec = await audit.log({ actor: 'u1', action: 'APPROVED', entityType: 'Thing', entityId: 't1' });
    expect(rec.id).toBeTruthy();
    expect(audit.records[0]!.createdAt.toISOString()).toBe('2026-12-11T09:00:00.000Z');
  });

  it('parseOrThrow returns data or throws ValidationError with issues', () => {
    const schema = z.object({ id: zId, at: zIsoDate });
    expect(parseOrThrow(schema, { id: 'a', at: '2026-12-11T09:00:00Z' }).id).toBe('a');
    try {
      parseOrThrow(schema, { id: '', at: 'yesterday' });
      expect.unreachable();
    } catch (e) {
      const err = e as ValidationError;
      expect(err.statusCode).toBe(400);
      expect(err.issues.map((i) => i.path).sort()).toEqual(['at', 'id']);
    }
  });
});
