/**
 * Outreach use-cases (Stage 4A initial reachout, Stage 4B reply handling, slot link + booking).
 * Every send is idempotent twice over: deterministic queue jobIds AND unique message idempotency keys,
 * plus compare-and-set state transitions.
 */
import { AppError, ConflictError, createToken, NotFoundError } from '@platform/shared';
import {
  EVENTS,
  hashToken,
  IDEMPOTENCY,
  MatchState,
  outboxMessage,
  QUEUES,
  tokenHashEquals,
  transitionMatch,
  type FeatureContext,
  type InterviewSlot,
  type OutreachMessage,
  type OutreachThread,
  type ReplyIntent,
} from '../../../core/contracts';
import { ReachoutAgent } from '../agent/reachout-agent';
import type { OutreachRepository } from '../repository/outreach-repository';
import { toCandidateDTO, toJobDTO, type OutreachCandidateDTO, type OutreachJobDTO } from './dto';
import {
  ACTOR,
  cannedReply,
  formatSlot,
  generateSlotTimes,
  interviewUrl,
  matchMachine,
  MESSAGE_KEYS,
  MessageKind,
  scheduleUrl,
  SLOT_DURATION_MINUTES,
  ThreadStatus,
} from './rules';

export const JOB_NAMES = {
  sendInitial: 'send-initial-outreach',
  handleReply: 'handle-candidate-reply',
  sendSlotLink: 'send-slot-link',
} as const;

export type OutreachJobData =
  | { kind: 'send-initial-outreach'; matchId: string }
  | { kind: 'handle-candidate-reply'; threadId: string; messageId: string }
  | { kind: 'send-slot-link'; matchId: string; threadId: string };

export interface SlotView {
  id: string;
  startsAt: string;
  durationMinutes: number;
  label: string;
}

/** Token at the end of a delivered link (`.../schedule/<token>` or `.../interview/<token>`). */
function tokenFromUrl(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  const token = url.split('/').at(-1);
  return token ? decodeURIComponent(token) : null;
}

/**
 * Candidate links are delivered once, in the outbound email (message body + metadata). Token columns hold only
 * SHA-256 hashes, so views recover the link from the delivered message and return it only while its hash is
 * still the live one (an erased / revoked / replaced link is never shown).
 */
function deliveredLink(
  messages: OutreachMessage[],
  kind: string,
  key: 'scheduleUrl' | 'interviewUrl',
  liveHash: string | null,
): { url: string; token: string } | null {
  if (!liveHash) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.kind !== kind || !m.metadata || typeof m.metadata !== 'object' || Array.isArray(m.metadata)) continue;
    const url = (m.metadata as Record<string, unknown>)[key];
    const token = tokenFromUrl(url);
    if (token && tokenHashEquals(hashToken(token), liveHash)) return { url: url as string, token };
  }
  return null;
}

export class OutreachService {
  readonly agent: ReachoutAgent;

  constructor(
    private readonly ctx: FeatureContext,
    private readonly repo: OutreachRepository,
  ) {
    this.agent = new ReachoutAgent({ llm: ctx.llm, agentRuns: ctx.agentRuns, clock: ctx.clock });
  }

  private get queue() {
    return this.ctx.queue<OutreachJobData>(QUEUES.OUTREACH);
  }

  private async loadContext(matchId: string): Promise<{ job: OutreachJobDTO; candidate: OutreachCandidateDTO } | null> {
    const match = await this.repo.getMatch(matchId);
    if (!match) return null;
    const [job, candidate] = await Promise.all([this.repo.getJob(match.jobId), this.repo.getCandidate(match.candidateId)]);
    // An erased candidate (privacy tombstone) is never contacted again.
    if (!job || !candidate || candidate.erasedAt) return null;
    return { job: toJobDTO(job), candidate: toCandidateDTO(candidate) };
  }

  // -------------------------------------------------------------------------
  // Event -> queue
  // -------------------------------------------------------------------------

  enqueueInitial(matchId: string) {
    return this.queue.add(JOB_NAMES.sendInitial, { kind: 'send-initial-outreach', matchId }, { jobId: IDEMPOTENCY.outreachInitial(matchId) });
  }

