'use client';

import * as React from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { AlertTriangle, ArrowLeft, BadgeCheck, CheckCircle2, History, MessageSquareQuote, Sparkles, ThumbsDown, ThumbsUp, TrendingUp } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ScoreBar, ScoreGauge } from '@/components/data-viz';
import { EmptyState, ErrorState, LoadingState, PageHeader } from '@/components/states';
import { TraceButton } from '@/components/trace-drawer';
import { isApiStatus } from '@/lib/api';
import { useAuditLogs, useDecision, useInterviewScore, useJobs, useReport, useSignoff } from '@/lib/queries';
import type { AuditLog, ClientReport, HiringDecision, ScoreBreakdown } from '@/lib/types';
import { asArray, asString, fmtDateTime, humanize, isRecord, shortId, toPct } from '@/lib/utils';

const DIMENSIONS: { key: keyof ScoreBreakdown; label: string }[] = [
  { key: 'technicalDepth', label: 'Technical depth' },
  { key: 'problemSolving', label: 'Problem solving' },
  { key: 'communication', label: 'Communication' },
  { key: 'roleFit', label: 'Role fit' },
];

export default function ReportDetailPage() {
  const params = useParams<{ id: string }>();
  const id = params?.id ?? '';
  const report = useReport(id);
  const back = (
    <Button variant="ghost" size="sm" asChild className="mb-2 -ml-2">
      <Link href="/reports">
        <ArrowLeft /> Reports
      </Link>
    </Button>
  );
  if (report.isLoading) return <LoadingState rows={8} />;
  if (report.error && !report.data) {
    return (
      <>
        {back}
        {isApiStatus(report.error, 404) ? <EmptyState title="Report not found" /> : <ErrorState error={report.error} onRetry={() => void report.refetch()} />}
      </>
    );
  }
  if (!report.data) return null;
  return (
    <>
      {back}
      <ReportDetail r={report.data} />
    </>
  );
}

function ReportDetail({ r }: { r: ClientReport }) {
  const brief = r.brief ?? {};
  const jobs = useJobs();
  const needScore = !brief.scoreBreakdown && !r.session?.scoreBreakdown && !!r.sessionId;
  const score = useInterviewScore(needScore ? r.sessionId : null);
  const breakdown: ScoreBreakdown | undefined =
    (isRecord(brief.scoreBreakdown) ? brief.scoreBreakdown : undefined) ??
    (isRecord(r.session?.scoreBreakdown) ? (r.session!.scoreBreakdown as ScoreBreakdown) : undefined) ??
    (isRecord(score.data?.scoreBreakdown) ? (score.data!.scoreBreakdown as ScoreBreakdown) : undefined);
  const caliber = r.caliberScore ?? brief.caliberScore ?? r.session?.caliberScore ?? score.data?.caliberScore;
  const matchScore = r.matchScore ?? brief.matchScore;
  const strengths = asArray<string>(brief.strengths ?? r.session?.strengths ?? score.data?.strengths).filter((s) => typeof s === 'string');
  const redFlags = asArray<string>(brief.redFlags ?? brief.risks ?? r.session?.redFlags ?? score.data?.redFlags).filter((s) => typeof s === 'string');
  const highlights = asArray<string>(brief.highlights).filter((s) => typeof s === 'string');
  const transcript = asArray<unknown>(brief.transcriptHighlights);
  const recommendation = r.recommendation ?? asString(brief.recommendation);
  const jobTitle = r.job?.title ?? jobs.data?.find((j) => j.id === r.jobId)?.title;
  const name = r.candidate?.fullName ?? `Candidate #${shortId(r.candidateId).toUpperCase()}`;

  return (
    <>
      <PageHeader
        title={brief.headline ?? name}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <span>
              {name}
              {jobTitle ? ` · ${jobTitle}` : ''}
            </span>
            <StatusBadge value={r.status} />
            {r.decision && <StatusBadge value={r.decision} />}
          </span>
        }
        actions={
          <>
            <TraceButton filter={{ matchId: r.matchId, label: name }} />
            <ReportActions r={r} />
          </>
        }
      />

      <div className="grid gap-6 lg:grid-cols-3">
        <Card>
          <CardHeader>
            <CardTitle>Candidate Caliber Score</CardTitle>
            <CardDescription>Calibrated from the AI chat interview</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <ScoreGauge value={caliber} label="Caliber" />
            <div className="grid grid-cols-2 gap-3 text-center text-sm">
              <div className="rounded-md bg-muted/50 p-2">
                <p className="text-xs text-muted-foreground">Blind match score</p>
                <p className="tabular text-lg font-semibold">{toPct(matchScore) == null ? '—' : Math.round(toPct(matchScore)!)}</p>
              </div>
              <div className="rounded-md bg-muted/50 p-2">
                <p className="text-xs text-muted-foreground">Recommendation</p>
                <div className="mt-1">{recommendation ? <StatusBadge value={recommendation} /> : '—'}</div>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <TrendingUp className="h-4 w-4" /> Dimension scores
            </CardTitle>
            {brief.summary && <CardDescription className="leading-relaxed">{brief.summary}</CardDescription>}
          </CardHeader>
          <CardContent className="space-y-4">
            {breakdown ? (
              DIMENSIONS.map((d) => <ScoreBar key={d.key} label={d.label} value={toPct(breakdown[d.key])} />)
            ) : score.isLoading ? (
              <LoadingState rows={4} />
            ) : (
              <p className="text-sm text-muted-foreground">No dimension breakdown available.</p>
            )}
          </CardContent>
        </Card>
      </div>

      <div className="mt-6 grid gap-6 md:grid-cols-2">
        <ListCard title="Strengths" icon={CheckCircle2} items={strengths} tone="text-emerald-500" empty="No strengths recorded." />
        <ListCard title="Red flags" icon={AlertTriangle} items={redFlags} tone="text-red-500" empty="No red flags raised." />
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <MessageSquareQuote className="h-4 w-4" /> Transcript highlights
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {highlights.length > 0 && (
              <ul className="space-y-1.5">
                {highlights.map((h, i) => (
                  <li key={i} className="flex gap-2 text-sm">
                    <Sparkles className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden /> {h}
                  </li>
                ))}
              </ul>
            )}
            {transcript.map((t, i) => {
              const quote = typeof t === 'string' ? t : isRecord(t) ? asString(t.quote) ?? asString(t.text) : undefined;
              const dim = isRecord(t) ? asString(t.dimension) : undefined;
              const turn = isRecord(t) ? asString(t.turn) : undefined;
              if (!quote) return null;
              return (
                <blockquote key={i} className="rounded-md border-l-4 border-primary/50 bg-muted/40 p-3 text-sm">
                  “{quote}”
                  {(dim || turn) && (
                    <footer className="mt-1 flex gap-2 text-xs text-muted-foreground">
                      {dim && <Badge tone="indigo">{humanize(dim)}</Badge>}
                      {turn && <span>turn {turn}</span>}
                    </footer>
                  )}
                </blockquote>
              );
            })}
            {highlights.length === 0 && transcript.length === 0 && <p className="text-sm text-muted-foreground">No highlights.</p>}
          </CardContent>
        </Card>
        <AuditTrail r={r} />
      </div>
    </>
  );
}

