import { Prisma, type PrismaClient } from '@prisma/client';
import { Outbox } from '../../../core/contracts';
import type { AddMessageOptions, MessagePatch, NewMessage, NewThread, OutreachRepository, ThreadPatch } from './outreach-repository';

const isUniqueViolation = (err: unknown) => err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

const toJson = (v: Record<string, unknown> | null | undefined) =>
  v === undefined ? undefined : v === null ? Prisma.DbNull : (JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue);

export class PrismaOutreachRepository implements OutreachRepository {
  constructor(
    private readonly db: PrismaClient,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  getMatch(id: string) {
    return this.db.jobMatch.findUnique({ where: { id } });
  }
  getJob(id: string) {
    return this.db.job.findUnique({ where: { id } });
  }
  getCandidate(id: string) {
    return this.db.sourcedCandidate.findUnique({ where: { id } });
  }

  getThread(id: string) {
    return this.db.outreachThread.findUnique({ where: { id } });
  }
  findThreadByMatch(matchId: string) {
    return this.db.outreachThread.findUnique({ where: { matchId } });
  }
  findThreadByScheduleTokenHash(tokenHash: string) {
    // Indexed equality lookup on the hash: no raw token ever reaches the database.
    return this.db.outreachThread.findUnique({ where: { scheduleTokenHash: tokenHash } });
  }

  async createThread(data: NewThread) {
    try {
      return await this.db.outreachThread.create({ data });
    } catch (err) {
      if (isUniqueViolation(err)) return null;
      throw err;
    }
  }

  updateThread(id: string, patch: ThreadPatch) {
    return this.db.outreachThread.update({ where: { id }, data: patch });
  }

  listThreads() {
    return this.db.outreachThread.findMany({ orderBy: { lastMessageAt: 'desc' } });
  }

  async addMessage(data: NewMessage, opts: AddMessageOptions = {}) {
    if (data.idempotencyKey) {
      const existing = await this.db.outreachMessage.findUnique({ where: { idempotencyKey: data.idempotencyKey } });
      if (existing) return { message: existing, created: false };
    }
    try {
      const events = opts.events;
      const message = await this.db.$transaction(async (tx) => {
        const created = await tx.outreachMessage.create({
          data: {
            threadId: data.threadId,
            direction: data.direction,
            kind: data.kind,
            subject: data.subject ?? null,
            body: data.body,
            intent: data.intent ?? null,
            intentConfidence: data.intentConfidence ?? null,
            idempotencyKey: data.idempotencyKey ?? null,
            metadata: toJson(data.metadata ?? null),
          },
        });
        if (events) await Outbox.enqueueMany(tx, events(created), { now: this.clock() });
        return created;
      });
      return { message, created: true };
    } catch (err) {
      if (isUniqueViolation(err) && data.idempotencyKey) {
        const existing = await this.db.outreachMessage.findUnique({ where: { idempotencyKey: data.idempotencyKey } });
        if (existing) return { message: existing, created: false };
      }
      throw err;
    }
  }

  getMessage(id: string) {
    return this.db.outreachMessage.findUnique({ where: { id } });
  }

  updateMessage(id: string, patch: MessagePatch) {
    const { metadata, ...rest } = patch;
    return this.db.outreachMessage.update({ where: { id }, data: { ...rest, ...(metadata !== undefined ? { metadata: toJson(metadata) } : {}) } });
  }

  listMessages(threadId: string) {
    return this.db.outreachMessage.findMany({ where: { threadId }, orderBy: { createdAt: 'asc' } });
  }

  listFreeSlots(jobId: string, after: Date) {
    return this.db.interviewSlot.findMany({
      where: { bookedMatchId: null, startsAt: { gt: after }, OR: [{ jobId }, { jobId: null }] },
      orderBy: { startsAt: 'asc' },
    });
  }

  async createSlots(slots: Array<{ jobId: string | null; startsAt: Date; durationMinutes: number }>) {
    return this.db.$transaction(slots.map((s) => this.db.interviewSlot.create({ data: s })));
  }

  getSlot(id: string) {
    return this.db.interviewSlot.findUnique({ where: { id } });
  }
  findSlotByMatch(matchId: string) {
    return this.db.interviewSlot.findUnique({ where: { bookedMatchId: matchId } });
  }

  async bookSlot(slotId: string, matchId: string, interviewTokenHash: string, at: Date) {
    try {
      const res = await this.db.interviewSlot.updateMany({
        where: { id: slotId, bookedMatchId: null },
        data: { bookedMatchId: matchId, interviewTokenHash, bookedAt: at },
      });
      if (res.count !== 1) return null;
    } catch (err) {
      if (isUniqueViolation(err)) return null; // match already holds another slot
      throw err;
    }
    return this.db.interviewSlot.findUnique({ where: { id: slotId } });
  }

  async releaseSlot(slotId: string, matchId: string) {
    await this.db.interviewSlot.updateMany({
      where: { id: slotId, bookedMatchId: matchId },
      data: { bookedMatchId: null, interviewTokenHash: null, bookedAt: null },
    });
  }
}
