/**
 * Feature-local JobCriteriaAdapter: reads persisted Job rows (criteria JSON + booleanQueries columns written
 * by onboarding) into the shape sourcing needs. Deliberately lenient - sourcing must keep working for jobs
 * whose criteria are partial or missing (falls back to keywords mined from the title/description).
 */
import { z } from 'zod';
import type { Job } from '../../../core/contracts';
import { normalizeSkills } from './skills';

export interface SourcingJobCriteria {
  jobId: string;
  title: string;
  client: string;
  state: string;
  targetTitles: string[];
  mustHaveSkills: string[];
  niceToHaveSkills: string[];
  minYearsExperience: number | null;
  location: string | null;
  remotePolicy: string | null;
  booleanQueries: string[];
  /** true when criteria came from the onboarding decomposition, false when derived heuristically. */
  decomposed: boolean;
}

const LenientCriteria = z
  .object({
    targetTitles: z.array(z.string()).optional(),
    mustHaveSkills: z.array(z.string()).optional(),
    niceToHaveSkills: z.array(z.string()).optional(),
    minYearsExperience: z.number().nullable().optional(),
    location: z
      .union([
        z.string(),
        z
          .object({
            city: z.string().optional(),
            country: z.string().optional(),
            allowed: z.array(z.string()).optional(),
            remotePolicy: z.string().optional(),
          })
          .passthrough(),
      ])
      .nullable()
      .optional(),
  })
  .passthrough();

const LenientConstraints = z
  .object({ location: z.string().optional(), remote: z.union([z.boolean(), z.string()]).optional(), minYears: z.number().optional() })
  .passthrough();

/** Skills the heuristic fallback can recognize in a raw JD. */
const KNOWN_SKILLS = [
  'Node.js', 'TypeScript', 'JavaScript', 'PostgreSQL', 'Redis', 'Kafka', 'GraphQL', 'AWS', 'Docker', 'Kubernetes',
  'Python', 'PyTorch', 'LLMs', 'RAG', 'Transformers', 'MLOps', 'React', 'Next.js', 'Tailwind CSS', 'Go', 'Java',
  'Accessibility', 'Design Systems', 'Vue.js', 'Hugging Face',
];

function mineSkills(text: string): string[] {
  const lower = ` ${text.toLowerCase()} `;
  return KNOWN_SKILLS.filter((s) => {
    const n = s.toLowerCase();
    if (n === 'go') return /\bgolang\b|\bgo (developer|engineer|services)\b/.test(lower);
    if (n === 'node.js') return lower.includes('node');
    if (n === 'postgresql') return lower.includes('postgres');
    if (n === 'llms') return /\bllms?\b|large language model/.test(lower);
    if (n === 'next.js') return /next\.?js/.test(lower);
    if (n === 'react') return /\breact\b/.test(lower);
    return lower.includes(n);
  });
}

export function toSourcingJobCriteria(job: Job): SourcingJobCriteria {
  const parsed = LenientCriteria.safeParse(job.criteria ?? {});
  const c = parsed.success ? parsed.data : {};
  const constraints = LenientConstraints.safeParse(job.constraints ?? {});
  const k = constraints.success ? constraints.data : {};

  const mined = mineSkills(`${job.title}\n${job.rawDescription}`);
  const must = c.mustHaveSkills?.length ? c.mustHaveSkills : mined.slice(0, 4);
  const nice = c.niceToHaveSkills?.length ? c.niceToHaveSkills : mined.slice(4, 8);

  let location: string | null = k.location ?? null;
  let remotePolicy: string | null = typeof k.remote === 'boolean' ? (k.remote ? 'REMOTE' : 'ONSITE') : (k.remote ?? null);
  if (typeof c.location === 'string') location = c.location;
  else if (c.location) {
    location = [c.location.city, c.location.country].filter(Boolean).join(', ') || c.location.allowed?.join(' | ') || location;
    remotePolicy = c.location.remotePolicy ?? remotePolicy;
  }

  return {
    jobId: job.id,
    title: job.title,
    client: job.client,
    state: job.state,
    targetTitles: c.targetTitles?.length ? c.targetTitles : [job.title],
    mustHaveSkills: normalizeSkills(must),
    niceToHaveSkills: normalizeSkills(nice),
    minYearsExperience: c.minYearsExperience ?? k.minYears ?? null,
    location,
    remotePolicy,
    booleanQueries: job.booleanQueries ?? [],
    decomposed: Boolean(c.mustHaveSkills?.length),
  };
}
