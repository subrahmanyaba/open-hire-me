'use client';

import * as React from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  Activity,
  Briefcase,
  ClipboardCheck,
  FileBarChart,
  LayoutDashboard,
  LogOut,
  Mail,
  Menu,
  Radar,
  Sparkles,
  UserRound,
  Users,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { Hint } from '@/components/ui/tooltip';
import { ThemeToggle } from '@/components/theme';
import { useTraceDrawer } from '@/components/trace-drawer';
import { RequireAuth, useAuth, useRole } from '@/components/auth';
import { homePath, permissions, ROLE_LABEL, type Role } from '@/lib/auth';
import { useHealth, useSummary } from '@/lib/queries';
import { cn } from '@/lib/utils';

const STAFF: readonly Role[] = ['admin', 'recruiter'];
const ALL: readonly Role[] = ['admin', 'recruiter', 'client'];

const NAV = [
  { href: '/', label: 'Dashboard', icon: LayoutDashboard, roles: STAFF },
  { href: '/jobs', label: 'Jobs', icon: Briefcase, roles: ALL },
  { href: '/sourcing', label: 'Batch Sourcing', icon: Radar, roles: STAFF },
  { href: '/approvals', label: 'Approval Queue', icon: ClipboardCheck, badge: 'approvals' as const, roles: STAFF },
  { href: '/reports', label: 'Client Reports', icon: FileBarChart, roles: ALL },
];
const ADMIN_NAV = [{ href: '/admin/users', label: 'Users', icon: Users }];

function isActive(pathname: string, href: string) {
  return href === '/' ? pathname === '/' : pathname === href || pathname.startsWith(`${href}/`);
}

const linkClass = (active: boolean) =>
  cn(
    'flex items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
    active ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:bg-accent hover:text-foreground',
  );

function Brand() {
  const role = useRole();
  return (
    <Link href={role ? homePath(role) : '/'} className="flex items-center gap-2 rounded-md px-2 font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary text-primary-foreground">
        <Sparkles className="h-4 w-4" />
      </span>
      <span className="leading-tight">
        TalentOS
        <span className="block text-[11px] font-normal text-muted-foreground">Agentic sourcing</span>
      </span>
    </Link>
  );
}

