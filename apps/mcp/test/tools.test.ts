import { afterEach, describe, expect, it } from 'vitest';
import { ACTOR, always, connect, fx, on, type Call } from './helpers';

const ok = (body: unknown, status = 200) => ({ status, body });
const job = fx.job.body;
const match = fx.match.body;
const batch = fx.batch.body;
const report = fx.report.body;

let ctx: Awaited<ReturnType<typeof connect>> | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

const EXPECTED_TOOLS = [
  'list_jobs',
  'get_job',
  'create_job',
  'set_job_status',
  'run_sourcing_batch',
  'list_sourcing_batches',
  'get_sourcing_batch',
  'list_pending_approvals',
  'get_match',
  'approve_match',
  'reject_match',
  'list_reports',
  'get_report',
  'signoff_report',
  'record_hiring_decision',
  'get_hitl_settings',
  'set_hitl_gate2',
  'get_pipeline_summary',
  'get_agent_trace',
];

describe('tool catalogue + annotations', () => {
  it('registers every tool with a description, input schema and annotations', async () => {
    ctx = await connect();
    const { tools } = await ctx.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...EXPECTED_TOOLS].sort());
    for (const t of tools) {
      expect(t.description, t.name).toBeTruthy();
      expect(t.inputSchema.type).toBe('object');
      expect(t.annotations, t.name).toBeDefined();
      expect(typeof t.annotations!.readOnlyHint, t.name).toBe('boolean');
      expect(typeof t.annotations!.destructiveHint, t.name).toBe('boolean');
      expect(typeof t.annotations!.idempotentHint, t.name).toBe('boolean');
    }
  });

  it('marks reads read-only and state changes correctly', async () => {
    ctx = await connect();
    const { tools } = await ctx.client.listTools();
    const a = Object.fromEntries(tools.map((t) => [t.name, t.annotations!]));
    const reads = EXPECTED_TOOLS.filter((n) => /^(list_|get_)/.test(n));
    for (const n of reads) expect(a[n], n).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true });
    const writes = EXPECTED_TOOLS.filter((n) => !reads.includes(n));
    for (const n of writes) expect(a[n]!.readOnlyHint, n).toBe(false);
    for (const n of ['reject_match', 'record_hiring_decision', 'set_job_status', 'set_hitl_gate2']) {
      expect(a[n]!.destructiveHint, n).toBe(true);
    }
    for (const n of ['create_job', 'approve_match', 'signoff_report', 'run_sourcing_batch']) {
      expect(a[n]!.destructiveHint, n).toBe(false);
      expect(a[n]!.idempotentHint, n).toBe(false);
    }
    expect(a.approve_match!.openWorldHint).toBe(true); // triggers outreach to a real person
    expect(a.set_hitl_gate2!.idempotentHint).toBe(true);
  });
});

interface Case {
  tool: string;
  args: Record<string, unknown>;
  expect: Partial<Pick<Call, 'method' | 'path' | 'query' | 'body'>>;
  reply: { status: number; body: unknown };
  text: RegExp;
}