function ListCard({ title, icon: Icon, items, tone, empty }: { title: string; icon: React.ComponentType<{ className?: string }>; items: string[]; tone: string; empty: string }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Icon className={`h-4 w-4 ${tone}`} /> {title}
        </CardTitle>
      </CardHeader>
      <CardContent>
        {items.length === 0 ? (
          <p className="text-sm text-muted-foreground">{empty}</p>
        ) : (
          <ul className="space-y-2">
            {items.map((s, i) => (
              <li key={i} className="flex gap-2 text-sm">
                <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${tone}`} />
                <span>{s}</span>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function AuditTrail({ r }: { r: ClientReport }) {
  const embedded = Array.isArray(r.auditTrail) ? r.auditTrail : null;
  const byMatch = useAuditLogs(r.matchId, !embedded);
  const byReport = useAuditLogs(r.id, !embedded);
  const logs: AuditLog[] = React.useMemo(() => {
    if (embedded) return embedded;
    const all = [...(byMatch.data ?? []), ...(byReport.data ?? [])];
    const seen = new Set<string>();
    return all.filter((l) => (seen.has(l.id) ? false : (seen.add(l.id), true))).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }, [embedded, byMatch.data, byReport.data]);
  const loading = !embedded && (byMatch.isLoading || byReport.isLoading);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <History className="h-4 w-4" /> Audit trail
        </CardTitle>
        <CardDescription>Every decision taken on this candidate, newest first</CardDescription>
      </CardHeader>
      <CardContent>
        {loading ? (
          <LoadingState rows={4} />
        ) : logs.length === 0 ? (
          <p className="text-sm text-muted-foreground">No audit entries yet.</p>
        ) : (
          <ol className="relative space-y-4 border-l pl-5">
            {logs.map((l) => (
              <li key={l.id} className="relative">
                <span className="absolute -left-[1.6rem] top-1 h-2.5 w-2.5 rounded-full border-2 border-background bg-primary" aria-hidden />
                <p className="text-sm font-medium">{humanize(l.action)}</p>
                <p className="text-xs text-muted-foreground">
                  {l.actor} · {l.entityType} · {fmtDateTime(l.createdAt)}
                </p>
              </li>
            ))}
          </ol>
        )}
      </CardContent>
    </Card>
  );
}

function ReportActions({ r }: { r: ClientReport }) {
  const signoff = useSignoff();
  const decision = useDecision();
  const [confirm, setConfirm] = React.useState<HiringDecision | null>(null);

  return (
    <>
      {r.status === 'PENDING_SIGNOFF' && (
        <Button onClick={() => signoff.mutate({ matchId: r.matchId, reportId: r.id })} loading={signoff.isPending}>
          <BadgeCheck /> Sign off &amp; deliver
        </Button>
      )}
      {r.status === 'DELIVERED' && !r.decision && (
        <>
          <Button variant="success" onClick={() => setConfirm('HIRED')} disabled={decision.isPending}>
            <ThumbsUp /> Hired
          </Button>
          <Button variant="destructive" onClick={() => setConfirm('REJECTED')} disabled={decision.isPending}>
            <ThumbsDown /> Rejected
          </Button>
        </>
      )}
      {r.signedOffBy && (
        <span className="text-xs text-muted-foreground">
          Signed off by {r.signedOffBy} {r.signedOffAt ? `· ${fmtDateTime(r.signedOffAt)}` : ''}
        </span>
      )}
      <Dialog open={confirm !== null} onOpenChange={(o) => !o && setConfirm(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Record client decision: {confirm === 'HIRED' ? 'Hired' : 'Rejected'}?</DialogTitle>
            <DialogDescription>This closes the candidate&apos;s pipeline and is recorded in the audit trail.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline">Cancel</Button>
            </DialogClose>
            <Button
              variant={confirm === 'HIRED' ? 'success' : 'destructive'}
              loading={decision.isPending}
              onClick={() => confirm && decision.mutate({ id: r.id, decision: confirm }, { onSuccess: () => setConfirm(null) })}
            >
              Confirm
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
