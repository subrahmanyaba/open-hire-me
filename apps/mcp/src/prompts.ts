/**
 * MCP prompts: guided recruiter workflows. They pre-load live context from the API (best effort - if the API is
 * unreachable the prompt still renders with instructions to fetch the data via tools).
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { GetPromptResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { PlatformApiClient } from './api-client';
import { jobText, matchLine, reportLine } from './format';

async function attempt<T>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

const user = (text: string): GetPromptResult => ({ messages: [{ role: 'user', content: { type: 'text', text } }] });

export function registerPrompts(server: McpServer, api: PlatformApiClient): void {
  server.registerPrompt(
    'triage_approvals',
    {
      title: 'Triage pending approvals',
      description: 'Walk the recruiter through every match awaiting HITL approval, one at a time, with evidence.',
      argsSchema: {
        jobId: z.string().optional().describe('Only triage matches for this job'),
        recruiter: z.string().optional().describe('Recruiter identity to record on decisions'),
      },
    },
    async ({ jobId, recruiter }) => {
      const pending = await attempt(() => api.listMatches({ jobId, state: 'PENDING_HITL_APPROVAL' }));
      const queue = pending.ok
        ? pending.value.length
          ? `Current queue (${pending.value.length}):\n${pending.value.map(matchLine).join('\n')}`
          : 'The queue is currently empty - tell the recruiter there is nothing to triage.'
        : `Could not pre-load the queue (${pending.error}); call list_pending_approvals first.`;
      return user(
        [
          `You are helping a recruiter triage candidate matches awaiting approval (HITL gate 1)${jobId ? ` for job ${jobId}` : ''}.`,
          '',
          queue,
          '',
          'For each match, in order of overall score (highest first):',
          '1. Call get_match and present a short, neutral brief: role, overall score (0-100), verdict, rubric scores (0-5) with ' +
            'their evidence quotes, failed hard constraints, gaps and any fairness / proxy-signal warnings.',
          '2. Give a one-line recommendation grounded only in that evidence - never in guesses about identity, age, gender, ' +
            'nationality or other protected attributes. Profiles are blind on purpose; do not try to de-anonymise them.',
          '3. Ask the recruiter to approve, reject (with a reason) or skip. Wait for an explicit answer.',
          `4. Only then call approve_match or reject_match with recruiter="${recruiter ?? '<ask the recruiter for their identity>'}". ` +
            'Approving sends real outreach to the candidate.',
          'Finish with a tally of approved / rejected / skipped.',
        ].join('\n'),
      );
    },
  );

  server.registerPrompt(
    'job_status_report',
    {
      title: 'Job status report',
      description: 'Summarise where one job stands: requisition, match funnel, pending decisions and client reports.',
      argsSchema: { jobId: z.string().describe('Job id') },
    },
    async ({ jobId }) => {
      const [job, matches, reports] = await Promise.all([
        attempt(() => api.getJob(jobId)),
        attempt(() => api.listMatches({ jobId })),
        attempt(() => api.listReports({ jobId })),
      ]);
      const funnel = matches.ok
        ? Object.entries(
            matches.value.reduce<Record<string, number>>((acc, m) => ((acc[m.state] = (acc[m.state] ?? 0) + 1), acc), {}),
          )
            .map(([s, n]) => `${s}=${n}`)
            .join(', ') || 'no matches yet'
        : `unavailable (${matches.error})`;
      const pending = matches.ok ? matches.value.filter((m) => m.state === 'PENDING_HITL_APPROVAL') : [];
      return user(
        [
          `Write a concise status report for job ${jobId} for the recruiter and hiring manager.`,
          '',
          job.ok ? jobText(job.value) : `Job details unavailable (${job.error}); call get_job.`,
          '',
          `Match funnel: ${funnel}`,
          pending.length ? `Awaiting approval:\n${pending.map(matchLine).join('\n')}` : 'Nothing awaiting approval.',
          reports.ok
            ? reports.value.length
              ? `Client reports:\n${reports.value.map(reportLine).join('\n')}`
              : 'No client reports yet.'
            : `Reports unavailable (${reports.error}); call list_reports with this jobId.`,
          '',
          'Structure: 1) headline status, 2) funnel and conversion, 3) decisions needed from the recruiter (approvals, ' +
            'report sign-offs), 4) risks / blockers (e.g. paused job, stale sourcing, failed agent runs - use get_agent_trace ' +
            'if useful), 5) recommended next actions. Use only the data above or from tools; do not invent candidates.',
        ].join('\n'),
      );
    },
  );
}
