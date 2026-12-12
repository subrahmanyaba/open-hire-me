'use client';

import * as React from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { format, isSameDay, parseISO } from 'date-fns';
import { CalendarCheck, CalendarClock, CalendarX, Clock, Link2Off, Video } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ErrorState, LoadingState } from '@/components/states';
import { isApiStatus } from '@/lib/api';
import { useBookSlot, useSchedule } from '@/lib/queries';
import type { SlotView } from '@/lib/types';
import { cn } from '@/lib/utils';

function useNow(intervalMs = 1000) {
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

function fmtCountdown(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return d > 0 ? `${d}d ${pad(h)}h ${pad(m)}m` : `${pad(h)}:${pad(m)}:${pad(sec)}`;
}

function Shell({ children }: { children: React.ReactNode }) {
  return <div className="mx-auto w-full max-w-3xl flex-1 p-4 sm:p-8">{children}</div>;
}

function StatusPanel({ icon: Icon, title, description, tone }: { icon: React.ComponentType<{ className?: string }>; title: string; description: React.ReactNode; tone: 'red' | 'amber' | 'green' }) {
  const toneCls = { red: 'bg-red-500/10 text-red-600 dark:text-red-400', amber: 'bg-amber-500/10 text-amber-600 dark:text-amber-400', green: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400' }[tone];
  return (
    <Card className="mx-auto max-w-lg text-center">
      <CardContent className="flex flex-col items-center gap-3 p-8">
        <span className={cn('flex h-14 w-14 items-center justify-center rounded-full', toneCls)}>
          <Icon className="h-7 w-7" />
        </span>
        <h1 className="text-xl font-semibold">{title}</h1>
        <div className="text-sm text-muted-foreground">{description}</div>
        <Button variant="outline" asChild className="mt-2">
          <Link href="/candidate/inbox">Back to inbox</Link>
        </Button>
      </CardContent>
    </Card>
  );
}

export default function SchedulePage() {
  const params = useParams<{ token: string }>();
  const token = params?.token ?? '';
  const schedule = useSchedule(token);
  const book = useBookSlot(token);
  const now = useNow();
  const [selected, setSelected] = React.useState<string | null>(null);

  if (schedule.isLoading) {
    return (
      <Shell>
        <LoadingState rows={6} label="Loading available slots" />
      </Shell>
    );
  }

  if (schedule.error && !schedule.data) {
    if (isApiStatus(schedule.error, 404)) {
      return (
        <Shell>
          <StatusPanel icon={Link2Off} tone="red" title="Scheduling link not found" description="This link is invalid. Please use the most recent link from your email." />
        </Shell>
      );
    }
    if (isApiStatus(schedule.error, 410)) {
      return (
        <Shell>
          <StatusPanel icon={CalendarX} tone="amber" title="This scheduling link has expired" description="Scheduling links are time-bound. Reply to the recruiter's email to request a new one." />
        </Shell>
      );
    }
    return (
      <Shell>
        <ErrorState error={schedule.error} onRetry={() => void schedule.refetch()} />
      </Shell>
    );
  }

  const data = schedule.data!;
  // Booking response: { matchState, slot, interviewToken, interviewUrl }; GET: { booked: { ...slot, interviewToken, interviewUrl } | null }
  const bookedToken = book.data?.interviewToken ?? data.booked?.interviewToken ?? null;
  const interviewHref = bookedToken ? `/interview/${bookedToken}` : null;
  const bookedSlot = book.data?.slot ?? data.booked ?? null;

  if (book.isSuccess || data.booked) {
    return (
      <Shell>
        <StatusPanel
          icon={CalendarCheck}
          tone="green"
          title="You're booked!"
          description={
            <div className="space-y-3">
              {bookedSlot && (
                <p>
                  <strong className="text-foreground">{format(parseISO(bookedSlot.startsAt), "EEEE, MMM d 'at' HH:mm")}</strong> · {bookedSlot.durationMinutes} min AI chat interview
                </p>
              )}
              <p>A confirmation has been sent to your inbox.</p>
              {interviewHref && (
                <Button asChild size="lg" className="mt-1">
                  <Link href={interviewHref}>
                    <Video /> Open interview room
                  </Link>
                </Button>
              )}
              {interviewHref && <p className="break-all font-mono text-xs">{interviewHref}</p>}
              {!interviewHref && <p>Use the interview link in your confirmation e-mail to join at the booked time.</p>}
            </div>
          }
        />
      </Shell>
    );
  }

  const expiresAt = data.expiresAt;
  const remaining = expiresAt ? parseISO(expiresAt).getTime() - now : null;
  if (remaining != null && remaining <= 0) {
    return (
      <Shell>
        <StatusPanel icon={CalendarX} tone="amber" title="This scheduling link has expired" description="Reply to the recruiter's email to request a new one." />
      </Shell>
    );
  }

  // The API only lists free slots.
  const slots = [...data.slots].sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  const days: { day: Date; slots: SlotView[] }[] = [];
  for (const s of slots) {
    const d = parseISO(s.startsAt);
    const g = days.find((x) => isSameDay(x.day, d));
    if (g) g.slots.push(s);
    else days.push({ day: d, slots: [s] });
  }

  return (
    <Shell>
      <Card>
        <CardHeader className="gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <CardTitle className="flex items-center gap-2 text-xl">
              <CalendarClock className="h-5 w-5 text-primary" /> Pick your interview slot
            </CardTitle>
            <CardDescription className="mt-1">
              {data.candidateFirstName ? `Hi ${data.candidateFirstName} — ` : ''}
              {data.job?.title ? (
                <>
                  AI chat interview for <strong className="text-foreground">{data.job.title}</strong>
                  {data.job.client ? ` at ${data.job.client}` : ''}.
                </>
              ) : (
                'Choose a time for your AI chat interview.'
              )}
            </CardDescription>
          </div>
          {remaining != null && (
            <div
              className={cn(
                'flex items-center gap-2 rounded-md border px-3 py-2 text-sm',
                remaining < 3_600_000 ? 'border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300' : 'bg-muted/50',
              )}
              role="timer"
              aria-label="Time left to book"
            >
              <Clock className="h-4 w-4" />
              <span>
                Link expires in <span className="tabular font-semibold">{fmtCountdown(remaining)}</span>
              </span>
            </div>
          )}
        </CardHeader>
        <CardContent className="space-y-5">
          {days.length === 0 ? (
            <p className="rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">No open slots right now — please reply to the recruiter.</p>
          ) : (
            <fieldset className="space-y-5">
              <legend className="sr-only">Available slots</legend>
              {days.map((g) => (
                <div key={g.day.toISOString()}>
                  <p className="mb-2 text-sm font-semibold">{format(g.day, 'EEEE, MMMM d')}</p>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    {g.slots.map((s) => {
                      const active = selected === s.id;
                      return (
                        <label
                          key={s.id}
                          className={cn(
                            'flex cursor-pointer flex-col items-center rounded-md border px-3 py-2.5 text-sm transition-colors focus-within:ring-2 focus-within:ring-ring hover:border-primary/50',
                            active && 'border-primary bg-primary/10 font-semibold text-primary',
                          )}
                        >
                          <input type="radio" name="slot" value={s.id} checked={active} onChange={() => setSelected(s.id)} className="sr-only" />
                          <span className="tabular">{format(parseISO(s.startsAt), 'HH:mm')}</span>
                          <span className="text-[11px] font-normal text-muted-foreground">{s.durationMinutes} min</span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              ))}
            </fieldset>
          )}
          <div className="flex flex-col-reverse gap-2 border-t pt-4 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-xs text-muted-foreground">Times shown in your local time zone ({Intl.DateTimeFormat().resolvedOptions().timeZone}).</p>
            <Button size="lg" disabled={!selected} loading={book.isPending} onClick={() => selected && book.mutate(selected)}>
              <CalendarCheck /> Confirm slot
            </Button>
          </div>
          {isApiStatus(book.error, 409) && (
            <p className="text-sm text-destructive" role="alert">
              {book.error instanceof Error && book.error.message ? book.error.message : 'That slot was just taken — please pick another.'}
            </p>
          )}
          {isApiStatus(book.error, 429) && (
            <p className="text-sm text-destructive" role="alert">
              Too many attempts — please slow down and try again in a minute.
            </p>
          )}
          {isApiStatus(book.error, 410) && (
            <p className="text-sm text-destructive" role="alert">
              This scheduling link has expired — reply to the recruiter&apos;s email to request a new one.
            </p>
          )}
        </CardContent>
      </Card>
    </Shell>
  );
}
