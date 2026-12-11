'use client';

import { useMutation, useQuery, useQueryClient, type QueryKey } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api, errorMessage, isApiStatus } from './api';
import type { CreateJobInput, HiringDecision, JobState, MatchState, ReplyIntent, TraceFilter } from './types';

/** Polling intervals (ms) for live views. */
export const POLL = { fast: 2_000, live: 4_000, normal: 8_000 } as const;

export const qk = {
  summary: ['pipeline-summary'] as const,
  health: ['health'] as const,
  jobs: ['jobs'] as const,
  job: (id: string) => ['jobs', id] as const,
  batches: ['batches'] as const,
  batch: (id: string) => ['batches', id] as const,
  candidates: (batchId?: string) => ['sourced-candidates', batchId ?? 'all'] as const,
  matches: (f: { jobId?: string; state?: MatchState }) => ['matches', f.jobId ?? '', f.state ?? ''] as const,
  match: (id: string) => ['match', id] as const,
  inbox: ['inbox'] as const,
  thread: (id: string) => ['thread', id] as const,
  schedule: (t: string) => ['schedule', t] as const,
  interview: (t: string) => ['interview', t] as const,
  score: (id: string) => ['interview-score', id] as const,
  reports: ['reports'] as const,
  report: (id: string) => ['reports', id] as const,
  hitl: ['settings', 'hitl'] as const,
  agentRuns: (f: TraceFilter) => ['agent-runs', f.jobId ?? '', f.candidateId ?? '', f.batchId ?? '', f.matchId ?? ''] as const,
  audit: (entityId?: string) => ['audit', entityId ?? ''] as const,
};

/** Don't retry 4xx responses (404/410 are meaningful states, not transient failures). */
function retry(count: number, err: unknown) {
  if (isApiStatus(err, 400, 401, 403, 404, 409, 410)) return false;
  return count < 2;
}

const base = { retry };

// ---------------- Queries ----------------
export const useHealth = () => useQuery({ ...base, queryKey: qk.health, queryFn: api.health, refetchInterval: 30_000 });
export const useSummary = () => useQuery({ ...base, queryKey: qk.summary, queryFn: api.pipelineSummary, refetchInterval: POLL.live });
export const useJobs = (poll = false) =>
  useQuery({ ...base, queryKey: qk.jobs, queryFn: api.jobs.list, refetchInterval: poll ? POLL.normal : false });
export const useJob = (id: string) =>
  useQuery({
    ...base,
    queryKey: qk.job(id),
    queryFn: () => api.jobs.get(id),
    enabled: !!id,
    // Poll quickly while the OnboardingAgent is still decomposing the JD.
    refetchInterval: (q) => (q.state.data?.state === 'DRAFT' || (q.state.data && !q.state.data.criteria) ? POLL.fast : POLL.normal),
  });
export const useBatches = () => useQuery({ ...base, queryKey: qk.batches, queryFn: api.sourcing.batches, refetchInterval: POLL.fast });
export const useBatch = (id: string) =>
  useQuery({
    ...base,
    queryKey: qk.batch(id),
    queryFn: () => api.sourcing.batch(id),
    enabled: !!id,
    refetchInterval: (q) => (q.state.data && ['COMPLETED', 'FAILED'].includes(q.state.data.status) ? POLL.normal : POLL.fast),
  });
export const useSourcedCandidates = (batchId?: string) =>
  useQuery({ ...base, queryKey: qk.candidates(batchId), queryFn: () => api.sourcing.candidates(batchId), refetchInterval: POLL.live });
export const useMatches = (f: { jobId?: string; state?: MatchState } = {}, poll = true) =>
  useQuery({ ...base, queryKey: qk.matches(f), queryFn: () => api.matches.list(f), refetchInterval: poll ? POLL.live : false });
export const useMatch = (id: string | null | undefined) =>
  useQuery({ ...base, queryKey: qk.match(id ?? ''), queryFn: () => api.matches.get(id as string), enabled: !!id });
export const useInbox = () => useQuery({ ...base, queryKey: qk.inbox, queryFn: api.outreach.inbox, refetchInterval: POLL.live });
export const useThread = (id: string | null | undefined) =>
  useQuery({
    ...base,
    queryKey: qk.thread(id ?? ''),
    queryFn: () => api.outreach.thread(id as string),
    enabled: !!id,
    refetchInterval: POLL.fast,
  });
export const useSchedule = (token: string) =>
  useQuery({ ...base, queryKey: qk.schedule(token), queryFn: () => api.schedule.get(token), enabled: !!token });
export const useInterview = (token: string) =>
  useQuery({ ...base, queryKey: qk.interview(token), queryFn: () => api.interview.get(token), enabled: !!token });
export const useInterviewScore = (sessionId: string | null | undefined) =>
  useQuery({ ...base, queryKey: qk.score(sessionId ?? ''), queryFn: () => api.interview.score(sessionId as string), enabled: !!sessionId });
export const useReports = () => useQuery({ ...base, queryKey: qk.reports, queryFn: api.reports.list, refetchInterval: POLL.live });
export const useReport = (id: string) =>
  useQuery({ ...base, queryKey: qk.report(id), queryFn: () => api.reports.get(id), enabled: !!id, refetchInterval: POLL.normal });
