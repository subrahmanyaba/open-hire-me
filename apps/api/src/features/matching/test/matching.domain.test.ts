import { describe, expect, it } from 'vitest';
import { mockEvaluateCandidate } from '../agent/mock-handler';
import { buildUserMessage } from '../agent/rubric-tool';
import { evaluateConstraints, hasSkill } from '../domain/constraints';
import { DEFAULT_RUBRIC, toJobCriteria } from '../domain/job-criteria';
import { toCandidateProfile } from '../domain/profile';
import { redactProfile } from '../domain/redaction';
import {
  BORDERLINE_THRESHOLD,
  overallScore,
  quoteOccursIn,
  STRONG_THRESHOLD,
  verdictFor,
  verifyEvidence,
} from '../domain/scoring';
import { makeCandidate, makeJob } from './fixtures';

describe('verdict thresholds', () => {
  it('maps overall score to verdicts and forces REJECT on hard-constraint failure', () => {
    expect(verdictFor(STRONG_THRESHOLD, true)).toBe('STRONG_MATCH');
    expect(verdictFor(95, true)).toBe('STRONG_MATCH');
    expect(verdictFor(STRONG_THRESHOLD - 0.1, true)).toBe('BORDERLINE');
    expect(verdictFor(BORDERLINE_THRESHOLD, true)).toBe('BORDERLINE');
    expect(verdictFor(BORDERLINE_THRESHOLD - 0.1, true)).toBe('REJECT');
    expect(verdictFor(99, false)).toBe('REJECT');
  });

  it('blends rubric, similarity and must-have coverage (0.6 / 0.25 / 0.15)', () => {
    expect(overallScore({ rubric: 1, cosine: 1, coverage: 1 })).toBe(100);
    expect(overallScore({ rubric: 0, cosine: 0, coverage: 0 })).toBe(0);
    expect(overallScore({ rubric: 1, cosine: 0, coverage: 0 })).toBe(60);
    expect(overallScore({ rubric: 0, cosine: 0.55, coverage: 1 })).toBe(40);
  });
});

describe('evidence verification', () => {
  const text = 'Headline: Backend Engineer\n  * Led migration to   PostgreSQL, reducing latency by 40%.';

  it('accepts verbatim quotes (whitespace/case-insensitive, quotes stripped) and rejects others', () => {
    expect(quoteOccursIn('led migration to PostgreSQL', text)).toBe(true);
    expect(quoteOccursIn('"reducing latency by 40%."', text)).toBe(true);
    expect(quoteOccursIn('reducing latency by 50%', text)).toBe(false);
    expect(quoteOccursIn('ab', text)).toBe(false);
  });

  it('caps a high score without any verified evidence', () => {
    const { scores, evidence, unverified } = verifyEvidence(
      DEFAULT_RUBRIC.slice(0, 2),
      [
        { key: 'technical_skills', score: 4, rationale: 'r', evidence: ['Led migration to PostgreSQL'] },
        { key: 'relevant_experience', score: 5, rationale: 'r', evidence: ['made up'] },
      ],
      text,
    );
    expect(evidence).toHaveLength(1);
    expect(unverified).toHaveLength(1);
    expect(scores.map((s) => s.score)).toEqual([4, 2]);
  });
});

describe('redaction', () => {
  it('produces a blind profile text without identifiers', () => {
    const profile = toCandidateProfile(makeCandidate());
    const r = redactProfile(profile);
    expect(r.text).not.toMatch(/Ada|Lovelace|example\.com|github|Imperial|2014|Berlin/);
    expect(r.text).toContain('[REDACTED_PHONE]');
    expect(r.text).toContain('[REDACTED_AGE]');
    expect(r.text).toContain('Computer Science');
    expect(JSON.stringify(r.fields)).not.toContain('Lovelace');
  });

  it('parses unexpected rawProfile shapes leniently', () => {
    const c = makeCandidate({ rawProfile: { experience: 'not-an-array', skills: [{ name: 'Go' }], education: [42] } });
    const p = toCandidateProfile(c);
    expect(p.experience).toEqual([]);
    expect(p.skills).toContain('Go');
    expect(() => redactProfile(p)).not.toThrow();
  });
});

describe('hard constraints', () => {
  const criteria = toJobCriteria(makeJob());

  it('matches skills via aliases and profile text', () => {
    expect(hasSkill('Node.js', ['node'], '')).toBe(true);
    expect(hasSkill('PostgreSQL', [], 'worked with Postgres daily')).toBe(true);
    expect(hasSkill('Go', [], 'Google ads')).toBe(false);
  });

  it('applies min-years grace and location rules', () => {
    const base = toCandidateProfile(makeCandidate());
    expect(evaluateConstraints({ ...base, yearsExperience: 4 }, '', criteria).passed).toBe(true); // 5 - 1 grace
    expect(evaluateConstraints({ ...base, yearsExperience: 3.5 }, '', criteria).passed).toBe(false);
    expect(evaluateConstraints({ ...base, location: 'Munich' }, '', criteria).passed).toBe(false);
    expect(evaluateConstraints({ ...base, location: null }, '', criteria).passed).toBe(true);
  });
});

describe('mock rubric evaluator', () => {
  it('is deterministic and only cites lines from the profile', () => {
    const criteria = toJobCriteria(makeJob());
    const redacted = redactProfile(toCandidateProfile(makeCandidate()));
    const msg = buildUserMessage(criteria, redacted.text);
    const a = mockEvaluateCandidate({ lastUserMessage: msg });
    const b = mockEvaluateCandidate({ lastUserMessage: msg });
    expect(a).toEqual(b);
    expect(a.criteria.map((c) => c.key)).toEqual(criteria.rubric.map((r) => r.key));
    for (const c of a.criteria) for (const q of c.evidence) expect(quoteOccursIn(q, redacted.text)).toBe(true);
  });
});
