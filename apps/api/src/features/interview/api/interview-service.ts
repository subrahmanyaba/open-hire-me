/**
 * Interview application service: token resolution, lazy session creation, start, answer turns, scoring,
 * JobMatch transitions (SLOT_SELECTED -> INTERVIEW_IN_PROGRESS -> SCORED), INTERVIEW_SCORED event and audit.
 *
 * Consistency: every mutating call for a session runs under an in-process per-session lock, and session writes are
 * compare-and-set (status/currentTurn), so double submits across API nodes are rejected with 409 instead of
 * corrupting turns. Agent calls run BEFORE anything is persisted for a turn, so an LLM failure leaves the
 * session untouched and the candidate can simply resend.
 */
import { AppError, ConflictError, NotFoundError, StateMachine } from '@platform/shared';
import {
  EVENTS,
  hashToken,
  MATCH_TRANSITIONS,
  Outbox,
  outboxMessage,
  transitionMatch,
  type FeatureContext,
  type InterviewMessage,
  type InterviewSession,
  type InterviewSlot,
  type MatchState,
} from '../../../core/contracts';
import type { LiveInterviewAgent } from '../agent/live-interview-agent';
import { modalityAdapterFor } from '../agent/modality';
import { analyzeAnswer, assessFeatures, detectIntegrityFlags, dedupeFlags } from '../domain/analysis';
import { buildInterviewContext } from '../domain/context';
import { buildInterviewPlan } from '../domain/planner';
import {
  DEFAULT_MAX_TURNS,
  zPlan,
  type AnswerAssessment,
  type AnswerFeatures,
  type IntegrityFlag,
  type InterviewPlan,
  type SessionSignals,
  type TopicKind,
  type TurnIntent,
  type TurnRecord,
} from '../domain/types';
import type { InterviewRepository, SessionPatch } from '../repository/interview-repository';

const matchMachine = StateMachine.fromTable<MatchState>('match', MATCH_TRANSITIONS);
const ACTOR = 'LiveInterviewAgent';

export interface InterviewView {
  sessionId: string;
  status: InterviewSession['status'];
  matchState: string;
  modality: string;
  currentTurn: number;
  maxTurns: number;
  done: boolean;
  startedAt: string | null;
  completedAt: string | null;
  job: { id: string; title: string; client: string };
  slot: { id: string; startsAt: string; durationMinutes: number };
  messages: Array<{ id: string; role: string; turn: number; content: string; createdAt: string }>;
}

export interface TurnResult {
  sessionId: string;
  reply: string;
  done: boolean;
  turn: number;
  maxTurns: number;
}

interface MessageMeta {
  intent?: TurnIntent;
  topicId?: string | null;
  kind?: TopicKind | null;
  skill?: string | null;
  difficulty?: number;
  reason?: string;
  latencyMs?: number | null;
  features?: AnswerFeatures;
  assessment?: AnswerAssessment;
}

const meta = (m: InterviewMessage): MessageMeta =>
  m.metadata && typeof m.metadata === 'object' && !Array.isArray(m.metadata) ? (m.metadata as MessageMeta) : {};

export function parseSignals(v: unknown): SessionSignals {
  const o = (v && typeof v === 'object' ? v : {}) as Partial<SessionSignals>;
  return {
    integrityFlags: Array.isArray(o.integrityFlags) ? o.integrityFlags : [],
    turnLog: Array.isArray(o.turnLog) ? o.turnLog : [],
  };
}

/** Rebuilds question/answer records from persisted messages (CLOSE messages excluded). */
export function buildHistory(messages: InterviewMessage[]): TurnRecord[] {
  const records = new Map<number, TurnRecord>();
  for (const m of messages) {
    const md = meta(m);
    if (m.role === 'INTERVIEWER' && md.intent !== 'CLOSE') {
      records.set(m.turn, {
        turn: m.turn,
        topicId: md.topicId ?? null,
        kind: md.kind ?? null,
        skill: md.skill ?? null,
        difficulty: md.difficulty ?? 1,
        intent: md.intent ?? 'NEW_TOPIC',
        question: m.content,
        answer: null,
        latencyMs: null,
        features: null,
        assessment: null,
      });
    } else if (m.role === 'CANDIDATE') {
      const r = records.get(m.turn);
      if (!r) continue;
      r.answer = m.content;
      r.latencyMs = md.latencyMs ?? null;
      r.features = md.features ?? null;
      r.assessment = md.assessment ?? null;
    }
  }
  return [...records.values()].sort((a, b) => a.turn - b.turn);
}

