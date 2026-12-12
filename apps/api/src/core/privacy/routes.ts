/**
 * DELETE /api/candidates/:id (admin only): erases the candidate's PII everywhere it lives (see erasure.ts).
 * Idempotent: a second call answers 200 with `alreadyErased: true`.
 */
import type { FastifyInstance } from 'fastify';
import { parseOrThrow, z } from '@platform/shared';
import { requireUser, type FeatureContext } from '../contracts';
import { eraseCandidate } from './erasure';

const zParams = z.object({ id: z.string().trim().min(1).max(128) });

export async function registerPrivacyRoutes(app: FastifyInstance, ctx: FeatureContext): Promise<void> {
  app.delete('/candidates/:id', { config: { roles: ['admin'] } }, async (req) => {
    const { id } = parseOrThrow(zParams, req.params, 'Invalid candidate id');
    return eraseCandidate(ctx, id, { actor: requireUser(req).email, reason: 'request' });
  });
}
