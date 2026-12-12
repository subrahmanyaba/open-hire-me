/**
 * Auth + user administration routes (mounted under /api):
 *   POST  /auth/login   (public, rate limited)  { email, password } -> { accessToken, tokenType, expiresIn, user }
 *   GET   /auth/me      (any role)              -> { user }
 *   GET   /users        (admin)                 -> { items }
 *   POST  /users        (admin)                 { email, name, role, clientName?, password } -> user
 *   PATCH /users/:id    (admin)                 { name?, role?, clientName?, active?, password? } -> user
 */
import type { FastifyInstance } from 'fastify';
import { parseOrThrow, z, zId } from '@platform/shared';
import { requireUser, USER_ROLES } from '../contracts';
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from './password';
import type { UsersService } from './users-service';

const zEmail = z.string().trim().toLowerCase().email().max(254);
const zPassword = z.string().min(MIN_PASSWORD_LENGTH, `password must be at least ${MIN_PASSWORD_LENGTH} characters`).max(MAX_PASSWORD_LENGTH);

const LoginBody = z.object({
  email: z.string().trim().min(1).max(254),
  // No min length here: the login error must not reveal password policy details.
  password: z.string().min(1).max(MAX_PASSWORD_LENGTH),
});
const CreateUserBody = z.object({
  email: zEmail,
  name: z.string().trim().min(1).max(200),
  role: z.enum(USER_ROLES),
  clientName: z.string().trim().min(1).max(200).nullish(),
  password: zPassword,
  active: z.boolean().optional(),
});
const UpdateUserBody = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    role: z.enum(USER_ROLES).optional(),
    clientName: z.string().trim().min(1).max(200).nullable().optional(),
    active: z.boolean().optional(),
    password: zPassword.optional(),
  })
  .strict();
const IdParams = z.object({ id: zId });

export async function registerAuthRoutes(app: FastifyInstance, users: UsersService): Promise<void> {
  app.post('/auth/login', { config: { public: true, rateLimitPolicy: 'login' } }, async (req) => {
    const body = parseOrThrow(LoginBody, req.body ?? {}, 'Invalid login request');
    return users.login(body.email, body.password);
  });

  app.get('/auth/me', { config: { roles: ['admin', 'recruiter', 'client'] } }, async (req) => ({ user: requireUser(req) }));

  app.get('/users', { config: { roles: ['admin'] } }, async () => ({ items: await users.list() }));

  app.post('/users', { config: { roles: ['admin'] } }, async (req, reply) => {
    const body = parseOrThrow(CreateUserBody, req.body ?? {}, 'Invalid user');
    return reply.status(201).send(await users.create(body, requireUser(req).email));
  });

  app.patch('/users/:id', { config: { roles: ['admin'] } }, async (req) => {
    const { id } = parseOrThrow(IdParams, req.params);
    const body = parseOrThrow(UpdateUserBody, req.body ?? {}, 'Invalid user update');
    return users.update(id, body, requireUser(req));
  });
}
