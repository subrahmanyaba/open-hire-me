/**
 * Blind-profile construction. Runs BEFORE any scoring / LLM call:
 *  1. Drop identity & protected fields outright (name, email, phone, links/photo, location, pronouns, age/DOB).
 *  2. Drop prestige / age proxies (institution names, graduation years).
 *  3. Render the remaining job-relevant fields to text and run the shared PIIRedactor over it
 *     (catches names, emails, phones, URLs, pronouns, ages, addresses embedded in free text).
 *  4. Assert the result contains none of the known identifiers (defence in depth).
 * The rendered `text` is the ONLY candidate content the LLM sees, and evidence quotes are verified against it.
 */
import { PIIRedactor, sha256, type Redaction, type RedactionType } from '@platform/shared';
import type { CandidateProfileDTO } from './profile';

export const DROPPED_FIELDS = [
  'fullName',
  'email',
  'phone',
  'links',
  'photoUrl',
  'location',
  'pronouns',
  'gender',
  'age',
  'dateOfBirth',
  'education.institution',
  'education.year',
] as const;

export interface RedactedProfile {
  /** Exactly what the scorer saw. */
  text: string;
  fields: {
    headline: string | null;
    summary: string | null;
    yearsExperience: number | null;
    skills: string[];
    experience: Array<{ title: string | null; company: string | null; period: string | null; details: string[] }>;
    education: Array<{ degree: string | null; field: string | null }>;
  };
  redactions: Array<{ type: RedactionType; valueHash: string }>;
  droppedFields: string[];
  summary: Record<string, number>;
}

const redactor = new PIIRedactor();

function line(label: string, value: string | number | null | undefined): string | null {
  if (value === null || value === undefined || value === '') return null;
  return `${label}: ${value}`;
}

export function renderProfileText(fields: RedactedProfile['fields']): string {
  const out: string[] = [];
  const push = (l: string | null) => l && out.push(l);
  push(line('Headline', fields.headline));
  push(line('Years of experience', fields.yearsExperience));
  push(line('Skills', fields.skills.join(', ')));
  push(line('Summary', fields.summary));
  if (fields.experience.length) {
    out.push('Experience:');
    for (const e of fields.experience) {
      const head = [e.title, e.company ? `at ${e.company}` : null].filter(Boolean).join(' ');
      out.push(`- ${head || 'Role'}${e.period ? ` (${e.period})` : ''}`);
      for (const d of e.details) out.push(`  * ${d}`);
    }
  }
  if (fields.education.length) {
    out.push('Education:');
    for (const ed of fields.education) {
      out.push(`- ${[ed.degree, ed.field].filter(Boolean).join(', ') || 'Degree'}`);
    }
  }
  return out.join('\n');
}

export function redactProfile(profile: CandidateProfileDTO): RedactedProfile {
  const fields: RedactedProfile['fields'] = {
    headline: profile.headline,
    summary: profile.summary,
    yearsExperience: profile.yearsExperience,
    skills: profile.skills,
    experience: profile.experience.map((e) => ({
      title: e.title,
      company: e.company,
      period: e.start || e.end ? `${e.start ?? '?'} - ${e.end ?? '?'}` : null,
      details: [e.description, ...e.highlights].filter((d): d is string => !!d),
    })),
    education: profile.education.map((e) => ({ degree: e.degree, field: e.field })),
  };

  const names = profile.fullName ? [profile.fullName] : [];
  const rendered = renderProfileText(fields);
  const result = redactor.redact(rendered, { names });

  // Dropped structured fields count as redactions too (hash only, never the value).
  const dropped: Redaction[] = [];
  const dropIf = (type: RedactionType, field: string, value: string | null | undefined) => {
    if (value) dropped.push({ type, placeholder: `[DROPPED_${field}]`, valueHash: sha256(value).slice(0, 16) });
  };
  dropIf('NAME', 'fullName', profile.fullName);
  dropIf('EMAIL', 'email', profile.email);
  for (const l of profile.links) dropIf('URL', 'links', l);
  dropIf('ADDRESS', 'location', profile.location);
  for (const ed of profile.education) {
    dropIf('CUSTOM', 'education.institution', ed.institution);
    dropIf('AGE', 'education.year', ed.year);
  }

  const all = [...dropped, ...result.redactions];
  const summary: Record<string, number> = {};
  for (const r of all) summary[r.type] = (summary[r.type] ?? 0) + 1;

  const redacted: RedactedProfile = {
    text: result.text,
    fields: { ...fields, ...redactFields(fields, names) },
    redactions: all.map((r) => ({ type: r.type, valueHash: r.valueHash })),
    droppedFields: [...DROPPED_FIELDS],
    summary,
  };
  assertBlind(redacted.text, profile);
  return redacted;
}

/** Redacts the structured copy too, so the API never re-exposes PII via `fields`. */
function redactFields(fields: RedactedProfile['fields'], names: string[]): RedactedProfile['fields'] {
  return redactor.redactObject(fields, { names }).value;
}

export class PIILeakError extends Error {
  constructor(what: string) {
    super(`PII leak detected in redacted profile: ${what}`);
  }
}

/** Throws if any known identifier survived redaction. */
export function assertBlind(text: string, profile: Pick<CandidateProfileDTO, 'fullName' | 'email' | 'links'>): void {
  const lower = text.toLowerCase();
  if (profile.email && lower.includes(profile.email.toLowerCase())) throw new PIILeakError('email');
  for (const part of profile.fullName.split(/\s+/).filter((p) => p.replace(/\W/g, '').length >= 2)) {
    if (new RegExp(`(?<![\\w])${part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w])`, 'i').test(text)) {
      throw new PIILeakError('name');
    }
  }
  for (const l of profile.links) if (l && lower.includes(l.toLowerCase())) throw new PIILeakError('link');
}
