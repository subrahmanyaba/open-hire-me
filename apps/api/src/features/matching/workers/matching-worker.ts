import { EVENTS, IDEMPOTENCY, QUEUES, type FeatureContext } from '../../../core/contracts';
import type { MatchingService, MatchPairInput } from './matching-service';

export const MATCH_JOB_NAME = 'match-candidate';

/**
 * SOURCING_BATCH_COMPLETED -> one queue job per (job, sourcedCandidate) pair, jobId `match:{jobId}:{candidateId}`
 * (queue-level dedupe). The processor is itself idempotent: a pair whose JobMatch already left SOURCED is skipped.
 */
export function registerMatchingWorkers(ctx: FeatureContext, service: MatchingService): void {
  const queue = ctx.queue<MatchPairInput>(QUEUES.MATCHING);

  queue.process(async (job) => service.processPair(job.data));

  ctx.eventBus.subscribe(
    EVENTS.SOURCING_BATCH_COMPLETED,
    async ({ batchId, jobIds, sourcedCandidateIds }) => {
      for (const jobId of jobIds) {
        for (const candidateId of sourcedCandidateIds) {
          await queue.add(MATCH_JOB_NAME, { jobId, candidateId, batchId }, { jobId: IDEMPOTENCY.match(jobId, candidateId), attempts: 3 });
        }
      }
    },
    { name: 'matching:enqueue-pairs' },
  );
}
