import type { FeatureModule } from '../../core/contracts';

/**
 * sourcing feature - STUB created by the scaffold. The sourcing feature agent replaces this file.
 * Keep the export name: core/container.ts imports `createSourcingFeature`.
 */
export function createSourcingFeature(): FeatureModule {
  return {
    name: 'sourcing',
    async registerRoutes() {
      // routes go here, relative to the /api prefix
    },
    async registerWorkers() {
      // event subscriptions / queue processors / cron go here
    },
  };
}
