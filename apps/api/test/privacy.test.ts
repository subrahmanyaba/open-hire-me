/**
 * Privacy hardening (docs/CONTRACTS.md section 13.3): hashed candidate-link tokens, interview link expiry and
 * revocation, candidate erasure (DELETE /api/candidates/:id) and the PII retention job.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MemoryQueue } from '@platform/shared';
import { hashToken } from '../src/core/contracts';
import { DEMO_ADMIN, DEMO_RECRUITER } from '../src/core/seed/demo-data';
import { CANDIDATE_ERASED, PRIVACY_QUEUE, RETENTION_ACTOR, RETENTION_CRON_KEY, runRetentionSweep } from '../src/core/privacy/index';
import { driveToSlotSelected, get, onboardDemoJobs, pendingMatches, post, runInterview, strongScriptFor, type Json } from './flows';
import { buildTestApp, type TestApp } from './helpers';

let t: TestApp;
let pending: Json[];

beforeEach(async () => {
  t = await buildTestApp();
  await onboardDemoJobs(t);
  pending = await pendingMatches(t);
});
afterEach(() => t.close());

const DAY = 86_400_000;
const candidateOf = (matchId: string) => {
  const match = t.ctx.memory.JobMatch.find((m) => m.id === matchId)!;
  return t.ctx.memory.SourcedCandidate.find((c) => c.id === match.candidateId)!;
};
const req = async (method: 'GET' | 'POST' | 'DELETE', url: string, role?: 'admin' | 'recruiter' | 'client', payload?: object) =>
  t.app.inject({ method, url: `/api${url}`, ...(role ? { headers: await t.authHeader(role) } : {}), ...(payload ? { payload } : {}) });

describe('candidate link tokens are stored hashed', () => {
  it('only SHA-256 hashes are persisted; the emailed links still book and open the interview', async () => {
    const matchId = pending[0]!.id as string;
    const { threadId, scheduleToken, interviewToken } = await driveToSlotSelected(t, matchId);

    const thread = t.ctx.memory.OutreachThread.find((x) => x.id === threadId)!;
    expect(thread.scheduleTokenHash).toBe(hashToken(scheduleToken));
    const slot = t.ctx.memory.InterviewSlot.find((s) => s.bookedMatchId === matchId)!;
    expect(slot.interviewTokenHash).toBe(hashToken(interviewToken));
    // Pre-warm created the session from the slot id (no token in the event) with the hash only.
    const session = t.ctx.memory.InterviewSession.find((s) => s.matchId === matchId)!;
    expect(session.interviewTokenHash).toBe(hashToken(interviewToken));

    // No raw token in any token column, event, queue payload, audit row or agent run.
    const stored = JSON.stringify({
      threads: t.ctx.memory.OutreachThread,
      slots: t.ctx.memory.InterviewSlot,
      sessions: t.ctx.memory.InterviewSession,
      outbox: t.ctx.memory.OutboxEvent,
      audit: t.ctx.memory.AuditLog,
      runs: t.ctx.memory.AgentRun,
      deadLetters: t.ctx.memory.DeadLetter,
    });
    for (const raw of [scheduleToken, interviewToken]) expect(stored).not.toContain(raw);

    // The only copy of the raw links is the delivered email.
    const kinds = t.ctx.memory.OutreachMessage.filter((m) => m.threadId === threadId && (m.body.includes(scheduleToken) || m.body.includes(interviewToken))).map((m) => m.kind);
    expect(kinds.sort()).toEqual(['BOOKING_CONFIRMATION', 'SLOT_LINK']);

    // Staff thread view never returns hashes; candidate links keep working.
    const detail = await get(t, `/outreach/threads/${threadId}`);
    expect(detail).not.toHaveProperty('scheduleTokenHash');
    expect(detail.bookedSlot.interviewUrl).toContain(interviewToken);
    expect((await get(t, `/schedule/${scheduleToken}`)).booked.interviewToken).toBe(interviewToken);
    expect((await get(t, `/interview/${interviewToken}`)).status).toBe('NOT_STARTED');
    expect((await req('GET', `/interview/${hashToken(interviewToken)}`)).statusCode).toBe(404); // the hash is not a credential
  });
});

describe('interview link expiry and revocation', () => {
  it('expired link -> 410 LINK_EXPIRED; the completed interview stays readable to staff', async () => {
    const matchId = pending[0]!.id as string;
    const { interviewToken } = await driveToSlotSelected(t, matchId);
    const { sessionId } = await runInterview(t, interviewToken, await strongScriptFor(t, matchId));
    const session = t.ctx.memory.InterviewSession.find((s) => s.id === sessionId)!;
    expect(session.linkExpiresAt!.getTime()).toBeGreaterThanOrEqual(t.ctx.clock().getTime() + 168 * 3_600_000);

    t.ctx.setNow(new Date(session.linkExpiresAt!.getTime() + 1));
    for (const res of [await req('GET', `/interview/${interviewToken}`), await req('POST', `/interview/${interviewToken}/start`)]) {
      expect(res.statusCode).toBe(410);
      expect(res.json().error.code).toBe('LINK_EXPIRED');
    }
    // (fresh staff JWT: the default recruiter token expired with the clock jump)
    const score = await req('GET', `/interview/sessions/${sessionId}/score`, 'admin');
    expect(score.statusCode).toBe(200);
    expect(score.json().caliberScore).toBeGreaterThan(0);
  });

  it('a booked link expires even before the session exists (no pre-warm)', async () => {
    const matchId = pending[0]!.id as string;
    const { interviewToken } = await driveToSlotSelected(t, matchId);
    // Simulate a link whose session was never created.
    t.ctx.memory.InterviewSession.splice(0, t.ctx.memory.InterviewSession.length);
    t.ctx.advanceTime(60 * DAY);
    const res = await req('GET', `/interview/${interviewToken}`);
    expect(res.statusCode).toBe(410);
    expect(res.json().error.code).toBe('LINK_EXPIRED');
    expect(t.ctx.memory.InterviewSession).toHaveLength(0);
  });

  it('revoke-link: staff only, audited once, then 410 LINK_REVOKED', async () => {
    const matchId = pending[0]!.id as string;
    const { interviewToken } = await driveToSlotSelected(t, matchId);
    const view = await get(t, `/interview/${interviewToken}`);

    expect((await req('POST', `/interviews/${view.sessionId}/revoke-link`, 'client')).statusCode).toBe(403);
    expect((await t.app.inject({ method: 'POST', url: `/api/interviews/${view.sessionId}/revoke-link`, headers: { authorization: '' } })).statusCode).toBe(401);
    expect((await req('POST', '/interviews/nope/revoke-link', 'recruiter')).statusCode).toBe(404);

    const res = await req('POST', `/interviews/${view.sessionId}/revoke-link`, 'recruiter');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ sessionId: view.sessionId, matchId, linkRevokedBy: DEMO_RECRUITER, alreadyRevoked: false });

    for (const r of [
      await req('GET', `/interview/${interviewToken}`),
      await req('POST', `/interview/${interviewToken}/start`),
      await req('POST', `/interview/${interviewToken}/messages`, undefined, { content: 'hello' }),
    ]) {
      expect(r.statusCode).toBe(410);
      expect(r.json().error.code).toBe('LINK_REVOKED');
    }

    const again = await req('POST', `/interviews/${view.sessionId}/revoke-link`, 'admin');
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ alreadyRevoked: true, linkRevokedBy: DEMO_RECRUITER });
    const audits = t.ctx.memory.AuditLog.filter((a) => a.action === 'INTERVIEW_LINK_REVOKED');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actor: DEMO_RECRUITER, entityType: 'InterviewSession', entityId: view.sessionId });
  });
});

describe('DELETE /api/candidates/:id (erasure)', () => {
  it('admin only; removes the PII from every store collection, keeps scores/states/audit; idempotent', async () => {
    const matchId = pending[0]!.id as string;
    const { threadId, interviewToken } = await driveToSlotSelected(t, matchId);
    const { sessionId } = await runInterview(t, interviewToken, await strongScriptFor(t, matchId));
    await t.ctx.settle();
    // A question in the inbox too, so inbound candidate text exists.
    await post(t, `/outreach/threads/${threadId}/reply`, { body: 'Thanks! One more question about the team.' }, 201);
    await t.ctx.settle();

    const candidate = candidateOf(matchId);
    const { id: candidateId, fullName, email } = { ...candidate };
    expect(email).toBeTruthy();
    const scan = () => JSON.stringify(t.ctx.memory).toLowerCase();
    expect(scan()).toContain(fullName.toLowerCase());
    expect(scan()).toContain(email!.toLowerCase());
    const before = {
      match: { ...t.ctx.memory.JobMatch.find((m) => m.id === matchId)! },
      session: { ...t.ctx.memory.InterviewSession.find((s) => s.id === sessionId)! },
      report: t.ctx.memory.ClientReport.find((r) => r.matchId === matchId),
      audits: t.ctx.memory.AuditLog.length,
    };
    expect(before.report).toBeTruthy();

    expect((await req('DELETE', `/candidates/${candidateId}`, 'recruiter')).statusCode).toBe(403);
    expect((await req('DELETE', `/candidates/${candidateId}`, 'client')).statusCode).toBe(403);
    expect((await req('DELETE', '/candidates/unknown-id', 'admin')).statusCode).toBe(404);

    const res = await req('DELETE', `/candidates/${candidateId}`, 'admin');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ candidateId, alreadyErased: false });

    // Whole-store scan: neither the email nor the full name survives anywhere.
    const after = scan();
    expect(after).not.toContain(email!.toLowerCase());
    expect(after).not.toContain(fullName.toLowerCase());

    // Tombstone + what is kept.
    const erased = candidateOf(matchId);
    expect(erased).toMatchObject({ erasedAt: expect.any(Date), email: null, profileUrl: null, fullName: 'Erased candidate', embeddingJson: null });
    const match = t.ctx.memory.JobMatch.find((m) => m.id === matchId)!;
    expect(match).toMatchObject({ state: before.match.state, overallScore: before.match.overallScore, verdict: before.match.verdict });
    expect(match.scores).toBeTruthy();
    const session = t.ctx.memory.InterviewSession.find((s) => s.id === sessionId)!;
    expect(session).toMatchObject({ caliberScore: before.session.caliberScore, status: 'COMPLETED' });
    expect(session.scoreBreakdown).toEqual(before.session.scoreBreakdown);
    expect(t.ctx.memory.InterviewMessage.filter((m) => m.sessionId === sessionId && m.role === 'CANDIDATE').every((m) => m.content === '[erased]')).toBe(true);
    expect(t.ctx.memory.OutreachMessage.filter((m) => m.threadId === threadId).every((m) => m.body === '[erased]')).toBe(true);
    const report = t.ctx.memory.ClientReport.find((r) => r.matchId === matchId)!;
    expect((report.brief as Json).candidate).toMatchObject({ candidateId, erased: true });
    expect(report.caliberScore).toBe(before.report!.caliberScore);
    expect(t.ctx.memory.AuditLog.length).toBe(before.audits + 1); // nothing deleted, one row added

    const audit = t.ctx.memory.AuditLog.filter((a) => a.action === CANDIDATE_ERASED);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor: DEMO_ADMIN, entityType: 'SourcedCandidate', entityId: candidateId });

    // Candidate links are dead; staff views still work.
    expect((await req('GET', `/interview/${interviewToken}`)).statusCode).toBe(410);
    expect((await get(t, `/interview/sessions/${sessionId}/score`, 200)).caliberScore).toBe(before.session.caliberScore);
    expect((await get(t, `/matches/${matchId}`, 200)).state).toBe(before.match.state);

    // Idempotent.
    const second = await req('DELETE', `/candidates/${candidateId}`, 'admin');
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ candidateId, alreadyErased: true });
    expect(t.ctx.memory.AuditLog.filter((a) => a.action === CANDIDATE_ERASED)).toHaveLength(1);
  });

  it('an erased candidate is not contacted again', async () => {
    const matchId = pending[0]!.id as string;
    const candidate = candidateOf(matchId);
    expect((await req('DELETE', `/candidates/${candidate.id}`, 'admin')).statusCode).toBe(200);
    await post(t, `/matches/${matchId}/approve`, { note: 'ok' }, 200);
    await t.ctx.settle();
    expect(t.ctx.memory.OutreachThread.some((x) => x.matchId === matchId)).toBe(false);
  });
});

describe('PII retention job', () => {
  it('erases only candidates whose matches are all terminal and idle past PII_RETENTION_DAYS', async () => {
    expect(t.ctx.config.piiRetentionDays).toBe(180);
    const byCandidate = new Map<string, string[]>();
    for (const m of t.ctx.memory.JobMatch) byCandidate.set(m.candidateId, [...(byCandidate.get(m.candidateId) ?? []), m.id]);
    const ids = [...byCandidate.keys()];
    const [terminal, active, recent] = ids;
    expect(recent).toBeTruthy();
    const setMatches = (cid: string, state: 'REJECTED' | 'PENDING_HITL_APPROVAL' | 'HIRED') => {
      for (const m of t.ctx.memory.JobMatch.filter((x) => x.candidateId === cid)) m.state = state;
    };
    setMatches(terminal!, 'REJECTED');
    setMatches(active!, 'PENDING_HITL_APPROVAL');
    setMatches(recent!, 'HIRED');

    // Nothing is old enough yet.
    expect(await runRetentionSweep(t.ctx)).toEqual([]);

    t.ctx.advanceTime(181 * DAY);
    // `recent` had activity inside the window.
    for (const m of t.ctx.memory.JobMatch.filter((x) => x.candidateId === recent)) m.updatedAt = t.ctx.clock();

    // Fire the real cron (repeatable job on the privacy queue).
    await (t.ctx.queue.queues.get(PRIVACY_QUEUE) as MemoryQueue<unknown>).triggerRepeat(RETENTION_CRON_KEY);
    await t.ctx.settle();

    const erasedIds = new Set(t.ctx.memory.SourcedCandidate.filter((c) => c.erasedAt).map((c) => c.id));
    expect(erasedIds.has(terminal!)).toBe(true);
    expect(erasedIds.has(active!)).toBe(false);
    expect(erasedIds.has(recent!)).toBe(false);
    // Every erased candidate really was eligible: all of its matches terminal.
    for (const id of erasedIds) {
      expect(t.ctx.memory.JobMatch.filter((m) => m.candidateId === id).every((m) => m.state === 'REJECTED' || m.state === 'HIRED')).toBe(true);
    }
    const audits = t.ctx.memory.AuditLog.filter((a) => a.action === CANDIDATE_ERASED);
    expect(audits.length).toBe(erasedIds.size);
    expect(audits.every((a) => a.actor === RETENTION_ACTOR && (a.metadata as Json).reason === 'retention')).toBe(true);

    // PII_RETENTION_DAYS=0 turns the job off.
    for (const m of t.ctx.memory.JobMatch.filter((x) => x.candidateId === recent)) m.updatedAt = new Date(0);
    expect(await runRetentionSweep({ ...t.ctx, config: { ...t.ctx.config, piiRetentionDays: 0 } })).toEqual([]);
    expect(await runRetentionSweep(t.ctx)).toEqual([recent]);
  });
});
