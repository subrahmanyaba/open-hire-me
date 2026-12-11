/**
 * `plan_source_queries` structured tool + the deterministic planner used both as the MockLLM handler and as
 * the fallback when a real model returns an unusable plan.
 */
import { defineTool, MockLLMProvider, type LLMProvider } from '@platform/shared';
import { z } from 'zod';
import type { SourcingJobCriteria } from '../domain/job-criteria';
import { SOURCE_CHANNELS } from '../domain/types';

export const PLAN_SOURCE_QUERIES_TOOL = 'plan_source_queries';

export const QueryPlanSchema = z.object({
  queries: z
    .array(
      z.object({
        channel: z.enum(SOURCE_CHANNELS).describe('Which recruitment source to query'),
        query: z.string().min(2).max(600).describe('Search string as the source expects it (boolean/X-ray for web, keywords for GitHub)'),
        keywords: z.array(z.string().min(1).max(80)).min(1).max(12).describe('Normalized skill/title keywords the profile must mention'),
        location: z.string().max(160).nullable().optional(),
        minYears: z.number().min(0).max(40).nullable().optional(),
      }),
    )
    .min(1)
    .max(12),
  rationale: z.string().max(1200),
});
export type QueryPlan = z.infer<typeof QueryPlanSchema>;

export const planSourceQueriesTool = defineTool({
  name: PLAN_SOURCE_QUERIES_TOOL,
  description:
    'Plan the searches to run against each available recruitment source for one job. Return one or more queries per channel.',
  schema: QueryPlanSchema,
});

export const SOURCING_SYSTEM_PROMPT = `You are ScreeningSourcingAgent, a technical sourcer.
Given a job's decomposed criteria and the list of available recruitment sources, plan focused searches:
- LINKEDIN: target titles + must-have skills.
- GITHUB: languages/frameworks only (people describe themselves by stack there).
- OPEN_WEB: reuse the job's boolean X-ray query when present.
Keywords must be concrete skills or titles. Never filter on gender, age, ethnicity, photos or names.
Always respond by calling ${PLAN_SOURCE_QUERIES_TOOL}.`;

const CRITERIA_OPEN = '<job_criteria>';
const CRITERIA_CLOSE = '</job_criteria>';
const CHANNELS_OPEN = '<available_sources>';
const CHANNELS_CLOSE = '</available_sources>';

export function buildPlanningMessage(job: SourcingJobCriteria, channels: readonly string[]): string {
  const payload = {
    title: job.title,
    targetTitles: job.targetTitles,
    mustHaveSkills: job.mustHaveSkills,
    niceToHaveSkills: job.niceToHaveSkills,
    minYearsExperience: job.minYearsExperience,
    location: job.location,
    remotePolicy: job.remotePolicy,
    booleanQueries: job.booleanQueries,
  };
  return [
    `Plan sourcing searches for job "${job.title}".`,
    `${CRITERIA_OPEN}${JSON.stringify(payload)}${CRITERIA_CLOSE}`,
    `${CHANNELS_OPEN}${JSON.stringify(channels)}${CHANNELS_CLOSE}`,
  ].join('\n');
}

function between(text: string, open: string, close: string): string | null {
  const a = text.indexOf(open);
  const b = text.indexOf(close, a + open.length);
  return a >= 0 && b > a ? text.slice(a + open.length, b) : null;
}

type PlanningInput = Pick<
  SourcingJobCriteria,
  'title' | 'targetTitles' | 'mustHaveSkills' | 'niceToHaveSkills' | 'minYearsExperience' | 'location' | 'booleanQueries'
>;

/** Deterministic plan: one query per available channel. */
export function deterministicQueryPlan(job: PlanningInput, channels: readonly string[]): QueryPlan {
  const must = job.mustHaveSkills.length ? job.mustHaveSkills : [job.title.toLowerCase()];
  const quoted = (xs: string[]) => xs.map((x) => `"${x}"`);
  const queries: QueryPlan['queries'] = [];
  for (const channel of channels) {
    if (channel === 'LINKEDIN') {
      queries.push({
        channel,
        query: `(${quoted(job.targetTitles.length ? job.targetTitles : [job.title]).join(' OR ')}) AND ${quoted(must).join(' AND ')}`,
        keywords: must.slice(0, 6),
        location: job.location,
        minYears: job.minYearsExperience,
      });
    } else if (channel === 'GITHUB') {
      queries.push({ channel, query: must.map((s) => `language:${s}`).join(' '), keywords: must.slice(0, 6), location: null, minYears: null });
    } else if (channel === 'OPEN_WEB' || channel === 'LIVE_WEB') {
      queries.push({
        channel: channel as 'OPEN_WEB' | 'LIVE_WEB',
        query: job.booleanQueries[0] ?? `${quoted(must).join(' AND ')} (resume OR portfolio OR "about me")`,
        keywords: [...must, ...job.niceToHaveSkills.slice(0, 2)].slice(0, 8),
        location: job.location,
        minYears: job.minYearsExperience,
      });
    }
  }
  return {
    queries,
    rationale: `Must-have stack (${must.join(', ')}) on every channel; titles on LinkedIn, languages on GitHub, boolean X-ray on the open web.`,
  };
}

/** Registers the deterministic mock output for plan_source_queries (no-op for real providers or if already set). */
export function registerSourcingMocks(llm: LLMProvider): void {
  if (!(llm instanceof MockLLMProvider) || llm.hasToolHandler(PLAN_SOURCE_QUERIES_TOOL)) return;
  llm.onTool(PLAN_SOURCE_QUERIES_TOOL, ({ lastUserMessage }) => {
    let job: PlanningInput = {
      title: 'Software Engineer',
      targetTitles: [],
      mustHaveSkills: [],
      niceToHaveSkills: [],
      minYearsExperience: null,
      location: null,
      booleanQueries: [],
    };
    let channels: string[] = ['LINKEDIN', 'GITHUB', 'OPEN_WEB'];
    try {
      const c = between(lastUserMessage, CRITERIA_OPEN, CRITERIA_CLOSE);
      if (c) job = { ...job, ...(JSON.parse(c) as Partial<PlanningInput>) };
      const ch = between(lastUserMessage, CHANNELS_OPEN, CHANNELS_CLOSE);
      if (ch) channels = JSON.parse(ch) as string[];
    } catch {
      // fall through with defaults
    }
    return deterministicQueryPlan(job, channels);
  });
}