  enqueueReply(threadId: string, messageId: string) {
    return this.queue.add(JOB_NAMES.handleReply, { kind: 'handle-candidate-reply', threadId, messageId }, { jobId: IDEMPOTENCY.reply(messageId) });
  }

  async process(data: OutreachJobData): Promise<unknown> {
    switch (data.kind) {
      case 'send-initial-outreach':
        return this.sendInitialOutreach(data.matchId);
      case 'handle-candidate-reply':
        return this.handleReply(data.threadId, data.messageId);
      case 'send-slot-link':
        return this.sendSlotLink(data.matchId, data.threadId);
    }
  }

  // -------------------------------------------------------------------------
  // Stage 4A
  // -------------------------------------------------------------------------

  async sendInitialOutreach(matchId: string): Promise<{ status: 'sent' | 'skipped'; reason?: string; threadId?: string }> {
    const existing = await this.repo.findThreadByMatch(matchId);
    if (existing) {
      // Retry after a crash between "email sent" and the state change: finish the transition, never re-send.
      await this.completeInitialTransition(matchId, existing.id);
      return { status: 'skipped', reason: 'already-sent', threadId: existing.id };
    }

    const match = await this.repo.getMatch(matchId);
    if (!match) return { status: 'skipped', reason: 'match-not-found' };
    if (match.state !== MatchState.PENDING_HITL_APPROVAL || !match.approvedBy) {
      await this.ctx.audit.log({
        actor: ACTOR,
        action: 'OUTREACH_SKIPPED',
        entityType: 'JobMatch',
        entityId: matchId,
        metadata: { state: match.state, approvedBy: match.approvedBy, reason: 'not approved / wrong state' },
      });
      return { status: 'skipped', reason: 'not-eligible' };
    }
    matchMachine.assert(match.state, MatchState.OUTREACH_SENT);
    const loaded = await this.loadContext(matchId);
    if (!loaded) return { status: 'skipped', reason: 'job-or-candidate-missing' };
    const { job, candidate } = loaded;

    const email = await this.agent.compose(job, candidate, { jobId: job.id, candidateId: candidate.id, matchId, batchId: match.batchId });

    const thread = await this.repo.createThread({
      matchId,
      jobId: job.id,
      candidateId: candidate.id,
      candidateName: candidate.fullName,
      candidateEmail: candidate.email,
      subject: email.subject,
      status: ThreadStatus.OPEN,
    });
    if (!thread) return { status: 'skipped', reason: 'already-sent' }; // concurrent delivery won the race

    const { message } = await this.repo.addMessage({
      threadId: thread.id,
      direction: 'OUTBOUND',
      kind: MessageKind.INITIAL_OUTREACH,
      subject: email.subject,
      body: email.body,
      idempotencyKey: MESSAGE_KEYS.initial(matchId),
      metadata: { personalizationFacts: email.personalizationFacts, referencedRequirements: email.referencedRequirements },
    });
    await this.repo.updateThread(thread.id, { lastMessageAt: message.createdAt });

    await this.markOutreachSent(matchId, { threadId: thread.id, messageId: message.id, approvedBy: match.approvedBy, subject: email.subject });
    return { status: 'sent', threadId: thread.id };
  }

  /** PENDING_HITL_APPROVAL -> OUTREACH_SENT with its audit row, atomically. */
  private async markOutreachSent(matchId: string, metadata: Record<string, unknown>): Promise<boolean> {
    const res = await transitionMatch(this.ctx, {
      feature: 'outreach',
      matchId,
      from: MatchState.PENDING_HITL_APPROVAL,
      to: MatchState.OUTREACH_SENT,
      audit: {
        actor: ACTOR,
        action: 'OUTREACH_SENT',
        before: { state: MatchState.PENDING_HITL_APPROVAL },
        after: { state: MatchState.OUTREACH_SENT },
        metadata,
      },
    });
    if (!res.ok) {
      await this.ctx.audit.log({
        actor: ACTOR,
        action: 'OUTREACH_SENT',
        entityType: 'JobMatch',
        entityId: matchId,
        before: { state: MatchState.PENDING_HITL_APPROVAL },
        after: { state: res.match?.state ?? null },
        metadata: { ...metadata, warning: 'match was not PENDING_HITL_APPROVAL; state transition skipped' },
      });
    }
    return res.ok;
  }

