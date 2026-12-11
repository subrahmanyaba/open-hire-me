'use client';

import * as React from 'react';
import { Activity, AlertCircle, ChevronRight, Clock, Coins, Cpu, Filter, Radio, X } from 'lucide-react';
import { Button, type ButtonProps } from '@/components/ui/button';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { JsonView } from '@/components/json-view';
import { EmptyState, ErrorState, LoadingState } from '@/components/states';
import { useAgentRuns } from '@/lib/queries';
import type { AgentRun, TraceFilter } from '@/lib/types';
import { asArray, cn, fmtDateTime, fmtDuration, fmtRelative, shortId } from '@/lib/utils';

interface TraceCtx {
  open: (filter?: TraceFilter) => void;
}

const TraceContext = React.createContext<TraceCtx>({ open: () => {} });
export const useTraceDrawer = () => React.useContext(TraceContext);

export function TraceDrawerProvider({ children }: { children: React.ReactNode }) {
  const [isOpen, setOpen] = React.useState(false);
  const [filter, setFilter] = React.useState<TraceFilter>({});
  const open = React.useCallback((f?: TraceFilter) => {
    setFilter(f ?? {});
    setOpen(true);
  }, []);
  const value = React.useMemo(() => ({ open }), [open]);
  return (
    <TraceContext.Provider value={value}>
      {children}
      <TraceDrawer open={isOpen} onOpenChange={setOpen} filter={filter} onClearFilter={() => setFilter({})} />
    </TraceContext.Provider>
  );
}

/** Contextual "View trace" button. */
export function TraceButton({ filter, label = 'View trace', ...props }: { filter: TraceFilter; label?: string } & ButtonProps) {
  const { open } = useTraceDrawer();
  return (
    <Button variant="outline" size="sm" onClick={() => open(filter)} {...props}>
      <Activity /> {label}
    </Button>
  );
}

function filterChips(f: TraceFilter): { key: string; text: string }[] {
  const chips: { key: string; text: string }[] = [];
  if (f.jobId) chips.push({ key: 'job', text: `job …${shortId(f.jobId)}` });
  if (f.candidateId) chips.push({ key: 'candidate', text: `candidate …${shortId(f.candidateId)}` });
  if (f.batchId) chips.push({ key: 'batch', text: `batch …${shortId(f.batchId)}` });
  if (f.matchId) chips.push({ key: 'match', text: `match …${shortId(f.matchId)}` });
  return chips;
}

function TraceDrawer({
  open,
  onOpenChange,
  filter,
  onClearFilter,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  filter: TraceFilter;
  onClearFilter: () => void;
}) {
  const query = useAgentRuns(filter, open);
  const runs = query.data ?? [];
  const chips = filterChips(filter);
  const totals = React.useMemo(
    () => ({
      tokens: runs.reduce((s, r) => s + (r.tokensUsed ?? 0), 0),
      failed: runs.filter((r) => r.status === 'FAILED').length,
      avgLatency: runs.length ? runs.reduce((s, r) => s + (r.latencyMs ?? 0), 0) / runs.length : 0,
    }),
    [runs],
  );

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="sm:max-w-2xl">
        <SheetHeader>
          <SheetTitle className="flex items-center gap-2">
            <Activity className="h-5 w-5 text-primary" /> Agent Execution Trace
          </SheetTitle>
          <SheetDescription className="flex items-center gap-1.5">
            <Radio className="h-3.5 w-3.5 animate-pulse text-emerald-500" aria-hidden />
            Live — refreshing every 2s{filter.label ? ` · ${filter.label}` : ''}
          </SheetDescription>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Filter className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
            {chips.length === 0 ? (
              <span className="text-xs text-muted-foreground">All agent runs</span>
            ) : (
              <>
                {chips.map((c) => (
                  <Badge key={c.key} tone="indigo" className="font-mono">
                    {c.text}
                  </Badge>
                ))}
                <Button variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={onClearFilter}>
                  <X /> Clear filter
                </Button>
              </>
            )}
          </div>
          {runs.length > 0 && (
            <dl className="mt-3 grid grid-cols-3 gap-2 text-xs">
              <div className="rounded-md bg-muted/60 px-3 py-2">
                <dt className="text-muted-foreground">Runs</dt>
                <dd className="tabular text-sm font-semibold">{runs.length}</dd>
              </div>
              <div className="rounded-md bg-muted/60 px-3 py-2">
                <dt className="text-muted-foreground">Tokens</dt>
                <dd className="tabular text-sm font-semibold">{totals.tokens.toLocaleString()}</dd>
              </div>
              <div className="rounded-md bg-muted/60 px-3 py-2">
                <dt className="text-muted-foreground">Avg latency / failed</dt>
                <dd className="tabular text-sm font-semibold">
                  {fmtDuration(totals.avgLatency)} / <span className={totals.failed ? 'text-destructive' : ''}>{totals.failed}</span>
                </dd>
              </div>
            </dl>
          )}
        </SheetHeader>
        <ScrollArea className="flex-1">
          <div className="p-4">
            {query.isLoading ? (
              <LoadingState rows={6} label="Loading agent runs" />
            ) : query.error && !query.data ? (
              <ErrorState error={query.error} onRetry={() => void query.refetch()} />
            ) : runs.length === 0 ? (
              <EmptyState icon={Cpu} title="No agent runs yet" description="Runs appear here as agents execute — try onboarding a job or running batch sourcing." />
            ) : (
              <ul className="space-y-2">
                {runs.map((r) => (
                  <TraceRow key={r.id} run={r} />
                ))}
              </ul>
            )}
          </div>
        </ScrollArea>
      </SheetContent>
    </Sheet>
  );
}

