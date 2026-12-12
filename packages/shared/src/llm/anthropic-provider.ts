import Anthropic from '@anthropic-ai/sdk';
import type { JsonSchema, LLMProvider, LLMRequest, LLMResponse, LLMToolCall } from './types';

export interface AnthropicProviderOptions {
  apiKey: string;
  model?: string;
  defaultMaxTokens?: number;
  /** Mark the system prompt / cacheablePrefix with `cache_control: ephemeral`. Default true. */
  promptCaching?: boolean;
  /** SDK-level retries. LLMGateway owns retries, so it constructs providers with 0. SDK default (2) otherwise. */
  maxRetries?: number;
  /** SDK-level request timeout (ms). LLMGateway enforces per-call timeouts itself. */
  timeoutMs?: number;
  /** Injectable client (tests). */
  client?: Anthropic;
}

/**
 * Wire fields newer than the pinned SDK's types (`strict` on tools, `output_config.effort`).
 * Sent through the SDK via a typed widening of the params object - never a raw fetch.
 */
type ToolWithStrict = Anthropic.Tool & { strict?: boolean };
export type AnthropicRequestParams = Anthropic.MessageCreateParamsNonStreaming & {
  tools?: ToolWithStrict[];
  output_config?: { effort: NonNullable<LLMRequest['effort']> };
};

/**
 * Strict tool use requires every object schema to declare `additionalProperties: false` and `required`.
 * zod-to-json-schema already emits both for `z.object`; this fills them in for hand-written schemas.
 */
export function toStrictSchema(schema: JsonSchema): JsonSchema {
  const visit = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(visit);
    if (!node || typeof node !== 'object') return node;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) out[k] = visit(v);
    const isObject = out.type === 'object' || (out.properties !== undefined && typeof out.properties === 'object');
    if (isObject) {
      if (out.additionalProperties === undefined) out.additionalProperties = false;
      if (!Array.isArray(out.required)) out.required = [];
    }
    return out;
  };
  return visit(schema) as JsonSchema;
}

/**
 * Anthropic Messages API.
 * Structured output: current Claude models reject forced `tool_choice` (`any` / `tool`), so every request
 * uses `tool_choice: auto` + `strict: true` tools + a system instruction naming the required tool; the
 * gateway/agent layer validates the call. `temperature` is never sent (rejected by current models / API versions).
 */
export class AnthropicProvider implements LLMProvider {
  readonly name = 'anthropic';
  readonly model: string;
  private readonly client: Anthropic;
  private readonly defaultMaxTokens: number;
  private readonly promptCaching: boolean;

  constructor(options: AnthropicProviderOptions) {
    this.model = options.model ?? 'claude-opus-5-5';
    this.client =
      options.client ??
      new Anthropic({
        apiKey: options.apiKey,
        ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
        ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
      });
    this.defaultMaxTokens = options.defaultMaxTokens ?? 16_000;
    this.promptCaching = options.promptCaching ?? true;
  }

  /** Builds the Messages API payload (exposed for tests). */
  buildParams(request: LLMRequest): AnthropicRequestParams {
    const choice = request.toolChoice ?? 'auto';
    const hasTools = (request.tools?.length ?? 0) > 0;

    let steering = '';
    if (hasTools && typeof choice === 'object') {
      steering = `You must respond by calling the \`${choice.name}\` tool exactly once with arguments that match its schema. Do not reply with plain text.`;
    } else if (hasTools && choice === 'any') {
      steering = 'You must respond by calling one of the provided tools. Do not reply with plain text.';
    }

    const system = this.buildSystem(request.system, request.cacheablePrefix, steering);
    const params: AnthropicRequestParams = {
      model: request.model ?? this.model,
      max_tokens: request.maxTokens ?? this.defaultMaxTokens,
      messages: request.messages.map((m) => ({ role: m.role, content: m.content })),
      ...(system !== undefined ? { system } : {}),
      ...(request.effort ? { output_config: { effort: request.effort } } : {}),
    };
    if (hasTools) {
      params.tools = request.tools!.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: toStrictSchema(t.inputSchema) as Anthropic.Tool.InputSchema,
        strict: true,
      }));
      params.tool_choice = choice === 'none' ? { type: 'none' } : { type: 'auto' };
    }
    return params;
  }

  private buildSystem(
    system: string | undefined,
    prefix: string | undefined,
    steering: string,
  ): string | Anthropic.TextBlockParam[] | undefined {
    const parts = [system, prefix].filter((p): p is string => !!p);
    if (parts.length === 0 && !steering) return undefined;
    if (!this.promptCaching) return [...parts, steering].filter(Boolean).join('\n\n');
    // Stable blocks first, each a cache breakpoint (2 of the 4 allowed); the per-call steering line last, uncached.
    const blocks: Anthropic.TextBlockParam[] = parts.map((text) => ({
      type: 'text',
      text,
      cache_control: { type: 'ephemeral' },
    }));
    if (steering) blocks.push({ type: 'text', text: steering });
    return blocks;
  }

  async complete(request: LLMRequest): Promise<LLMResponse> {
    const params = this.buildParams(request);
    const res = await this.client.messages.create(
      params as Anthropic.MessageCreateParamsNonStreaming,
      request.signal ? { signal: request.signal } : undefined,
    );

    let text = '';
    const toolCalls: LLMToolCall[] = [];
    for (const block of res.content) {
      if (block.type === 'text') text += block.text;
      else if (block.type === 'tool_use') toolCalls.push({ id: block.id, name: block.name, input: block.input });
    }
    const inputTokens = res.usage.input_tokens;
    const outputTokens = res.usage.output_tokens;
    const cacheReadTokens = res.usage.cache_read_input_tokens ?? 0;
    const cacheWriteTokens = res.usage.cache_creation_input_tokens ?? 0;
    const stopReason = (res.stop_reason as string | null) ?? undefined;
    const stopDetails = (res as { stop_details?: { category?: string | null } | null }).stop_details;
    return {
      text,
      toolCalls,
      usage: {
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
        cacheReadTokens,
        cacheWriteTokens,
      },
      model: res.model,
      provider: this.name,
      stopReason,
      ...(stopReason === 'refusal' ? { refusalCategory: stopDetails?.category ?? null } : {}),
    };
  }
}