  private async completeInitialTransition(matchId: string, threadId: string): Promise<void> {
    const match = await this.repo.getMatch(matchId);
    if (!match || match.state !== MatchState.PENDING_HITL_APPROVAL || !match.approvedBy) return;
    const initial = (await this.repo.listMessages(threadId)).find((m) => m.kind === MessageKind.INITIAL_OUTREACH);
    if (!initial) return;
    await this.markOutreachSent(matchId, { threadId, messageId: initial.id, approvedBy: match.approvedBy, resumed: true });
  }

  // -------------------------------------------------------------------------
  // Stage 4B - inbound replies
  // -------------------------------------------------------------------------

  /** Stores an INBOUND reply and publishes CANDIDATE_REPLIED (shared by /reply and /simulate-reply). */
  async recordReply(threadId: string, body: string, meta: Record<string, unknown> = {}): Promise<OutreachMessage> {
    const thread = await this.repo.getThread(threadId);
    if (!thread) throw new NotFoundError('OutreachThread', threadId);
    if (thread.status === ThreadStatus.CLOSED) throw new ConflictError('This conversation has been closed');
    // The inbound message and its CANDIDATE_REPLIED outbox row commit together.
    const { message } = await this.repo.addMessage(
      {
        threadId,
        direction: 'INBOUND',
        kind: MessageKind.CANDIDATE_REPLY,
        subject: `Re: ${thread.subject}`,
        body,
        metadata: meta,
      },
      { events: (m) => [outboxMessage(EVENTS.CANDIDATE_REPLIED, { threadId, messageId: m.id }, m.id)] },
    );
    await this.repo.updateThread(threadId, { lastMessageAt: message.createdAt });
    return message;
  }

  async simulateReply(threadId: string, intent: ReplyIntent): Promise<OutreachMessage> {
    const thread = await this.repo.getThread(threadId);
    if (!thread) throw new NotFoundError('OutreachThread', threadId);
    const job = await this.repo.getJob(thread.jobId);
    const firstName = (thread.candidateName ?? 'Candidate').split(/\s+/)[0] ?? 'Candidate';
    const body = cannedReply(intent, { firstName, jobTitle: job?.title ?? 'open', client: job?.client ?? 'your client' });
    return this.recordReply(threadId, body, { simulated: true, requestedIntent: intent });
  }

