'use client';

import * as React from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { Bot, CheckCircle2, Link2Off, Play, Send, ShieldCheck, TimerOff, UserRound } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Textarea } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Progress } from '@/components/ui/progress';
import { ErrorState, LoadingState } from '@/components/states';
import { api, errorMessage, isApiStatus } from '@/lib/api';
import { useInterview } from '@/lib/queries';
import type { InterviewMessage, InterviewView } from '@/lib/types';
import { cn, fmtTime } from '@/lib/utils';

interface ChatMsg {
  id: string;
  role: 'INTERVIEWER' | 'CANDIDATE' | 'SYSTEM';
  content: string;
  createdAt?: string;
}

const DEFAULT_MAX_TURNS = 8;

function toChat(msgs: InterviewMessage[] | undefined): ChatMsg[] {
  return (msgs ?? [])
    .slice()
    .sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || a.turn - b.turn)
    .map((m) => ({ id: m.id, role: m.role, content: m.content, createdAt: m.createdAt }));
}

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="mx-auto flex w-full max-w-lg flex-1 flex-col justify-center p-4">{children}</div>;
}

export default function InterviewPage() {
  const params = useParams<{ token: string }>();
  const token = params?.token ?? '';
  const query = useInterview(token);

  if (query.isLoading) {
    return (
      <Centered>
        <LoadingState rows={4} label="Loading interview room" />
      </Centered>
    );
  }
  if (query.error && !query.data) {
    const notFound = isApiStatus(query.error, 404);
    const gone = isApiStatus(query.error, 410);
    if (notFound || gone) {
      return (
        <Centered>
          <Card className="text-center">
            <CardContent className="flex flex-col items-center gap-3 p-8">
              {gone ? <TimerOff className="h-10 w-10 text-amber-500" /> : <Link2Off className="h-10 w-10 text-red-500" />}
              <h1 className="text-xl font-semibold">{gone ? 'This interview link is no longer active' : 'Interview not found'}</h1>
              <p className="text-sm text-muted-foreground">{gone ? 'The interview has closed. Contact your recruiter if you think this is a mistake.' : 'Please use the link from your confirmation email.'}</p>
              <Button variant="outline" asChild>
                <Link href="/candidate/inbox">Back to inbox</Link>
              </Button>
            </CardContent>
          </Card>
        </Centered>
      );
    }
    return (
      <Centered>
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      </Centered>
    );
  }
  if (!query.data) return null;
  return <InterviewRoom token={token} initial={query.data} refetch={query.refetch} />;
}

