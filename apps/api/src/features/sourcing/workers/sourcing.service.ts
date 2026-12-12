/**
 * Batch orchestration shared by the three triggers (cron, JOB_ONBOARDED threshold, manual route):
 *   createBatch -> enqueue `source:{batchId}` -> processBatch (agent per job) -> SOURCING_BATCH_COMPLETED.
 */
import { ConflictError, errorMessage, NotFoundError } from '@platform/shared';
import {
  EVENTS,
  IDEMPOTENCY,
  outboxMessage,
  QUEUES,
  type FeatureContext,
  type SourcingBatch,
  type SourcingTrigger,
} from '../../../core/contracts';
import { ScreeningSourcingAgent, type SourcingAgentOutput } from '../agent/screening-sourcing-agent';
import { registerSourcingMocks } from '../agent/query-plan';
import { toSourcingJobCriteria } from '../domain/job-criteria';
import { createDefaultSourceAdapters, type RecruitmentSourceAdapter } from '../domain/source-adapters';
import { createSourcingRepository, type SourcingRepository } from '../repository/sourcing.repository';

export const SOURCING_JOB_NAMES = { RUN_BATCH: 'run-batch', CRON_TICK: 'cron-tick' } as const;
export const SOURCING_CRON_KEY = 'sourcing-cron';

export interface RunBatchJob {
  batchId: string;
}

export interface TriggerOptions {
  trigger: SourcingTrigger;
  jobIds?: string[];
  requestedBy?: string | null;
  /** When true (cron/threshold), no batch is created if there is nothing to source. */
  skipIfEmpty?: boolean;
}

export interface BatchStats {
  sourcedCandidateIds: string[];
  perJob: Record<string, Omit<SourcingAgentOutput, 'queries' | 'dropped'> & { queries: number; dropped: number; error?: string }>;
  perAdapter: Record<string, number>;
  droppedReasons: Record<string, number>;
  errors: Array<{ jobId: string; error: string }>;
}

export class SourcingService {
  readonly repo: SourcingRepository;
  private readonly adapters: RecruitmentSourceAdapter[];

  constructor(
    private readonly ctx: FeatureContext,
    opts: { repo?: SourcingRepository; adapters?: RecruitmentSourceAdapter[] } = {},
  ) {
    this.repo = opts.repo ?? createSourcingRepository(ctx);
    this.adapters = opts.adapters ?? createDefaultSourceAdapters(ctx.config.sourcingLiveWeb);
    registerSourcingMocks(ctx.llm);
  }

  private queue() {
    return this.ctx.queue<RunBatchJob | Record<string, never>>(QUEUES.SOURCING);
  }

  /** Creates a PENDING batch and enqueues it (jobId `source:{batchId}`). Returns null when skipped. */
  async triggerBatch(opts: TriggerOptions): Promise<SourcingBatch | null> {
    let jobIds: string[];
    if (opts.jobIds && opts.jobIds.length > 0) {
      const unique = [...new Set(opts.jobIds)];
      const jobs = await this.repo.findJobs(unique);
      const missing = unique.filter((id) => !jobs.some((j) => j.id === id));
      if (missing.length) throw new NotFoundError('Job', missing.join(', '));
      const closed = jobs.filter((j) => j.state === 'CLOSED');
      if (closed.length) throw new ConflictError(`Cannot source for CLOSED job(s): ${closed.map((j) => j.id).join(', ')}`);
      jobIds = unique;
    } else {
      jobIds = (await this.repo.listActiveJobs()).map((j) => j.id);
    }
    if (jobIds.length === 0 && opts.skipIfEmpty) return null;

    const batch = await this.repo.createBatch({ trigger: opts.trigger, jobIds, requestedBy: opts.requestedBy ?? null });
    // any batch resets the "jobs onboarded since last batch" counter
    await this.repo.setThresholdCounter({ count: 0, jobIds: [] });
    await this.ctx.audit.log({
      actor: opts.requestedBy ?? 'system:sourcing',
      action: 'SOURCING_BATCH_CREATED',
      entityType: 'SourcingBatch',
      entityId: batch.id,
      after: { trigger: batch.trigger, jobIds },
    });
    await this.queue().add(SOURCING_JOB_NAMES.RUN_BATCH, { batchId: batch.id }, { jobId: IDEMPOTENCY.source(batch.id) });
    return batch;
  }

