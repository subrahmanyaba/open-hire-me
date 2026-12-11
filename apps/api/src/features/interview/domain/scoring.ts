/**
 * Candidate Caliber Score.
 *
 *   weighted = 0.35*TechnicalDepth + 0.25*ProblemSolving + 0.20*Communication + 0.20*RoleFit   (each 0..100)
 *   penalty  = min(25, sum over integrity flags of HIGH 10 / MEDIUM 5 / LOW 2)
 *   caliber  = round(clamp(weighted - penalty, 0, 100))
 *
 * Calibration applied to ANY scorer output (real LLM or mock):
 *  1. every dimension clamped to 0..100;
 *  2. evidence quotes are verified against the candidate's own transcript (whitespace/case-insensitive substring);
 *     unverifiable quotes are dropped;
 *  3. a dimension > 60 with no verified evidence is capped at 60 (no unsupported high scores);
 *  4. the integrity penalty above, with deterministic flags always included (the model cannot drop them).
 *
 * `heuristicScore` is the deterministic scorer used by the mock LLM handler. Its raw feature scores saturate at 100
 * for well-structured, quantified answers, so it maps every dimension onto 0..HEURISTIC_CEILING: a keyword/structure
 * heuristic cannot justify a perfect score, so an excellent scripted candidate lands around 85-92, not 100.
 */
import { dedupeFlags, mentionsSkill, normalize } from './analysis';
import {
  CALIBER_WEIGHTS,
  DIMENSIONS,
  INTEGRITY_PENALTY,
  INTEGRITY_PENALTY_CAP,
  UNSUPPORTED_DIMENSION_CAP,
  type CalibratedScore,
  type Dimension,
  type EvidenceQuote,
  type IntegrityFlag,
  type InterviewContext,
  type InterviewPlan,
  type RawScore,
  type TurnRecord,
} from './types';

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Top of the heuristic (mock) scorer's scale - see the header comment. */
export const HEURISTIC_CEILING = 92;
const calibrateHeuristic = (v: number) => Math.round((clamp(v, 0, 100) * HEURISTIC_CEILING) / 100);
const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

export interface ScoringInput {
  context: Pick<InterviewContext, 'jobTitle' | 'mustHaveSkills'>;
  plan: InterviewPlan;
  history: TurnRecord[];
  integrityFlags: IntegrityFlag[];
}

function firstSentence(answer: string): string {
  const t = answer.replace(/\s+/g, ' ').trim();
  const m = /^(.{20,220}?[.!?])(\s|$)/.exec(t);
  return (m ? m[1]! : t.slice(0, 200)).trim();
}

export function heuristicScore(input: ScoringInput): RawScore {
  const answered = input.history.filter((h) => h.answer && h.features && h.assessment);
  const tech = answered.filter((h) => h.kind === 'TECHNICAL' || h.kind === 'GAP');
  const soft = answered.filter((h) => h.kind === 'BEHAVIORAL' || h.kind === 'ROLE_FIT');

  const stepUpBonus = Math.min(10, tech.filter((h) => h.intent === 'STEP_UP' && h.assessment!.depth >= 4).length * 5);
  const technicalDepth = clamp(avg(tech.map((h) => h.assessment!.depth)) * 20 + stepUpBonus, 0, 100);

  const problemSolving = clamp(
    avg(answered.map((h) => (Math.min(1, h.features!.reasoning / 3) * 0.5 + (h.assessment!.depth / 5) * 0.5) * 100)) +
      Math.min(10, answered.filter((h) => h.difficulty >= 2 && h.assessment!.depth >= 3).length * 5),
    0,
    100,
  );

  const communication = clamp(
    avg(
      answered.map((h) => {
        const w = h.features!.words;
        const len = w >= 40 && w <= 220 ? 1 : w >= 20 && w < 40 ? 0.6 : w > 220 ? 0.7 : 0.25;
        const structure = Math.min(1, h.features!.reasoning / 3);
        return (0.4 * len + 0.3 * structure + 0.3 * (1 - h.assessment!.vagueness)) * 100;
      }),
    ),
    0,
    100,
  );

  const must = input.context.mustHaveSkills;
  const demonstrated = must.filter((s) => answered.some((h) => h.assessment!.depth >= 3 && mentionsSkill(h.answer!, s)));
  const coverage = must.length ? demonstrated.length / must.length : avg(tech.map((h) => h.assessment!.depth)) / 5;
  const roleFit = clamp((0.6 * coverage + 0.4 * (avg(soft.map((h) => h.assessment!.depth)) / 5)) * 100, 0, 100);

  // Evidence: the best answer per dimension, quoted verbatim.
  const pickBest = (pool: TurnRecord[]) => [...pool].sort((a, b) => b.assessment!.depth - a.assessment!.depth)[0];
  const evidence: EvidenceQuote[] = [];
  const add = (dimension: Dimension, h: TurnRecord | undefined) => {
    if (h) evidence.push({ dimension, quote: firstSentence(h.answer!), turn: h.turn });
  };
  add('technicalDepth', pickBest(tech));
  add('problemSolving', [...answered].sort((a, b) => b.features!.reasoning - a.features!.reasoning || b.assessment!.depth - a.assessment!.depth)[0]);
  add('communication', pickBest(answered));
  add('roleFit', pickBest(soft) ?? pickBest(answered));

  const strengths: string[] = [];
  const bestBySkill = new Map<string, TurnRecord>();
  for (const h of tech) {
    const prev = bestBySkill.get(h.skill ?? '');
    if (!prev || h.assessment!.depth > prev.assessment!.depth) bestBySkill.set(h.skill ?? '', h);
  }
  for (const [skill, h] of bestBySkill) {
    if (h.assessment!.depth >= 4) strengths.push(`Strong, specific depth in ${skill} (depth ${h.assessment!.depth}/5, turn ${h.turn})`);
  }
  if (answered.some((h) => h.intent === 'STEP_UP' && h.assessment!.depth >= 4)) strengths.push('Held up when difficulty was stepped up');
  if (communication >= 70) strengths.push('Clear, structured and quantified communication');

  const redFlags: string[] = [];
  const probed = new Set(answered.filter((h) => h.intent === 'PROBE' && h.assessment!.vague).map((h) => h.skill ?? 'a topic'));
  for (const s of probed) redFlags.push(`Remained vague on ${s} even after a follow-up probe`);
  const missing = must.filter((s) => !demonstrated.includes(s));
  if (missing.length) redFlags.push(`Did not demonstrate must-have skill(s): ${missing.join(', ')}`);
  for (const f of input.integrityFlags) redFlags.push(`Integrity (${f.severity}): ${f.detail}`);

  const summary = `Interview for ${input.context.jobTitle}: ${answered.length} answers assessed; average depth ${avg(
    answered.map((h) => h.assessment!.depth),
  ).toFixed(1)}/5; ${demonstrated.length}/${must.length} must-have skills demonstrated; ${input.integrityFlags.length} integrity flag(s).`;

  return {
    dimensions: {
      technicalDepth: calibrateHeuristic(technicalDepth),
      problemSolving: calibrateHeuristic(problemSolving),
      communication: calibrateHeuristic(communication),
      roleFit: calibrateHeuristic(roleFit),
    },
    strengths,
    redFlags,
    evidence,
    summary,
  };
}

