import type { FeatureModule } from '../../core/contracts';

/**
 * interview feature - STUB created by the scaffold. The interview feature agent replaces this file.
 * Keep the export name: core/container.ts imports `createInterviewFeature`.
 */
export function createInterviewFeature(): FeatureModule {
  return {
    name: 'interview',
    async registerRoutes() {
      // routes go here, relative to the /api prefix
    },
    async registerWorkers() {
      // event subscriptions / queue processors / cron go here
    },
  };
}
