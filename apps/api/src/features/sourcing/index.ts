import type { FeatureContext, FeatureModule } from '../../core/contracts';
import { registerSourcingRoutes } from './api/sourcing.routes';
import { SourcingService } from './workers/sourcing.service';
import { registerSourcingWorkers } from './workers/sourcing.workers';

export { TALENT_POOL } from './domain/talent-pool.fixture';
export type { TalentPoolProfile } from './domain/types';

/**
 * Sourcing feature (Agent 2: ScreeningSourcingAgent).
 * Triggers: cron (SOURCING_CRON_EVERY_MS), JOB_ONBOARDED threshold (SOURCING_BATCH_THRESHOLD), manual route.
 * Emits SOURCING_BATCH_COMPLETED { batchId, jobIds, sourcedCandidateIds }.
 */
export function createSourcingFeature(): FeatureModule {
  // One service per context so routes and workers share repository/adapters.
  const services = new WeakMap<FeatureContext, SourcingService>();
  const serviceFor = (ctx: FeatureContext) => {
    let s = services.get(ctx);
    if (!s) {
      s = new SourcingService(ctx);
      services.set(ctx, s);
    }
    return s;
  };

  return {
    name: 'sourcing',
    async registerRoutes(app, ctx) {
      await registerSourcingRoutes(app, serviceFor(ctx));
    },
    async registerWorkers(ctx) {
      await registerSourcingWorkers(ctx, serviceFor(ctx));
    },
  };
}
