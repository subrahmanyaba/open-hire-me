/* eslint-disable @typescript-eslint/no-explicit-any -- any is the deliberate existential type for heterogeneous tool registries/definitions (unknown would break parameter variance). */
import { performance } from 'node:perf_hooks';
import { errorMessage } from './errors';
import { createId } from './ids';
import type { AgentRunLogger, AgentRunRecord, AgentRunScope, AgentToolCallLog } from './logging';
import type { LLMCallInfo, LLMProvider, LLMRequest, LLMResponse } from './llm/types';
import { parseToolInput, toolToSpec, type ToolDefinition, type ToolRegistry } from './tools';

export interface AgentDeps {
  llm: LLMProvider;
  agentRuns: AgentRunLogger;
  clock?: () => Date;
  tools?: ToolRegistry<any>;
}

/**
 * Per-run handle passed to `BaseAgent.execute`. Every LLM call made through it is metered
 * (tokens) and every tool call recorded, so the AgentRun log is complete without manual bookkeeping.
 */
export class AgentExecution {
  tokensUsed = 0;
  readonly toolCalls: AgentToolCallLog[] = [];
  model: string | null = null;
  /** Per-call gateway accounting (provider, model, attempts, cache tokens, latency) when served by LLMGateway. */
  readonly llmCalls: LLMCallInfo[] = [];

  constructor(
    private readonly llm: LLMProvider,
    /** Correlation ids - mutable so an agent can attach ids discovered mid-run. */
    readonly scope: AgentRunScope,
    private readonly tools?: ToolRegistry<any>,
    /** Identity forwarded as `metadata.agentName` / `metadata.feature` so the gateway can route per agent. */
    private readonly agent?: { agentName: string; feature: string; purpose?: string },
  ) {}

  /** Raw completion; usage and returned tool calls are recorded. */
  async complete(request: LLMRequest): Promise<LLMResponse> {
    const req: LLMRequest = this.agent
      ? {
          ...request,
          metadata: {
            agentName: this.agent.agentName,
            feature: this.agent.feature,
            ...(this.agent.purpose ? { purpose: this.agent.purpose } : {}),
            ...(request.metadata ?? {}),
          },
        }
      : request;
    const res = await this.llm.complete(req);
    this.tokensUsed += res.usage.totalTokens;
    this.model = res.model;
    if (res.gateway) this.llmCalls.push(res.gateway);
    for (const call of res.toolCalls) {
      // `llm` rides along in the persisted toolCalls JSON (AgentRun schema unchanged).
      const entry: AgentToolCallLog & { llm?: LLMCallInfo } = { id: call.id, name: call.name, input: call.input };
      if (res.gateway) entry.llm = res.gateway;
      this.toolCalls.push(entry);
    }
    return res;
  }

  /**
   * Structured output: forces the model to call `tool` and returns its zod-validated input.
   * Throws ValidationError when the model output does not match the schema.
   */
  async structured<I>(tool: ToolDefinition<I, any, any>, request: Omit<LLMRequest, 'tools' | 'toolChoice'>): Promise<I> {
    const res = await this.complete({ ...request, tools: [toolToSpec(tool)], toolChoice: { name: tool.name } });
    const call = res.toolCalls.find((c) => c.name === tool.name);
    if (!call) throw new Error(`Model did not call required tool '${tool.name}'`);
    return parseToolInput(tool, call.input);
  }

  /** Runs every tool call in `response` through the registry (validate + execute) and records outputs. */
  async executeToolCalls<C>(response: LLMResponse, context: C): Promise<Array<{ name: string; output: unknown }>> {
    if (!this.tools) throw new Error('executeToolCalls requires a ToolRegistry in AgentDeps.tools');
    const results: Array<{ name: string; output: unknown }> = [];
    for (const call of response.toolCalls) {
      const executed = await this.tools.execute(call, context);
      const logged = this.toolCalls.find((t) => t.id === call.id);
      if (logged) logged.output = executed.output;
      results.push({ name: call.name, output: executed.output });
    }
    return results;
  }

  /** Record a non-LLM tool invocation (e.g. a search adapter call). */
  recordToolCall(call: AgentToolCallLog): void {
    this.toolCalls.push(call);
  }

  addTokens(n: number): void {
    this.tokensUsed += n;
  }
}

/**
 * Base class for every agent. `run()` measures latency, sums tokens, captures tool calls and writes
 * exactly one AgentRun record (SUCCESS or FAILED) via the injected AgentRunLogger, then rethrows failures.
 */
export abstract class BaseAgent<I, O> {
  abstract readonly name: string;
  abstract readonly featureName: string;
  /** Default LLM routing purpose for this agent's calls (e.g. 'extract'); per-call `metadata.purpose` wins. */
  readonly purpose?: string;

  constructor(protected readonly deps: AgentDeps) {}

  protected abstract execute(input: I, exec: AgentExecution): Promise<O>;

  /** Override to trim/redact what is persisted in the run log. */
  protected summarizeInput(input: I): unknown {
    return input;
  }

  protected summarizeOutput(output: O): unknown {
    return output;
  }

  async run(input: I, scope: AgentRunScope = {}): Promise<O> {
    const clock = this.deps.clock ?? (() => new Date());
    const startedAt = clock();
    const t0 = performance.now();
    const exec = new AgentExecution(this.deps.llm, { ...scope }, this.deps.tools, {
      agentName: this.name,
      feature: this.featureName,
      ...(this.purpose ? { purpose: this.purpose } : {}),
    });
    let output: O | undefined;
    let failure: unknown;
    try {
      output = await this.execute(input, exec);
      return output;
    } catch (err) {
      failure = err;
      throw err;
    } finally {
      const latencyMs = Math.max(0, Math.round(performance.now() - t0));
      const record: AgentRunRecord = {
        id: createId(),
        agentName: this.name,
        featureName: this.featureName,
        batchId: exec.scope.batchId ?? null,
        jobId: exec.scope.jobId ?? null,
        candidateId: exec.scope.candidateId ?? null,
        matchId: exec.scope.matchId ?? null,
        toolCalls: exec.toolCalls,
        tokensUsed: exec.tokensUsed,
        latencyMs,
        status: failure === undefined ? 'SUCCESS' : 'FAILED',
        error: failure === undefined ? null : errorMessage(failure),
        model: exec.model ?? this.deps.llm.model,
        input: safeSummary(() => this.summarizeInput(input)),
        output: failure === undefined ? safeSummary(() => this.summarizeOutput(output as O)) : null,
        startedAt,
        finishedAt: new Date(startedAt.getTime() + latencyMs),
      };
      try {
        await this.deps.agentRuns.log(record);
      } catch (logErr) {
        // eslint-disable-next-line no-console -- last resort: the AgentRun logger itself failed
        console.error(`[agent:${this.name}] failed to write AgentRun`, logErr);
      }
    }
  }
}

function safeSummary(fn: () => unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(fn() ?? null));
  } catch {
    return null;
  }
}
