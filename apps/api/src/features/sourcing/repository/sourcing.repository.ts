/**
 * Sourcing persistence: SourcingBatch + SourcedCandidate (owned), Job (read + lastSourcedAt stamp),
 * AppSetting (the sourcing threshold counter key only).
 */
import { Prisma, type PrismaClient } from '@prisma/client';
import { createId, toPgVector } from '@platform/shared';
import {
  Outbox,
  SETTINGS,
  type OutboxMessage,
  type Job,
  type MemoryStore,
  type SourcedCandidate,
  type SourcingBatch,
  byMode,
  type FeatureContext,
  type SourcingTrigger,
} from '../../../core/contracts';

export interface NewBatch {
  trigger: SourcingTrigger;
  jobIds: string[];
  requestedBy: string | null;
}

export type BatchPatch = Partial<
  Pick<
    SourcingBatch,
    'status' | 'jobsProcessed' | 'candidatesFound' | 'candidatesNew' | 'candidatesDuplicate' | 'error' | 'startedAt' | 'completedAt'
  >
> & { stats?: unknown };

export interface NewSourcedCandidate {
  batchId: string;
  jobId: string;
  source: string;
  externalId: string;
  dedupeKey: string;
  fullName: string;
  headline: string | null;
  location: string | null;
  email: string | null;
  profileUrl: string | null;
  yearsExperience: number | null;
  skills: string[];
  rawProfile: Record<string, unknown>;
  provenance: unknown;
  embedding: number[] | null;
}

export interface CandidateFilter {
  batchId?: string;
  /** Extra ids to include alongside batchId (candidates re-associated in that batch). */
  includeIds?: string[];
  jobId?: string;
  limit?: number;
}

export interface ThresholdCounter {
  count: number;
  jobIds: string[];
}

export interface SourcingRepository {
  listActiveJobs(): Promise<Job[]>;
  findJobs(ids: string[]): Promise<Job[]>;
  markJobsSourced(ids: string[], at: Date): Promise<void>;

  createBatch(input: NewBatch): Promise<SourcingBatch>;
  /** `events` are written to the outbox in the same transaction as the batch update. */
  updateBatch(id: string, patch: BatchPatch, events?: OutboxMessage[]): Promise<SourcingBatch>;
  getBatch(id: string): Promise<SourcingBatch | null>;
  listBatches(limit: number): Promise<SourcingBatch[]>;

  findCandidatesByDedupeKeys(keys: string[]): Promise<SourcedCandidate[]>;
  createCandidate(input: NewSourcedCandidate): Promise<SourcedCandidate>;
  updateCandidateDiscovery(id: string, patch: { provenance: unknown; rawProfile: Record<string, unknown>; skills: string[] }): Promise<SourcedCandidate>;
  listCandidates(filter: CandidateFilter): Promise<SourcedCandidate[]>;

  getThresholdCounter(): Promise<ThresholdCounter>;
  setThresholdCounter(counter: ThresholdCounter): Promise<void>;
}

const json = (v: unknown) => JSON.parse(JSON.stringify(v ?? null)) as Prisma.JsonValue;
const emptyCounter = (): ThresholdCounter => ({ count: 0, jobIds: [] });

function readCounter(value: unknown): ThresholdCounter {
  if (!value || typeof value !== 'object') return emptyCounter();
  const v = value as Partial<ThresholdCounter>;
  return { count: typeof v.count === 'number' ? v.count : 0, jobIds: Array.isArray(v.jobIds) ? v.jobIds : [] };
}

function provenanceJobIds(p: unknown): string[] {
  const ids = (p as { matchedJobIds?: unknown } | null)?.matchedJobIds;
  return Array.isArray(ids) ? (ids as string[]) : [];
}

// ---------------------------------------------------------------------------
// In-memory
// ---------------------------------------------------------------------------

export class InMemorySourcingRepository implements SourcingRepository {
  constructor(
    private readonly m: MemoryStore,
    private readonly clock: () => Date,
  ) {}

  async listActiveJobs(): Promise<Job[]> {
    return this.m.Job.filter((j) => j.state === 'ACTIVE_SOURCING').sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }

  async findJobs(ids: string[]): Promise<Job[]> {
    return this.m.Job.filter((j) => ids.includes(j.id));
  }

  async markJobsSourced(ids: string[], at: Date): Promise<void> {
    for (const j of this.m.Job) if (ids.includes(j.id)) j.lastSourcedAt = at;
  }

