/**
 * client-feedback - scoped data access. Reads Job / JobMatch / SourcedCandidate / InterviewSession /
 * InterviewMessage / AgentRun / AuditLog (owned by others); writes ClientReport and AppSetting. The JobMatch
 * transitions this feature owns (SCORED -> CLIENT_NOTIFIED -> HIRED | REJECTED) go through core
 * `transitionMatch`, with the report update riding in the same transaction via `reportWrites`.
 */
import { ConflictError } from '@platform/shared';
import type { Prisma, PrismaClient } from '@prisma/client';
import type {
  AgentRun,
  AuditLog,
  ClientReport,
  ClientReportStatus,
  InterviewMessage,
  InterviewSession,
  Job,
  JobMatch,
  MemoryStore,
  SourcedCandidate,
  TxWrites,
} from '../../../core/contracts';

export interface NewClientReport {
  id: string;
  matchId: string;
  jobId: string;
  candidateId: string;
  sessionId: string | null;
  status: ClientReportStatus;
  brief: unknown;
  matchScore: number | null;
  caliberScore: number | null;
  recommendation: string;
}

export type ClientReportPatch = Partial<
  Pick<
    ClientReport,
    'status' | 'signedOffBy' | 'signedOffAt' | 'deliveredAt' | 'decision' | 'decidedBy' | 'decidedAt' | 'recommendation'
  >
> & { brief?: unknown };

export interface ClientFeedbackRepository {
  getJob(jobId: string): Promise<Job | null>;
  getJobs(jobIds: string[]): Promise<Job[]>;
  getMatch(matchId: string): Promise<JobMatch | null>;
  getMatches(matchIds: string[]): Promise<JobMatch[]>;
  getCandidate(candidateId: string): Promise<SourcedCandidate | null>;
  getCandidates(candidateIds: string[]): Promise<SourcedCandidate[]>;
  getSession(sessionId: string): Promise<InterviewSession | null>;
  getSessionByMatch(matchId: string): Promise<InterviewSession | null>;
  listInterviewMessages(sessionId: string): Promise<InterviewMessage[]>;
  listAgentRunsForMatch(match: { id: string; jobId: string; candidateId: string }): Promise<AgentRun[]>;
  listAuditLogs(entityIds: string[]): Promise<AuditLog[]>;

  findReportById(id: string): Promise<ClientReport | null>;
  findReportByMatch(matchId: string): Promise<ClientReport | null>;
  listReports(filter?: { status?: ClientReportStatus; jobId?: string }): Promise<ClientReport[]>;
  /** Returns null when a report already exists for the match (unique matchId). */
  createReport(data: NewClientReport): Promise<ClientReport | null>;
  /** Compare-and-set on status; throws ConflictError if the report is no longer in `expectedStatus`. */
  updateReport(id: string, expectedStatus: ClientReportStatus, patch: ClientReportPatch): Promise<ClientReport>;
  /** `updateReport` as extra writes for core `transitionMatch` (same transaction; ConflictError if the CAS fails). */
  reportWrites(id: string, expectedStatus: ClientReportStatus, patch: ClientReportPatch): TxWrites;

  getSetting(key: string): Promise<unknown | undefined>;
  setSetting(key: string, value: unknown): Promise<void>;
}

// ---------------------------------------------------------------------------
// In-memory implementation (reads/writes ctx.memory)
// ---------------------------------------------------------------------------

export class InMemoryClientFeedbackRepository implements ClientFeedbackRepository {
  constructor(
    private readonly m: MemoryStore,
    private readonly clock: () => Date,
  ) {}

