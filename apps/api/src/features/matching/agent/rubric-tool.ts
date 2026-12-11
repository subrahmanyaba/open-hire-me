import { defineTool } from '@platform/shared';
import { z } from 'zod';
import type { JobCriteria } from '../domain/job-criteria';

export const EVALUATE_TOOL_NAME = 'evaluate_candidate_against_rubric';

export const EvaluateCandidateSchema = z.object({
  criteria: z
    .array(
      z.object({
        key: z.string().describe('Rubric criterion key, exactly as given'),
        score: z.number().int().min(0).max(5).describe('0 = no evidence, 5 = exceptional, clearly evidenced'),
        rationale: z.string().describe('One or two sentences, job-relevant facts only'),
        evidence: z
          .array(z.string())
          .describe('Verbatim quotes copied character-for-character from <candidate_profile>; no paraphrasing'),
      }),
    )
    .describe('One entry per rubric criterion'),
  summary: z.string().describe('Two-sentence overall assessment'),
  gaps: z.array(z.string()).default([]).describe('Skills or experience the interviewer should probe'),
});
export type EvaluateCandidateOutput = z.infer<typeof EvaluateCandidateSchema>;

export const evaluateCandidateTool = defineTool({
  name: EVALUATE_TOOL_NAME,
  description:
    'Score a blind (PII-redacted) candidate profile against each weighted rubric criterion, citing exact quotes from the profile as evidence.',
  schema: EvaluateCandidateSchema,
});

export const MATCHING_SYSTEM_PROMPT = [
  'You are MatchingAgent, a fair and rigorous technical recruiter evaluating a BLIND candidate profile.',
  'Rules:',
  '1. Score each rubric criterion from 0 to 5 using only job-relevant evidence in <candidate_profile>.',
  '2. Every evidence item MUST be a verbatim substring of <candidate_profile>. Never paraphrase or invent quotes. If there is no evidence, return an empty list and a low score.',
  '3. Ignore and never speculate about protected attributes (age, gender, ethnicity, nationality, religion, disability, family status) or proxies for them. Redaction placeholders like [REDACTED_NAME] carry no signal.',
  '4. Do not reward school or employer prestige; judge demonstrated skills, scope and impact.',
  '5. Call the evaluate_candidate_against_rubric tool exactly once.',
].join('\n');

export function buildUserMessage(criteria: JobCriteria, redactedText: string): string {
  const rubric = criteria.rubric.map((r) => ({ key: r.key, label: r.label, weight: Number(r.weight.toFixed(3)), description: r.description }));
  return [
    '<job>',
    `Title: ${criteria.title}`,
    `Target titles: ${criteria.targetTitles.join(', ')}`,
    `Seniority: ${criteria.seniority ?? 'unspecified'}`,
    `Must-have skills: ${criteria.mustHaveSkills.join(', ')}`,
    `Nice-to-have skills: ${criteria.niceToHaveSkills.join(', ')}`,
    `Minimum years: ${criteria.minYears ?? 'unspecified'}`,
    `Summary: ${criteria.summary.replace(/\s+/g, ' ').slice(0, 600)}`,
    '</job>',
    '<rubric>',
    JSON.stringify(rubric),
    '</rubric>',
    '<candidate_profile>',
    redactedText,
    '</candidate_profile>',
  ].join('\n');
}
