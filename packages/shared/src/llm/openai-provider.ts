import OpenAI from 'openai';
import type { LLMProvider, LLMRequest, LLMResponse, LLMToolCall } from './types';

export interface OpenAIProviderOptions {
  apiKey: string;
  model?: string;
  defaultMaxTokens?: number;
  baseURL?: string;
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
    this.client = options.client ?? new OpenAI({ apiKey: options.apiKey, baseURL: options.baseURL });
    this.defaultMaxTokens = options.defaultMaxTokens ?? 4096;
  }

  async complete(request: LLMRequest): Promise<LLMResponse> {
    const choice = request.toolChoice ?? 'auto';
    const useTools = (request.tools?.length ?? 0) > 0 && choice !== 'none';

    const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
      ...(request.system ? [{ role: 'system' as const, content: request.system }] : []),
      ...request.messages.map((m) => ({ role: m.role, content: m.content })),
    ];

    const params: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming = {
      model: this.model,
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

    const res = await this.client.chat.completions.create(params);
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
    const inputTokens = res.usage?.prompt_tokens ?? 0;
    const outputTokens = res.usage?.completion_tokens ?? 0;
    return {
      text: msg?.content ?? '',
      toolCalls,
      usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
      model: res.model,
      provider: this.name,
      stopReason: res.choices[0]?.finish_reason ?? undefined,
    };
  }
}
