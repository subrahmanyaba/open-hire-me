/**
 * HTTP entrypoint. Serves the REST API; with RUN_WORKERS=true (always in memory-queue mode) it also runs the
 * feature workers in-process. The outbox relay always runs here: relays are safe to run on any number of nodes
 * (Postgres rows are claimed with FOR UPDATE SKIP LOCKED). For a split deployment run `src/worker.ts` separately.
 */
import { loadConfig } from './core/config';
import { createContainer } from './core/container';
import { loadDotEnv } from './core/env';
import { formatSeedSummary, seedPlatform } from './core/seed/seed-platform';
import { buildServer } from './core/server';
import { startWorkers } from './core/workers';

loadDotEnv();

async function main(): Promise<void> {
  const config = loadConfig();
  const container = createContainer(config);
  const app = await buildServer(container, { logger: config.nodeEnv !== 'test' });

  if (config.runWorkers) {
    const workers = await startWorkers(container);
    app.log.info(`workers started in-process: ${workers.features.join(', ')}`);
  } else {
    app.log.info('RUN_WORKERS=false: HTTP only (run src/worker.ts for the feature workers)');
  }

  if (config.seedOnBoot) {
    // Memory mode starts empty: seed the demo through the real pipeline before accepting traffic.
    await app.ready();
    const summary = await seedPlatform(app, container, { log: (l) => app.log.info(l) });
    process.stdout.write(`${formatSeedSummary(summary, config.webBaseUrl)}\n`);
  }

  container.outbox.start();

  await app.listen({ host: config.host, port: config.port });
  app.log.info(
    `API ready (data=${container.mode}, queue=${config.queueDriver}, llm=${container.llm.name}/${container.llm.model}, outbox relay on)`,
  );

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    app.log.info(`${signal} received, shutting down`);
    await app.close();
    await container.close(); // stops the outbox relay, closes queues and the DB connection
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
