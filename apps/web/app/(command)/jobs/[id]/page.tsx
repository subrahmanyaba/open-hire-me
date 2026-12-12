'use client';

import * as React from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { ArrowLeft, Ban, Loader2, Pause, Play, Search, Users } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { WeightsChart } from '@/components/data-viz';
import { MatchesTable } from '@/components/matches-table';
import { EmptyState, ErrorState, LoadingState, PageHeader } from '@/components/states';
import { TraceButton } from '@/components/trace-drawer';
import { isApiStatus } from '@/lib/api';
import { useRole } from '@/components/auth';
import { permissions } from '@/lib/auth';
import { useJob, useMatches, useSetJobStatus } from '@/lib/queries';
import { MATCH_STATES, type Job, type JobState, type MatchState } from '@/lib/types';
import { statusLabel } from '@/lib/status';
import { fmtDateTime, fmtRelative, humanize } from '@/lib/utils';

export default function JobDetailPage() {
  const params = useParams<{ id: string }>();
  const id = params?.id ?? '';
  const job = useJob(id);

  if (job.isLoading) return <LoadingState rows={8} />;
  if (job.error && !job.data) {
    return (
      <>
        <BackLink />
        {isApiStatus(job.error, 404) ? (
          <EmptyState title="Job not found" description="This job does not exist or was removed." />
        ) : (
          <ErrorState error={job.error} onRetry={() => void job.refetch()} />
        )}
      </>
    );
  }
  if (!job.data) return null;
  return <JobDetail job={job.data} />;
}

function BackLink() {
  return (
    <Button variant="ghost" size="sm" asChild className="mb-2 -ml-2">
      <Link href="/jobs">
        <ArrowLeft /> Jobs
      </Link>
    </Button>
  );
}

function JobDetail({ job }: { job: Job }) {
  const decomposing = job.state === 'DRAFT' || !job.criteria;
  const c = job.criteria ?? {};
  // Rubric weights are normalized (sum to 1); `label` and `criterion` are aliases.
  const rubric = job.rubric ?? [];
  const role = useRole();
  // Clients get a read-only view of their own job: no state controls, traces or match list (all staff-only APIs).
  const staff = !!role && permissions.operate(role);

  return (
    <>
      <BackLink />
      <PageHeader
        title={job.title}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <span>{job.client}</span>
            <span aria-hidden>·</span>
            <StatusBadge value={job.state} />
            {job.constraints?.location && <span>· {job.constraints.location}</span>}
            {job.constraints?.remote != null && <span>· {humanize(String(job.constraints.remote))}</span>}
          </span>
        }
        actions={
          staff ? (
            <>
              <TraceButton filter={{ jobId: job.id, label: job.title }} />
              <StateControls job={job} />
            </>
          ) : undefined
        }
      />

      {decomposing && (
        <div className="mb-6 flex items-center gap-3 rounded-lg border border-primary/30 bg-primary/5 p-4 text-sm" role="status">
          <Loader2 className="h-4 w-4 animate-spin text-primary" />
          OnboardingAgent is decomposing the job description — criteria will appear automatically.
        </div>
      )}

      <Tabs defaultValue="criteria">
        <TabsList>
          <TabsTrigger value="criteria">Criteria</TabsTrigger>
          {staff && <TabsTrigger value="matches">Matches</TabsTrigger>}
          <TabsTrigger value="jd">Raw JD</TabsTrigger>
        </TabsList>

        <TabsContent value="criteria" className="space-y-6">
          <div className="grid gap-6 lg:grid-cols-3">
            <Card className="lg:col-span-2">
              <CardHeader>
                <CardTitle>Decomposed criteria</CardTitle>
                {c.summary && <CardDescription>{c.summary}</CardDescription>}
              </CardHeader>
              <CardContent className="space-y-5">
                {decomposing && !job.criteria ? (
                  <LoadingState rows={4} />
                ) : (
                  <>
                    <dl className="grid grid-cols-2 gap-4 text-sm sm:grid-cols-4">
                      <Fact label="Seniority" value={c.seniority ? humanize(c.seniority) : '—'} />
                      <Fact label="Min. experience" value={c.minYearsExperience != null ? `${c.minYearsExperience} yrs` : (job.constraints?.minYears ?? '—')} />
                      <Fact label="Remote policy" value={humanize(c.location?.remotePolicy ?? String(job.constraints?.remote ?? ''))} />
                      <Fact label="Locations" value={c.location?.allowed?.join(', ') || job.constraints?.location || '—'} />
                    </dl>
                    <ChipGroup label="Target titles" items={c.targetTitles} tone="indigo" />
                    <ChipGroup label="Must-have skills" items={c.mustHaveSkills} tone="green" />
                    <ChipGroup label="Nice-to-have skills" items={c.niceToHaveSkills} tone="sky" />
                  </>
                )}
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle>Scoring rubric</CardTitle>
                <CardDescription>Weights used by the MatchingAgent</CardDescription>
              </CardHeader>
              <CardContent>
                {rubric.length ? <WeightsChart items={rubric} /> : decomposing ? <LoadingState rows={4} /> : <p className="text-sm text-muted-foreground">No rubric.</p>}
              </CardContent>
            </Card>
          </div>
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Search className="h-4 w-4" /> Boolean search queries
              </CardTitle>
              <CardDescription>Sent to each RecruitmentSourceAdapter during batch sourcing.</CardDescription>
            </CardHeader>
            <CardContent>
              {job.booleanQueries?.length ? (
                <ul className="space-y-2">
                  {job.booleanQueries.map((q, i) => (
                    <li key={i}>
                      <code className="block overflow-x-auto whitespace-pre-wrap break-words rounded-md border bg-muted/50 px-3 py-2 font-mono text-xs">{q}</code>
                    </li>
                  ))}
                </ul>
              ) : decomposing ? (
                <LoadingState rows={2} />
              ) : (
                <p className="text-sm text-muted-foreground">No queries generated.</p>
              )}
            </CardContent>
          </Card>
          <p className="text-xs text-muted-foreground">
            Created {fmtDateTime(job.createdAt)} · Onboarded {fmtDateTime(job.onboardedAt)} · Last sourced {job.lastSourcedAt ? fmtRelative(job.lastSourcedAt) : 'never'}
          </p>
        </TabsContent>

        {staff && (
          <TabsContent value="matches">
            <JobMatches jobId={job.id} />
          </TabsContent>
        )}

        <TabsContent value="jd">
          <Card>
            <CardContent className="p-5">
              <pre className="whitespace-pre-wrap font-sans text-sm leading-relaxed">{job.rawDescription}</pre>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </>
  );
}

