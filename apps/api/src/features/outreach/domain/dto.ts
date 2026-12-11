/**
 * Feature-local DTOs for outreach. Job / SourcedCandidate / JobMatch rows are owned by sibling features
 * (onboarding, sourcing, matching) and their JSON columns are parsed defensively here - never imported.
 */
import type { Job, SourcedCandidate } from '../../../core/contracts';

export interface CandidateExperience {
  title: string | null;
  company: string | null;
  years: number | null;
  summary: string | null;
}

export interface OutreachCandidateDTO {
  id: string;
  fullName: string;
  firstName: string;
  email: string | null;
  headline: string | null;
  location: string | null;
  yearsExperience: number | null;
  skills: string[];
  experience: CandidateExperience[];
}

export interface OutreachJobDTO {
  id: string;
  title: string;
  client: string;
  mustHaveSkills: string[];
  niceToHaveSkills: string[];
  targetTitles: string[];
  minYearsExperience: number | null;
  location: string | null;
  remote: string | null;
  salaryRange: string | null;
  summary: string | null;
}

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

function str(v: unknown): string | null {
  if (typeof v === 'string' && v.trim() !== '') return v.trim();
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
}

function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

/** Reads the first present key among `keys` (camelCase / snake_case tolerant). */
function pick(o: Obj | null | undefined, ...keys: string[]): unknown {
  if (!o) return undefined;
  for (const k of keys) if (o[k] !== undefined && o[k] !== null) return o[k];
  return undefined;
}

function strList(v: unknown): string[] {
  if (Array.isArray(v)) {
    return v
      .map((x) => (isObj(x) ? str(pick(x, 'name', 'skill', 'label')) : str(x)))
      .filter((x): x is string => !!x);
  }
  if (typeof v === 'string') {
    return v
      .split(/[,;|]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function uniqCi(list: string[]): string[] {
  const seen = new Set<string>();
  return list.filter((s) => {
    const k = s.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function parseExperience(v: unknown): CandidateExperience[] {
  if (!Array.isArray(v)) return [];
  return v.filter(isObj).map((e) => {
    let years = num(pick(e, 'years', 'durationYears', 'duration_years'));
    const start = num(pick(e, 'startYear', 'start_year', 'from'));
    const end = num(pick(e, 'endYear', 'end_year', 'to'));
    if (years === null && start !== null) years = Math.max(0, (end ?? new Date().getUTCFullYear()) - start);
    const highlights = strList(pick(e, 'highlights', 'achievements', 'bullets'));
    return {
      title: str(pick(e, 'title', 'role', 'position')),
      company: str(pick(e, 'company', 'employer', 'organization', 'org')),
      years,
      summary: str(pick(e, 'summary', 'description', 'impact')) ?? highlights[0] ?? null,
    };
  });
}

export function toCandidateDTO(row: SourcedCandidate): OutreachCandidateDTO {
  const raw = isObj(row.rawProfile) ? (row.rawProfile as Obj) : {};
  const fullName = str(row.fullName) ?? str(pick(raw, 'name', 'fullName', 'full_name')) ?? 'there';
  const skills = uniqCi([...(row.skills ?? []), ...strList(pick(raw, 'skills', 'topSkills', 'top_skills'))]);
  const experience = parseExperience(pick(raw, 'experience', 'experiences', 'workHistory', 'work_history'));
  const yearsExperience =
    row.yearsExperience ??
    num(pick(raw, 'yearsExperience', 'years_experience', 'totalYears')) ??
    (experience.length > 0 ? experience.reduce((n, e) => n + (e.years ?? 0), 0) || null : null);
  return {
    id: row.id,
    fullName,
    firstName: fullName.split(/\s+/)[0] ?? fullName,
    email: str(row.email) ?? str(pick(raw, 'email')),
    headline: str(row.headline) ?? str(pick(raw, 'headline', 'title', 'summary')),
    location: str(row.location) ?? str(pick(raw, 'location')),
    yearsExperience,
    skills,
    experience,
  };
}

export function toJobDTO(row: Job): OutreachJobDTO {
  const criteria = isObj(row.criteria) ? (row.criteria as Obj) : {};
  const constraints = isObj(row.constraints) ? (row.constraints as Obj) : {};
  const salary = pick(constraints, 'salaryRange', 'salary_range');
  let salaryRange: string | null = str(salary);
  if (!salaryRange && isObj(salary)) {
    const min = num(pick(salary, 'min'));
    const max = num(pick(salary, 'max'));
    const cur = str(pick(salary, 'currency')) ?? 'USD';
    if (min !== null || max !== null) salaryRange = `${cur} ${min ?? '?'}-${max ?? '?'}`;
  }
  const remoteRaw = pick(criteria, 'remotePolicy', 'remote_policy', 'remote') ?? pick(constraints, 'remote');
  const remote = typeof remoteRaw === 'boolean' ? (remoteRaw ? 'remote-friendly' : 'on-site') : str(remoteRaw);
  return {
    id: row.id,
    title: row.title,
    client: row.client,
    mustHaveSkills: uniqCi(strList(pick(criteria, 'mustHaveSkills', 'must_have_skills', 'mustHaves'))),
    niceToHaveSkills: uniqCi(strList(pick(criteria, 'niceToHaveSkills', 'nice_to_have_skills', 'niceToHaves'))),
    targetTitles: strList(pick(criteria, 'targetTitles', 'target_titles')),
    minYearsExperience:
      num(pick(criteria, 'minYearsExperience', 'min_years_experience')) ?? num(pick(constraints, 'minYears', 'min_years')),
    location: str(pick(criteria, 'location')) ?? str(pick(constraints, 'location')),
    remote,
    salaryRange,
    summary: str(pick(criteria, 'summary', 'roleSummary', 'role_summary')),
  };
}
