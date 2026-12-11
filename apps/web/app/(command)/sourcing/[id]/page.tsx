'use client';

import * as React from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { AlertTriangle, ArrowLeft, ExternalLink, Users } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { StatCard } from '@/components/data-viz';
import { JsonView } from '@/components/json-view';
import { EmptyState, ErrorState, LoadingState, PageHeader } from '@/components/states';
import { TraceButton } from '@/components/trace-drawer';
import { isApiStatus } from '@/lib/api';
import { useBatch, useJobs, useSourcedCandidates } from '@/lib/queries';
import type { SourcedCandidate } from '@/lib/types';
import { durationBetween, fmtDateTime, fmtDuration, shortId } from '@/lib/utils';

export default function BatchDetailPage() {
  const params = useParams<{ id: string }>();
  const id = params?.id ?? '';
  const batch = useBatch(id);
  const candidatesQuery = useSourcedCandidates(id);
  const jobs = useJobs();
  const jobTitle = (jid: string) => jobs.data?.find((j) => j.id === jid)?.title ?? `…${shortId(jid)}`;

  const back = (
    <Button variant="ghost" size="sm" asChild className="mb-2 -ml-2">
      <Link href="/sourcing">
        <ArrowLeft /> Batch Sourcing
      </Link>
    </Button>
  );

  if (batch.isLoading) return <LoadingState rows={8} />;
  if (batch.error && !batch.data) {
    return (
      <>
        {back}
        {isApiStatus(batch.error, 404) ? <EmptyState title="Batch not found" /> : <ErrorState error={batch.error} onRetry={() => void batch.refetch()} />}
      </>
    );
  }
  const b = batch.data;
  if (!b) return null;
  const candidates: SourcedCandidate[] = b.candidates?.length ? b.candidates : (candidatesQuery.data ?? []);

  return (
    <>
      {back}
      <PageHeader
        title={`Batch …${shortId(b.id)}`}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <StatusBadge value={b.trigger} /> <StatusBadge value={b.status} />
            <span>
              started {fmtDateTime(b.startedAt ?? b.createdAt)}
              {b.requestedBy ? ` by ${b.requestedBy}` : ''}
            </span>
          </span>
        }
        actions={<TraceButton filter={{ batchId: b.id, label: `Batch …${shortId(b.id)}` }} />}
      />

      {b.error && (
        <div role="alert" className="mb-6 flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> {b.error}
        </div>
      )}

      <div className="mb-6 grid grid-cols-2 gap-3 md:grid-cols-5">
        <StatCard label="Jobs processed" value={b.jobsProcessed ?? b.jobIds?.length ?? 0} />
        <StatCard label="Found" value={b.candidatesFound ?? 0} />
        <StatCard label="New" value={b.candidatesNew ?? 0} />
        <StatCard label="Duplicates" value={b.candidatesDuplicate ?? 0} />
        <StatCard label="Duration" value={b.status === 'RUNNING' ? '…' : fmtDuration(durationBetween(b.startedAt, b.completedAt))} />
      </div>

      {b.jobIds?.length > 0 && (
        <div className="mb-6 flex flex-wrap items-center gap-2 text-sm">
          <span className="text-muted-foreground">Jobs in batch:</span>
          {b.jobIds.map((jid) => (
            <Link key={jid} href={`/jobs/${jid}`} className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              <Badge tone="indigo" className="hover:underline">
                {jobTitle(jid)}
              </Badge>
            </Link>
          ))}
        </div>
      )}

      <Card className="mb-6">
        <CardHeader>
          <CardTitle>Sourced candidates</CardTitle>
          <CardDescription>Raw profiles staged in sourced_candidates, with provenance metadata.</CardDescription>
        </CardHeader>
        <CardContent className="p-0 pb-2">
          {candidatesQuery.isLoading && !b.candidates ? (
            <div className="p-5 pt-0">
              <LoadingState />
            </div>
          ) : candidatesQuery.error && !candidates.length ? (
            <div className="p-5 pt-0">
              <ErrorState error={candidatesQuery.error} onRetry={() => void candidatesQuery.refetch()} />
            </div>
          ) : candidates.length === 0 ? (
            <div className="p-5 pt-0">
              <EmptyState icon={Users} title={b.status === 'RUNNING' || b.status === 'PENDING' ? 'Sourcing in progress…' : 'No new candidates in this batch'} />
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Candidate</TableHead>
                  <TableHead>Source</TableHead>
                  <TableHead className="hidden md:table-cell">Skills</TableHead>
                  <TableHead className="text-right">Yrs</TableHead>
                  <TableHead>Provenance</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {candidates.map((c) => (
                  <CandidateRow key={c.id} c={c} jobTitle={jobTitle} />
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {b.stats != null && (
        <Card>
          <CardHeader>
            <CardTitle>Batch stats</CardTitle>
            <CardDescription>Per-adapter / per-job query log</CardDescription>
          </CardHeader>
          <CardContent>
            <JsonView value={b.stats} />
          </CardContent>
        </Card>
      )}
    </>
  );
}

function CandidateRow({ c, jobTitle }: { c: SourcedCandidate; jobTitle: (id: string) => string }) {
  const p = c.provenance ?? {};
  const url = p.sourceUrl ?? c.profileUrl;
  return (
    <TableRow>
      <TableCell className="max-w-[16rem]">
        <span className="block truncate font-medium">{c.fullName}</span>
        <span className="block truncate text-xs text-muted-foreground">
          {c.headline ?? '—'}
          {c.location ? ` · ${c.location}` : ''}
        </span>
      </TableCell>
      <TableCell>
        <Badge tone="slate">{c.source}</Badge>
      </TableCell>
      <TableCell className="hidden max-w-xs md:table-cell">
        <div className="flex flex-wrap gap-1">
          {c.skills?.slice(0, 5).map((s) => (
            <Badge key={s} tone="neutral" className="text-[11px]">
              {s}
            </Badge>
          ))}
          {(c.skills?.length ?? 0) > 5 && <span className="text-xs text-muted-foreground">+{c.skills.length - 5}</span>}
        </div>
      </TableCell>
      <TableCell className="tabular text-right">{c.yearsExperience ?? '—'}</TableCell>
      <TableCell className="max-w-[18rem] text-xs text-muted-foreground">
        <div className="space-y-0.5">
          <div>
            <span className="font-medium text-foreground">{p.adapter ?? c.source}</span>
            {p.confidence != null && <span> · conf {(p.confidence * 100).toFixed(0)}%</span> /* provenance confidence is 0..1 */}
            {c.jobId && <span> · via {jobTitle(c.jobId)}</span>}
          </div>
          {p.query && (
            <code className="block truncate font-mono text-[11px]" title={p.query}>
              {p.query}
            </code>
          )}
          {url && (
            <a href={url} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 text-primary hover:underline">
              profile <ExternalLink className="h-3 w-3" />
            </a>
          )}
        </div>
      </TableCell>
    </TableRow>
  );
}
