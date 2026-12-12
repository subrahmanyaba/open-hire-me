/* eslint-disable @typescript-eslint/no-explicit-any -- any is the deliberate existential type for heterogeneous tool registries/definitions (unknown would break parameter variance). */
import type { ZodType, ZodTypeDef } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { ValidationError } from './errors';
import type { JsonSchema, LLMToolCall, LLMToolSpec } from './llm/types';
import { formatZodIssues } from './zod';

export interface ToolDefinition<I = unknown, O = unknown, C = unknown> {
  name: string;
  description: string;
  /** Zod schema for the tool input (the LLM's structured output). */
  schema: ZodType<I, ZodTypeDef, unknown>;
  /** Optional executor for tools that perform an action (search, lookup...). Output-only tools omit it. */
  execute?: (input: I, context: C) => Promise<O> | O;
}

export function defineTool<I, O = unknown, C = unknown>(def: ToolDefinition<I, O, C>): ToolDefinition<I, O, C> {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(def.name)) {
    throw new Error(`Invalid tool name '${def.name}' (use [a-zA-Z0-9_-], max 64 chars)`);
  }
  return def;
}

/** Converts a tool's zod schema to the JSON schema shape providers expect (inlined, no $refs). */
export function toolToSpec(tool: ToolDefinition<any, any, any>): LLMToolSpec {
  const schema = zodToJsonSchema(tool.schema, { $refStrategy: 'none', target: 'jsonSchema7' }) as JsonSchema;
  delete schema.$schema;
  if (schema.type !== 'object') {
    throw new Error(`Tool '${tool.name}' schema must be a z.object(...)`);
  }
  return { name: tool.name, description: tool.description, inputSchema: schema };
}

export interface ExecutedToolCall<O = unknown> {
  id: string;
  name: string;
  input: unknown;
  output?: O;
}

export class ToolRegistry<C = unknown> {
  private readonly tools = new Map<string, ToolDefinition<any, any, C>>();

  constructor(tools: ReadonlyArray<ToolDefinition<any, any, C>> = []) {
    for (const t of tools) this.register(t);
  }

  register(tool: ToolDefinition<any, any, C>): this {
    if (this.tools.has(tool.name)) throw new Error(`Tool '${tool.name}' already registered`);
    this.tools.set(tool.name, tool);
    return this;
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  get<I = unknown, O = unknown>(name: string): ToolDefinition<I, O, C> {
    const t = this.tools.get(name);
    if (!t) throw new Error(`Unknown tool '${name}'`);
    return t as ToolDefinition<I, O, C>;
  }

  list(): ToolDefinition<any, any, C>[] {
    return [...this.tools.values()];
  }

  /** LLM-facing specs for all (or the named) tools. */
  specs(names?: readonly string[]): LLMToolSpec[] {
    const selected = names ? names.map((n) => this.get(n)) : this.list();
    return selected.map(toolToSpec);
  }

  /** Validates a tool call's input against the registered schema. Throws ValidationError. */
  parse<I = unknown>(call: Pick<LLMToolCall, 'name' | 'input'>): I {
    const tool = this.get<I>(call.name);
    return parseToolInput(tool, call.input);
  }

  /** Validates input and runs the tool's executor (if any). */
  async execute<O = unknown>(call: LLMToolCall, context: C): Promise<ExecutedToolCall<O>> {
    const tool = this.get<unknown, O>(call.name);
    const input = parseToolInput(tool, call.input);
    const output = tool.execute ? await tool.execute(input, context) : undefined;
    return { id: call.id, name: call.name, input, output };
  }
}

export function parseToolInput<I>(tool: ToolDefinition<I, any, any>, input: unknown): I {
  const result = tool.schema.safeParse(input);
  if (!result.success) {
    const issues = formatZodIssues(result.error);
    throw new ValidationError(
      `Tool '${tool.name}' returned invalid input: ${issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`,
      issues,
    );
  }
  return result.data;
}
