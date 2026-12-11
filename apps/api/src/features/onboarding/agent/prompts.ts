import type { JobConstraints } from '../domain/job-input';

export const DECOMPOSE_TOOL_NAME = 'decompose_job_description';

export const ONBOARDING_SYSTEM_PROMPT = `You are OnboardingAgent, a senior technical recruiter and sourcing strategist.
Your job: turn a raw job description (JD) plus the recruiter's hard constraints into precise, searchable
sourcing criteria by calling the \`${DECOMPOSE_TOOL_NAME}\` tool exactly once.

Rules:
1. Ground every field in the JD text. Never invent requirements, perks, technologies or locations that are not stated
   or clearly implied. If something is unspecified, choose the most conservative reasonable value.
2. Recruiter constraints are authoritative and override the JD (location, remote policy, minimum years).
3. mustHaveSkills = explicit hard requirements only (words like "must", "required", "you have", "strong", "N+ years of X").
   niceToHaveSkills = "bonus", "nice to have", "preferred", "a plus", "familiarity/exposure". A skill never appears in both.
   Use canonical skill names (e.g. "PostgreSQL" not "postgres", "Kubernetes" not "k8s"). Max 10 each.
4. minYearsExperience = the smallest number of years the JD accepts (e.g. "3-5 years" -> 3). Integer.
5. targetTitles: the posted title first, then 2-4 realistic equivalent titles candidates actually hold.
6. booleanQueries: 2-4 ready-to-paste boolean strings. Quote multi-word phrases, use AND/OR/parentheses,
   at least one LinkedIn X-ray query ("site:linkedin.com/in ..."). Do not include protected attributes.
7. location.remotePolicy is one of REMOTE | HYBRID | ONSITE; include city/country/timezones only when stated.
8. rubric: 4-9 job-relevant, objectively assessable criteria with relative weights (they are normalized to sum to 1).
   Weight must-have skills and relevant experience highest. NEVER score on age, gender, ethnicity, nationality,
   religion, disability, family status, photos, school prestige or any other protected/proxy attribute.
9. summary: 2-3 neutral sentences describing the role (used for embeddings and client briefs). No marketing fluff.`;

export interface DecomposePromptInput {
  title: string;
  client: string;
  rawDescription: string;
  constraints: JobConstraints;
}

/**
 * User message for the decomposition call. The block markers are stable so the deterministic mock
 * (and humans reading AgentRun traces) can parse it back.
 */
export function buildDecomposeUserPrompt(input: DecomposePromptInput): string {
  const constraints = {
    location: input.constraints.location ?? null,
    remote: input.constraints.remote ?? null,
    minYears: input.constraints.minYears ?? null,
    salaryRange: input.constraints.salaryRange ?? null,
  };
  return [
    'Decompose this job into sourcing criteria.',
    `TITLE: ${input.title}`,
    `CLIENT: ${input.client}`,
    `CONSTRAINTS: ${JSON.stringify(constraints)}`,
    'DESCRIPTION:',
    '"""',
    input.rawDescription,
    '"""',
  ].join('\n');
}

export interface ParsedDecomposePrompt {
  title: string;
  client: string;
  constraints: { location?: string | null; remote?: string | null; minYears?: number | null };
  description: string;
}

/** Inverse of buildDecomposeUserPrompt (lenient: unknown text is treated as the whole JD). */
export function parseDecomposeUserPrompt(message: string): ParsedDecomposePrompt {
  const title = /^TITLE:\s*(.+)$/m.exec(message)?.[1]?.trim() ?? '';
  const client = /^CLIENT:\s*(.+)$/m.exec(message)?.[1]?.trim() ?? '';
  let constraints: ParsedDecomposePrompt['constraints'] = {};
  const rawConstraints = /^CONSTRAINTS:\s*(.+)$/m.exec(message)?.[1];
  if (rawConstraints) {
    try {
      constraints = JSON.parse(rawConstraints) as ParsedDecomposePrompt['constraints'];
    } catch {
      constraints = {};
    }
  }
  const desc = /DESCRIPTION:\s*\n"""\n([\s\S]*?)\n"""/.exec(message)?.[1] ?? message;
  return { title, client, constraints, description: desc };
}
