import { loadConfig } from './core/config';
import { createContainer } from './core/container';
import { formatSeedSummary, seedPlatform } from './core/seed/seed-platform';
import { buildServer } from './core/server';
import { startWorkers } from './core/workers';

// Load apps/api/.env (or repo-root .env) when present. Node >= 20.12 provides process.loadEnvFile.
for (const file of ['.env', '../../.env']) {
  try {
    process.loadEnvFile(file);
    break;
  } catch {
    /* file absent */
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  const container = createContainer(config);
  const app = await buildServer(container, { logger: config.nodeEnv !== 'test' });

  if (config.runWorkers) {
    const workers = await startWorkers(container);
    app.log.info(`workers started in-process: ${workers.features.join(', ')}`);
  }

  if (config.seedOnBoot) {
    // Memory mode starts empty: seed the demo through the real pipeline before accepting traffic.
    await app.ready();
    const summary = await seedPlatform(app, container, { log: (l) => app.log.info(l) });
    console.log(formatSeedSummary(summary, config.webBaseUrl));
  }

  await app.listen({ host: config.host, port: config.port });
  app.log.info(
    `API ready (data=${container.mode}, queue=${config.queueDriver}, llm=${container.llm.name}/${container.llm.model})`,
  );

  const shutdown = async (signal: string) => {
    app.log.info(`${signal} received, shutting down`);
    await app.close();
    await container.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
