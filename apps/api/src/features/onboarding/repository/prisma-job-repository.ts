import type { Prisma, PrismaClient } from '@prisma/client';
import { toPgVector } from '@platform/shared';
import { Outbox, type Job, type JobState } from '../../../core/contracts';
import type { JobListFilter, JobRepository, NewJob, SaveDecompositionInput, StateChangeExtras } from './job-repository';

const asJson = (v: unknown) => JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue;

export class PrismaJobRepository implements JobRepository {
  constructor(private readonly db: PrismaClient) {}

  async create(input: NewJob): Promise<Job> {
    return this.db.job.create({
      data: {
        title: input.title,
        client: input.client,
        rawDescription: input.rawDescription,
        constraints: asJson(input.constraints),
        createdBy: input.createdBy ?? null,
        state: 'DRAFT',
      },
    });
  }

  async findById(id: string): Promise<Job | null> {
    return this.db.job.findUnique({ where: { id } });
  }

  async list(filter: JobListFilter = {}): Promise<Job[]> {
    return this.db.job.findMany({
      where: {
        ...(filter.state ? { state: filter.state } : {}),
        ...(filter.client !== undefined ? { client: filter.client } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: filter.limit ?? 100,
    });
  }

  async saveDecomposition(id: string, { decomposition, embedding }: SaveDecompositionInput): Promise<Job> {
    const vector = toPgVector(embedding);
    const [, job] = await this.db.$transaction([
      // Unsupported("vector(1536)") is not in the Prisma client - write it with parameterized raw SQL.
      this.db.$executeRaw`UPDATE "Job" SET "embedding" = ${vector}::vector WHERE "id" = ${id}`,
      this.db.job.update({
        where: { id },
        data: {
          criteria: asJson(decomposition.criteria),
          rubric: asJson(decomposition.rubric),
          booleanQueries: decomposition.booleanQueries,
          embeddingJson: asJson(embedding),
        },
      }),
    ]);
    return job;
  }

  async transitionState(id: string, from: JobState, to: JobState, extras: StateChangeExtras = {}): Promise<Job | null> {
    // State change + outbox rows in one transaction (no lost JOB_ONBOARDED on a crash).
    return this.db.$transaction(async (tx) => {
      const { count } = await tx.job.updateMany({
        where: { id, state: from },
        data: { state: to, ...(extras.onboardedAt ? { onboardedAt: extras.onboardedAt } : {}) },
      });
      if (count === 0) return null;
      if (extras.events?.length) await Outbox.enqueueMany(tx, extras.events);
      return tx.job.findUnique({ where: { id } });
    });
  }
}
