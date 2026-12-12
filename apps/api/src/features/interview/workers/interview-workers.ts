/**
 * Optional pre-warm: when outreach books a slot (INTERVIEW_SLOT_SELECTED), create the InterviewSession ahead of
 * time so the room opens instantly. Idempotent (jobId per match + createSession returns the existing row).
 */
import { EVENTS, QUEUES, type FeatureContext } from '../../../core/contracts';
import type { InterviewService } from '../api/interview-service';

interface PrewarmJob {
  matchId: string;
  slotId: string;
}

export const prewarmJobId = (matchId: string) => `interview-prewarm:${matchId}`;

export async function registerInterviewWorkers(ctx: FeatureContext, service: InterviewService): Promise<void> {
  const queue = ctx.queue<PrewarmJob>(QUEUES.INTERVIEW);
  queue.process(async (job) => {
    if (job.name !== 'prewarm-session') return;
    // Tokens are never carried in events/jobs (only hashes are stored); the slot id identifies the booking.
    await service.prewarm(job.data.slotId);
  });
  ctx.eventBus.subscribe(
    EVENTS.INTERVIEW_SLOT_SELECTED,
    async ({ matchId, slotId }) => {
      await queue.add('prewarm-session', { matchId, slotId }, { jobId: prewarmJobId(matchId) });
    },
    { name: 'interview:prewarm' },
  );
}
