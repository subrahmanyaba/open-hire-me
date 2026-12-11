/**
 * Deterministic answer analysis + integrity/consistency detection.
 * Used (a) by code as authoritative guardrails on every turn and (b) by the mock LLM handlers, so the
 * adaptive behaviour is real and reproducible in MOCK_LLM_MODE.
 */
import type { AnswerAssessment, AnswerFeatures, IntegrityFlag, TurnRecord } from './types';

const TECH_LEXICON = [
  'typescript', 'javascript', 'node.js', 'node', 'react', 'next.js', 'postgres', 'postgresql', 'mysql', 'redis',
  'kafka', 'rabbitmq', 'kubernetes', 'k8s', 'docker', 'terraform', 'aws', 'gcp', 'azure', 'lambda', 's3', 'graphql',
  'grpc', 'python', 'golang', 'java', 'rust', 'prisma', 'sql', 'mongodb', 'elasticsearch', 'grafana', 'prometheus',
  'datadog', 'k6', 'jest', 'vitest', 'github actions', 'jenkins', 'helm', 'bullmq', 'pgvector', 'spark', 'airflow',
  'dbt', 'snowflake', 'pytorch', 'tensorflow', 'fastify', 'express', 'nginx', 'cdn', 'opentelemetry', 'sentry',
  'linux', 'debezium', 'flink', 'websocket', 'oauth', 'jwt', 'pagerduty', 'explain analyze', 'index', 'partition',
];

const REASONING = [
  'because', 'trade-off', 'tradeoff', 'trade off', 'so that', 'which meant', 'instead of', 'measured', 'benchmark',
  'root cause', 'first,', 'then ', 'finally', 'as a result', 'the result', 'i decided', 'we decided', 'i designed',
  'i built', 'i led', 'i owned', 'i implemented', 'i wrote', 'profil', 'hypothes', 'rolled back', 'migrated',
];

const HEDGES = [
  'i think', 'maybe', 'probably', 'not sure', 'kind of', 'sort of', 'i guess', 'stuff', 'things like that', 'etc',
  'basically', "i don't know", 'i dont know', 'it depends', 'whatever', 'a bit', 'some things',
];

const BUZZWORDS = [
  'synergy', 'leverage', 'best practices', 'cutting-edge', 'cutting edge', 'robust', 'seamless', 'world-class',
  'passionate', 'dynamic', 'innovative', 'paradigm', 'holistic', 'game-changer', 'results-driven', 'team player',
  'scalable solutions', 'value-add', 'state-of-the-art',
];

