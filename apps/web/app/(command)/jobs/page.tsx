'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Briefcase, Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { StatusBadge } from '@/components/ui/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { EmptyState, PageHeader, QueryState } from '@/components/states';
import { useJobs } from '@/lib/queries';
import { useRole } from '@/components/auth';
import { permissions } from '@/lib/auth';
import { fmtRelative, humanize } from '@/lib/utils';

export default function JobsPage() {
  const jobs = useJobs(true);
  const router = useRouter();
  const role = useRole();
  const canCreate = !!role && permissions.operate(role);
  return (
    <>
      <PageHeader
        title="Jobs"
        description="Every job the OnboardingAgent has decomposed into searchable criteria."
        actions={
          canCreate ? (
            <Button asChild>
              <Link href="/jobs/new">
                <Plus /> New job
              </Link>
            </Button>
          ) : undefined
        }
      />
      <QueryState query={jobs} rows={5}>
        {(items) =>
          items.length === 0 ? (
            <EmptyState
              icon={Briefcase}
              title="No jobs yet"
              description="Submit a raw job description and the OnboardingAgent will build boolean queries, skills and a scoring rubric."
              action={
                canCreate ? (
                  <Button asChild>
                    <Link href="/jobs/new">
                      <Plus /> Onboard your first job
                    </Link>
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <Card>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Title</TableHead>
                    <TableHead>Client</TableHead>
                    <TableHead>State</TableHead>
                    <TableHead className="hidden md:table-cell">Location</TableHead>
                    <TableHead className="hidden md:table-cell">Must-have skills</TableHead>
                    <TableHead className="text-right">Created</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {items.map((j) => (
                    <TableRow key={j.id} className="cursor-pointer" onClick={() => router.push(`/jobs/${j.id}`)}>
                      <TableCell>
                        <Link href={`/jobs/${j.id}`} className="font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                          {j.title}
                        </Link>
                      </TableCell>
                      <TableCell className="text-muted-foreground">{j.client}</TableCell>
                      <TableCell>
                        <StatusBadge value={j.state} />
                      </TableCell>
                      <TableCell className="hidden text-muted-foreground md:table-cell">
                        {j.constraints?.location ?? '—'}
                        {j.constraints?.remote != null && <span className="text-xs"> · {humanize(String(j.constraints.remote))}</span>}
                      </TableCell>
                      <TableCell className="hidden max-w-xs truncate text-muted-foreground md:table-cell">
                        {j.criteria?.mustHaveSkills?.slice(0, 4).join(', ') || <span className="italic">pending decomposition</span>}
                      </TableCell>
                      <TableCell className="text-right text-muted-foreground">{fmtRelative(j.createdAt)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Card>
          )
        }
      </QueryState>
    </>
  );
}
