/**
 * Staff routes for candidate interview links (docs/CONTRACTS.md section 13.3). Kept apart from the candidate
 * token routes in routes.ts: these require a staff JWT.
 */
import type { FastifyInstance } from 'fastify';
import { parseOrThrow, z } from '@platform/shared';
import { requireUser } from '../../../core/contracts';
import type { InterviewService } from './interview-service';

const zSessionParams = z.object({ sessionId: z.string().trim().min(1).max(128) });

export async function registerInterviewLinkRoutes(app: FastifyInstance, service: InterviewService): Promise<void> {
  /** Revokes the candidate's interview link: GET/POST /interview/:token answer 410 LINK_REVOKED afterwards. */
  app.post('/interviews/:sessionId/revoke-link', { config: { roles: ['admin', 'recruiter'] } }, async (req) => {
    const { sessionId } = parseOrThrow(zSessionParams, req.params, 'Invalid session id');
    return service.revokeLink(sessionId, requireUser(req).email);
  });
}
