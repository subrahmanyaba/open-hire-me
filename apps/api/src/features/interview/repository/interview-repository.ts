/**
 * Interview persistence. Reads InterviewSlot / Job / JobMatch (owned by other features) and writes
 * InterviewSession / InterviewMessage plus the JobMatch transitions interview owns
 * (SLOT_SELECTED -> INTERVIEW_IN_PROGRESS -> SCORED).
 */
import { Prisma, type PrismaClient } from '@prisma/client';
import { ConflictError, createId } from '@platform/shared';
import type {
  InterviewMessage,
  InterviewSession,
  InterviewSlot,
  Job,
  JobMatch,
  MemoryStore,
  TxWrites,
} from '../../../core/contracts';

export type SessionPatch = Partial<
  Pick<
    InterviewSession,
    | 'status'
    | 'currentTurn'
    | 'maxTurns'
    | 'plan'
    | 'signals'
    | 'caliberScore'
    | 'scoreBreakdown'
    | 'strengths'
    | 'redFlags'
    | 'evidence'
    | 'summary'
    | 'startedAt'
    | 'completedAt'
  >
>;

export interface NewSession {
  matchId: string;
  slotId: string | null;
  interviewToken: string;
  modality: string;
  maxTurns: number;
}

export interface NewMessage {
  sessionId: string;
  role: InterviewMessage['role'];
  turn: number;
  content: string;
  metadata: unknown;
}

/** Optimistic-concurrency guard for session updates. */
export interface SessionExpectation {
  status?: InterviewSession['status'];
  currentTurn?: number;
}

export interface InterviewRepository {
  findSlotByToken(token: string): Promise<InterviewSlot | null>;
  findJob(id: string): Promise<Job | null>;
  findMatch(id: string): Promise<JobMatch | null>;
  findSessionByToken(token: string): Promise<InterviewSession | null>;
  findSessionByMatch(matchId: string): Promise<InterviewSession | null>;
  findSessionById(id: string): Promise<InterviewSession | null>;
  createSession(data: NewSession): Promise<InterviewSession>;
  /** Returns the updated row, or null when `expect` no longer holds (concurrent update). */
  updateSession(id: string, patch: SessionPatch, expect?: SessionExpectation): Promise<InterviewSession | null>;
  addMessage(data: NewMessage): Promise<InterviewMessage>;
  listMessages(sessionId: string): Promise<InterviewMessage[]>;
  /**
   * The same compare-and-set session update as `updateSession`, packaged as extra writes for core
   * `transitionMatch` (committed in the match transition's transaction; throws ConflictError if `expect` fails).
   */
  sessionWrites(id: string, patch: SessionPatch, expect: SessionExpectation): TxWrites;
  // (JobMatch transitions go through core `transitionMatch` - audit + outbox in the same transaction.)
}

// ---------------------------------------------------------------------------
// In-memory
// ---------------------------------------------------------------------------

const clone = <T>(v: T): T => structuredClone(v);
const toJson = (v: unknown): Prisma.JsonValue => (v === undefined ? null : (JSON.parse(JSON.stringify(v)) as Prisma.JsonValue));

export class InMemoryInterviewRepository implements InterviewRepository {
  constructor(
    private readonly m: MemoryStore,
    private readonly clock: () => Date,
  ) {}

  async findSlotByToken(token: string) {
    const r = this.m.InterviewSlot.find((s) => s.interviewToken === token);
    return r ? clone(r) : null;
  }
  async findJob(id: string) {
    const r = this.m.Job.find((j) => j.id === id);
    return r ? clone(r) : null;
  }
  async findMatch(id: string) {
    const r = this.m.JobMatch.find((x) => x.id === id);
    return r ? clone(r) : null;
  }
  async findSessionByToken(token: string) {
    const r = this.m.InterviewSession.find((s) => s.interviewToken === token);
    return r ? clone(r) : null;
  }
  async findSessionByMatch(matchId: string) {
    const r = this.m.InterviewSession.find((s) => s.matchId === matchId);
    return r ? clone(r) : null;
  }
  async findSessionById(id: string) {
    const r = this.m.InterviewSession.find((s) => s.id === id);
    return r ? clone(r) : null;
  }

