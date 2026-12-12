import type { PrismaClient } from '@prisma/client';
import {
  JOB_STATES,
  MATCH_STATES,
  type AgentRun,
  type AuditLog,
  type FeatureContext,
  type JobState,
  type MatchState,
  type MemoryStore,
} from '../contracts';

export interface AgentRunFilter {
  jobId?: string;
  candidateId?: string;
  batchId?: string;
  matchId?: string;
  agentName?: string;
  featureName?: string;
  correlationId?: string;
  limit: number;
}

export interface AuditLogFilter {
  entityId?: string;
  entityType?: string;
  actor?: string;
  correlationId?: string;
  limit: number;
}

export interface PipelineSummary {
  jobs: Record<JobState, number>;
  matches: Record<MatchState, number>;
  totals: { jobs: number; matches: number; sourcedCandidates: number; sourcingBatches: number; agentRuns: number };
}

export interface ObservabilityRepository {
  agentRuns(filter: AgentRunFilter): Promise<AgentRun[]>;
  auditLogs(filter: AuditLogFilter): Promise<AuditLog[]>;
  pipelineSummary(): Promise<PipelineSummary>;
}

function zeroCounts<K extends string>(keys: readonly K[]): Record<K, number> {
  return Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;
}

const byNewest = <T extends { createdAt: Date }>(a: T, b: T) => b.createdAt.getTime() - a.createdAt.getTime();

export class InMemoryObservabilityRepository implements ObservabilityRepository {
  constructor(private readonly memory: MemoryStore) {}

  async agentRuns(f: AgentRunFilter): Promise<AgentRun[]> {
    return this.memory.AgentRun.filter(
      (r) =>
        (!f.jobId || r.jobId === f.jobId) &&
        (!f.candidateId || r.candidateId === f.candidateId) &&
        (!f.batchId || r.batchId === f.batchId) &&
        (!f.matchId || r.matchId === f.matchId) &&
        (!f.agentName || r.agentName === f.agentName) &&
        (!f.featureName || r.featureName === f.featureName) &&
        (!f.correlationId || r.correlationId === f.correlationId),
    )
      .slice()
      .sort(byNewest)
      .slice(0, f.limit);
  }

  async auditLogs(f: AuditLogFilter): Promise<AuditLog[]> {
    return this.memory.AuditLog.filter(
      (r) =>
        (!f.entityId || r.entityId === f.entityId) &&
        (!f.entityType || r.entityType === f.entityType) &&
        (!f.actor || r.actor === f.actor) &&
        (!f.correlationId || r.correlationId === f.correlationId),
    )
      .slice()
      .sort(byNewest)
      .slice(0, f.limit);
  }

  async pipelineSummary(): Promise<PipelineSummary> {
    const jobs = zeroCounts(JOB_STATES);
    const matches = zeroCounts(MATCH_STATES);
    for (const j of this.memory.Job) jobs[j.state] += 1;
    for (const m of this.memory.JobMatch) matches[m.state] += 1;
    return {
      jobs,
      matches,
      totals: {
        jobs: this.memory.Job.length,
        matches: this.memory.JobMatch.length,
        sourcedCandidates: this.memory.SourcedCandidate.length,
        sourcingBatches: this.memory.SourcingBatch.length,
        agentRuns: this.memory.AgentRun.length,
      },
    };
  }
}

export class PrismaObservabilityRepository implements ObservabilityRepository {
  constructor(private readonly db: PrismaClient) {}

  agentRuns(f: AgentRunFilter): Promise<AgentRun[]> {
    return this.db.agentRun.findMany({
      where: {
        jobId: f.jobId,
        candidateId: f.candidateId,
        batchId: f.batchId,
        matchId: f.matchId,
        agentName: f.agentName,
        featureName: f.featureName,
        correlationId: f.correlationId,
      },
      orderBy: { createdAt: 'desc' },
      take: f.limit,
    });
  }

  auditLogs(f: AuditLogFilter): Promise<AuditLog[]> {
    return this.db.auditLog.findMany({
      where: { entityId: f.entityId, entityType: f.entityType, actor: f.actor, correlationId: f.correlationId },
      orderBy: { createdAt: 'desc' },
      take: f.limit,
    });
  }

  async pipelineSummary(): Promise<PipelineSummary> {
    const [jobGroups, matchGroups, candidates, batches, runs] = await Promise.all([
      this.db.job.groupBy({ by: ['state'], _count: { _all: true } }),
      this.db.jobMatch.groupBy({ by: ['state'], _count: { _all: true } }),
      this.db.sourcedCandidate.count(),
      this.db.sourcingBatch.count(),
      this.db.agentRun.count(),
    ]);
    const jobs = zeroCounts(JOB_STATES);
    const matches = zeroCounts(MATCH_STATES);
    for (const g of jobGroups) jobs[g.state] = g._count._all;
    for (const g of matchGroups) matches[g.state] = g._count._all;
    return {
      jobs,
      matches,
      totals: {
        jobs: Object.values(jobs).reduce((a, b) => a + b, 0),
        matches: Object.values(matches).reduce((a, b) => a + b, 0),
        sourcedCandidates: candidates,
        sourcingBatches: batches,
        agentRuns: runs,
      },
    };
  }
}

export function createObservabilityRepository(ctx: FeatureContext): ObservabilityRepository {
  return ctx.mode === 'prisma' && ctx.db
    ? new PrismaObservabilityRepository(ctx.db)
    : new InMemoryObservabilityRepository(ctx.memory);
}
