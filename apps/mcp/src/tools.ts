/**
 * MCP tools. Each tool maps 1:1 onto a public REST call, returns a compact text summary plus structured JSON,
 * and converts API errors into `isError` results (never thrown crashes).
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { JOB_STATES, PlatformApiError, type PlatformApiClient } from './api-client';
import {
  batchLine,
  batchRow,
  jobDetail,
  jobLine,
  jobRow,
  jobText,
  matchLine,
  matchRow,
  matchText,
  pipelineText,
  reportLine,
  reportRow,
  reportText,
  safeMatch,
  traceLine,
  traceRow,
} from './format';

export interface ToolDeps {
  api: PlatformApiClient;
  /** Actor recorded when a tool has no explicit actor argument. */
  defaultActor: string;
}

interface ToolOutput {
  text: string;
  data: Record<string, unknown>;
}

const READ_ONLY: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const STATUS_HINTS: Record<number, string> = {
  0: 'Check that the platform API is running and PLATFORM_API_URL is correct.',
  400: 'The request was rejected by validation; fix the arguments and retry.',
  404: 'Nothing exists with that id; list the resources first to get a valid id.',
  409: 'The action is not allowed in the current state; fetch the resource to see its state before retrying.',
  410: 'The resource has expired.',
};

/** Maps any failure into an MCP tool error result the model can read and act on. */
export function toolError(err: unknown): CallToolResult {
  if (err instanceof PlatformApiError) {
    const hint = STATUS_HINTS[err.status] ?? (err.status >= 500 ? 'The platform API failed; retry later or check its logs.' : '');
    const details = err.details !== undefined ? `\nDetails: ${JSON.stringify(err.details).slice(0, 1500)}` : '';
    return {
      isError: true,
      content: [{ type: 'text', text: `Platform API error${err.status ? ` ${err.status}` : ''} ${err.code}: ${err.message}${details}${hint ? `\nHint: ${hint}` : ''}` }],
      structuredContent: { error: { status: err.status, code: err.code, message: err.message } },
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: 'text', text: `Unexpected error: ${message}` }],
    structuredContent: { error: { status: null, code: 'INTERNAL', message } },
  };
}

async function run(fn: () => Promise<ToolOutput>): Promise<CallToolResult> {
  try {
    const { text, data } = await fn();
    return { content: [{ type: 'text', text }], structuredContent: data };
  } catch (err) {
    return toolError(err);
  }
}

const id = (what: string) => z.string().trim().min(1).max(200).describe(`${what} id`);
const actor = (what: string) => z.string().trim().min(1).max(200).describe(what);

const ConstraintsSchema = z
  .object({
    location: z.string().max(200).optional().describe('City / region, e.g. "Berlin, DE"'),
    remote: z
      .union([z.boolean(), z.enum(['REMOTE', 'HYBRID', 'ONSITE'])])
      .optional()
      .describe('true/false or REMOTE | HYBRID | ONSITE; omit to let the agent infer it'),
    minYears: z.number().int().min(0).max(40).optional().describe('Minimum years of experience'),
    salaryRange: z
      .object({
        min: z.number().nonnegative().optional(),
        max: z.number().nonnegative().optional(),
        currency: z.string().min(1).max(8).optional(),
        period: z.enum(['YEAR', 'MONTH', 'HOUR']).optional(),
      })
      .optional(),
  })
  .describe('Hard constraints for the role');

const listText = (title: string, lines: string[], empty: string) =>
  lines.length ? `${title} (${lines.length}):\n${lines.join('\n')}` : empty;

