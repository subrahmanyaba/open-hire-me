import type { FastifyInstance } from 'fastify';
import { parseOrThrow } from '@platform/shared';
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
 */
export async function registerOnboardingRoutes(app: FastifyInstance, pipeline: OnboardingPipeline): Promise<void> {
  app.post('/jobs', async (req, reply) => {
    const input = parseOrThrow(CreateJobInputSchema, req.body ?? {}, 'Invalid job');
    const { job, onboardingError } = await pipeline.createJob(input);
    return reply.status(201).send({ ...toJobView(job), onboardingError });
  });

  app.get('/jobs', async (req) => {
    const query = parseOrThrow(ListJobsQuerySchema, req.query ?? {}, 'Invalid query');
    const jobs = await pipeline.repo.list({ state: query.state, limit: query.limit });
    return { items: jobs.map(toJobView) };
  });

  app.get('/jobs/:id', async (req) => {
    const { id } = parseOrThrow(JobIdParamsSchema, req.params);
    return toJobView(await pipeline.mustGet(id));
  });

  app.patch('/jobs/:id/status', async (req) => {
    const { id } = parseOrThrow(JobIdParamsSchema, req.params);
    const body = parseOrThrow(UpdateJobStatusInputSchema, req.body ?? {}, 'Invalid status change');
    const job = await pipeline.changeStatus(id, body.status, body.actor ?? 'recruiter', body.reason);
    return toJobView(job);
  });

  app.post('/jobs/:id/onboard', async (req) => {
    const { id } = parseOrThrow(JobIdParamsSchema, req.params);
    return toJobView(await pipeline.onboard(id, 'recruiter'));
  });
}
