import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { parseOrThrow, zLimit } from '@platform/shared';
import type { FeatureContext } from '../contracts';
import { createObservabilityRepository } from './repository';

const AgentRunQuery = z.object({
  jobId: z.string().optional(),
  candidateId: z.string().optional(),
  batchId: z.string().optional(),
  matchId: z.string().optional(),
  agentName: z.string().optional(),
  featureName: z.string().optional(),
  limit: zLimit(100, 1000),
});

const AuditLogQuery = z.object({
  entityId: z.string().optional(),
  entityType: z.string().optional(),
  actor: z.string().optional(),
  limit: zLimit(100, 1000),
});

/** GET /health, /agent-runs, /audit-logs, /pipeline/summary (registered under the /api prefix). */
export async function registerObservabilityRoutes(app: FastifyInstance, ctx: FeatureContext): Promise<void> {
  const repo = createObservabilityRepository(ctx);

  app.get('/health', async () => ({
    status: 'ok',
    time: ctx.clock().toISOString(),
    dataDriver: ctx.mode,
    queueDriver: ctx.config.queueDriver,
    llm: { provider: ctx.llm.name, model: ctx.llm.model },
    hitlGate2Enabled: ctx.config.hitlGate2Enabled,
  }));

  app.get('/agent-runs', async (req) => {
    const q = parseOrThrow(AgentRunQuery, req.query, 'Invalid query');
    return { items: await repo.agentRuns(q) };
  });

  app.get('/audit-logs', async (req) => {
    const q = parseOrThrow(AuditLogQuery, req.query, 'Invalid query');
    return { items: await repo.auditLogs(q) };
  });

  app.get('/pipeline/summary', async () => repo.pipelineSummary());
}
