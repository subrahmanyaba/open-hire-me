import { afterEach, describe, expect, it } from 'vitest';
import { SERVER_NAME } from '../src/server';
import { connect, fx, on } from './helpers';

let ctx: Awaited<ReturnType<typeof connect>> | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

const job = fx.job.body;

describe('MCP protocol round-trip (in-memory transport)', () => {
  it('initialises with server info, instructions and capabilities', async () => {
    ctx = await connect();
    expect(ctx.client.getServerVersion()?.name).toBe(SERVER_NAME);
    expect(ctx.client.getInstructions()).toMatch(/blind/);
    const caps = ctx.client.getServerCapabilities();
    expect(caps?.tools).toBeDefined();
    expect(caps?.resources).toBeDefined();
    expect(caps?.prompts).toBeDefined();
  });

  it('calls a tool end-to-end and returns text + structured content', async () => {
    ctx = await connect(on('GET', '/pipeline/summary', fx.pipelineSummary));
    const res = await ctx.callTool('get_pipeline_summary');
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toEqual(fx.pipelineSummary.body);
    expect(ctx.textOf(res)).toMatch(/^Jobs: /);
  });

  it('lists and reads the pipeline summary resource', async () => {
    ctx = await connect(on('GET', '/pipeline/summary', fx.pipelineSummary), on('GET', '/jobs', fx.jobs));
    const { resources } = await ctx.client.listResources();
    const uris = resources.map((r) => r.uri);
    expect(uris).toContain('platform://pipeline/summary');
    expect(uris).toContain(`platform://jobs/${fx.jobs.body.items[0].id}`);
    const read = await ctx.client.readResource({ uri: 'platform://pipeline/summary' });
    const content = read.contents[0] as { mimeType: string; text: string };
    expect(content.mimeType).toBe('application/json');
    expect(JSON.parse(content.text)).toEqual(fx.pipelineSummary.body);
  });

  it('exposes and reads the job resource template', async () => {
    ctx = await connect(on('GET', `/jobs/${job.id}`, fx.job));
    const { resourceTemplates } = await ctx.client.listResourceTemplates();
    expect(resourceTemplates.map((t) => t.uriTemplate)).toContain('platform://jobs/{id}');
    const read = await ctx.client.readResource({ uri: `platform://jobs/${job.id}` });
    const body = JSON.parse((read.contents[0] as { text: string }).text);
    expect(body).toMatchObject({ id: job.id, title: job.title, state: job.state });
    expect(body).not.toHaveProperty('embeddingJson');
  });

  it('surfaces resource read failures as protocol errors', async () => {
    ctx = await connect(on('GET', /\/jobs\/.+/, fx.errors.notFound));
    await expect(ctx.client.readResource({ uri: 'platform://jobs/nope' })).rejects.toThrow(/not found/i);
  });

  it('lists prompts and renders triage_approvals with the live queue', async () => {
    ctx = await connect(on('GET', '/matches', fx.pendingMatches));
    const { prompts } = await ctx.client.listPrompts();
    expect(prompts.map((p) => p.name).sort()).toEqual(['job_status_report', 'triage_approvals']);
    const p = await ctx.client.getPrompt({ name: 'triage_approvals', arguments: {} });
    const text = (p.messages[0]!.content as { text: string }).text;
    expect(ctx.calls[0]!.query).toEqual({ state: 'PENDING_HITL_APPROVAL' });
    expect(text).toContain('Current queue (2)');
    expect(text).toContain(fx.pendingMatches.body.items[0].id);
    expect(text).not.toMatch(/recruiter="/);
    expect(text).toContain('identity of the API account');
    expect(text).toMatch(/get_match/);
  });

  it('renders triage_approvals even when the API is down', async () => {
    ctx = await connect(() => ({ status: 503, body: { error: { code: 'UNAVAILABLE', message: 'down' } } }));
    const p = await ctx.client.getPrompt({ name: 'triage_approvals', arguments: {} });
    expect((p.messages[0]!.content as { text: string }).text).toMatch(/Could not pre-load the queue .*list_pending_approvals/);
  });

  it('renders job_status_report with job, funnel and reports', async () => {
    ctx = await connect(
      on('GET', `/jobs/${job.id}`, fx.job),
      on('GET', '/matches', fx.pendingMatches),
      on('GET', '/reports', fx.reports),
    );
    const p = await ctx.client.getPrompt({ name: 'job_status_report', arguments: { jobId: job.id } });
    const text = (p.messages[0]!.content as { text: string }).text;
    expect(text).toContain(`Job ${job.id}`);
    expect(text).toMatch(/Match funnel: PENDING_HITL_APPROVAL=2/);
    expect(text).toMatch(/Client reports:/);
    expect(ctx.calls.find((c) => c.path === '/api/matches')!.query).toEqual({ jobId: job.id });
  });
});
