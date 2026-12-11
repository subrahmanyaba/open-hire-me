import { Prisma, type PrismaClient } from '@prisma/client';
import { cosineSimilarity, createId, toPgVector } from '@platform/shared';
import type { Job, JobMatch, MatchState, MatchVerdict, MemoryStore, SourcedCandidate } from '../../../core/contracts';

export interface MatchPatch {
  state?: MatchState;
  verdict?: MatchVerdict | null;
  overallScore?: number | null;
  vectorSimilarity?: number | null;
  scores?: unknown;
  evidence?: unknown;
  fairnessNotes?: unknown;
  redactedProfile?: unknown;
  gaps?: string[];
  approvedBy?: string | null;
  approvedAt?: Date | null;
  approvalNote?: string | null;
  rejectedBy?: string | null;
  rejectedAt?: Date | null;
  rejectedReason?: string | null;
  stateChangedAt?: Date;
}

/** Optimistic-concurrency guard for conditional updates. */
export interface MatchGuard {
  state?: MatchState;
  notApproved?: boolean;
}

export interface ListMatchesFilter {
  jobId?: string;
  state?: MatchState;
  limit?: number;
}

export interface MatchingRepository {
  getJob(id: string): Promise<Job | null>;
  getJobs(ids: string[]): Promise<Job[]>;
  getCandidate(id: string): Promise<SourcedCandidate | null>;
  findMatch(jobId: string, candidateId: string): Promise<JobMatch | null>;
  getMatch(id: string): Promise<JobMatch | null>;
  listMatches(filter: ListMatchesFilter): Promise<JobMatch[]>;
  /** Creates the JobMatch in SOURCED, or returns the existing row for (jobId, candidateId). */
  createMatch(input: { jobId: string; candidateId: string; batchId: string | null }): Promise<JobMatch>;
  /** Applies `patch` only if the guard holds; returns null when it does not (concurrent change). */
  updateMatch(id: string, patch: MatchPatch, guard?: MatchGuard): Promise<JobMatch | null>;
  /**
   * Cosine similarity between the job embedding and `candidateVec`.
   * Prisma: pgvector `1 - (embedding <=> vec)` when Job.embedding is populated; otherwise app-side cosine.
   */
  vectorSimilarity(jobId: string, jobVec: number[], candidateVec: number[]): Promise<number>;
}

// ---------------------------------------------------------------------------
// In-memory
// ---------------------------------------------------------------------------

export class InMemoryMatchingRepository implements MatchingRepository {
  constructor(
    private readonly memory: MemoryStore,
    private readonly clock: () => Date,
  ) {}

  async getJob(id: string) {
    return this.memory.Job.find((j) => j.id === id) ?? null;
  }

  async getJobs(ids: string[]) {
    const set = new Set(ids);
    return this.memory.Job.filter((j) => set.has(j.id));
  }

  async getCandidate(id: string) {
    return this.memory.SourcedCandidate.find((c) => c.id === id) ?? null;
  }

  async findMatch(jobId: string, candidateId: string) {
    return this.memory.JobMatch.find((m) => m.jobId === jobId && m.candidateId === candidateId) ?? null;
  }

  async getMatch(id: string) {
    return this.memory.JobMatch.find((m) => m.id === id) ?? null;
  }

