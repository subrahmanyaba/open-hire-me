import { AnthropicProvider } from './anthropic-provider';
import { MockLLMProvider } from './mock-provider';
import { OpenAIProvider } from './openai-provider';
import type { LLMProvider } from './types';

export type LLMMode = 'mock' | 'anthropic' | 'openai';

export interface CreateLLMProviderOptions {
  mode: LLMMode;
  apiKey?: string;
  model?: string;
  /** When true (default) a missing API key falls back to the mock provider instead of throwing. */
  fallbackToMock?: boolean;
  onFallback?: (reason: string) => void;
}

export function createLLMProvider(options: CreateLLMProviderOptions): LLMProvider {
  const fallback = options.fallbackToMock ?? true;
  if (options.mode === 'mock') return new MockLLMProvider();
  if (!options.apiKey) {
    const reason = `No API key for LLM provider '${options.mode}'`;
    if (!fallback) throw new Error(reason);
    options.onFallback?.(`${reason}; using MockLLMProvider`);
    return new MockLLMProvider();
  }
  if (options.mode === 'anthropic') return new AnthropicProvider({ apiKey: options.apiKey, model: options.model });
  return new OpenAIProvider({ apiKey: options.apiKey, model: options.model });
}
