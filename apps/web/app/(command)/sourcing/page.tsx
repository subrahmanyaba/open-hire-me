'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Clock, Radar, Timer, Zap } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { StatusBadge } from '@/components/ui/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { EmptyState, PageHeader, QueryState } from '@/components/states';
import { useBatches, useJobs, useRunBatch } from '@/lib/queries';
import { durationBetween, fmtDateTime, fmtDuration, fmtRelative, shortId } from '@/lib/utils';

export default function SourcingPage() {
  const batches = useBatches();
  const jobs = useJobs();
  const run = useRunBatch();
  const router = useRouter();
  const activeJobs = jobs.data?.filter((j) => j.state === 'ACTIVE_SOURCING').length;
  const running = batches.data?.some((b) => b.status === 'RUNNING' || b.status === 'PENDING');

  return (
    <>
      <PageHeader title="Batch Sourcing" description="ScreeningSourcingAgent runs in bulk for every active job — on a cron schedule, on a batch threshold, or on demand." />

      <Card className="mb-6 overflow-hidden border-primary/30">
        <div className="flex flex-col gap-5 bg-gradient-to-r from-primary/10 via-primary/5 to-transparent p-6 md:flex-row md:items-center">
          <div className="flex-1 space-y-2">
            <h2 className="flex items-center gap-2 text-lg font-semibold">
              <Radar className="h-5 w-5 text-primary" /> Trigger a sourcing batch
            </h2>
            <p className="text-sm text-muted-foreground">
              Queries LinkedIn / GitHub / Open-Web adapters for{' '}
              <strong className="text-foreground">{activeJobs ?? '…'} active job{activeJobs === 1 ? '' : 's'}</strong>, stages new profiles in{' '}
              <code className="rounded bg-muted px-1 text-xs">sourced_candidates</code>, then hands them to the MatchingAgent.
            </p>
            <div className="flex flex-wrap gap-4 text-xs text-muted-foreground">
              <span className="flex items-center gap-1">
                <Clock className="h-3.5 w-3.5" /> Cron: every 5 min
              </span>
              <span className="flex items-center gap-1">
                <Zap className="h-3.5 w-3.5" /> Threshold: 3 newly onboarded jobs
              </span>
            </div>
          </div>
          <Button size="lg" className="h-14 px-8 text-base shadow-md" onClick={() => run.mutate(undefined)} loading={run.isPending}>
            {!run.isPending && <Radar />} Run Batch Sourcing Now
          </Button>
        </div>
        {running && (
          <p className="flex items-center gap-2 border-t bg-blue-500/5 px-6 py-2 text-xs text-blue-700 dark:text-blue-300" role="status">
            <span className="h-2 w-2 animate-pulse rounded-full bg-blue-500" /> A batch is in progress — this table refreshes every 2s.
          </p>
        )}
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Batches</CardTitle>
          <CardDescription>Most recent first</CardDescription>
        </CardHeader>
        <CardContent className="p-0 pb-2">
          <div className="px-5 empty:hidden">
            {batches.isLoading || (batches.error && !batches.data) ? (
              <QueryState query={batches}>{() => null}</QueryState>
            ) : null}
          </div>
          {batches.data && batches.data.length === 0 && (
            <div className="px-5 pb-3">
              <EmptyState icon={Radar} title="No batches yet" description="Click “Run Batch Sourcing Now” to start the first batch." />
            </div>
          )}
          {batches.data && batches.data.length > 0 && (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Batch</TableHead>
                  <TableHead>Trigger</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Jobs</TableHead>
                  <TableHead className="text-right">Found</TableHead>
                  <TableHead className="text-right">New</TableHead>
                  <TableHead className="hidden text-right sm:table-cell">Dupes</TableHead>
                  <TableHead className="hidden md:table-cell">Started</TableHead>
                  <TableHead className="text-right">
                    <Timer className="ml-auto h-3.5 w-3.5" aria-label="Duration" />
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {batches.data.map((b) => (
                  <TableRow key={b.id} className="cursor-pointer" onClick={() => router.push(`/sourcing/${b.id}`)}>
                    <TableCell>
                      <Link href={`/sourcing/${b.id}`} className="font-mono text-xs font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                        …{shortId(b.id)}
                      </Link>
                    </TableCell>
                    <TableCell>
                      <StatusBadge value={b.trigger} />
                    </TableCell>
                    <TableCell>
                      <StatusBadge value={b.status} />
                    </TableCell>
                    <TableCell className="tabular text-right">{b.jobsProcessed ?? b.jobIds?.length ?? 0}</TableCell>
                    <TableCell className="tabular text-right">{b.candidatesFound ?? 0}</TableCell>
                    <TableCell className="tabular text-right font-medium text-emerald-600 dark:text-emerald-400">{b.candidatesNew ?? 0}</TableCell>
                    <TableCell className="tabular hidden text-right text-muted-foreground sm:table-cell">{b.candidatesDuplicate ?? 0}</TableCell>
                    <TableCell className="hidden text-muted-foreground md:table-cell" title={fmtDateTime(b.startedAt ?? b.createdAt)}>
                      {fmtRelative(b.startedAt ?? b.createdAt)}
                    </TableCell>
                    <TableCell className="tabular text-right text-muted-foreground">
                      {b.status === 'RUNNING' ? 'running…' : fmtDuration(durationBetween(b.startedAt, b.completedAt))}
                    </TableCell>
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