/** Whitespace/case-insensitive check that `quote` appears in one of the candidate's answers. */
export function quoteInTranscript(quote: string, history: TurnRecord[]): boolean {
  const q = normalize(quote).replace(/^["']|["']$/g, '');
  if (q.length < 3) return false;
  return history.some((h) => h.answer && normalize(h.answer).includes(q));
}

export function integrityPenalty(flags: IntegrityFlag[]): number {
  return Math.min(INTEGRITY_PENALTY_CAP, flags.reduce((n, f) => n + INTEGRITY_PENALTY[f.severity], 0));
}

export function calibrateScore(raw: RawScore, history: TurnRecord[], deterministicFlags: IntegrityFlag[]): CalibratedScore {
  const evidence = raw.evidence.filter((e) => quoteInTranscript(e.quote, history));
  const dropped = raw.evidence.length - evidence.length;
  const dims = {} as Record<Dimension, number>;
  const capped: Dimension[] = [];
  for (const d of DIMENSIONS) {
    let v = clamp(Number.isFinite(raw.dimensions[d]) ? raw.dimensions[d] : 0, 0, 100);
    if (v > UNSUPPORTED_DIMENSION_CAP && !evidence.some((e) => e.dimension === d)) {
      v = UNSUPPORTED_DIMENSION_CAP;
      capped.push(d);
    }
    dims[d] = Math.round(v);
  }
  const rawWeighted = DIMENSIONS.reduce((n, d) => n + dims[d] * CALIBER_WEIGHTS[d], 0);
  const flags = dedupeFlags(deterministicFlags);
  const penalty = integrityPenalty(flags);
  const caliberScore = Math.round(clamp(rawWeighted - penalty, 0, 100));

  const redFlags = [...new Set([...raw.redFlags, ...flags.map((f) => `Integrity (${f.severity}): ${f.detail}`)])];
  return {
    caliberScore,
    breakdown: {
      ...dims,
      weights: { ...CALIBER_WEIGHTS },
      rawWeighted: Math.round(rawWeighted * 10) / 10,
      integrityPenalty: penalty,
      cappedDimensions: capped,
      unverifiedEvidenceDropped: dropped,
      formula: 'round(clamp(0.35*technicalDepth + 0.25*problemSolving + 0.20*communication + 0.20*roleFit - min(25, 10*HIGH + 5*MEDIUM + 2*LOW integrity flags), 0, 100)); unsupported dimensions (>60 without verified evidence) capped at 60',
    },
    strengths: [...new Set(raw.strengths)],
    redFlags,
    evidence,
    summary: raw.summary,
    integrityFlags: flags,
  };
}
