/**
 * Pure PII scrubbing helpers for candidate erasure (docs/CONTRACTS.md section 13.3).
 *
 * Erasure knows the candidate's identifiers from the SourcedCandidate row (name, email, phone, links, external id,
 * every email / URL / phone found in the raw profile). Two scrub levels:
 *   - `exact`: replaces those identifiers wherever they occur (used on shared log tables: agent runs, audit log,
 *     outbox, dead letters, batch stats - rows that may mention several people);
 *   - `linked`: additionally replaces each name part (first / last name, word-bounded) and blanks free-text
 *     quote fields. Used only on rows that belong to the erased candidate (their matches, threads, sessions, reports).
 */
import type { SourcedCandidate } from '../contracts';

export const ERASED = '[erased]';
export const ERASED_NAME = 'Erased candidate';

/** Free-text fields that quote the candidate verbatim: blanked (not just scrubbed) in candidate-linked rows. */
const QUOTE_KEYS = new Set(['quote', 'quotes', 'excerpt', 'snippet', 'answer', 'answerText', 'transcript', 'highlight', 'highlights']);
/** Keys that hold contact data: always blanked when they carry a string. */
const CONTACT_KEYS = new Set([
  'email',
  'phone',
  'phoneNumber',
  'mobile',
  'address',
  'profileUrl',
  'photoUrl',
  'avatarUrl',
  'linkedin',
  'linkedinUrl',
  'github',
  'githubUrl',
  'website',
  'websiteUrl',
  'sourceUrl',
  'fullName',
  'candidateName',
  'candidateEmail',
]);

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const URL_RE = /\bhttps?:\/\/[^\s"'<>]+/gi;

export interface PiiNeedles {
  /** Identifiers replaced everywhere (case-insensitive literal match). Longest first. */
  exact: string[];
  /** Name parts replaced (word-bounded) only in candidate-linked rows. */
  nameParts: string[];
}

export type ScrubLevel = 'exact' | 'linked';

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function collectStrings(v: unknown, out: string[], depth = 0): void {
  if (depth > 12 || v === null || v === undefined) return;
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) collectStrings(x, out, depth + 1);
  else if (typeof v === 'object' && !(v instanceof Date)) for (const x of Object.values(v as Record<string, unknown>)) collectStrings(x, out, depth + 1);
}

function contactValues(v: unknown, out: string[], depth = 0): void {
  if (depth > 12 || !v || typeof v !== 'object') return;
  if (Array.isArray(v)) {
    for (const x of v) contactValues(x, out, depth + 1);
    return;
  }
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if ((CONTACT_KEYS.has(k) || k === 'firstName' || k === 'lastName') && typeof x === 'string') out.push(x);
    else contactValues(x, out, depth + 1);
  }
}

/** Builds the needle set for one candidate row. */
export function needlesFor(c: Pick<SourcedCandidate, 'fullName' | 'email' | 'profileUrl' | 'externalId' | 'rawProfile' | 'provenance'>): PiiNeedles {
  const exact = new Set<string>();
  const add = (s: string | null | undefined, min = 3) => {
    const t = s?.trim();
    if (t && t.length >= min) exact.add(t);
  };
  add(c.fullName);
  add(c.email);
  add(c.profileUrl);
  add(c.externalId, 6);

  const strings: string[] = [];
  collectStrings(c.rawProfile, strings);
  for (const s of strings) {
    for (const m of s.matchAll(EMAIL_RE)) add(m[0]);
    for (const m of s.matchAll(URL_RE)) add(m[0]);
  }
  const contacts: string[] = [];
  contactValues(c.rawProfile, contacts);
  contactValues(c.provenance, contacts);
  for (const s of contacts) add(s);

  const nameParts = new Set<string>();
  const nameLike = contacts.filter((s) => !s.includes('@') && !s.includes('/') && !/\d/.test(s) && s.length <= 80);
  for (const n of [c.fullName, ...nameLike]) {
    for (const part of (n ?? '').split(/[\s,]+/)) {
      const p = part.replace(/[^\p{L}'-]/gu, '');
      if (p.length >= 2) nameParts.add(p);
    }
  }
  return {
    exact: [...exact].sort((a, b) => b.length - a.length),
    nameParts: [...nameParts].sort((a, b) => b.length - a.length),
  };
}

/** All search strings for a needle set (used to pre-filter rows in SQL). */
export function searchTerms(needles: PiiNeedles): string[] {
  return needles.exact;
}

export function scrubText(text: string, needles: PiiNeedles, level: ScrubLevel): string {
  let out = text;
  for (const n of needles.exact) out = out.replace(new RegExp(escapeRe(n), 'gi'), ERASED);
  if (level === 'linked') {
    for (const p of needles.nameParts) out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(p)}(?![\\p{L}\\p{N}])`, 'giu'), ERASED);
  }
  return out;
}

/** Deep-scrubs a JSON-ish value; returns a new value (inputs are not mutated). */
export function scrubJson<T>(value: T, needles: PiiNeedles, level: ScrubLevel, depth = 0): T {
  if (value === null || value === undefined || depth > 40) return value;
  if (typeof value === 'string') return scrubText(value, needles, level) as T;
  if (value instanceof Date) return value;
  if (Array.isArray(value)) return value.map((v) => scrubJson(v, needles, level, depth + 1)) as T;
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v === 'string' && (CONTACT_KEYS.has(k) || (level === 'linked' && QUOTE_KEYS.has(k)))) out[k] = ERASED;
      else if (level === 'linked' && QUOTE_KEYS.has(k) && Array.isArray(v)) out[k] = [];
      else out[k] = scrubJson(v, needles, level, depth + 1);
    }
    return out as T;
  }
  return value;
}

/** true when `value` (deep) contains any exact needle (case-insensitive). */
export function containsPii(value: unknown, needles: PiiNeedles): boolean {
  if (needles.exact.length === 0 || value === null || value === undefined) return false;
  const text = (typeof value === 'string' ? value : JSON.stringify(value)).toLowerCase();
  return needles.exact.some((n) => text.includes(n.toLowerCase()) || text.includes(JSON.stringify(n).slice(1, -1).toLowerCase()));
}