  /** JOB_ONBOARDED handler: count, and fire a THRESHOLD batch when the configured threshold is reached. */
  async onJobOnboarded(jobId: string): Promise<SourcingBatch | null> {
    const counter = await this.repo.getThresholdCounter();
    if (counter.jobIds.includes(jobId)) return null; // duplicate delivery
    const next = { count: counter.count + 1, jobIds: [...counter.jobIds, jobId] };
    if (next.count < this.ctx.config.sourcingBatchThreshold) {
      await this.repo.setThresholdCounter(next);
      return null;
    }
    return this.triggerBatch({ trigger: 'THRESHOLD', requestedBy: 'system:threshold', skipIfEmpty: true });
  }

  /** Runs the agent for every job in the batch and publishes SOURCING_BATCH_COMPLETED. Idempotent. */
  async processBatch(batchId: string): Promise<SourcingBatch> {
    const batch = await this.repo.getBatch(batchId);
    if (!batch) throw new NotFoundError('SourcingBatch', batchId);
    if (batch.status === 'COMPLETED') return batch;

    await this.repo.updateBatch(batchId, { status: 'RUNNING', startedAt: this.ctx.clock(), error: null });
    try {
      const agent = new ScreeningSourcingAgent({
        llm: this.ctx.llm,
        agentRuns: this.ctx.agentRuns,
        clock: this.ctx.clock,
        repo: this.repo,
        adapters: this.adapters,
      });
      const jobs = await this.repo.findJobs(batch.jobIds);
      const ordered = batch.jobIds.map((id) => jobs.find((j) => j.id === id)).filter((j) => j !== undefined);

      const stats: BatchStats = { sourcedCandidateIds: [], perJob: {}, perAdapter: {}, droppedReasons: {}, errors: [] };
      const sourced = new Set<string>();
      let found = 0;
      let created = 0;
      let duplicates = 0;
      let processed = 0;

      for (const job of ordered) {
        try {
          const out = await agent.run(
            { job: toSourcingJobCriteria(job), batchId, trigger: batch.trigger },
            { batchId, jobId: job.id },
          );
          processed += 1;
          found += out.found;
          created += out.newCandidateIds.length;
          duplicates += out.duplicateCandidateIds.length;
          for (const id of [...out.newCandidateIds, ...out.reassociatedCandidateIds]) sourced.add(id);
          for (const [a, n] of Object.entries(out.perAdapter)) stats.perAdapter[a] = (stats.perAdapter[a] ?? 0) + n;
          for (const d of out.dropped) stats.droppedReasons[d.reason] = (stats.droppedReasons[d.reason] ?? 0) + 1;
          stats.perJob[job.id] = { ...out, queries: out.queries.length, dropped: out.dropped.length };
        } catch (err) {
          stats.errors.push({ jobId: job.id, error: errorMessage(err) });
        }
      }
      stats.sourcedCandidateIds = [...sourced];

      const now = this.ctx.clock();
      await this.repo.markJobsSourced(
        ordered.map((j) => j.id).filter((id) => !stats.errors.some((e) => e.jobId === id)),
        now,
      );
      const done = await this.repo.updateBatch(
        batchId,
        {
          status: 'COMPLETED',
          jobsProcessed: processed,
          candidatesFound: found,
          candidatesNew: created,
          candidatesDuplicate: duplicates,
          stats,
          completedAt: now,
          error: stats.errors.length ? `${stats.errors.length} job(s) failed` : null,
        },
        // COMPLETED + SOURCING_BATCH_COMPLETED commit together (outbox).
        [
          outboxMessage(
            EVENTS.SOURCING_BATCH_COMPLETED,
            { batchId, jobIds: batch.jobIds, sourcedCandidateIds: stats.sourcedCandidateIds },
            batchId,
          ),
        ],
      );
      await this.ctx.audit.log({
        actor: 'ScreeningSourcingAgent',
        action: 'SOURCING_BATCH_COMPLETED',
        entityType: 'SourcingBatch',
        entityId: batchId,
        after: { jobsProcessed: processed, candidatesFound: found, candidatesNew: created, candidatesDuplicate: duplicates },
      });
      return done;
    } catch (err) {
      await this.repo.updateBatch(batchId, { status: 'FAILED', error: errorMessage(err), completedAt: this.ctx.clock() });
      throw err;
    }
  }
}
