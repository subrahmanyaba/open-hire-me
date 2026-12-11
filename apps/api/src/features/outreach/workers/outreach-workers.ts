import { EVENTS, QUEUES, type FeatureContext } from '../../../core/contracts';
import type { OutreachJobData, OutreachService } from '../domain/outreach-service';

/**
 * Event subscribers only enqueue work with deterministic jobIds (outreach:{matchId}:initial, reply:{messageId});
 * the outreach queue processor does the actual sending. Duplicate events therefore never double-send.
 */
export function registerOutreachWorkers(ctx: FeatureContext, service: OutreachService): void {
  ctx.eventBus.subscribe(
    EVENTS.OUTREACH_APPROVED,
    async ({ matchId }) => {
      await service.enqueueInitial(matchId);
    },
    { name: 'outreach:on-approved' },
  );

  ctx.eventBus.subscribe(
    EVENTS.CANDIDATE_REPLIED,
    async ({ threadId, messageId }) => {
      await service.enqueueReply(threadId, messageId);
    },
    { name: 'outreach:on-candidate-replied' },
  );

  ctx.queue<OutreachJobData>(QUEUES.OUTREACH).process(async (job) => service.process(job.data));
}
