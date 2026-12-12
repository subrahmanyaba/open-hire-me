import { ConflictError, errorMessage, NotFoundError } from '@platform/shared';
import { EVENTS, outboxMessage, type FeatureContext, type Job, type JobState } from '../../../core/contracts';
import { OnboardingAgent } from '../agent/onboarding-agent';
import type { CreateJobInput, JobConstraints } from '../domain/job-input';
import { JobConstraintsInputSchema } from '../domain/job-input';
import { assertJobTransition } from '../domain/job-state';
import { createJobRepository, type JobRepository } from '../repository';

export const ENTITY_TYPE = 'Job';
export const SYSTEM_ACTOR = 'OnboardingAgent';

export const AUDIT_ACTIONS = {
  CREATED: 'JOB_CREATED',
  ONBOARDED: 'JOB_ONBOARDED',
  ONBOARDING_FAILED: 'JOB_ONBOARDING_FAILED',
  STATUS_CHANGED: 'JOB_STATUS_CHANGED',
} as const;

export interface CreateJobResult {
  job: Job;
  onboardingError: string | null;
}

/**
 * The onboarding use-cases: create (DRAFT) -> decompose with OnboardingAgent -> persist criteria/rubric/embedding
 * -> DRAFT -> ACTIVE_SOURCING -> publish JOB_ONBOARDED; plus recruiter-driven status changes.
 * Shared by the HTTP routes (synchronous path) and the `onboarding` queue worker (async/retry path).
 */
export class OnboardingPipeline {
  readonly repo: JobRepository;
  private readonly agent: OnboardingAgent;

  constructor(private readonly ctx: FeatureContext) {
    this.repo = createJobRepository(ctx);
    this.agent = new OnboardingAgent({ llm: ctx.llm, agentRuns: ctx.agentRuns, clock: ctx.clock });
  }

  async createJob(input: CreateJobInput): Promise<CreateJobResult> {
    const actor = input.createdBy ?? 'recruiter';
    const job = await this.repo.create({
      title: input.title,
      client: input.client,
      rawDescription: input.rawDescription,
      constraints: stripUndefined(input.constraints),
      createdBy: input.createdBy ?? null,
    });
    await this.ctx.audit.log({
      actor,
      action: AUDIT_ACTIONS.CREATED,
      entityType: ENTITY_TYPE,
      entityId: job.id,
      after: { state: job.state, title: job.title, client: job.client },
      metadata: { constraints: job.constraints },
    });
    try {
      return { job: await this.onboard(job.id), onboardingError: null };
    } catch (err) {
      // The job stays DRAFT; the recruiter can retry with PATCH {status: ACTIVE_SOURCING} or POST /jobs/:id/onboard.
      return { job: (await this.repo.findById(job.id)) ?? job, onboardingError: errorMessage(err) };
    }
  }

  /**
   * Runs the OnboardingAgent for a DRAFT job and activates it. Idempotent: a job that is already past DRAFT is
   * returned unchanged (no second agent run, no duplicate event).
   */
  async onboard(jobId: string, actor = SYSTEM_ACTOR): Promise<Job> {
    const job = await this.mustGet(jobId);
    if (job.state !== 'DRAFT') return job;
    assertJobTransition('DRAFT', 'ACTIVE_SOURCING');

    let saved: Job;
    try {
      const { decomposition, embedding } = await this.agent.run(
        {
          jobId: job.id,
          title: job.title,
          client: job.client,
          rawDescription: job.rawDescription,
          constraints: parseConstraints(job.constraints),
        },
        { jobId: job.id },
      );
      saved = await this.repo.saveDecomposition(job.id, { decomposition, embedding });
    } catch (err) {
      await this.ctx.audit.log({
        actor: SYSTEM_ACTOR,
        action: AUDIT_ACTIONS.ONBOARDING_FAILED,
        entityType: ENTITY_TYPE,
        entityId: job.id,
        metadata: { error: errorMessage(err) },
      });
      throw err;
    }

    const activated = await this.repo.transitionState(job.id, 'DRAFT', 'ACTIVE_SOURCING', {
      onboardedAt: this.ctx.clock(),
      events: [outboxMessage(EVENTS.JOB_ONBOARDED, { jobId: job.id }, `job-onboarded:${job.id}`)],
    });
    if (!activated) {
      // Someone else moved it (e.g. a concurrent onboarding or a CLOSE) - don't publish twice.
      return (await this.repo.findById(job.id)) ?? saved;
    }
    await this.ctx.audit.log({
      actor,
      action: AUDIT_ACTIONS.ONBOARDED,
      entityType: ENTITY_TYPE,
      entityId: job.id,
      before: { state: 'DRAFT' },
      after: { state: activated.state },
      metadata: {
        mustHaveSkills: (activated.criteria as { mustHaveSkills?: string[] } | null)?.mustHaveSkills ?? [],
        rubricCriteria: Array.isArray(activated.rubric) ? activated.rubric.length : 0,
        booleanQueries: activated.booleanQueries.length,
      },
    });
    return activated;
  }

  /**
   * Recruiter status change, validated by the job state machine (InvalidTransitionError -> 409).
   * DRAFT -> ACTIVE_SOURCING runs the full onboarding (decomposition + JOB_ONBOARDED).
   */
  async changeStatus(jobId: string, to: JobState, actor = 'recruiter', reason?: string): Promise<Job> {
    const job = await this.mustGet(jobId);
    const from = job.state as JobState;
    assertJobTransition(from, to);

    if (from === 'DRAFT' && to === 'ACTIVE_SOURCING') {
      const onboarded = await this.onboard(jobId, actor);
      if (onboarded.state !== 'ACTIVE_SOURCING') {
        throw new ConflictError(`Job '${jobId}' could not be activated (state is ${onboarded.state})`);
      }
      return onboarded;
    }

    const updated = await this.repo.transitionState(jobId, from, to);
    if (!updated) throw new ConflictError(`Job '${jobId}' changed state concurrently; reload and retry`);
    await this.ctx.audit.log({
      actor,
      action: AUDIT_ACTIONS.STATUS_CHANGED,
      entityType: ENTITY_TYPE,
      entityId: jobId,
      before: { state: from },
      after: { state: to },
      ...(reason ? { metadata: { reason } } : {}),
    });
    return updated;
  }

  async mustGet(jobId: string): Promise<Job> {
    const job = await this.repo.findById(jobId);
    if (!job) throw new NotFoundError('Job', jobId);
    return job;
  }
}

function parseConstraints(raw: unknown): JobConstraints {
  const parsed = JobConstraintsInputSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : {};
}

function stripUndefined(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}
