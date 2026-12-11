/**
 * client-feedback HTTP routes (mounted under /api):
 *   GET  /reports                     Client Portal outbox + pending sign-offs (?status=&jobId=)
 *   GET  /reports/:id                 full brief + live audit trail (id = reportId or matchId)
 *   POST /reports/:matchId/signoff    HITL Gate 2 recruiter sign-off -> DELIVERED, match CLIENT_NOTIFIED
 *   POST /reports/:id/decision        client decision HIRED | REJECTED
 *   GET  /settings/hitl, PUT /settings/hitl
 */
import type { FastifyInstance } from 'fastify';
import { parseOrThrow } from '@platform/shared';
import { DecisionBody, HitlSettingsBody, ListReportsQuery, SignoffBody } from '../domain/types';
import type { ClientFeedbackService } from '../report-service';

export async function registerClientFeedbackRoutes(app: FastifyInstance, service: ClientFeedbackService): Promise<void> {
  app.get('/reports', async (req) => {
    const query = parseOrThrow(ListReportsQuery, req.query ?? {}, 'Invalid query');
    return { items: await service.list(query) };
  });

  app.get<{ Params: { id: string } }>('/reports/:id', async (req) => service.get(req.params.id));

  app.post<{ Params: { matchId: string } }>('/reports/:matchId/signoff', async (req) => {
    const body = parseOrThrow(SignoffBody, req.body ?? {}, 'Invalid sign-off');
    return service.signoff(req.params.matchId, body.recruiter, body.note);
  });

  app.post<{ Params: { id: string } }>('/reports/:id/decision', async (req) => {
    const body = parseOrThrow(DecisionBody, req.body ?? {}, 'Invalid decision');
    return service.decide(req.params.id, body.decision, body.decidedBy ?? 'client', body.note);
  });

  app.get('/settings/hitl', async () => service.getHitlSettings());

  app.put('/settings/hitl', async (req) => {
    const body = parseOrThrow(HitlSettingsBody, req.body ?? {}, 'Invalid HITL settings');
    return service.setHitlSettings(body.gate2Enabled, body.updatedBy ?? 'recruiter');
  });
}