const cases: Case[] = [
  { tool: 'list_jobs', args: { state: 'ACTIVE_SOURCING', limit: 5 }, expect: { method: 'GET', path: '/api/jobs', query: { state: 'ACTIVE_SOURCING', limit: '5' } }, reply: fx.jobs, text: /Jobs \(2\)/ },
  { tool: 'get_job', args: { jobId: job.id }, expect: { method: 'GET', path: `/api/jobs/${job.id}` }, reply: fx.job, text: new RegExp(`Job ${job.id}`) },
  {
    tool: 'create_job',
    args: { title: 'Staff Engineer', client: 'Acme', rawDescription: 'x'.repeat(60), constraints: { location: 'Berlin', remote: 'HYBRID', minYears: 5 } },
    expect: {
      method: 'POST',
      path: '/api/jobs',
      body: { title: 'Staff Engineer', client: 'Acme', rawDescription: 'x'.repeat(60), constraints: { location: 'Berlin', remote: 'HYBRID', minYears: 5 }, createdBy: ACTOR },
    },
    reply: ok({ ...job, onboardingError: null }, 201),
    text: /Created job/,
  },
  { tool: 'set_job_status', args: { jobId: job.id, status: 'PAUSED', reason: 'client hold' }, expect: { method: 'PATCH', path: `/api/jobs/${job.id}/status`, body: { status: 'PAUSED', actor: ACTOR, reason: 'client hold' } }, reply: ok({ ...job, state: 'PAUSED' }), text: /is now PAUSED/ },
  { tool: 'run_sourcing_batch', args: { jobIds: [job.id] }, expect: { method: 'POST', path: '/api/sourcing/batches/run', body: { jobIds: [job.id], requestedBy: ACTOR } }, reply: ok({ ...batch, status: 'PENDING' }, 201), text: /Started sourcing batch/ },
  { tool: 'run_sourcing_batch', args: {}, expect: { method: 'POST', path: '/api/sourcing/batches/run', body: { requestedBy: ACTOR } }, reply: ok(batch, 201), text: /Started sourcing batch/ },
  { tool: 'list_sourcing_batches', args: { limit: 2 }, expect: { method: 'GET', path: '/api/sourcing/batches', query: { limit: '2' } }, reply: fx.batches, text: /Sourcing batches/ },
  { tool: 'get_sourcing_batch', args: { batchId: batch.id }, expect: { method: 'GET', path: `/api/sourcing/batches/${batch.id}` }, reply: fx.batch, text: new RegExp(batch.id) },
  { tool: 'list_pending_approvals', args: { jobId: job.id }, expect: { method: 'GET', path: '/api/matches', query: { jobId: job.id, state: 'PENDING_HITL_APPROVAL' } }, reply: fx.pendingMatches, text: /Pending approvals \(2\)/ },
  { tool: 'get_match', args: { matchId: match.id }, expect: { method: 'GET', path: `/api/matches/${match.id}` }, reply: fx.match, text: /Overall \d+\/100/ },
  { tool: 'approve_match', args: { matchId: match.id, recruiter: 'r@agency.test', note: 'great fit' }, expect: { method: 'POST', path: `/api/matches/${match.id}/approve`, body: { recruiter: 'r@agency.test', note: 'great fit' } }, reply: ok({ ...match, approvedBy: 'r@agency.test' }), text: /Approved match/ },
  { tool: 'reject_match', args: { matchId: match.id, recruiter: 'r@agency.test', reason: 'no NLP' }, expect: { method: 'POST', path: `/api/matches/${match.id}/reject`, body: { recruiter: 'r@agency.test', reason: 'no NLP' } }, reply: ok({ ...match, state: 'REJECTED' }), text: /Rejected match .* REJECTED/ },
  { tool: 'list_reports', args: { status: 'PENDING_SIGNOFF', jobId: job.id }, expect: { method: 'GET', path: '/api/reports', query: { status: 'PENDING_SIGNOFF', jobId: job.id } }, reply: fx.reports, text: /Reports \(1\)/ },
  { tool: 'get_report', args: { reportId: report.id }, expect: { method: 'GET', path: `/api/reports/${report.id}` }, reply: fx.report, text: /Report .* for match/ },
  { tool: 'signoff_report', args: { reportId: report.matchId, recruiter: 'r@agency.test' }, expect: { method: 'POST', path: `/api/reports/${report.matchId}/signoff`, body: { recruiter: 'r@agency.test' } }, reply: ok({ ...report, status: 'DELIVERED' }), text: /Signed off .* DELIVERED/ },
  { tool: 'record_hiring_decision', args: { reportId: report.id, decision: 'HIRED' }, expect: { method: 'POST', path: `/api/reports/${report.id}/decision`, body: { decision: 'HIRED', decidedBy: 'client' } }, reply: ok({ ...report, decision: 'HIRED' }), text: /Recorded decision HIRED/ },
  { tool: 'get_hitl_settings', args: {}, expect: { method: 'GET', path: '/api/settings/hitl' }, reply: fx.hitl, text: /gate 2 is (ENABLED|DISABLED)/ },
  { tool: 'set_hitl_gate2', args: { enabled: false }, expect: { method: 'PUT', path: '/api/settings/hitl', body: { gate2Enabled: false, updatedBy: ACTOR } }, reply: ok({ gate2Enabled: false }), text: /now DISABLED/ },
  { tool: 'get_pipeline_summary', args: {}, expect: { method: 'GET', path: '/api/pipeline/summary' }, reply: fx.pipelineSummary, text: /Matches: .*PENDING_HITL_APPROVAL=/ },
  { tool: 'get_agent_trace', args: { jobId: job.id, batchId: 'b1', limit: 3 }, expect: { method: 'GET', path: '/api/agent-runs', query: { jobId: job.id, batchId: 'b1', limit: '3' } }, reply: fx.agentRuns, text: /Agent runs/ },
];

