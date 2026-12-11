/**
 * Sourcing workers:
 *  1. queue processor for `sourcing` (run-batch + cron-tick jobs)
 *  2. repeatable cron every SOURCING_CRON_EVERY_MS (key 'sourcing-cron')
 *  3. JOB_ONBOARDED subscriber -> batch-threshold trigger
 * The manual trigger lives in the API route (it only enqueues; this processor does the work).
 */
import { EVENTS, QUEUES, type FeatureContext } from '../../../core/contracts';
import { SOURCING_CRON_KEY, SOURCING_JOB_NAMES, SourcingService, type RunBatchJob } from './sourcing.service';

export async function registerSourcingWorkers(ctx: FeatureContext, service = new SourcingService(ctx)): Promise<void> {
  const queue = ctx.queue<Partial<RunBatchJob>>(QUEUES.SOURCING);

  queue.process(async (job) => {
    if (job.name === SOURCING_JOB_NAMES.RUN_BATCH) {
      if (!job.data.batchId) throw new Error('run-batch job without batchId');
      const batch = await service.processBatch(job.data.batchId);
      return { batchId: batch.id, status: batch.status };
    }
    if (job.name === SOURCING_JOB_NAMES.CRON_TICK) {
      const batch = await service.triggerBatch({ trigger: 'CRON', requestedBy: 'system:cron', skipIfEmpty: true });
      return { batchId: batch?.id ?? null, skipped: batch === null };
    }
    throw new Error(`Unknown sourcing job '${job.name}'`);
  });

  await queue.repeat(SOURCING_JOB_NAMES.CRON_TICK, {}, { every: ctx.config.sourcingCronEveryMs, key: SOURCING_CRON_KEY });

  ctx.eventBus.subscribe(
    EVENTS.JOB_ONBOARDED,
    async ({ jobId }) => {
      await service.onJobOnboarded(jobId);
    },
    { name: 'sourcing:batch-threshold' },
  );
}
