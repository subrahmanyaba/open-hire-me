import { WORKER_FEATURE_NAMES } from './config';
import { createFeatureModules } from './container';
import type { FeatureContext, FeatureModule } from './contracts';

export interface WorkerHandle {
  /** Features whose workers run in this process. */
  features: string[];
  /** Features whose event subscriptions were only declared (they run in another worker process). */
  declared: string[];
  stop(): Promise<void>;
}

/** A queue that accepts nothing and processes nothing: lets a feature's registerWorkers() run as a dry run. */
function inertQueueFactory(): FeatureContext['queue'] {
  return ((name: string) => ({
    name,
    driver: 'memory' as const,
    add: async (_n: string, _d: unknown, o: { jobId?: string } = {}) => ({ id: o.jobId ?? `${name}:inert`, deduped: false }),
    repeat: async () => undefined,
    removeRepeat: async () => undefined,
    process: () => undefined,
    drain: async () => undefined,
    counts: async () => ({ waiting: 0, active: 0, completed: 0, failed: 0, delayed: 0 }),
    close: async () => undefined,
  })) as unknown as FeatureContext['queue'];
}

/**
 * Registers the workers (event subscriptions, queue processors, cron) of the features listed in
 * `ctx.config.workerFeatures` (WORKER_FEATURES; every feature by default).
 *
 * Split deployments (e.g. `worker-pipeline` + `worker-realtime`) share ONE bus queue, and whichever worker
 * dequeues an event fans it out. So every worker also *declares* the subscriptions of the features it does not
 * run: it dry-runs their registerWorkers() against an inert queue and a bus proxy whose subscribe() maps to
 * `eventBus.declare()`. The deliveries then wait in each subscriber's own queue for the worker that owns it.
 */
export async function startWorkers(ctx: FeatureContext, features: FeatureModule[] = createFeatureModules()): Promise<WorkerHandle> {
  const wanted = new Set(ctx.config.workerFeatures ?? WORKER_FEATURE_NAMES);
  // No restriction (the default) runs every module passed in, including ad-hoc ones (tests).
  const everything = WORKER_FEATURE_NAMES.every((n) => wanted.has(n));
  const local = everything ? features : features.filter((f) => wanted.has(f.name));
  const remote = everything ? [] : features.filter((f) => !wanted.has(f.name));

  for (const feature of local) {
    await feature.registerWorkers(ctx);
  }

  if (local.length > 0) {
    const declaringBus = new Proxy(ctx.eventBus, {
      get(target, prop, receiver) {
        if (prop === 'subscribe') {
          return (event: string, _handler: unknown, options: { name?: string } = {}) => {
            if (!options.name) throw new Error(`startWorkers: subscriptions to '${event}' must be named to be declared remotely`);
            (target as { declare(e: string, n: string): void }).declare(event, options.name);
            return () => undefined;
          };
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    const dryRun: FeatureContext = { ...ctx, eventBus: declaringBus, queue: inertQueueFactory() };
    for (const feature of remote) {
      await feature.registerWorkers(dryRun);
    }
  }

  return {
    features: local.map((f) => f.name),
    declared: local.length > 0 ? remote.map((f) => f.name) : [],
    async stop() {
      // Queues are owned by the container; container.close() closes processors and connections.
    },
  };
}
