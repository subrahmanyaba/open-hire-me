import { byMode, type FeatureContext, type FeatureModule } from '../../core/contracts';
import { registerClientFeedbackMocks } from './agent/client-feedback-agent';
import { registerClientFeedbackRoutes } from './api/routes';
import { FEATURE_NAME } from './domain/types';
import { ClientFeedbackService } from './report-service';
import {
  InMemoryClientFeedbackRepository,
  PrismaClientFeedbackRepository,
  type ClientFeedbackRepository,
} from './repository/client-feedback-repository';
import { registerClientFeedbackWorkers } from './workers/report-worker';

/**
 * client-feedback feature (Agent 6: ClientFeedbackAgent + HITL Gate 2).
 * Consumes INTERVIEW_SCORED, publishes CLIENT_REPORT_DELIVERED, owns SCORED -> CLIENT_NOTIFIED -> HIRED | REJECTED.
 */
export function createClientFeedbackFeature(): FeatureModule {
  const services = new WeakMap<FeatureContext, ClientFeedbackService>();
  const serviceFor = (ctx: FeatureContext) => {
    let svc = services.get(ctx);
    if (!svc) {
      registerClientFeedbackMocks(ctx.llm);
      const repo = byMode<ClientFeedbackRepository>(ctx, {
        prisma: (db) => new PrismaClientFeedbackRepository(db, ctx.clock),
        memory: (m) => new InMemoryClientFeedbackRepository(m, ctx.clock),
      });
      svc = new ClientFeedbackService(repo, ctx);
      services.set(ctx, svc);
    }
    return svc;
  };

  return {
    name: FEATURE_NAME,
    async registerRoutes(app, ctx) {
      await registerClientFeedbackRoutes(app, serviceFor(ctx));
    },
    async registerWorkers(ctx) {
      registerClientFeedbackWorkers(ctx, serviceFor(ctx));
    },
  };
}

export { ClientFeedbackAgent, COMPOSE_CLIENT_BRIEF_TOOL } from './agent/client-feedback-agent';
