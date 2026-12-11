import { QUEUES, type FeatureContext } from '../../../core/contracts';
import type { OnboardingPipeline } from './onboarding-pipeline';

export const ONBOARD_JOB = 'onboard-job';

export interface OnboardJobData {
  jobId: string;
}

/** Deterministic queue jobId - re-enqueueing the same job onboarding is a no-op. */
export const onboardJobId = (jobId: string) => `onboard:${jobId}`;

/**
 * Async path: consumes the `onboarding` queue (e.g. jobs inserted by the seed or bulk imports enqueue
 * `onboard-job` instead of calling the API). The HTTP route runs the same pipeline synchronously.
 */
export function registerOnboardingWorker(ctx: FeatureContext, pipeline: OnboardingPipeline): void {
  ctx.queue<OnboardJobData>(QUEUES.ONBOARDING).process(async (job) => {
    if (job.name !== ONBOARD_JOB) return;
    await pipeline.onboard(job.data.jobId);
  });
}

export async function enqueueOnboarding(ctx: FeatureContext, jobId: string) {
  return ctx.queue<OnboardJobData>(QUEUES.ONBOARDING).add(ONBOARD_JOB, { jobId }, { jobId: onboardJobId(jobId), attempts: 3 });
}
