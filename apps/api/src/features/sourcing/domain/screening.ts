/**
 * Light screening rules applied right after discovery (the deep, PII-redacted evaluation is matching's job):
 *  - identity dedupe (normalized email, else profile URL, else source:externalId) -> sha256 dedupeKey
 *  - drop obvious non-fits: fewer than half of the must-have skills present, or far below the experience floor
 */
import { sha256 } from '@platform/shared';
import type { SourcingJobCriteria } from './job-criteria';
import { scoreKeywords, searchableText } from './skills';
import type { ProvenanceDiscovery, RawProfile, SourcedProvenance } from './types';

export function normalizeUrl(url: string): string {
  return url
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '');
}

export function dedupeKeyFor(p: Pick<RawProfile, 'email' | 'profileUrl' | 'source' | 'externalId'>): string {
  if (p.email && p.email.includes('@')) return sha256(`email:${p.email.trim().toLowerCase()}`);
  if (p.profileUrl) return sha256(`url:${normalizeUrl(p.profileUrl)}`);
  return sha256(`ext:${p.source}:${p.externalId}`);
}

export function profileText(p: RawProfile): string {
  const raw = p.raw as Record<string, unknown>;
  const history = Array.isArray(raw.experience)
    ? (raw.experience as Array<{ title?: string; achievements?: string[] }>).map((e) => `${e.title ?? ''} ${(e.achievements ?? []).join(' ')}`)
    : [];
  return searchableText([p.headline, p.summary, ...history, ...p.skills]);
}

export type ScreenDecision =
  | { keep: true; confidence: number; mustHits: string[]; niceHits: string[] }
  | { keep: false; reason: 'LOW_MUST_HAVE_OVERLAP' | 'INSUFFICIENT_EXPERIENCE'; confidence: number };

export function screenProfile(p: RawProfile, job: SourcingJobCriteria): ScreenDecision {
  const text = profileText(p);
  const must = scoreKeywords(job.mustHaveSkills, p.skills, text);
  const nice = scoreKeywords(job.niceToHaveSkills, p.skills, text);
  const confidence = Math.round((0.75 * must.score + 0.25 * nice.score) * 1000) / 1000;

  const mustHitCount = must.skillHits.length + must.textHits.length;
  if (job.mustHaveSkills.length > 0 && mustHitCount < Math.ceil(job.mustHaveSkills.length / 2)) {
    return { keep: false, reason: 'LOW_MUST_HAVE_OVERLAP', confidence };
  }
  if (job.minYearsExperience && p.yearsExperience != null && p.yearsExperience < job.minYearsExperience * 0.5) {
    return { keep: false, reason: 'INSUFFICIENT_EXPERIENCE', confidence };
  }
  return { keep: true, confidence, mustHits: [...must.skillHits, ...must.textHits], niceHits: [...nice.skillHits, ...nice.textHits] };
}

/** Merges two channel views of the same person (first non-empty wins; skills unioned). */
export function mergeProfiles(a: RawProfile, b: RawProfile): RawProfile {
  return {
    ...a,
    headline: a.headline || b.headline,
    location: a.location || b.location,
    email: a.email || b.email,
    phone: a.phone || b.phone,
    profileUrl: a.profileUrl || b.profileUrl,
    yearsExperience: a.yearsExperience ?? b.yearsExperience,
    summary: a.summary || b.summary,
    skills: [...new Set([...a.skills, ...b.skills])],
    raw: { ...b.raw, ...a.raw },
    relevance: Math.max(a.relevance, b.relevance),
  };
}

export function newProvenance(d: ProvenanceDiscovery, confidence: number, seenOn: string[]): SourcedProvenance {
  return {
    adapter: d.adapter,
    source: d.source,
    query: d.query,
    sourceUrl: d.sourceUrl,
    fetchedAt: d.fetchedAt,
    batchId: d.batchId,
    trigger: d.trigger,
    confidence,
    matchedJobIds: [d.jobId],
    seenOn: [...new Set(seenOn)],
    discoveries: [d],
  };
}

export function readProvenance(value: unknown): SourcedProvenance | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Partial<SourcedProvenance>;
  return {
    adapter: v.adapter ?? 'unknown',
    source: v.source ?? 'unknown',
    query: v.query ?? '',
    sourceUrl: v.sourceUrl ?? null,
    fetchedAt: v.fetchedAt ?? new Date(0).toISOString(),
    batchId: v.batchId ?? '',
    trigger: v.trigger ?? 'MANUAL',
    confidence: v.confidence ?? 0,
    matchedJobIds: Array.isArray(v.matchedJobIds) ? v.matchedJobIds : [],
    seenOn: Array.isArray(v.seenOn) ? v.seenOn : [],
    discoveries: Array.isArray(v.discoveries) ? v.discoveries : [],
  };
}

export function appendDiscovery(p: SourcedProvenance, d: ProvenanceDiscovery, seenOn: string[], confidence: number): SourcedProvenance {
  return {
    ...p,
    confidence: Math.max(p.confidence, confidence),
    matchedJobIds: [...new Set([...p.matchedJobIds, d.jobId])],
    seenOn: [...new Set([...p.seenOn, ...seenOn])],
    discoveries: [...p.discoveries, d],
  };
}
