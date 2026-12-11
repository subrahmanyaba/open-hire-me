/**
 * Deterministic hard-constraint filter (no LLM). Runs on the full profile because location is needed here,
 * but location is never forwarded to the LLM.
 *
 * Rules:
 *  - min_years: fail when yearsExperience < minYears - 1 (one year grace). Unknown years -> pass, flagged.
 *  - must_have_skills: fail when coverage < 50% of must-have skills. Skills are matched against the skill
 *    list AND the redacted profile text, with common aliases (node/node.js, postgres/postgresql, k8s...).
 *  - location: REMOTE jobs always pass; ONSITE/HYBRID require the candidate location to match an allowed
 *    location (substring / city-token match, case-insensitive).
 *    Unknown candidate location -> pass, flagged for the recruiter.
 */
import type { CandidateProfileDTO } from './profile';
import type { JobCriteria } from './job-criteria';

export const MIN_YEARS_GRACE = 1;
export const MUST_HAVE_MIN_COVERAGE = 0.5;

export interface ConstraintResult {
  name: 'min_years' | 'must_have_skills' | 'location';
  passed: boolean;
  detail: string;
}

export interface ConstraintEvaluation {
  passed: boolean;
  results: ConstraintResult[];
  mustHaveCoverage: number;
  matchedMustHave: string[];
  missingMustHave: string[];
  missingNiceToHave: string[];
}

const ALIASES: Record<string, string> = {
  'node': 'nodejs',
  'node.js': 'nodejs',
  'nodejs': 'nodejs',
  'js': 'javascript',
  'ts': 'typescript',
  'postgres': 'postgresql',
  'postgresql': 'postgresql',
  'psql': 'postgresql',
  'k8s': 'kubernetes',
  'golang': 'go',
  'react.js': 'react',
  'reactjs': 'react',
  'next.js': 'nextjs',
  'aws': 'aws',
  'amazon web services': 'aws',
  'gcp': 'gcp',
  'google cloud': 'gcp',
  'ml': 'machine learning',
  'ci/cd': 'cicd',
};

export function canonicalSkill(s: string): string {
  const k = s.trim().toLowerCase();
  return ALIASES[k] ?? k.replace(/\s+/g, ' ');
}

function skillVariants(canonical: string): string[] {
  const variants = new Set<string>([canonical]);
  for (const [alias, canon] of Object.entries(ALIASES)) if (canon === canonical) variants.add(alias);
  return [...variants];
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** True when the skill appears in the candidate's skills or anywhere in the (redacted) profile text. */
export function hasSkill(skill: string, candidateSkills: readonly string[], profileText: string): boolean {
  const canon = canonicalSkill(skill);
  if (candidateSkills.some((s) => canonicalSkill(s) === canon)) return true;
  return skillVariants(canon).some((v) => new RegExp(`(?<![\\w])${escapeRe(v)}(?![\\w+#])`, 'i').test(profileText));
}

export function evaluateConstraints(
  profile: CandidateProfileDTO,
  redactedText: string,
  criteria: JobCriteria,
): ConstraintEvaluation {
  const results: ConstraintResult[] = [];

  // min years
  if (criteria.minYears === null || criteria.minYears <= 0) {
    results.push({ name: 'min_years', passed: true, detail: 'No minimum years required' });
  } else if (profile.yearsExperience === null) {
    results.push({ name: 'min_years', passed: true, detail: `Years of experience unknown (job requires ${criteria.minYears}); verify manually` });
  } else {
    const ok = profile.yearsExperience >= criteria.minYears - MIN_YEARS_GRACE;
    results.push({
      name: 'min_years',
      passed: ok,
      detail: `${profile.yearsExperience} yrs vs required ${criteria.minYears} (grace ${MIN_YEARS_GRACE})`,
    });
  }

  // must-have skills
  const matchedMustHave = criteria.mustHaveSkills.filter((s) => hasSkill(s, profile.skills, redactedText));
  const missingMustHave = criteria.mustHaveSkills.filter((s) => !matchedMustHave.includes(s));
  const missingNiceToHave = criteria.niceToHaveSkills.filter((s) => !hasSkill(s, profile.skills, redactedText));
  const mustHaveCoverage = criteria.mustHaveSkills.length === 0 ? 1 : matchedMustHave.length / criteria.mustHaveSkills.length;
  results.push({
    name: 'must_have_skills',
    passed: mustHaveCoverage >= MUST_HAVE_MIN_COVERAGE,
    detail:
      criteria.mustHaveSkills.length === 0
        ? 'No must-have skills defined'
        : `Covers ${matchedMustHave.length}/${criteria.mustHaveSkills.length} must-have skills` +
          (missingMustHave.length ? `; missing: ${missingMustHave.join(', ')}` : ''),
  });

  // location
  if (criteria.remotePolicy === 'REMOTE') {
    results.push({ name: 'location', passed: true, detail: 'Remote role - location not restricted' });
  } else if (criteria.allowedLocations.length === 0) {
    results.push({ name: 'location', passed: true, detail: `${criteria.remotePolicy} role with no location restriction` });
  } else if (!profile.location) {
    results.push({ name: 'location', passed: true, detail: 'Candidate location unknown; verify manually' });
  } else {
    const loc = profile.location.toLowerCase();
    const inArea = criteria.allowedLocations.some((a) => {
      const al = a.toLowerCase();
      return loc.includes(al) || al.includes(loc) || al.split(/[,\s]+/).some((part) => part.length > 2 && loc.includes(part));
    });
    results.push({
      name: 'location',
      passed: inArea,
      detail: inArea
        ? `Within allowed locations (${criteria.allowedLocations.join(' / ')})`
        : `${criteria.remotePolicy} role restricted to ${criteria.allowedLocations.join(' / ')}; candidate is elsewhere`,
    });
  }

  return {
    passed: results.every((r) => r.passed),
    results,
    mustHaveCoverage,
    matchedMustHave,
    missingMustHave,
    missingNiceToHave,
  };
}
