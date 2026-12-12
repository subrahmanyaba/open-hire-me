/**
 * JobCriteriaAdapter: matching's own read model of a persisted Job row (criteria + rubric + constraints JSON
 * are written by onboarding). Parsed leniently with sensible defaults so matching never crashes on a
 * partially decomposed job.
 */
import { z } from 'zod';
import type { Job } from '../../../core/contracts';

export type RemotePolicy = 'REMOTE' | 'HYBRID' | 'ONSITE';

export interface RubricCriterion {
  key: string;
  label: string;
  weight: number;
  description: string;
}

export interface JobCriteria {
  jobId: string;
  title: string;
  summary: string;
  targetTitles: string[];
  mustHaveSkills: string[];
  niceToHaveSkills: string[];
  minYears: number | null;
  allowedLocations: string[];
  remotePolicy: RemotePolicy;
  seniority: string | null;
  rubric: RubricCriterion[];
}

/** Used when onboarding did not produce a rubric. Weights sum to 1. */
export const DEFAULT_RUBRIC: RubricCriterion[] = [
  { key: 'technical_skills', label: 'Technical skills', weight: 0.35, description: 'Depth in the must-have and nice-to-have skills' },
  { key: 'relevant_experience', label: 'Relevant experience', weight: 0.3, description: 'Years and relevance of hands-on experience in similar roles' },
  { key: 'scope_impact', label: 'Scope & impact', weight: 0.2, description: 'Ownership, leadership, measurable impact, seniority of scope' },
  { key: 'role_alignment', label: 'Role alignment', weight: 0.15, description: 'Alignment of past titles and domain with the target role' },
];

const strArr = z.array(z.union([z.string(), z.object({ name: z.string() }).passthrough()])).catch([])
  .transform((xs) => xs.map((x) => (typeof x === 'string' ? x : x.name).trim()).filter(Boolean));

const CriteriaSchema = z
  .object({
    targetTitles: strArr.optional(),
    mustHaveSkills: strArr.optional(),
    niceToHaveSkills: strArr.optional(),
    minYearsExperience: z.coerce.number().nullish().catch(null),
    location: z
      .union([
        z.string(),
        z.object({ allowed: strArr.optional(), remotePolicy: z.string().nullish().catch(null) }).passthrough(),
      ])
      .nullish()
      .catch(null),
    remotePolicy: z.string().nullish().catch(null),
    seniority: z.string().nullish().catch(null),
    summary: z.string().nullish().catch(null),
  })
  .passthrough()
  .catch({});

const ConstraintsSchema = z
  .object({
    location: z.string().nullish().catch(null),
    remote: z.union([z.boolean(), z.string()]).nullish().catch(null),
    minYears: z.coerce.number().nullish().catch(null),
  })
  .passthrough()
  .catch({});

const RubricItem = z
  .object({
    key: z.string().min(1),
    label: z.string().nullish(),
    weight: z.coerce.number().nonnegative().nullish(),
    description: z.string().nullish(),
  })
  .passthrough();

export function normalizeRemotePolicy(v: unknown): RemotePolicy | null {
  if (v === true) return 'REMOTE';
  if (v === false) return 'ONSITE';
  if (typeof v !== 'string') return null;
  const s = v.toLowerCase();
  if (s.includes('hybrid')) return 'HYBRID';
  if (s.includes('remote') || s === 'true' || s === 'yes') return 'REMOTE';
  if (s.includes('onsite') || s.includes('on-site') || s.includes('office') || s === 'false' || s === 'no') return 'ONSITE';
  return null;
}

export function toJobCriteria(job: Job): JobCriteria {
  const c = CriteriaSchema.parse(job.criteria ?? {});
  const k = ConstraintsSchema.parse(job.constraints ?? {});

  const locObj = typeof c.location === 'object' && c.location ? c.location : null;
  const allowed = [
    ...(locObj?.allowed ?? []),
    ...(typeof c.location === 'string' ? [c.location] : []),
  ];
  if (allowed.length === 0 && k.location) allowed.push(k.location);

  const remotePolicy =
    normalizeRemotePolicy(locObj?.remotePolicy) ?? normalizeRemotePolicy(c.remotePolicy) ?? normalizeRemotePolicy(k.remote) ?? 'ONSITE';

  const rubricParsed = z.array(RubricItem).safeParse(job.rubric);
  let rubric: RubricCriterion[] =
    rubricParsed.success && rubricParsed.data.length > 0
      ? rubricParsed.data.map((r) => ({
          key: r.key,
          label: r.label ?? r.key,
          weight: r.weight ?? 1,
          description: r.description ?? '',
        }))
      : DEFAULT_RUBRIC;
  const totalWeight = rubric.reduce((s, r) => s + r.weight, 0);
  // 4dp keeps API payloads readable; rubricScore() divides by the weight total, so rounding drift is harmless.
  rubric = rubric.map((r) => ({
    ...r,
    weight: Math.round((totalWeight > 0 ? r.weight / totalWeight : 1 / rubric.length) * 10_000) / 10_000,
  }));

  return {
    jobId: job.id,
    title: job.title,
    summary: c.summary ?? job.rawDescription.slice(0, 600),
    targetTitles: c.targetTitles ?? [job.title],
    mustHaveSkills: c.mustHaveSkills ?? [],
    niceToHaveSkills: c.niceToHaveSkills ?? [],
    minYears: c.minYearsExperience ?? k.minYears ?? null,
    allowedLocations: [...new Set(allowed.map((a) => a.trim()).filter(Boolean))],
    remotePolicy,
    seniority: c.seniority ?? null,
    rubric,
  };
}

/** Text the job embedding is computed from when Job.embeddingJson is absent. */
export function jobEmbeddingText(job: Job, criteria: JobCriteria): string {
  return [
    job.title,
    criteria.targetTitles.join(', '),
    criteria.mustHaveSkills.join(', '),
    criteria.niceToHaveSkills.join(', '),
    criteria.seniority ?? '',
    criteria.summary,
  ].join('\n');
}
