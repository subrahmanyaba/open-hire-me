/**
 * `npm run seed` - seeds the demo through the real feature pipeline (see src/core/seed/seed-platform.ts).
 *
 * Uses DATA_DRIVER from the environment (Postgres when DATABASE_URL is set) and always runs the queues/workers
 * in-process (QUEUE_DRIVER=memory) so the seed can wait for every agent to finish before exiting.
 * Idempotent: does nothing (but prints the demo links) when jobs already exist; pass --force to seed again.
 */
import { loadConfig } from '../src/core/config';
import { createContainer } from '../src/core/container';
import { formatSeedSummary, seedPlatform } from '../src/core/seed/seed-platform';
import { buildServer } from '../src/core/server';
import { startWorkers } from '../src/core/workers';

for (const file of ['.env', '../../.env']) {
  try {
    process.loadEnvFile(file);
    break;
  } catch {
    /* file absent */
  }
}

async function main(): Promise<void> {
  const config = { ...loadConfig(), queueDriver: 'memory' as const, runWorkers: true };
  const container = createContainer(config);
  if (container.mode === 'memory') {
    console.warn('[seed] DATA_DRIVER=memory: data lives only in this process. Start the API with DATA_DRIVER=memory instead - it auto-seeds on boot.');
  }
  try {
    await startWorkers(container);
    const app = await buildServer(container);
    await app.ready();
    const summary = await seedPlatform(app, container, { force: process.argv.includes('--force'), log: (l) => console.log(l) });
    console.log(formatSeedSummary(summary, config.webBaseUrl));
    await app.close();
  } finally {
    await container.close();
  }
}

main().catch((err) => {
  console.error('[seed] failed:', err);
  process.exit(1);
});
