'use client';

import * as React from 'react';
import Link from 'next/link';
import { ArrowLeft, CalendarClock, HelpCircle, Inbox, Loader2, Mail, MessageSquare, Send, ThumbsDown, ThumbsUp, Video } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Textarea } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Separator } from '@/components/ui/separator';
import { EmptyState, ErrorState, LoadingState } from '@/components/states';
import { findAppLink, Linkify } from '@/components/linkify';
import { RequireAuth } from '@/components/auth';
import { useInbox, useReply, useSimulateReply, useThread } from '@/lib/queries';
import type { InboxThread, OutreachMessage, ReplyIntent } from '@/lib/types';
import { cn, fmtDateTime, fmtRelative } from '@/lib/utils';

/** The simulator reads every outreach thread and fakes candidate replies, so it is a staff-only tool. */
export default function CandidateInboxPage() {
  return (
    <RequireAuth roles={['admin', 'recruiter']}>
      <CandidateInbox />
    </RequireAuth>
  );
}

function CandidateInbox() {
  const inbox = useInbox();
  const [selected, setSelected] = React.useState<string | null>(null);
  const threads = inbox.data ?? [];
  const activeId = selected ?? threads[0]?.id ?? null;

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-1 flex-col p-0 sm:p-4">
      <div className="flex min-h-[calc(100vh-5.5rem)] flex-1 overflow-hidden border bg-background sm:rounded-xl sm:shadow-sm">
        {/* Thread list */}
        <aside className={cn('w-full shrink-0 border-r md:w-80', selected && 'hidden md:block')} aria-label="Inbox">
          <div className="flex items-center gap-2 border-b px-4 py-3">
            <Inbox className="h-4 w-4 text-muted-foreground" />
            <h1 className="font-semibold">Inbox</h1>
            <span className="tabular ml-auto text-xs text-muted-foreground">{threads.length}</span>
          </div>
          {inbox.isLoading ? (
            <div className="p-3">
              <LoadingState rows={5} />
            </div>
          ) : inbox.error && !inbox.data ? (
            <div className="p-3">
              <ErrorState error={inbox.error} onRetry={() => void inbox.refetch()} />
            </div>
          ) : threads.length === 0 ? (
            <div className="p-3">
              <EmptyState icon={Mail} title="No emails yet" description="Outreach emails arrive here once a recruiter approves a candidate in the HITL queue." className="border-0" />
            </div>
          ) : (
            <ul className="divide-y">
              {threads.map((t) => (
                <ThreadListItem key={t.id} t={t} active={t.id === activeId} onSelect={() => setSelected(t.id)} />
              ))}
            </ul>
          )}
        </aside>

        {/* Thread view */}
        <section className={cn('min-w-0 flex-1 flex-col', selected ? 'flex' : 'hidden md:flex')} aria-label="Conversation">
          {activeId ? (
            <ThreadView key={activeId} id={activeId} summary={threads.find((t) => t.id === activeId)} onBack={() => setSelected(null)} />
          ) : (
            <div className="flex flex-1 items-center justify-center p-8 text-sm text-muted-foreground">Select a conversation</div>
          )}
        </section>
      </div>
    </div>
  );
}

function ThreadListItem({ t, active, onSelect }: { t: InboxThread; active: boolean; onSelect: () => void }) {
  const last = t.lastMessage;
  return (
    <li>
      <button
        type="button"
        onClick={onSelect}
        aria-current={active ? 'true' : undefined}
        className={cn(
          'w-full px-4 py-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
          active ? 'bg-primary/5' : 'hover:bg-muted/50',
        )}
      >
        <div className="flex items-center justify-between gap-2">
          <span className={cn('truncate text-sm', t.unread ? 'font-bold' : 'font-semibold')}>
            {t.candidateName ?? t.candidateEmail ?? 'Candidate'}
            {t.unreadCount > 0 && <span className="tabular ml-1.5 rounded-full bg-primary px-1.5 text-[10px] text-primary-foreground">{t.unreadCount}</span>}
          </span>
          <span className="shrink-0 text-[11px] text-muted-foreground">{fmtRelative(t.lastMessageAt)}</span>
        </div>
        <p className="truncate text-sm">{t.subject}</p>
        <div className="mt-1 flex items-center gap-2">
          <p className="line-clamp-1 flex-1 text-xs text-muted-foreground">{last?.body ?? ''}</p>
          {t.state && <StatusBadge value={t.state} className="text-[10px]" />}
        </div>
      </button>
    </li>
  );
}

