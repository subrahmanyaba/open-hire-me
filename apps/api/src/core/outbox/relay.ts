/**
 * Outbox relay: publishes PENDING OutboxEvent rows to the EventBus and marks them PUBLISHED. A failed publish
 * is retried with exponential backoff (`availableAt`) and the row is marked FAILED after `maxAttempts`
 * (FAILED rows are the outbox's dead letters; re-arm one by setting status back to PENDING).
 *
 *  - prisma: rows are claimed with `SELECT ... FOR UPDATE SKIP LOCKED`, so any number of relays (API and
 *    worker nodes) can run concurrently without double-claiming.
 *  - memory: a simple loop over ctx.memory.OutboxEvent (in-flight rows are claimed in-process).
 *
 * Delivery is at-least-once: a crash after publish but before the PUBLISHED mark republishes the row, which the
 * EventBus dedupes by idempotency key.
 *
 *   const relay = startOutboxRelay(container, { intervalMs: 500 });   // in main/workers
 *   await relay.stop();
 *
 * Tests never start the timer: createTestContext().settle() calls `relay.drain()` deterministically.
 */
import { errorMessage } from '@platform/shared';
import { OutboxStatus, type EventName, type FeatureContext, type MemoryStore, type OutboxEvent } from '../contracts';
import type { CoreLogger } from '../logger';

export interface OutboxRelayOptions {
  /** Poll interval when the previous run found nothing to do (default 500 ms memory, 1000 ms prisma). */
  intervalMs?: number;
  /** Rows claimed per run (default 50). */
  batchSize?: number;
  /** Publish attempts before a row is marked FAILED (default 10). */
  maxAttempts?: number;
  /** First retry delay; doubles per attempt (default 1000 ms), capped at maxBackoffMs (default 5 min). */
  backoffMs?: number;
  maxBackoffMs?: number;
  logger?: CoreLogger;
}

export interface RelayStats {
  /** Rows examined in this run. */
  processed: number;
  published: number;
  /** Publish failures that will be retried. */
  retried: number;
  /** Rows that exhausted maxAttempts (status FAILED). */
  failed: number;
}

export interface OutboxRelay {
  /** One claim-and-publish pass over at most `batchSize` due rows. */
  runOnce(): Promise<RelayStats>;
  /** Runs passes until no due row is left (deterministic flush for tests/scripts). */
  drain(maxRounds?: number): Promise<RelayStats>;
  /** Starts the polling loop (idempotent). */
  start(): void;
  /** Stops the loop and waits for an in-flight pass. */
  stop(): Promise<void>;
  readonly running: boolean;
}

export type OutboxRelayContext = Pick<FeatureContext, 'mode' | 'db' | 'memory' | 'eventBus' | 'clock'> & { log?: CoreLogger };

/** Rows a memory relay is currently publishing (shared by every relay over the same store). */
const inFlight = new WeakMap<MemoryStore, Set<string>>();

const emptyStats = (): RelayStats => ({ processed: 0, published: 0, retried: 0, failed: 0 });

function addStats(a: RelayStats, b: RelayStats): RelayStats {
  return { processed: a.processed + b.processed, published: a.published + b.published, retried: a.retried + b.retried, failed: a.failed + b.failed };
}

