import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { PlatformApiClient } from './api-client';
import type { McpConfig } from './config';
import { registerPrompts } from './prompts';
import { registerResources } from './resources';
import { registerTools } from './tools';

export const SERVER_NAME = 'talent-platform';
export const SERVER_VERSION = '0.1.0';

const INSTRUCTIONS = [
  'Tools for an agentic hiring platform: jobs -> sourcing -> blind matching -> HITL approval (gate 1) -> outreach -> ',
  'AI interview -> client report -> recruiter sign-off (gate 2) -> client decision.',
  'Candidate matches are blind by design; never try to de-anonymise them. State-changing tools (approve_match, ',
  'reject_match, signoff_report, record_hiring_decision, set_job_status, set_hitl_gate2) act on real data: ',
  'confirm with the user before calling them. Scores: match overall 0-100, rubric criteria 0-5, caliber 0-100.',
].join('');

export interface CreateServerOptions {
  api?: PlatformApiClient;
  config: Pick<McpConfig, 'apiUrl' | 'timeoutMs'> & Partial<Pick<McpConfig, 'apiToken' | 'apiCredentials'>>;
}

/** Builds the authenticated REST client from config (PLATFORM_API_TOKEN, or PLATFORM_API_EMAIL + PASSWORD). */
export function createApiClient(config: CreateServerOptions['config']): PlatformApiClient {
  return new PlatformApiClient({
    baseUrl: config.apiUrl,
    timeoutMs: config.timeoutMs,
    auth: { token: config.apiToken ?? null, credentials: config.apiCredentials ?? null },
  });
}

/** Builds a fully-registered MCP server (not yet connected to a transport). */
export function createPlatformMcpServer({ api, config }: CreateServerOptions): McpServer {
  const client = api ?? createApiClient(config);
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: INSTRUCTIONS });
  registerTools(server, { api: client });
  registerResources(server, client);
  registerPrompts(server, client);
  return server;
}
