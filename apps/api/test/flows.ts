/**
 * HTTP-level building blocks for the cross-feature suites. Every step goes through app.inject + the real
 * event bus / memory queues (ctx.settle()), never through feature internals.
 */
import { expect } from 'vitest';
import type { InjectOptions } from 'fastify';
import { DEMO_JOBS, DEMO_RECRUITER, strongAnswerScript, type DemoJobInput } from '../src/core/seed/demo-data';
import type { TestApp } from './helpers';

// Loosely-typed JSON payloads (tests assert on the fields they care about).
export type Json = Record<string, any>;

export async function api<T = Json>(t: TestApp, method: InjectOptions['method'], url: string, payload?: unknown, expected?: number): Promise<T> {
  const res = await t.app.inject({ method, url: `/api${url}`, ...(payload !== undefined ? { payload: payload as object } : {}) });
  if (expected !== undefined) expect(res.statusCode, `${method} ${url}: ${res.body}`).toBe(expected);
  else expect(res.statusCode, `${method} ${url}: ${res.body}`).toBeLessThan(300);
  return (res.body ? res.json() : {}) as T;
}

export const get = <T = Json>(t: TestApp, url: string, expected?: number) => api<T>(t, 'GET', url, undefined, expected);
export const post = <T = Json>(t: TestApp, url: string, body: unknown = {}, expected?: number) => api<T>(t, 'POST', url, body, expected);

export async function createJob(t: TestApp, input: DemoJobInput): Promise<Json> {
  const job = await post(t, '/jobs', input, 201);
  expect(job.state).toBe('ACTIVE_SOURCING');
  return job;
}

/** Onboards the three demo jobs (the 3rd JOB_ONBOARDED trips the default batch threshold) and settles. */
export async function onboardDemoJobs(t: TestApp): Promise<Json[]> {
  const jobs: Json[] = [];
  for (const input of DEMO_JOBS) jobs.push(await createJob(t, input));
  await t.ctx.settle();
  return jobs;
}

export async function matches(t: TestApp, filter: { jobId?: string; state?: string } = {}): Promise<Json[]> {
  const qs = new URLSearchParams(Object.entries(filter).filter(([, v]) => v) as [string, string][]).toString();
  return (await get<{ items: Json[] }>(t, `/matches${qs ? `?${qs}` : ''}`)).items;
}

export async function pendingMatches(t: TestApp, jobId?: string): Promise<Json[]> {
  return (await matches(t, { jobId, state: 'PENDING_HITL_APPROVAL' })).sort((a, b) => b.overallScore - a.overallScore);
}

export const matchState = async (t: TestApp, matchId: string) => (await get(t, `/matches/${matchId}`)).state as string;

export async function approve(t: TestApp, matchId: string): Promise<Json> {
  const m = await post(t, `/matches/${matchId}/approve`, { recruiter: DEMO_RECRUITER, note: 'Strong evidence' }, 200);
  await t.ctx.settle();
  return m;
}

export async function threadFor(t: TestApp, matchId: string): Promise<Json> {
  const summary = (await get<{ items: Json[] }>(t, '/inbox')).items.find((x) => x.matchId === matchId);
  expect(summary, `no inbox thread for match ${matchId}`).toBeTruthy();
  return get(t, `/outreach/threads/${summary!.id}`);
}

export async function simulateReply(t: TestApp, threadId: string, intent: 'POSITIVE_ACK' | 'DECLINE' | 'QUESTION'): Promise<Json> {
  const res = await post(t, `/outreach/threads/${threadId}/simulate-reply`, { intent }, 201);
  await t.ctx.settle();
  return res;
}

/** approve -> OUTREACH_SENT -> POSITIVE_ACK -> ACKNOWLEDGED -> book first slot -> SLOT_SELECTED. */
export async function driveToSlotSelected(t: TestApp, matchId: string): Promise<{ threadId: string; scheduleToken: string; interviewToken: string }> {
  await approve(t, matchId);
  const thread = await threadFor(t, matchId);
  await simulateReply(t, thread.id, 'POSITIVE_ACK');
  const { scheduleToken } = await get(t, `/outreach/threads/${thread.id}`);
  expect(scheduleToken).toBeTruthy();
  const schedule = await get(t, `/schedule/${scheduleToken}`);
  const booking = await post(t, `/schedule/${scheduleToken}`, { slotId: schedule.slots[0].id }, 200);
  await t.ctx.settle();
  return { threadId: thread.id, scheduleToken, interviewToken: booking.interviewToken };
}

/** Runs the chat interview to completion; returns the transcript size and the score. */
export async function runInterview(t: TestApp, token: string, answer: (question: string) => string) {
  let turn = await post(t, `/interview/${token}/start`, {}, 200);
  const sessionId = turn.sessionId as string;
  const maxTurns = turn.maxTurns as number;
  let answers = 0;
  while (!turn.done) {
    turn = await post(t, `/interview/${token}/messages`, { content: answer(turn.reply) }, 200);
    answers++;
    expect(answers).toBeLessThanOrEqual(8);
  }
  await t.ctx.settle();
  const score = await get(t, `/interview/sessions/${sessionId}/score`, 200);
  return { sessionId, maxTurns, answers, score };
}

export async function strongScriptFor(t: TestApp, matchId: string) {
  const m = await get(t, `/matches/${matchId}`);
  const job = await get(t, `/jobs/${m.jobId}`);
  return strongAnswerScript(job.criteria.mustHaveSkills);
}

export const agentRunsFor = (t: TestApp, agentName: string) => t.ctx.memory.AgentRun.filter((r) => r.agentName === agentName);