export function registerTools(server: McpServer, { api, defaultActor }: ToolDeps): void {

  // ---------------------------------------------------------------- jobs
  server.registerTool(
    'list_jobs',
    {
      title: 'List jobs',
      description: 'List job requisitions (newest first) with their state. Optional filter by state.',
      inputSchema: {
        state: z.enum(JOB_STATES).optional().describe('Only jobs in this state'),
        limit: z.number().int().min(1).max(500).optional().describe('Max rows (default 100)'),
      },
      annotations: READ_ONLY,
    },
    async ({ state, limit }) =>
      run(async () => {
        const jobs = await api.listJobs({ state, limit });
        return { text: listText('Jobs', jobs.map(jobLine), 'No jobs found.'), data: { count: jobs.length, items: jobs.map(jobRow) } };
      }),
  );

  server.registerTool(
    'get_job',
    {
      title: 'Get job',
      description: 'Get one job with its decomposed criteria, scoring rubric, constraints and allowed state transitions.',
      inputSchema: { jobId: id('Job') },
      annotations: READ_ONLY,
    },
    async ({ jobId }) =>
      run(async () => {
        const job = await api.getJob(jobId);
        return { text: jobText(job), data: jobDetail(job) };
      }),
  );

  server.registerTool(
    'create_job',
    {
      title: 'Create job',
      description:
        'Create a job requisition from a raw job description. The onboarding agent decomposes it into criteria and a rubric ' +
        'and activates sourcing; if decomposition fails the job stays DRAFT and onboardingError is set.',
      inputSchema: {
        title: z.string().trim().min(2).max(200).describe('Job title'),
        client: z.string().trim().min(1).max(200).describe('Hiring client / company'),
        rawDescription: z.string().trim().min(40).max(50_000).describe('Full job description text (at least 40 chars)'),
        constraints: ConstraintsSchema.optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ title, client, rawDescription, constraints }) =>
      run(async () => {
        const job = await api.createJob({ title, client, rawDescription, constraints: constraints ?? {}, createdBy: defaultActor });
        const head = job.onboardingError
          ? `Created job ${job.id} but onboarding failed (still ${job.state}): ${job.onboardingError}`
          : `Created job ${job.id} (${job.state}).`;
        return { text: `${head}\n${jobText(job)}`, data: jobDetail(job) };
      }),
  );

  server.registerTool(
    'set_job_status',
    {
      title: 'Set job status',
      description:
        'Move a job through its state machine (DRAFT -> ACTIVE_SOURCING <-> PAUSED -> CLOSED). CLOSED is terminal. ' +
        'Invalid transitions return a 409 error; get_job shows allowedTransitions.',
      inputSchema: {
        jobId: id('Job'),
        status: z.enum(JOB_STATES).describe('Target state'),
        reason: z.string().trim().max(1000).optional().describe('Why (kept in the audit log)'),
        actor: actor('Who is making the change (defaults to the configured recruiter)').optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ jobId, status, reason, actor: who }) =>
      run(async () => {
        const job = await api.setJobStatus(jobId, status, who ?? defaultActor, reason);
        return { text: `Job ${job.id} is now ${job.state}.`, data: jobRow(job) };
      }),
  );

  // ---------------------------------------------------------------- sourcing
  server.registerTool(
    'run_sourcing_batch',
    {
      title: 'Run sourcing batch',
      description:
        'Trigger a manual sourcing batch for the given jobs (default: every ACTIVE_SOURCING job). Returns the batch; it runs ' +
        'asynchronously, so poll get_sourcing_batch until status is COMPLETED.',
      inputSchema: {
        jobIds: z.array(z.string().trim().min(1)).max(100).optional().describe('Restrict the batch to these jobs'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ jobIds }) =>
      run(async () => {
        const batch = await api.runSourcingBatch(defaultActor, jobIds);
        return { text: `Started sourcing batch ${batch.id} (${batch.status}).\n${batchLine(batch)}`, data: batchRow(batch) };
      }),
  );

  server.registerTool(
    'list_sourcing_batches',
    {
      title: 'List sourcing batches',
      description: 'List recent sourcing batches with status and candidate counts.',
      inputSchema: { limit: z.number().int().min(1).max(200).optional().describe('Max rows (default 50)') },
      annotations: READ_ONLY,
    },
    async ({ limit }) =>
      run(async () => {
        const batches = await api.listSourcingBatches(limit);
        return {
          text: listText('Sourcing batches', batches.map(batchLine), 'No sourcing batches yet.'),
          data: { count: batches.length, items: batches.map(batchRow) },
        };
      }),
  );

  server.registerTool(
    'get_sourcing_batch',
    {
      title: 'Get sourcing batch',
      description: 'Get one sourcing batch: status, jobs, found/new/duplicate counts and sourced candidate ids.',
      inputSchema: { batchId: id('Sourcing batch') },
      annotations: READ_ONLY,
    },
    async ({ batchId }) =>
      run(async () => {
        const batch = await api.getSourcingBatch(batchId);
        return {
          text: `Batch ${batch.id}\n${batchLine(batch)}`,
          data: { ...batchRow(batch), sourcedCandidateIds: batch.sourcedCandidateIds ?? [] },
        };
      }),
  );

  // ---------------------------------------------------------------- matching (HITL gate 1)
  server.registerTool(
    'list_pending_approvals',
    {
      title: 'List pending approvals',
      description:
        'List blind candidate matches awaiting recruiter approval (HITL gate 1), optionally for one job. ' +
        'Profiles are anonymised: no names or contact details.',
      inputSchema: {
        jobId: id('Job').optional().describe('Only matches for this job'),
        limit: z.number().int().min(1).max(500).optional(),
      },
      annotations: READ_ONLY,
    },
    async ({ jobId, limit }) =>
      run(async () => {
        const matches = await api.listMatches({ jobId, state: 'PENDING_HITL_APPROVAL', limit });
        return {
          text: listText('Pending approvals', matches.map(matchLine), 'No matches are waiting for approval.'),
          data: { count: matches.length, items: matches.map(matchRow) },
        };
      }),
  );

  server.registerTool(
    'get_match',
    {
      title: 'Get match',
      description:
        'Get one blind match: overall score (0-100), verdict, rubric scores (0-5), hard-constraint checks, verified evidence ' +
        'quotes, gaps, fairness notes and the redacted profile. Never contains the candidate name or contact details.',
      inputSchema: { matchId: id('Match') },
      annotations: READ_ONLY,
    },
    async ({ matchId }) =>
      run(async () => {
        const match = await api.getMatch(matchId);
        return { text: matchText(match), data: safeMatch(match) };
      }),
  );

  server.registerTool(
    'approve_match',
    {
      title: 'Approve match (HITL gate 1)',
      description:
        'Approve a PENDING_HITL_APPROVAL match. This triggers real outreach to the candidate, so only call it after the ' +
        'recruiter has explicitly approved. Returns 409 if the match is not pending.',
      inputSchema: {
        matchId: id('Match'),
        recruiter: actor('Recruiter identity recorded on the approval (e.g. an e-mail)'),
        note: z.string().trim().max(2000).optional().describe('Optional approval note'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ matchId, recruiter, note }) =>
      run(async () => {
        const match = await api.approveMatch(matchId, recruiter, note);
        return { text: `Approved match ${match.id} as ${recruiter}; outreach will be sent. State: ${match.state}.`, data: matchRow(match) };
      }),
  );

  server.registerTool(
    'reject_match',
    {
      title: 'Reject match (HITL gate 1)',
      description: 'Reject a match awaiting review with a reason. REJECTED is terminal for that match.',
      inputSchema: {
        matchId: id('Match'),
        recruiter: actor('Recruiter identity recorded on the rejection'),
        reason: z.string().trim().min(1).max(2000).describe('Why the candidate is rejected (kept in the audit log)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ matchId, recruiter, reason }) =>
      run(async () => {
        const match = await api.rejectMatch(matchId, recruiter, reason);
        return { text: `Rejected match ${match.id} as ${recruiter}. State: ${match.state}.`, data: matchRow(match) };
      }),
  );

  // ---------------------------------------------------------------- client reports (HITL gate 2)
  server.registerTool(
    'list_reports',
    {
      title: 'List client reports',
      description: 'List client reports (post-interview briefs) with scores, recommendation, status and client decision.',
      inputSchema: {
        status: z.enum(['DRAFT', 'PENDING_SIGNOFF', 'DELIVERED']).optional().describe('PENDING_SIGNOFF = awaiting HITL gate 2'),
        jobId: id('Job').optional(),
      },
      annotations: READ_ONLY,
    },
    async ({ status, jobId }) =>
      run(async () => {
        const reports = await api.listReports({ status, jobId });
        return {
          text: listText('Reports', reports.map(reportLine), 'No reports found.'),
          data: { count: reports.length, items: reports.map(reportRow) },
        };
      }),
  );

  server.registerTool(
    'get_report',
    {
      title: 'Get client report',
      description: 'Get one client report (by report id or match id): brief, scores, recommendation and audit trail.',
      inputSchema: { reportId: id('Report (or match)') },
      annotations: READ_ONLY,
    },
    async ({ reportId }) =>
      run(async () => {
        const report = await api.getReport(reportId);
        return {
          text: reportText(report),
          data: { ...reportRow(report), brief: report.brief ?? null, auditTrail: report.auditTrail ?? [] },
        };
      }),
  );

  server.registerTool(
    'signoff_report',
    {
      title: 'Sign off report (HITL gate 2)',
      description:
        'Recruiter sign-off of a PENDING_SIGNOFF report: delivers it to the client portal and moves the match to ' +
        'CLIENT_NOTIFIED. Accepts a report id or match id.',
      inputSchema: {
        reportId: id('Report (or match)'),
        recruiter: actor('Recruiter identity recorded on the sign-off'),
        note: z.string().trim().max(2000).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ reportId, recruiter, note }) =>
      run(async () => {
        const result = await api.signoffReport(reportId, recruiter, note);
        const status = typeof result.status === 'string' ? result.status : 'updated';
        return { text: `Signed off report ${reportId} as ${recruiter} (status ${status}).`, data: { reportId, result } };
      }),
  );

  server.registerTool(
    'record_hiring_decision',
    {
      title: 'Record hiring decision',
      description: "Record the client's final decision (HIRED or REJECTED) for a delivered report. Terminal for the match.",
      inputSchema: {
        reportId: id('Report (or match)'),
        decision: z.enum(['HIRED', 'REJECTED']),
        decidedBy: z.string().trim().min(1).max(200).optional().describe('Who decided (default "client")'),
        note: z.string().trim().max(2000).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ reportId, decision, decidedBy, note }) =>
      run(async () => {
        const result = await api.recordDecision(reportId, decision, decidedBy ?? 'client', note);
        return { text: `Recorded decision ${decision} for ${reportId}.`, data: { reportId, decision, result } };
      }),
  );

  server.registerTool(
    'get_hitl_settings',
    {
      title: 'Get HITL settings',
      description: 'Show whether HITL gate 2 (recruiter sign-off before a report reaches the client) is enabled.',
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () =>
      run(async () => {
        const s = await api.getHitlSettings();
        return { text: `HITL gate 2 is ${s.gate2Enabled ? 'ENABLED' : 'DISABLED'}.`, data: { ...s } };
      }),
  );

  server.registerTool(
    'set_hitl_gate2',
    {
      title: 'Enable/disable HITL gate 2',
      description:
        'Turn HITL gate 2 on or off. Disabling it lets client reports go out without recruiter sign-off; confirm with the user first.',
      inputSchema: {
        enabled: z.boolean().describe('true = require recruiter sign-off before delivery'),
        updatedBy: actor('Who is changing the setting (defaults to the configured recruiter)').optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ enabled, updatedBy }) =>
      run(async () => {
        const s = await api.setHitlGate2(enabled, updatedBy ?? defaultActor);
        return { text: `HITL gate 2 is now ${s.gate2Enabled ? 'ENABLED' : 'DISABLED'}.`, data: { ...s } };
      }),
  );

  // ---------------------------------------------------------------- observability
  server.registerTool(
    'get_pipeline_summary',
    {
      title: 'Pipeline summary',
      description: 'Counts of jobs per JobState, matches per MatchState and platform totals.',
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () =>
      run(async () => {
        const s = await api.pipelineSummary();
        return { text: pipelineText(s), data: { ...s } };
      }),
  );

  server.registerTool(
    'get_agent_trace',
    {
      title: 'Agent trace',
      description:
        'Recent agent runs (newest first), filterable by job, candidate, match or batch. Rows are summarised (agent, status, ' +
        'latency, tokens, tool names); set verbose=true to include the recorded tool calls.',
      inputSchema: {
        jobId: id('Job').optional(),
        candidateId: id('Candidate').optional(),
        matchId: id('Match').optional(),
        batchId: id('Sourcing batch').optional(),
        limit: z.number().int().min(1).max(200).optional().describe('Max rows (default 20)'),
        verbose: z.boolean().optional().describe('Include tool call payloads'),
      },
      annotations: READ_ONLY,
    },
    async ({ jobId, candidateId, matchId, batchId, limit, verbose }) =>
      run(async () => {
        const runs = await api.agentRuns({ jobId, candidateId, matchId, batchId, limit: limit ?? 20 });
        const failed = runs.filter((r) => r.status === 'FAILED').length;
        return {
          text: listText(`Agent runs${failed ? ` (${failed} failed)` : ''}`, runs.map(traceLine), 'No agent runs match.'),
          data: { count: runs.length, failed, items: runs.map((r) => traceRow(r, verbose ?? false)) },
        };
      }),
  );
}
