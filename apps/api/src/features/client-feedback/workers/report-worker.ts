/**
 * client-feedback workers: INTERVIEW_SCORED -> enqueue `report:{matchId}` (idempotent, one report per match)
 * on the `client-feedback` queue -> ClientFeedbackService.generateReport.
 */
import { EVENTS, IDEMPOTENCY, QUEUES, type FeatureContext } from '../../../core/contracts';
import type { ClientFeedbackService } from '../report-service';

export interface GenerateReportJob {
  matchId: string;
  sessionId?: string;
}

export const GENERATE_REPORT_JOB = 'generate-client-report';

export function registerClientFeedbackWorkers(ctx: FeatureContext, service: ClientFeedbackService): void {
  const queue = ctx.queue<GenerateReportJob>(QUEUES.CLIENT_FEEDBACK);

  ctx.eventBus.subscribe(
    EVENTS.INTERVIEW_SCORED,
    async ({ matchId, sessionId }) => {
      // Default attempts (5) + exponential backoff: a NotReadyError (match not SCORED yet) is retried, and a
      // dead-lettered key can be re-enqueued by a later INTERVIEW_SCORED.
      await queue.add(GENERATE_REPORT_JOB, { matchId, sessionId }, { jobId: IDEMPOTENCY.report(matchId) });
    },
    { name: 'client-feedback:enqueue-report' },
  );

  queue.process(async (job) => {
    const report = await service.generateReport(job.data);
    return report ? { reportId: report.id, status: report.status } : { skipped: true };
  });
}
