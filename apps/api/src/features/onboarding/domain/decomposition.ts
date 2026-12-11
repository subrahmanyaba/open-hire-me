import { z } from 'zod';
import { REMOTE_POLICIES } from './job-input';

/**
 * Structured decomposition of a job description - the OnboardingAgent's output and what downstream
 * features (sourcing / matching / interview) read from `Job.criteria`, `Job.rubric`, `Job.booleanQueries`.
 */

export const SENIORITIES = ['JUNIOR', 'MID', 'SENIOR', 'LEAD', 'STAFF', 'PRINCIPAL'] as const;
export type Seniority = (typeof SENIORITIES)[number];

const skill = z.string().trim().min(1).max(80);

export const LocationRuleSchema = z.object({
  city: z.string().trim().min(1).max(120).optional(),
  country: z.string().trim().min(1).max(120).optional(),
  remotePolicy: z.enum(REMOTE_POLICIES),
  timezones: z.array(z.string().trim().min(1).max(40)).max(12).optional(),
});
export type LocationRule = z.infer<typeof LocationRuleSchema>;

/** Rubric item as emitted by the model: weights are relative (any positive numbers). */
export const RawRubricItemSchema = z.object({
  criterion: z.string().trim().min(2).max(120).describe('Short name of what is being scored'),
  weight: z.number().positive().describe('Relative importance (positive number; normalized to sum to 1 afterwards)'),
  description: z.string().trim().min(1).max(600).describe('What evidence earns full marks on this criterion'),
});
export type RawRubricItem = z.infer<typeof RawRubricItemSchema>;

/**
 * Tool input schema for `decompose_job_description` (what the LLM must return).
 * Kept permissive on rubric weights; normalization + strict validation happen in `finalizeDecomposition`.
 */
export const DecomposeToolInputSchema = z.object({
  booleanQueries: z
    .array(z.string().trim().min(3).max(600))
    .min(1)
    .max(6)
    .describe('Boolean search strings (LinkedIn/X-ray/GitHub style) using quoted phrases, AND, OR, parentheses'),
  targetTitles: z.array(z.string().trim().min(2).max(120)).min(1).max(8).describe('Job titles to search for'),
  mustHaveSkills: z.array(skill).min(1).max(15).describe('Hard requirements - candidates lacking these are rejected'),
  niceToHaveSkills: z.array(skill).max(15).describe('Preferred but optional skills'),
  minYearsExperience: z.number().int().min(0).max(40).describe('Minimum years of relevant professional experience'),
  location: LocationRuleSchema,
  rubric: z.array(RawRubricItemSchema).min(2).max(10).describe('Weighted scoring rubric used to evaluate candidates'),
  seniority: z.enum(SENIORITIES),
  summary: z.string().trim().min(10).max(1200).describe('2-3 sentence neutral summary of the role, for embedding & briefs'),
});
export type DecomposeToolInput = z.infer<typeof DecomposeToolInputSchema>;

/** Persisted rubric item: normalized weight plus stable `key`/`label` aliases for downstream consumers. */
export const RubricItemSchema = z.object({
  key: z.string().min(1).max(80),
  criterion: z.string().min(2).max(120),
  label: z.string().min(2).max(120),
  weight: z.number().gt(0).lte(1),
  description: z.string().min(1).max(600),
});
export type RubricItem = z.infer<typeof RubricItemSchema>;

export const WEIGHT_SUM_TOLERANCE = 1e-6;

export const RubricSchema = z
  .array(RubricItemSchema)
  .min(2)
  .max(10)
  .superRefine((items, ctx) => {
    const sum = items.reduce((s, i) => s + i.weight, 0);
    if (Math.abs(sum - 1) > WEIGHT_SUM_TOLERANCE) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `rubric weights must sum to 1 (got ${sum.toFixed(6)})` });
    }
    const keys = new Set<string>();
    for (const i of items) {
      if (keys.has(i.key)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `duplicate rubric criterion '${i.key}'` });
      keys.add(i.key);
    }
  });

/** Persisted `Job.criteria` (everything except the rubric and boolean queries, which have their own columns). */
export const JobCriteriaSchema = z.object({
  targetTitles: z.array(z.string()).min(1),
  mustHaveSkills: z.array(z.string()).min(1),
  niceToHaveSkills: z.array(z.string()),
  minYearsExperience: z.number().int().min(0),
  location: LocationRuleSchema.extend({
    /** Human-readable acceptable locations, e.g. ['Berlin, Germany'] or ['Remote (CET +/- 2h)']. */
    allowed: z.array(z.string()),
  }),
  seniority: z.enum(SENIORITIES),
  summary: z.string().min(1),
});
export type JobCriteria = z.infer<typeof JobCriteriaSchema>;

export const JobDecompositionSchema = z.object({
  booleanQueries: z.array(z.string()).min(1),
  criteria: JobCriteriaSchema,
  rubric: RubricSchema,
});
export type JobDecomposition = z.infer<typeof JobDecompositionSchema>;

// ---------------------------------------------------------------------------
// Rubric normalization
// ---------------------------------------------------------------------------

export function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/\+\+/g, 'pp')
      .replace(/#/g, 'sharp')
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 80) || 'criterion'
  );
}

/**
 * Turns relative weights into weights that sum to exactly 1 (rounded to 4 dp; rounding drift is
 * absorbed by the largest item). Merges duplicate criteria (same slug) by summing their weights.
 * Throws if the rubric is empty or every weight is non-positive.
 */