/**
 * Candidate interview link lifetime: INTERVIEW_LINK_TTL_HOURS after booking, but never before 24h after the booked
 * slot ends (a link must not die before the interview it was issued for).
 */
export function interviewLinkExpiry(slot: Pick<InterviewSlot, 'bookedAt' | 'createdAt' | 'startsAt' | 'durationMinutes'>, ttlHours: number): Date {
  const fromBooking = (slot.bookedAt ?? slot.createdAt).getTime() + ttlHours * 3_600_000;
  const afterSlot = slot.startsAt.getTime() + slot.durationMinutes * 60_000 + 24 * 3_600_000;
  return new Date(Math.max(fromBooking, afterSlot));
}

export class LinkExpiredError extends AppError {
  constructor() {
    super('LINK_EXPIRED', 'This interview link has expired - please contact the recruiter for a new one', 410);
  }
}

export class LinkRevokedError extends AppError {
  constructor() {
    super('LINK_REVOKED', 'This interview link has been revoked - please contact the recruiter', 410);
  }
}

export interface RevokeLinkResult {
  sessionId: string;
  matchId: string;
  status: InterviewSession['status'];
  linkExpiresAt: string | null;
  linkRevokedAt: string;
  linkRevokedBy: string | null;
  alreadyRevoked: boolean;
}

