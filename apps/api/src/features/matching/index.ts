/**
 * matching feature (Agent 3: MatchingAgent + HITL gate 1).
 *  - consumes SOURCING_BATCH_COMPLETED, enqueues `match:{jobId}:{candidateId}` jobs on the `matching` queue
 *  - per pair: PII redaction -> vector similarity + hard constraints + rubric LLM evaluation with verified
 *    evidence -> verdict + fairness notes -> SOURCED -> MATCHED -> PENDING_HITL_APPROVAL | REJECTED
 *  - publishes MATCH_PENDING_APPROVAL; approve route publishes OUTREACH_APPROVED
 */
import { byMode, type FeatureContext, type FeatureModule } from '../../core/contracts';
import { registerMatchingRoutes } from './api/routes';
import { InMemoryMatchingRepository, PrismaMatchingRepository, type MatchingRepository } from './repository/matching-repository';
import { ensureMockHandler, MatchingService } from './workers/matching-service';
import { registerMatchingWorkers } from './workers/matching-worker';

export { MatchingAgent } from './agent/matching-agent';
export type { MatchView } from './api/routes';

interface Wiring {
  repo: MatchingRepository;
  service: MatchingService;
}

export function createMatchingFeature(): FeatureModule {
  const cache = new WeakMap<FeatureContext, Wiring>();
  const wire = (ctx: FeatureContext): Wiring => {
    const cached = cache.get(ctx);
    if (cached) return cached;
    const repo = byMode<MatchingRepository>(ctx, {
      prisma: (db) => new PrismaMatchingRepository(db),
      memory: (m) => new InMemoryMatchingRepository(m, ctx.clock),
    });
    const w: Wiring = { repo, service: new MatchingService(ctx, repo) };
    cache.set(ctx, w);
    return w;
  };

  return {
    name: 'matching',
    async registerRoutes(app, ctx) {
      const { repo, service } = wire(ctx);
      await registerMatchingRoutes(app, repo, service);
    },
    async registerWorkers(ctx) {
      ensureMockHandler(ctx);
      registerMatchingWorkers(ctx, wire(ctx).service);
    },
  };
}
