import type { FastifyInstance } from 'fastify';
import { parseOrThrow } from '@platform/shared';
import type { OutreachService } from '../domain/outreach-service';
import { BookSlotSchema, IdParamSchema, ReplyBodySchema, SimulateReplySchema, TokenParamSchema } from '../domain/rules';

export async function registerOutreachRoutes(app: FastifyInstance, service: OutreachService): Promise<void> {
  // Candidate Inbox Simulator
  app.get('/inbox', async () => ({ items: await service.listInbox() }));

  app.get('/outreach/threads/:id', async (req) => {
    const { id } = parseOrThrow(IdParamSchema, req.params, 'Invalid thread id');
    return service.getThreadDetail(id);
  });

  app.post('/outreach/threads/:id/reply', async (req, reply) => {
    const { id } = parseOrThrow(IdParamSchema, req.params, 'Invalid thread id');
    const { body } = parseOrThrow(ReplyBodySchema, req.body ?? {}, 'Invalid reply');
    const message = await service.recordReply(id, body);
    return reply.status(201).send({ message });
  });

  app.post('/outreach/threads/:id/simulate-reply', async (req, reply) => {
    const { id } = parseOrThrow(IdParamSchema, req.params, 'Invalid thread id');
    const { intent } = parseOrThrow(SimulateReplySchema, req.body ?? {}, 'Invalid simulate-reply request');
    const message = await service.simulateReply(id, intent);
    return reply.status(201).send({ message });
  });

  // Slot picker
  app.get('/schedule/:token', async (req) => {
    const { token } = parseOrThrow(TokenParamSchema, req.params, 'Invalid token');
    return service.getSchedule(token);
  });

  app.post('/schedule/:token', async (req) => {
    const { token } = parseOrThrow(TokenParamSchema, req.params, 'Invalid token');
    const { slotId } = parseOrThrow(BookSlotSchema, req.body ?? {}, 'Invalid booking request');
    return service.bookSlot(token, slotId);
  });
}
