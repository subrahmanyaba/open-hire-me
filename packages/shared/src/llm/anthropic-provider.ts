import Anthropic from '@anthropic-ai/sdk';
import type { LLMProvider, LLMRequest, LLMResponse, LLMToolCall } from './types';

export interface AnthropicProviderOptions {
  apiKey: string;
  model?: string;
  defaultMaxTokens?: number;
  /** Injectable client (tests). */
  client?: Anthropic;
}

/** Anthropic Messages API; structured output via tool use (forced `tool_choice`). */
export class AnthropicProvider implements LLMProvider {
  readonly name = 'anthropic';
  readonly model: string;
  private readonly client: Anthropic;
  private readonly defaultMaxTokens: number;

  constructor(options: AnthropicProviderOptions) {
    this.model = options.model ?? 'claude-sonnet-5-5';
    this.client = options.client ?? new Anthropic({ apiKey: options.apiKey });
    this.defaultMaxTokens = options.defaultMaxTokens ?? 4096;
  }

  async complete(request: LLMRequest): Promise<LLMResponse> {
    const choice = request.toolChoice ?? 'auto';
    const useTools = (request.tools?.length ?? 0) > 0 && choice !== 'none';

    const params: Anthropic.MessageCreateParamsNonStreaming = {
      model: this.model,
      max_tokens: request.maxTokens ?? this.defaultMaxTokens,
      messages: request.messages.map((m) => ({ role: m.role, content: m.content })),
      ...(request.system ? { system: request.system } : {}),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    };
    if (useTools) {
      params.tools = request.tools!.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
      }));
      params.tool_choice =
        typeof choice === 'object'
          ? { type: 'tool', name: choice.name }
          : choice === 'any'
            ? { type: 'any' }
            : { type: 'auto' };
    }

    const res = await this.client.messages.create(params);

    let text = '';
    const toolCalls: LLMToolCall[] = [];
    for (const block of res.content) {
      if (block.type === 'text') text += block.text;
      else if (block.type === 'tool_use') toolCalls.push({ id: block.id, name: block.name, input: block.input });
    }
    const inputTokens = res.usage.input_tokens;
    const outputTokens = res.usage.output_tokens;
    return {
      text,
      toolCalls,
      usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
      model: res.model,
      provider: this.name,
      stopReason: res.stop_reason ?? undefined,
    };
  }
}