export function normalizeRubric(items: ReadonlyArray<RawRubricItem>): RubricItem[] {
  const merged = new Map<string, { criterion: string; weight: number; description: string }>();
  for (const item of items) {
    if (!Number.isFinite(item.weight) || item.weight <= 0) continue;
    const key = slugify(item.criterion);
    const existing = merged.get(key);
    if (existing) existing.weight += item.weight;
    else merged.set(key, { criterion: item.criterion.trim(), weight: item.weight, description: item.description.trim() });
  }
  const total = [...merged.values()].reduce((s, i) => s + i.weight, 0);
  if (merged.size === 0 || total <= 0) throw new Error('rubric must contain at least one positively weighted criterion');

  const out: RubricItem[] = [...merged.entries()].map(([key, i]) => ({
    key,
    criterion: i.criterion,
    label: i.criterion,
    weight: Math.round((i.weight / total) * 10_000) / 10_000,
    description: i.description,
  }));
  const drift = Math.round((1 - out.reduce((s, i) => s + i.weight, 0)) * 10_000) / 10_000;
  if (drift !== 0) {
    const largest = out.reduce((a, b) => (b.weight > a.weight ? b : a));
    largest.weight = Math.round((largest.weight + drift) * 10_000) / 10_000;
  }
  // Guard against a 4dp rounding that collapsed a tiny weight to 0.
  for (const i of out) if (i.weight <= 0) i.weight = 0.0001;
  const sum = out.reduce((s, i) => s + i.weight, 0);
  if (Math.abs(sum - 1) > WEIGHT_SUM_TOLERANCE) {
    const largest = out.reduce((a, b) => (b.weight > a.weight ? b : a));
    largest.weight = Math.round((largest.weight + (1 - sum)) * 10_000) / 10_000;
  }
  return out.sort((a, b) => b.weight - a.weight);
}

// ---------------------------------------------------------------------------
// Finalization: model output + recruiter constraints -> validated decomposition
// ---------------------------------------------------------------------------

export interface RecruiterConstraints {
  location?: string | null;
  remote?: (typeof REMOTE_POLICIES)[number];
  minYears?: number | null;
}

function dedupe(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const v = raw.trim();
    const k = v.toLowerCase();
    if (!v || seen.has(k)) continue;
    seen.add(k);
    out.push(v);
  }
  return out;
}

/** Splits 'Berlin, Germany' -> { city: 'Berlin', country: 'Germany' }; single tokens are treated as a city. */
export function parseLocationString(location: string): { city?: string; country?: string } {
  const parts = location
    .split(/[,/|]/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return {};
  if (parts.length === 1) return { city: parts[0] };
  return { city: parts[0], country: parts[parts.length - 1] };
}

function describeAllowed(loc: LocationRule): string[] {
  const place = [loc.city, loc.country].filter(Boolean).join(', ');
  const tz = loc.timezones?.length ? ` (${loc.timezones.join(', ')})` : '';
  switch (loc.remotePolicy) {
    case 'REMOTE':
      return [place ? `Remote - ${place}${tz}` : `Remote${tz}`];
    case 'HYBRID':
      return [place ? `Hybrid - ${place}` : 'Hybrid'];
    default:
      return [place || 'On-site'];
  }
}

/**
 * Deterministic post-processing applied to every model output (real or mock):
 *  - recruiter constraints are authoritative (minYears, remote policy, location)
 *  - skills/titles deduped; a skill listed as both must- and nice-to-have stays must-have only
 *  - rubric normalized so weights sum to 1
 *  - the result is validated against the strict persisted schemas (throws ZodError on violation)
 */
export function finalizeDecomposition(raw: DecomposeToolInput, constraints: RecruiterConstraints = {}): JobDecomposition {
  const mustHaveSkills = dedupe(raw.mustHaveSkills);
  const mustKeys = new Set(mustHaveSkills.map((s) => s.toLowerCase()));
  const niceToHaveSkills = dedupe(raw.niceToHaveSkills).filter((s) => !mustKeys.has(s.toLowerCase()));

  const location: LocationRule = { ...raw.location };
  if (constraints.remote) location.remotePolicy = constraints.remote;
  if (constraints.location && constraints.location.trim()) {
    const parsed = parseLocationString(constraints.location);
    location.city = parsed.city;
    location.country = parsed.country ?? location.country;
  }
  if (location.timezones) location.timezones = dedupe(location.timezones);
  if (location.timezones?.length === 0) delete location.timezones;
  for (const k of ['city', 'country'] as const) if (location[k] === undefined) delete location[k];

  const minYearsExperience =
    constraints.minYears !== undefined && constraints.minYears !== null ? constraints.minYears : raw.minYearsExperience;

  return JobDecompositionSchema.parse({
    booleanQueries: dedupe(raw.booleanQueries),
    criteria: {
      targetTitles: dedupe(raw.targetTitles),
      mustHaveSkills,
      niceToHaveSkills,
      minYearsExperience,
      location: { ...location, allowed: describeAllowed(location) },
      seniority: raw.seniority,
      summary: raw.summary.trim(),
    },
    rubric: normalizeRubric(raw.rubric),
  });
}

/** Text that represents the job in vector space (summary + titles + skills). */
export function embeddingTextFor(d: JobDecomposition): string {
  const c = d.criteria;
  return [
    c.summary,
    `Titles: ${c.targetTitles.join(', ')}`,
    `Must have: ${c.mustHaveSkills.join(', ')}`,
    c.niceToHaveSkills.length ? `Nice to have: ${c.niceToHaveSkills.join(', ')}` : '',
    `Seniority: ${c.seniority.toLowerCase()}; ${c.minYearsExperience}+ years`,
  ]
    .filter(Boolean)
    .join('\n');
}
