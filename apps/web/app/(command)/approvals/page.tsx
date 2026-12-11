'use client';

import * as React from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { CheckCircle2, ClipboardCheck, EyeOff, Quote, Scale, ShieldCheck, ThumbsDown, ThumbsUp, XCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Textarea } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ScoreBar, ScoreGauge } from '@/components/data-viz';
import { HighlightedText } from '@/components/highlight';
import { JsonView } from '@/components/json-view';
import { candidateLabel } from '@/components/matches-table';
import { EmptyState, ErrorState, LoadingState, PageHeader } from '@/components/states';
import { TraceButton } from '@/components/trace-drawer';
import { useApproveMatch, useJobs, useMatch, useMatches, useRejectMatch } from '@/lib/queries';
import type { EvidenceCitation, JobMatch } from '@/lib/types';
import { asArray, asString, cn, fmtRelative, humanize, isRecord, toPct } from '@/lib/utils';

export default function ApprovalsPage() {
  return (
    <React.Suspense fallback={<LoadingState rows={6} />}>
      <ApprovalsInner />
    </React.Suspense>
  );
}

function ApprovalsInner() {
  const search = useSearchParams();
  const router = useRouter();
  const pending = useMatches({ state: 'PENDING_HITL_APPROVAL' });
  const jobs = useJobs();
  const jobTitle = (id: string) => jobs.data?.find((j) => j.id === id)?.title;
  const selectedParam = search?.get('match') ?? null;
  const items = pending.data ?? [];
  const selectedId = selectedParam ?? items[0]?.id ?? null;

  const select = (id: string | null) => router.replace(id ? `/approvals?match=${id}` : '/approvals', { scroll: false });

  return (
    <>
      <PageHeader
        title="HITL Approval Queue"
        description="Gate 1 — review blind, PII-redacted evidence before any candidate is contacted."
        actions={
          <Badge tone="amber" className="text-sm">
            {items.length} pending
          </Badge>
        }
      />
      <div className="grid gap-6 lg:grid-cols-[minmax(260px,340px)_1fr]">
        <Card className="h-fit lg:sticky lg:top-20">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm">Pending review</CardTitle>
          </CardHeader>
          <CardContent className="p-2 pt-0">
            {pending.isLoading ? (
              <LoadingState rows={5} />
            ) : pending.error && !pending.data ? (
              <ErrorState error={pending.error} onRetry={() => void pending.refetch()} />
            ) : items.length === 0 ? (
              <EmptyState icon={CheckCircle2} title="Queue is clear" description="New matches land here after the MatchingAgent scores them." className="border-0" />
            ) : (
              <ul className="space-y-1" role="listbox" aria-label="Pending matches">
                {items.map((m) => {
                  const active = m.id === selectedId;
                  const pct = toPct(m.overallScore);
                  return (
                    <li key={m.id}>
                      <button
                        type="button"
                        role="option"
                        aria-selected={active}
                        onClick={() => select(m.id)}
                        className={cn(
                          'w-full rounded-md border px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                          active ? 'border-primary/40 bg-primary/5' : 'border-transparent hover:bg-muted/60',
                        )}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-sm font-medium">{candidateLabel(m, true)}</span>
                          <span className="tabular text-sm font-semibold">{pct == null ? '—' : Math.round(pct)}</span>
                        </div>
                        <div className="mt-1 flex items-center justify-between gap-2">
                          <span className="truncate text-xs text-muted-foreground">{m.job?.title ?? jobTitle(m.jobId) ?? 'Job'}</span>
                          {m.verdict && <StatusBadge value={m.verdict} className="text-[10px]" />}
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </CardContent>
        </Card>

        <div className="min-w-0">
          {selectedId ? (
            <MatchReview key={selectedId} id={selectedId} jobTitle={jobTitle} onDone={() => select(items.find((m) => m.id !== selectedId)?.id ?? null)} />
          ) : (
            !pending.isLoading && <EmptyState icon={ClipboardCheck} title="Select a candidate" description="Pick a match from the queue to review its evidence." />
          )}
        </div>
      </div>
    </>
  );
}

function MatchReview({ id, jobTitle, onDone }: { id: string; jobTitle: (id: string) => string | undefined; onDone: () => void }) {
  const match = useMatch(id);
  if (match.isLoading) return <LoadingState rows={10} />;
  if (match.error && !match.data) return <ErrorState error={match.error} onRetry={() => void match.refetch()} />;
  if (!match.data) return null;
  return <MatchDetail m={match.data} jobTitle={jobTitle} onDone={onDone} />;
}

function MatchDetail({ m, jobTitle, onDone }: { m: JobMatch; jobTitle: (id: string) => string | undefined; onDone: () => void }) {
  const evidence = asArray<EvidenceCitation>(m.evidence).filter((e) => e && typeof e.quote === 'string');
  const rubric = asArray<{ key: string; label?: string; criterion?: string; score: number; weight?: number; rationale?: string }>(m.scores?.rubric);
  const hard = asArray<{ name: string; passed: boolean; detail?: string }>(m.scores?.hardConstraints);
  const profileText = m.redactedProfile?.text;
  const redactions = asArray<{ type?: string }>(m.redactedProfile?.redactions);
  const redactionCounts = redactions.reduce<Record<string, number>>((acc, r) => {
    const k = r?.type ?? 'OTHER';
    acc[k] = (acc[k] ?? 0) + 1;
    return acc;
  }, {});
  const fields = isRecord(m.redactedProfile?.fields) ? m.redactedProfile!.fields! : null;
  const label = candidateLabel(m, true);
  const isPending = m.state === 'PENDING_HITL_APPROVAL';

  return (
    <div className="space-y-6">
      <Card>
        <CardContent className="flex flex-col gap-5 p-5 md:flex-row md:items-center">
          <ScoreGauge value={m.overallScore} label="Match score" size={160} />
          <div className="min-w-0 flex-1 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-semibold">{label}</h2>
              {m.verdict && <StatusBadge value={m.verdict} />}
              <StatusBadge value={m.state} />
            </div>
            <p className="text-sm text-muted-foreground">
              For <strong className="text-foreground">{m.job?.title ?? jobTitle(m.jobId) ?? 'job'}</strong> · scored {fmtRelative(m.createdAt)}
            </p>
            <div className="flex flex-wrap gap-4 text-sm">
              <span>
                <span className="text-muted-foreground">Vector similarity </span>
                <span className="tabular font-semibold">{m.vectorSimilarity == null ? '—' : m.vectorSimilarity.toFixed(3)}</span>
              </span>
              <span className="flex items-center gap-1 text-muted-foreground">
                <EyeOff className="h-3.5 w-3.5" /> Blind review — {redactions.length} PII item{redactions.length === 1 ? '' : 's'} redacted
              </span>
            </div>
            {m.gaps?.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                <span className="text-muted-foreground">Gaps for interviewer:</span>
                {m.gaps.map((g) => (
                  <Badge key={g} tone="amber">
                    {g}
                  </Badge>
                ))}
              </div>
            )}
          </div>
          <div className="flex flex-col gap-2 md:w-48">
            {isPending ? <DecisionButtons id={m.id} label={label} onDone={onDone} /> : <DecisionSummary m={m} />}
            <TraceButton filter={{ candidateId: m.candidateId, jobId: m.jobId, label }} />
          </div>
        </CardContent>
      </Card>

      <div className="grid gap-6 xl:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Scale className="h-4 w-4" /> Rubric scores
            </CardTitle>
            <CardDescription>Structured evaluation against the job&apos;s weighted rubric</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {rubric.length === 0 ? (
              <p className="text-sm text-muted-foreground">No rubric scores recorded.</p>
            ) : (
              rubric.map((r) => (
                <ScoreBar
                  key={r.key}
                  label={
                    <>
                      {r.label ?? r.criterion ?? humanize(r.key)}
                      {r.weight != null && <span className="ml-1 text-xs font-normal text-muted-foreground">(w {r.weight <= 1 ? `${Math.round(r.weight * 100)}%` : r.weight})</span>}
                    </>
                  }
                  value={toPct(r.score)}
                  hint={r.rationale}
                />
              ))
            )}
            {hard.length > 0 && (
              <div className="border-t pt-4">
                <p className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">Hard constraints</p>
                <ul className="space-y-1.5">
                  {hard.map((h) => (
                    <li key={h.name} className="flex items-start gap-2 text-sm">
                      {h.passed ? (
                        <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-500" aria-label="passed" />
                      ) : (
                        <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-500" aria-label="failed" />
                      )}
                      <span>
                        <span className="font-medium">{humanize(h.name)}</span>
                        {h.detail && <span className="text-muted-foreground"> — {h.detail}</span>}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Quote className="h-4 w-4" /> Evidence citations
            </CardTitle>
            <CardDescription>Exact quotes from the redacted profile backing each criterion</CardDescription>
          </CardHeader>
          <CardContent>
            {evidence.length === 0 ? (
              <p className="text-sm text-muted-foreground">No evidence citations.</p>
            ) : (
              <ul className="space-y-3">
                {evidence.map((e, i) => (
                  <li key={i} className="rounded-md border-l-4 border-amber-400 bg-muted/40 p-3">
                    <div className="mb-1 flex flex-wrap items-center gap-2">
                      {e.criterion && <Badge tone="indigo">{humanize(e.criterion)}</Badge>}
                      {e.source && <span className="text-xs text-muted-foreground">from {e.source}</span>}
                    </div>
                    <blockquote className="text-sm">
                      “<mark className="rounded bg-amber-300/50 px-0.5 text-foreground dark:bg-amber-400/30">{e.quote}</mark>”
                    </blockquote>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-6 xl:grid-cols-[1.4fr_1fr]">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <EyeOff className="h-4 w-4" /> Redacted profile
            </CardTitle>
            <CardDescription>Exactly what the scorer saw. Cited quotes are highlighted.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {Object.keys(redactionCounts).length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {Object.entries(redactionCounts).map(([k, n]) => (
                  <Badge key={k} tone="slate" className="font-mono text-[11px]">
                    {k} × {n}
                  </Badge>
                ))}
              </div>
            )}
            {profileText ? (
              <div className="max-h-[28rem] overflow-auto whitespace-pre-wrap rounded-md border bg-muted/30 p-4 text-sm leading-relaxed" tabIndex={0}>
                <HighlightedText text={profileText} quotes={evidence.map((e) => e.quote)} />
              </div>
            ) : fields ? (
              <JsonView value={fields} />
            ) : (
              <p className="text-sm text-muted-foreground">No redacted profile available.</p>
            )}
            {profileText && fields && (
              <details className="text-sm">
                <summary className="cursor-pointer text-muted-foreground">Structured fields</summary>
                <JsonView value={fields} className="mt-2" />
              </details>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <ShieldCheck className="h-4 w-4" /> Fairness &amp; bias audit
            </CardTitle>
            <CardDescription>Notes from the MatchingAgent&apos;s bias check</CardDescription>
          </CardHeader>
          <CardContent>
            <FairnessNotes value={m.fairnessNotes} />
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

function noteText(n: unknown): string | null {
  if (typeof n === 'string') return n;
  if (isRecord(n)) return asString(n.note) ?? asString(n.message) ?? asString(n.text) ?? asString(n.detail) ?? null;
  return null;
}

function FairnessNotes({ value }: { value: unknown }) {
  if (value == null) return <p className="text-sm text-muted-foreground">No fairness notes recorded.</p>;
  const list = Array.isArray(value) ? value : isRecord(value) && Array.isArray(value.notes) ? value.notes : null;
  if (list) {
    if (list.length === 0) return <p className="text-sm text-muted-foreground">No concerns flagged.</p>;
    return (
      <ul className="space-y-2">
        {list.map((n, i) => {
          const text = noteText(n);
          const severity = isRecord(n) ? asString(n.severity) ?? asString(n.level) : undefined;
          const tag = isRecord(n) ? asString(n.type) ?? asString(n.category) ?? asString(n.check) : undefined;
          return (
            <li key={i} className="flex items-start gap-2 text-sm">
              <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-500" aria-hidden />
              <div className="min-w-0">
                {(tag || severity) && (
                  <div className="mb-0.5 flex gap-1">
                    {tag && <Badge tone="slate">{humanize(tag)}</Badge>}
                    {severity && <Badge tone={/high/i.test(severity) ? 'red' : /med/i.test(severity) ? 'amber' : 'green'}>{humanize(severity)}</Badge>}
                  </div>
                )}
                {text ? <p>{text}</p> : <JsonView value={n} maxHeight="max-h-40" />}
              </div>
            </li>
          );
        })}
      </ul>
    );
  }
  if (isRecord(value)) {
    return (
      <dl className="space-y-2 text-sm">
        {Object.entries(value).map(([k, v]) => (
          <div key={k}>
            <dt className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{humanize(k)}</dt>
            <dd>{typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : <JsonView value={v} maxHeight="max-h-40" />}</dd>
          </div>
        ))}
      </dl>
    );
  }
  return <p className="text-sm">{String(value)}</p>;
}

function DecisionSummary({ m }: { m: JobMatch }) {
  if (m.approvedAt) {
    return (
      <p className="rounded-md bg-emerald-500/10 p-2 text-xs text-emerald-700 dark:text-emerald-300">
        Approved by {m.approvedBy ?? 'recruiter'} {fmtRelative(m.approvedAt)}
      </p>
    );
  }
  if (m.rejectedAt) {
    return (
      <p className="rounded-md bg-red-500/10 p-2 text-xs text-red-700 dark:text-red-300">
        Rejected by {m.rejectedBy ?? 'recruiter'}: {m.rejectedReason}
      </p>
    );
  }
  return null;
}

function DecisionButtons({ id, label, onDone }: { id: string; label: string; onDone: () => void }) {
  const approve = useApproveMatch();
  const reject = useRejectMatch();
  const [mode, setMode] = React.useState<'approve' | 'reject' | null>(null);
  const [text, setText] = React.useState('');
  const [error, setError] = React.useState<string | null>(null);
  const busy = approve.isPending || reject.isPending;

  const close = () => {
    setMode(null);
    setText('');
    setError(null);
  };

  const submit = () => {
    if (mode === 'reject') {
      if (text.trim().length < 5) {
        setError('A reason is required (at least 5 characters) for the audit log.');
        return;
      }
      reject.mutate({ id, reason: text.trim() }, { onSuccess: () => (close(), onDone()) });
    } else if (mode === 'approve') {
      approve.mutate({ id, note: text.trim() || undefined }, { onSuccess: () => (close(), onDone()) });
    }
  };

  return (
    <>
      <Button variant="success" onClick={() => setMode('approve')} disabled={busy}>
        <ThumbsUp /> Approve for Outreach
      </Button>
      <Button variant="outline" className="border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive" onClick={() => setMode('reject')} disabled={busy}>
        <ThumbsDown /> Reject
      </Button>
      <Dialog open={mode !== null} onOpenChange={(o) => !o && close()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{mode === 'approve' ? 'Approve for outreach' : 'Reject candidate'}</DialogTitle>
            <DialogDescription>
              {mode === 'approve'
                ? `${label} will receive a personalized email from the ReachoutAgent.`
                : `${label} will be removed from the pipeline. Your reason is written to the audit log.`}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="decision-text">{mode === 'approve' ? 'Note (optional)' : 'Reason (required)'}</Label>
            <Textarea
              id="decision-text"
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                setError(null);
              }}
              rows={4}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? 'decision-error' : undefined}
              placeholder={mode === 'approve' ? 'e.g. Strong distributed systems evidence' : 'e.g. Lacks required production PostgreSQL experience'}
              autoFocus
            />
            {error && (
              <p id="decision-error" className="text-xs text-destructive">
                {error}
              </p>
            )}
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline">Cancel</Button>
            </DialogClose>
            <Button variant={mode === 'approve' ? 'success' : 'destructive'} onClick={submit} loading={busy} disabled={mode === 'reject' && !text.trim()}>
              {mode === 'approve' ? 'Approve' : 'Reject candidate'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
