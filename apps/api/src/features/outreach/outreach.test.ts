import { afterEach, describe, expect, it } from 'vitest';
import { buildTestApp, type TestApp } from '../../../test/helpers';
import { hashToken, type Job, type JobMatch, type OutreachMessage, type SourcedCandidate } from '../../core/contracts';
import { classifyReply } from './agent/heuristics';
import { cannedReply, generateSlotTimes } from './domain/rules';
import { createOutreachFeature } from './index';

const NOW = new Date('2026-12-11T09:00:00.000Z');

/** Raw token of the link delivered in an outbound email (the only place the raw token exists). */
function linkToken(message: OutreachMessage, key: 'scheduleUrl' | 'interviewUrl'): string {
  const url = (message.metadata as Record<string, string>)[key]!;
  return url.split('/').at(-1)!;
}

function seed(t: TestApp, opts: { matchId?: string; approved?: boolean } = {}) {
  const { ctx } = t;
  const matchId = opts.matchId ?? 'match-1';
  const job: Job = {
    id: 'job-1',
    title: 'Senior Backend Engineer',
    client: 'Acme Robotics',
    rawDescription: 'Build distributed systems in TypeScript and Postgres.',
    constraints: { location: 'Berlin', remote: true, salaryRange: { min: 90000, max: 120000, currency: 'EUR' } },
    criteria: {
      mustHaveSkills: ['TypeScript', 'PostgreSQL', 'Kafka'],
      niceToHaveSkills: ['Kubernetes'],
      minYearsExperience: 5,
      targetTitles: ['Backend Engineer'],
    },
    rubric: null,
    booleanQueries: [],
    state: 'ACTIVE_SOURCING',
    embedding: undefined as never,
    embeddingJson: null,
    onboardedAt: NOW,
    lastSourcedAt: null,
    createdBy: null,
    createdAt: NOW,
    updatedAt: NOW,
  } as Job;
  const candidate = {
    id: 'cand-1',
    batchId: 'batch-1',
    jobId: 'job-1',
    source: 'linkedin-sim',
    externalId: 'li-42',
    dedupeKey: 'li-42',
    fullName: 'Priya Raman',
    headline: 'Staff Engineer @ StreamCo',
    location: 'Berlin, DE',
    email: 'priya@example.com',
    profileUrl: null,
    yearsExperience: 8,
    skills: ['TypeScript', 'Kafka', 'PostgreSQL', 'Kubernetes'],
    rawProfile: {
      name: 'Priya Raman',
      email: 'priya@example.com',
      headline: 'Staff Engineer @ StreamCo',
      skills: ['TypeScript', 'Kafka'],
      experience: [
        { title: 'Staff Engineer', company: 'StreamCo', years: 4, highlights: ['Scaled event pipeline to 2M msgs/sec'] },
        { title: 'Backend Engineer', company: 'ShopFast', years: 4 },
      ],
    },
    provenance: {},
    embeddingJson: null,
    lastSeenAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  } as unknown as SourcedCandidate;
  const match = {
    id: matchId,
    jobId: 'job-1',
    candidateId: 'cand-1',
    batchId: 'batch-1',
    state: 'PENDING_HITL_APPROVAL',
    verdict: 'STRONG_MATCH',
    overallScore: 88,
    vectorSimilarity: 0.8,
    scores: null,
    evidence: null,
    fairnessNotes: null,
    redactedProfile: null,
    gaps: [],
    approvedBy: opts.approved === false ? null : 'recruiter@acme.test',
    approvedAt: opts.approved === false ? null : NOW,
    approvalNote: null,
    rejectedBy: null,
    rejectedAt: null,
    rejectedReason: null,
    stateChangedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  } as JobMatch;
  ctx.memory.Job.push(job);
  ctx.memory.SourcedCandidate.push(candidate);
  ctx.memory.JobMatch.push(match);
  return { job, candidate, match };
}