  async handleReply(threadId: string, messageId: string): Promise<{ intent: ReplyIntent | null; action: string }> {
    const [thread, inbound] = await Promise.all([this.repo.getThread(threadId), this.repo.getMessage(messageId)]);
    if (!thread || !inbound || inbound.direction !== 'INBOUND') return { intent: null, action: 'ignored' };
    const match = await this.repo.getMatch(thread.matchId);
    const loaded = await this.loadContext(thread.matchId);
    if (!match || !loaded) return { intent: null, action: 'context-missing' };
    const { job, candidate } = loaded;
    const scope = { jobId: job.id, candidateId: candidate.id, matchId: match.id };

    // A retried job finds the intent already stored: skip re-classification but resume the (idempotent)
    // follow-up, so a crash after classification can never strand the conversation.
    let intent: ReplyIntent;
    if (inbound.intent) {
      intent = inbound.intent;
    } else {
      const history = (await this.repo.listMessages(threadId)).filter((m) => m.id !== messageId).map((m) => `${m.direction}: ${m.body}`);
      const verdict = await this.agent.classify(job, candidate, inbound.body, history, scope);
      await this.repo.updateMessage(messageId, {
        intent: verdict.intent,
        intentConfidence: verdict.confidence,
        metadata: { ...((inbound.metadata as Record<string, unknown> | null) ?? {}), rationale: verdict.rationale },
      });
      await this.ctx.audit.log({
        actor: ACTOR,
        action: 'REPLY_CLASSIFIED',
        entityType: 'OutreachMessage',
        entityId: messageId,
        after: { intent: verdict.intent, confidence: verdict.confidence },
        metadata: { threadId, matchId: match.id, rationale: verdict.rationale },
      });
      intent = verdict.intent;
    }

    switch (intent) {
      case 'POSITIVE_ACK': {
        if (match.state === MatchState.OUTREACH_SENT) {
          await transitionMatch(this.ctx, {
            feature: 'outreach',
            matchId: match.id,
            from: MatchState.OUTREACH_SENT,
            to: MatchState.ACKNOWLEDGED,
            audit: {
              actor: ACTOR,
              action: 'STATE_CHANGED',
              before: { state: MatchState.OUTREACH_SENT },
              after: { state: MatchState.ACKNOWLEDGED },
              metadata: { trigger: 'POSITIVE_ACK', messageId },
            },
          });
        }
        const current = await this.repo.getMatch(match.id);
        if (current?.state !== MatchState.ACKNOWLEDGED) return { intent, action: 'no-transition' };
        await this.queue.add(
          JOB_NAMES.sendSlotLink,
          { kind: 'send-slot-link', matchId: match.id, threadId },
          { jobId: IDEMPOTENCY.slotLink(match.id) },
        );
        return { intent, action: 'slot-link-queued' };
      }
      case 'DECLINE': {
        // Outreach only owns the candidate-decline transitions (OUTREACH_SENT / ACKNOWLEDGED -> REJECTED).
        const owned: MatchState[] = [MatchState.OUTREACH_SENT, MatchState.ACKNOWLEDGED];
        // Resume: we already rejected on this decline (crash before the closing message) -> just finish.
        const resuming = match.state === MatchState.REJECTED && match.rejectedBy === ACTOR && thread.status !== ThreadStatus.CLOSED;
        if (!resuming) {
          if (!owned.includes(match.state) || !matchMachine.can(match.state, MatchState.REJECTED)) {
            return { intent, action: 'no-transition' };
          }
          const moved = await transitionMatch(this.ctx, {
            feature: 'outreach',
            matchId: match.id,
            from: match.state,
            to: MatchState.REJECTED,
            patch: { rejectedBy: ACTOR, rejectedAt: this.ctx.clock(), rejectedReason: 'Candidate declined' },
            audit: {
              actor: ACTOR,
              action: 'STATE_CHANGED',
              before: { state: match.state },
              after: { state: MatchState.REJECTED },
              metadata: { trigger: 'CANDIDATE_DECLINE', messageId },
            },
          });
          if (!moved.ok) return { intent, action: 'no-transition' };
        }
        const { message } = await this.repo.addMessage({
          threadId,
          direction: 'OUTBOUND',
          kind: MessageKind.DECLINE_CLOSE,
          subject: `Re: ${thread.subject}`,
          body: [
            `Hi ${candidate.firstName},`,
            '',
            `Thank you for letting me know - I completely understand, and I appreciate you taking the time to reply.`,
            `I've closed this out for the ${job.title} role with ${job.client} and won't follow up further about it.`,
            `If your situation changes, I'd be glad to reconnect. Wishing you all the best.`,
            '',
            'Best regards,',
            `Talent team on behalf of ${job.client}`,
          ].join('\n'),
          idempotencyKey: MESSAGE_KEYS.declineClose(match.id),
        });
        await this.repo.updateThread(threadId, { status: ThreadStatus.CLOSED, lastMessageAt: message.createdAt });
        return { intent, action: 'rejected' };
      }
      case 'QUESTION':
      default: {
        const answer = await this.agent.answer(job, candidate, inbound.body, scope);
        const { message } = await this.repo.addMessage({
          threadId,
          direction: 'OUTBOUND',
          kind: MessageKind.AGENT_ANSWER,
          subject: `Re: ${thread.subject}`,
          body: answer.answer,
          idempotencyKey: MESSAGE_KEYS.answer(messageId),
          metadata: { topics: answer.topics, inReplyTo: messageId },
        });
        await this.repo.updateThread(threadId, { lastMessageAt: message.createdAt });
        await this.ctx.audit.log({
          actor: ACTOR,
          action: 'QUESTION_ANSWERED',
          entityType: 'OutreachThread',
          entityId: threadId,
          metadata: { matchId: match.id, messageId: message.id, topics: answer.topics },
        });
        return { intent: 'QUESTION', action: 'answered' };
      }
    }
  }

  // -------------------------------------------------------------------------
  // Slot link
  // -------------------------------------------------------------------------

