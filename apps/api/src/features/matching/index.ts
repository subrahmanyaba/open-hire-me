import type { FeatureModule } from '../../core/contracts';

/**
 * matching feature - STUB created by the scaffold. The matching feature agent replaces this file.
 * Keep the export name: core/container.ts imports `createMatchingFeature`.
 */
export function createMatchingFeature(): FeatureModule {
  return {
    name: 'matching',
    async registerRoutes() {
      // routes go here, relative to the /api prefix
    },
    async registerWorkers() {
      // event subscriptions / queue processors / cron go here
    },
  };
}