async function approveAndSend(t: TestApp, matchId = 'match-1') {
  await t.ctx.eventBus.publish('OUTREACH_APPROVED', { matchId });
  await t.ctx.settle();
  const thread = t.ctx.memory.OutreachThread.find((x) => x.matchId === matchId)!;
  return thread;
}

const matchState = (t: TestApp, id = 'match-1') => t.ctx.memory.JobMatch.find((m) => m.id === id)!.state;

let t: TestApp;
afterEach(async () => {
  await t?.close();
});

const setup = async () => {
  t = await buildTestApp({ features: [createOutreachFeature()] });
  return t;
};

describe('outreach - Stage 4A', () => {
  it('sends one personalized email and moves PENDING_HITL_APPROVAL -> OUTREACH_SENT', async () => {
    await setup();
    seed(t);
    const thread = await approveAndSend(t);
    expect(thread).toBeDefined();
    expect(matchState(t)).toBe('OUTREACH_SENT');
    const msgs = t.ctx.memory.OutreachMessage.filter((m) => m.threadId === thread.id);
    expect(msgs).toHaveLength(1);
    const email = msgs[0]!;
    expect(email.direction).toBe('OUTBOUND');
    expect(email.kind).toBe('INITIAL_OUTREACH');
    // >= 2 specific facts from the candidate background + job must-haves
    expect(email.body).toContain('Hi Priya');
    expect(email.body).toContain('Staff Engineer at StreamCo');
    expect(email.body).toContain('8 years');
    expect(email.body).toContain('Scaled event pipeline to 2M msgs/sec');
    expect(email.body).toMatch(/TypeScript, PostgreSQL, Kafka/);
    expect(email.body).toContain('Acme Robotics');
    expect((email.metadata as { personalizationFacts: string[] }).personalizationFacts.length).toBeGreaterThanOrEqual(2);
    expect(thread.candidateEmail).toBe('priya@example.com');
    expect(t.ctx.memory.AuditLog.some((a) => a.action === 'OUTREACH_SENT' && a.entityId === 'match-1')).toBe(true);
    const runs = t.ctx.memory.AgentRun.filter((r) => r.agentName === 'ReachoutAgent');
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ featureName: 'outreach', status: 'SUCCESS', matchId: 'match-1', jobId: 'job-1', candidateId: 'cand-1' });
    expect(runs[0]!.tokensUsed).toBeGreaterThan(0);
  });

  it('never double-sends when OUTREACH_APPROVED is delivered twice', async () => {
    await setup();
    seed(t);
    await t.ctx.eventBus.publish('OUTREACH_APPROVED', { matchId: 'match-1' });
    await t.ctx.eventBus.publish('OUTREACH_APPROVED', { matchId: 'match-1' });
    await t.ctx.settle();
    await t.ctx.eventBus.publish('OUTREACH_APPROVED', { matchId: 'match-1' });
    await t.ctx.settle();
    expect(t.ctx.memory.OutreachThread).toHaveLength(1);
    expect(t.ctx.memory.OutreachMessage).toHaveLength(1);
    expect(t.ctx.memory.AgentRun.filter((r) => r.agentName === 'ReachoutAgent')).toHaveLength(1);
    expect(matchState(t)).toBe('OUTREACH_SENT');
  });

  it('skips matches that were not approved', async () => {
    await setup();
    seed(t, { approved: false });
    await t.ctx.eventBus.publish('OUTREACH_APPROVED', { matchId: 'match-1' });
    await t.ctx.settle();
    expect(t.ctx.memory.OutreachThread).toHaveLength(0);
    expect(matchState(t)).toBe('PENDING_HITL_APPROVAL');
  });
});

