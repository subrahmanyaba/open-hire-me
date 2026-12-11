import { createFeatureModules } from './container';
import type { FeatureContext, FeatureModule } from './contracts';

export interface WorkerHandle {
  features: string[];
  stop(): Promise<void>;
}

/** Calls registerWorkers() on every feature (event subscriptions, queue processors, cron). */
export async function startWorkers(ctx: FeatureContext, features: FeatureModule[] = createFeatureModules()): Promise<WorkerHandle> {
  for (const feature of features) {
    await feature.registerWorkers(ctx);
  }
  return {
    features: features.map((f) => f.name),
    async stop() {
      // Queues are owned by the container; ctx.close() (container) closes processors and connections.
    },
  };
}
