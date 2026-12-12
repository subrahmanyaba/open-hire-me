'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { FileBarChart, ShieldCheck } from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { EmptyState, PageHeader, QueryState } from '@/components/states';
import { useRole } from '@/components/auth';
import { permissions } from '@/lib/auth';
import { useHitlSettings, useJobs, useReports, useSetHitl } from '@/lib/queries';
import { fmtRelative, pct100, shortId } from '@/lib/utils';

export default function ReportsPage() {
  const reports = useReports();
  const jobs = useJobs();
  const router = useRouter();
  const role = useRole();
  const jobTitle = (id: string) => jobs.data?.find((j) => j.id === id)?.title ?? `…${shortId(id)}`;

  return (
    <>
      <PageHeader
        title={role === 'client' ? 'Candidate reports' : 'Client Feedback Reports'}
        description={
          role === 'client'
            ? 'Briefs on interviewed candidates for your open roles. Record your hiring decision on each one.'
            : 'Executive briefs synthesized by the ClientFeedbackAgent after each scored interview.'
        }
      />
      {role && permissions.operate(role) && <HitlGateCard canEdit={permissions.manageSettings(role)} />}
      <QueryState query={reports} rows={5}>
        {(items) =>
          items.length === 0 ? (
            <EmptyState icon={FileBarChart} title="No reports yet" description="Reports are generated automatically when the LiveInterviewAgent finishes scoring an interview." />
          ) : (
            <Card>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Candidate</TableHead>
                    <TableHead>Job</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Recommendation</TableHead>
                    <TableHead className="text-right">Caliber</TableHead>
                    <TableHead className="hidden text-right sm:table-cell">Match</TableHead>
                    <TableHead>Decision</TableHead>
                    <TableHead className="hidden text-right md:table-cell">Created</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {items.map((r) => {
                    const cal = pct100(r.caliberScore);
                    const mat = pct100(r.matchScore);
                    return (
                      <TableRow key={r.id} className="cursor-pointer" onClick={() => router.push(`/reports/${r.id}`)}>
                        <TableCell>
                          <Link href={`/reports/${r.id}`} className="font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                            {r.candidateFirstName ?? `Candidate #${shortId(r.candidateId).toUpperCase()}`}
                          </Link>
                          {r.headline && <span className="block max-w-[22rem] truncate text-xs text-muted-foreground">{r.headline}</span>}
                        </TableCell>
                        <TableCell className="text-muted-foreground">{r.jobTitle ?? jobTitle(r.jobId)}</TableCell>
                        <TableCell>
                          <StatusBadge value={r.status} />
                        </TableCell>
                        <TableCell>{r.recommendation ? <StatusBadge value={r.recommendation} /> : '—'}</TableCell>
                        <TableCell className="tabular text-right font-semibold">{cal == null ? '—' : Math.round(cal)}</TableCell>
                        <TableCell className="tabular hidden text-right sm:table-cell">{mat == null ? '—' : Math.round(mat)}</TableCell>
                        <TableCell>{r.decision ? <StatusBadge value={r.decision} /> : <span className="text-muted-foreground">—</span>}</TableCell>
                        <TableCell className="hidden text-right text-muted-foreground md:table-cell">{fmtRelative(r.createdAt)}</TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </Card>
          )
        }
      </QueryState>
    </>
  );
}

/** Admins can toggle gate 2; recruiters see its current state read-only. Clients never see it. */
function HitlGateCard({ canEdit }: { canEdit: boolean }) {
  const settings = useHitlSettings();
  const set = useSetHitl();
  const enabled = settings.data?.gate2Enabled ?? false;
  return (
    <Card className="mb-6">
      <CardContent className="flex flex-col gap-4 p-5 sm:flex-row sm:items-center">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
          <ShieldCheck className="h-5 w-5" />
        </div>
        <div className="flex-1">
          <Label htmlFor="hitl-gate2" className="text-base font-semibold">
            HITL Gate 2 — recruiter sign-off
          </Label>
          <p className="mt-1 text-sm text-muted-foreground">
            {enabled
              ? 'On: every client brief waits in Pending sign-off until a recruiter approves it.'
              : 'Off: briefs are delivered to the client portal as soon as they are generated.'}
          </p>
          {settings.error ? <p className="mt-1 text-xs text-destructive">Could not load setting.</p> : null}
          {!canEdit && <p className="mt-1 text-xs text-muted-foreground">Only an admin can change this setting.</p>}
        </div>
        {settings.isLoading ? (
          <Skeleton className="h-5 w-9 rounded-full" />
        ) : canEdit ? (
          <Switch id="hitl-gate2" checked={enabled} disabled={set.isPending || !!settings.error} onCheckedChange={(v) => set.mutate(v)} />
        ) : (
          <Badge tone={enabled ? 'green' : 'slate'}>{enabled ? 'On' : 'Off'}</Badge>
        )}
      </CardContent>
    </Card>
  );
}