describe('outreach - Stage 4B + scheduling', () => {
  it('full flow OUTREACH_SENT -> ACKNOWLEDGED -> SLOT_SELECTED with slot link + interview token', async () => {
    await setup();
    seed(t);
    const slotEvents: unknown[] = [];
    t.ctx.eventBus.subscribe('INTERVIEW_SLOT_SELECTED', (p) => {
      slotEvents.push(p);
    });
    const thread = await approveAndSend(t);

    const res = await t.app.inject({ method: 'POST', url: `/api/outreach/threads/${thread.id}/simulate-reply`, payload: { intent: 'POSITIVE_ACK' } });
    expect(res.statusCode).toBe(201);
    await t.ctx.settle();
    expect(matchState(t)).toBe('ACKNOWLEDGED');

    const inbound = t.ctx.memory.OutreachMessage.find((m) => m.direction === 'INBOUND')!;
    expect(inbound.intent).toBe('POSITIVE_ACK');
    expect(inbound.intentConfidence).toBeGreaterThan(0.5);

    const slotLinkMsg = t.ctx.memory.OutreachMessage.find((m) => m.kind === 'SLOT_LINK')!;
    const updated = t.ctx.memory.OutreachThread.find((x) => x.id === thread.id)!;
    const scheduleToken = linkToken(slotLinkMsg, 'scheduleUrl');
    // Only the SHA-256 hash is stored; the raw token lives only in the emailed link.
    expect(updated.scheduleTokenHash).toBe(hashToken(scheduleToken));
    expect(JSON.stringify(t.ctx.memory.OutreachThread)).not.toContain(scheduleToken);
    expect(updated.scheduleTokenExpiresAt!.getTime()).toBe(NOW.getTime() + 72 * 3_600_000);
    expect(slotLinkMsg.body).toContain(`http://localhost:3000/schedule/${scheduleToken}`);
    expect(t.ctx.memory.InterviewSlot).toHaveLength(6);

    // a second positive reply must not re-send the slot link
    await t.app.inject({ method: 'POST', url: `/api/outreach/threads/${thread.id}/reply`, payload: { body: "Yes, I'm interested!" } });
    await t.ctx.settle();
    expect(t.ctx.memory.OutreachMessage.filter((m) => m.kind === 'SLOT_LINK')).toHaveLength(1);

    const token = scheduleToken;
    const sched = await t.app.inject({ method: 'GET', url: `/api/schedule/${token}` });
    expect(sched.statusCode).toBe(200);
    const view = sched.json();
    expect(view.jobTitle).toBe('Senior Backend Engineer');
    expect(view.candidateFirstName).toBe('Priya');
    expect(view.slots).toHaveLength(6);
    expect(view.expiresAt).toBe(updated.scheduleTokenExpiresAt!.toISOString());

    const book = await t.app.inject({ method: 'POST', url: `/api/schedule/${token}`, payload: { slotId: view.slots[0].id } });
    expect(book.statusCode).toBe(200);
    const booked = book.json();
    expect(booked.matchState).toBe('SLOT_SELECTED');
    await t.ctx.settle();
    expect(matchState(t)).toBe('SLOT_SELECTED');

    const slot = t.ctx.memory.InterviewSlot.find((s) => s.id === view.slots[0].id)!;
    expect(slot.bookedMatchId).toBe('match-1');
    expect(slot.interviewTokenHash).toBe(hashToken(booked.interviewToken));
    expect(JSON.stringify([t.ctx.memory.InterviewSlot, t.ctx.memory.InterviewSession, t.ctx.memory.OutboxEvent])).not.toContain(booked.interviewToken);
    const confirm = t.ctx.memory.OutreachMessage.find((m) => m.kind === 'BOOKING_CONFIRMATION')!;
    expect(confirm.body).toContain(`http://localhost:3000/interview/${booked.interviewToken}`);
    expect(slotEvents).toEqual([{ matchId: 'match-1', slotId: slot.id }]);

    // second booking attempt for the same application -> 409
    const again = await t.app.inject({ method: 'POST', url: `/api/schedule/${token}`, payload: { slotId: view.slots[1].id } });
    expect(again.statusCode).toBe(409);

    // inbox + thread views
    const inbox = (await t.app.inject({ method: 'GET', url: '/api/inbox' })).json();
    expect(inbox.items).toHaveLength(1);
    expect(inbox.items[0]).toMatchObject({ candidateName: 'Priya Raman', candidateEmail: 'priya@example.com', jobTitle: 'Senior Backend Engineer', state: 'SLOT_SELECTED', unread: true });
    expect(inbox.items[0].lastMessage.kind).toBe('BOOKING_CONFIRMATION');
    const detail = (await t.app.inject({ method: 'GET', url: `/api/outreach/threads/${thread.id}` })).json();
    expect(detail.messages.map((m: { kind: string }) => m.kind)).toEqual([
      'INITIAL_OUTREACH',
      'CANDIDATE_REPLY',
      'SLOT_LINK',
      'CANDIDATE_REPLY',
      'BOOKING_CONFIRMATION',
    ]);

    // AgentRun rows: compose + 2 classify
    const runs = t.ctx.memory.AgentRun.filter((r) => r.agentName === 'ReachoutAgent');
    expect(runs).toHaveLength(3);
    expect(runs.every((r) => r.status === 'SUCCESS' && r.matchId === 'match-1')).toBe(true);
    const toolNames = runs.flatMap((r) => (r.toolCallsJson as Array<{ name: string }>).map((c) => c.name));
    expect(toolNames).toContain('compose_personalized_outreach');
    expect(toolNames).toContain('classify_candidate_reply');
  });

  it('DECLINE -> REJECTED with a polite close and the thread closed', async () => {
    await setup();
    seed(t);
    const thread = await approveAndSend(t);
    await t.app.inject({ method: 'POST', url: `/api/outreach/threads/${thread.id}/simulate-reply`, payload: { intent: 'DECLINE' } });
    await t.ctx.settle();
    expect(matchState(t)).toBe('REJECTED');
    const close = t.ctx.memory.OutreachMessage.find((m) => m.kind === 'DECLINE_CLOSE')!;
    expect(close.body).toMatch(/Thank you for letting me know/);
    expect(t.ctx.memory.OutreachThread[0]!.status).toBe('CLOSED');
    expect(t.ctx.memory.OutreachThread[0]!.scheduleTokenHash).toBeNull();
    // closed thread no longer accepts replies
    const res = await t.app.inject({ method: 'POST', url: `/api/outreach/threads/${thread.id}/reply`, payload: { body: 'hello?' } });
    expect(res.statusCode).toBe(409);
  });

  it('QUESTION -> agent answers from job facts, state unchanged', async () => {
    await setup();
    seed(t);
    const thread = await approveAndSend(t);
    await t.app.inject({ method: 'POST', url: `/api/outreach/threads/${thread.id}/simulate-reply`, payload: { intent: 'QUESTION' } });
    await t.ctx.settle();
    expect(matchState(t)).toBe('OUTREACH_SENT');
    const answer = t.ctx.memory.OutreachMessage.find((m) => m.kind === 'AGENT_ANSWER')!;
    expect(answer.direction).toBe('OUTBOUND');
    expect(answer.body).toContain('EUR 90000-120000');
    expect(answer.body).toMatch(/Berlin/);
    const runs = t.ctx.memory.AgentRun.filter((r) => r.agentName === 'ReachoutAgent');
    expect(runs).toHaveLength(3); // compose + classify + answer
  });

  it('expired schedule token -> 410, unknown token -> 404', async () => {
    await setup();
    seed(t);
    const thread = await approveAndSend(t);
    await t.app.inject({ method: 'POST', url: `/api/outreach/threads/${thread.id}/simulate-reply`, payload: { intent: 'POSITIVE_ACK' } });
    await t.ctx.settle();
    const token = linkToken(t.ctx.memory.OutreachMessage.find((m) => m.kind === 'SLOT_LINK')!, 'scheduleUrl');
    const slotId = t.ctx.memory.InterviewSlot[0]!.id;
    expect((await t.app.inject({ method: 'GET', url: '/api/schedule/nope' })).statusCode).toBe(404);
    t.ctx.advanceTime(73 * 3_600_000);
    const res = await t.app.inject({ method: 'GET', url: `/api/schedule/${token}` });
    expect(res.statusCode).toBe(410);
    expect(res.json().error.code).toBe('LINK_EXPIRED');
    const book = await t.app.inject({ method: 'POST', url: `/api/schedule/${token}`, payload: { slotId } });
    expect(book.statusCode).toBe(410);
    expect(matchState(t)).toBe('ACKNOWLEDGED');
  });

  it('double-booking the same slot by two candidates -> 409', async () => {
    await setup();
    seed(t);
    // second candidate/match for the same job
    t.ctx.memory.SourcedCandidate.push({ ...t.ctx.memory.SourcedCandidate[0]!, id: 'cand-2', dedupeKey: 'x', fullName: 'Jon Doe', email: 'jon@example.com' });
    t.ctx.memory.JobMatch.push({ ...t.ctx.memory.JobMatch[0]!, id: 'match-2', candidateId: 'cand-2' });
    const t1 = await approveAndSend(t, 'match-1');
    const t2 = await approveAndSend(t, 'match-2');
    for (const th of [t1, t2]) {
      await t.app.inject({ method: 'POST', url: `/api/outreach/threads/${th.id}/simulate-reply`, payload: { intent: 'POSITIVE_ACK' } });
    }
    await t.ctx.settle();
    expect(t.ctx.memory.InterviewSlot).toHaveLength(6); // second link reuses the free slots
    const [a, b] = t.ctx.memory.OutreachThread.map((x) =>
      linkToken(t.ctx.memory.OutreachMessage.find((m) => m.threadId === x.id && m.kind === 'SLOT_LINK')!, 'scheduleUrl'),
    );
    const slotId = t.ctx.memory.InterviewSlot[0]!.id;
    expect((await t.app.inject({ method: 'POST', url: `/api/schedule/${a}`, payload: { slotId } })).statusCode).toBe(200);
    const clash = await t.app.inject({ method: 'POST', url: `/api/schedule/${b}`, payload: { slotId } });
    expect(clash.statusCode).toBe(409);
    expect(matchState(t, 'match-2')).toBe('ACKNOWLEDGED');
    // match-2's picker no longer offers the booked slot
    const view = (await t.app.inject({ method: 'GET', url: `/api/schedule/${b}` })).json();
    expect(view.slots.map((s: { id: string }) => s.id)).not.toContain(slotId);
  });

  it('validates request bodies', async () => {
    await setup();
    seed(t);
    const thread = await approveAndSend(t);
    expect((await t.app.inject({ method: 'POST', url: `/api/outreach/threads/${thread.id}/simulate-reply`, payload: { intent: 'MAYBE' } })).statusCode).toBe(400);
    expect((await t.app.inject({ method: 'POST', url: `/api/outreach/threads/${thread.id}/reply`, payload: {} })).statusCode).toBe(400);
    expect((await t.app.inject({ method: 'GET', url: '/api/outreach/threads/missing' })).statusCode).toBe(404);
  });
});

describe('outreach - deterministic helpers', () => {
  it('classifies replies', () => {
    expect(classifyReply("Sounds great, I'm interested! What are the next steps?").intent).toBe('POSITIVE_ACK');
    expect(classifyReply("Thanks but I'm not interested.").intent).toBe('DECLINE');
    expect(classifyReply('Is this role remote? What is the salary range?').intent).toBe('QUESTION');
    for (const intent of ['POSITIVE_ACK', 'DECLINE', 'QUESTION'] as const) {
      expect(classifyReply(cannedReply(intent, { firstName: 'A', jobTitle: 'Engineer', client: 'Acme' })).intent).toBe(intent);
    }
  });

  it('generates 6 slots over the next 3 business days', () => {
    const slots = generateSlotTimes(NOW); // Friday
    expect(slots).toHaveLength(6);
    expect(slots.map((d) => d.getUTCDay())).toEqual([1, 1, 2, 2, 3, 3]);
  });
});
