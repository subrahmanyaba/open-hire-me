/**
 * Stateless JWT access tokens: HS256 via jose, alg pinned, iss/aud/exp/iat/sub required (section 13.1).
 * The clock is injected so tests (fixed clock) and production agree on iat/exp.
 */
import { errors as joseErrors, jwtVerify, SignJWT } from 'jose';
import { AppError } from '@platform/shared';
import { USER_ROLES, type AuthConfig, type AuthUser, type UserRole } from '../contracts';
import { durationToSeconds } from '../config';

export const JWT_ALG = 'HS256';

export interface AccessTokenClaims {
  sub: string;
  email: string;
  name: string;
  role: UserRole;
  clientName: string | null;
}

export class UnauthenticatedError extends AppError {
  constructor(message = 'Authentication required') {
    super('UNAUTHENTICATED', message, 401);
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'You do not have access to this resource') {
    super('FORBIDDEN', message, 403);
  }
}

export interface TokenSigner {
  sign(user: AuthUser): Promise<{ accessToken: string; expiresIn: number }>;
  verify(token: string): Promise<AccessTokenClaims>;
}

export function createTokenSigner(config: AuthConfig, clock: () => Date): TokenSigner {
  const key = new TextEncoder().encode(config.jwtSecret);
  const ttl = durationToSeconds(config.jwtExpiresIn);

  return {
    async sign(user) {
      const iat = Math.floor(clock().getTime() / 1000);
      const accessToken = await new SignJWT({
        email: user.email,
        name: user.name,
        role: user.role,
        ...(user.role === 'client' ? { clientName: user.clientName } : {}),
      })
        .setProtectedHeader({ alg: JWT_ALG, typ: 'JWT' })
        .setSubject(user.id)
        .setIssuer(config.jwtIssuer)
        .setAudience(config.jwtAudience)
        .setIssuedAt(iat)
        .setExpirationTime(iat + ttl)
        .sign(key);
      return { accessToken, expiresIn: ttl };
    },

    async verify(token) {
      try {
        const { payload } = await jwtVerify(token, key, {
          algorithms: [JWT_ALG],
          issuer: config.jwtIssuer,
          audience: config.jwtAudience,
          currentDate: clock(),
          requiredClaims: ['sub', 'iat', 'exp'],
          clockTolerance: 5,
        });
        const role = payload.role as UserRole;
        if (typeof payload.sub !== 'string' || typeof payload.email !== 'string' || !USER_ROLES.includes(role)) {
          throw new UnauthenticatedError('Invalid token claims');
        }
        return {
          sub: payload.sub,
          email: payload.email,
          name: typeof payload.name === 'string' ? payload.name : payload.email,
          role,
          clientName: typeof payload.clientName === 'string' ? payload.clientName : null,
        };
      } catch (err) {
        if (err instanceof UnauthenticatedError) throw err;
        if (err instanceof joseErrors.JWTExpired) throw new UnauthenticatedError('Token expired');
        throw new UnauthenticatedError('Invalid token');
      }
    },
  };
}
