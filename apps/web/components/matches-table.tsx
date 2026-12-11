'use client';

import Link from 'next/link';
import { Activity } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useTraceDrawer } from '@/components/trace-drawer';
import type { JobMatch } from '@/lib/types';
import { asString, fmtRelative, isRecord, pct100, shortId } from '@/lib/utils';

/**
 * Display label for a match's candidate. Match views are blind by design (the API never returns name or contact
 * details for a JobMatch), so candidates are shown by an alias plus their redacted headline.
 */
export function candidateLabel(m: Pick<JobMatch, 'candidateId' | 'candidate' | 'redactedProfile'>, withHeadline = false): string {
  const fields = m.redactedProfile?.fields;
  const headline = m.candidate?.headline ?? (isRecord(fields) ? asString(fields.headline) : undefined);
  const alias = `Candidate #${shortId(m.candidateId).toUpperCase()}`;
  return withHeadline && headline ? `${alias} · ${headline}` : alias;
}

export function MatchesTable({ matches, showJob = false }: { matches: JobMatch[]; showJob?: boolean }) {
  const { open } = useTraceDrawer();
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Candidate</TableHead>
          {showJob && <TableHead>Job</TableHead>}
          <TableHead>State</TableHead>
          <TableHead>Verdict</TableHead>
          <TableHead className="text-right">Score</TableHead>
          <TableHead className="hidden text-right sm:table-cell">Similarity</TableHead>
          <TableHead className="hidden text-right md:table-cell">Updated</TableHead>
          <TableHead className="text-right">
            <span className="sr-only">Actions</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {matches.map((m) => {
          const score = pct100(m.overallScore);
          return (
            <TableRow key={m.id}>
              <TableCell className="max-w-[16rem]">
                <span className="block truncate font-medium">{candidateLabel(m)}</span>
                {m.candidate?.headline && <span className="block truncate text-xs text-muted-foreground">{m.candidate.headline}</span>}
              </TableCell>
              {showJob && <TableCell className="text-muted-foreground">{m.jobTitle ?? shortId(m.jobId)}</TableCell>}
              <TableCell>
                <StatusBadge value={m.state} />
              </TableCell>
              <TableCell>{m.verdict ? <StatusBadge value={m.verdict} /> : <span className="text-muted-foreground">—</span>}</TableCell>
              <TableCell className="tabular text-right font-medium">{score == null ? '—' : Math.round(score)}</TableCell>
              <TableCell className="tabular hidden text-right text-muted-foreground sm:table-cell">
                {m.vectorSimilarity == null ? '—' : m.vectorSimilarity.toFixed(3)}
              </TableCell>
              <TableCell className="hidden text-right text-muted-foreground md:table-cell">{fmtRelative(m.stateChangedAt ?? m.updatedAt)}</TableCell>
              <TableCell className="text-right">
                <div className="flex justify-end gap-1">
                  {m.state === 'PENDING_HITL_APPROVAL' && (
                    <Button variant="outline" size="sm" asChild>
                      <Link href={`/approvals?match=${m.id}`}>Review</Link>
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => open({ candidateId: m.candidateId, jobId: m.jobId, label: candidateLabel(m) })}
                    aria-label={`View trace for ${candidateLabel(m)}`}
                  >
                    <Activity />
                  </Button>
                </div>
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}