describe('request mapping', () => {
  it.each(cases.map((c, i) => [`${c.tool} #${i}`, c] as const))('%s', async (_label, c) => {
    ctx = await connect(always(c.reply));
    const res = await ctx.callTool(c.tool, c.args);
    expect(res.isError, ctx.textOf(res)).toBeFalsy();
    expect(ctx.calls).toHaveLength(1);
    const call = ctx.calls[0]!;
    expect(call.method).toBe(c.expect.method);
    expect(call.path).toBe(c.expect.path);
    if (c.expect.query) expect(call.query).toEqual(c.expect.query);
    if (c.expect.body !== undefined) expect(call.body).toEqual(c.expect.body);
    expect(ctx.textOf(res)).toMatch(c.text);
    expect(res.structuredContent).toBeTypeOf('object');
  });

  it('defaults get_agent_trace to 20 rows and summarises tool calls unless verbose', async () => {
    ctx = await connect(on('GET', '/agent-runs', fx.agentRuns));
    const res = await ctx.callTool('get_agent_trace', {});
    expect(ctx.calls[0]!.query).toEqual({ limit: '20' });
    const rows = (res.structuredContent as { items: Record<string, unknown>[] }).items;
    expect(rows.length).toBe(fx.agentRuns.body.items.length);
    for (const r of rows) {
      expect(r).not.toHaveProperty('toolCalls');
      expect(r).not.toHaveProperty('toolCallsJson');
      expect(r).not.toHaveProperty('input');
      expect(r).not.toHaveProperty('output');
      expect(r.tools).toBeInstanceOf(Array);
    }
    const verbose = await ctx.callTool('get_agent_trace', { verbose: true });
    const vrows = (verbose.structuredContent as { items: Record<string, unknown>[] }).items;
    expect(vrows[0]).toHaveProperty('toolCalls');
  });

  it('URL-encodes ids in paths', async () => {
    ctx = await connect(always(fx.job));
    await ctx.callTool('get_job', { jobId: 'a/b c' });
    expect(ctx.calls[0]!.path).toBe('/api/jobs/a%2Fb%20c');
  });

  it('rejects invalid arguments before calling the API', async () => {
    ctx = await connect(always(fx.job));
    const res = await ctx.callTool('create_job', { title: 'X', client: 'Acme', rawDescription: 'short' });
    expect(res.isError).toBe(true);
    const res2 = await ctx.callTool('approve_match', { matchId: match.id });
    expect(res2.isError).toBe(true);
    expect(ctx.calls).toHaveLength(0);
  });
});

