import type { FastifyInstance } from 'fastify';
import { parseOrThrow, z, zId } from '@platform/shared';
import type { InterviewService } from './interview-service';

const zTokenParams = z.object({ token: z.string().trim().min(1).max(256) });
const zIdParams = z.object({ id: zId });
// Length limits are enforced by the modality adapter (after normalization).
const zMessageBody = z.object({ content: z.string() });

/**
 * Auth: the candidate routes (/interview/:token, start, messages) are public - the interview token is the
 * credential - and rate limited (60/min per IP+token; messages 20/min per token). Scores are staff-only.
 */
export async function registerInterviewRoutes(app: FastifyInstance, service: InterviewService): Promise<void> {
  // Registered before /interview/:token so the static segment is unambiguous.
  app.get('/interview/sessions/:id/score', async (req) => {
    const { id } = parseOrThrow(zIdParams, req.params, 'Invalid session id');
    return service.getScore(id);
  });

  app.get('/interview/:token', { config: { public: true, rateLimitPolicy: 'candidate' } }, async (req) => {
    const { token } = parseOrThrow(zTokenParams, req.params, 'Invalid interview token');
    return service.getView(token);
  });

  app.post('/interview/:token/start', { config: { public: true, rateLimitPolicy: 'candidate' } }, async (req) => {
    const { token } = parseOrThrow(zTokenParams, req.params, 'Invalid interview token');
    return service.start(token);
  });

  app.post('/interview/:token/messages', { config: { public: true, rateLimitPolicy: 'candidate-message' } }, async (req) => {
    const { token } = parseOrThrow(zTokenParams, req.params, 'Invalid interview token');
    const { content } = parseOrThrow(zMessageBody, req.body ?? {}, 'Invalid message');
    return service.answer(token, content);
  });
}
