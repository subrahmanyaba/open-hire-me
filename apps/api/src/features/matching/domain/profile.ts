/**
 * Matching's own view of a sourced candidate. Re-declared here (never imported from the sourcing feature):
 * the persisted `SourcedCandidate` row + its `rawProfile` JSON are the integration surface, so we parse
 * them defensively with lenient schemas and tolerate missing / differently-named fields.
 */
import { z } from 'zod';
import type { SourcedCandidate } from '../../../core/contracts';

const str = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .nullish()
  .catch(null);
const num = z.coerce.number().finite().nullish().catch(null);
const strList = z
  .array(z.union([z.string(), z.object({ name: z.string() }).passthrough()]))
  .transform((xs) => xs.map((x) => (typeof x === 'string' ? x : x.name).trim()).filter(Boolean))
  .catch([]);

const ExperienceSchema = z
  .object({
    title: str,
    role: str,
    position: str,
    company: str,
    organization: str,
    start: str,
    startDate: str,
    from: str,
    end: str,
    endDate: str,
    to: str,
    current: z.boolean().nullish().catch(null),
    description: str,
    summary: str,
    highlights: z.array(z.string()).catch([]).optional(),
    achievements: z.array(z.string()).catch([]).optional(),
    skills: strList.optional(),
  })
  .passthrough();

const EducationSchema = z
  .object({
    degree: str,
    field: str,
    fieldOfStudy: str,
    major: str,
    school: str,
    institution: str,
    university: str,
    startYear: str,
    endYear: str,
    graduationYear: str,
    year: str,
  })
  .passthrough();

const RawProfileSchema = z
  .object({
    name: str,
    fullName: str,
    email: str,
    headline: str,
    title: str,
    summary: str,
    about: str,
    bio: str,
    yearsExperience: num,
    skills: strList.optional(),
    experience: z.array(z.unknown()).catch([]).optional(),
    education: z.array(z.unknown()).catch([]).optional(),
    location: z
      .union([z.string(), z.object({ city: z.string().optional(), country: z.string().optional() }).passthrough()])
      .nullish()
      .catch(null),
    remote: z.boolean().nullish().catch(null),
    openToRemote: z.boolean().nullish().catch(null),
    links: z.unknown().optional(),
  })
  .passthrough();

export interface ExperienceEntry {
  title: string | null;
  company: string | null;
  start: string | null;
  end: string | null;
  description: string | null;
  highlights: string[];
}

export interface EducationEntry {
  degree: string | null;
  field: string | null;
  institution: string | null;
  year: string | null;
}

/** Full (UNREDACTED) candidate profile - must never be handed to an LLM directly. */
export interface CandidateProfileDTO {
  id: string;
  fullName: string;
  email: string | null;
  headline: string | null;
  summary: string | null;
  yearsExperience: number | null;
  skills: string[];
  experience: ExperienceEntry[];
  education: EducationEntry[];
  location: string | null;
  openToRemote: boolean | null;
  links: string[];
}

function first(...xs: Array<string | null | undefined>): string | null {
  for (const x of xs) if (x && x.trim()) return x.trim();
  return null;
}

function collectLinks(v: unknown): string[] {
  if (!v) return [];
  if (typeof v === 'string') return [v];
  if (Array.isArray(v)) return v.flatMap(collectLinks);
  if (typeof v === 'object') return Object.values(v as Record<string, unknown>).flatMap(collectLinks);
  return [];
}

export function toCandidateProfile(row: SourcedCandidate): CandidateProfileDTO {
  const parsed = RawProfileSchema.safeParse(row.rawProfile ?? {});
  const raw = parsed.success ? parsed.data : ({} as z.infer<typeof RawProfileSchema>);

  const experience: ExperienceEntry[] = (raw.experience ?? []).flatMap((e) => {
    const r = ExperienceSchema.safeParse(e);
    if (!r.success) return [];
    const x = r.data;
    return [
      {
        title: first(x.title, x.role, x.position),
        company: first(x.company, x.organization),
        start: first(x.start, x.startDate, x.from),
        end: first(x.end, x.endDate, x.to) ?? (x.current ? 'present' : null),
        description: first(x.description, x.summary),
        highlights: [...(x.highlights ?? []), ...(x.achievements ?? [])].map((h) => h.trim()).filter(Boolean),
      },
    ];
  });

  const education: EducationEntry[] = (raw.education ?? []).flatMap((e) => {
    const r = EducationSchema.safeParse(e);
    if (!r.success) return [];
    const x = r.data;
    return [
      {
        degree: first(x.degree),
        field: first(x.field, x.fieldOfStudy, x.major),
        institution: first(x.school, x.institution, x.university),
        year: first(x.graduationYear, x.endYear, x.year),
      },
    ];
  });

  const loc =
    typeof raw.location === 'string'
      ? raw.location
      : raw.location
        ? [raw.location.city, raw.location.country].filter(Boolean).join(', ')
        : null;

  const skills = [...new Set([...(row.skills ?? []), ...(raw.skills ?? [])].map((s) => s.trim()).filter(Boolean))];

  return {
    id: row.id,
    fullName: first(row.fullName, raw.fullName, raw.name) ?? '',
    email: first(row.email, raw.email),
    headline: first(row.headline, raw.headline, raw.title),
    summary: first(raw.summary, raw.about, raw.bio),
    yearsExperience: row.yearsExperience ?? raw.yearsExperience ?? null,
    skills,
    experience,
    education,
    location: first(row.location, loc),
    openToRemote: raw.openToRemote ?? raw.remote ?? null,
    links: [...new Set([row.profileUrl, ...collectLinks(raw.links)].filter((l): l is string => !!l))],
  };
}
