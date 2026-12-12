/**
 * Sourcing HTTP API (mounted under /api):
 *   POST /sourcing/batches/run      {jobIds?, requestedBy?} -> SourcingBatch (PENDING; COMPLETED once processed)
 *   GET  /sourcing/batches          ?limit=                 -> { items }
 *   GET  /sourcing/batches/:id                              -> SourcingBatch (+ sourcedCandidateIds)
 *   GET  /sourcing/candidates       ?batchId=&jobId=&limit= -> { items }
 * Auth: staff only (core default roles admin, recruiter). requestedBy is taken from the token.
 */
import { NotFoundError, parseOrThrow } from '@platform/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireUser, type SourcedCandidate, type SourcingBatch } from '../../../core/contracts';
import type { SourcingService } from '../workers/sourcing.service';

const RunBody = z.object({
  jobIds: z.array(z.string().min(1)).max(100).optional(),
});
const ListBatchesQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) });
const IdParams = z.object({ id: z.string().min(1) });
const CandidatesQuery = z.object({
  batchId: z.string().min(1).optional(),
  jobId: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

function sourcedIdsOf(batch: SourcingBatch): string[] {
  const ids = (batch.stats as { sourcedCandidateIds?: unknown } | null)?.sourcedCandidateIds;
  return Array.isArray(ids) ? (ids as string[]) : [];
}

function batchView(batch: SourcingBatch) {
  return { ...batch, sourcedCandidateIds: sourcedIdsOf(batch) };
}

/** Strips the heavy embedding vector from API payloads. */
function candidateView(c: SourcedCandidate) {
  const { embeddingJson: _embedding, ...rest } = c;
  return rest;
}

export async function registerSourcingRoutes(app: FastifyInstance, service: SourcingService): Promise<void> {
  app.post('/sourcing/batches/run', async (req, reply) => {
    const body = parseOrThrow(RunBody, req.body ?? {});
    const batch = await service.triggerBatch({ trigger: 'MANUAL', jobIds: body.jobIds, requestedBy: requireUser(req).email });
    reply.code(201);
    return batchView(batch!);
  });

  app.get('/sourcing/batches', async (req) => {
    const q = parseOrThrow(ListBatchesQuery, req.query ?? {});
    return { items: (await service.repo.listBatches(q.limit)).map(batchView) };
  });

  app.get('/sourcing/batches/:id', async (req) => {
    const { id } = parseOrThrow(IdParams, req.params);
    const batch = await service.repo.getBatch(id);
    if (!batch) throw new NotFoundError('SourcingBatch', id);
    return batchView(batch);
  });

  app.get('/sourcing/candidates', async (req) => {
    const q = parseOrThrow(CandidatesQuery, req.query ?? {});
    let includeIds: string[] | undefined;
    if (q.batchId) {
      const batch = await service.repo.getBatch(q.batchId);
      if (!batch) throw new NotFoundError('SourcingBatch', q.batchId);
      includeIds = sourcedIdsOf(batch);
    }
    const items = await service.repo.listCandidates({ batchId: q.batchId, includeIds, jobId: q.jobId, limit: q.limit });
    return { items: items.map(candidateView) };
  });
}