  async ensureFreeSlots(jobId: string): Promise<InterviewSlot[]> {
    const now = this.ctx.clock();
    const free = await this.repo.listFreeSlots(jobId, now);
    if (free.length > 0) return free;
    await this.repo.createSlots(generateSlotTimes(now).map((startsAt) => ({ jobId, startsAt, durationMinutes: SLOT_DURATION_MINUTES })));
    return this.repo.listFreeSlots(jobId, now);
  }

  async sendSlotLink(matchId: string, threadId: string): Promise<{ status: 'sent' | 'skipped'; url?: string }> {
    const [match, thread] = await Promise.all([this.repo.getMatch(matchId), this.repo.getThread(threadId)]);
    if (!match || !thread || match.state !== MatchState.ACKNOWLEDGED) return { status: 'skipped' };
    const loaded = await this.loadContext(matchId);
    if (!loaded) return { status: 'skipped' };
    const { job, candidate } = loaded;

    // The link email is sent once per match (idempotency key). On a retry the delivered link stays valid: never
    // rotate the token under an email that was already sent (only its hash is stored, so it cannot be re-sent).
    const sent = (await this.repo.listMessages(threadId)).find((m) => m.idempotencyKey === MESSAGE_KEYS.slotLink(matchId));
    if (sent) {
      const link = deliveredLink([sent], MessageKind.SLOT_LINK, 'scheduleUrl', thread.scheduleTokenHash);
      return { status: 'skipped', url: link?.url };
    }

    const now = this.ctx.clock();
    // Fresh token; only its SHA-256 hash is persisted. The raw token goes into the email below and nowhere else.
    const token = createToken(24);
    const expiresAt = new Date(now.getTime() + this.ctx.config.scheduleLinkTtlHours * 3_600_000);
    const slots = await this.ensureFreeSlots(job.id);
    const url = scheduleUrl(this.ctx.config.webBaseUrl, token);
    const preview = slots.slice(0, 3).map((s) => `  - ${formatSlot(s.startsAt)}`);

    // Persist the hash before the message so the link in the email always resolves.
    await this.repo.updateThread(threadId, { scheduleTokenHash: hashToken(token), scheduleTokenExpiresAt: expiresAt, status: ThreadStatus.AWAITING_SLOT });
    const { message, created } = await this.repo.addMessage({
      threadId,
      direction: 'OUTBOUND',
      kind: MessageKind.SLOT_LINK,
      subject: `Re: ${thread.subject} - pick your interview time`,
      body: [
        `Hi ${candidate.firstName},`,
        '',
        `Wonderful - thanks for your interest in the ${job.title} role with ${job.client}!`,
        `The next step is a ~30-minute chat interview. Please pick a time that works for you here:`,
        '',
        url,
        '',
        `A few of the open times:`,
        ...preview,
        '',
        `This link expires on ${formatSlot(expiresAt)}.`,
        '',
        'Best regards,',
        `Talent team on behalf of ${job.client}`,
      ].join('\n'),
      idempotencyKey: MESSAGE_KEYS.slotLink(matchId),
      metadata: { scheduleUrl: url, expiresAt: expiresAt.toISOString(), slotIds: slots.map((s) => s.id) },
    });
    await this.repo.updateThread(threadId, { lastMessageAt: message.createdAt });
    if (created) {
      await this.ctx.audit.log({
        actor: ACTOR,
        action: 'SLOT_LINK_SENT',
        entityType: 'OutreachThread',
        entityId: threadId,
        metadata: { matchId, expiresAt: expiresAt.toISOString(), freeSlots: slots.length },
      });
    }
    return { status: created ? 'sent' : 'skipped', url };
  }

  // -------------------------------------------------------------------------
  // Scheduling
  // -------------------------------------------------------------------------

  private async resolveToken(token: string): Promise<OutreachThread> {
    const thread = await this.repo.findThreadByScheduleTokenHash(hashToken(token));
    if (!thread) throw new NotFoundError('Schedule link');
    if (!thread.scheduleTokenExpiresAt || thread.scheduleTokenExpiresAt.getTime() <= this.ctx.clock().getTime()) {
      throw new AppError('LINK_EXPIRED', 'This scheduling link has expired', 410);
    }
    return thread;
  }

