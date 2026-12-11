import type { FeatureModule } from '../../core/contracts';

/**
 * outreach feature - STUB created by the scaffold. The outreach feature agent replaces this file.
 * Keep the export name: core/container.ts imports `createOutreachFeature`.
 */
export function createOutreachFeature(): FeatureModule {
  return {
    name: 'outreach',
    async registerRoutes() {
      // routes go here, relative to the /api prefix
    },
    async registerWorkers() {
      // event subscriptions / queue processors / cron go here
    },
  };
}
