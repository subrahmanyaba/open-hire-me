/**
 * Deterministic stand-in for the rubric evaluation LLM call (MOCK_LLM_MODE). It only reads the request it is
 * given (job block, rubric JSON, redacted profile) - so it is subject to the same PII boundary as a real model -
 * and produces realistic per-criterion scores with verbatim evidence lines.
 */
import type { MockRequestContext } from '@platform/shared';
import { canonicalSkill } from '../domain/constraints';
import type { EvaluateCandidateOutput } from './rubric-tool';

const IMPACT_WORDS = [
  'led', 'lead', 'owned', 'architected', 'designed', 'mentored', 'scaled', 'launched', 'built', 'improved',
  'reduced', 'increased', 'migrated', 'shipped', 'drove', 'managed', 'principal', 'staff', 'senior', '%',
];
const STOP = new Set('with from that this have will into across their about which using years year experience role skills'.split(' '));

function section(text: string, tag: string): string {
  const m = new RegExp(`<${tag}>\\n?([\\s\\S]*?)\\n?</${tag}>`).exec(text);
  return m?.[1] ?? '';
}

function field(block: string, label: string): string {
  const m = new RegExp(`^${label}:\\s*(.*)$`, 'mi').exec(block);
  return m?.[1]?.trim() ?? '';
}

function list(v: string): string[] {
  return v.split(',').map((s) => s.trim()).filter(Boolean);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function contains(haystack: string, term: string): boolean {
  if (term === '%') return haystack.includes('%');
  return new RegExp(`(?<![\\w])${escapeRe(term)}(?![\\w])`, 'i').test(haystack);
}

/** A verbatim fragment of `line` (<= 160 chars, cut at a word boundary). */
function quoteOf(line: string): string {
  const content = line.replace(/^\s*(?:[-*]\s+)?/, '');
  if (content.length <= 160) return content;
  const cut = content.slice(0, 160);
  return cut.slice(0, cut.lastIndexOf(' ')).trim();
}

export function mockEvaluateCandidate(ctx: Pick<MockRequestContext, 'lastUserMessage'>): EvaluateCandidateOutput {
  const msg = ctx.lastUserMessage;
  const job = section(msg, 'job');
  const profile = section(msg, 'candidate_profile');
  let rubric: Array<{ key: string; label: string; description?: string }> = [];
  try {
    rubric = JSON.parse(section(msg, 'rubric') || '[]');
  } catch {
    rubric = [];
  }

  const mustHave = list(field(job, 'Must-have skills'));
  const niceToHave = list(field(job, 'Nice-to-have skills'));
  const titleWords = [field(job, 'Title'), ...list(field(job, 'Target titles'))]
    .join(' ')
    .toLowerCase()
    .split(/[^a-z0-9+#.]+/)
    .filter((w) => w.length > 2 && !STOP.has(w));
  const minYears = Number(field(job, 'Minimum years')) || 3;
  const years = Number(field(profile, 'Years of experience')) || 0;
  const lines = profile.split('\n').filter((l) => l.trim().length > 0 && !/^(Experience|Education):$/.test(l.trim()));

  const evidenceFor = (terms: string[]): string[] => {
    const out: string[] = [];
    for (const l of lines) {
      if (out.length >= 2) break;
      if (terms.some((t) => contains(l, t))) out.push(quoteOf(l));
    }
    return out;
  };

  const criteria = rubric.map((c) => {
    const k = `${c.key} ${c.label}`.toLowerCase();
    let terms: string[];
    let score: number;
    let rationale: string;

    if (/skill|tech|stack|tool/.test(k)) {
      terms = [...mustHave, ...niceToHave];
      const hitMust = mustHave.filter((s) => contains(profile, s) || contains(profile, canonicalSkill(s)));
      const hitNice = niceToHave.filter((s) => contains(profile, s));
      const ratio = (hitMust.length + 0.5 * hitNice.length) / Math.max(1, mustHave.length + 0.5 * niceToHave.length);
      score = Math.round(5 * Math.min(1, ratio));
      const missing = mustHave.filter((s) => !hitMust.includes(s));
      rationale =
        `Profile evidences ${hitMust.length}/${mustHave.length} must-have skills` +
        (hitNice.length ? ` and ${hitNice.length} nice-to-have skills` : '') +
        (missing.length ? `; no evidence of ${missing.join(', ')}.` : '.');
    } else if (/experience|years|tenure/.test(k)) {
      terms = ['Years of experience', ...titleWords];
      const ratio = years / minYears;
      score = ratio >= 1.5 ? 5 : ratio >= 1 ? 4 : ratio >= 0.75 ? 3 : ratio >= 0.5 ? 2 : years > 0 ? 1 : 0;
      if (!titleWords.some((w) => contains(profile, w))) score = Math.max(0, score - 1);
      rationale = `${years} years of experience against a ${minYears}-year requirement${score < 3 ? '; below the expected level' : ''}.`;
    } else if (/scope|impact|leader|owner|senior/.test(k)) {
      terms = IMPACT_WORDS;
      const hits = IMPACT_WORDS.filter((w) => contains(profile, w));
      score = Math.min(5, Math.round((hits.length / 4) * 5));
      rationale = hits.length
        ? `Demonstrated ownership/impact signals (${hits.slice(0, 4).join(', ')}).`
        : 'Little evidence of ownership or measurable impact.';
    } else if (/role|align|title|domain/.test(k)) {
      terms = titleWords;
      const hits = titleWords.filter((w) => contains(profile, w));
      score = Math.min(5, Math.round((hits.length / Math.max(1, Math.min(3, titleWords.length))) * 5));
      rationale = hits.length ? `Past roles align with the target role (${hits.join(', ')}).` : 'Past titles do not align with the target role.';
    } else {
      terms = `${c.label} ${c.description ?? ''}`
        .toLowerCase()
        .split(/[^a-z0-9+#.]+/)
        .filter((w) => w.length > 3 && !STOP.has(w))
        .concat(mustHave);
      const hits = terms.filter((t) => contains(profile, t));
      score = Math.min(5, Math.round((hits.length / Math.max(1, Math.min(4, terms.length))) * 5));
      rationale = hits.length ? `Relevant evidence for ${c.label}: ${hits.slice(0, 4).join(', ')}.` : `No clear evidence for ${c.label}.`;
    }
    const evidence = score > 0 ? evidenceFor(terms) : [];
    return { key: c.key, score, rationale, evidence };
  });

  const gaps = mustHave.filter((s) => !contains(profile, s)).map((s) => `Probe hands-on depth in ${s}`);
  const avg = criteria.length ? criteria.reduce((s, c) => s + c.score, 0) / criteria.length : 0;
  return {
    criteria,
    summary: `Blind evaluation across ${criteria.length} rubric criteria; average ${avg.toFixed(1)}/5. ${gaps.length ? `${gaps.length} must-have gap(s) to probe.` : 'No must-have gaps detected.'}`,
    gaps,
  };
}