  async createBatch(input: NewBatch): Promise<SourcingBatch> {
    const now = this.clock();
    const row: SourcingBatch = {
      id: createId(),
      trigger: input.trigger,
      status: 'PENDING',
      jobIds: [...input.jobIds],
      requestedBy: input.requestedBy,
      jobsProcessed: 0,
      candidatesFound: 0,
      candidatesNew: 0,
      candidatesDuplicate: 0,
      stats: null,
      error: null,
      startedAt: null,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.m.SourcingBatch.push(row);
    return { ...row };
  }

  async updateBatch(id: string, patch: BatchPatch, events: OutboxMessage[] = []): Promise<SourcingBatch> {
    const row = this.m.SourcingBatch.find((b) => b.id === id);
    if (!row) throw new Error(`SourcingBatch ${id} not found`);
    const { stats, ...rest } = patch;
    Object.assign(row, rest, stats !== undefined ? { stats: json(stats) } : {}, { updatedAt: this.clock() });
    if (events.length) void Outbox.enqueueMany(this.m, events, { now: this.clock() }); // same tick => atomic
    return { ...row };
  }

  async getBatch(id: string): Promise<SourcingBatch | null> {
    const row = this.m.SourcingBatch.find((b) => b.id === id);
    return row ? { ...row } : null;
  }

  async listBatches(limit: number): Promise<SourcingBatch[]> {
    return [...this.m.SourcingBatch]
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit)
      .map((b) => ({ ...b }));
  }

  async findCandidatesByDedupeKeys(keys: string[]): Promise<SourcedCandidate[]> {
    const set = new Set(keys);
    return this.m.SourcedCandidate.filter((c) => set.has(c.dedupeKey)).map((c) => ({ ...c }));
  }

  async createCandidate(input: NewSourcedCandidate): Promise<SourcedCandidate> {
    if (this.m.SourcedCandidate.some((c) => c.dedupeKey === input.dedupeKey)) {
      throw new Error(`Unique constraint failed on SourcedCandidate.dedupeKey (${input.dedupeKey})`);
    }
    const now = this.clock();
    const row: SourcedCandidate = {
      id: createId(),
      batchId: input.batchId,
      jobId: input.jobId,
      source: input.source,
      externalId: input.externalId,
      dedupeKey: input.dedupeKey,
      fullName: input.fullName,
      headline: input.headline,
      location: input.location,
      email: input.email,
      profileUrl: input.profileUrl,
      yearsExperience: input.yearsExperience,
      skills: [...input.skills],
      rawProfile: json(input.rawProfile),
      provenance: json(input.provenance),
      embeddingJson: input.embedding ? json(input.embedding) : null,
      erasedAt: null,
      lastSeenAt: now,
      createdAt: now,
      updatedAt: now,
    };
    this.m.SourcedCandidate.push(row);
    return { ...row };
  }

  async updateCandidateDiscovery(
    id: string,
    patch: { provenance: unknown; rawProfile: Record<string, unknown>; skills: string[] },
  ): Promise<SourcedCandidate> {
    const row = this.m.SourcedCandidate.find((c) => c.id === id);
    if (!row) throw new Error(`SourcedCandidate ${id} not found`);
    const now = this.clock();
    row.provenance = json(patch.provenance);
    row.rawProfile = json(patch.rawProfile);
    row.skills = [...patch.skills];
    row.lastSeenAt = now;
    row.updatedAt = now;
    return { ...row };
  }

  async listCandidates(filter: CandidateFilter): Promise<SourcedCandidate[]> {
    const ids = new Set(filter.includeIds ?? []);
    return this.m.SourcedCandidate.filter((c) => {
      if (filter.batchId && c.batchId !== filter.batchId && !ids.has(c.id)) return false;
      if (filter.jobId && !provenanceJobIds(c.provenance).includes(filter.jobId)) return false;
      return true;
    })
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || a.fullName.localeCompare(b.fullName))
      .slice(0, filter.limit ?? 200)
      .map((c) => ({ ...c }));
  }

  async getThresholdCounter(): Promise<ThresholdCounter> {
    return readCounter(this.m.AppSetting.find((s) => s.key === SETTINGS.SOURCING_THRESHOLD_COUNTER)?.value);
  }

  async setThresholdCounter(counter: ThresholdCounter): Promise<void> {
    const existing = this.m.AppSetting.find((s) => s.key === SETTINGS.SOURCING_THRESHOLD_COUNTER);
    const value = json(counter);
    if (existing) {
      existing.value = value;
      existing.updatedAt = this.clock();
    } else {
      this.m.AppSetting.push({ key: SETTINGS.SOURCING_THRESHOLD_COUNTER, value, updatedAt: this.clock() });
    }
  }
}

// ---------------------------------------------------------------------------
// Prisma
// ---------------------------------------------------------------------------

const input = (v: unknown) => (v === undefined || v === null ? Prisma.DbNull : (json(v) as Prisma.InputJsonValue));

