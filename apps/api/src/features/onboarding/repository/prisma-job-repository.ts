import type { Prisma, PrismaClient } from '@prisma/client';
import { toPgVector } from '@platform/shared';
import type { Job, JobState } from '../../../core/contracts';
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
      where: filter.state ? { state: filter.state } : undefined,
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
    const { count } = await this.db.job.updateMany({
      where: { id, state: from },
      data: { state: to, ...(extras.onboardedAt ? { onboardedAt: extras.onboardedAt } : {}) },
    });
    if (count === 0) return null;
    return this.db.job.findUnique({ where: { id } });
  }
}