function TraceRow({ run }: { run: AgentRun }) {
  const [expanded, setExpanded] = React.useState(false);
  const toolCalls = asArray(run.toolCallsJson);
  const id = `trace-${run.id}`;
  return (
    <li className={cn('rounded-lg border bg-card', run.status === 'FAILED' && 'border-destructive/40')}>
      <button
        type="button"
        className="flex w-full items-start gap-3 rounded-lg p-3 text-left hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => setExpanded((e) => !e)}
        aria-expanded={expanded}
        aria-controls={id}
      >
        <ChevronRight className={cn('mt-0.5 h-4 w-4 shrink-0 text-muted-foreground transition-transform', expanded && 'rotate-90')} aria-hidden />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{run.agentName}</span>
            <Badge tone="slate" className="font-mono text-[10px]">
              {run.featureName}
            </Badge>
            <StatusBadge value={run.status} />
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
            <span className="flex items-center gap-1">
              <Clock className="h-3 w-3" aria-hidden /> {fmtDuration(run.latencyMs)}
            </span>
            <span className="flex items-center gap-1">
              <Coins className="h-3 w-3" aria-hidden /> {(run.tokensUsed ?? 0).toLocaleString()} tokens
            </span>
            <span>{toolCalls.length} tool call{toolCalls.length === 1 ? '' : 's'}</span>
            <span title={fmtDateTime(run.createdAt)}>{fmtRelative(run.startedAt ?? run.createdAt)}</span>
          </div>
          {run.error && (
            <p className="flex items-start gap-1 text-xs text-destructive">
              <AlertCircle className="mt-0.5 h-3 w-3 shrink-0" aria-hidden /> <span className="line-clamp-2">{run.error}</span>
            </p>
          )}
        </div>
      </button>
      {expanded && (
        <div id={id} className="space-y-3 border-t p-3">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs sm:grid-cols-3">
            {(
              [
                ['Run', run.id],
                ['Model', run.model],
                ['Job', run.jobId],
                ['Candidate', run.candidateId],
                ['Match', run.matchId],
                ['Batch', run.batchId],
                ['Started', fmtDateTime(run.startedAt)],
                ['Finished', fmtDateTime(run.finishedAt)],
              ] as const
            ).map(([k, v]) => (
              <div key={k} className="min-w-0">
                <dt className="text-muted-foreground">{k}</dt>
                <dd className="truncate font-mono" title={v ?? undefined}>
                  {v ?? '—'}
                </dd>
              </div>
            ))}
          </dl>
          {run.error && <JsonView value={run.error} className="border-destructive/30 text-destructive" maxHeight="max-h-40" />}
          <Tabs defaultValue="tools">
            <TabsList>
              <TabsTrigger value="tools">tool_calls_json</TabsTrigger>
              <TabsTrigger value="input">Input</TabsTrigger>
              <TabsTrigger value="output">Output</TabsTrigger>
            </TabsList>
            <TabsContent value="tools">
              <JsonView value={run.toolCallsJson ?? []} />
            </TabsContent>
            <TabsContent value="input">
              <JsonView value={run.input ?? null} />
            </TabsContent>
            <TabsContent value="output">
              <JsonView value={run.output ?? null} />
            </TabsContent>
          </Tabs>
        </div>
      )}
    </li>
  );
}
