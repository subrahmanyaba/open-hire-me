/**
 * Client-side session for the JWT-only auth contract (docs/CONTRACTS.md §13).
 *
 *  - The access token lives in memory and in sessionStorage (per tab, cleared when the tab closes). Never
 *    localStorage, never cookies: the API reads `Authorization: Bearer <jwt>` only.
 *  - The token's `exp` claim is decoded (not verified - the API does that) so the UI can log out at expiry.
 *  - Any 401 from an authenticated call clears the session; the route guard then sends the user to /login.
 *
 * This module is framework-free so the API client can use it; React bindings live in components/auth.tsx.
 */

export type Role = 'admin' | 'recruiter' | 'client';
export const ROLES: readonly Role[] = ['admin', 'recruiter', 'client'] as const;

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: Role;
  clientName: string | null;
}

export interface Session {
  token: string;
  user: AuthUser;
  /** Epoch ms at which the token expires. */
  expiresAt: number;
}

export type LogoutReason = 'logout' | 'expired' | 'unauthorized';

const STORAGE_KEY = 'talentos.session';
/** Log out slightly before the real expiry so an in-flight request does not race the deadline. */
const EXPIRY_SKEW_MS = 5_000;

let session: Session | null = null;
let loaded = false;
let lastReason: LogoutReason | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

function isRole(v: unknown): v is Role {
  return typeof v === 'string' && (ROLES as readonly string[]).includes(v);
}

function isUser(v: unknown): v is AuthUser {
  if (!v || typeof v !== 'object') return false;
  const u = v as Record<string, unknown>;
  return typeof u.id === 'string' && typeof u.email === 'string' && typeof u.name === 'string' && isRole(u.role);
}

function base64UrlDecode(part: string): string {
  const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/** Reads the `exp` claim (seconds) of a JWT and returns it in epoch ms, or null if absent/undecodable. */
export function jwtExpiry(token: string): number | null {
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const payload = JSON.parse(base64UrlDecode(parts[1])) as { exp?: unknown };
    return typeof payload.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

function isLive(s: Session | null, now = Date.now()): s is Session {
  return !!s && s.expiresAt - EXPIRY_SKEW_MS > now;
}

function persist(s: Session | null) {
  try {
    if (s) window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(s));
    else window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage disabled (private mode / quota): the in-memory session still works for this page load.
  }
}

function load() {
  if (loaded || typeof window === 'undefined') return;
  loaded = true;
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Partial<Session>;
    const candidate =
      typeof parsed.token === 'string' && isUser(parsed.user) && typeof parsed.expiresAt === 'number'
        ? ({ token: parsed.token, user: parsed.user, expiresAt: parsed.expiresAt } as Session)
        : null;
    if (isLive(candidate)) session = candidate;
    else {
      window.sessionStorage.removeItem(STORAGE_KEY);
      if (candidate) lastReason = 'expired';
    }
  } catch {
    session = null;
  }
}

/** Current session (or null). Stable reference between changes, so it is safe as a useSyncExternalStore snapshot. */
export function getSession(): Session | null {
  load();
  return session;
}

/** Bearer token for API calls, or null when signed out / expired. */
export function getToken(): string | null {
  const s = getSession();
  return isLive(s) ? s.token : null;
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Stores a fresh login. `expiresIn` (seconds or an "8h"-style string from the API) is only a fallback when the
 * token carries no decodable `exp`.
 */
export function setSession(token: string, user: AuthUser, expiresIn?: number | string): Session {
  const exp = jwtExpiry(token) ?? Date.now() + fallbackTtlMs(expiresIn);
  session = { token, user, expiresAt: exp };
  loaded = true;
  lastReason = null;
  persist(session);
  emit();
  return session;
}

/** Replaces the cached user profile (e.g. after GET /auth/me) without touching the token. */
export function updateUser(user: AuthUser) {
  if (!session || !isUser(user)) return;
  const same = JSON.stringify(session.user) === JSON.stringify(user);
  if (same) return;
  session = { ...session, user };
  persist(session);
  emit();
}

export function clearSession(reason: LogoutReason = 'logout') {
  load();
  if (!session) return;
  session = null;
  lastReason = reason;
  persist(null);
  emit();
}

/** Why the last session ended (shown once on the login page), then forgotten. */
export function consumeLogoutReason(): LogoutReason | null {
  load();
  const r = lastReason;
  lastReason = null;
  return r;
}

function fallbackTtlMs(expiresIn: number | string | undefined): number {
  if (typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0) return expiresIn * 1000;
  if (typeof expiresIn === 'string') {
    const m = /^(\d+)\s*([smhd])?$/i.exec(expiresIn.trim());
    if (m) {
      const n = Number(m[1]);
      const unit = (m[2] ?? 's').toLowerCase();
      return n * ({ s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const)[unit as 's' | 'm' | 'h' | 'd'];
    }
  }
  return 15 * 60_000; // conservative default
}

// ---------------------------------------------------------------- redirects

const LOCAL_ORIGIN = 'http://same-origin.invalid';

/**
 * Validates a post-login `next` target: only a same-origin relative path is accepted (no scheme, no `//host`,
 * no backslashes or control characters, not the login page itself). Anything else returns `fallback`.
 */
export function safeNextPath(raw: string | null | undefined, fallback = '/'): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return fallback;
  if (!raw.startsWith('/') || raw.startsWith('//')) return fallback;
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001f\u007f]/.test(raw)) return fallback;
  try {
    const url = new URL(raw, LOCAL_ORIGIN);
    if (url.origin !== LOCAL_ORIGIN) return fallback;
    if (url.pathname === '/login' || url.pathname.startsWith('/login/')) return fallback;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return fallback;
  }
}

export function loginHref(next?: string | null): string {
  const target = safeNextPath(next ?? null, '');
  return target && target !== '/' ? `/login?next=${encodeURIComponent(target)}` : '/login';
}

// ---------------------------------------------------------------- authorization (UI only; the API enforces)

const STAFF: readonly Role[] = ['admin', 'recruiter'];

export const permissions = {
  /** Jobs create/status, sourcing, approvals, outreach simulator, sign-off, agent traces, dashboards. */
  operate: (r: Role) => STAFF.includes(r),
  /** HITL gate 2 toggle and other platform settings. */
  manageSettings: (r: Role) => r === 'admin',
  manageUsers: (r: Role) => r === 'admin',
  /** Recording the client's HIRED / REJECTED decision on a delivered report (staff may record it on the client's behalf). */
  recordDecision: (r: Role) => ROLES.includes(r),
};

/** Landing page per role. */
export function homePath(role: Role): string {
  return role === 'client' ? '/reports' : '/';
}

/** Whether a role may open a staff-app path (mirrors the API's role matrix; the API remains the authority). */
export function canAccessPath(role: Role, pathname: string): boolean {
  const p = pathname.replace(/\/+$/, '') || '/';
  if (p === '/admin' || p.startsWith('/admin/')) return role === 'admin';
  if (role !== 'client') return true;
  if (p === '/jobs/new') return false;
  return p === '/jobs' || p.startsWith('/jobs/') || p === '/reports' || p.startsWith('/reports/');
}

export const ROLE_LABEL: Record<Role, string> = { admin: 'Admin', recruiter: 'Recruiter', client: 'Client' };
