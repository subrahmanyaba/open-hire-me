/**
 * Builds the blind InterviewContext from Job + JobMatch rows. Job.criteria / JobMatch.scores / evidence are
 * JSON columns owned by onboarding/matching and may evolve, so everything here is parsed defensively.
 */
import type { InterviewContext } from './types';

export interface JobLike {
  id: string;
  title: string;
  client: string;
  rawDescription: string;
  criteria: unknown;
  constraints: unknown;
}

export interface MatchLike {
  id: string;
  jobId: string;
  candidateId: string;
  state: string;
  verdict: string | null;
  overallScore: number | null;
  scores: unknown;
  evidence: unknown;
  gaps: string[] | null;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function pick(obj: unknown, ...keys: string[]): unknown {
  if (!isObj(obj)) return undefined;
  for (const k of keys) if (obj[k] !== undefined && obj[k] !== null) return obj[k];
  return undefined;
}

/** Accepts string[], [{name|skill|label}], or comma-separated string. */
export function toStringList(v: unknown): string[] {
  let out: string[] = [];
  if (typeof v === 'string') out = v.split(/[,;\n]/);
  else if (Array.isArray(v)) {
    out = v.map((x) => {
      if (typeof x === 'string') return x;
      const s = pick(x, 'name', 'skill', 'label', 'criterion', 'key', 'title');
      return typeof s === 'string' ? s : '';
    });
  }
  return dedupe(out.map((s) => s.trim()).filter((s) => s.length > 0 && s.length <= 80));
}

export function dedupe(list: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of list) {
    const k = s.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(s);
  }
  return out;
}

function toNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

/** MatchingAgent scores each rubric criterion on an explicit 0..5 scale; normalized here to 0..1. */
const RUBRIC_MAX = 5;
function normalizeScore(score: number): number {
  return Math.max(0, Math.min(1, score / RUBRIC_MAX));
}

/** Rubric criteria scored < 0.6, or any criterion/evidence explicitly tagged BORDERLINE/GAP/MISSING/WEAK. */
export function extractBorderline(scores: unknown, evidence: unknown): string[] {
  const out: string[] = [];
  const rubric = pick(scores, 'rubric', 'criteria', 'rubricScores');
  if (Array.isArray(rubric)) {
    for (const r of rubric) {
      const label = pick(r, 'label', 'criterion', 'key', 'name');
      if (typeof label !== 'string') continue;
      const raw = toNumber(pick(r, 'score', 'value'));
      const status = String(pick(r, 'verdict', 'status', 'flag') ?? '').toUpperCase();
      if (/BORDERLINE|GAP|MISSING|WEAK|PARTIAL/.test(status) || (raw !== null && normalizeScore(raw) < 0.6)) out.push(label);
    }
  }
  const hard = pick(scores, 'hardConstraints');
  if (Array.isArray(hard)) {
    for (const h of hard) {
      const name = pick(h, 'name', 'label');
      if (typeof name === 'string' && pick(h, 'passed') === false) out.push(name);
    }
  }
  if (Array.isArray(evidence)) {
    for (const e of evidence) {
      const status = String(pick(e, 'verdict', 'status', 'strength', 'flag') ?? '').toUpperCase();
      const label = pick(e, 'criterion', 'label', 'skill');
      if (typeof label === 'string' && /BORDERLINE|GAP|MISSING|WEAK/.test(status)) out.push(label);
    }
  }
  return dedupe(out);
}

const FALLBACK_SKILL_LEXICON = [
  'TypeScript', 'JavaScript', 'Node.js', 'React', 'Python', 'Go', 'Java', 'PostgreSQL', 'Redis', 'Kafka',
  'Kubernetes', 'Docker', 'AWS', 'GCP', 'Terraform', 'GraphQL', 'SQL', 'Machine Learning', 'System Design',
];

/** When criteria are missing (job not decomposed yet), pull obvious skills from the raw JD. */
export function skillsFromText(text: string): string[] {
  const lower = text.toLowerCase();
  return FALLBACK_SKILL_LEXICON.filter((s) => lower.includes(s.toLowerCase()));
}

export function buildInterviewContext(job: JobLike, match: MatchLike, sessionId: string): InterviewContext {
  const criteria = job.criteria;
  let mustHave = toStringList(pick(criteria, 'mustHaveSkills', 'must_have_skills', 'mustHave', 'requiredSkills'));
  if (mustHave.length === 0) mustHave = skillsFromText(`${job.title}\n${job.rawDescription}`);
  const niceToHave = toStringList(pick(criteria, 'niceToHaveSkills', 'nice_to_have_skills', 'niceToHave'));
  const minYears =
    toNumber(pick(criteria, 'minYearsExperience', 'min_years_experience', 'minYears')) ??
    toNumber(pick(job.constraints, 'minYears', 'minYearsExperience'));
  const seniority = pick(criteria, 'seniority');
  return {
    sessionId,
    matchId: match.id,
    jobId: job.id,
    candidateId: match.candidateId,
    jobTitle: job.title,
    client: job.client,
    seniority: typeof seniority === 'string' ? seniority : null,
    minYears,
    mustHaveSkills: mustHave.slice(0, 8),
    niceToHaveSkills: niceToHave.slice(0, 8),
    gaps: dedupe(toStringList(match.gaps ?? []).map(gapSkill).filter(Boolean)).slice(0, 6),
    borderlineCriteria: extractBorderline(match.scores, match.evidence).slice(0, 6),
    matchVerdict: match.verdict,
    matchScore: match.overallScore,
  };
}

/**
 * MatchingAgent persists gaps as labelled phrases ("Missing must-have: NLP", "Nice-to-have not evidenced: Kafka").
 * The interview plans topics per skill, so strip the label and keep the skill/area itself.
 */
export function gapSkill(gap: string): string {
  const m = /^\s*(?:missing must-have|nice-to-have not evidenced|missing|gap|weak|unverified)[^:]{0,30}:\s*(.+)$/i.exec(gap);
  return (m ? m[1]! : gap).trim();
}

