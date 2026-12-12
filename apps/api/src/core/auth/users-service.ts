/**
 * Users + login + token authentication (docs/CONTRACTS.md section 13).
 * - login: generic 401 INVALID_CREDENTIALS, equal scrypt work for unknown emails, inactive users refused.
 * - authenticate: verifies the JWT, then re-loads the user (cached <= 60s) so deactivated users and role changes
 *   take effect without waiting for token expiry. The principal is built from the stored user, not the claims.
 */
import { AppError, ConflictError, NotFoundError, ValidationError } from '@platform/shared';
import type { AuthUser, FeatureContext, User, UserRole } from '../contracts';
import { createTokenSigner, UnauthenticatedError, type TokenSigner } from './jwt';
import { hashPassword, verifyAgainstDummy, verifyPassword } from './password';
import { createUsersRepository, normalizeEmail, type UsersRepository } from './users-repository';

export const USER_CACHE_TTL_MS = 60_000;

export interface PublicUser extends AuthUser {
  active: boolean;
  lastLoginAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface LoginResult {
  accessToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
  user: AuthUser;
}

export class InvalidCredentialsError extends AppError {
  constructor() {
    super('INVALID_CREDENTIALS', 'Invalid email or password', 401);
  }
}

export function toAuthUser(u: User): AuthUser {
  return { id: u.id, email: u.email, name: u.name, role: u.role as UserRole, clientName: u.role === 'client' ? u.clientName : null };
}

export function toPublicUser(u: User): PublicUser {
  return { ...toAuthUser(u), active: u.active, lastLoginAt: u.lastLoginAt, createdAt: u.createdAt, updatedAt: u.updatedAt };
}

export interface CreateUserInput {
  email: string;
  name: string;
  role: UserRole;
  clientName?: string | null;
  password: string;
  active?: boolean;
}

export interface UpdateUserInput {
  name?: string;
  role?: UserRole;
  clientName?: string | null;
  password?: string;
  active?: boolean;
}

function assertClientName(role: UserRole, clientName: string | null | undefined): string | null {
  if (role === 'client') {
    if (!clientName || !clientName.trim()) throw new ValidationError('clientName is required for role client');
    return clientName.trim();
  }
  return null;
}

export class UsersService {
  readonly repo: UsersRepository;
  readonly tokens: TokenSigner;
  private readonly cache = new Map<string, { user: User; until: number }>();

  constructor(private readonly ctx: Pick<FeatureContext, 'mode' | 'db' | 'memory' | 'clock' | 'config' | 'audit'>) {
    this.repo = createUsersRepository(ctx);
    this.tokens = createTokenSigner(ctx.config.auth, ctx.clock);
  }

  async login(email: string, password: string): Promise<LoginResult> {
    const user = await this.repo.findByEmail(normalizeEmail(email));
    const ok = user ? await verifyPassword(password, user.passwordHash) : await verifyAgainstDummy(password);
    if (!user || !ok || !user.active) throw new InvalidCredentialsError();
    const updated = (await this.repo.update(user.id, { lastLoginAt: this.ctx.clock() })) ?? user;
    this.cache.delete(user.id);
    const principal = toAuthUser(updated);
    const { accessToken, expiresIn } = await this.tokens.sign(principal);
    return { accessToken, tokenType: 'Bearer', expiresIn, user: principal };
  }

  /** Bearer token -> active user. Throws UnauthenticatedError (401). */
  async authenticate(token: string): Promise<AuthUser> {
    const claims = await this.tokens.verify(token);
    const user = await this.loadCached(claims.sub);
    if (!user || !user.active) throw new UnauthenticatedError('User is inactive or no longer exists');
    return toAuthUser(user);
  }

  private async loadCached(id: string): Promise<User | null> {
    const now = this.ctx.clock().getTime();
    const hit = this.cache.get(id);
    if (hit && hit.until > now) return hit.user;
    const user = await this.repo.findById(id);
    if (user) this.cache.set(id, { user, until: now + USER_CACHE_TTL_MS });
    else this.cache.delete(id);
    if (this.cache.size > 10_000) this.cache.delete(this.cache.keys().next().value as string);
    return user;
  }

  invalidate(id?: string): void {
    if (id) this.cache.delete(id);
    else this.cache.clear();
  }

  async list(): Promise<PublicUser[]> {
    return (await this.repo.list()).map(toPublicUser);
  }

  async get(id: string): Promise<PublicUser> {
    const u = await this.repo.findById(id);
    if (!u) throw new NotFoundError('User', id);
    return toPublicUser(u);
  }

  async create(input: CreateUserInput, actor: string): Promise<PublicUser> {
    const created = await this.repo.create({
      email: normalizeEmail(input.email),
      name: input.name.trim(),
      role: input.role,
      clientName: assertClientName(input.role, input.clientName),
      passwordHash: await hashPassword(input.password),
      active: input.active ?? true,
    });
    await this.ctx.audit.log({
      actor,
      action: 'USER_CREATED',
      entityType: 'User',
      entityId: created.id,
      after: { email: created.email, role: created.role, clientName: created.clientName, active: created.active },
    });
    return toPublicUser(created);
  }

  async update(id: string, input: UpdateUserInput, actor: AuthUser): Promise<PublicUser> {
    const existing = await this.repo.findById(id);
    if (!existing) throw new NotFoundError('User', id);
    if (existing.id === actor.id && ((input.role && input.role !== existing.role) || input.active === false)) {
      throw new ConflictError('Admins cannot change their own role or deactivate themselves');
    }
    const role = input.role ?? (existing.role as UserRole);
    const clientName =
      input.clientName !== undefined || input.role !== undefined
        ? assertClientName(role, input.clientName !== undefined ? input.clientName : existing.clientName)
        : undefined;
    const updated = await this.repo.update(id, {
      name: input.name?.trim(),
      role: input.role,
      clientName,
      active: input.active,
      passwordHash: input.password ? await hashPassword(input.password) : undefined,
    });
    if (!updated) throw new NotFoundError('User', id);
    this.invalidate(id);
    await this.ctx.audit.log({
      actor: actor.email,
      action: 'USER_UPDATED',
      entityType: 'User',
      entityId: id,
      before: { role: existing.role, clientName: existing.clientName, active: existing.active },
      after: { role: updated.role, clientName: updated.clientName, active: updated.active, passwordChanged: !!input.password },
    });
    return toPublicUser(updated);
  }

  /** Idempotent: creates the user when the email is unknown, otherwise returns it unchanged. (Seeds, tests.) */
  async ensure(input: CreateUserInput): Promise<User> {
    const email = normalizeEmail(input.email);
    const existing = await this.repo.findByEmail(email);
    if (existing) return existing;
    try {
      return await this.repo.create({
        email,
        name: input.name,
        role: input.role,
        clientName: assertClientName(input.role, input.clientName),
        passwordHash: await hashPassword(input.password),
        active: input.active ?? true,
      });
    } catch (err) {
      if (err instanceof ConflictError) {
        const again = await this.repo.findByEmail(email);
        if (again) return again;
      }
      throw err;
    }
  }
}
