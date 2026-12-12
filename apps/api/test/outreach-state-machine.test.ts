/**
 * Required suite #3: two-step outreach state machine
 *   HITL approve -> OUTREACH_SENT (Stage 4A) -> POSITIVE_ACK -> ACKNOWLEDGED + schedule link (Stage 4B)
 *   -> slot booking -> SLOT_SELECTED (+ interview token the interview feature resolves).
 * Duplicate approvals / OUTREACH_APPROVED / CANDIDATE_REPLIED deliveries must never double-email.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EVENTS } from '../src/core/contracts';
import { DEMO_RECRUITER } from '../src/core/seed/demo-data';
import { agentRunsFor, approve, get, matchState, onboardDemoJobs, pendingMatches, post, simulateReply, threadFor, type Json } from './flows';
import { buildTestApp, type TestApp } from './helpers';

let t: TestApp;
let pending: Json[];

beforeEach(async () => {
  t = await buildTestApp();
  await onboardDemoJobs(t);
  pending = await pendingMatches(t);
  expect(pending.length).toBeGreaterThanOrEqual(3);
});
afterEach(() => t.close());

const outbound = (threadId: string, kind?: string) =>
  t.ctx.memory.OutreachMessage.filter((m) => m.threadId === threadId && m.direction === 'OUTBOUND' && (!kind || m.kind === kind));

describe('outreach state machine', () => {
  it('OUTREACH_SENT -> ACKNOWLEDGED -> SLOT_SELECTED, with a personalised email, a time-bound link and a booking', async () => {
    const match = pending[0]!;
    const candidate = t.ctx.memory.SourcedCandidate.find((c) => c.id === match.candidateId)!;

    // HITL gate 1: approval only records the decision; the state moves when outreach actually sends.
    const approved = await post(t, `/matches/${match.id}/approve`, { recruiter: DEMO_RECRUITER }, 200);
    expect(approved.state).toBe('PENDING_HITL_APPROVAL');
    expect(approved.approvedBy).toBe(DEMO_RECRUITER);
    await t.ctx.settle();
    expect(await matchState(t, match.id)).toBe('OUTREACH_SENT');

    // Stage 4A: one personalised email in the candidate inbox simulator.
    const thread = await threadFor(t, match.id);
    expect(thread.state).toBe('OUTREACH_SENT');
    const [initial] = outbound(thread.id, 'INITIAL_OUTREACH');
    expect(outbound(thread.id)).toHaveLength(1);
    expect(initial!.body).toContain(candidate.fullName.split(' ')[0]);
    expect(initial!.body).toContain(match.jobTitle);
    expect(agentRunsFor(t, 'ReachoutAgent').some((r) => r.matchId === match.id)).toBe(true);

    // Stage 4B: candidate acknowledges -> classified POSITIVE_ACK -> ACKNOWLEDGED + slot link.
    const reply = await simulateReply(t, thread.id, 'POSITIVE_ACK');
    expect(reply.message.direction).toBe('INBOUND');
    expect(await matchState(t, match.id)).toBe('ACKNOWLEDGED');
    const after = await get(t, `/outreach/threads/${thread.id}`);
    const inbound = after.messages.find((m: Json) => m.id === reply.message.id);
    expect(inbound.intent).toBe('POSITIVE_ACK');
    expect(after.scheduleToken).toBeTruthy();
    expect(after.scheduleUrl).toBe(`${t.ctx.config.webBaseUrl}/schedule/${after.scheduleToken}`);
    const [link] = outbound(thread.id, 'SLOT_LINK');
    expect(link!.body).toContain(after.scheduleUrl);

    // Slot picker.
    const schedule = await get(t, `/schedule/${after.scheduleToken}`);
    expect(schedule.job).toMatchObject({ id: match.jobId, title: match.jobTitle });
    expect(new Date(schedule.expiresAt).getTime() - t.ctx.clock().getTime()).toBe(t.ctx.config.scheduleLinkTtlHours * 3_600_000);
    expect(schedule.booked).toBeNull();
    expect(schedule.slots.length).toBeGreaterThan(2);
    for (const s of schedule.slots) expect(s).toEqual(expect.objectContaining({ id: expect.any(String), startsAt: expect.any(String), durationMinutes: 30, label: expect.any(String) }));

    const booking = await post(t, `/schedule/${after.scheduleToken}`, { slotId: schedule.slots[1].id }, 200);
    expect(booking.matchState).toBe('SLOT_SELECTED');
    expect(booking.slot.id).toBe(schedule.slots[1].id);
    expect(booking.interviewUrl).toBe(`${t.ctx.config.webBaseUrl}/interview/${booking.interviewToken}`);
    await t.ctx.settle();
    expect(await matchState(t, match.id)).toBe('SLOT_SELECTED');

    // Booked view + interview token resolves in the interview feature.
    const booked = await get(t, `/schedule/${after.scheduleToken}`);
    expect(booked.slots).toEqual([]);
    expect(booked.booked).toMatchObject({ id: booking.slot.id, interviewToken: booking.interviewToken });
    const interview = await get(t, `/interview/${booking.interviewToken}`);
    expect(interview).toMatchObject({ status: 'NOT_STARTED', matchState: 'SLOT_SELECTED', job: { id: match.jobId } });

    // A second booking is rejected; a confirmation email was sent exactly once.
    await post(t, `/schedule/${after.scheduleToken}`, { slotId: schedule.slots[2].id }, 409);
    expect(outbound(thread.id, 'BOOKING_CONFIRMATION')).toHaveLength(1);

    // The audit log tells the whole story in order.
    const trail = t.ctx.memory.AuditLog.filter((a) => a.entityId === match.id)
      .map((a) => (a.after as Json | null)?.state)
      .filter(Boolean);
    expect(trail.slice(-3)).toEqual(['OUTREACH_SENT', 'ACKNOWLEDGED', 'SLOT_SELECTED']);
  });

  it('duplicate approvals and replayed events never double-email', async () => {
    const match = pending[0]!;
    await approve(t, match.id);
    const thread = await threadFor(t, match.id);

    await post(t, `/matches/${match.id}/approve`, { recruiter: DEMO_RECRUITER }, 409);
    await t.ctx.eventBus.publish(EVENTS.OUTREACH_APPROVED, { matchId: match.id }, { idempotencyKey: `replay-1:${match.id}` });
    await t.ctx.eventBus.publish(EVENTS.OUTREACH_APPROVED, { matchId: match.id }, { idempotencyKey: `replay-2:${match.id}` });
    await t.ctx.settle();
    expect(t.ctx.memory.OutreachThread.filter((x) => x.matchId === match.id)).toHaveLength(1);
    expect(outbound(thread.id)).toHaveLength(1);

    const reply = await simulateReply(t, thread.id, 'POSITIVE_ACK');
    await t.ctx.eventBus.publish(EVENTS.CANDIDATE_REPLIED, { threadId: thread.id, messageId: reply.message.id }, { idempotencyKey: `replay:${reply.message.id}` });
    await t.ctx.settle();
    // A second, separate "yes!" reply must not produce a second slot link either.
    await post(t, `/outreach/threads/${thread.id}/reply`, { body: 'Yes, definitely interested - looking forward to it!' }, 201);
    await t.ctx.settle();

    expect(outbound(thread.id, 'INITIAL_OUTREACH')).toHaveLength(1);
    expect(outbound(thread.id, 'SLOT_LINK')).toHaveLength(1);
    expect(await matchState(t, match.id)).toBe('ACKNOWLEDGED');
    const classifyRuns = agentRunsFor(t, 'ReachoutAgent').filter((r) => r.matchId === match.id);
    expect(classifyRuns.length).toBeGreaterThanOrEqual(3); // compose + 2 classifications (replay was skipped)
  });

  it('DECLINE closes the thread and rejects; QUESTION gets an answer and keeps the state', async () => {
    const [declining, asking] = pending;
    await approve(t, declining!.id);
    await approve(t, asking!.id);

    const t1 = await threadFor(t, declining!.id);
    await simulateReply(t, t1.id, 'DECLINE');
    expect(await matchState(t, declining!.id)).toBe('REJECTED');
    expect((await get(t, `/outreach/threads/${t1.id}`)).status).toBe('CLOSED');
    expect(outbound(t1.id, 'DECLINE_CLOSE')).toHaveLength(1);
    await post(t, `/outreach/threads/${t1.id}/reply`, { body: 'Actually...' }, 409);

    const t2 = await threadFor(t, asking!.id);
    await simulateReply(t, t2.id, 'QUESTION');
    expect(await matchState(t, asking!.id)).toBe('OUTREACH_SENT');
    expect(outbound(t2.id, 'AGENT_ANSWER')).toHaveLength(1);
    expect(outbound(t2.id, 'SLOT_LINK')).toHaveLength(0);
  });

  it('schedule links: unknown -> 404, expired -> 410', async () => {
    const match = pending[0]!;
    await approve(t, match.id);
    const thread = await threadFor(t, match.id);
    await simulateReply(t, thread.id, 'POSITIVE_ACK');
    const { scheduleToken } = await get(t, `/outreach/threads/${thread.id}`);

    const unknown = await get(t, '/schedule/not-a-real-token', 404);
    expect(unknown.error.code).toBe('NOT_FOUND');

    t.ctx.advanceTime((t.ctx.config.scheduleLinkTtlHours + 1) * 3_600_000);
    const gone = await get(t, `/schedule/${scheduleToken}`, 410);
    expect(gone.error.code).toBe('LINK_EXPIRED');
    await post(t, `/schedule/${scheduleToken}`, { slotId: 'whatever' }, 410);
  });
});