  private slotView(s: InterviewSlot): SlotView {
    return { id: s.id, startsAt: s.startsAt.toISOString(), durationMinutes: s.durationMinutes, label: formatSlot(s.startsAt) };
  }

  async getSchedule(token: string) {
    const thread = await this.resolveToken(token);
    const [match, job] = await Promise.all([this.repo.getMatch(thread.matchId), this.repo.getJob(thread.jobId)]);
    if (!match || !job) throw new NotFoundError('Schedule link');
    const booked = await this.repo.findSlotByMatch(match.id);
    const slots = booked ? [] : await this.repo.listFreeSlots(job.id, this.ctx.clock());
    // The schedule-token holder is the candidate: show them the interview link from their own confirmation email.
    const interviewLink = booked
      ? deliveredLink(await this.repo.listMessages(thread.id), MessageKind.BOOKING_CONFIRMATION, 'interviewUrl', booked.interviewTokenHash)
      : null;
    return {
      token,
      threadId: thread.id,
      matchState: match.state,
      job: { id: job.id, title: job.title, client: job.client },
      jobTitle: job.title,
      candidateFirstName: (thread.candidateName ?? 'there').split(/\s+/)[0],
      expiresAt: thread.scheduleTokenExpiresAt!.toISOString(),
      slots: slots.map((s) => this.slotView(s)),
      booked: booked
        ? { ...this.slotView(booked), interviewToken: interviewLink?.token ?? null, interviewUrl: interviewLink?.url ?? null }
        : null,
    };
  }

  async bookSlot(token: string, slotId: string) {
    const thread = await this.resolveToken(token);
    const match = await this.repo.getMatch(thread.matchId);
    if (!match) throw new NotFoundError('JobMatch', thread.matchId);

    const already = await this.repo.findSlotByMatch(match.id);
    if (already) throw new ConflictError('An interview slot has already been booked for this application', { slotId: already.id });
    matchMachine.assert(match.state, MatchState.SLOT_SELECTED);

    const slot = await this.repo.getSlot(slotId);
    if (!slot || (slot.jobId !== null && slot.jobId !== thread.jobId)) throw new NotFoundError('InterviewSlot', slotId);
    if (slot.bookedMatchId !== null) throw new ConflictError('That slot was just booked by someone else - please pick another');
    const now = this.ctx.clock();
    if (slot.startsAt.getTime() <= now.getTime()) throw new ConflictError('That slot is in the past - please pick another');

    // Raw token: returned once in this response + the confirmation email; only its hash is stored.
    const interviewToken = createToken(24);
    const booked = await this.repo.bookSlot(slotId, match.id, hashToken(interviewToken), now);
    if (!booked) throw new ConflictError('That slot was just booked by someone else - please pick another');
    // State change + audit + INTERVIEW_SLOT_SELECTED outbox row commit together.
    const moved = await transitionMatch(this.ctx, {
      feature: 'outreach',
      matchId: match.id,
      from: MatchState.ACKNOWLEDGED,
      to: MatchState.SLOT_SELECTED,
      audit: {
        actor: 'candidate',
        action: 'SLOT_SELECTED',
        before: { state: MatchState.ACKNOWLEDGED },
        after: { state: MatchState.SLOT_SELECTED, slotId: booked.id, startsAt: booked.startsAt.toISOString() },
        metadata: { threadId: thread.id },
      },
      events: [outboxMessage(EVENTS.INTERVIEW_SLOT_SELECTED, { matchId: match.id, slotId: booked.id }, match.id)],
    });
    if (!moved.ok) {
      await this.repo.releaseSlot(slotId, match.id);
      throw new ConflictError('Application state changed - please refresh');
    }

    const loaded = await this.loadContext(match.id);
    const firstName = loaded?.candidate.firstName ?? 'there';
    const jobTitle = loaded?.job.title ?? 'the role';
    const client = loaded?.job.client ?? 'our client';
    const url = interviewUrl(this.ctx.config.webBaseUrl, interviewToken);
    const { message } = await this.repo.addMessage({
      threadId: thread.id,
      direction: 'OUTBOUND',
      kind: MessageKind.BOOKING_CONFIRMATION,
      subject: `Confirmed: ${jobTitle} interview on ${formatSlot(booked.startsAt)}`,
      body: [
        `Hi ${firstName},`,
        '',
        `You're all set! Your ${booked.durationMinutes}-minute chat interview for the ${jobTitle} role with ${client} is booked for ${formatSlot(booked.startsAt)}.`,
        '',
        `Join your interview room here when it's time:`,
        url,
        '',
        `The interview is a conversational chat - no preparation needed beyond a quiet spot and about ${booked.durationMinutes} minutes.`,
        '',
        'Best regards,',
        `Talent team on behalf of ${client}`,
      ].join('\n'),
      idempotencyKey: MESSAGE_KEYS.confirmation(match.id),
      metadata: { interviewUrl: url, slotId: booked.id, startsAt: booked.startsAt.toISOString() },
    });
    await this.repo.updateThread(thread.id, { status: ThreadStatus.SCHEDULED, lastMessageAt: message.createdAt });
    return {
      matchState: MatchState.SLOT_SELECTED,
      slot: this.slotView(booked),
      interviewToken,
      interviewUrl: url,
    };
  }

