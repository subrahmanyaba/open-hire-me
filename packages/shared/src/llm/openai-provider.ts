import OpenAI from 'openai';
import type { LLMProvider, LLMRequest, LLMResponse, LLMToolCall } from './types';

export interface OpenAIProviderOptions {
  apiKey: string;
  model?: string;
  defaultMaxTokens?: number;
  baseURL?: string;
  /** SDK-level retries; LLMGateway constructs providers with 0 because it owns retries. */
  maxRetries?: number;
  /** SDK-level request timeout (ms). */
  timeoutMs?: number;
  client?: OpenAI;
}

/** OpenAI Chat Completions; structured output via function calling. */
export class OpenAIProvider implements LLMProvider {
  readonly name = 'openai';
  readonly model: string;
  private readonly client: OpenAI;
  private readonly defaultMaxTokens: number;

  constructor(options: OpenAIProviderOptions) {
    this.model = options.model ?? 'gpt-4o-mini';
    this.client =
      options.client ??
      new OpenAI({
        apiKey: options.apiKey,
        baseURL: options.baseURL,
        ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
        ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
      });
    this.defaultMaxTokens = options.defaultMaxTokens ?? 4096;
  }

  async complete(request: LLMRequest): Promise<LLMResponse> {
    const choice = request.toolChoice ?? 'auto';
    const useTools = (request.tools?.length ?? 0) > 0 && choice !== 'none';

    // OpenAI caches long prompt prefixes automatically; keep system + cacheablePrefix first and stable.
    const system = [request.system, request.cacheablePrefix].filter(Boolean).join('\n\n');
    const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
      ...(system ? [{ role: 'system' as const, content: system }] : []),
      ...request.messages.map((m) => ({ role: m.role, content: m.content })),
    ];

    const params: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming = {
      model: request.model ?? this.model,
      messages,
      max_tokens: request.maxTokens ?? this.defaultMaxTokens,
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    };
    if (useTools) {
      params.tools = request.tools!.map((t) => ({
        type: 'function' as const,
        function: { name: t.name, description: t.description, parameters: t.inputSchema },
      }));
      params.tool_choice =
        typeof choice === 'object'
          ? { type: 'function', function: { name: choice.name } }
          : choice === 'any'
            ? 'required'
            : 'auto';
    }

    const res = await this.client.chat.completions.create(params, request.signal ? { signal: request.signal } : undefined);
    const msg = res.choices[0]?.message;
    const toolCalls: LLMToolCall[] = [];
    for (const call of msg?.tool_calls ?? []) {
      if (call.type !== 'function') continue;
      let input: unknown;
      try {
        input = JSON.parse(call.function.arguments || '{}');
      } catch {
        input = { __unparsed: call.function.arguments };
      }
      toolCalls.push({ id: call.id, name: call.function.name, input });
    }
    const promptTokens = res.usage?.prompt_tokens ?? 0;
    const cacheReadTokens = res.usage?.prompt_tokens_details?.cached_tokens ?? 0;
    const inputTokens = Math.max(0, promptTokens - cacheReadTokens);
    const outputTokens = res.usage?.completion_tokens ?? 0;
    return {
      text: msg?.content ?? '',
      toolCalls,
      usage: { inputTokens, outputTokens, totalTokens: promptTokens + outputTokens, cacheReadTokens, cacheWriteTokens: 0 },
      model: res.model,
      provider: this.name,
      stopReason: normalizeFinishReason(res.choices[0]?.finish_reason),
    };
  }
}

function normalizeFinishReason(reason: string | null | undefined): string | undefined {
  if (!reason) return undefined;
  if (reason === 'length') return 'max_tokens';
  if (reason === 'content_filter') return 'refusal';
  if (reason === 'tool_calls') return 'tool_use';
  if (reason === 'stop') return 'end_turn';
  return reason;
}
