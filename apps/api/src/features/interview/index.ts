import { byMode, type FeatureContext, type FeatureModule } from '../../core/contracts';
import { LiveInterviewAgent } from './agent/live-interview-agent';
import { registerInterviewMockHandlers } from './agent/mock-handlers';
import { InterviewService } from './api/interview-service';
import { registerInterviewLinkRoutes } from './api/link-routes';
import { registerInterviewRoutes } from './api/routes';
import { InMemoryInterviewRepository, PrismaInterviewRepository, type InterviewRepository } from './repository/interview-repository';
import { registerInterviewWorkers } from './workers/interview-workers';

export { LiveInterviewAgent } from './agent/live-interview-agent';
export {
  ChatModalityAdapter,
  VideoWebRTCModalityAdapter,
  VoiceModalityAdapter,
  type InterviewModalityAdapter,
} from './agent/modality';

/** One service per FeatureContext (routes and workers share the per-session locks). */
const services = new WeakMap<FeatureContext, InterviewService>();

function serviceFor(ctx: FeatureContext): InterviewService {
  let svc = services.get(ctx);
  if (!svc) {
    registerInterviewMockHandlers(ctx.llm);
    const repo = byMode<InterviewRepository>(ctx, {
      prisma: (db) => new PrismaInterviewRepository(db, ctx.clock),
      memory: (m) => new InMemoryInterviewRepository(m, ctx.clock),
    });
    const agent = new LiveInterviewAgent({ llm: ctx.llm, agentRuns: ctx.agentRuns, clock: ctx.clock });
    svc = new InterviewService(repo, agent, ctx);
    services.set(ctx, svc);
  }
  return svc;
}

export function createInterviewFeature(): FeatureModule {
  return {
    name: 'interview',
    async registerRoutes(app, ctx) {
      await registerInterviewRoutes(app, serviceFor(ctx));
      await registerInterviewLinkRoutes(app, serviceFor(ctx));
    },
    async registerWorkers(ctx) {
      await registerInterviewWorkers(ctx, serviceFor(ctx));
    },
  };
}
