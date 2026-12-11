import type { FeatureModule } from '../../core/contracts';

/**
 * client-feedback feature - STUB created by the scaffold. The client-feedback feature agent replaces this file.
 * Keep the export name: core/container.ts imports `createClientFeedbackFeature`.
 */
export function createClientFeedbackFeature(): FeatureModule {
  return {
    name: 'client-feedback',
    async registerRoutes() {
      // routes go here, relative to the /api prefix
    },
    async registerWorkers() {
      // event subscriptions / queue processors / cron go here
    },
  };
}
