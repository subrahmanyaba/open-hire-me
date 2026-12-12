'use client';

import * as React from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useQueryClient } from '@tanstack/react-query';
import { ShieldAlert } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { LoadingState } from '@/components/states';
import { api, isApiStatus } from '@/lib/api';
import {
  canAccessPath,
  clearSession,
  getSession,
  homePath,
  loginHref,
  setSession,
  subscribe,
  updateUser,
  type Role,
  type Session,
} from '@/lib/auth';

interface AuthContextValue {
  session: Session | null;
  /** False during SSR and the first client render (sessionStorage is not readable yet). */
  ready: boolean;
  login: (email: string, password: string) => Promise<Session>;
  logout: () => void;
}

const AuthContext = React.createContext<AuthContextValue | null>(null);

const noopSubscribe = () => () => {};
/** True only after hydration, without a setState-in-effect flash. */
function useHydrated(): boolean {
  return React.useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false,
  );
}

/** setTimeout clamps delays above ~24.8 days to 1ms; tokens never live that long, but stay safe. */
const MAX_TIMER_MS = 2_147_000_000;

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const ready = useHydrated();
  const session = React.useSyncExternalStore(subscribe, getSession, () => null);
  const queryClient = useQueryClient();

  // Auto-logout exactly at token expiry (decoded from the JWT `exp`).
  React.useEffect(() => {
    if (!session) return;
    const ms = Math.min(Math.max(session.expiresAt - Date.now() - 5_000, 0), MAX_TIMER_MS);
    const t = window.setTimeout(() => clearSession('expired'), ms);
    return () => window.clearTimeout(t);
  }, [session]);

  // Drop every cached response when a signed-in identity ends or changes, so one user's data is never shown to the
  // next. Not on null -> user: that also happens on every page load (server snapshot is null until hydration), and
  // clearing then would orphan the queries the page just started (they would stay "loading" forever).
  const userKey = session ? `${session.user.id}:${session.user.role}` : null;
  const prevKey = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (prevKey.current !== null && prevKey.current !== userKey) queryClient.clear();
    prevKey.current = userKey;
  }, [userKey, queryClient]);

  // Re-validate a restored session once per page load: picks up role changes; 401 (deactivated user) logs out.
  const token = session?.token ?? null;
  React.useEffect(() => {
    if (!token) return;
    let cancelled = false;
    api.auth
      .me()
      .then((user) => {
        if (!cancelled) updateUser(user);
      })
      .catch((err) => {
        if (!cancelled && isApiStatus(err, 401)) clearSession('unauthorized');
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  const login = React.useCallback(async (email: string, password: string) => {
    const res = await api.auth.login(email.trim(), password);
    return setSession(res.accessToken, res.user, res.expiresIn);
  }, []);

  const logout = React.useCallback(() => clearSession('logout'), []);

  const value = React.useMemo(() => ({ session, ready, login, logout }), [session, ready, login, logout]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = React.useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>');
  return ctx;
}

/** The signed-in user's role, or null. Use to hide controls the API would reject anyway. */
export function useRole(): Role | null {
  return useAuth().session?.user.role ?? null;
}

function currentLocation(pathname: string): string {
  if (typeof window === 'undefined') return pathname;
  return `${pathname}${window.location.search}`;
}

/**
 * Route guard for staff pages: no session -> /login?next=<current path>; role not allowed -> forbidden state.
 * UI-only convenience - the API enforces every rule itself.
 */
export function RequireAuth({ children, roles }: { children: React.ReactNode; roles?: readonly Role[] }) {
  const { session, ready } = useAuth();
  const pathname = usePathname() ?? '/';
  const router = useRouter();
  const role = session?.user.role ?? null;
  const clientAtRoot = role === 'client' && pathname === '/';

  React.useEffect(() => {
    if (!ready) return;
    if (!session) router.replace(loginHref(currentLocation(pathname)));
    else if (clientAtRoot) router.replace(homePath('client'));
  }, [ready, session, pathname, router, clientAtRoot]);

  if (!ready || !session || clientAtRoot) {
    return (
      <div className="p-6">
        <LoadingState rows={4} label={ready && !session ? 'Redirecting to sign in' : 'Checking your session'} />
      </div>
    );
  }
  const allowed = (roles ? roles.includes(session.user.role) : true) && canAccessPath(session.user.role, pathname);
  if (!allowed) return <Forbidden />;
  return <>{children}</>;
}

export function Forbidden({ message }: { message?: string }) {
  const role = useRole();
  return (
    <div role="alert" className="mx-auto mt-10 flex max-w-md flex-col items-center gap-3 rounded-lg border p-8 text-center">
      <span className="rounded-full bg-amber-500/15 p-3 text-amber-600 dark:text-amber-400">
        <ShieldAlert className="h-5 w-5" aria-hidden />
      </span>
      <h1 className="text-lg font-semibold">You don&apos;t have access to this page</h1>
      <p className="text-sm text-muted-foreground">
        {message ?? 'Your role does not include this area. Ask an administrator if you think you need access.'}
      </p>
      <Button asChild variant="outline" size="sm">
        <Link href={role ? homePath(role) : '/login'}>Go to your home page</Link>
      </Button>
    </div>
  );
}
