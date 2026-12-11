import type { FeatureContext, FeatureModule } from '../../core/contracts';
import { registerOnboardingMocks } from './agent/onboarding-agent';
import { registerOnboardingRoutes } from './api/routes';
import { OnboardingPipeline } from './workers/onboarding-pipeline';
import { registerOnboardingWorker } from './workers/onboarding-worker';

export { OnboardingPipeline } from './workers/onboarding-pipeline';
export { OnboardingAgent } from './agent/onboarding-agent';

/**
 * Feature 1 - onboarding. Owns Job creation and every Job state transition (DRAFT -> ACTIVE_SOURCING <-> PAUSED -> CLOSED).
 * Publishes JOB_ONBOARDED once a job's JD has been decomposed and the job is eligible for batch sourcing.
 */
export function createOnboardingFeature(): FeatureModule {
  const pipelines = new WeakMap<FeatureContext, OnboardingPipeline>();
  const pipelineFor = (ctx: FeatureContext) => {
    let p = pipelines.get(ctx);
    if (!p) {
      p = new OnboardingPipeline(ctx);
      pipelines.set(ctx, p);
    }
    return p;
  };

  return {
    name: 'onboarding',
    async registerRoutes(app, ctx) {
      registerOnboardingMocks(ctx.llm);
      await registerOnboardingRoutes(app, pipelineFor(ctx));
    },
    async registerWorkers(ctx) {
      registerOnboardingMocks(ctx.llm);
      registerOnboardingWorker(ctx, pipelineFor(ctx));
    },
  };
}
