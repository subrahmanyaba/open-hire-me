'use client';

import * as React from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { AlertTriangle, LogIn, Sparkles } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ThemeToggle } from '@/components/theme';
import { useAuth } from '@/components/auth';
import { ApiError } from '@/lib/api';
import { canAccessPath, consumeLogoutReason, homePath, ROLE_LABEL, safeNextPath, type LogoutReason, type Role } from '@/lib/auth';

/**
 * Demo accounts are listed only when NEXT_PUBLIC_DEMO_MODE=true (inlined at build time). Production builds must set
 * it to false: the accounts exist only when the API seeds demo data.
 */
const DEMO_MODE = process.env.NEXT_PUBLIC_DEMO_MODE === 'true';
const DEMO_PASSWORD = process.env.NEXT_PUBLIC_DEMO_PASSWORD || 'demo-pass-2026';
const DEMO_ACCOUNTS: { role: Role; email: string; blurb: string }[] = [
  { role: 'recruiter', email: 'recruiter@demo.test', blurb: 'Run the pipeline: jobs, sourcing, approvals, sign-off' },
  { role: 'client', email: 'client@demo.test', blurb: 'See your jobs and reports, record hire decisions' },
  { role: 'admin', email: 'admin@demo.test', blurb: 'Everything, plus users and the gate 2 setting' },
];

const REASON_TEXT: Record<LogoutReason, string | null> = {
  logout: 'You have signed out.',
  expired: 'Your session expired. Please sign in again.',
  unauthorized: 'Your session is no longer valid. Please sign in again.',
};

function loginErrorText(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 401) return 'Invalid email or password.';
    if (err.status === 429) return 'Too many sign-in attempts. Please wait a few minutes before trying again.';
    if (err.status === 400) return 'Enter a valid email address and password.';
    if (err.status === 0) return err.message;
  }
  return 'Sign-in failed. Please try again.';
}

export default function LoginPage() {
  return (
    <React.Suspense fallback={null}>
      <LoginScreen />
    </React.Suspense>
  );
}

function LoginScreen() {
  const { session, ready, login } = useAuth();
  const router = useRouter();
  const params = useSearchParams();
  const next = params?.get('next') ?? null;
  const [email, setEmail] = React.useState('');
  const [password, setPassword] = React.useState('');
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [pending, setPending] = React.useState(false);
  const emailRef = React.useRef<HTMLInputElement>(null);
  const errorId = 'login-error';

  React.useEffect(() => {
    const reason = consumeLogoutReason();
    if (reason) setNotice(REASON_TEXT[reason]);
  }, []);

  // Already signed in (or just signed in): go to `next` if this role may open it, else the role's home page.
  React.useEffect(() => {
    if (!ready || !session) return;
    const role = session.user.role;
    const target = safeNextPath(next, homePath(role));
    const path = target.split(/[?#]/)[0] ?? '/';
    router.replace(canAccessPath(role, path) ? target : homePath(role));
  }, [ready, session, next, router]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (pending) return;
    setError(null);
    setNotice(null);
    if (!email.trim() || !password) {
      setError('Enter your email and password.');
      return;
    }
    setPending(true);
    try {
      await login(email, password);
      setPassword('');
    } catch (err) {
      setError(loginErrorText(err));
      setPassword('');
      emailRef.current?.focus();
    } finally {
      setPending(false);
    }
  };

  const fill = (account: (typeof DEMO_ACCOUNTS)[number]) => {
    setEmail(account.email);
    setPassword(DEMO_PASSWORD);
    setError(null);
  };

  return (
    <div className="flex min-h-screen flex-col bg-muted/30">
      <header className="flex h-14 items-center gap-2 px-4">
        <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary text-primary-foreground">
          <Sparkles className="h-4 w-4" aria-hidden />
        </span>
        <span className="font-semibold">TalentOS</span>
        <div className="flex-1" />
        <ThemeToggle />
      </header>
      <main className="flex flex-1 items-start justify-center px-4 py-10 sm:items-center">
        <div className="w-full max-w-md space-y-4">
          <Card>
            <CardHeader>
              <h1 className="text-xl font-semibold leading-none tracking-tight">Sign in</h1>
              <CardDescription>Recruiters, clients and admins sign in here. Candidates use the link from their e-mail.</CardDescription>
            </CardHeader>
            <CardContent>
              {notice && !error && (
                <p role="status" className="mb-4 rounded-md border bg-muted/50 px-3 py-2 text-sm">
                  {notice}
                </p>
              )}
              {error && (
                <p id={errorId} role="alert" className="mb-4 flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                  {error}
                </p>
              )}
              {/* method="post" + disabled-until-hydrated: a submit before React takes over must never put the password in the URL. */}
              <form method="post" onSubmit={submit} className="space-y-4" noValidate aria-describedby={error ? errorId : undefined}>
                <div className="space-y-1.5">
                  <Label htmlFor="login-email">Email</Label>
                  <Input
                    ref={emailRef}
                    id="login-email"
                    name="email"
                    type="email"
                    inputMode="email"
                    autoComplete="username"
                    autoCapitalize="none"
                    spellCheck={false}
                    required
                    autoFocus
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    aria-invalid={error ? true : undefined}
                    maxLength={254}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="login-password">Password</Label>
                  <Input
                    id="login-password"
                    name="password"
                    type="password"
                    autoComplete="current-password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    aria-invalid={error ? true : undefined}
                    maxLength={512}
                  />
                </div>
                <Button type="submit" className="w-full" loading={pending} disabled={!ready || pending || !!session}>
                  {!pending && <LogIn />} Sign in
                </Button>
              </form>
            </CardContent>
          </Card>

          {DEMO_MODE && (
            <Card>
              <CardHeader className="pb-3">
                <h2 className="text-base font-semibold leading-none tracking-tight">Demo accounts</h2>
                <CardDescription>Seeded by the demo data only. Click to fill the form, then sign in.</CardDescription>
              </CardHeader>
              <CardContent>
                <ul className="space-y-2">
                  {DEMO_ACCOUNTS.map((a) => (
                    <li key={a.email} className="flex items-center gap-3 rounded-md border p-2.5">
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium">
                          {ROLE_LABEL[a.role]} <span className="font-normal text-muted-foreground">· {a.email}</span>
                        </p>
                        <p className="text-xs text-muted-foreground">{a.blurb}</p>
                      </div>
                      <Button type="button" variant="outline" size="sm" onClick={() => fill(a)} aria-label={`Fill in the ${ROLE_LABEL[a.role]} demo account`}>
                        Fill
                      </Button>
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          )}
        </div>
      </main>
    </div>
  );
}