export class InterviewService {
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly repo: InterviewRepository,
    private readonly agent: LiveInterviewAgent,
    private readonly ctx: Pick<FeatureContext, 'eventBus' | 'audit' | 'clock' | 'mode' | 'db' | 'memory' | 'config'>,
  ) {}

  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    const tail = run.catch(() => undefined);
    this.locks.set(key, tail);
    try {
      return await run;
    } finally {
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }

  /** 410 LINK_REVOKED / LINK_EXPIRED for a dead candidate link (staff routes never call this). */
  private assertLinkLive(session: InterviewSession): void {
    if (session.linkRevokedAt) throw new LinkRevokedError();
    if (session.linkExpiresAt && session.linkExpiresAt.getTime() <= this.ctx.clock().getTime()) throw new LinkExpiredError();
  }

  /**
   * Resolves a raw candidate token (hashed before any lookup), enforces expiry / revocation and lazily creates
   * the InterviewSession.
   */
  async ensureSession(token: string): Promise<InterviewSession> {
    const tokenHash = hashToken(token);
    const existing = await this.repo.findSessionByTokenHash(tokenHash);
    if (existing) {
      this.assertLinkLive(existing);
      return existing;
    }
    const slot = await this.repo.findSlotByTokenHash(tokenHash);
    if (!slot || !slot.bookedMatchId) throw new NotFoundError('Interview');
    if (interviewLinkExpiry(slot, this.ctx.config.interviewLinkTtlHours).getTime() <= this.ctx.clock().getTime()) throw new LinkExpiredError();
    const session = await this.ensureSessionForSlot(slot);
    this.assertLinkLive(session);
    return session;
  }

  /** Pre-warm (INTERVIEW_SLOT_SELECTED): creates the session for a booked slot; null when the slot is not bookable. */
  async prewarm(slotId: string): Promise<InterviewSession | null> {
    const slot = await this.repo.findSlotById(slotId);
    if (!slot || !slot.bookedMatchId || !slot.interviewTokenHash) return null;
    return this.ensureSessionForSlot(slot);
  }

  private async ensureSessionForSlot(slot: InterviewSlot): Promise<InterviewSession> {
    if (!slot.bookedMatchId || !slot.interviewTokenHash) throw new NotFoundError('Interview');
    const existing = await this.repo.findSessionByMatch(slot.bookedMatchId);
    if (existing) return existing;
    const match = await this.repo.findMatch(slot.bookedMatchId);
    if (!match) throw new NotFoundError('Interview');
    // The turn budget (6-8) is fixed explicitly when the session is created - from the JD's must-haves and the
    // matcher's gaps - so the candidate sees the same "x / N" before and after the interview starts.
    const job = await this.repo.findJob(match.jobId);
    const maxTurns = job ? buildInterviewPlan(buildInterviewContext(job, match, 'pending')).maxTurns : DEFAULT_MAX_TURNS;
    const session = await this.repo.createSession({
      matchId: match.id,
      slotId: slot.id,
      interviewTokenHash: slot.interviewTokenHash,
      linkExpiresAt: interviewLinkExpiry(slot, this.ctx.config.interviewLinkTtlHours),
      modality: 'CHAT',
      maxTurns,
    });
    await this.ctx.audit.log({
      actor: 'system',
      action: 'INTERVIEW_SESSION_CREATED',
      entityType: 'InterviewSession',
      entityId: session.id,
      after: { matchId: match.id, slotId: slot.id, status: session.status },
    });
    return session;
  }

  private async load(token: string) {
    const session = await this.ensureSession(token);
    const match = await this.repo.findMatch(session.matchId);
    if (!match) throw new NotFoundError('JobMatch', session.matchId);
    const job = await this.repo.findJob(match.jobId);
    if (!job) throw new NotFoundError('Job', match.jobId);
    const slot = session.slotId ? await this.repo.findSlotById(session.slotId) : null;
    if (!slot) throw new NotFoundError('InterviewSlot', session.slotId ?? undefined);
    return { session, match, job, slot };
  }

  async getView(token: string): Promise<InterviewView> {
    const { session, match, job, slot } = await this.load(token);
    const messages = await this.repo.listMessages(session.id);
    return {
      sessionId: session.id,
      status: session.status,
      matchState: match.state,
      modality: session.modality,
      currentTurn: session.currentTurn,
      maxTurns: session.maxTurns,
      done: session.status === 'COMPLETED',
      startedAt: session.startedAt?.toISOString() ?? null,
      completedAt: session.completedAt?.toISOString() ?? null,
      job: { id: job.id, title: job.title, client: job.client },
      slot: { id: slot.id, startsAt: slot.startsAt.toISOString(), durationMinutes: slot.durationMinutes },
      // Assessments stay server-side: the candidate only sees the conversation.
      messages: messages.map((m) => ({ id: m.id, role: m.role, turn: m.turn, content: m.content, createdAt: m.createdAt.toISOString() })),
    };
  }

  async start(token: string): Promise<TurnResult> {
    const initial = await this.ensureSession(token);
    return this.withLock(initial.id, async () => {
      const { session, match, job } = await this.load(token);
      if (session.status === 'COMPLETED' || session.status === 'ABANDONED') {
        throw new ConflictError(`Interview is already ${session.status.toLowerCase()}`);
      }
      if (session.status === 'IN_PROGRESS') {
        // Idempotent re-start (page refresh): return the outstanding question.
        const msgs = await this.repo.listMessages(session.id);
        const lastQ = [...msgs].reverse().find((m) => m.role === 'INTERVIEWER');
        return { sessionId: session.id, reply: lastQ?.content ?? '', done: false, turn: session.currentTurn, maxTurns: session.maxTurns };
      }
      matchMachine.assert(match.state as MatchState, 'INTERVIEW_IN_PROGRESS');

      const context = buildInterviewContext(job, match, session.id);
      const started = await this.agent.start(context);
      const plan: InterviewPlan = { ...started.plan, maxTurns: session.maxTurns };
      const opening = started.opening;

      const moved = await transitionMatch(this.ctx, {
        feature: 'interview',
        matchId: match.id,
        from: 'SLOT_SELECTED',
        to: 'INTERVIEW_IN_PROGRESS',
        audit: {
          actor: ACTOR,
          action: 'INTERVIEW_STARTED',
          before: { state: 'SLOT_SELECTED' },
          after: { state: 'INTERVIEW_IN_PROGRESS' },
          metadata: { sessionId: session.id, maxTurns: plan.maxTurns, topics: plan.topics.map((t) => t.id) },
        },
      });
      if (!moved.ok) throw new ConflictError('Match state changed concurrently; reload the interview');
      const now = this.ctx.clock();
      const signals: SessionSignals = { integrityFlags: [], turnLog: [] };
      const updated = await this.repo.updateSession(
        session.id,
        { status: 'IN_PROGRESS', plan: { ...plan, context } as unknown as InterviewSession['plan'], maxTurns: plan.maxTurns, currentTurn: 1, startedAt: now, signals: signals as unknown as InterviewSession['signals'] },
        { status: 'NOT_STARTED' },
      );
      if (!updated) throw new ConflictError('Interview was started concurrently');
      const topic = plan.topics.find((t) => t.id === opening.decision.topicId) ?? null;
      const rendered = await modalityAdapterFor(session.modality).renderOutgoing(opening.question);
      await this.repo.addMessage({
        sessionId: session.id,
        role: 'INTERVIEWER',
        turn: 1,
        content: rendered.text,
        metadata: { intent: 'OPEN', topicId: topic?.id ?? null, kind: topic?.kind ?? null, skill: topic?.skill ?? null, difficulty: opening.decision.difficulty, reason: opening.decision.reason },
      });
      return { sessionId: session.id, reply: rendered.text, done: false, turn: 1, maxTurns: plan.maxTurns };
    });
  }

  async answer(token: string, rawContent: unknown): Promise<TurnResult> {
    const initial = await this.ensureSession(token);
    return this.withLock(initial.id, async () => {
      const { session, match, job } = await this.load(token);
      if (session.status === 'COMPLETED' || session.status === 'ABANDONED') {
        throw new ConflictError('Interview is already complete; no further messages are accepted');
      }
      if (session.status !== 'IN_PROGRESS') throw new ConflictError('Interview has not started yet - call /start first');

      const adapter = modalityAdapterFor(session.modality);
      const incoming = await adapter.normalizeIncoming(rawContent);
      const plan = zPlan.parse(session.plan);
      const storedContext = (session.plan as { context?: unknown } | null)?.context;
      const context = storedContext ? (storedContext as ReturnType<typeof buildInterviewContext>) : buildInterviewContext(job, match, session.id);

      const messages = await this.repo.listMessages(session.id);
      const history = buildHistory(messages);
      const turn = session.currentTurn;
      const current = history.find((h) => h.turn === turn);
      if (!current || current.answer !== null) throw new ConflictError('No open question for this turn');
      const asked = [...messages].reverse().find((m) => m.role === 'INTERVIEWER' && m.turn === turn);
      const latencyMs = adapter.supportsLatencyTracking && asked ? this.ctx.clock().getTime() - asked.createdAt.getTime() : null;

      const planSkills = [...new Set([...context.mustHaveSkills, ...plan.topics.filter((t) => t.kind === 'TECHNICAL' || t.kind === 'GAP').map((t) => t.skill)])];
      const features = analyzeAnswer(incoming.content, current.skill, planSkills);
      const flags = detectIntegrityFlags(incoming.content, turn, latencyMs, history, features);
      const deterministic = assessFeatures(features, planSkills, flags, incoming.content);
      Object.assign(current, { answer: incoming.content, latencyMs, features, assessment: deterministic });

      // 1. Agent work first (nothing persisted yet).
      const next = await this.agent.nextTurn({ context, plan, history, deterministic });
      const assessment = next.assessment ?? deterministic;
      current.assessment = assessment;
      const signals = parseSignals(session.signals);
      const allFlags: IntegrityFlag[] = dedupeFlags([...signals.integrityFlags, ...assessment.integrityFlags]);
      signals.integrityFlags = allFlags;
      signals.turnLog.push({ turn, intent: current.intent, topicId: current.topicId, depth: assessment.depth, vague: assessment.vague });
      const score = next.done ? await this.agent.score({ context, plan, history, integrityFlags: allFlags }) : null;

      // 2. Persist.
      await this.repo.addMessage({
        sessionId: session.id,
        role: 'CANDIDATE',
        turn,
        content: incoming.content,
        metadata: { ...incoming.metadata, latencyMs, features, assessment },
      });
      const rendered = await adapter.renderOutgoing(next.question);
      const topic = plan.topics.find((t) => t.id === next.decision.topicId) ?? null;
      const replyTurn = next.done ? turn : turn + 1;
      await this.repo.addMessage({
        sessionId: session.id,
        role: 'INTERVIEWER',
        turn: replyTurn,
        content: rendered.text,
        metadata: {
          intent: next.done ? 'CLOSE' : next.decision.intent,
          topicId: topic?.id ?? null,
          kind: topic?.kind ?? null,
          skill: topic?.skill ?? null,
          difficulty: next.decision.difficulty,
          reason: next.decision.reason,
        },
      });

      if (!score) {
        const ok = await this.repo.updateSession(
          session.id,
          { currentTurn: replyTurn, signals: signals as unknown as InterviewSession['signals'] },
          { status: 'IN_PROGRESS', currentTurn: turn },
        );
        if (!ok) throw new ConflictError('Concurrent answer detected for this turn');
        return { sessionId: session.id, reply: rendered.text, done: false, turn: replyTurn, maxTurns: plan.maxTurns };
      }

      const completion: SessionPatch = {
        status: 'COMPLETED',
        completedAt: this.ctx.clock(),
        signals: signals as unknown as InterviewSession['signals'],
        caliberScore: score.caliberScore,
        scoreBreakdown: score.breakdown as unknown as InterviewSession['scoreBreakdown'],
        strengths: score.strengths,
        redFlags: score.redFlags,
        evidence: score.evidence as unknown as InterviewSession['evidence'],
        summary: score.summary,
      };
      const expect = { status: 'IN_PROGRESS' as const, currentTurn: turn };
      const scoredEvent = outboxMessage(EVENTS.INTERVIEW_SCORED, { matchId: match.id, sessionId: session.id }, `interview-scored:${session.id}`);
      const auditMeta = { sessionId: session.id, turns: turn, breakdown: score.breakdown, integrityFlags: score.integrityFlags.length };
      // Session score + JobMatch SCORED + audit + INTERVIEW_SCORED outbox row commit in ONE transaction, so
      // client-feedback can never see the event before the match is SCORED, and a crash cannot lose the event.
      const scored = await transitionMatch(this.ctx, {
        feature: 'interview',
        matchId: match.id,
        from: 'INTERVIEW_IN_PROGRESS',
        to: 'SCORED',
        also: this.repo.sessionWrites(session.id, completion, expect),
        audit: {
          actor: ACTOR,
          action: 'INTERVIEW_SCORED',
          before: { state: 'INTERVIEW_IN_PROGRESS' },
          after: { state: 'SCORED', caliberScore: score.caliberScore },
          metadata: auditMeta,
        },
        events: [scoredEvent],
      });
      if (!scored.ok) {
        // The match left INTERVIEW_IN_PROGRESS (e.g. moved on by someone else): still record the interview.
        const completed = await this.repo.updateSession(session.id, completion, expect);
        if (!completed) throw new ConflictError('Interview was completed concurrently');
        const state = scored.match?.state ?? match.state;
        await this.ctx.audit.log({
          actor: ACTOR,
          action: 'INTERVIEW_SCORED',
          entityType: 'JobMatch',
          entityId: match.id,
          before: { state: 'INTERVIEW_IN_PROGRESS' },
          after: { state, caliberScore: score.caliberScore },
          metadata: { ...auditMeta, warning: `match was not INTERVIEW_IN_PROGRESS; state transition skipped` },
        });
        if (state === 'SCORED') await Outbox.write(this.ctx, [scoredEvent]);
      }
      return { sessionId: session.id, reply: rendered.text, done: true, turn, maxTurns: plan.maxTurns };
    });
  }

  /** Staff: kills the candidate link (410 LINK_REVOKED from now on). Idempotent; audited once. */
  async revokeLink(sessionId: string, actor: string): Promise<RevokeLinkResult> {
    const session = await this.repo.findSessionById(sessionId);
    if (!session) throw new NotFoundError('InterviewSession', sessionId);
    const alreadyRevoked = !!session.linkRevokedAt;
    const updated = alreadyRevoked ? session : await this.repo.revokeLink(sessionId, this.ctx.clock(), actor);
    if (!updated?.linkRevokedAt) throw new NotFoundError('InterviewSession', sessionId);
    if (!alreadyRevoked) {
      await this.ctx.audit.log({
        actor,
        action: 'INTERVIEW_LINK_REVOKED',
        entityType: 'InterviewSession',
        entityId: sessionId,
        before: { linkRevokedAt: null },
        after: { linkRevokedAt: updated.linkRevokedAt.toISOString() },
        metadata: { matchId: session.matchId, status: session.status },
      });
    }
    return {
      sessionId,
      matchId: updated.matchId,
      status: updated.status,
      linkExpiresAt: updated.linkExpiresAt?.toISOString() ?? null,
      linkRevokedAt: updated.linkRevokedAt.toISOString(),
      linkRevokedBy: updated.linkRevokedBy,
      alreadyRevoked,
    };
  }

  async getScore(sessionId: string) {
    const session = await this.repo.findSessionById(sessionId);
    if (!session) throw new NotFoundError('InterviewSession', sessionId);
    if (session.caliberScore === null) throw new ConflictError('Interview has not been scored yet');
    const messages = await this.repo.listMessages(session.id);
    return {
      sessionId: session.id,
      matchId: session.matchId,
      status: session.status,
      caliberScore: session.caliberScore,
      breakdown: session.scoreBreakdown,
      strengths: session.strengths,
      redFlags: session.redFlags,
      evidence: session.evidence ?? [],
      summary: session.summary,
      integrityFlags: parseSignals(session.signals).integrityFlags,
      turns: session.currentTurn,
      completedAt: session.completedAt?.toISOString() ?? null,
      transcript: messages.map((m) => ({ role: m.role, turn: m.turn, content: m.content, metadata: m.role === 'SYSTEM' ? null : m.metadata })),
    };
  }
}
