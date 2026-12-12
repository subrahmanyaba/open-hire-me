import type { Job, JobState, OutboxMessage } from '../../../core/contracts';
import type { JobDecomposition } from '../domain/decomposition';

export interface NewJob {
  title: string;
  client: string;
  rawDescription: string;
  constraints: Record<string, unknown>;
  createdBy?: string | null;
}

export interface JobListFilter {
  state?: JobState;
  /** Exact Job.client match (client-user scoping). */
  client?: string;
  limit?: number;
}

export interface SaveDecompositionInput {
  decomposition: JobDecomposition;
  embedding: number[];
}

export interface StateChangeExtras {
  onboardedAt?: Date;
  /** Outbox events committed in the same transaction as the state change (e.g. JOB_ONBOARDED). */
  events?: OutboxMessage[];
}

/** Scoped data access for the onboarding feature (it owns Job creation and every Job state transition). */
export interface JobRepository {
  create(input: NewJob): Promise<Job>;
  findById(id: string): Promise<Job | null>;
  /** Newest first. */
  list(filter?: JobListFilter): Promise<Job[]>;
  /** Persists criteria, rubric, boolean queries and the embedding (JSON + pgvector in prisma mode). */
  saveDecomposition(id: string, input: SaveDecompositionInput): Promise<Job>;
  /**
   * Compare-and-set state change: only applies when the row is still in `from`.
   * Returns the updated row, or `null` if the state changed concurrently (caller decides how to react).
   */
  transitionState(id: string, from: JobState, to: JobState, extras?: StateChangeExtras): Promise<Job | null>;
}