function ThreadView({ id, summary, onBack }: { id: string; summary?: InboxThread; onBack: () => void }) {
  const thread = useThread(id);
  const t = thread.data;
  const messages = thread.data?.messages ?? [];
  const endRef = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length]);

  if (thread.isLoading && !summary) return <LoadingState rows={6} className="p-4" />;
  if (thread.error && !t) return <ErrorState error={thread.error} onRetry={() => void thread.refetch()} className="m-4" />;
  if (!t) return summary ? <LoadingState rows={6} className="p-4" /> : null;

  const last = messages[messages.length - 1];
  const awaitingAgent = last?.direction === 'INBOUND';
  const allText = messages.map((m) => m.body).join('\n');
  // Thread status: OPEN -> AWAITING_SLOT -> SCHEDULED, or CLOSED after a decline.
  const booked = !!t.bookedSlot;
  const scheduleLink = !booked && t.scheduleToken && !t.scheduleLinkExpired ? `/schedule/${t.scheduleToken}` : null;
  const interviewLink = t.bookedSlot?.interviewUrl ? new URL(t.bookedSlot.interviewUrl).pathname : findAppLink(allText, 'interview');
  const closed = t.status === 'CLOSED';

  return (
    <>
      <header className="flex items-start gap-3 border-b px-4 py-3">
        <Button variant="ghost" size="icon" className="md:hidden" onClick={onBack} aria-label="Back to inbox">
          <ArrowLeft />
        </Button>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-lg font-semibold">{t.subject}</h2>
          <p className="truncate text-xs text-muted-foreground">
            To: {t.candidateName ?? 'Candidate'} {t.candidateEmail ? `<${t.candidateEmail}>` : ''}
          </p>
        </div>
        <div className="flex flex-col items-end gap-1">
          {t.state && <StatusBadge value={t.state} />}
          <span className="text-[11px] text-muted-foreground">{t.jobTitle ? `${t.jobTitle} · ${t.client ?? ''}` : ''}</span>
        </div>
      </header>

      {(scheduleLink || interviewLink) && (
        <div className="flex flex-wrap gap-2 border-b bg-muted/30 px-4 py-2">
          {scheduleLink && (
            <Button size="sm" variant="outline" asChild>
              <Link href={scheduleLink}>
                <CalendarClock /> Pick an interview slot
              </Link>
            </Button>
          )}
          {interviewLink && (
            <Button size="sm" asChild>
              <Link href={interviewLink}>
                <Video /> Join interview room
              </Link>
            </Button>
          )}
        </div>
      )}

      <div className="flex-1 space-y-4 overflow-y-auto bg-muted/20 p-4" aria-live="polite">
        {messages.length === 0 ? (
          <p className="text-sm text-muted-foreground">No messages in this thread.</p>
        ) : (
          messages.map((m) => <MessageCard key={m.id} m={m} candidateName={t.candidateName} />)
        )}
        {awaitingAgent && !closed && (
          <div className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
            <Loader2 className="h-3.5 w-3.5 animate-spin" /> ReachoutAgent is reading your reply…
          </div>
        )}
        <div ref={endRef} />
      </div>

      <Composer threadId={t.id} disabled={closed} />
    </>
  );
}

