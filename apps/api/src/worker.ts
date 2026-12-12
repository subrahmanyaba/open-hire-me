/**
 * Worker entrypoint (no HTTP): runs the workers of WORKER_FEATURES (comma-separated; default all) plus an outbox
 * relay. Needs shared infrastructure (DATA_DRIVER=prisma + QUEUE_DRIVER=bullmq): with memory drivers a separate
 * process would see none of the API's data, so this refuses to start.
 *
 *   WORKER_FEATURES=onboarding,sourcing,matching,client-feedback npm run worker -w @platform/api
 */
import { loadConfig } from './core/config';
import { createContainer } from './core/container';
import { loadDotEnv } from './core/env';
import { startWorkers } from './core/workers';

loadDotEnv();

async function main(): Promise<void> {
  const config = loadConfig();
  if (config.queueDriver !== 'bullmq' || config.dataDriver !== 'prisma') {
    throw new Error(
      'worker.ts needs QUEUE_DRIVER=bullmq and DATA_DRIVER=prisma (memory drivers live inside one process - use `npm run dev` instead)',
    );
  }
  const container = createContainer(config);
  const log = container.log.child({ component: 'worker' });

  const workers = await startWorkers(container);
  container.outbox.start();
  log.info(
    { features: workers.features, declared: workers.declared, llm: `${container.llm.name}/${container.llm.model}` },
    `worker ready: ${workers.features.join(', ')} (+ outbox relay)`,
  );

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    log.info(`${signal} received, draining and shutting down`);
    await workers.stop();
    await container.close(); // stops the relay, closes BullMQ workers/queues and Prisma
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
