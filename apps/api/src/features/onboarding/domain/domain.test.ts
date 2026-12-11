import { InvalidTransitionError } from '@platform/shared';
import { describe, expect, it } from 'vitest';
import {
  finalizeDecomposition,
  normalizeRubric,
  RubricSchema,
  type DecomposeToolInput,
} from './decomposition';
import { CreateJobInputSchema, UpdateJobStatusInputSchema } from './job-input';
import { allowedJobTransitions, assertJobTransition } from './job-state';

const sum = (xs: Array<{ weight: number }>) => xs.reduce((s, x) => s + x.weight, 0);

describe('normalizeRubric', () => {
  it('scales relative weights so they sum to exactly 1, sorted by weight', () => {
    const r = normalizeRubric([
      { criterion: 'Go proficiency', weight: 3, description: 'd' },
      { criterion: 'Experience', weight: 2, description: 'd' },
      { criterion: 'Communication', weight: 1, description: 'd' },
    ]);
    expect(sum(r)).toBeCloseTo(1, 10);
    expect(r.map((i) => i.weight)).toEqual([0.5, 0.3333, 0.1667]);
    expect(r[0]).toMatchObject({ key: 'go_proficiency', criterion: 'Go proficiency', label: 'Go proficiency' });
  });

  it('absorbs rounding drift (1/3 each) and merges duplicate criteria', () => {
    const thirds = normalizeRubric([
      { criterion: 'A', weight: 1, description: 'd' },
      { criterion: 'B', weight: 1, description: 'd' },
      { criterion: 'C', weight: 1, description: 'd' },
    ]);
    expect(Math.abs(sum(thirds) - 1)).toBeLessThan(1e-9);

    const merged = normalizeRubric([
      { criterion: 'C++ depth', weight: 1, description: 'd' },
      { criterion: 'c++ Depth', weight: 1, description: 'dup' },
      { criterion: 'Experience', weight: 2, description: 'd' },
    ]);
    expect(merged).toHaveLength(2);
    expect(merged.map((m) => m.weight)).toEqual([0.5, 0.5]);
    expect(merged.find((m) => m.key === 'cpp_depth')).toBeDefined();
  });

  it('accepts weights already summing to 1 and percentages alike', () => {
    const pct = normalizeRubric([
      { criterion: 'A', weight: 70, description: 'd' },
      { criterion: 'B', weight: 30, description: 'd' },
    ]);
    expect(pct.map((p) => p.weight)).toEqual([0.7, 0.3]);
  });

  it('rejects a rubric with no positive weight', () => {
    expect(() => normalizeRubric([{ criterion: 'A', weight: 0, description: 'd' }])).toThrow(/positively weighted/);
  });

  it('RubricSchema rejects weights that do not sum to 1', () => {
    const bad = [
      { key: 'a', criterion: 'Aa', label: 'Aa', weight: 0.5, description: 'd' },
      { key: 'b', criterion: 'Bb', label: 'Bb', weight: 0.4, description: 'd' },
    ];
    expect(RubricSchema.safeParse(bad).success).toBe(false);
    bad[1]!.weight = 0.5;
    expect(RubricSchema.safeParse(bad).success).toBe(true);
  });
});

