import { cosineSimilarity, EMBEDDING_DIMENSIONS, MockLLMProvider, ValidationError } from '@platform/shared';
import { describe, expect, it } from 'vitest';
import { createTestContext } from '../../../core/container';
import { DecomposeToolInputSchema } from '../domain/decomposition';
import { mockDecompose, extractMinYears, extractSkills, detectRemotePolicy } from './mock-decomposer';
import { OnboardingAgent } from './onboarding-agent';
import { buildDecomposeUserPrompt, DECOMPOSE_TOOL_NAME, parseDecomposeUserPrompt } from './prompts';
import { BACKEND_JD, ML_JD } from '../testing/jds';

describe('mock JD decomposer (deterministic parser)', () => {
  it('extracts must/nice skills, years, remote policy and location from the text', () => {
    const out = mockDecompose(
      parseDecomposeUserPrompt(
        buildDecomposeUserPrompt({ title: 'Senior Backend Engineer', client: 'Acme Pay', rawDescription: BACKEND_JD, constraints: {} }),
      ),
    );
    expect(DecomposeToolInputSchema.safeParse(out).success).toBe(true);
    expect(out.mustHaveSkills).toEqual(expect.arrayContaining(['Go', 'PostgreSQL', 'Kubernetes', 'AWS', 'Distributed Systems']));
    expect(out.niceToHaveSkills).toEqual(expect.arrayContaining(['Kafka', 'Terraform', 'gRPC']));
    expect(out.niceToHaveSkills).not.toContain('Go');
    expect(out.minYearsExperience).toBe(5);
    expect(out.seniority).toBe('SENIOR');
    expect(out.location.remotePolicy).toBe('REMOTE');
    expect(out.location.timezones).toEqual(expect.arrayContaining(['UTC+1', 'CET']));
    expect(out.targetTitles[0]).toBe('Senior Backend Engineer');
    expect(out.targetTitles).toContain('Backend Engineer');
    expect(out.booleanQueries.some((q) => q.startsWith('site:linkedin.com/in'))).toBe(true);
    expect(out.rubric[0]!.criterion).toBe('Go proficiency');
    expect(out.summary).toContain('Acme Pay');
  });

  it('produces different, JD-specific output for a different JD', () => {
    const out = mockDecompose(
      parseDecomposeUserPrompt(
        buildDecomposeUserPrompt({ title: 'Machine Learning Engineer', client: 'Lumen Health', rawDescription: ML_JD, constraints: {} }),
      ),
    );
    expect(out.mustHaveSkills).toEqual(expect.arrayContaining(['Python', 'PyTorch', 'LLMs', 'RAG', 'Docker', 'GCP']));
    expect(out.niceToHaveSkills).toEqual(expect.arrayContaining(['MLOps', 'Airflow']));
    expect(out.minYearsExperience).toBe(3);
    expect(out.seniority).toBe('MID');
    expect(out.location).toMatchObject({ remotePolicy: 'HYBRID', city: 'London', country: 'United Kingdom' });
  });

  it('helpers behave on edge cases', () => {
    expect(extractMinYears('3-5 years of Python, 2+ yrs leading teams')).toBe(3);
    expect(extractMinYears('no numbers here')).toBeNull();
    expect(extractSkills('Must have React.\nNice to have: React Native').nice).toEqual(['React Native']);
    expect(detectRemotePolicy('Remote-first company')).toBe('REMOTE');
    expect(detectRemotePolicy('work in the office', 'hybrid')).toBe('HYBRID');
    expect(detectRemotePolicy('We sit together', null, true)).toBe('ONSITE');
  });
});

describe('OnboardingAgent', () => {
  it('decomposes via the structured tool call, embeds, and writes a SUCCESS AgentRun', async () => {
    const ctx = createTestContext();
    const agent = new OnboardingAgent({ llm: ctx.llm, agentRuns: ctx.agentRuns, clock: ctx.clock });
    const out = await agent.run({
      jobId: 'job_1',
      title: 'Senior Backend Engineer',
      client: 'Acme Pay',
      rawDescription: BACKEND_JD,
      constraints: { minYears: 6 },
    });

    expect(out.embedding).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(out.decomposition.criteria.minYearsExperience).toBe(6); // recruiter constraint wins over JD's 5
    expect(out.decomposition.rubric.reduce((s, r) => s + r.weight, 0)).toBeCloseTo(1, 9);

    expect(ctx.memory.AgentRun).toHaveLength(1);
    const run = ctx.memory.AgentRun[0]!;
    expect(run).toMatchObject({ agentName: 'OnboardingAgent', featureName: 'onboarding', jobId: 'job_1', status: 'SUCCESS' });
    expect(run.tokensUsed).toBeGreaterThan(0);
    const toolNames = (run.toolCallsJson as Array<{ name: string }>).map((t) => t.name);
    expect(toolNames).toEqual([DECOMPOSE_TOOL_NAME, 'generate_embedding']);

    const call = ctx.llm.calls[0]!.request;
    expect(call.toolChoice).toEqual({ name: DECOMPOSE_TOOL_NAME });
    expect(call.system).toMatch(/protected/);
  });

  it('embedding reflects the role: similar JDs are closer than unrelated ones', async () => {
    const ctx = createTestContext();
    const agent = new OnboardingAgent({ llm: ctx.llm, agentRuns: ctx.agentRuns });
    const mk = (title: string, jd: string) =>
      agent.run({ jobId: title, title, client: 'X', rawDescription: jd, constraints: {} }).then((o) => o.embedding);
    const a = await mk('Senior Backend Engineer', BACKEND_JD);
    const b = await mk('Backend Engineer', BACKEND_JD.replace('Kubernetes and AWS', 'Kubernetes and GCP'));
    const c = await mk('Machine Learning Engineer', ML_JD);
    expect(cosineSimilarity(a, b)).toBeGreaterThan(cosineSimilarity(a, c));
  });

  it('writes a FAILED AgentRun and rethrows when the model returns invalid structured output', async () => {
    const llm = new MockLLMProvider();
    llm.onTool(DECOMPOSE_TOOL_NAME, () => ({ booleanQueries: [], targetTitles: [] }));
    const ctx = createTestContext({ llm });
    const agent = new OnboardingAgent({ llm, agentRuns: ctx.agentRuns });
    await expect(
      agent.run({ jobId: 'j', title: 'T', client: 'C', rawDescription: BACKEND_JD, constraints: {} }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(ctx.memory.AgentRun[0]).toMatchObject({ status: 'FAILED', jobId: 'j' });
  });
});