export class PrismaSourcingRepository implements SourcingRepository {
  constructor(
    private readonly db: PrismaClient,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  listActiveJobs(): Promise<Job[]> {
    return this.db.job.findMany({ where: { state: 'ACTIVE_SOURCING' }, orderBy: { createdAt: 'asc' } });
  }

  findJobs(ids: string[]): Promise<Job[]> {
    return this.db.job.findMany({ where: { id: { in: ids } } });
  }

  async markJobsSourced(ids: string[], at: Date): Promise<void> {
    if (ids.length) await this.db.job.updateMany({ where: { id: { in: ids } }, data: { lastSourcedAt: at } });
  }

  createBatch(i: NewBatch): Promise<SourcingBatch> {
    return this.db.sourcingBatch.create({ data: { trigger: i.trigger, jobIds: i.jobIds, requestedBy: i.requestedBy, status: 'PENDING' } });
  }

  updateBatch(id: string, patch: BatchPatch, events: OutboxMessage[] = []): Promise<SourcingBatch> {
    const { stats, ...rest } = patch;
    const data = { ...rest, ...(stats !== undefined ? { stats: input(stats) } : {}) };
    if (events.length === 0) return this.db.sourcingBatch.update({ where: { id }, data });
    return this.db.$transaction(async (tx) => {
      const batch = await tx.sourcingBatch.update({ where: { id }, data });
      await Outbox.enqueueMany(tx, events);
      return batch;
    });
  }

  getBatch(id: string): Promise<SourcingBatch | null> {
    return this.db.sourcingBatch.findUnique({ where: { id } });
  }

  listBatches(limit: number): Promise<SourcingBatch[]> {
    return this.db.sourcingBatch.findMany({ orderBy: { createdAt: 'desc' }, take: limit });
  }

  findCandidatesByDedupeKeys(keys: string[]): Promise<SourcedCandidate[]> {
    return this.db.sourcedCandidate.findMany({ where: { dedupeKey: { in: keys } } });
  }

  async createCandidate(c: NewSourcedCandidate): Promise<SourcedCandidate> {
    const row = await this.db.sourcedCandidate.create({
      data: {
        batchId: c.batchId,
        jobId: c.jobId,
        source: c.source,
        externalId: c.externalId,
        dedupeKey: c.dedupeKey,
        fullName: c.fullName,
        headline: c.headline,
        location: c.location,
        email: c.email,
        profileUrl: c.profileUrl,
        yearsExperience: c.yearsExperience,
        skills: c.skills,
        rawProfile: json(c.rawProfile) as Prisma.InputJsonValue,
        provenance: json(c.provenance) as Prisma.InputJsonValue,
        embeddingJson: input(c.embedding),
      },
    });
    if (c.embedding) {
      const vec = toPgVector(c.embedding);
      await this.db.$executeRaw`UPDATE "SourcedCandidate" SET "embedding" = ${vec}::vector WHERE "id" = ${row.id}`;
    }
    return row;
  }

  updateCandidateDiscovery(
    id: string,
    patch: { provenance: unknown; rawProfile: Record<string, unknown>; skills: string[] },
  ): Promise<SourcedCandidate> {
    return this.db.sourcedCandidate.update({
      where: { id },
      data: {
        provenance: json(patch.provenance) as Prisma.InputJsonValue,
        rawProfile: json(patch.rawProfile) as Prisma.InputJsonValue,
        skills: patch.skills,
        lastSeenAt: this.clock(),
      },
    });
  }

  listCandidates(f: CandidateFilter): Promise<SourcedCandidate[]> {
    const and: Prisma.SourcedCandidateWhereInput[] = [];
    if (f.batchId) and.push({ OR: [{ batchId: f.batchId }, { id: { in: f.includeIds ?? [] } }] });
    if (f.jobId) and.push({ provenance: { path: ['matchedJobIds'], array_contains: [f.jobId] } });
    return this.db.sourcedCandidate.findMany({
      where: and.length ? { AND: and } : {},
      orderBy: [{ createdAt: 'desc' }, { fullName: 'asc' }],
      take: f.limit ?? 200,
    });
  }

  async getThresholdCounter(): Promise<ThresholdCounter> {
    const row = await this.db.appSetting.findUnique({ where: { key: SETTINGS.SOURCING_THRESHOLD_COUNTER } });
    return readCounter(row?.value);
  }

  async setThresholdCounter(counter: ThresholdCounter): Promise<void> {
    const value = json(counter) as Prisma.InputJsonValue;
    await this.db.appSetting.upsert({
      where: { key: SETTINGS.SOURCING_THRESHOLD_COUNTER },
      create: { key: SETTINGS.SOURCING_THRESHOLD_COUNTER, value },
      update: { value },
    });
  }
}

export function createSourcingRepository(ctx: Pick<FeatureContext, 'mode' | 'db' | 'memory' | 'clock'>): SourcingRepository {
  return byMode<SourcingRepository>(ctx, {
    prisma: (db) => new PrismaSourcingRepository(db, ctx.clock),
    memory: (m) => new InMemorySourcingRepository(m, ctx.clock),
  });
}
