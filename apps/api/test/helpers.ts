import type { FastifyInstance } from 'fastify';
import { createFeatureModules, createTestContext, type TestContext, type TestContextOverrides } from '../src/core/container';
import type { FeatureModule } from '../src/core/contracts';
import { buildServer } from '../src/core/server';
import { startWorkers } from '../src/core/workers';

export interface TestApp {
  app: FastifyInstance;
  ctx: TestContext;
  close(): Promise<void>;
}

/**
 * Inject-able Fastify app over createTestContext() (memory data, memory queues, MockLLM, fixed clock).
 * Workers are registered by default so events flow end-to-end; call `await ctx.settle()` after an
 * action to let queued jobs/events finish.
 *
 *   const { app, ctx, close } = await buildTestApp();
 *   ctx.llm.onTool('decompose_job', () => ({ ... }));
 *   const res = await app.inject({ method: 'POST', url: '/api/jobs', payload: {...} });
 *   await ctx.settle();
 */
export async function buildTestApp(
  options: { overrides?: TestContextOverrides; withWorkers?: boolean; features?: FeatureModule[] } = {},
): Promise<TestApp> {
  const ctx = createTestContext(options.overrides);
  const features = options.features ?? createFeatureModules();
  if (options.withWorkers !== false) await startWorkers(ctx, features);
  const app = await buildServer(ctx, { features });
  await app.ready();
  return {
    app,
    ctx,
    async close() {
      await app.close();
      await ctx.close();
    },
  };
}
