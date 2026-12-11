import type { ReactNode } from 'react';
import Link from 'next/link';
import { ArrowLeft, UserRound } from 'lucide-react';
import { ThemeToggle } from '@/components/theme';

export default function CandidateLayout({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col bg-muted/30">
      <header className="sticky top-0 z-30 flex h-14 items-center gap-3 border-b bg-background/90 px-4 backdrop-blur">
        <span className="flex h-8 w-8 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
          <UserRound className="h-4 w-4" />
        </span>
        <div className="leading-tight">
          <p className="text-sm font-semibold">Candidate Experience</p>
          <p className="text-[11px] text-muted-foreground">Simulator — what the candidate sees</p>
        </div>
        <div className="flex-1" />
        <Link
          href="/"
          className="hidden items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:flex"
        >
          <ArrowLeft className="h-3.5 w-3.5" /> Recruiter command center
        </Link>
        <ThemeToggle />
      </header>
      <main className="flex flex-1 flex-col">{children}</main>
    </div>
  );
}
