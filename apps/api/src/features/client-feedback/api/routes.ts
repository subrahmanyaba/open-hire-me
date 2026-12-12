/**
 * client-feedback HTTP routes (mounted under /api):
 *   GET  /reports                     Client Portal outbox + pending sign-offs (?status=&jobId=)
 *   GET  /reports/:id                 full brief + live audit trail (id = reportId or matchId)
 *   POST /reports/:matchId/signoff    HITL Gate 2 recruiter sign-off -> DELIVERED, match CLIENT_NOTIFIED
 *   POST /reports/:id/decision        client decision HIRED | REJECTED
 *   GET  /settings/hitl, PUT /settings/hitl
 * Auth: staff (admin, recruiter) see everything; role `client` sees only DELIVERED reports of its own jobs
 * (Job.client === user.clientName; anything else is 404) and may record its HIRED/REJECTED decision on them.
 * Sign-off is staff-only; changing settings is admin-only (reading them: staff). Actor identities always come from the token.
 */
import type { FastifyInstance } from 'fastify';
import { NotFoundError, parseOrThrow } from '@platform/shared';
import { canSeeClientJob, requireUser, type AuthUser } from '../../../core/contracts';
import { DecisionBody, HitlSettingsBody, ListReportsQuery, SignoffBody } from '../domain/types';
import type { ClientFeedbackService } from '../report-service';

const ALL_ROLES = ['admin', 'recruiter', 'client'] as const;

/** A client may only touch DELIVERED reports of its own jobs. */
function clientMayAccess(user: AuthUser, report: { client: string | null; status: string }): boolean {
  return user.role !== 'client' || (canSeeClientJob(user, report.client) && report.status === 'DELIVERED');
}

export async function registerClientFeedbackRoutes(app: FastifyInstance, service: ClientFeedbackService): Promise<void> {
  app.get('/reports', { config: { roles: ALL_ROLES } }, async (req) => {
    const query = parseOrThrow(ListReportsQuery, req.query ?? {}, 'Invalid query');
    const user = requireUser(req);
    const items = await service.list(query);
    return { items: items.filter((r) => clientMayAccess(user, r)) };
  });

  app.get<{ Params: { id: string } }>('/reports/:id', { config: { roles: ALL_ROLES } }, async (req) => {
    const report = await service.get(req.params.id);
    if (!clientMayAccess(requireUser(req), { client: report.client ?? null, status: report.status ?? '' })) {
      throw new NotFoundError('ClientReport', req.params.id);
    }
    return report;
  });

  app.post<{ Params: { matchId: string } }>('/reports/:matchId/signoff', async (req) => {
    const body = parseOrThrow(SignoffBody, req.body ?? {}, 'Invalid sign-off');
    return service.signoff(req.params.matchId, requireUser(req).email, body.note);
  });

  app.post<{ Params: { id: string } }>('/reports/:id/decision', { config: { roles: ALL_ROLES } }, async (req) => {
    const body = parseOrThrow(DecisionBody, req.body ?? {}, 'Invalid decision');
    const user = requireUser(req);
    if (user.role === 'client') {
      const report = await service.get(req.params.id);
      if (!clientMayAccess(user, { client: report.client ?? null, status: report.status ?? '' })) {
        throw new NotFoundError('ClientReport', req.params.id);
      }
    }
    return service.decide(req.params.id, body.decision, user.email, body.note);
  });

  // Reading the gate state is harmless for staff (the recruiter UI shows it); changing it is admin-only.
  app.get('/settings/hitl', async () => service.getHitlSettings());

  app.put('/settings/hitl', { config: { roles: ['admin'] } }, async (req) => {
    const body = parseOrThrow(HitlSettingsBody, req.body ?? {}, 'Invalid HITL settings');
    return service.setHitlSettings(body.gate2Enabled, requireUser(req).email);
  });
}
