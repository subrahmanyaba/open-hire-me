/**
 * client-feedback - pure decision rules: state machines, hiring-recommendation policy and
 * transcript-highlight verification (quotes must exist verbatim in the interview transcript).
 */
import { StateMachine } from '@platform/shared';
import {
  CLIENT_REPORT_TRANSITIONS,
  MATCH_TRANSITIONS,
  type ClientReportStatus,
  type MatchState,
} from '../../../core/contracts';
import { HiringRecommendation, type CaliberSnapshotDTO, type MatchSnapshotDTO, type TranscriptLineDTO } from './types';

export const matchMachine = StateMachine.fromTable<MatchState>('match', MATCH_TRANSITIONS);
export const reportMachine = StateMachine.fromTable<ClientReportStatus>('client-report', CLIENT_REPORT_TRANSITIONS);

// ---------------------------------------------------------------------------
// Recommendation policy (deterministic guardrail the agent's output is checked against)
// ---------------------------------------------------------------------------

/** 40% blind match score + 60% interview caliber (either alone if the other is missing). */
export function compositeScore(matchScore: number | null, caliber: number | null): number | null {
  if (matchScore === null && caliber === null) return null;
  if (matchScore === null) return caliber;
  if (caliber === null) return matchScore;
  return Math.round(0.4 * matchScore + 0.6 * caliber);
}

export function policyRecommendation(match: MatchSnapshotDTO, caliber: CaliberSnapshotDTO): HiringRecommendation {
  const c = caliber.caliberScore;
  const composite = compositeScore(match.overallScore, c);
  if (c === null || composite === null) return HiringRecommendation.HOLD;
  if (match.verdict === 'REJECT' || c < 55 || caliber.redFlags.length >= 3) return HiringRecommendation.DO_NOT_ADVANCE;
  if (c >= 75 && composite >= 70 && caliber.redFlags.length <= 1) return HiringRecommendation.ADVANCE_TO_FINAL;
  return HiringRecommendation.HOLD;
}

/**
 * The agent may soften the policy (e.g. ADVANCE -> HOLD) but may never be more favourable than policy
 * by more than one step - that keeps a hallucinated "ADVANCE" off a failing candidate.
 */
export function reconcileRecommendation(proposed: HiringRecommendation, policy: HiringRecommendation): HiringRecommendation {
  const rank: Record<HiringRecommendation, number> = { DO_NOT_ADVANCE: 0, HOLD: 1, ADVANCE_TO_FINAL: 2 };
  if (rank[proposed] - rank[policy] > 1) return policy;
  if (policy === HiringRecommendation.DO_NOT_ADVANCE && proposed === HiringRecommendation.ADVANCE_TO_FINAL) return policy;
  return proposed;
}

// ---------------------------------------------------------------------------
// Highlight verification
// ---------------------------------------------------------------------------

export function normaliseText(s: string): string {
  return s
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Strips surrounding quotes / ellipses a model may add around a verbatim excerpt. */
export function cleanQuote(q: string): string {
  return q
    .trim()
    .replace(/^["'“‘]+|["'”’]+$/g, '')
    .replace(/^(\.\.\.|…)\s*|\s*(\.\.\.|…)$/g, '')
    .trim();
}

/** Returns the turn of the first CANDIDATE line containing `quote` verbatim (whitespace-insensitive), or null. */
export function locateQuote(quote: string, transcript: TranscriptLineDTO[]): { turn: number } | null {
  const needle = normaliseText(cleanQuote(quote));
  if (needle.length < 12) return null;
  const line = transcript.find((l) => l.role === 'CANDIDATE' && normaliseText(l.content).includes(needle));
  return line ? { turn: line.turn } : null;
}

/** Deterministic verbatim excerpt: the leading sentences of `content`, capped near `maxLen`, on a sentence boundary. */
export function excerpt(content: string, maxLen = 220): string {
  const text = content.replace(/\s+/g, ' ').trim();
  if (text.length <= maxLen) return text;
  const sentences = text.match(/[^.!?]+[.!?]+(\s|$)/g) ?? [];
  let out = '';
  for (const s of sentences) {
    if ((out + s).trim().length > maxLen) break;
    out += s;
  }
  out = out.trim();
  if (out.length >= 40) return out;
  // no usable sentence boundary - cut on a word boundary (still a verbatim substring)
  const cut = text.slice(0, maxLen);
  return cut.slice(0, Math.max(cut.lastIndexOf(' '), 40)).trim();
}

/**
 * Deterministic highlight picks: interview-cited evidence quotes that verify against the transcript first,
 * then the most substantive candidate answers (one per turn). Every quote is a verbatim transcript excerpt.
 */
export function pickHighlightQuotes(
  transcript: TranscriptLineDTO[],
  sessionEvidence: Array<{ dimension: string; quote: string }>,
  max = 5,
  exclude: string[] = [],
): Array<{ quote: string; turn: number; dimension: string | null }> {
  const out: Array<{ quote: string; turn: number; dimension: string | null }> = [];
  const usedTurns = new Set<number>();
  const seen = new Set(exclude.map(normaliseText));
  const push = (quote: string, turn: number, dimension: string | null) => {
    const key = normaliseText(quote);
    if (out.length >= max || usedTurns.has(turn) || seen.has(key)) return;
    out.push({ quote, turn, dimension });
    usedTurns.add(turn);
    seen.add(key);
  };
  for (const ev of sessionEvidence) {
    const q = excerpt(cleanQuote(ev.quote));
    const hit = locateQuote(q, transcript);
    if (hit) push(q, hit.turn, ev.dimension);
  }
  const answers = transcript
    .filter((l) => l.role === 'CANDIDATE' && l.content.trim().length >= 40)
    .sort((a, b) => b.content.length - a.content.length || a.turn - b.turn);
  for (const a of answers) push(excerpt(a.content), a.turn, null);
  return out.sort((a, b) => a.turn - b.turn);
}