const AI_BOILERPLATE = [
  /\bas an ai\b/i,
  /\blanguage model\b/i,
  /^\s*certainly[!,.]/i,
  /\bin conclusion,/i,
  /\bhere(?:'s| is) a comprehensive\b/i,
  /^\s*#{1,6}\s/m,
  /\*\*[^*\n]{2,40}\*\*:/,
  /\bi hope this helps\b/i,
];

export const normalize = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function countTerms(text: string, terms: string[]): number {
  let n = 0;
  for (const t of terms) if (text.includes(t)) n++;
  return n;
}

/** Variants a skill may appear as in free text ("Node.js" -> node.js, node, nodejs; PostgreSQL -> postgres). */
export function skillAliases(skill: string): string[] {
  const s = skill.toLowerCase().trim();
  const out = new Set<string>([s, s.replace(/\.js$/, ''), s.replace(/[.\s-]/g, '')]);
  if (s === 'postgresql') out.add('postgres');
  if (s === 'kubernetes') out.add('k8s');
  if (s === 'golang' || s === 'go') {
    out.add('golang');
    out.delete('go');
  }
  return [...out].filter((a) => a.length >= 2);
}

export function mentionsSkill(text: string, skill: string): boolean {
  const lower = text.toLowerCase();
  return skillAliases(skill).some((a) => new RegExp(`(?<![a-z0-9])${escapeRe(a)}(?![a-z0-9])`).test(lower));
}

export function analyzeAnswer(answer: string, topicSkill: string | null, planSkills: string[]): AnswerFeatures {
  const text = normalize(answer);
  const words = text === '' ? 0 : text.split(' ').length;
  const numbers = (answer.match(/\d+(?:[.,]\d+)?\s*(?:%|ms|s\b|k\b|m\b|x\b|gb|tb|rps|qps)?/gi) ?? []).length;
  const tools = new Set<string>();
  for (const t of TECH_LEXICON) {
    if (new RegExp(`(?<![a-z0-9])${escapeRe(t)}(?![a-z0-9])`).test(text)) tools.add(t);
  }
  for (const s of planSkills) if (mentionsSkill(text, s)) tools.add(s.toLowerCase());
  return {
    words,
    chars: answer.length,
    numbers,
    tools: [...tools],
    skillHit: topicSkill ? mentionsSkill(text, topicSkill) : false,
    reasoning: countTerms(text, REASONING),
    hedges: countTerms(text, HEDGES),
    buzzwords: countTerms(text, BUZZWORDS),
  };
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const round1 = (v: number) => Math.round(v * 10) / 10;

/**
 * Depth 0-5 from length, quantification (numbers), named tools, on-topic skill use and explicit reasoning,
 * minus hedging. Vagueness 0-1 is the inverse of specificity plus hedge/brevity/buzzword penalties.
 */
export function assessFeatures(f: AnswerFeatures, planSkills: string[], flags: IntegrityFlag[], answer: string): AnswerAssessment {
  let depth = 0;
  if (f.words >= 5) {
    const len = f.words < 15 ? 0.5 : f.words < 35 ? 1.5 : f.words < 70 ? 2.5 : 3;
    depth =
      len +
      Math.min(1, f.numbers / 2) +
      Math.min(0.75, f.tools.length * 0.25) +
      (f.skillHit ? 0.5 : 0) +
      Math.min(0.75, f.reasoning * 0.25) -
      Math.min(1.5, f.hedges * 0.5) -
      Math.min(1, f.buzzwords * 0.25);
  }
  depth = round1(clamp(depth, 0, 5));
  const specificity = clamp(f.numbers * 0.2 + f.tools.length * 0.15 + (f.skillHit ? 0.2 : 0) + f.reasoning * 0.1, 0, 1);
  const vagueness = round1(
    clamp(1 - specificity + f.hedges * 0.15 + (f.words < 25 ? 0.3 : 0) + (f.buzzwords >= 2 ? 0.2 : 0), 0, 1),
  );
  const vague = vagueness >= 0.6 || depth < 2;
  const skillsDemonstrated = depth >= 3 ? planSkills.filter((s) => mentionsSkill(answer, s)) : [];
  const notes = [
    `${f.words} words`,
    `${f.numbers} quantified details`,
    `${f.tools.length} tools/tech named`,
    f.reasoning ? `${f.reasoning} reasoning markers` : 'no explicit reasoning',
    f.hedges ? `${f.hedges} hedges` : null,
    f.buzzwords ? `${f.buzzwords} buzzwords` : null,
  ]
    .filter(Boolean)
    .join(', ');
  return {
    depth,
    vagueness,
    vague,
    skillsDemonstrated,
    consistent: !flags.some((x) => x.type === 'CONTRADICTION'),
    integrityFlags: flags,
    notes,
  };
}

// ---------------------------------------------------------------------------
// Integrity / consistency
// ---------------------------------------------------------------------------

interface Claims {
  years: Map<string, number>;
  denied: Set<string>;
}

const YEARS_RE =
  /(\d+(?:\.\d+)?)\+?\s*(?:years?|yrs?)\s+(?:of\s+)?(?:professional\s+|hands-on\s+|production\s+)?(?:experience\s+)?(?:with|in|using|on|of)\s+([a-z][\w.+#-]*)/gi;
const USED_FOR_RE = /(?:used|worked with|been using|been working with|run|ran)\s+([a-z][\w.+#-]*)\s+for\s+(\d+(?:\.\d+)?)\s*(?:years?|yrs?)/gi;
const DENY_RE =
  /(?:never|not ever)\s+(?:actually\s+|really\s+)?(?:used|worked with|touched|written|deployed|run)\s+([a-z][\w.+#-]*)|(?:no|zero)\s+(?:real\s+|hands-on\s+|professional\s+)?experience\s+(?:with|in)\s+([a-z][\w.+#-]*)|(?:haven't|have not|didn't|did not)\s+(?:actually\s+|really\s+)?(?:used|worked with|touched)\s+([a-z][\w.+#-]*)/gi;

const skillKey = (s: string) => s.toLowerCase().replace(/[.,;:!?]+$/, '').replace(/\.js$/, '').replace(/ql$/, '');

export function extractClaims(text: string): Claims {
  const years = new Map<string, number>();
  const denied = new Set<string>();
  for (const m of text.matchAll(YEARS_RE)) years.set(skillKey(m[2]!), Number(m[1]));
  for (const m of text.matchAll(USED_FOR_RE)) years.set(skillKey(m[1]!), Number(m[2]));
  for (const m of text.matchAll(DENY_RE)) denied.add(skillKey((m[1] ?? m[2] ?? m[3])!));
  return { years, denied };
}

function jaccard(a: string, b: string): number {
  const A = new Set(normalize(a).split(' '));
  const B = new Set(normalize(b).split(' '));
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  return inter / Math.max(1, A.size + B.size - inter);
}

/** Integrity signals for the answer at `turn`, given earlier answered turns. */
export function detectIntegrityFlags(
  answer: string,
  turn: number,
  latencyMs: number | null,
  prior: TurnRecord[],
  features: AnswerFeatures,
): IntegrityFlag[] {
  const flags: IntegrityFlag[] = [];
  const priorAnswered = prior.filter((p) => p.answer && p.turn < turn);

  // 1. Contradictions with earlier answers (years of experience, "never used X" after claiming X).
  const now = extractClaims(answer);
  for (const p of priorAnswered) {
    const before = extractClaims(p.answer!);
    for (const [skill, yrs] of now.years) {
      const was = before.years.get(skill);
      if (was !== undefined && Math.abs(was - yrs) >= 2) {
        flags.push({ type: 'CONTRADICTION', severity: 'HIGH', turn, detail: `Claimed ${was} years of ${skill} in turn ${p.turn} but ${yrs} years in turn ${turn}` });
      }
      if (before.denied.has(skill)) {
        flags.push({ type: 'CONTRADICTION', severity: 'HIGH', turn, detail: `Said they had never used ${skill} in turn ${p.turn} but now claims ${yrs} years` });
      }
    }
    for (const skill of now.denied) {
      const claimedYears = before.years.has(skill);
      const usedInDepth = (p.assessment?.depth ?? 0) >= 3 && mentionsSkill(p.answer!, skill);
      if (claimedYears || usedInDepth) {
        flags.push({ type: 'CONTRADICTION', severity: 'HIGH', turn, detail: `Now says they never used ${skill}, contradicting turn ${p.turn}` });
      }
    }
  }

  // 2. Copy-paste / AI-generated boilerplate.
  const boiler = AI_BOILERPLATE.filter((re) => re.test(answer)).length;
  if (boiler > 0) {
    flags.push({ type: 'PASTE_LIKE', severity: boiler >= 2 ? 'HIGH' : 'MEDIUM', turn, detail: 'Answer contains generated/pasted boilerplate markers' });
  }

  // 3. Answer latency (only when tracked): far faster than plausible typing for a long answer.
  if (latencyMs !== null && latencyMs >= 1000 && features.chars > 250) {
    const cps = features.chars / (latencyMs / 1000);
    if (cps > 20) {
      flags.push({ type: 'FAST_ANSWER', severity: 'MEDIUM', turn, detail: `${features.chars} chars arrived in ${Math.round(latencyMs / 1000)}s (~${Math.round(cps)} chars/s)` });
    }
  }

  // 4. Suspiciously generic text: buzzword-heavy with no specifics.
  if (features.words > 30 && features.buzzwords >= 3 && features.numbers === 0 && features.tools.length === 0) {
    flags.push({ type: 'GENERIC', severity: 'LOW', turn, detail: 'Buzzword-heavy answer with no concrete detail' });
  }

  // 5. Recycled answer.
  if (features.words > 15) {
    const dup = priorAnswered.find((p) => jaccard(p.answer!, answer) > 0.8);
    if (dup) flags.push({ type: 'DUPLICATE', severity: 'MEDIUM', turn, detail: `Answer is near-identical to turn ${dup.turn}` });
  }
  return dedupeFlags(flags);
}

export function dedupeFlags(flags: IntegrityFlag[]): IntegrityFlag[] {
  const seen = new Set<string>();
  return flags.filter((f) => {
    const k = `${f.type}|${f.turn}|${f.detail}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