  async createSession(data: NewSession): Promise<InterviewSession> {
    const existing = this.m.InterviewSession.find((s) => s.matchId === data.matchId || s.interviewToken === data.interviewToken);
    if (existing) return clone(existing);
    const now = this.clock();
    const row: InterviewSession = {
      id: createId(),
      matchId: data.matchId,
      slotId: data.slotId,
      interviewToken: data.interviewToken,
      status: 'NOT_STARTED',
      modality: data.modality,
      currentTurn: 0,
      maxTurns: data.maxTurns,
      plan: null,
      signals: null,
      caliberScore: null,
      scoreBreakdown: null,
      strengths: [],
      redFlags: [],
      evidence: null,
      summary: null,
      startedAt: null,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.m.InterviewSession.push(row);
    return clone(row);
  }

  async updateSession(id: string, patch: SessionPatch, expect: SessionExpectation = {}) {
    const row = this.m.InterviewSession.find((s) => s.id === id);
    if (!row) return null;
    if (expect.status !== undefined && row.status !== expect.status) return null;
    if (expect.currentTurn !== undefined && row.currentTurn !== expect.currentTurn) return null;
    const jsonKeys = ['plan', 'signals', 'scoreBreakdown', 'evidence'] as const;
    const next: SessionPatch = { ...patch };
    for (const k of jsonKeys) if (k in patch) next[k] = toJson(patch[k]);
    Object.assign(row, next, { updatedAt: this.clock() });
    return clone(row);
  }

  async addMessage(data: NewMessage): Promise<InterviewMessage> {
    const row: InterviewMessage = {
      id: createId(),
      sessionId: data.sessionId,
      role: data.role,
      turn: data.turn,
      content: data.content,
      metadata: toJson(data.metadata),
      createdAt: this.clock(),
    };
    this.m.InterviewMessage.push(row);
    return clone(row);
  }

  async listMessages(sessionId: string) {
    return this.m.InterviewMessage.filter((x) => x.sessionId === sessionId).map(clone);
  }

  sessionWrites(id: string, patch: SessionPatch, expect: SessionExpectation): TxWrites {
    return {
      memory: (m) => {
        const row = m.InterviewSession.find((s) => s.id === id);
        if (!row || (expect.status !== undefined && row.status !== expect.status) || (expect.currentTurn !== undefined && row.currentTurn !== expect.currentTurn)) {
          throw new ConflictError('Interview session changed concurrently');
        }
        const jsonKeys = ['plan', 'signals', 'scoreBreakdown', 'evidence'] as const;
        const next: SessionPatch = { ...patch };
        for (const k of jsonKeys) if (k in patch) next[k] = toJson(patch[k]);
        Object.assign(row, next, { updatedAt: this.clock() });
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Prisma
// ---------------------------------------------------------------------------

const jsonInput = (v: unknown): Prisma.InputJsonValue | typeof Prisma.DbNull =>
  v === undefined || v === null ? Prisma.DbNull : (JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue);

function sessionData(patch: SessionPatch): Prisma.InterviewSessionUpdateManyMutationInput {
  return {
    ...(patch.status !== undefined && { status: patch.status }),
    ...(patch.currentTurn !== undefined && { currentTurn: patch.currentTurn }),
    ...(patch.maxTurns !== undefined && { maxTurns: patch.maxTurns }),
    ...('plan' in patch && { plan: jsonInput(patch.plan) }),
    ...('signals' in patch && { signals: jsonInput(patch.signals) }),
    ...('caliberScore' in patch && { caliberScore: patch.caliberScore }),
    ...('scoreBreakdown' in patch && { scoreBreakdown: jsonInput(patch.scoreBreakdown) }),
    ...(patch.strengths !== undefined && { strengths: patch.strengths }),
    ...(patch.redFlags !== undefined && { redFlags: patch.redFlags }),
    ...('evidence' in patch && { evidence: jsonInput(patch.evidence) }),
    ...('summary' in patch && { summary: patch.summary }),
    ...('startedAt' in patch && { startedAt: patch.startedAt }),
    ...('completedAt' in patch && { completedAt: patch.completedAt }),
  };
}

function sessionWhere(id: string, expect: SessionExpectation): Prisma.InterviewSessionWhereInput {
  return {
    id,
    ...(expect.status !== undefined && { status: expect.status }),
    ...(expect.currentTurn !== undefined && { currentTurn: expect.currentTurn }),
  };
}

export class PrismaInterviewRepository implements InterviewRepository {
  constructor(
    private readonly db: PrismaClient,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  findSlotByToken(token: string) {
    return this.db.interviewSlot.findUnique({ where: { interviewToken: token } });
  }
  findJob(id: string) {
    return this.db.job.findUnique({ where: { id } });
  }
  findMatch(id: string) {
    return this.db.jobMatch.findUnique({ where: { id } });
  }
  findSessionByToken(token: string) {
    return this.db.interviewSession.findUnique({ where: { interviewToken: token } });
  }
  findSessionByMatch(matchId: string) {
    return this.db.interviewSession.findUnique({ where: { matchId } });
  }
  findSessionById(id: string) {
    return this.db.interviewSession.findUnique({ where: { id } });
  }

  async createSession(data: NewSession): Promise<InterviewSession> {
    try {
      return await this.db.interviewSession.create({
        data: {
          matchId: data.matchId,
          slotId: data.slotId,
          interviewToken: data.interviewToken,
          modality: data.modality,
          maxTurns: data.maxTurns,
        },
      });
    } catch (err) {
      // Lost a create race (unique matchId/token): return the winner.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const existing =
          (await this.findSessionByMatch(data.matchId)) ?? (await this.findSessionByToken(data.interviewToken));
        if (existing) return existing;
      }
      throw err;
    }
  }

  async updateSession(id: string, patch: SessionPatch, expect: SessionExpectation = {}) {
    const res = await this.db.interviewSession.updateMany({ where: sessionWhere(id, expect), data: sessionData(patch) });
    if (res.count === 0) return null;
    return this.findSessionById(id);
  }

  sessionWrites(id: string, patch: SessionPatch, expect: SessionExpectation): TxWrites {
    return {
      prisma: async (tx) => {
        const res = await tx.interviewSession.updateMany({ where: sessionWhere(id, expect), data: sessionData(patch) });
        if (res.count === 0) throw new ConflictError('Interview session changed concurrently');
      },
    };
  }

  addMessage(data: NewMessage) {
    return this.db.interviewMessage.create({
      data: {
        sessionId: data.sessionId,
        role: data.role,
        turn: data.turn,
        content: data.content,
        metadata: jsonInput(data.metadata),
      },
    });
  }

  listMessages(sessionId: string) {
    return this.db.interviewMessage.findMany({ where: { sessionId }, orderBy: [{ turn: 'asc' }, { createdAt: 'asc' }] });
  }
}
