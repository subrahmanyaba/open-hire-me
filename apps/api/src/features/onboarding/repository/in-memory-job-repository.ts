import { createId } from '@platform/shared';
import { Outbox, type Job, type JobState, type MemoryStore } from '../../../core/contracts';
import type { JobListFilter, JobRepository, NewJob, SaveDecompositionInput, StateChangeExtras } from './job-repository';

const clone = <T>(v: T): T => structuredClone(v);

export class InMemoryJobRepository implements JobRepository {
  constructor(
    private readonly memory: MemoryStore,
    private readonly clock: () => Date,
  ) {}

  async create(input: NewJob): Promise<Job> {
    const now = this.clock();
    const row: Job = {
      id: createId(),
      title: input.title,
      client: input.client,
      rawDescription: input.rawDescription,
      constraints: clone(input.constraints) as Job['constraints'],
      criteria: null,
      rubric: null,
      booleanQueries: [],
      state: 'DRAFT',
      embeddingJson: null,
      onboardedAt: null,
      lastSourcedAt: null,
      createdBy: input.createdBy ?? null,
      createdAt: now,
      updatedAt: now,
    };
    this.memory.Job.push(row);
    return clone(row);
  }

  async findById(id: string): Promise<Job | null> {
    const row = this.memory.Job.find((j) => j.id === id);
    return row ? clone(row) : null;
  }

  async list(filter: JobListFilter = {}): Promise<Job[]> {
    return this.memory.Job.filter((j) => (!filter.state || j.state === filter.state) && (filter.client === undefined || j.client === filter.client))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id))
      .slice(0, filter.limit ?? 100)
      .map(clone);
  }

  async saveDecomposition(id: string, { decomposition, embedding }: SaveDecompositionInput): Promise<Job> {
    const row = this.mustFind(id);
    row.criteria = clone(decomposition.criteria) as Job['criteria'];
    row.rubric = clone(decomposition.rubric) as Job['rubric'];
    row.booleanQueries = [...decomposition.booleanQueries];
    row.embeddingJson = [...embedding];
    row.updatedAt = this.clock();
    return clone(row);
  }

  async transitionState(id: string, from: JobState, to: JobState, extras: StateChangeExtras = {}): Promise<Job | null> {
    const row = this.mustFind(id);
    if (row.state !== from) return null;
    row.state = to;
    if (extras.onboardedAt) row.onboardedAt = extras.onboardedAt;
    row.updatedAt = this.clock();
    // Synchronous with the state change above => atomic in-process.
    if (extras.events?.length) void Outbox.enqueueMany(this.memory, extras.events, { now: this.clock() });
    return clone(row);
  }

  private mustFind(id: string): Job {
    const row = this.memory.Job.find((j) => j.id === id);
    if (!row) throw new Error(`Job '${id}' not found`);
    return row;
  }
}
