import {
  type AgentExecution,
  BaseAgent,
  defineTool,
  embed,
  MockLLMProvider,
  type AgentRunLogger,
  type LLMProvider,
} from '@platform/shared';
import {
  DecomposeToolInputSchema,
  embeddingTextFor,
  finalizeDecomposition,
  type DecomposeToolInput,
  type JobDecomposition,
} from '../domain/decomposition';
import type { JobConstraints } from '../domain/job-input';
import { mockDecompose } from './mock-decomposer';
import {
  buildDecomposeUserPrompt,
  DECOMPOSE_TOOL_NAME,
  ONBOARDING_SYSTEM_PROMPT,
  parseDecomposeUserPrompt,
} from './prompts';

export const decomposeJobDescriptionTool = defineTool<DecomposeToolInput>({
  name: DECOMPOSE_TOOL_NAME,
  description:
    'Record the structured decomposition of a job description: boolean search queries, target titles, must-have and ' +
    'nice-to-have skills, minimum years, location/remote rules, a weighted scoring rubric, seniority and a neutral summary.',
  schema: DecomposeToolInputSchema,
});

export interface OnboardingAgentInput {
  jobId: string;
  title: string;
  client: string;
  rawDescription: string;
  constraints: JobConstraints;
}

export interface OnboardingAgentOutput {
  decomposition: JobDecomposition;
  embedding: number[];
}

export interface OnboardingAgentDeps {
  llm: LLMProvider;
  agentRuns: AgentRunLogger;
  clock?: () => Date;
}

/**
 * Registers the deterministic JD parser as the MockLLM's structured output for `decompose_job_description`.
 * No-op for real providers or when a handler is already registered (tests may override it).
 */
export function registerOnboardingMocks(llm: LLMProvider): void {
  if (llm instanceof MockLLMProvider && !llm.hasToolHandler(DECOMPOSE_TOOL_NAME)) {
    llm.onTool(DECOMPOSE_TOOL_NAME, ({ lastUserMessage }) => mockDecompose(parseDecomposeUserPrompt(lastUserMessage)));
  }
}

/**
 * Agent 1 - OnboardingAgent. Decomposes a raw JD (+ recruiter constraints) into searchable sourcing criteria
 * via a forced structured tool call, normalizes the rubric, then embeds the role for vector matching.
 * Every run writes one AgentRun row (BaseAgent).
 */
export class OnboardingAgent extends BaseAgent<OnboardingAgentInput, OnboardingAgentOutput> {
  readonly name = 'OnboardingAgent';
  readonly featureName = 'onboarding';

  constructor(deps: OnboardingAgentDeps) {
    super(deps);
    registerOnboardingMocks(deps.llm);
  }

  protected async execute(input: OnboardingAgentInput, exec: AgentExecution): Promise<OnboardingAgentOutput> {
    exec.scope.jobId = input.jobId;

    const raw = await exec.structured(decomposeJobDescriptionTool, {
      system: ONBOARDING_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: buildDecomposeUserPrompt(input) }],
      maxTokens: 2000,
      temperature: 0,
      metadata: { agent: this.name, jobId: input.jobId },
    });

    const decomposition = finalizeDecomposition(raw, {
      location: input.constraints.location,
      remote: input.constraints.remote,
      minYears: input.constraints.minYears,
    });

    const embeddingText = embeddingTextFor(decomposition);
    const embedding = embed(embeddingText);
    exec.recordToolCall({
      name: 'generate_embedding',
      input: { chars: embeddingText.length, preview: embeddingText.slice(0, 200) },
      output: { dimensions: embedding.length },
    });

    return { decomposition, embedding };
  }

  protected override summarizeInput(input: OnboardingAgentInput): unknown {
    return {
      ...input,
      rawDescription:
        input.rawDescription.length > 2000 ? `${input.rawDescription.slice(0, 2000)}... [truncated]` : input.rawDescription,
    };
  }

  protected override summarizeOutput(output: OnboardingAgentOutput): unknown {
    return { decomposition: output.decomposition, embeddingDimensions: output.embedding.length };
  }
}
