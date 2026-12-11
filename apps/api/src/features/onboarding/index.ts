import type { FeatureModule } from '../../core/contracts';

/**
 * onboarding feature - STUB created by the scaffold. The onboarding feature agent replaces this file.
 * Keep the export name: core/container.ts imports `createOnboardingFeature`.
 */
export function createOnboardingFeature(): FeatureModule {
  return {
    name: 'onboarding',
    async registerRoutes() {
      // routes go here, relative to the /api prefix
    },
    async registerWorkers() {
      // event subscriptions / queue processors / cron go here
    },
  };
}