function MessageCard({ m, candidateName }: { m: OutreachMessage; candidateName: string | null }) {
  const inbound = m.direction === 'INBOUND';
  return (
    <article className={cn('max-w-3xl rounded-lg border bg-card p-4 shadow-sm', inbound && 'ml-auto border-primary/30 bg-primary/5')}>
      <header className="mb-2 flex flex-wrap items-center gap-2 text-xs">
        <span className="flex h-7 w-7 items-center justify-center rounded-full bg-muted font-semibold">{inbound ? (candidateName?.[0] ?? 'Y') : 'R'}</span>
        <span className="font-semibold">{inbound ? `${candidateName ?? 'You'} (you)` : 'Talent Team · ReachoutAgent'}</span>
        <Badge tone="slate" className="text-[10px]">
          {m.kind.replace(/_/g, ' ').toLowerCase()}
        </Badge>
        {m.intent && (
          <Badge tone={m.intent === 'POSITIVE_ACK' ? 'green' : m.intent === 'DECLINE' ? 'red' : 'amber'} className="text-[10px]">
            intent: {m.intent}
            {m.intentConfidence != null && ` · ${Math.round(m.intentConfidence * 100)}%` /* confidence is 0..1 */}
          </Badge>
        )}
        <time className="ml-auto text-muted-foreground" dateTime={m.createdAt}>
          {fmtDateTime(m.createdAt)}
        </time>
      </header>
      {m.subject && <p className="mb-1 text-sm font-medium">{m.subject}</p>}
      <div className="whitespace-pre-wrap text-sm leading-relaxed">
        <Linkify text={m.body} />
      </div>
    </article>
  );
}

const SIMULATIONS: { intent: ReplyIntent; label: string; icon: React.ComponentType; variant: 'success' | 'outline' | 'secondary' }[] = [
  { intent: 'POSITIVE_ACK', label: 'Positive', icon: ThumbsUp, variant: 'success' },
  { intent: 'QUESTION', label: 'Question', icon: HelpCircle, variant: 'secondary' },
  { intent: 'DECLINE', label: 'Decline', icon: ThumbsDown, variant: 'outline' },
];

function Composer({ threadId, disabled }: { threadId: string; disabled: boolean }) {
  const reply = useReply(threadId);
  const simulate = useSimulateReply(threadId);
  const [body, setBody] = React.useState('');
  const busy = reply.isPending || simulate.isPending;
  // Synchronous guard: isPending only flips after a re-render, so two quick Ctrl+Enter presses (or Enter + click)
  // could otherwise both reach mutate() and send the reply twice.
  const sending = React.useRef(false);

  const send = (e: React.FormEvent | React.KeyboardEvent) => {
    e.preventDefault();
    const text = body.trim();
    if (!text || disabled || busy || sending.current) return;
    sending.current = true;
    reply.mutate(text, {
      onSuccess: () => setBody(''),
      onSettled: () => {
        sending.current = false;
      },
    });
  };

  return (
    <div className="border-t bg-background p-4">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <span className="flex items-center gap-1 text-xs font-medium text-muted-foreground">
          <MessageSquare className="h-3.5 w-3.5" /> Simulate reply:
        </span>
        {SIMULATIONS.map((s) => (
          <Button
            key={s.intent}
            size="sm"
            variant={s.variant}
            disabled={disabled || busy}
            loading={simulate.isPending && simulate.variables === s.intent}
            onClick={() => simulate.mutate(s.intent)}
          >
            {!(simulate.isPending && simulate.variables === s.intent) && <s.icon />} {s.label}
          </Button>
        ))}
      </div>
      <Separator className="mb-3" />
      <form onSubmit={send} className="flex flex-col gap-2 sm:flex-row sm:items-end">
        <div className="flex-1 space-y-1">
          <Label htmlFor="reply-body" className="sr-only">
            Reply
          </Label>
          <Textarea
            id="reply-body"
            value={body}
            onChange={(e) => setBody(e.target.value)}
            rows={2}
            disabled={disabled}
            placeholder={disabled ? 'This conversation is closed.' : 'Write a reply… (⌘/Ctrl + Enter to send)'}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.repeat) send(e);
            }}
          />
        </div>
        <Button type="submit" disabled={disabled || !body.trim() || busy} loading={reply.isPending}>
          {!reply.isPending && <Send />} Send
        </Button>
      </form>
    </div>
  );
}
