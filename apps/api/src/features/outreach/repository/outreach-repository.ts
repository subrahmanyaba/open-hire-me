import { createId } from '@platform/shared';
import {
  Outbox,
  tokenHashEquals,
  type InterviewSlot,
  type Job,
  type JobMatch,
  type MemoryStore,
  type OutboxMessage,
  type MessageDirection,
  type OutreachMessage,
  type OutreachThread,
  type ReplyIntent,
  type SourcedCandidate,
} from '../../../core/contracts';

export interface NewThread {
  matchId: string;
  jobId: string;
  candidateId: string;
  candidateName: string | null;
  candidateEmail: string | null;
  subject: string;
  status: string;
}

export interface NewMessage {
  threadId: string;
  direction: MessageDirection;
  kind: string;
  subject?: string | null;
  body: string;
  intent?: ReplyIntent | null;
  intentConfidence?: number | null;
  idempotencyKey?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface AddMessageOptions {
  events?: (message: OutreachMessage) => OutboxMessage[];
}

export type ThreadPatch = Partial<Pick<OutreachThread, 'status' | 'scheduleTokenHash' | 'scheduleTokenExpiresAt' | 'lastMessageAt' | 'subject'>>;
export type MessagePatch = Partial<Pick<OutreachMessage, 'intent' | 'intentConfidence'>> & { metadata?: Record<string, unknown> | null };

export interface OutreachRepository {
  // Read-only access to rows owned by sibling features.
  getMatch(id: string): Promise<JobMatch | null>;
  getJob(id: string): Promise<Job | null>;
  getCandidate(id: string): Promise<SourcedCandidate | null>;
  // (JobMatch state changes go through core `transitionMatch` - audit + outbox in the same transaction.)

  getThread(id: string): Promise<OutreachThread | null>;
  findThreadByMatch(matchId: string): Promise<OutreachThread | null>;
  /** Lookup by SHA-256 hash of the schedule token (raw tokens are never stored). */
  findThreadByScheduleTokenHash(tokenHash: string): Promise<OutreachThread | null>;
  /** Returns null when a thread for this match already exists (unique matchId). */
  createThread(data: NewThread): Promise<OutreachThread | null>;
  updateThread(id: string, patch: ThreadPatch): Promise<OutreachThread>;
  listThreads(): Promise<OutreachThread[]>;

  /**
   * Inserts a message; when `idempotencyKey` already exists, returns the existing row with created=false.
   * `events` (built from the new row) are written to the outbox in the same transaction as the insert.
   */
  addMessage(data: NewMessage, opts?: AddMessageOptions): Promise<{ message: OutreachMessage; created: boolean }>;
  getMessage(id: string): Promise<OutreachMessage | null>;
  updateMessage(id: string, patch: MessagePatch): Promise<OutreachMessage>;
  listMessages(threadId: string): Promise<OutreachMessage[]>;

