/** JSON Schema object describing a tool's input (subset sufficient for LLM tool use). */
export type JsonSchema = Record<string, unknown>;

export interface LLMMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface LLMToolSpec {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

/**
 * - 'auto': model decides
 * - 'any': model must call some tool
 * - 'none': no tool calls
 * - { name }: model must call exactly this tool (structured output)
 */
export type LLMToolChoice = 'auto' | 'any' | 'none' | { name: string };

export interface LLMRequest {
  system?: string;
  messages: LLMMessage[];
  tools?: LLMToolSpec[];
  toolChoice?: LLMToolChoice;
  maxTokens?: number;
  temperature?: number;
  /**
   * Free-form tags - providers may log them; mocks may route on them; LLMGateway routes on
   * `agentName` / `feature` / `purpose` (aliases `task`, `op`) / `routeKey`. BaseAgent fills `agentName` + `feature`.
   */
  metadata?: Record<string, string>;
  /** Per-call model override (set by LLMGateway routing). Providers fall back to their default model. */
  model?: string;
  /**
   * Large, stable context placed after the system prompt (e.g. a job description reused across many calls).
   * Anthropic marks it with `cache_control: ephemeral`; other providers append it to the system prompt.
   */
  cacheablePrefix?: string;
  /**
   * Reasoning effort (Anthropic `output_config.effort`); set per route by LLMGateway. Ignored by other providers.
   * Note: Anthropic requests never send `temperature` (current models reject non-default sampling params).
   */
  effort?: LLMEffort;
  /** Abort signal (set by LLMGateway for per-call timeouts); providers forward it to the SDK. */
  signal?: AbortSignal;
}

export type LLMEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface LLMToolCall {
  id: string;
  name: string;
  input: unknown;
}

export interface LLMUsage {
  /** Uncached input tokens. */
  inputTokens: number;
  outputTokens: number;
  /** inputTokens + outputTokens + cache read/write tokens. */
  totalTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/** Per-call accounting attached by LLMGateway. */
export interface LLMCallInfo {
  provider: string;
  model: string;
  routeKey: string;
  callClass: string;
  effort?: LLMEffort;
  /** Attempts across all providers (1 = first try succeeded). */
  attempts: number;
  /** True when the secondary provider served the call. */
  fallbackUsed: boolean;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  latencyMs: number;
  estimatedCostUsd: number;
}

export interface LLMResponse {
  text: string;
  toolCalls: LLMToolCall[];
  usage: LLMUsage;
  model: string;
  provider: string;
  /**
   * Normalised where possible: 'end_turn' | 'tool_use' | 'max_tokens' | 'refusal' | provider-specific.
   * OpenAI 'length' -> 'max_tokens', 'content_filter' -> 'refusal'.
   */
  stopReason?: string;
  /** Refusal category (Anthropic `stop_details.category`) when stopReason is 'refusal'. */
  refusalCategory?: string | null;
  /** Present when served through LLMGateway. */
  gateway?: LLMCallInfo;
}

export interface LLMProvider {
  readonly name: string;
  readonly model: string;
  complete(request: LLMRequest): Promise<LLMResponse>;
}

export function emptyUsage(): LLMUsage {
  return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
}

export function addUsage(a: LLMUsage, b: LLMUsage): LLMUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    ...(a.cacheReadTokens !== undefined || b.cacheReadTokens !== undefined
      ? { cacheReadTokens: (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0) }
      : {}),
    ...(a.cacheWriteTokens !== undefined || b.cacheWriteTokens !== undefined
      ? { cacheWriteTokens: (a.cacheWriteTokens ?? 0) + (b.cacheWriteTokens ?? 0) }
      : {}),
  };
}