function InterviewRoom({ token, initial, refetch }: { token: string; initial: InterviewView; refetch: () => Promise<{ data?: InterviewView }> }) {
  const session = initial.session;
  const maxTurns = session?.maxTurns || DEFAULT_MAX_TURNS;
  const initialStatus = String(initial.status ?? session?.status ?? 'NOT_STARTED');

  const [messages, setMessages] = React.useState<ChatMsg[]>(() => toChat(initial.messages));
  const [status, setStatus] = React.useState<string>(initialStatus);
  const [turn, setTurn] = React.useState<number>(session?.currentTurn ?? 0);
  const [typing, setTyping] = React.useState(false);
  const [starting, setStarting] = React.useState(false);
  const [draft, setDraft] = React.useState('');
  const endRef = React.useRef<HTMLDivElement>(null);
  const inputRef = React.useRef<HTMLTextAreaElement>(null);

  const done = status === 'COMPLETED' || status === 'ABANDONED';
  const started = status === 'IN_PROGRESS' || done || messages.length > 0;

  React.useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, typing]);

  const syncFrom = (v: Partial<InterviewView> | undefined) => {
    if (!v) return;
    if (v.messages) setMessages(toChat(v.messages));
    if (v.session?.currentTurn != null) setTurn(v.session.currentTurn);
    const st = v.status ?? v.session?.status;
    if (st) setStatus(String(st));
  };

  const start = async () => {
    setStarting(true);
    setTyping(true);
    try {
      const res = await api.interview.start(token);
      if (res && (res.messages || res.session)) syncFrom(res);
      const fresh = await refetch();
      syncFrom(fresh.data);
      setStatus((s) => (s === 'NOT_STARTED' ? 'IN_PROGRESS' : s));
      setTimeout(() => inputRef.current?.focus(), 50);
    } catch (err) {
      toast.error('Could not start the interview', { description: errorMessage(err) });
    } finally {
      setStarting(false);
      setTyping(false);
    }
  };

  const send = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const content = draft.trim();
    if (!content || typing || done) return;
    setDraft('');
    setMessages((m) => [...m, { id: `local-${Date.now()}`, role: 'CANDIDATE', content, createdAt: new Date().toISOString() }]);
    setTyping(true);
    try {
      const res = await api.interview.send(token, content);
      if (res.reply) {
        setMessages((m) => [...m, { id: `reply-${Date.now()}`, role: 'INTERVIEWER', content: res.reply as string, createdAt: new Date().toISOString() }]);
      }
      if (typeof res.turn === 'number') setTurn(res.turn);
      if (res.done) setStatus('COMPLETED');
    } catch (err) {
      setDraft(content);
      setMessages((m) => m.filter((x) => !(x.role === 'CANDIDATE' && x.content === content && x.id.startsWith('local-'))));
      toast.error('Message not sent', { description: errorMessage(err) });
    } finally {
      setTyping(false);
      setTimeout(() => inputRef.current?.focus(), 50);
    }
  };

  const shownTurn = Math.min(turn, maxTurns);

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col p-0 sm:p-4">
      <div className="flex flex-1 flex-col overflow-hidden border bg-background sm:rounded-xl sm:shadow-sm">
        <header className="flex flex-wrap items-center gap-3 border-b px-4 py-3">
          <span className="flex h-9 w-9 items-center justify-center rounded-full bg-primary/10 text-primary">
            <Bot className="h-5 w-5" />
          </span>
          <div className="min-w-0 flex-1">
            <h1 className="truncate font-semibold">AI Interview{initial.job?.title ? ` · ${initial.job.title}` : ''}</h1>
            <p className="flex items-center gap-1 text-xs text-muted-foreground">
              <span className={cn('h-1.5 w-1.5 rounded-full', done ? 'bg-slate-400' : started ? 'bg-emerald-500' : 'bg-amber-500')} aria-hidden />
              {done ? 'Completed' : started ? 'Live' : 'Waiting to start'}
            </p>
          </div>
          <div className="w-36 space-y-1 text-right">
            <p className="tabular text-xs font-medium" aria-live="polite">
              Turn {shownTurn}/{maxTurns}
            </p>
            <Progress value={(shownTurn / maxTurns) * 100} aria-label={`Turn ${shownTurn} of ${maxTurns}`} />
          </div>
        </header>

        <div className="flex-1 space-y-4 overflow-y-auto bg-muted/20 p-4" role="log" aria-live="polite" aria-label="Interview transcript">
          {!started ? (
            <div className="mx-auto flex max-w-md flex-col items-center gap-4 py-10 text-center">
              <span className="flex h-16 w-16 items-center justify-center rounded-full bg-primary/10 text-primary">
                <Bot className="h-8 w-8" />
              </span>
              <h2 className="text-xl font-semibold">{initial.candidateName ? `Welcome, ${initial.candidateName.split(' ')[0]}` : 'Welcome to your interview'}</h2>
              <p className="text-sm text-muted-foreground">
                This is a {maxTurns}-turn adaptive chat interview covering technical and behavioral topics. Answer in your own words — specific examples help.
                The interviewer may ask follow-ups when an answer is vague.
              </p>
              <p className="flex items-center gap-1 text-xs text-muted-foreground">
                <ShieldCheck className="h-3.5 w-3.5" /> Scored on substance only — no personal data is used.
              </p>
              <Button size="lg" onClick={start} loading={starting}>
                {!starting && <Play />} Start interview
              </Button>
            </div>
          ) : (
            messages.filter((m) => m.role !== 'SYSTEM' || m.content).map((m) => <Bubble key={m.id} m={m} />)
          )}
          {typing && <TypingIndicator />}
          {done && (
            <div className="mx-auto flex max-w-md flex-col items-center gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-6 text-center" role="status">
              <CheckCircle2 className="h-8 w-8 text-emerald-500" />
              <p className="text-lg font-semibold">Interview complete, thank you</p>
              <p className="text-sm text-muted-foreground">Your responses have been submitted. The recruiting team will be in touch with next steps.</p>
            </div>
          )}
          <div ref={endRef} />
        </div>

        {started && !done && (
          <form onSubmit={send} className="flex items-end gap-2 border-t bg-background p-3">
            <Label htmlFor="answer" className="sr-only">
              Your answer
            </Label>
            <Textarea
              id="answer"
              ref={inputRef}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              rows={2}
              disabled={typing}
              placeholder="Type your answer… (Enter to send, Shift+Enter for a new line)"
              className="resize-none"
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
            <Button type="submit" size="icon" className="h-11 w-11 shrink-0" disabled={!draft.trim() || typing} aria-label="Send answer">
              <Send />
            </Button>
          </form>
        )}
      </div>
    </div>
  );
}

function Bubble({ m }: { m: ChatMsg }) {
  if (m.role === 'SYSTEM') {
    return <p className="text-center text-xs text-muted-foreground">{m.content}</p>;
  }
  const mine = m.role === 'CANDIDATE';
  return (
    <div className={cn('flex items-end gap-2', mine && 'flex-row-reverse')}>
      <span
        className={cn('flex h-7 w-7 shrink-0 items-center justify-center rounded-full', mine ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400' : 'bg-primary/10 text-primary')}
        aria-hidden
      >
        {mine ? <UserRound className="h-4 w-4" /> : <Bot className="h-4 w-4" />}
      </span>
      <div
        className={cn(
          'max-w-[80%] whitespace-pre-wrap rounded-2xl px-4 py-2.5 text-sm leading-relaxed shadow-sm',
          mine ? 'rounded-br-sm bg-primary text-primary-foreground' : 'rounded-bl-sm border bg-card',
        )}
      >
        <span className="sr-only">{mine ? 'You' : 'Interviewer'}: </span>
        {m.content}
        {m.createdAt && <span className={cn('mt-1 block text-right text-[10px]', mine ? 'text-primary-foreground/70' : 'text-muted-foreground')}>{fmtTime(m.createdAt)}</span>}
      </div>
    </div>
  );
}

function TypingIndicator() {
  return (
    <div className="flex items-end gap-2" role="status" aria-label="Interviewer is typing">
      <span className="flex h-7 w-7 items-center justify-center rounded-full bg-primary/10 text-primary" aria-hidden>
        <Bot className="h-4 w-4" />
      </span>
      <div className="flex gap-1 rounded-2xl rounded-bl-sm border bg-card px-4 py-3">
        {[0, 150, 300].map((d) => (
          <span key={d} className="h-2 w-2 animate-bounce rounded-full bg-muted-foreground/60" style={{ animationDelay: `${d}ms` }} />
        ))}
      </div>
    </div>
  );
}
