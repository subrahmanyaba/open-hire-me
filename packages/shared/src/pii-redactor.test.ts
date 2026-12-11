import { describe, expect, it } from 'vitest';
import { PIIRedactor } from './pii-redactor';

const redactor = new PIIRedactor();

describe('PIIRedactor', () => {
  it('redacts emails, phones and urls', () => {
    const { text, redactions } = redactor.redact(
      'Reach me at jane.doe@example.com or +1 (415) 555-0132, site https://janedoe.dev/blog',
    );
    expect(text).not.toMatch(/example\.com|555|janedoe/);
    expect(text).toContain('[REDACTED_EMAIL]');
    expect(text).toContain('[REDACTED_PHONE]');
    expect(text).toContain('[REDACTED_URL]');
    expect(redactions.map((r) => r.type).sort()).toEqual(['EMAIL', 'PHONE', 'URL']);
    expect(redactions.every((r) => r.valueHash.length === 16)).toBe(true);
  });

  it('redacts photo urls distinctly from plain urls', () => {
    const { text } = redactor.redact('Photo: https://cdn.site.io/avatars/123.jpg and https://github.com/jd');
    expect(text).toContain('[REDACTED_PHOTO_URL]');
    expect(text).toContain('[REDACTED_URL]');
  });

  it('redacts provided names (full and parts), case-insensitively', () => {
    const { text, redactions } = redactor.redact('Priya Sharma led the team. sharma shipped it; Priya mentored.', {
      names: ['Priya Sharma'],
    });
    expect(text).toBe('[REDACTED_NAME] led the team. [REDACTED_NAME] shipped it; [REDACTED_NAME] mentored.');
    expect(redactions.filter((r) => r.type === 'NAME')).toHaveLength(3);
  });

  it('redacts gender pronouns/honorifics, age and date of birth', () => {
    const { text } = redactor.redact('Mr. Smith is 42 years old, DOB: 1982-03-04. He says his team loves her work.', {
      names: ['Smith'],
    });
    expect(text).not.toMatch(/\b(He|his|her|Mr)\b/);
    expect(text).toContain('[REDACTED_AGE]');
    expect(text).toContain('[REDACTED_DOB]');
    expect(text).toContain('[REDACTED_PRONOUN]');
    expect(text).not.toContain('42');
    expect(text).not.toContain('1982');
  });

  it('redacts street addresses', () => {
    const { text } = redactor.redact('Lives at 221 Baker Street, London.');
    expect(text).toContain('[REDACTED_ADDRESS]');
    expect(text).not.toContain('Baker');
  });

  it('keeps job-relevant content intact (years of experience, date ranges, tech)', () => {
    const input = 'Senior engineer with 8 years of experience in TypeScript, Node.js and C++ (2016-2024).';
    expect(redactor.redact(input).text).toBe(input);
  });

  it('is deterministic', () => {
    const input = 'Call 415-555-0199 or mail a@b.io';
    expect(redactor.redact(input)).toEqual(redactor.redact(input));
  });

  it('honours skip and custom patterns', () => {
    const custom = new PIIRedactor({ extraPatterns: [{ type: 'CUSTOM', pattern: /SSN-\d+/ }] });
    const r = custom.redact('mail a@b.io SSN-1234', { skip: ['EMAIL'] });
    expect(r.text).toBe('mail a@b.io [REDACTED_CUSTOM]');
  });

  it('deep-redacts objects and drops keys', () => {
    const { value, redactions } = redactor.redactObject(
      { name: 'Ana Lima', email: 'ana@x.io', summary: 'Ana built APIs', skills: ['Go', 'reach ana@x.io'] },
      { names: ['Ana Lima'], dropKeys: ['email', 'name'] },
    );
    expect(value).toEqual({ summary: '[REDACTED_NAME] built APIs', skills: ['Go', 'reach [REDACTED_EMAIL]'] });
    expect(redactions.length).toBeGreaterThanOrEqual(4);
  });
});
