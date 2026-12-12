/** User persistence (prisma | memory), picked with byMode like every feature repository. */
import type { PrismaClient } from '@prisma/client';
import { ConflictError, createId } from '@platform/shared';
import { byMode, type FeatureContext, type MemoryStore, type User, type UserRole } from '../contracts';

export interface NewUser {
  email: string;
  name: string;
  role: UserRole;
  clientName: string | null;
  passwordHash: string;
  active?: boolean;
}

export interface UserPatch {
  name?: string;
  role?: UserRole;
  clientName?: string | null;
  passwordHash?: string;
  active?: boolean;
  lastLoginAt?: Date;
}

export interface UsersRepository {
  findById(id: string): Promise<User | null>;
  /** `email` must already be normalised (trimmed, lower-cased). */
  findByEmail(email: string): Promise<User | null>;
  list(): Promise<User[]>;
  /** Throws ConflictError when the email is taken. */
  create(input: NewUser): Promise<User>;
  update(id: string, patch: UserPatch): Promise<User | null>;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

class InMemoryUsersRepository implements UsersRepository {
  constructor(
    private readonly memory: MemoryStore,
    private readonly clock: () => Date,
  ) {}

  async findById(id: string) {
    const u = this.memory.User.find((r) => r.id === id);
    return u ? { ...u } : null;
  }

  async findByEmail(email: string) {
    const u = this.memory.User.find((r) => r.email === email);
    return u ? { ...u } : null;
  }

  async list() {
    return [...this.memory.User].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()).map((u) => ({ ...u }));
  }

  async create(input: NewUser) {
    if (this.memory.User.some((r) => r.email === input.email)) throw new ConflictError(`A user with email '${input.email}' already exists`);
    const now = this.clock();
    const row: User = {
      id: createId('usr'),
      email: input.email,
      name: input.name,
      role: input.role,
      clientName: input.clientName,
      passwordHash: input.passwordHash,
      active: input.active ?? true,
      lastLoginAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.memory.User.push(row);
    return { ...row };
  }

  async update(id: string, patch: UserPatch) {
    const row = this.memory.User.find((r) => r.id === id);
    if (!row) return null;
    const clean = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    Object.assign(row, clean, { updatedAt: this.clock() });
    return { ...row };
  }
}

class PrismaUsersRepository implements UsersRepository {
  constructor(private readonly db: PrismaClient) {}

  findById(id: string) {
    return this.db.user.findUnique({ where: { id } });
  }

  findByEmail(email: string) {
    return this.db.user.findUnique({ where: { email } });
  }

  list() {
    return this.db.user.findMany({ orderBy: { createdAt: 'asc' } });
  }

  async create(input: NewUser) {
    try {
      return await this.db.user.create({ data: { ...input, id: createId('usr') } });
    } catch (err) {
      if ((err as { code?: string }).code === 'P2002') throw new ConflictError(`A user with email '${input.email}' already exists`);
      throw err;
    }
  }

  async update(id: string, patch: UserPatch) {
    const res = await this.db.user.updateMany({ where: { id }, data: patch });
    return res.count === 0 ? null : this.findById(id);
  }
}

export function createUsersRepository(ctx: Pick<FeatureContext, 'mode' | 'db' | 'memory' | 'clock'>): UsersRepository {
  return byMode<UsersRepository>(ctx, {
    prisma: (db) => new PrismaUsersRepository(db),
    memory: (m) => new InMemoryUsersRepository(m, ctx.clock),
  });
}