function Fact({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 font-medium">{value}</dd>
    </div>
  );
}

function ChipGroup({ label, items, tone }: { label: string; items?: string[]; tone: 'indigo' | 'green' | 'sky' }) {
  return (
    <div>
      <p className="mb-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
      {items?.length ? (
        <div className="flex flex-wrap gap-1.5">
          {items.map((s) => (
            <Badge key={s} tone={tone} className="text-[13px]">
              {s}
            </Badge>
          ))}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">—</p>
      )}
    </div>
  );
}

function StateControls({ job }: { job: Job }) {
  const mutation = useSetJobStatus(job.id);
  const [confirmClose, setConfirmClose] = React.useState(false);
  const go = (s: JobState) => mutation.mutate(s);
  // The API computes the valid next states from the job state machine.
  const allowed = job.allowedTransitions;
  const can = (s: JobState) => allowed.includes(s);
  const busy = mutation.isPending;
  return (
    <>
      {can('PAUSED') && (
        <Button variant="outline" onClick={() => go('PAUSED')} loading={busy && mutation.variables === 'PAUSED'} disabled={busy}>
          <Pause /> Pause
        </Button>
      )}
      {can('ACTIVE_SOURCING') && (
        <Button onClick={() => go('ACTIVE_SOURCING')} loading={busy && mutation.variables === 'ACTIVE_SOURCING'} disabled={busy}>
          <Play /> {job.state === 'DRAFT' ? 'Activate' : 'Resume'}
        </Button>
      )}
      {can('CLOSED') && (
        <Button variant="destructive" onClick={() => setConfirmClose(true)} disabled={busy}>
          <Ban /> Close
        </Button>
      )}
      <Dialog open={confirmClose} onOpenChange={setConfirmClose}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Close this job?</DialogTitle>
            <DialogDescription>Closed jobs are excluded from batch sourcing. This cannot be undone.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline">Cancel</Button>
            </DialogClose>
            <Button
              variant="destructive"
              loading={busy}
              onClick={() => mutation.mutate('CLOSED', { onSuccess: () => setConfirmClose(false) })}
            >
              Close job
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function JobMatches({ jobId }: { jobId: string }) {
  const [state, setState] = React.useState<MatchState | ''>('');
  const matches = useMatches({ jobId, state: state || undefined });
  return (
    <Card>
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-3 space-y-0">
        <div>
          <CardTitle>Matches for this job</CardTitle>
          <CardDescription>Candidates scored by the MatchingAgent (PII redacted).</CardDescription>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <span className="text-muted-foreground">State</span>
          <select
            value={state}
            onChange={(e) => setState(e.target.value as MatchState | '')}
            className="h-8 rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <option value="">All</option>
            {MATCH_STATES.map((s) => (
              <option key={s} value={s}>
                {statusLabel(s)}
              </option>
            ))}
          </select>
        </label>
      </CardHeader>
      <CardContent className="p-0 pb-2">
        {matches.isLoading ? (
          <div className="p-5 pt-0">
            <LoadingState />
          </div>
        ) : matches.error && !matches.data ? (
          <div className="p-5 pt-0">
            <ErrorState error={matches.error} onRetry={() => void matches.refetch()} />
          </div>
        ) : !matches.data?.length ? (
          <div className="p-5 pt-0">
            <EmptyState icon={Users} title="No matches yet" description="Run batch sourcing — newly discovered profiles are matched against this job automatically." />
          </div>
        ) : (
          <MatchesTable matches={matches.data} />
        )}
      </CardContent>
    </Card>
  );
}
