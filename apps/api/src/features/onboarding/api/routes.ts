import type { FastifyInstance } from 'fastify';
import { NotFoundError, parseOrThrow } from '@platform/shared';
import { canSeeClientJob, requireUser } from '../../../core/contracts';
import {
  CreateJobInputSchema,
  JobIdParamsSchema,
  ListJobsQuerySchema,
  UpdateJobStatusInputSchema,
} from '../domain/job-input';
import { toJobView } from '../domain/job-view';
import type { OnboardingPipeline } from '../workers/onboarding-pipeline';

/**
 * Onboarding HTTP API (mounted under /api):
 *   POST  /jobs               create DRAFT job, decompose JD (OnboardingAgent), activate, publish JOB_ONBOARDED
 *   GET   /jobs               { items } newest first; ?state=&limit=
 *   GET   /jobs/:id           job with criteria + rubric + boolean queries
 *   PATCH /jobs/:id/status    { status, actor?, reason? } - state-machine validated (409 on invalid)
 *   POST  /jobs/:id/onboard   retry decomposition for a DRAFT job (e.g. after an LLM failure)
 * Auth (core default-deny): staff (admin, recruiter) everywhere; role `client` may only read its own jobs
 * (Job.client === user.clientName) - another client's job is 404. createdBy / actor come from the token.
 */
export async function registerOnboardingRoutes(app: FastifyInstance, pipeline: OnboardingPipeline): Promise<void> {
  app.post('/jobs', async (req, reply) => {
    const input = parseOrThrow(CreateJobInputSchema, req.body ?? {}, 'Invalid job');
    const { job, onboardingError } = await pipeline.createJob({ ...input, createdBy: requireUser(req).email });
    return reply.status(201).send({ ...toJobView(job), onboardingError });
  });

  app.get('/jobs', { config: { roles: ['admin', 'recruiter', 'client'] } }, async (req) => {
    const query = parseOrThrow(ListJobsQuerySchema, req.query ?? {}, 'Invalid query');
    const user = requireUser(req);
    const client = user.role === 'client' ? (user.clientName ?? '\u0000no-client') : undefined;
    const jobs = await pipeline.repo.list({ state: query.state, limit: query.limit, client });
    return { items: jobs.map(toJobView) };
  });

  app.get('/jobs/:id', { config: { roles: ['admin', 'recruiter', 'client'] } }, async (req) => {
    const { id } = parseOrThrow(JobIdParamsSchema, req.params);
    const job = await pipeline.mustGet(id);
    // No existence leak: another client's job looks exactly like a missing one.
    if (!canSeeClientJob(requireUser(req), job.client)) throw new NotFoundError('Job', id);
    return toJobView(job);
  });

  app.patch('/jobs/:id/status', async (req) => {
    const { id } = parseOrThrow(JobIdParamsSchema, req.params);
    const body = parseOrThrow(UpdateJobStatusInputSchema, req.body ?? {}, 'Invalid status change');
    const job = await pipeline.changeStatus(id, body.status, requireUser(req).email, body.reason);
    return toJobView(job);
  });

  app.post('/jobs/:id/onboard', async (req) => {
    const { id } = parseOrThrow(JobIdParamsSchema, req.params);
    return toJobView(await pipeline.onboard(id, requireUser(req).email));
  });
}
