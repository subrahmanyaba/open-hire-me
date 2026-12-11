import { sha256 } from './ids';

export type RedactionType =
  | 'EMAIL'
  | 'PHONE'
  | 'URL'
  | 'PHOTO_URL'
  | 'NAME'
  | 'PRONOUN'
  | 'AGE'
  | 'DOB'
  | 'ADDRESS'
  | 'CUSTOM';

export interface Redaction {
  type: RedactionType;
  placeholder: string;
  /** sha256 of the original value (first 16 hex chars) - lets auditors correlate without exposing PII. */
  valueHash: string;
}

export interface RedactionResult {
  text: string;
  redactions: Redaction[];
}

export interface RedactOptions {
  /** Literal names (full names and/or parts) to scrub, case-insensitive, whole-word. */
  names?: readonly string[];
  /** Disable specific categories. */
  skip?: readonly RedactionType[];
}

export interface CustomPattern {
  type: RedactionType;
  pattern: RegExp;
}

export interface PIIRedactorOptions {
  extraPatterns?: readonly CustomPattern[];
  /** Placeholder formatter, default `[REDACTED_<TYPE>]`. */
  placeholder?: (type: RedactionType) => string;
}

const IMAGE_EXT = '(?:png|jpe?g|gif|webp|bmp|svg|heic|avif)';