  listFreeSlots(jobId: string, after: Date): Promise<InterviewSlot[]>;
  createSlots(slots: Array<{ jobId: string | null; startsAt: Date; durationMinutes: number }>): Promise<InterviewSlot[]>;
  getSlot(id: string): Promise<InterviewSlot | null>;
  findSlotByMatch(matchId: string): Promise<InterviewSlot | null>;
  /** Compare-and-set booking. Returns null when the slot was already booked (or the match already holds a slot). */
  bookSlot(slotId: string, matchId: string, interviewTokenHash: string, at: Date): Promise<InterviewSlot | null>;
  releaseSlot(slotId: string, matchId: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// In-memory
// ---------------------------------------------------------------------------

const byCreated = <T extends { createdAt: Date }>(a: T, b: T) => a.createdAt.getTime() - b.createdAt.getTime();

export class InMemoryOutreachRepository implements OutreachRepository {
  constructor(
    private readonly m: MemoryStore,
    private readonly clock: () => Date,
  ) {}

  async getMatch(id: string) {
    return this.m.JobMatch.find((r) => r.id === id) ?? null;
  }
  async getJob(id: string) {
    return this.m.Job.find((r) => r.id === id) ?? null;
  }
  async getCandidate(id: string) {
    return this.m.SourcedCandidate.find((r) => r.id === id) ?? null;
  }

  async getThread(id: string) {
    return this.m.OutreachThread.find((t) => t.id === id) ?? null;
  }
  async findThreadByMatch(matchId: string) {
    return this.m.OutreachThread.find((t) => t.matchId === matchId) ?? null;
  }
  async findThreadByScheduleTokenHash(tokenHash: string) {
    return this.m.OutreachThread.find((t) => tokenHashEquals(t.scheduleTokenHash, tokenHash)) ?? null;
  }

  async createThread(data: NewThread) {
    if (this.m.OutreachThread.some((t) => t.matchId === data.matchId)) return null;
    const now = this.clock();
    const row: OutreachThread = {
      id: createId(),
      ...data,
      scheduleTokenHash: null,
      scheduleTokenExpiresAt: null,
      lastMessageAt: now,
      createdAt: now,
      updatedAt: now,
    };
    this.m.OutreachThread.push(row);
    return row;
  }

  async updateThread(id: string, patch: ThreadPatch) {
    const row = this.m.OutreachThread.find((t) => t.id === id);
    if (!row) throw new Error(`OutreachThread ${id} not found`);
    Object.assign(row, patch, { updatedAt: this.clock() });
    return row;
  }

  async listThreads() {
    return [...this.m.OutreachThread].sort((a, b) => b.lastMessageAt.getTime() - a.lastMessageAt.getTime());
  }

  async addMessage(data: NewMessage, opts: AddMessageOptions = {}) {
    if (data.idempotencyKey) {
      const existing = this.m.OutreachMessage.find((x) => x.idempotencyKey === data.idempotencyKey);
      if (existing) return { message: existing, created: false };
    }
    // Strictly increasing timestamps keep ordering stable under a fixed test clock.
    const last = this.m.OutreachMessage.filter((x) => x.threadId === data.threadId).sort(byCreated).at(-1);
    let createdAt = this.clock();
    if (last && last.createdAt.getTime() >= createdAt.getTime()) createdAt = new Date(last.createdAt.getTime() + 1);
    const row: OutreachMessage = {
      id: createId(),
      threadId: data.threadId,
      direction: data.direction,
      kind: data.kind,
      subject: data.subject ?? null,
      body: data.body,
      intent: data.intent ?? null,
      intentConfidence: data.intentConfidence ?? null,
      idempotencyKey: data.idempotencyKey ?? null,
      metadata: (data.metadata ?? null) as OutreachMessage['metadata'],
      createdAt,
    };
    // Synchronous insert + outbox enqueue => atomic in-process.
    this.m.OutreachMessage.push(row);
    if (opts.events) void Outbox.enqueueMany(this.m, opts.events(row), { now: this.clock() });
    return { message: row, created: true };
  }

  async getMessage(id: string) {
    return this.m.OutreachMessage.find((x) => x.id === id) ?? null;
  }

  async updateMessage(id: string, patch: MessagePatch) {
    const row = this.m.OutreachMessage.find((x) => x.id === id);
    if (!row) throw new Error(`OutreachMessage ${id} not found`);
    Object.assign(row, patch);
    return row;
  }

  async listMessages(threadId: string) {
    return this.m.OutreachMessage.filter((x) => x.threadId === threadId).sort(byCreated);
  }

  async listFreeSlots(jobId: string, after: Date) {
    return this.m.InterviewSlot.filter(
      (s) => s.bookedMatchId === null && (s.jobId === jobId || s.jobId === null) && s.startsAt.getTime() > after.getTime(),
    ).sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  }

  async createSlots(slots: Array<{ jobId: string | null; startsAt: Date; durationMinutes: number }>) {
    const now = this.clock();
    const rows: InterviewSlot[] = slots.map((s) => ({
      id: createId(),
      jobId: s.jobId,
      startsAt: s.startsAt,
      durationMinutes: s.durationMinutes,
      bookedMatchId: null,
      interviewTokenHash: null,
      bookedAt: null,
      createdAt: now,
    }));
    this.m.InterviewSlot.push(...rows);
    return rows;
  }

  async getSlot(id: string) {
    return this.m.InterviewSlot.find((s) => s.id === id) ?? null;
  }
  async findSlotByMatch(matchId: string) {
    return this.m.InterviewSlot.find((s) => s.bookedMatchId === matchId) ?? null;
  }

  async bookSlot(slotId: string, matchId: string, interviewTokenHash: string, at: Date) {
    const slot = this.m.InterviewSlot.find((s) => s.id === slotId);
    if (!slot || slot.bookedMatchId !== null) return null;
    if (this.m.InterviewSlot.some((s) => s.bookedMatchId === matchId)) return null;
    slot.bookedMatchId = matchId;
    slot.interviewTokenHash = interviewTokenHash;
    slot.bookedAt = at;
    return slot;
  }

  async releaseSlot(slotId: string, matchId: string) {
    const slot = this.m.InterviewSlot.find((s) => s.id === slotId && s.bookedMatchId === matchId);
    if (slot) Object.assign(slot, { bookedMatchId: null, interviewTokenHash: null, bookedAt: null });
  }
}