describe('error mapping', () => {
  it('maps 404 NOT_FOUND to an isError result with a hint', async () => {
    ctx = await connect(always(fx.errors.notFound));
    const res = await ctx.callTool('get_match', { matchId: 'does-not-exist' });
    expect(res.isError).toBe(true);
    expect(ctx.textOf(res)).toContain("Platform API error 404 NOT_FOUND: Match 'does-not-exist' not found");
    expect(ctx.textOf(res)).toContain('Hint:');
    expect(res.structuredContent).toEqual({ error: { status: 404, code: 'NOT_FOUND', message: "Match 'does-not-exist' not found" } });
  });

  it('maps 409 CONFLICT (approve a non-pending match) with details', async () => {
    ctx = await connect(always(fx.errors.conflict));
    const res = await ctx.callTool('approve_match', { matchId: 'm1', recruiter: 'r@agency.test' });
    expect(res.isError).toBe(true);
    expect(ctx.textOf(res)).toMatch(/409 CONFLICT: Match is OUTREACH_SENT/);
    expect(ctx.textOf(res)).toContain('"state":"OUTREACH_SENT"');
  });

  it('maps 409 INVALID_TRANSITION for job status changes', async () => {
    ctx = await connect(always(fx.errors.invalidTransition));
    const res = await ctx.callTool('set_job_status', { jobId: job.id, status: 'DRAFT' });
    expect(res.isError).toBe(true);
    expect(ctx.textOf(res)).toMatch(/409 INVALID_TRANSITION/);
  });

  it('maps 400 VALIDATION_ERROR with field details', async () => {
    ctx = await connect(always(fx.errors.validation));
    const res = await ctx.callTool('create_job', { title: 'Engineer', client: 'Acme', rawDescription: 'y'.repeat(50) });
    expect(res.isError).toBe(true);
    expect(ctx.textOf(res)).toMatch(/400 VALIDATION_ERROR/);
    expect(ctx.textOf(res)).toContain('rawDescription');
  });

  it('maps a 500 without an error envelope', async () => {
    ctx = await connect(always({ status: 500, body: 'upstream exploded' }));
    const res = await ctx.callTool('get_pipeline_summary');
    expect(res.isError).toBe(true);
    expect(ctx.textOf(res)).toMatch(/500 HTTP_500: upstream exploded/);
  });

  it('maps a list endpoint with the wrong envelope to BAD_RESPONSE', async () => {
    ctx = await connect(always({ status: 200, body: [1, 2] }));
    const res = await ctx.callTool('list_jobs');
    expect(res.isError).toBe(true);
    expect(ctx.textOf(res)).toMatch(/BAD_RESPONSE/);
  });
});

describe('PII safety of get_match / list_pending_approvals', () => {
  // Simulates an API regression that leaks contact details: the MCP layer must still not surface them.
  const leaky = {
    ...match,
    fullName: 'Ada Lovelace',
    email: 'ada@example.com',
    candidate: { ...match.candidate, email: 'ada@example.com', phone: '+44 20 7946 0958', links: ['https://linkedin.com/in/ada'] },
    summary: 'Contact ada@example.com or +44 20 7946 0958, see https://github.com/ada',
    redactedProfile: {
      ...match.redactedProfile,
      fields: { ...match.redactedProfile.fields, fullName: 'Ada Lovelace', location: 'London', email: 'ada@example.com' },
      redactions: [{ type: 'EMAIL', valueHash: 'deadbeefdeadbeef' }],
    },
  };

  it('never returns names, contact details, links or redaction hashes', async () => {
    ctx = await connect(always({ status: 200, body: leaky }));
    const res = await ctx.callTool('get_match', { matchId: match.id });
    const everything = JSON.stringify(res);
    for (const secret of ['Ada Lovelace', 'ada@example.com', '7946', 'linkedin.com', 'github.com/ada', 'deadbeef', 'London']) {
      expect(everything, secret).not.toContain(secret);
    }
    expect(everything).toContain('[REDACTED_EMAIL]');
    const data = res.structuredContent as Record<string, any>;
    expect(data.candidate).toEqual({ headline: match.candidate.headline, yearsExperience: match.candidate.yearsExperience, skills: match.candidate.skills });
    expect(data.redactedProfile.redactionCounts).toEqual({ EMAIL: 1 });
    // The real fixture's evidence and rubric still come through.
    expect(data.rubricScores.length).toBe(match.rubricScores.length);
    expect(data.evidence.length).toBe(match.evidence.length);
  });

  it('keeps list rows blind too', async () => {
    ctx = await connect(always({ status: 200, body: { items: [leaky] } }));
    const res = await ctx.callTool('list_pending_approvals', {});
    const everything = JSON.stringify(res);
    for (const secret of ['Ada Lovelace', 'ada@example.com', '7946', 'github.com/ada']) expect(everything, secret).not.toContain(secret);
  });

  it('passes the real (already blind) fixture through without losing scoring data', async () => {
    ctx = await connect(always(fx.match));
    const res = await ctx.callTool('get_match', { matchId: match.id });
    const text = ctx.textOf(res);
    expect(text).toContain(match.candidate.headline);
    expect(text).toMatch(/Hard constraints:/);
    expect(text).toMatch(/Evidence:/);
    // The API's rendered profile text is not forwarded; only structured redacted fields are.
    expect((res.structuredContent as Record<string, any>).redactedProfile).not.toHaveProperty('text');
  });
});
