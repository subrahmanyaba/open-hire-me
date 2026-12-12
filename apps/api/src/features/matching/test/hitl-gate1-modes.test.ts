import { afterEach, describe, expect, it } from 'vitest';
import { buildTestApp, type TestApp } from '../../../../test/helpers';
import { loadConfig } from '../../../core/config';
import { EVENTS, type AppConfig, type JobMatch } from '../../../core/contracts';
import { createMatchingFeature } from '../index';
import { HITL_AUTO_ACTOR } from '../workers/matching-service';
import { makeCandidate, makeJob } from './fixtures';

let t: TestApp | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

const borderlineCandidate = () =>
  makeCandidate({
    fullName: 'Lin Partial',
    email: 'lin@example.com',
    skills: ['TypeScript', 'Node.js'],
    yearsExperience: 5,
    rawProfile: {
      summary: 'Fullstack developer, TypeScript and Node.js, some React.',
      experience: [{ title: 'Developer', company: 'X', start: '2021', end: 'present', description: 'Built web apps' }],
    },
  });

/** Runs one strong and one borderline candidate through matching under the given gate 1 policy. */
async function run(hitlGate1: AppConfig['hitlGate1']) {
  t = await buildTestApp({ features: [createMatchingFeature()], overrides: { config: { hitlGate1 } } });
  const approved: Array<{ matchId: string }> = [];
  t.ctx.eventBus.subscribe(EVENTS.OUTREACH_APPROVED, (p) => void approved.push(p));

  const job = makeJob();
  const strong = makeCandidate();
  const borderline = borderlineCandidate();
  t.ctx.memory.Job.push(job);
  t.ctx.memory.SourcedCandidate.push(strong, borderline);
  await t.ctx.eventBus.publish(EVENTS.SOURCING_BATCH_COMPLETED, {
    batchId: 'batch_1',
    jobIds: [job.id],
    sourcedCandidateIds: [strong.id, borderline.id],
  });
  await t.ctx.settle();

  const find = (candidateId: string): JobMatch => t!.ctx.memory.JobMatch.find((m) => m.candidateId === candidateId)!;
  return { strong: find(strong.id), borderline: find(borderline.id), approved };
}

describe('HITL gate 1 modes (HITL_GATE1_MODE)', () => {
  it('manual: nothing is approved without a recruiter', async () => {
    const { strong, borderline, approved } = await run({ mode: 'manual', autoMinScore: 0 });
    expect(strong.verdict).toBe('STRONG_MATCH');
    expect(borderline.verdict).toBe('BORDERLINE');
    expect(strong.approvedAt).toBeNull();
    expect(borderline.approvedAt).toBeNull();
    expect(approved).toHaveLength(0);
  });

  it('auto_strong: strong matches are system-approved and audited, borderline ones still wait', async () => {
    const { strong, borderline, approved } = await run({ mode: 'auto_strong', autoMinScore: 0 });
    expect(strong.approvedBy).toBe(HITL_AUTO_ACTOR);
    expect(strong.approvalNote).toContain('HITL_GATE1_MODE=auto_strong');
    expect(borderline.approvedAt).toBeNull();
    expect(approved).toEqual([{ matchId: strong.id }]);

    const audit = t!.ctx.memory.AuditLog.find((a) => a.entityId === strong.id && a.action === 'MATCH_APPROVED_FOR_OUTREACH');
    expect(audit?.actor).toBe(HITL_AUTO_ACTOR);
  });

  it('auto: every match that reaches the queue is approved', async () => {
    const { strong, borderline, approved } = await run({ mode: 'auto', autoMinScore: 0 });
    expect(strong.approvedBy).toBe(HITL_AUTO_ACTOR);
    expect(borderline.approvedBy).toBe(HITL_AUTO_ACTOR);
    expect(approved.map((a) => a.matchId).sort()).toEqual([strong.id, borderline.id].sort());
  });

  it('auto with HITL_GATE1_AUTO_MIN_SCORE: matches below the floor wait for a recruiter', async () => {
    const { strong, borderline, approved } = await run({ mode: 'auto', autoMinScore: 70 });
    expect(strong.overallScore).toBeGreaterThanOrEqual(70);
    expect(borderline.overallScore).toBeLessThan(70);
    expect(strong.approvedBy).toBe(HITL_AUTO_ACTOR);
    expect(borderline.approvedAt).toBeNull();
    expect(approved).toEqual([{ matchId: strong.id }]);
  });

  it('a recruiter can still reject a borderline match left in the queue under auto_strong', async () => {
    const { borderline } = await run({ mode: 'auto_strong', autoMinScore: 0 });
    const res = await t!.app.inject({
      method: 'POST',
      url: `/api/matches/${borderline.id}/reject`,
      payload: { recruiter: 'rita', reason: 'Not senior enough' },
    });
    expect(res.statusCode).toBe(200);
  });
});

describe('HITL env parsing', () => {
  it('defaults both gates to manual', () => {
    const c = loadConfig({});
    expect(c.hitlGate1).toEqual({ mode: 'manual', autoMinScore: 0 });
    expect(c.hitlGate2Enabled).toBe(true);
  });

  it('parses HITL_GATE1_MODE / HITL_GATE1_AUTO_MIN_SCORE', () => {
    const c = loadConfig({ HITL_GATE1_MODE: 'auto_strong', HITL_GATE1_AUTO_MIN_SCORE: '80' });
    expect(c.hitlGate1).toEqual({ mode: 'auto_strong', autoMinScore: 80 });
  });

  it('rejects unknown gate modes and out-of-range scores', () => {
    expect(() => loadConfig({ HITL_GATE1_MODE: 'yolo' })).toThrow();
    expect(() => loadConfig({ HITL_GATE1_AUTO_MIN_SCORE: '150' })).toThrow();
    expect(() => loadConfig({ HITL_GATE2_MODE: 'sometimes' })).toThrow();
  });

  it('HITL_GATE2_MODE wins over the legacy HITL_GATE2_ENABLED', () => {
    expect(loadConfig({ HITL_GATE2_MODE: 'auto' }).hitlGate2Enabled).toBe(false);
    expect(loadConfig({ HITL_GATE2_MODE: 'manual', HITL_GATE2_ENABLED: 'false' }).hitlGate2Enabled).toBe(true);
    expect(loadConfig({ HITL_GATE2_ENABLED: 'false' }).hitlGate2Enabled).toBe(false);
  });
});
