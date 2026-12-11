'use client';

import Link from 'next/link';
import { Activity, ArrowRight, Briefcase, ClipboardCheck, Cpu, Layers, Plus, Radar, Users } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { StatusBadge } from '@/components/ui/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { StatCard } from '@/components/data-viz';
import { EmptyState, ErrorState, LoadingState, PageHeader } from '@/components/states';
import { useTraceDrawer } from '@/components/trace-drawer';
import { useAgentRuns, useRunBatch, useSummary } from '@/lib/queries';
import { JOB_STATES, MATCH_STATES, type MatchState } from '@/lib/types';
import { statusLabel, toneFill, toneFor } from '@/lib/status';
import { cn, fmtDuration, fmtRelative } from '@/lib/utils';

const FUNNEL: MatchState[] = MATCH_STATES.filter((s) => s !== 'REJECTED');

export default function DashboardPage() {
  const summary = useSummary();
  const runs = useAgentRuns({}, true, 8);
  const runBatch = useRunBatch();
  const { open } = useTraceDrawer();

  const matches = summary.data?.matches ?? {};
  const jobs = summary.data?.jobs ?? {};
  const maxFunnel = Math.max(1, ...FUNNEL.map((s) => matches[s] ?? 0));
  const pending = matches.PENDING_HITL_APPROVAL ?? 0;

  return (
    <>
      <PageHeader
        title="Pipeline overview"
        description="Live view of every job and candidate moving through the 6-agent pipeline."
        actions={
          <>
            <Button variant="outline" asChild>
              <Link href="/jobs/new">
                <Plus /> New job
              </Link>
            </Button>
            <Button onClick={() => runBatch.mutate(undefined)} loading={runBatch.isPending}>
              <Radar /> Run Batch Sourcing Now
            </Button>
          </>
        }
      />

      {summary.error && !summary.data ? (
        <ErrorState error={summary.error} onRetry={() => void summary.refetch()} className="mb-6" />
      ) : (
        <div className="mb-6 grid grid-cols-2 gap-3 md:grid-cols-4">
          <StatCard label="Jobs" icon={Briefcase} value={summary.data?.totals?.jobs ?? sum(jobs)} hint={`${jobs.ACTIVE_SOURCING ?? 0} actively sourcing`} />
          <StatCard label="Sourced profiles" icon={Users} value={summary.data?.totals?.sourcedCandidates ?? '—'} hint={`${summary.data?.totals?.sourcingBatches ?? 0} batches`} />
          <StatCard label="Matches" icon={Layers} value={summary.data?.totals?.matches ?? sum(matches)} hint={`${matches.HIRED ?? 0} hired · ${matches.REJECTED ?? 0} rejected`} />
          <StatCard label="Agent runs" icon={Cpu} value={summary.data?.totals?.agentRuns ?? '—'} hint="all features" />
        </div>
      )}

      {pending > 0 && (
        <Link
          href="/approvals"
          className="mb-6 flex items-center gap-3 rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-sm transition-colors hover:bg-amber-500/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ClipboardCheck className="h-5 w-5 text-amber-600 dark:text-amber-400" />
          <span className="flex-1">
            <strong>{pending}</strong> candidate{pending === 1 ? '' : 's'} waiting for HITL approval before outreach.
          </span>
          <ArrowRight className="h-4 w-4" />
        </Link>
      )}

      <div className="grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>Candidate funnel</CardTitle>
            <CardDescription>Matches per state</CardDescription>
          </CardHeader>
          <CardContent>
            {summary.isLoading ? (
              <LoadingState rows={6} />
            ) : (
              <ol className="space-y-2">
                {FUNNEL.map((s) => {
                  const n = matches[s] ?? 0;
                  return (
                    <li key={s} className="grid grid-cols-[9rem_1fr_2.5rem] items-center gap-3 text-sm sm:grid-cols-[11rem_1fr_3rem]">
                      <span className="truncate text-muted-foreground">{statusLabel(s)}</span>
                      <div className="h-6 overflow-hidden rounded bg-muted/60">
                        <div
                          className={cn('h-full rounded transition-all duration-500', toneFill[toneFor(s)])}
                          style={{ width: `${n === 0 ? 0 : Math.max(3, (n / maxFunnel) * 100)}%` }}
                        />
                      </div>
                      <span className="tabular text-right font-medium">{n}</span>
                    </li>
                  );
                })}
                <li className="grid grid-cols-[9rem_1fr_2.5rem] items-center gap-3 border-t pt-2 text-sm sm:grid-cols-[11rem_1fr_3rem]">
                  <span className="text-muted-foreground">Rejected (any stage)</span>
                  <div />
                  <span className="tabular text-right font-medium text-red-600 dark:text-red-400">{matches.REJECTED ?? 0}</span>
                </li>
              </ol>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Jobs by state</CardTitle>
            <CardDescription>DRAFT → ACTIVE_SOURCING ⇄ PAUSED → CLOSED</CardDescription>
          </CardHeader>
          <CardContent>
            {summary.isLoading ? (
              <LoadingState rows={4} />
            ) : (
              <ul className="space-y-3">
                {JOB_STATES.map((s) => (
                  <li key={s} className="flex items-center justify-between">
                    <StatusBadge value={s} />
                    <span className="tabular text-lg font-semibold">{jobs[s] ?? 0}</span>
                  </li>
                ))}
              </ul>
            )}
            <Button variant="ghost" size="sm" className="mt-4 w-full" asChild>
              <Link href="/jobs">
                View all jobs <ArrowRight />
              </Link>
            </Button>
          </CardContent>
        </Card>
      </div>

      <Card className="mt-6">
        <CardHeader className="flex-row items-center justify-between space-y-0">
          <div>
            <CardTitle>Recent agent runs</CardTitle>
            <CardDescription>Latest executions across all features</CardDescription>
          </div>
          <Button variant="outline" size="sm" onClick={() => open()}>
            <Activity /> Open trace
          </Button>
        </CardHeader>
        <CardContent className="p-0 pb-2">
          {runs.isLoading ? (
            <div className="p-5 pt-0">
              <LoadingState rows={4} />
            </div>
          ) : runs.error && !runs.data ? (
            <div className="p-5 pt-0">
              <ErrorState error={runs.error} onRetry={() => void runs.refetch()} />
            </div>
          ) : !runs.data?.length ? (
            <div className="p-5 pt-0">
              <EmptyState icon={Cpu} title="No agent runs yet" description="Onboard a job or run batch sourcing to see agents at work." />
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Agent</TableHead>
                  <TableHead>Feature</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Tokens</TableHead>
                  <TableHead className="text-right">Latency</TableHead>
                  <TableHead className="text-right">When</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {runs.data.map((r) => (
                  <TableRow
                    key={r.id}
                    className="cursor-pointer"
                    tabIndex={0}
                    onClick={() => open({ jobId: r.jobId ?? undefined, batchId: r.jobId ? undefined : (r.batchId ?? undefined) })}
                    onKeyDown={(e) => e.key === 'Enter' && open({ jobId: r.jobId ?? undefined })}
                  >
                    <TableCell className="font-medium">{r.agentName}</TableCell>
                    <TableCell className="text-muted-foreground">{r.featureName}</TableCell>
                    <TableCell>
                      <StatusBadge value={r.status} />
                    </TableCell>
                    <TableCell className="tabular text-right">{(r.tokensUsed ?? 0).toLocaleString()}</TableCell>
                    <TableCell className="tabular text-right">{fmtDuration(r.latencyMs)}</TableCell>
                    <TableCell className="text-right text-muted-foreground">{fmtRelative(r.createdAt)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </>
  );
}

function sum(rec: Partial<Record<string, number>>): number {
  return Object.values(rec).reduce<number>((s, n) => s + (n ?? 0), 0);
}