  async getJob(jobId: string) {
    return this.m.Job.find((j) => j.id === jobId) ?? null;
  }
  async getJobs(jobIds: string[]) {
    return this.m.Job.filter((j) => jobIds.includes(j.id));
  }
  async getMatch(matchId: string) {
    return this.m.JobMatch.find((x) => x.id === matchId) ?? null;
  }
  async getMatches(matchIds: string[]) {
    return this.m.JobMatch.filter((x) => matchIds.includes(x.id));
  }
  async getCandidate(candidateId: string) {
    return this.m.SourcedCandidate.find((c) => c.id === candidateId) ?? null;
  }
  async getCandidates(candidateIds: string[]) {
    return this.m.SourcedCandidate.filter((c) => candidateIds.includes(c.id));
  }
  async getSession(sessionId: string) {
    return this.m.InterviewSession.find((s) => s.id === sessionId) ?? null;
  }
  async getSessionByMatch(matchId: string) {
    return this.m.InterviewSession.find((s) => s.matchId === matchId) ?? null;
  }
  async listInterviewMessages(sessionId: string) {
    return this.m.InterviewMessage.filter((x) => x.sessionId === sessionId).sort(
      (a, b) => a.turn - b.turn || a.createdAt.getTime() - b.createdAt.getTime(),
    );
  }
  async listAgentRunsForMatch(match: { id: string; jobId: string; candidateId: string }) {
    return this.m.AgentRun.filter(
      (r) => r.matchId === match.id || (r.jobId === match.jobId && r.candidateId === match.candidateId),
    ).sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
  }
  async listAuditLogs(entityIds: string[]) {
    return this.m.AuditLog.filter((a) => entityIds.includes(a.entityId)).sort(
      (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
    );
  }

  async findReportById(id: string) {
    return this.m.ClientReport.find((r) => r.id === id) ?? null;
  }
  async findReportByMatch(matchId: string) {
    return this.m.ClientReport.find((r) => r.matchId === matchId) ?? null;
  }
  async listReports(filter: { status?: ClientReportStatus; jobId?: string } = {}) {
    return this.m.ClientReport.filter(
      (r) => (!filter.status || r.status === filter.status) && (!filter.jobId || r.jobId === filter.jobId),
    ).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }
  async createReport(data: NewClientReport) {
    if (this.m.ClientReport.some((r) => r.matchId === data.matchId)) return null;
    const now = this.clock();
    const row: ClientReport = {
      id: data.id,
      matchId: data.matchId,
      jobId: data.jobId,
      candidateId: data.candidateId,
      sessionId: data.sessionId,
      status: data.status,
      brief: JSON.parse(JSON.stringify(data.brief)) as Prisma.JsonValue,
      matchScore: data.matchScore,
      caliberScore: data.caliberScore,
      recommendation: data.recommendation,
      signedOffBy: null,
      signedOffAt: null,
      deliveredAt: null,
      decision: null,
      decidedBy: null,
      decidedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.m.ClientReport.push(row);
    return row;
  }
  async updateReport(id: string, expectedStatus: ClientReportStatus, patch: ClientReportPatch) {
    const row = this.m.ClientReport.find((r) => r.id === id);
    if (!row || row.status !== expectedStatus) {
      throw new ConflictError(`ClientReport '${id}' is no longer ${expectedStatus}`);
    }
    const { brief, ...rest } = patch;
    Object.assign(row, rest, { updatedAt: this.clock() });
    if (brief !== undefined) row.brief = JSON.parse(JSON.stringify(brief)) as Prisma.JsonValue;
    return row;
  }
  reportWrites(id: string, expectedStatus: ClientReportStatus, patch: ClientReportPatch): TxWrites {
    return {
      memory: (m) => {
        const row = m.ClientReport.find((r) => r.id === id);
        if (!row || row.status !== expectedStatus) throw new ConflictError(`ClientReport '${id}' is no longer ${expectedStatus}`);
        const { brief, ...rest } = patch;
        Object.assign(row, rest, { updatedAt: this.clock() });
        if (brief !== undefined) row.brief = JSON.parse(JSON.stringify(brief)) as Prisma.JsonValue;
      },
    };
  }

  async getSetting(key: string) {
    return this.m.AppSetting.find((s) => s.key === key)?.value;
  }
  async setSetting(key: string, value: unknown) {
    const json = JSON.parse(JSON.stringify(value)) as Prisma.JsonValue;
    const existing = this.m.AppSetting.find((s) => s.key === key);
    if (existing) {
      existing.value = json;
      existing.updatedAt = this.clock();
    } else {
      this.m.AppSetting.push({ key, value: json, updatedAt: this.clock() });
    }
  }
}

// ---------------------------------------------------------------------------
// Prisma implementation
// ---------------------------------------------------------------------------

const asJson = (v: unknown) => JSON.parse(JSON.stringify(v ?? null)) as Prisma.InputJsonValue;

export class PrismaClientFeedbackRepository implements ClientFeedbackRepository {
  constructor(
    private readonly db: PrismaClient,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  getJob(jobId: string) {
    return this.db.job.findUnique({ where: { id: jobId } });
  }
  getJobs(jobIds: string[]) {
    return this.db.job.findMany({ where: { id: { in: jobIds } } });
  }
  getMatch(matchId: string) {
    return this.db.jobMatch.findUnique({ where: { id: matchId } });
  }
  getMatches(matchIds: string[]) {
    return this.db.jobMatch.findMany({ where: { id: { in: matchIds } } });
  }
  getCandidate(candidateId: string) {
    return this.db.sourcedCandidate.findUnique({ where: { id: candidateId } });
  }
  getCandidates(candidateIds: string[]) {
    return this.db.sourcedCandidate.findMany({ where: { id: { in: candidateIds } } });
  }
  getSession(sessionId: string) {
    return this.db.interviewSession.findUnique({ where: { id: sessionId } });
  }
  getSessionByMatch(matchId: string) {
    return this.db.interviewSession.findUnique({ where: { matchId } });
  }
  listInterviewMessages(sessionId: string) {
    return this.db.interviewMessage.findMany({ where: { sessionId }, orderBy: [{ turn: 'asc' }, { createdAt: 'asc' }] });
  }
  listAgentRunsForMatch(match: { id: string; jobId: string; candidateId: string }) {
    return this.db.agentRun.findMany({
      where: { OR: [{ matchId: match.id }, { jobId: match.jobId, candidateId: match.candidateId }] },
      orderBy: { startedAt: 'asc' },
      take: 200,
    });
  }
  listAuditLogs(entityIds: string[]) {
    return this.db.auditLog.findMany({ where: { entityId: { in: entityIds } }, orderBy: { createdAt: 'asc' }, take: 500 });
  }

  findReportById(id: string) {
    return this.db.clientReport.findUnique({ where: { id } });
  }
  findReportByMatch(matchId: string) {
    return this.db.clientReport.findUnique({ where: { matchId } });
  }
  listReports(filter: { status?: ClientReportStatus; jobId?: string } = {}) {
    return this.db.clientReport.findMany({
      where: { ...(filter.status ? { status: filter.status } : {}), ...(filter.jobId ? { jobId: filter.jobId } : {}) },
      orderBy: { createdAt: 'desc' },
    });
  }
  async createReport(data: NewClientReport) {
    try {
      return await this.db.clientReport.create({ data: { ...data, brief: asJson(data.brief) } });
    } catch (err) {
      if ((err as { code?: string }).code === 'P2002') return null;
      throw err;
    }
  }
  async updateReport(id: string, expectedStatus: ClientReportStatus, patch: ClientReportPatch) {
    const { brief, ...rest } = patch;
    const res = await this.db.clientReport.updateMany({
      where: { id, status: expectedStatus },
      data: { ...rest, ...(brief !== undefined ? { brief: asJson(brief) } : {}) },
    });
    if (res.count === 0) throw new ConflictError(`ClientReport '${id}' is no longer ${expectedStatus}`);
    return this.db.clientReport.findUniqueOrThrow({ where: { id } });
  }
  reportWrites(id: string, expectedStatus: ClientReportStatus, patch: ClientReportPatch): TxWrites {
    return {
      prisma: async (tx) => {
        const { brief, ...rest } = patch;
        const res = await tx.clientReport.updateMany({
          where: { id, status: expectedStatus },
          data: { ...rest, ...(brief !== undefined ? { brief: asJson(brief) } : {}) },
        });
        if (res.count === 0) throw new ConflictError(`ClientReport '${id}' is no longer ${expectedStatus}`);
      },
    };
  }

  async getSetting(key: string) {
    const row = await this.db.appSetting.findUnique({ where: { key } });
    return row?.value;
  }
  async setSetting(key: string, value: unknown) {
    await this.db.appSetting.upsert({ where: { key }, create: { key, value: asJson(value) }, update: { value: asJson(value) } });
  }
}
