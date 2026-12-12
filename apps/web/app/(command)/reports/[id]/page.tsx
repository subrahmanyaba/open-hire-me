'use client';

import * as React from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { AlertTriangle, ArrowLeft, BadgeCheck, Link2Off, UserX, CheckCircle2, History, MessageSquareQuote, Sparkles, ThumbsDown, ThumbsUp, TrendingUp } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ScoreBar, ScoreGauge } from '@/components/data-viz';
import { EmptyState, ErrorState, LoadingState, PageHeader } from '@/components/states';
import { TraceButton } from '@/components/trace-drawer';
import { isApiStatus } from '@/lib/api';
import { useRole } from '@/components/auth';
import { permissions } from '@/lib/auth';
import { useDecision, useEraseCandidate, useInterviewScore, useReport, useRevokeInterviewLink, useSignoff } from '@/lib/queries';
import type { AuditTrailEntry, ClientReportDetail, HiringDecision } from '@/lib/types';
import { fmtDateTime, humanize, pct100, shortId } from '@/lib/utils';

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

function ReportDetail({ r }: { r: ClientReportDetail }) {
  const brief = r.brief;
  const role = useRole();
  const staff = !!role && permissions.operate(role);
  // The raw interview score (red flags) is a staff-only endpoint; clients see the brief only.
  const score = useInterviewScore(r.sessionId, staff);
  const dimensions = brief?.interviewAssessment?.dimensions ?? [];
  const caliber = r.caliberScore ?? brief?.interviewAssessment?.caliberScore ?? null;
  const strengths = brief?.topStrengths ?? [];
  const risks = brief?.risks ?? [];
  const redFlags = score.data?.redFlags ?? [];
  const highlights = brief?.transcriptHighlights ?? [];
  const recommendation = brief?.recommendation;
  const name = r.candidateFirstName ?? `Candidate #${shortId(r.candidateId).toUpperCase()}`;

  return (
    <>
      <PageHeader
        title={brief?.headline ?? r.headline ?? name}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <span>
              {name}
              {r.jobTitle ? ` · ${r.jobTitle}` : ''}
              {r.client ? ` @ ${r.client}` : ''}
            </span>
            <StatusBadge value={r.status} />
            {r.matchState && <StatusBadge value={r.matchState} />}
            {r.decision && <StatusBadge value={r.decision} />}
          </span>
        }
        actions={
          <>
            {staff && <TraceButton filter={{ matchId: r.matchId, label: name }} />}
            <ReportActions r={r} />
          </>
        }
      />

      {brief?.executiveSummary && (
        <Card className="mb-6">
          <CardContent className="p-5 text-sm leading-relaxed">{brief.executiveSummary}</CardContent>
        </Card>
      )}

      <div className="grid gap-6 lg:grid-cols-3">
        <Card>
          <CardHeader>
            <CardTitle>Candidate Caliber Score</CardTitle>
            <CardDescription>Calibrated from the AI chat interview (0-100)</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <ScoreGauge value={caliber} label="Caliber" />
            <div className="grid grid-cols-2 gap-3 text-center text-sm">
              <div className="rounded-md bg-muted/50 p-2">
                <p className="text-xs text-muted-foreground">Blind match score</p>
                <p className="tabular text-lg font-semibold">{r.matchScore == null ? '—' : Math.round(r.matchScore)}</p>
              </div>
              <div className="rounded-md bg-muted/50 p-2">
                <p className="text-xs text-muted-foreground">Recommendation</p>
                <div className="mt-1">{r.recommendation ? <StatusBadge value={r.recommendation} /> : '—'}</div>
              </div>
            </div>
            {recommendation?.rationale && <p className="text-xs leading-relaxed text-muted-foreground">{recommendation.rationale}</p>}
          </CardContent>
        </Card>

        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <TrendingUp className="h-4 w-4" /> Dimension scores
            </CardTitle>
            {brief?.interviewAssessment?.summary && <CardDescription className="leading-relaxed">{brief.interviewAssessment.summary}</CardDescription>}
          </CardHeader>
          <CardContent className="space-y-4">
            {dimensions.length > 0 ? (
              dimensions.map((d) => <ScoreBar key={d.key} label={d.label} value={pct100(d.score)} />)
            ) : (
              <p className="text-sm text-muted-foreground">No dimension breakdown available.</p>
            )}
            {brief?.matchAssessment?.note && <p className="border-t pt-3 text-xs text-muted-foreground">{brief.matchAssessment.note}</p>}
          </CardContent>
        </Card>
      </div>

      <div className="mt-6 grid gap-6 md:grid-cols-2">
        <ListCard title="Top strengths" icon={CheckCircle2} items={strengths} tone="text-emerald-500" empty="No strengths recorded." />
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-red-500" /> Risks &amp; red flags
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {risks.length === 0 && redFlags.length === 0 && <p className="text-sm text-muted-foreground">No risks raised.</p>}
            {risks.map((k, i) => (
              <div key={i} className="text-sm">
                <div className="flex items-center gap-2">
                  <Badge tone={k.severity === 'HIGH' ? 'red' : k.severity === 'MEDIUM' ? 'amber' : 'slate'}>{humanize(k.severity)}</Badge>
                  <span className="font-medium">{k.risk}</span>
                </div>
                {k.mitigation && <p className="mt-0.5 text-xs text-muted-foreground">Mitigation: {k.mitigation}</p>}
              </div>
            ))}
            {redFlags.length > 0 && (
              <ul className="space-y-1.5 border-t pt-3">
                {redFlags.map((f, i) => (
                  <li key={i} className="flex gap-2 text-sm">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-500" />
                    <span>{f}</span>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <MessageSquareQuote className="h-4 w-4" /> Transcript highlights
            </CardTitle>
            <CardDescription>Verbatim quotes, verified against the interview transcript</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {highlights.length === 0 && <p className="text-sm text-muted-foreground">No highlights.</p>}
            {highlights.map((h, i) => (
              <blockquote key={i} className="rounded-md border-l-4 border-primary/50 bg-muted/40 p-3 text-sm">
                “{h.quote}”
                <footer className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <Badge tone="indigo">{h.dimension}</Badge>
                  {h.turn != null && <span>turn {h.turn}</span>}
                  {h.verified && (
                    <span className="flex items-center gap-1">
                      <Sparkles className="h-3 w-3" /> verified
                    </span>
                  )}
                </footer>
                {h.whyItMatters && <p className="mt-1 text-xs">{h.whyItMatters}</p>}
              </blockquote>
            ))}
          </CardContent>
        </Card>
        <AuditTrail entries={r.auditTrail ?? []} />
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

const TRAIL_TONE: Record<AuditTrailEntry['kind'], 'indigo' | 'amber' | 'slate'> = { AGENT_RUN: 'indigo', HITL_DECISION: 'amber', AUDIT: 'slate' };

/** `report.auditTrail` (agent runs + HITL decisions + state changes) - the API returns it oldest first. */
function AuditTrail({ entries }: { entries: AuditTrailEntry[] }) {
  const newestFirst = React.useMemo(() => [...entries].reverse(), [entries]);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <History className="h-4 w-4" /> Audit trail
        </CardTitle>
        <CardDescription>Agent runs, HITL decisions and state changes for this candidate, newest first</CardDescription>
      </CardHeader>
      <CardContent>
        {newestFirst.length === 0 ? (
          <p className="text-sm text-muted-foreground">No audit entries yet.</p>
        ) : (
          <ol className="relative max-h-[32rem] space-y-4 overflow-auto border-l pl-5">
            {newestFirst.map((e) => (
              <li key={`${e.kind}-${e.refId}`} className="relative">
                <span className="absolute -left-[1.6rem] top-1 h-2.5 w-2.5 rounded-full border-2 border-background bg-primary" aria-hidden />
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={TRAIL_TONE[e.kind]} className="text-[10px]">
                    {humanize(e.kind)}
                  </Badge>
                  <p className="text-sm font-medium">{humanize(e.action)}</p>
                </div>
                <p className="text-xs text-muted-foreground">
                  {e.actor} · {e.detail} · {fmtDateTime(e.at)}
                </p>
              </li>
            ))}
          </ol>
        )}
      </CardContent>
    </Card>
  );
}

function ReportActions({ r }: { r: ClientReportDetail }) {
  const signoff = useSignoff();
  const decision = useDecision();
  const [confirm, setConfirm] = React.useState<HiringDecision | null>(null);
  const role = useRole();
  const canSignoff = !!role && permissions.operate(role);
  const canDecide = !!role && permissions.recordDecision(role);
  const isAdmin = role === 'admin';
  const revoke = useRevokeInterviewLink();
  const erase = useEraseCandidate();
  const [confirmErase, setConfirmErase] = React.useState(false);

  return (
    <>
      {r.status === 'PENDING_SIGNOFF' && canSignoff && (
        <Button onClick={() => signoff.mutate({ matchId: r.matchId, reportId: r.id })} loading={signoff.isPending}>
          <BadgeCheck /> Sign off &amp; deliver
        </Button>
      )}
      {r.status === 'DELIVERED' && !r.decision && canDecide && (
        <>
          <Button variant="success" onClick={() => setConfirm('HIRED')} disabled={decision.isPending}>
            <ThumbsUp /> Hired
          </Button>
          <Button variant="destructive" onClick={() => setConfirm('REJECTED')} disabled={decision.isPending}>
            <ThumbsDown /> Rejected
          </Button>
        </>
      )}
      {canSignoff && r.sessionId && (
        <Button variant="outline" onClick={() => r.sessionId && revoke.mutate(r.sessionId)} loading={revoke.isPending} title="Make the candidate's interview link stop working">
          {!revoke.isPending && <Link2Off />} Revoke interview link
        </Button>
      )}
      {isAdmin && (
        <Button variant="outline" onClick={() => setConfirmErase(true)} disabled={erase.isPending}>
          <UserX /> Erase candidate data
        </Button>
      )}
      <Dialog open={confirmErase} onOpenChange={setConfirmErase}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Erase this candidate&apos;s personal data?</DialogTitle>
            <DialogDescription>
              Name, contact details, e-mails, interview transcript and the report&apos;s candidate section are anonymised everywhere. Scores and the
              audit trail are kept with a tombstone. This cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline">Cancel</Button>
            </DialogClose>
            <Button variant="destructive" loading={erase.isPending} onClick={() => erase.mutate(r.candidateId, { onSuccess: () => setConfirmErase(false) })}>
              Erase
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {r.signedOffBy && (
        <span className="text-xs text-muted-foreground">
          Signed off by {r.signedOffBy} {r.signedOffAt ? `· ${fmtDateTime(r.signedOffAt)}` : ''}
        </span>
      )}
      <Dialog open={confirm !== null} onOpenChange={(o) => !o && setConfirm(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Record {role === 'client' ? 'your' : 'client'} decision: {confirm === 'HIRED' ? 'Hired' : 'Rejected'}?</DialogTitle>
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
