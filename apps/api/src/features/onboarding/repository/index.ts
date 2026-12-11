import { byMode, type FeatureContext } from '../../../core/contracts';
import { InMemoryJobRepository } from './in-memory-job-repository';
import type { JobRepository } from './job-repository';
import { PrismaJobRepository } from './prisma-job-repository';

export type { JobRepository } from './job-repository';
export { InMemoryJobRepository } from './in-memory-job-repository';
export { PrismaJobRepository } from './prisma-job-repository';

export function createJobRepository(ctx: Pick<FeatureContext, 'mode' | 'db' | 'memory' | 'clock'>): JobRepository {
  return byMode<JobRepository>(ctx, {
    prisma: (db) => new PrismaJobRepository(db),
    memory: (memory) => new InMemoryJobRepository(memory, ctx.clock),
  });
}
