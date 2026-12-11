import { sha256 } from '../ids';
import type { JsonSchema, LLMProvider, LLMRequest, LLMResponse, LLMToolCall, LLMToolSpec } from './types';

export interface MockRequestContext {
  request: LLMRequest;
  system: string;
  /** Content of the last user message ('' if none). */
  lastUserMessage: string;
  /** All messages concatenated (role-prefixed) - handy for regex routing. */
  transcript: string;
  /** Number of prior calls this provider instance has served (0-based). */
  callIndex: number;
  /** Tool being invoked (tool handlers only). */
  tool?: LLMToolSpec;
}

/** Returns the tool INPUT the "model" would produce (i.e. your structured output). */
export type MockToolHandler = (ctx: MockRequestContext) => unknown;
export type MockTextHandler = (ctx: MockRequestContext) => string;

export interface MockCallRecord {
  request: LLMRequest;
  response: LLMResponse;
}

/**
 * Deterministic LLM stand-in. Same request -> same response, no network.
 *
 * Routing order for each `complete()`:
 *  1. Tools present and toolChoice != 'none':
 *     - forced tool ({ name }) -> its handler, or a schema-derived default object
 *     - 'any' -> first tool with a handler, else first tool (schema default)
 *     - 'auto' -> first tool with a handler; otherwise fall through to text
 *  2. Text: first matching `onPrompt` handler, else the default text responder, else a stable echo.
 *
 * Usage is synthetic: ceil(chars / 4) tokens for input and output.
 */
export class MockLLMProvider implements LLMProvider {
  readonly name = 'mock';
  readonly model: string;
  private readonly toolHandlers = new Map<string, MockToolHandler>();
  private readonly promptHandlers: Array<{ matcher: string | RegExp; handler: MockTextHandler }> = [];
  private textHandler?: MockTextHandler;
  private readonly history: MockCallRecord[] = [];

  constructor(options: { model?: string } = {}) {
    this.model = options.model ?? 'mock-llm-1';
  }

  /** Register the structured output for a tool name. Re-registering replaces the handler. */
  onTool(name: string, handler: MockToolHandler): this {
    this.toolHandlers.set(name, handler);
    return this;
  }

  hasToolHandler(name: string): boolean {
    return this.toolHandlers.has(name);
  }

  /** Text responder used when `matcher` (substring or regex) matches system + transcript. */
  onPrompt(matcher: string | RegExp, handler: MockTextHandler | string): this {
    this.promptHandlers.push({ matcher, handler: typeof handler === 'string' ? () => handler : handler });
    return this;
  }

  /** Default text responder. */
  onText(handler: MockTextHandler | string): this {
    this.textHandler = typeof handler === 'string' ? () => handler : handler;
    return this;
  }

  get calls(): readonly MockCallRecord[] {
    return this.history;
  }

  reset(): void {
    this.toolHandlers.clear();
    this.promptHandlers.length = 0;
    this.textHandler = undefined;
    this.history.length = 0;
  }

  async complete(request: LLMRequest): Promise<LLMResponse> {
    const ctx = this.buildContext(request);
    const toolCalls: LLMToolCall[] = [];
    let text = '';

    const tool = this.selectTool(request);
    if (tool) {
      const handler = this.toolHandlers.get(tool.name);
      const input = handler ? handler({ ...ctx, tool }) : defaultFromSchema(tool.inputSchema);
      toolCalls.push({
        id: `mock_tool_${sha256(`${tool.name}|${ctx.callIndex}|${ctx.transcript}`).slice(0, 12)}`,
        name: tool.name,
        input: structuredClone(input),
      });
    } else {
      text = this.respondText(ctx);
    }

    const inputChars =
      (request.system?.length ?? 0) +
      request.messages.reduce((n, m) => n + m.content.length, 0) +
      (request.tools ?? []).reduce((n, t) => n + JSON.stringify(t).length, 0);
    const outputChars = text.length + toolCalls.reduce((n, c) => n + JSON.stringify(c.input ?? null).length, 0);
    const inputTokens = Math.max(1, Math.ceil(inputChars / 4));
    const outputTokens = Math.max(1, Math.ceil(outputChars / 4));

    const response: LLMResponse = {
      text,
      toolCalls,
      usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
      model: this.model,
      provider: this.name,
      stopReason: toolCalls.length > 0 ? 'tool_use' : 'end_turn',
    };
    this.history.push({ request, response });
    return response;
  }

  private buildContext(request: LLMRequest): MockRequestContext {
    const lastUser = [...request.messages].reverse().find((m) => m.role === 'user');
    return {
      request,
      system: request.system ?? '',
      lastUserMessage: lastUser?.content ?? '',
      transcript: request.messages.map((m) => `${m.role}: ${m.content}`).join('\n'),
      callIndex: this.history.length,
    };
  }

  private selectTool(request: LLMRequest): LLMToolSpec | undefined {
    const tools = request.tools ?? [];
    const choice = request.toolChoice ?? 'auto';
    if (tools.length === 0 || choice === 'none') return undefined;
    if (typeof choice === 'object') {
      const forced = tools.find((t) => t.name === choice.name);
      if (!forced) throw new Error(`MockLLMProvider: forced tool '${choice.name}' not in request.tools`);
      return forced;
    }
    const withHandler = tools.find((t) => this.toolHandlers.has(t.name));
    if (withHandler) return withHandler;
    return choice === 'any' ? tools[0] : undefined;
  }

  private respondText(ctx: MockRequestContext): string {
    const haystack = `${ctx.system}\n${ctx.transcript}`;
    for (const { matcher, handler } of this.promptHandlers) {
      const hit = typeof matcher === 'string' ? haystack.includes(matcher) : matcher.test(haystack);
      if (hit) return handler(ctx);
    }
    if (this.textHandler) return this.textHandler(ctx);
    return `[mock-response:${sha256(haystack).slice(0, 8)}] ${ctx.lastUserMessage.slice(0, 120)}`.trim();
  }
}

/** Builds a minimal value that satisfies a JSON schema (first enum value, min-ish numbers, required keys). */
export function defaultFromSchema(schema: JsonSchema | undefined): unknown {
  if (!schema || typeof schema !== 'object') return null;
  const s = schema as Record<string, unknown>;
  if ('const' in s) return s.const;
  if (Array.isArray(s.enum) && s.enum.length > 0) return s.enum[0];
  if ('default' in s) return s.default;
  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
    const variants = s[key];
    if (Array.isArray(variants) && variants.length > 0) {
      const nonNull = variants.find((v) => (v as Record<string, unknown>)?.type !== 'null') ?? variants[0];
      return defaultFromSchema(nonNull as JsonSchema);
    }
  }
  const type = Array.isArray(s.type) ? (s.type as string[]).find((t) => t !== 'null') : (s.type as string | undefined);
  switch (type) {
    case 'object': {
      const props = (s.properties ?? {}) as Record<string, JsonSchema>;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(props)) out[k] = defaultFromSchema(v);
      return out;
    }
    case 'array': {
      const min = typeof s.minItems === 'number' ? s.minItems : 0;
      return Array.from({ length: min }, () => defaultFromSchema(s.items as JsonSchema));
    }
    case 'string':
      if (s.format === 'date-time') return '1970-01-01T00:00:00.000Z';
      return typeof s.minLength === 'number' && s.minLength > 4 ? 'x'.repeat(s.minLength) : 'mock';
    case 'number':
    case 'integer':
      return typeof s.minimum === 'number' ? s.minimum : 0;
    case 'boolean':
      return false;
    case 'null':
      return null;
    default:
      return null;
  }
}
