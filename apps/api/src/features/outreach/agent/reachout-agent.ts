import { BaseAgent, MockLLMProvider, type AgentExecution, type AgentDeps, type AgentRunScope, type LLMProvider } from '@platform/shared';
import type { OutreachCandidateDTO, OutreachJobDTO } from '../domain/dto';
import { answerQuestion, classifyReply, composeOutreach } from './heuristics';
import {
  answerTool,
  classifyTool,
  composeTool,
  TOOL_NAMES,
  type AnswerOutput,
  type ClassifyOutput,
  type ComposeOutput,
} from './tools';

export type ReachoutInput =
  | { task: 'compose'; job: OutreachJobDTO; candidate: OutreachCandidateDTO }
  | { task: 'classify'; job: OutreachJobDTO; candidate: OutreachCandidateDTO; reply: string; history: string[] }
  | { task: 'answer'; job: OutreachJobDTO; candidate: OutreachCandidateDTO; question: string };

export type ReachoutOutput = ComposeOutput | ClassifyOutput | AnswerOutput;

const SYSTEM = {
  compose: [
    'You are ReachoutAgent, a senior technical recruiter writing first-touch outreach emails.',
    'Write a concise, warm, specific email (120-220 words). Reference AT LEAST TWO concrete facts from the',
    "candidate's background (role, company, years, achievements, skills) and the job's must-have skills / action items.",
    'Never invent facts not present in the context. No salary promises. End with a clear call to reply.',
    'Return the result by calling compose_personalized_outreach.',
  ].join(' '),
  classify: [
    'You are ReachoutAgent classifying a candidate reply to recruiting outreach.',
    'POSITIVE_ACK = the candidate wants to proceed / talk / schedule. DECLINE = not interested, asks to stop.',
    'QUESTION = asks for information before committing. Return calibrated confidence (0-1) and a one-sentence rationale.',
    'Call classify_candidate_reply.',
  ].join(' '),
  answer: [
    'You are ReachoutAgent answering a candidate question about a role. Use ONLY the job facts in the context;',
    'if something is unknown, say the hiring team will confirm. Keep it under 150 words, friendly and direct, and',
    'invite the candidate to reply if they want to book an interview. Call answer_candidate_question.',
  ].join(' '),
};

/** Serialises the grounding data into the user message (the mock handlers parse it back out). */
function contextMessage(payload: Record<string, unknown>): string {
  return `<context>\n${JSON.stringify(payload, null, 2)}\n</context>`;
}

// Mock-only: free-form JSON embedded by this agent's own prompt builder.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockContext = Record<string, any>;

function parseContext(message: string): MockContext | null {
  const m = /<context>\s*([\s\S]*?)\s*<\/context>/.exec(message);
  if (!m) return null;
  try {
    return JSON.parse(m[1]!) as MockContext;
  } catch {
    return null;
  }
}

/**
 * Registers deterministic tool outputs on the MockLLMProvider (MOCK_LLM_MODE). Handlers template from the
 * real job/candidate context in the prompt, so mock emails are genuinely personalized.
 */
export function registerReachoutMocks(llm: LLMProvider): void {
  if (!(llm instanceof MockLLMProvider)) return;
  if (!llm.hasToolHandler(TOOL_NAMES.compose)) {
    llm.onTool(TOOL_NAMES.compose, ({ lastUserMessage }) => {
      const ctx = parseContext(lastUserMessage);
      if (!ctx?.job || !ctx?.candidate) return { subject: 'An opportunity', body: 'Hi there, are you open to a new role?', personalizationFacts: [], referencedRequirements: [] };
      return composeOutreach(ctx.job, ctx.candidate);
    });
  }
  if (!llm.hasToolHandler(TOOL_NAMES.classify)) {
    llm.onTool(TOOL_NAMES.classify, ({ lastUserMessage }) => classifyReply(String(parseContext(lastUserMessage)?.reply ?? '')));
  }
  if (!llm.hasToolHandler(TOOL_NAMES.answer)) {
    llm.onTool(TOOL_NAMES.answer, ({ lastUserMessage }) => {
      const ctx = parseContext(lastUserMessage);
      if (!ctx?.job) return { answer: 'Thanks for the question - the hiring team will follow up shortly.', topics: ['general'] };
      return answerQuestion(String(ctx.question ?? ''), ctx.job, ctx.candidate ?? { firstName: 'there' });
    });
  }
}

export class ReachoutAgent extends BaseAgent<ReachoutInput, ReachoutOutput> {
  readonly name = 'ReachoutAgent';
  readonly featureName = 'outreach';

  constructor(deps: AgentDeps) {
    super(deps);
    registerReachoutMocks(deps.llm);
  }

  compose(job: OutreachJobDTO, candidate: OutreachCandidateDTO, scope: AgentRunScope): Promise<ComposeOutput> {
    return this.run({ task: 'compose', job, candidate }, scope) as Promise<ComposeOutput>;
  }

  classify(
    job: OutreachJobDTO,
    candidate: OutreachCandidateDTO,
    reply: string,
    history: string[],
    scope: AgentRunScope,
  ): Promise<ClassifyOutput> {
    return this.run({ task: 'classify', job, candidate, reply, history }, scope) as Promise<ClassifyOutput>;
  }

  answer(job: OutreachJobDTO, candidate: OutreachCandidateDTO, question: string, scope: AgentRunScope): Promise<AnswerOutput> {
    return this.run({ task: 'answer', job, candidate, question }, scope) as Promise<AnswerOutput>;
  }

  protected async execute(input: ReachoutInput, exec: AgentExecution): Promise<ReachoutOutput> {
    switch (input.task) {
      case 'compose': {
        const out = await exec.structured(composeTool, {
          system: SYSTEM.compose,
          messages: [{ role: 'user', content: `Write the outreach email.\n${contextMessage({ job: input.job, candidate: input.candidate })}` }],
          metadata: { agent: this.name, task: 'compose' },
        });
        if (out.personalizationFacts.length < 2) {
          // Guardrail: fall back to the grounded template when the model under-personalizes.
          const grounded = composeOutreach(input.job, input.candidate);
          exec.recordToolCall({ name: 'personalization_guardrail', input: { factsFromModel: out.personalizationFacts.length }, output: { fallback: true } });
          return grounded;
        }
        return out;
      }
      case 'classify':
        return exec.structured(classifyTool, {
          system: SYSTEM.classify,
          messages: [
            {
              role: 'user',
              content: `Classify the candidate reply.\n${contextMessage({ jobTitle: input.job.title, candidateFirstName: input.candidate.firstName, previousMessages: input.history.slice(-4), reply: input.reply })}`,
            },
          ],
          metadata: { agent: this.name, task: 'classify' },
        });
      case 'answer':
        return exec.structured(answerTool, {
          system: SYSTEM.answer,
          messages: [
            {
              role: 'user',
              content: `Answer the candidate's question.\n${contextMessage({ job: input.job, candidate: { firstName: input.candidate.firstName }, question: input.question })}`,
            },
          ],
          metadata: { agent: this.name, task: 'answer' },
        });
    }
  }

  protected override summarizeInput(input: ReachoutInput): unknown {
    // Keep PII out of the run log beyond ids.
    const base = { task: input.task, jobId: input.job.id, candidateId: input.candidate.id };
    if (input.task === 'classify') return { ...base, reply: input.reply.slice(0, 500) };
    if (input.task === 'answer') return { ...base, question: input.question.slice(0, 500) };
    return base;
  }
}