export const useHitlSettings = () => useQuery({ ...base, queryKey: qk.hitl, queryFn: api.settings.hitl });
export const useAgentRuns = (f: TraceFilter, enabled = true, limit = 100) =>
  useQuery({
    ...base,
    queryKey: [...qk.agentRuns(f), limit],
    queryFn: () => api.agentRuns({ ...f, limit }),
    enabled,
    refetchInterval: enabled ? POLL.fast : false,
  });
export const useAuditLogs = (entityId?: string, enabled = true) =>
  useQuery({ ...base, queryKey: qk.audit(entityId), queryFn: () => api.auditLogs({ entityId }), enabled, refetchInterval: POLL.normal });

// ---------------- Mutations ----------------
function useInvalidate() {
  const qc = useQueryClient();
  return (...keys: QueryKey[]) => Promise.all(keys.map((queryKey) => qc.invalidateQueries({ queryKey })));
}

const onError = (title: string) => (err: unknown) => toast.error(title, { description: errorMessage(err) });

export function useCreateJob() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (input: CreateJobInput) => api.jobs.create(input),
    onSuccess: (job) => {
      // POST /jobs runs the OnboardingAgent synchronously; on an LLM failure the job stays DRAFT with onboardingError.
      if (job.onboardingError) toast.warning('Job saved as draft', { description: `Onboarding failed: ${job.onboardingError}. Retry by activating the job.` });
      else toast.success('Job onboarded', { description: `"${job.title}" was decomposed and is now eligible for batch sourcing.` });
      void invalidate(qk.jobs, qk.summary);
    },
    onError: onError('Could not create job'),
  });
}

export function useSetJobStatus(id: string) {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (status: JobState) => api.jobs.setStatus(id, status),
    onSuccess: (_d, status) => {
      toast.success(`Job ${status === 'ACTIVE_SOURCING' ? 'resumed' : status.toLowerCase()}`);
      void invalidate(qk.job(id), qk.jobs, qk.summary);
    },
    onError: onError('Could not change job status'),
  });
}

export function useRunBatch() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (jobIds?: string[]) => api.sourcing.run(jobIds),
    onSuccess: () => {
      toast.success('Batch sourcing started', { description: 'ScreeningSourcingAgent is querying sources for all active jobs.' });
      void invalidate(qk.batches, qk.summary);
    },
    onError: onError('Could not start batch'),
  });
}

export function useApproveMatch() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: ({ id, note }: { id: string; note?: string }) => api.matches.approve(id, note),
    onSuccess: (_d, v) => {
      toast.success('Approved for outreach', { description: 'ReachoutAgent will send a personalized email.' });
      void invalidate(['matches'], qk.match(v.id), qk.summary, qk.inbox);
    },
    onError: onError('Approval failed'),
  });
}

export function useRejectMatch() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) => api.matches.reject(id, reason),
    onSuccess: (_d, v) => {
      toast.success('Candidate rejected', { description: 'Decision recorded in the audit log.' });
      void invalidate(['matches'], qk.match(v.id), qk.summary);
    },
    onError: onError('Reject failed'),
  });
}

export function useReply(threadId: string) {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (body: string) => api.outreach.reply(threadId, body),
    onSuccess: () => {
      toast.success('Reply sent');
      void invalidate(qk.thread(threadId), qk.inbox);
    },
    onError: onError('Could not send reply'),
  });
}

export function useSimulateReply(threadId: string) {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (intent: ReplyIntent) => api.outreach.simulateReply(threadId, intent),
    onSuccess: () => {
      toast.success('Simulated reply sent', { description: 'ReachoutAgent is classifying the intent…' });
      void invalidate(qk.thread(threadId), qk.inbox);
    },
    onError: onError('Could not simulate reply'),
  });
}

export function useBookSlot(token: string) {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (slotId: string) => api.schedule.book(token, slotId),
    onSuccess: () => void invalidate(qk.schedule(token)),
    onError: onError('Could not book slot'),
  });
}

export function useSignoff() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: ({ matchId }: { matchId: string; reportId: string }) => api.reports.signoff(matchId),
    onSuccess: (_d, v) => {
      toast.success('Report signed off', { description: 'Client brief delivered.' });
      void invalidate(qk.reports, qk.report(v.reportId), qk.summary, qk.audit(v.matchId));
    },
    onError: onError('Sign-off failed'),
  });
}

export function useDecision() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: ({ id, decision }: { id: string; decision: HiringDecision }) => api.reports.decision(id, decision),
    onSuccess: (_d, v) => {
      toast.success(v.decision === 'HIRED' ? 'Candidate marked as hired' : 'Candidate marked as rejected');
      void invalidate(qk.reports, qk.report(v.id), qk.summary);
    },
    onError: onError('Could not record decision'),
  });
}

export function useSetHitl() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (enabled: boolean) => api.settings.setHitl(enabled),
    onSuccess: (data, enabled) => {
      qc.setQueryData(qk.hitl, data && typeof data === 'object' && 'gate2Enabled' in data ? data : { gate2Enabled: enabled });
      toast.success(enabled ? 'HITL Gate 2 enabled' : 'HITL Gate 2 disabled', {
        description: enabled ? 'Reports wait for recruiter sign-off.' : 'Reports are delivered to the client automatically.',
      });
    },
    onError: onError('Could not update setting'),
  });
}
