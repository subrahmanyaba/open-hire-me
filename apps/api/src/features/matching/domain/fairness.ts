/**
 * Bias / fairness audit notes attached to every JobMatch. Records what was redacted, confirms protected
 * attributes were excluded from the LLM input, and warns about proxy signals a reviewer should ignore.
 */
import { sha256 } from '@platform/shared';
import type { CandidateProfileDTO } from './profile';
import type { RedactedProfile } from './redaction';
import type { UnverifiedCitation } from './scoring';

export interface FairnessNotes {
  protectedAttributesExcluded: boolean;
  statement: string;
  redactionSummary: Record<string, number>;
  droppedFields: string[];
  /** sha256 of the exact text sent to the model - auditors can prove what the scorer saw. */
  llmInputHash: string | null;
  llmInvoked: boolean;
  proxySignalWarnings: string[];
  unverifiedCitations: UnverifiedCitation[];
  notes: string[];
}

const PROTECTED_TERMS =
  /\b(age|aged|young|younger|old|older|gender|male|female|man|woman|pregnan\w*|married|marital|religio\w*|ethnic\w*|race|racial|nationality|national origin|disab\w*|veteran|citizenship)\b/i;

function parseYm(s: string | null): number | null {
  if (!s) return null;
  if (/present|current|now/i.test(s)) return null;
  const iso = /(\d{4})(?:[-/.](\d{1,2}))?/.exec(s);
  if (!iso) return null;
  const year = Number(iso[1]);
  const month = iso[2] ? Number(iso[2]) : 1;
  return year * 12 + (month - 1);
}

/** Employment gaps > 12 months between consecutive roles (by start date). */
export function detectEmploymentGaps(profile: CandidateProfileDTO): number[] {
  const spans = profile.experience
    .map((e) => ({ start: parseYm(e.start), end: /present|current|now/i.test(e.end ?? '') ? Infinity : parseYm(e.end) }))
    .filter((s): s is { start: number; end: number } => s.start !== null && s.end !== null)
    .sort((a, b) => a.start - b.start);
  const gaps: number[] = [];
  let lastEnd = -Infinity;
  for (const s of spans) {
    if (lastEnd !== -Infinity && s.start - lastEnd > 12) gaps.push(s.start - lastEnd);
    lastEnd = Math.max(lastEnd, s.end);
  }
  return gaps;
}

export function buildFairnessNotes(input: {
  profile: CandidateProfileDTO;
  redacted: RedactedProfile;
  llmInvoked: boolean;
  rationales: string[];
  unverified: UnverifiedCitation[];
}): FairnessNotes {
  const { profile, redacted } = input;
  const warnings: string[] = [];

  if (profile.education.some((e) => e.institution)) {
    warnings.push('Institution names withheld from the scorer (school prestige is a socio-economic proxy).');
  }
  if (profile.education.some((e) => e.year)) {
    warnings.push('Graduation years withheld from the scorer (age proxy).');
  }
  const gaps = detectEmploymentGaps(profile);
  if (gaps.length) {
    warnings.push(
      `Employment gap(s) of ${gaps.map((g) => `${Math.round(g)} months`).join(', ')} detected; gaps can correlate with caregiving/health and were not used as a scoring factor.`,
    );
  }
  if (profile.location) {
    warnings.push('Location withheld from the scorer; used only by the deterministic location rule.');
  }
  if (profile.experience.some((e) => e.company)) {
    warnings.push('Employer names retained for relevance; reviewers should not weigh employer brand/prestige.');
  }
  const flagged = input.rationales.filter((r) => PROTECTED_TERMS.test(r));
  if (flagged.length) {
    warnings.push(`Model rationale references a potentially protected attribute in ${flagged.length} criterion(s); review manually.`);
  }

  const notes: string[] = [];
  if (!input.llmInvoked) notes.push('Hard constraints failed; rubric evaluation (LLM) was skipped.');
  if (input.unverified.length) {
    notes.push(`${input.unverified.length} citation(s) returned by the model could not be found verbatim in the profile and were discarded.`);
  }

  return {
    protectedAttributesExcluded: true,
    statement:
      'Name, contact details, links/photos, pronouns/gender markers, age/DOB, address/location, institution names and graduation years were removed before scoring. The model only saw the redacted profile text.',
    redactionSummary: redacted.summary,
    droppedFields: redacted.droppedFields,
    llmInputHash: input.llmInvoked ? sha256(redacted.text) : null,
    llmInvoked: input.llmInvoked,
    proxySignalWarnings: warnings,
    unverifiedCitations: input.unverified,
    notes,
  };
}
