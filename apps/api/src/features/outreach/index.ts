import { byMode, type FeatureContext, type FeatureModule } from '../../core/contracts';
import { registerOutreachRoutes } from './api/routes';
import { OutreachService } from './domain/outreach-service';
import { InMemoryOutreachRepository, type OutreachRepository } from './repository/outreach-repository';
import { PrismaOutreachRepository } from './repository/prisma-outreach-repository';
import { registerOutreachWorkers } from './workers/outreach-workers';

export function createOutreachRepository(ctx: FeatureContext): OutreachRepository {
  return byMode<OutreachRepository>(ctx, {
    prisma: (db) => new PrismaOutreachRepository(db, ctx.clock),
    memory: (m) => new InMemoryOutreachRepository(m, ctx.clock),
  });
}

/**
 * outreach feature - ReachoutAgent: Stage 4A personalized reachout (OUTREACH_APPROVED -> OUTREACH_SENT) and
 * Stage 4B reply classification -> slot link -> booking (ACKNOWLEDGED -> SLOT_SELECTED), plus the Candidate
 * Inbox Simulator and slot-picker APIs.
 */
export function createOutreachFeature(): FeatureModule {
  // One service per context (routes and workers may be registered separately for the same ctx).
  const services = new WeakMap<FeatureContext, OutreachService>();
  const serviceFor = (ctx: FeatureContext) => {
    let s = services.get(ctx);
    if (!s) {
      s = new OutreachService(ctx, createOutreachRepository(ctx));
      services.set(ctx, s);
    }
    return s;
  };

  return {
    name: 'outreach',
    async registerRoutes(app, ctx) {
      await registerOutreachRoutes(app, serviceFor(ctx));
    },
    async registerWorkers(ctx) {
      registerOutreachWorkers(ctx, serviceFor(ctx));
    },
  };
}