function NavLinks({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = usePathname() ?? '/';
  const role = useRole();
  const staff = !!role && permissions.operate(role);
  // Clients cannot read the pipeline summary (403), so the pending badge is staff-only.
  const summary = useSummary(staff);
  const pending = summary.data?.matches?.PENDING_HITL_APPROVAL ?? 0;
  if (!role) return null;
  return (
    <nav className="flex flex-1 flex-col gap-6" aria-label="Main">
      <div className="space-y-1">
        <p className="px-3 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{staff ? 'Command center' : 'Client portal'}</p>
        {NAV.filter((item) => item.roles.includes(role)).map((item) => {
          const active = isActive(pathname, item.href);
          return (
            <Link key={item.href} href={item.href} onClick={onNavigate} aria-current={active ? 'page' : undefined} className={linkClass(active)}>
              <item.icon className="h-4 w-4" />
              <span className="flex-1">{item.label}</span>
              {item.badge === 'approvals' && pending > 0 && (
                <span className="tabular rounded-full bg-amber-500 px-1.5 py-0.5 text-[10px] font-semibold text-white" aria-label={`${pending} pending`}>
                  {pending}
                </span>
              )}
            </Link>
          );
        })}
      </div>
      {permissions.manageUsers(role) && (
        <div className="space-y-1">
          <p className="px-3 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Administration</p>
          {ADMIN_NAV.map((item) => {
            const active = isActive(pathname, item.href);
            return (
              <Link key={item.href} href={item.href} onClick={onNavigate} aria-current={active ? 'page' : undefined} className={linkClass(active)}>
                <item.icon className="h-4 w-4" />
                <span className="flex-1">{item.label}</span>
              </Link>
            );
          })}
        </div>
      )}
      {staff && (
        <div className="space-y-1">
          <p className="px-3 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Candidate simulator</p>
          <Link href="/candidate/inbox" onClick={onNavigate} className={linkClass(false)}>
            <Mail className="h-4 w-4" />
            <span className="flex-1">Candidate Inbox</span>
            <UserRound className="h-3.5 w-3.5 opacity-60" aria-hidden />
          </Link>
        </div>
      )}
    </nav>
  );
}

function HealthDot() {
  const health = useHealth();
  const ok = health.data?.status === 'ok';
  const label = health.isLoading
    ? 'Checking API…'
    : ok
      ? `API online · ${health.data?.dataDriver ?? ''} data · ${health.data?.llm?.provider ?? 'llm'}`
      : 'API unreachable';
  return (
    <Hint label={label}>
      <span className="flex items-center gap-2 rounded-md px-2 py-1 text-xs text-muted-foreground" tabIndex={0}>
        <span className={cn('h-2 w-2 rounded-full', health.isLoading ? 'bg-slate-400' : ok ? 'bg-emerald-500' : 'bg-red-500')} aria-hidden />
        <span className="hidden sm:inline">{health.isLoading ? 'Connecting' : ok ? 'API online' : 'API offline'}</span>
      </span>
    </Hint>
  );
}

function UserMenu() {
  const { session, logout } = useAuth();
  if (!session) return null;
  const { user } = session;
  return (
    <div className="flex items-center gap-2 border-l pl-2">
      <div className="hidden text-right leading-tight sm:block">
        <p className="max-w-[12rem] truncate text-sm font-medium" title={user.email}>
          {user.name}
        </p>
        <p className="text-[11px] text-muted-foreground">
          {ROLE_LABEL[user.role]}
          {user.clientName ? ` · ${user.clientName}` : ''}
        </p>
      </div>
      <Hint label="Sign out">
        <Button variant="ghost" size="icon" onClick={logout} aria-label={`Sign out ${user.email}`}>
          <LogOut />
        </Button>
      </Hint>
    </div>
  );
}

/** Staff / client app frame. Every page under it requires a session (RequireAuth) and is filtered by role. */
export function CommandShell({ children }: { children: React.ReactNode }) {
  return (
    <RequireAuth>
      <Shell>{children}</Shell>
    </RequireAuth>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  const [mobileOpen, setMobileOpen] = React.useState(false);
  const { open } = useTraceDrawer();
  const role = useRole();
  const staff = !!role && permissions.operate(role);
  return (
    <div className="flex min-h-screen">
      <aside className="sticky top-0 hidden h-screen w-60 shrink-0 flex-col gap-6 border-r bg-[hsl(var(--sidebar))] p-4 lg:flex">
        <Brand />
        <NavLinks />
        {staff && <p className="px-3 text-[11px] text-muted-foreground">HITL guardrails on · PII redacted before scoring</p>}
      </aside>

      <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
        <SheetContent side="left" className="flex flex-col gap-6 bg-[hsl(var(--sidebar))] p-4">
          <SheetTitle className="sr-only">Navigation</SheetTitle>
          <Brand />
          <NavLinks onNavigate={() => setMobileOpen(false)} />
        </SheetContent>
      </Sheet>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-14 items-center gap-2 border-b bg-background/85 px-4 backdrop-blur supports-[backdrop-filter]:bg-background/70 lg:px-6">
          <Button variant="ghost" size="icon" className="lg:hidden" onClick={() => setMobileOpen(true)} aria-label="Open navigation">
            <Menu />
          </Button>
          <div className="flex-1" />
          <HealthDot />
          {staff && (
            <Button variant="outline" size="sm" onClick={() => open()}>
              <Activity /> <span className="hidden sm:inline">Agent trace</span>
            </Button>
          )}
          <ThemeToggle />
          <UserMenu />
        </header>
        <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 lg:px-8">{children}</main>
      </div>
    </div>
  );
}
