/**
 * MCP resources: a live pipeline summary and one resource per job (`platform://jobs/{id}`).
 */
import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { PlatformApiClient } from './api-client';
import { jobDetail } from './format';

export const PIPELINE_SUMMARY_URI = 'platform://pipeline/summary';
export const JOB_URI_TEMPLATE = 'platform://jobs/{id}';

const json = (uri: string, value: unknown) => ({
  contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(value, null, 2) }],
});

export function registerResources(server: McpServer, api: PlatformApiClient): void {
  server.registerResource(
    'pipeline-summary',
    PIPELINE_SUMMARY_URI,
    {
      title: 'Pipeline summary',
      description: 'Live counts of jobs per JobState and matches per MatchState.',
      mimeType: 'application/json',
    },
    async (uri) => json(uri.href, await api.pipelineSummary()),
  );

  server.registerResource(
    'job',
    new ResourceTemplate(JOB_URI_TEMPLATE, {
      list: async () => {
        const jobs = await api.listJobs({ limit: 100 });
        return {
          resources: jobs.map((j) => ({
            uri: `platform://jobs/${encodeURIComponent(j.id)}`,
            name: `${j.title} @ ${j.client}`,
            description: `Job ${j.id} (${j.state})`,
            mimeType: 'application/json',
          })),
        };
      },
    }),
    {
      title: 'Job',
      description: 'A job requisition with criteria, rubric and allowed transitions.',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const raw = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      const job = await api.getJob(decodeURIComponent(String(raw)));
      return json(uri.href, jobDetail(job));
    },
  );
}
