/**
 * Core privacy module (docs/CONTRACTS.md section 13.3): candidate erasure route + PII retention cron.
 * Shaped like a FeatureModule so server.ts / workers.ts mount it with the features (WORKER_FEATURES name
 * 'privacy'), but it lives in core: it is the one cross-cutting writer allowed to anonymise every table.
 */
import type { FeatureContext, FeatureModule } from '../contracts';
import { runRetentionSweep } from './erasure';
import { registerPrivacyRoutes } from './routes';

export { eraseCandidate, findRetentionCandidates, runRetentionSweep, CANDIDATE_ERASED, RETENTION_ACTOR } from './erasure';

export const PRIVACY_QUEUE = 'privacy';
export const RETENTION_JOB = 'pii-retention-sweep';
export const RETENTION_CRON_KEY = 'pii-retention';
/** Sweep cadence: daily is plenty for a window measured in days. */
export const RETENTION_SWEEP_EVERY_MS = 24 * 3_600_000;

export function createPrivacyModule(): FeatureModule {
  return {
    name: 'privacy',
    async registerRoutes(app, ctx) {
      await registerPrivacyRoutes(app, ctx);
    },
    async registerWorkers(ctx: FeatureContext) {
      const queue = ctx.queue<Record<string, never>>(PRIVACY_QUEUE);
      queue.process(async (job) => {
        if (job.name !== RETENTION_JOB) return;
        // Bounded batches: keep sweeping until nothing eligible is left (each erasure is its own transaction).
        for (let i = 0; i < 50; i++) {
          const erased = await runRetentionSweep(ctx);
          if (erased.length === 0) break;
        }
      });
      if (ctx.config.piiRetentionDays > 0) {
        await queue.repeat(RETENTION_JOB, {}, { every: RETENTION_SWEEP_EVERY_MS, key: RETENTION_CRON_KEY });
      }
    },
  };
}