/** Ordered: more specific patterns run first so they win over generic ones. */
const BUILTIN_PATTERNS: ReadonlyArray<{ type: RedactionType; pattern: RegExp }> = [
  { type: 'EMAIL', pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
  {
    type: 'PHOTO_URL',
    pattern: new RegExp(
      `\\b(?:https?:\\/\\/|www\\.)[^\\s<>"')]*?(?:\\.${IMAGE_EXT}\\b|\\/(?:photos?|avatars?|profile[-_]?(?:pic|picture|image|photo)s?|headshots?|images?)\\/)[^\\s<>"')]*`,
      'gi',
    ),
  },
  { type: 'URL', pattern: /\b(?:https?:\/\/|www\.)[^\s<>"')]+/gi },
  {
    type: 'URL',
    pattern: /\b(?:linkedin\.com|github\.com|gitlab\.com|twitter\.com|x\.com|facebook\.com|instagram\.com)\/[^\s<>"')]+/gi,
  },
  {
    type: 'DOB',
    pattern:
      /\b(?:d\.?o\.?b\.?|date of birth|birth ?date|born(?: on| in)?)\s*[:\-]?\s*(?:\d{1,4}[\/.\-]\d{1,2}[\/.\-]\d{1,4}|(?:\d{1,2}\s+)?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?(?:\s+\d{1,2})?,?\s+\d{4}|\d{4})\b/gi,
  },
  {
    type: 'AGE',
    pattern:
      /\b(?:age[d]?\s*[:\-]?\s*\d{1,3}|\d{1,3}\s*(?:-|\s)?(?:years?|yrs?|y\/o)[\s-]*old|\d{1,3}\s*y\/o)\b/gi,
  },
  {
    type: 'ADDRESS',
    pattern:
      /\b\d{1,6}\s+(?:[A-Z][A-Za-z0-9.'-]*\s+){1,4}(?:street|st|avenue|ave|road|rd|boulevard|blvd|lane|ln|drive|dr|court|ct|way|place|pl|terrace|parkway|pkwy|highway|hwy)\b\.?(?:,?\s*(?:apt|suite|unit|#)\s*[\w-]+)?/gi,
  },
  {
    type: 'PHONE',
    pattern: /(?:(?<![\w+])\+\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)[\s.-]?|(?<![\w-])\d{3}[\s.-])\d{3,4}[\s.-]\d{3,4}\b/g,
  },
  { type: 'PHONE', pattern: /(?<![\w+])\+\d{1,3}(?:[\s.-]?\d{2,5}){2,5}\b/g },
  {
    type: 'PRONOUN',
    pattern: /\b(?:he|she|him|her|his|hers|himself|herself|mr|mrs|ms|miss|male|female|man|woman)\b\.?/gi,
  },
];

const CONTAINER_TYPES = new Set<RedactionType>(['EMAIL', 'PHOTO_URL', 'URL']);

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Strips personally identifying and bias-inducing attributes from free text so that downstream
 * scoring is blind. Deterministic and side-effect free.
 */
export class PIIRedactor {
  private readonly extra: readonly CustomPattern[];
  private readonly placeholderFor: (type: RedactionType) => string;

  constructor(options: PIIRedactorOptions = {}) {
    this.extra = options.extraPatterns ?? [];
    this.placeholderFor = options.placeholder ?? ((type) => `[REDACTED_${type}]`);
  }

  redact(input: string, options: RedactOptions = {}): RedactionResult {
    const skip = new Set(options.skip ?? []);
    const redactions: Redaction[] = [];
    let text = input;

    const apply = (type: RedactionType, pattern: RegExp) => {
      if (skip.has(type)) return;
      const placeholder = this.placeholderFor(type);
      text = text.replace(pattern, (match) => {
        if (match.startsWith('[REDACTED_')) return match;
        redactions.push({ type, placeholder, valueHash: sha256(match).slice(0, 16) });
        return placeholder;
      });
    };

    // Containers first (emails/URLs may embed names), then names, then everything else.
    const containers = BUILTIN_PATTERNS.filter((p) => CONTAINER_TYPES.has(p.type));
    const rest = BUILTIN_PATTERNS.filter((p) => !CONTAINER_TYPES.has(p.type));
    for (const { type, pattern } of containers) apply(type, new RegExp(pattern.source, pattern.flags));

    const names = expandNames(options.names ?? []);
    if (names.length > 0) {
      const alternation = names.map(escapeRegExp).join('|');
      apply('NAME', new RegExp(`(?<![\\w@.])(?:${alternation})(?![\\w])`, 'gi'));
    }

    for (const { type, pattern } of rest) apply(type, new RegExp(pattern.source, pattern.flags));
    for (const { type, pattern } of this.extra) {
      const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
      apply(type, new RegExp(pattern.source, flags));
    }

    return { text, redactions };
  }

  /**
   * Deep-redacts every string inside a JSON-like value. Keys listed in `dropKeys` are removed
   * entirely (e.g. 'email', 'photoUrl'). Returns the redacted clone plus all redactions.
   */
  redactObject<T>(
    value: T,
    options: RedactOptions & { dropKeys?: readonly string[] } = {},
  ): { value: T; redactions: Redaction[] } {
    const drop = new Set((options.dropKeys ?? []).map((k) => k.toLowerCase()));
    const redactions: Redaction[] = [];
    const walk = (v: unknown): unknown => {
      if (typeof v === 'string') {
        const r = this.redact(v, options);
        redactions.push(...r.redactions);
        return r.text;
      }
      if (Array.isArray(v)) return v.map(walk);
      if (v && typeof v === 'object' && !(v instanceof Date)) {
        const out: Record<string, unknown> = {};
        for (const [k, inner] of Object.entries(v as Record<string, unknown>)) {
          if (drop.has(k.toLowerCase())) {
            redactions.push({ type: 'CUSTOM', placeholder: `[DROPPED_${k}]`, valueHash: sha256(String(inner)).slice(0, 16) });
            continue;
          }
          out[k] = walk(inner);
        }
        return out;
      }
      return v;
    };
    return { value: walk(value) as T, redactions };
  }
}

/** 'Ada Lovelace' -> ['Ada Lovelace', 'Lovelace', 'Ada'] (longest first, parts >= 2 chars). */
function expandNames(names: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of names) {
    const name = raw.trim();
    if (!name) continue;
    out.add(name);
    for (const part of name.split(/\s+/)) if (part.replace(/\W/g, '').length >= 2) out.add(part);
  }
  return [...out].sort((a, b) => b.length - a.length);
}

/** Convenience singleton. */
export const piiRedactor = new PIIRedactor();
