import { type MemoryQueue } from '@platform/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { buildTestApp, type TestApp } from '../../../test/helpers';
import type { TestContextOverrides } from '../../core/container';
import { EVENTS, QUEUES, type EventPayloads, type Job } from '../../core/contracts';
import { LiveSourceNotConfiguredError, LiveWebSourceAdapter } from './domain/source-adapters';
import { TALENT_POOL } from './domain/talent-pool.fixture';
import { createSourcingFeature } from './index';
import { SOURCING_CRON_KEY } from './workers/sourcing.service';

const NOW = new Date('2026-12-11T09:00:00.000Z');

function job(id: string, title: string, criteria: Record<string, unknown>, state: Job['state'] = 'ACTIVE_SOURCING', offsetMs = 0): Job {
  return {
    id,
    title,
    client: 'Acme Corp',
    rawDescription: `${title} role.`,
    constraints: { location: 'Remote', remote: true },
    criteria: criteria as Job["criteria"],
    rubric: null,
    booleanQueries: [],
    state,
    embeddingJson: null,
    onboardedAt: NOW,
    lastSourcedAt: null,
    createdBy: 'test',
    createdAt: new Date(NOW.getTime() + offsetMs),
    updatedAt: NOW,
  };
}

const BACKEND = job('job-backend', 'Senior Backend Engineer', {
  targetTitles: ['Senior Backend Engineer', 'Backend Engineer'],
  mustHaveSkills: ['Node.js', 'TypeScript', 'PostgreSQL'],
  niceToHaveSkills: ['Kafka', 'Redis', 'AWS'],
  minYearsExperience: 5,
  location: { remotePolicy: 'REMOTE' },
});
const ML = job(
  'job-ml',
  'ML Engineer',
  { targetTitles: ['Machine Learning Engineer'], mustHaveSkills: ['Python', 'PyTorch', 'LLMs'], niceToHaveSkills: ['RAG', 'MLOps'], minYearsExperience: 4 },
  'ACTIVE_SOURCING',
  1,
);
const FRONTEND = job(
  'job-frontend',
  'Frontend Engineer',
  { targetTitles: ['Frontend Engineer'], mustHaveSkills: ['React', 'Next.js', 'TypeScript'], niceToHaveSkills: ['Tailwind CSS'], minYearsExperience: 3 },
  'ACTIVE_SOURCING',
  2,
);

let t: TestApp | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

async function setup(jobs: Job[], config?: TestContextOverrides) {
  t = await buildTestApp({ features: [createSourcingFeature()], overrides: config });
  t.ctx.memory.Job.push(...jobs.map((j) => ({ ...j })));
  const completed: Array<EventPayloads['SOURCING_BATCH_COMPLETED']> = [];
  t.ctx.eventBus.subscribe(EVENTS.SOURCING_BATCH_COMPLETED, (p) => {
    completed.push(p);
  });
  return { ...t, completed };
}

async function runManual(app: TestApp['app'], payload: Record<string, unknown> = {}) {
  return app.inject({ method: 'POST', url: '/api/sourcing/batches/run', payload });
}

describe('talent pool fixture', () => {
  it('has exactly 25 unique, diverse profiles', () => {
    expect(TALENT_POOL).toHaveLength(25);
    expect(new Set(TALENT_POOL.map((p) => p.email)).size).toBe(25);
    expect(new Set(TALENT_POOL.map((p) => p.id)).size).toBe(25);
    const archetypes = new Set(TALENT_POOL.map((p) => p.archetype));
    expect(archetypes).toEqual(new Set(['BACKEND', 'ML', 'FRONTEND', 'WEAK']));
    expect(TALENT_POOL.filter((p) => p.photoUrl || p.age || p.pronouns).length).toBeGreaterThan(8);
  });
});