export function createOutboxRelay(ctx: OutboxRelayContext, options: OutboxRelayOptions = {}): OutboxRelay {
  const batchSize = options.batchSize ?? 50;
  const maxAttempts = options.maxAttempts ?? 10;
  const backoffMs = options.backoffMs ?? 1000;
  const maxBackoffMs = options.maxBackoffMs ?? 5 * 60_000;
  const intervalMs = options.intervalMs ?? (ctx.mode === 'prisma' ? 1000 : 500);
  const log = () => options.logger ?? ctx.log;

  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let current: Promise<unknown> | undefined;

  async function publish(row: Pick<OutboxEvent, 'event' | 'payload' | 'idempotencyKey' | 'correlationId'>): Promise<void> {
    await ctx.eventBus.publish(row.event as EventName, row.payload as never, {
      idempotencyKey: row.idempotencyKey,
      correlationId: row.correlationId,
    });
  }

  /** Next state for a row whose publish just failed (attempts already incremented). */
  function failure(attempts: number, error: unknown, now: Date) {
    const lastError = errorMessage(error).slice(0, 2000);
    if (attempts >= maxAttempts) return { status: OutboxStatus.FAILED, lastError, availableAt: now };
    const delay = Math.min(maxBackoffMs, backoffMs * 2 ** (attempts - 1));
    return { status: OutboxStatus.PENDING, lastError, availableAt: new Date(now.getTime() + delay) };
  }

  function report(row: Pick<OutboxEvent, 'id' | 'event' | 'correlationId'>, attempts: number, status: string, error: unknown): void {
    const l = log()?.child({ correlationId: row.correlationId, outboxId: row.id, event: row.event });
    if (status === OutboxStatus.FAILED) l?.error({ err: error, attempts }, 'outbox event FAILED after max attempts (dead-lettered)');
    else l?.warn({ err: error, attempts }, 'outbox publish failed; will retry');
  }

  async function runOnceMemory(): Promise<RelayStats> {
    const m = ctx.memory;
    const claimed = inFlight.get(m) ?? new Set<string>();
    inFlight.set(m, claimed);
    const now = ctx.clock();
    const due = m.OutboxEvent.filter(
      (r) => r.status === OutboxStatus.PENDING && r.availableAt.getTime() <= now.getTime() && !claimed.has(r.id),
    ).slice(0, batchSize);
    for (const r of due) claimed.add(r.id);
    const stats = emptyStats();
    try {
      for (const row of due) {
        stats.processed += 1;
        row.attempts += 1;
        try {
          await publish(row);
          row.status = OutboxStatus.PUBLISHED;
          row.publishedAt = ctx.clock();
          row.lastError = null;
          stats.published += 1;
        } catch (error) {
          const next = failure(row.attempts, error, ctx.clock());
          Object.assign(row, next);
          if (next.status === OutboxStatus.FAILED) stats.failed += 1;
          else stats.retried += 1;
          report(row, row.attempts, next.status, error);
        }
      }
    } finally {
      for (const r of due) claimed.delete(r.id);
    }
    return stats;
  }

  async function runOncePrisma(): Promise<RelayStats> {
    const db = ctx.db;
    if (!db) throw new Error("outbox relay: mode is 'prisma' but ctx.db is null");
    const now = ctx.clock();
    return db.$transaction(
      async (tx) => {
        const rows = await tx.$queryRaw<OutboxEvent[]>`
          SELECT * FROM "OutboxEvent"
          WHERE "status" = 'PENDING' AND "availableAt" <= ${now}
          ORDER BY "createdAt", "id"
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED`;
        const stats = emptyStats();
        for (const row of rows) {
          stats.processed += 1;
          const attempts = row.attempts + 1;
          try {
            await publish(row);
            await tx.outboxEvent.update({
              where: { id: row.id },
              data: { status: OutboxStatus.PUBLISHED, publishedAt: ctx.clock(), attempts, lastError: null },
            });
            stats.published += 1;
          } catch (error) {
            const next = failure(attempts, error, ctx.clock());
            await tx.outboxEvent.update({ where: { id: row.id }, data: { ...next, attempts } });
            if (next.status === OutboxStatus.FAILED) stats.failed += 1;
            else stats.retried += 1;
            report(row, attempts, next.status, error);
          }
        }
        return stats;
      },
      { timeout: 60_000 },
    );
  }

  const runOnce = (): Promise<RelayStats> => {
    const p = ctx.mode === 'prisma' ? runOncePrisma() : runOnceMemory();
    current = p.catch(() => undefined);
    return p;
  };

  const relay: OutboxRelay = {
    runOnce,
    async drain(maxRounds = 1000) {
      let total = emptyStats();
      for (let i = 0; i < maxRounds; i++) {
        const s = await runOnce();
        total = addStats(total, s);
        if (s.processed === 0) break;
      }
      return total;
    },
    start() {
      if (running) return;
      running = true;
      const tick = async () => {
        let busy = false;
        try {
          const s = await runOnce();
          busy = s.processed >= batchSize;
        } catch (error) {
          log()?.error({ err: error }, 'outbox relay pass failed');
        }
        if (!running) return;
        timer = setTimeout(() => void tick(), busy ? 0 : intervalMs);
        timer.unref?.();
      };
      timer = setTimeout(() => void tick(), 0);
      timer.unref?.();
    },
    async stop() {
      running = false;
      if (timer) clearTimeout(timer);
      timer = undefined;
      await current;
    },
    get running() {
      return running;
    },
  };
  return relay;
}

/** Creates and starts a relay (call from main / the worker entrypoint; `await relay.stop()` on shutdown). */
export function startOutboxRelay(ctx: OutboxRelayContext, options: OutboxRelayOptions = {}): OutboxRelay {
  const relay = createOutboxRelay(ctx, options);
  relay.start();
  return relay;
}