describe('finalizeDecomposition', () => {
  const raw: DecomposeToolInput = {
    booleanQueries: ['"Backend Engineer" AND Go', '"Backend Engineer" AND Go'],
    targetTitles: ['Backend Engineer', 'backend engineer', 'Go Developer'],
    mustHaveSkills: ['Go', 'PostgreSQL', 'go'],
    niceToHaveSkills: ['Kafka', 'PostgreSQL'],
    minYearsExperience: 3,
    location: { remotePolicy: 'REMOTE', timezones: ['CET', 'CET'] },
    rubric: [
      { criterion: 'Go', weight: 4, description: 'd' },
      { criterion: 'Experience', weight: 1, description: 'd' },
    ],
    seniority: 'SENIOR',
    summary: 'A senior backend role building Go services.',
  };

  it('dedupes, keeps must-have precedence and normalizes the rubric', () => {
    const d = finalizeDecomposition(raw);
    expect(d.booleanQueries).toHaveLength(1);
    expect(d.criteria.targetTitles).toEqual(['Backend Engineer', 'Go Developer']);
    expect(d.criteria.mustHaveSkills).toEqual(['Go', 'PostgreSQL']);
    expect(d.criteria.niceToHaveSkills).toEqual(['Kafka']);
    expect(d.criteria.location.timezones).toEqual(['CET']);
    expect(d.criteria.location.allowed).toEqual(['Remote (CET)']);
    expect(d.rubric.map((r) => r.weight)).toEqual([0.8, 0.2]);
  });

  it('treats recruiter constraints as authoritative', () => {
    const d = finalizeDecomposition(raw, { location: 'Berlin, Germany', remote: 'HYBRID', minYears: 6 });
    expect(d.criteria.minYearsExperience).toBe(6);
    expect(d.criteria.location).toMatchObject({ city: 'Berlin', country: 'Germany', remotePolicy: 'HYBRID' });
    expect(d.criteria.location.allowed).toEqual(['Hybrid - Berlin, Germany']);
  });
});

describe('job input schemas', () => {
  it('normalizes the remote constraint from booleans and strings', () => {
    const base = { title: 'Engineer', client: 'Acme', rawDescription: 'x'.repeat(60) };
    expect(CreateJobInputSchema.parse({ ...base, constraints: { remote: true } }).constraints.remote).toBe('REMOTE');
    expect(CreateJobInputSchema.parse({ ...base, constraints: { remote: 'on-site' } }).constraints.remote).toBe('ONSITE');
    expect(CreateJobInputSchema.parse({ ...base, constraints: { remote: 'Hybrid' } }).constraints.remote).toBe('HYBRID');
    expect(CreateJobInputSchema.parse(base).constraints).toEqual({});
    expect(CreateJobInputSchema.safeParse({ ...base, constraints: { remote: 'mars' } }).success).toBe(false);
    expect(CreateJobInputSchema.safeParse({ ...base, rawDescription: 'too short' }).success).toBe(false);
  });

  it('upper-cases and validates the status', () => {
    expect(UpdateJobStatusInputSchema.parse({ status: 'paused' }).status).toBe('PAUSED');
    expect(UpdateJobStatusInputSchema.safeParse({ status: 'ARCHIVED' }).success).toBe(false);
  });
});

describe('job state machine', () => {
  it('allows the contract transitions', () => {
    expect(assertJobTransition('DRAFT', 'ACTIVE_SOURCING')).toBe('ACTIVE_SOURCING');
    expect(assertJobTransition('ACTIVE_SOURCING', 'PAUSED')).toBe('PAUSED');
    expect(assertJobTransition('PAUSED', 'ACTIVE_SOURCING')).toBe('ACTIVE_SOURCING');
    expect(assertJobTransition('PAUSED', 'CLOSED')).toBe('CLOSED');
    expect(assertJobTransition('ACTIVE_SOURCING', 'CLOSED')).toBe('CLOSED');
    expect(allowedJobTransitions('CLOSED')).toEqual([]);
  });

  it('rejects invalid transitions with InvalidTransitionError (409)', () => {
    for (const [from, to] of [
      ['DRAFT', 'PAUSED'],
      ['CLOSED', 'ACTIVE_SOURCING'],
      ['ACTIVE_SOURCING', 'DRAFT'],
      ['PAUSED', 'PAUSED'],
    ] as const) {
      try {
        assertJobTransition(from, to);
        expect.unreachable(`${from} -> ${to} should be invalid`);
      } catch (err) {
        expect(err).toBeInstanceOf(InvalidTransitionError);
        expect((err as InvalidTransitionError).statusCode).toBe(409);
      }
    }
  });
});