describe('sourcing: manual batch', () => {
  it('POST /sourcing/batches/run returns the batch, which is COMPLETED after settle', async () => {
    const { app, ctx, completed } = await setup([BACKEND, ML, FRONTEND]);
    const res = await runManual(app, { requestedBy: 'spoofed@evil.test' });
    expect(res.statusCode).toBe(201);
    const batch = res.json();
    // requestedBy comes from the JWT (default test recruiter); the body field is ignored.
    expect(batch).toMatchObject({ trigger: 'MANUAL', status: 'PENDING', requestedBy: 'recruiter@demo.test' });
    expect(batch.jobIds).toEqual(['job-backend', 'job-ml', 'job-frontend']);

    await ctx.settle();
    const after = (await app.inject({ method: 'GET', url: `/api/sourcing/batches/${batch.id}` })).json();
    expect(after.status).toBe('COMPLETED');
    expect(after.jobsProcessed).toBe(3);
    expect(after.candidatesNew).toBeGreaterThan(10);
    expect(after.candidatesNew).toBe(ctx.memory.SourcedCandidate.length);

    expect(completed).toHaveLength(1);
    expect(completed[0]!.batchId).toBe(batch.id);
    expect(completed[0]!.jobIds).toEqual(batch.jobIds);
    expect(new Set(completed[0]!.sourcedCandidateIds)).toEqual(new Set(ctx.memory.SourcedCandidate.map((c) => c.id)));

    const names = ctx.memory.SourcedCandidate.map((c) => c.fullName);
    expect(names).toEqual(expect.arrayContaining(['Priya Raman', 'Wei Zhang', 'Chloé Dubois']));
    // obvious non-fits never land in staging
    expect(names).not.toContain('Gregory Patel');
    expect(names).not.toContain('Sarah Thompson');
    expect(names).not.toContain('Tomás Alvarez'); // 2y vs 5y floor

    const list = (await app.inject({ method: 'GET', url: `/api/sourcing/candidates?batchId=${batch.id}` })).json();
    expect(list.items).toHaveLength(ctx.memory.SourcedCandidate.length);
    expect(list.items[0].embeddingJson).toBeUndefined();

    const batches = (await app.inject({ method: 'GET', url: '/api/sourcing/batches' })).json();
    expect(batches.items.map((b: { id: string }) => b.id)).toEqual([batch.id]);
    expect(ctx.memory.Job.every((j) => j.lastSourcedAt !== null)).toBe(true);
  });

  it('targets only the given jobIds and validates them', async () => {
    const { app, ctx } = await setup([BACKEND, ML]);
    const res = await runManual(app, { jobIds: ['job-ml'] });
    expect(res.json().jobIds).toEqual(['job-ml']);
    await ctx.settle();
    expect(ctx.memory.SourcedCandidate.every((c) => c.jobId === 'job-ml')).toBe(true);

    const missing = await runManual(app, { jobIds: ['nope'] });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('NOT_FOUND');
    const bad = await runManual(app, { jobIds: 'job-ml' });
    expect(bad.statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/sourcing/batches/unknown' })).statusCode).toBe(404);
  });
});

describe('sourcing: provenance + dedupe', () => {
  it('tags rows with batch + provenance and collapses cross-source duplicates', async () => {
    const { app, ctx } = await setup([BACKEND]);
    const batch = (await runManual(app)).json();
    await ctx.settle();

    const priya = ctx.memory.SourcedCandidate.filter((c) => c.email === 'priya.raman@example.com');
    expect(priya).toHaveLength(1); // seen on LinkedIn + GitHub + open web -> one row
    const row = priya[0]!;
    expect(row.batchId).toBe(batch.id);
    expect(row.jobId).toBe('job-backend');
    expect(row.dedupeKey).toMatch(/^[a-f0-9]{64}$/);
    const prov = row.provenance as Record<string, unknown>;
    expect(prov).toMatchObject({
      batchId: batch.id,
      trigger: 'MANUAL',
      source: 'LINKEDIN',
      adapter: 'linkedin-simulator',
      fetchedAt: NOW.toISOString(),
      matchedJobIds: ['job-backend'],
    });
    expect(typeof prov.query).toBe('string');
    expect(prov.seenOn).toEqual(expect.arrayContaining(['LINKEDIN', 'GITHUB', 'OPEN_WEB']));
    expect(Array.isArray(row.embeddingJson)).toBe(true);
    // raw profile keeps PII so matching's redactor has something to strip
    expect((row.rawProfile as Record<string, unknown>).photoUrl).toContain('https://');
  });

  it('associates one person with several jobs without duplicating the row', async () => {
    const { app, ctx } = await setup([BACKEND, FRONTEND]);
    await runManual(app);
    await ctx.settle();
    const liam = ctx.memory.SourcedCandidate.filter((c) => c.fullName === "Liam O'Connor");
    expect(liam).toHaveLength(1);
    expect((liam[0]!.provenance as { matchedJobIds: string[] }).matchedJobIds.sort()).toEqual(['job-backend', 'job-frontend']);

    // a React specialist only shares TypeScript with the backend job -> screened out there
    const chloe = ctx.memory.SourcedCandidate.find((c) => c.fullName === 'Chloé Dubois')!;
    expect((chloe.provenance as { matchedJobIds: string[] }).matchedJobIds).toEqual(['job-frontend']);

    const byJob = (await app.inject({ method: 'GET', url: '/api/sourcing/candidates?jobId=job-frontend' })).json();
    expect(byJob.items.map((c: { fullName: string }) => c.fullName)).toContain("Liam O'Connor");
  });
});

describe('sourcing: idempotency', () => {
  it('re-running never re-sources the same profile for the same job', async () => {
    const { app, ctx, completed } = await setup([BACKEND]);
    await runManual(app);
    await ctx.settle();
    const firstCount = ctx.memory.SourcedCandidate.length;
    expect(firstCount).toBeGreaterThan(0);

    const second = (await runManual(app)).json();
    await ctx.settle();
    const b2 = ctx.memory.SourcingBatch.find((b) => b.id === second.id)!;
    expect(b2.status).toBe('COMPLETED');
    expect(b2.candidatesNew).toBe(0);
    expect(b2.candidatesDuplicate).toBe(firstCount);
    expect(ctx.memory.SourcedCandidate).toHaveLength(firstCount);
    expect(completed[1]!.sourcedCandidateIds).toEqual([]);

    // a job onboarded later still gets the existing people re-associated (not duplicated)
    ctx.memory.Job.push({ ...FRONTEND });
    const third = (await runManual(app, { jobIds: ['job-frontend'] })).json();
    await ctx.settle();
    const liam = ctx.memory.SourcedCandidate.find((c) => c.fullName === "Liam O'Connor")!;
    expect(completed[2]!.sourcedCandidateIds).toContain(liam.id);
    expect(third.id).not.toBe(second.id);
  });

  it('dedupes the queue job and skips already-completed batches', async () => {
    const { app, ctx } = await setup([BACKEND]);
    const batch = (await runManual(app)).json();
    await ctx.settle();
    const q = ctx.queue(QUEUES.SOURCING);
    const again = await q.add('run-batch', { batchId: batch.id }, { jobId: `source:${batch.id}` });
    expect(again.deduped).toBe(true);
    await ctx.settle();
    expect(ctx.memory.AgentRun.filter((r) => r.batchId === batch.id)).toHaveLength(1);
  });
});

describe('sourcing: cron + threshold triggers', () => {
  it('cron tick sources all ACTIVE_SOURCING jobs (skips paused/draft)', async () => {
    const paused = { ...ML, state: 'PAUSED' as const };
    const { ctx, completed } = await setup([BACKEND, paused, FRONTEND]);
    const queue = ctx.queue.queues.get(QUEUES.SOURCING) as MemoryQueue;
    expect(queue.repeatables()).toEqual([expect.objectContaining({ key: SOURCING_CRON_KEY, every: ctx.config.sourcingCronEveryMs })]);

    await queue.triggerRepeat(SOURCING_CRON_KEY);
    await ctx.settle();
    expect(ctx.memory.SourcingBatch).toHaveLength(1);
    const b = ctx.memory.SourcingBatch[0]!;
    expect(b).toMatchObject({ trigger: 'CRON', status: 'COMPLETED', requestedBy: 'system:cron' });
    expect(b.jobIds).toEqual(['job-backend', 'job-frontend']);
    expect(completed).toHaveLength(1);
  });

  it('cron tick with no active jobs creates no batch', async () => {
    const { ctx } = await setup([]);
    await (ctx.queue.queues.get(QUEUES.SOURCING) as MemoryQueue).triggerRepeat(SOURCING_CRON_KEY);
    await ctx.settle();
    expect(ctx.memory.SourcingBatch).toHaveLength(0);
  });

  it('fires a THRESHOLD batch after N JOB_ONBOARDED events and resets the counter', async () => {
    const { ctx } = await setup([BACKEND, ML, FRONTEND], { config: { sourcingBatchThreshold: 3 } });
    await ctx.eventBus.publish(EVENTS.JOB_ONBOARDED, { jobId: 'job-backend' });
    await ctx.eventBus.publish(EVENTS.JOB_ONBOARDED, { jobId: 'job-backend' }); // duplicate delivery ignored
    await ctx.eventBus.publish(EVENTS.JOB_ONBOARDED, { jobId: 'job-ml' });
    await ctx.settle();
    expect(ctx.memory.SourcingBatch).toHaveLength(0);
    expect(ctx.memory.AppSetting.find((s) => s.key === 'sourcing.jobsSinceLastBatch')?.value).toMatchObject({ count: 2 });

    await ctx.eventBus.publish(EVENTS.JOB_ONBOARDED, { jobId: 'job-frontend' });
    await ctx.settle();
    expect(ctx.memory.SourcingBatch).toHaveLength(1);
    expect(ctx.memory.SourcingBatch[0]).toMatchObject({ trigger: 'THRESHOLD', status: 'COMPLETED' });
    expect(ctx.memory.SourcingBatch[0]!.jobIds).toHaveLength(3);
    expect(ctx.memory.AppSetting.find((s) => s.key === 'sourcing.jobsSinceLastBatch')?.value).toMatchObject({ count: 0 });
  });
});

describe('sourcing: observability', () => {
  it('writes one AgentRun per job with tool calls, tokens and correlation ids', async () => {
    const { app, ctx } = await setup([BACKEND, ML]);
    const batch = (await runManual(app)).json();
    await ctx.settle();
    const runs = ctx.memory.AgentRun.filter((r) => r.agentName === 'ScreeningSourcingAgent');
    expect(runs).toHaveLength(2);
    for (const r of runs) {
      expect(r).toMatchObject({ featureName: 'sourcing', batchId: batch.id, status: 'SUCCESS' });
      expect(['job-backend', 'job-ml']).toContain(r.jobId);
      expect(r.tokensUsed).toBeGreaterThan(0);
      const names = (r.toolCallsJson as Array<{ name: string }>).map((c) => c.name);
      expect(names).toContain('plan_source_queries');
      expect(names.filter((n) => n === 'source_search').length).toBe(3);
      expect(names).toContain('screen_profiles');
      expect(names).toContain('persist_sourced_candidates');
    }
    expect(ctx.memory.AuditLog.map((a) => a.action)).toEqual(
      expect.arrayContaining(['SOURCING_BATCH_CREATED', 'SOURCING_BATCH_COMPLETED']),
    );
  });
});

describe('LiveWebSourceAdapter hook', () => {
  const query = { query: '"react"', keywords: ['react'] };

  it('throws a clear NOT_IMPLEMENTED error when not configured', async () => {
    await expect(new LiveWebSourceAdapter().search(query)).rejects.toBeInstanceOf(LiveSourceNotConfiguredError);
  });

  it('calls the configured endpoint and validates the payload', async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(
        JSON.stringify({ profiles: [{ externalId: 'x1', fullName: 'Pat Live', email: 'pat@example.com', skills: ['React'] }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;
    const adapter = new LiveWebSourceAdapter({ endpoint: 'https://search.example.test/v1', fetchImpl });
    const out = await adapter.search(query);
    expect(calls[0]).toMatchObject({ url: 'https://search.example.test/v1', body: { query: '"react"', keywords: ['react'] } });
    expect(out).toEqual([expect.objectContaining({ source: 'LIVE_WEB', externalId: 'x1', fullName: 'Pat Live' })]);
  });
});