  // -------------------------------------------------------------------------
  // Inbox views
  // -------------------------------------------------------------------------

  private unreadCount(messages: OutreachMessage[]): number {
    // Candidate-side inbox: OUTBOUND messages since the candidate's last reply.
    let n = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]!.direction === 'INBOUND') break;
      n++;
    }
    return n;
  }

  async listInbox() {
    const threads = await this.repo.listThreads();
    return Promise.all(
      threads.map(async (t) => {
        const [messages, match, job] = await Promise.all([this.repo.listMessages(t.id), this.repo.getMatch(t.matchId), this.repo.getJob(t.jobId)]);
        const last = messages.at(-1) ?? null;
        const unreadCount = this.unreadCount(messages);
        return {
          id: t.id,
          matchId: t.matchId,
          jobId: t.jobId,
          candidateId: t.candidateId,
          candidateName: t.candidateName,
          candidateEmail: t.candidateEmail,
          jobTitle: job?.title ?? null,
          client: job?.client ?? null,
          subject: t.subject,
          status: t.status,
          state: match?.state ?? null,
          messageCount: messages.length,
          lastMessage: last
            ? { id: last.id, direction: last.direction, kind: last.kind, body: last.body.slice(0, 280), intent: last.intent, createdAt: last.createdAt.toISOString() }
            : null,
          lastMessageAt: t.lastMessageAt.toISOString(),
          unread: unreadCount > 0,
          unreadCount,
          scheduleUrl: deliveredLink(messages, MessageKind.SLOT_LINK, 'scheduleUrl', t.scheduleTokenHash)?.url ?? null,
        };
      }),
    );
  }

  async getThreadDetail(id: string) {
    const t = await this.repo.getThread(id);
    if (!t) throw new NotFoundError('OutreachThread', id);
    const [messages, match, job, slot] = await Promise.all([
      this.repo.listMessages(id),
      this.repo.getMatch(t.matchId),
      this.repo.getJob(t.jobId),
      this.repo.findSlotByMatch(t.matchId),
    ]);
    const now = this.ctx.clock();
    const { scheduleTokenHash, ...row } = t; // hashes never leave the API
    const scheduleLink = deliveredLink(messages, MessageKind.SLOT_LINK, 'scheduleUrl', scheduleTokenHash);
    const interviewLink = slot ? deliveredLink(messages, MessageKind.BOOKING_CONFIRMATION, 'interviewUrl', slot.interviewTokenHash) : null;
    return {
      ...row,
      jobTitle: job?.title ?? null,
      client: job?.client ?? null,
      state: match?.state ?? null,
      // The link as delivered in the candidate's email (this inbox doubles as the simulated candidate mailbox).
      scheduleToken: scheduleLink?.token ?? null,
      scheduleUrl: scheduleLink?.url ?? null,
      scheduleLinkExpired: t.scheduleTokenExpiresAt ? t.scheduleTokenExpiresAt.getTime() <= now.getTime() : null,
      bookedSlot: slot
        ? { ...this.slotView(slot), interviewUrl: interviewLink?.url ?? null }
        : null,
      unreadCount: this.unreadCount(messages),
      messages,
    };
  }
}