  async listMatches(filter: ListMatchesFilter) {
    return this.memory.JobMatch.filter((m) => (!filter.jobId || m.jobId === filter.jobId) && (!filter.state || m.state === filter.state))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (b.overallScore ?? 0) - (a.overallScore ?? 0))
      .slice(0, filter.limit ?? 200);
  }

  async createMatch(input: { jobId: string; candidateId: string; batchId: string | null }) {
    const existing = await this.findMatch(input.jobId, input.candidateId);
    if (existing) return existing;
    const now = this.clock();
    const row: JobMatch = {
      id: createId(),
      jobId: input.jobId,
      candidateId: input.candidateId,
      batchId: input.batchId,
      state: 'SOURCED',
      verdict: null,
      overallScore: null,
      vectorSimilarity: null,
      scores: null,
      evidence: null,
      fairnessNotes: null,
      redactedProfile: null,
      gaps: [],
      approvedBy: null,
      approvedAt: null,
      approvalNote: null,
      rejectedBy: null,
      rejectedAt: null,
      rejectedReason: null,
      stateChangedAt: now,
      createdAt: now,
      updatedAt: now,
    };
    this.memory.JobMatch.push(row);
    return row;
  }

  async updateMatch(id: string, patch: MatchPatch, guard: MatchGuard = {}) {
    const row = this.memory.JobMatch.find((m) => m.id === id);
    if (!row) return null;
    if (guard.state && row.state !== guard.state) return null;
    if (guard.notApproved && row.approvedAt !== null) return null;
    const clean = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    for (const k of ['scores', 'evidence', 'fairnessNotes', 'redactedProfile'] as const) {
      if (k in clean) clean[k] = clean[k] === null ? null : JSON.parse(JSON.stringify(clean[k]));
    }
    Object.assign(row, clean, { updatedAt: this.clock() });
    return row;
  }

  async vectorSimilarity(_jobId: string, jobVec: number[], candidateVec: number[]) {
    return cosineSimilarity(jobVec, candidateVec);
  }
}

// ---------------------------------------------------------------------------
// Prisma
// ---------------------------------------------------------------------------

function jsonInput(v: unknown): Prisma.InputJsonValue | typeof Prisma.DbNull | undefined {
  if (v === undefined) return undefined;
  if (v === null) return Prisma.DbNull;
  return JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue;
}

function toPrismaData(patch: MatchPatch): Prisma.JobMatchUpdateManyMutationInput {
  const { scores, evidence, fairnessNotes, redactedProfile, ...rest } = patch;
  return {
    ...rest,
    scores: jsonInput(scores),
    evidence: jsonInput(evidence),
    fairnessNotes: jsonInput(fairnessNotes),
    redactedProfile: jsonInput(redactedProfile),
  };
}

export class PrismaMatchingRepository implements MatchingRepository {
  constructor(private readonly db: PrismaClient) {}

  getJob(id: string) {
    return this.db.job.findUnique({ where: { id } });
  }

  getJobs(ids: string[]) {
    return this.db.job.findMany({ where: { id: { in: ids } } });
  }

  getCandidate(id: string) {
    return this.db.sourcedCandidate.findUnique({ where: { id } });
  }

  findMatch(jobId: string, candidateId: string) {
    return this.db.jobMatch.findUnique({ where: { jobId_candidateId: { jobId, candidateId } } });
  }

  getMatch(id: string) {
    return this.db.jobMatch.findUnique({ where: { id } });
  }

  listMatches(filter: ListMatchesFilter) {
    return this.db.jobMatch.findMany({
      where: { jobId: filter.jobId, state: filter.state },
      orderBy: [{ createdAt: 'desc' }, { overallScore: 'desc' }],
      take: filter.limit ?? 200,
    });
  }

  createMatch(input: { jobId: string; candidateId: string; batchId: string | null }) {
    return this.db.jobMatch.upsert({
      where: { jobId_candidateId: { jobId: input.jobId, candidateId: input.candidateId } },
      create: { jobId: input.jobId, candidateId: input.candidateId, batchId: input.batchId, state: 'SOURCED' },
      update: {},
    });
  }

  async updateMatch(id: string, patch: MatchPatch, guard: MatchGuard = {}) {
    const res = await this.db.jobMatch.updateMany({
      where: { id, ...(guard.state ? { state: guard.state } : {}), ...(guard.notApproved ? { approvedAt: null } : {}) },
      data: toPrismaData(patch),
    });
    if (res.count === 0) return null;
    return this.getMatch(id);
  }

  async vectorSimilarity(jobId: string, jobVec: number[], candidateVec: number[]) {
    try {
      const rows = await this.db.$queryRaw<Array<{ similarity: number | null }>>`
        SELECT 1 - (embedding <=> ${toPgVector(candidateVec)}::vector) AS similarity
        FROM "Job" WHERE id = ${jobId} AND embedding IS NOT NULL`;
      const sim = rows[0]?.similarity;
      if (typeof sim === 'number' && Number.isFinite(sim)) return sim;
    } catch {
      // pgvector unavailable / column empty -> app-side cosine below
    }
    return cosineSimilarity(jobVec, candidateVec);
  }
}
