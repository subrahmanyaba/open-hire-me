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
  /** Free-form tags (e.g. agent name) - providers may log them; mocks may route on them. */
  metadata?: Record<string, string>;
}

export interface LLMToolCall {
  id: string;
  name: string;
  input: unknown;
}

export interface LLMUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface LLMResponse {
  text: string;
  toolCalls: LLMToolCall[];
  usage: LLMUsage;
  model: string;
  provider: string;
  stopReason?: string;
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
  };
}
