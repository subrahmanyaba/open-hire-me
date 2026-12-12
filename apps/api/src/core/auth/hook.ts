/**
 * Default-deny authorization (docs/CONTRACTS.md section 13.2). One global onRequest hook:
 *   - routes with `config: { public: true }` need no token (candidate token routes, login, health);
 *   - every other route needs `Authorization: Bearer <jwt>` (401 UNAUTHENTICATED) and a role in
 *     `config.roles` (default DEFAULT_ROUTE_ROLES = admin, recruiter; admin always passes) else 403 FORBIDDEN.
 * Unmatched URLs fall through to the 404 handler; CORS preflights (OPTIONS) are never authenticated.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { DEFAULT_ROUTE_ROLES } from '../contracts';
import { ForbiddenError, UnauthenticatedError } from './jwt';
import type { UsersService } from './users-service';

const BEARER = /^Bearer[ ]+([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*)[ ]*$/;

export function bearerToken(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || header.length > 8192) return null;
  return BEARER.exec(header)?.[1] ?? null;
}

export function registerAuthHook(app: FastifyInstance, users: UsersService): void {
  app.decorateRequest('user', null);

  app.addHook('onRequest', async (req, reply) => {
    req.user = null;
    if (req.method === 'OPTIONS') return;
    // No matched route: let the 404 handler answer.
    if (!req.routeOptions.url) return;
    const config = req.routeOptions.config ?? {};
    if (config.public) return;

    const token = bearerToken(req);
    if (!token) {
      void reply.header('www-authenticate', 'Bearer');
      throw new UnauthenticatedError(req.headers.authorization ? 'Malformed Authorization header' : 'Authentication required');
    }
    try {
      req.user = await users.authenticate(token);
    } catch (err) {
      void reply.header('www-authenticate', 'Bearer error="invalid_token"');
      throw err;
    }
    const roles = config.roles ?? DEFAULT_ROUTE_ROLES;
    if (req.user.role !== 'admin' && !roles.includes(req.user.role)) throw new ForbiddenError();
  });
}
