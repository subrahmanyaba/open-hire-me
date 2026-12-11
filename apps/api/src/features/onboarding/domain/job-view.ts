import type { Job, JobState } from '../../../core/contracts';
import type { JobCriteria, RubricItem } from './decomposition';
import { allowedJobTransitions } from './job-state';

/** API representation of a Job. The 1536-dim embedding is summarized, not shipped. */
export interface JobView {
  id: string;
  title: string;
  client: string;
  rawDescription: string;
  constraints: unknown;
  state: JobState;
  criteria: JobCriteria | null;
  rubric: RubricItem[] | null;
  booleanQueries: string[];
  hasEmbedding: boolean;
  embeddingDimensions: number;
  allowedTransitions: JobState[];
  onboardedAt: string | null;
  lastSourcedAt: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export function toJobView(job: Job): JobView {
  const embedding = Array.isArray(job.embeddingJson) ? job.embeddingJson : null;
  const state = job.state as JobState;
  return {
    id: job.id,
    title: job.title,
    client: job.client,
    rawDescription: job.rawDescription,
    constraints: job.constraints,
    state,
    criteria: (job.criteria as JobCriteria | null) ?? null,
    rubric: (job.rubric as RubricItem[] | null) ?? null,
    booleanQueries: job.booleanQueries,
    hasEmbedding: embedding !== null && embedding.length > 0,
    embeddingDimensions: embedding?.length ?? 0,
    allowedTransitions: allowedJobTransitions(state),
    onboardedAt: iso(job.onboardedAt),
    lastSourcedAt: iso(job.lastSourcedAt),
    createdBy: job.createdBy,
    createdAt: job.createdAt.toISOString(),
    updatedAt: job.updatedAt.toISOString(),
  };
}
