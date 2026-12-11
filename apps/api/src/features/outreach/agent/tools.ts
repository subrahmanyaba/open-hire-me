import { defineTool, z } from '@platform/shared';

export const TOOL_NAMES = {
  compose: 'compose_personalized_outreach',
  classify: 'classify_candidate_reply',
  answer: 'answer_candidate_question',
} as const;

export const ComposeOutputSchema = z.object({
  subject: z.string().min(1).max(200),
  body: z.string().min(1),
  personalizationFacts: z.array(z.string()).describe('Specific facts from the candidate background referenced in the email (>= 2)'),
  referencedRequirements: z.array(z.string()).describe('Job action items / must-have skills referenced in the email'),
});
export type ComposeOutput = z.infer<typeof ComposeOutputSchema>;

export const ClassifyOutputSchema = z.object({
  intent: z.enum(['POSITIVE_ACK', 'DECLINE', 'QUESTION']),
  confidence: z.number().min(0).max(1),
  rationale: z.string(),
});
export type ClassifyOutput = z.infer<typeof ClassifyOutputSchema>;

export const AnswerOutputSchema = z.object({
  answer: z.string().min(1),
  topics: z.array(z.string()).describe('Topics the answer covered, e.g. compensation, remote, process'),
});
export type AnswerOutput = z.infer<typeof AnswerOutputSchema>;

export const composeTool = defineTool({
  name: TOOL_NAMES.compose,
  description:
    'Write a personalized recruiting outreach email. Reference at least two specific facts from the candidate background and the job action items / must-have skills.',
  schema: ComposeOutputSchema,
});

export const classifyTool = defineTool({
  name: TOOL_NAMES.classify,
  description: "Classify a candidate's reply to outreach as POSITIVE_ACK (interested), DECLINE, or QUESTION.",
  schema: ClassifyOutputSchema,
});

export const answerTool = defineTool({
  name: TOOL_NAMES.answer,
  description: "Answer a candidate's question about the role using only the job facts provided; invite them to continue.",
  schema: AnswerOutputSchema,
});
