/**
 * ClientFeedbackAgent (Agent 6): synthesises the blind match result, the interview Caliber Score and
 * verbatim transcript highlights into an executive Client Brief via the `compose_client_brief` tool.
 * Numeric facts are injected by the service (never model-generated); the model writes the narrative,
 * picks highlights and proposes a hiring action, which is then verified and reconciled with policy.
 */
import { BaseAgent, MockLLMProvider, defineTool, z, type AgentExecution, type LLMProvider } from '@platform/shared';
import {
  locateQuote,
  pickHighlightQuotes,
  reconcileRecommendation,
  compositeScore,
  cleanQuote,
} from '../domain/policy';
import {
  DIMENSION_LABELS,
  FEATURE_NAME,
  HIRING_RECOMMENDATIONS,
  HiringRecommendation,
  normaliseDimension,
  to100,
  type BriefRisk,
  type CaliberSnapshotDTO,
  type JobSnapshotDTO,
  type MatchSnapshotDTO,
  type TranscriptHighlight,
  type TranscriptLineDTO,
} from '../domain/types';

export const COMPOSE_CLIENT_BRIEF_TOOL = 'compose_client_brief';

export const composeClientBriefTool = defineTool({
  name: COMPOSE_CLIENT_BRIEF_TOOL,
  description:
    'Compose the executive Client Brief for a scored candidate. Quotes in transcriptHighlights MUST be copied verbatim from CANDIDATE lines of the transcript.',
  schema: z.object({
    headline: z.string().min(1).max(240),
    executiveSummary: z.string().min(1).max(1500),
    topStrengths: z.array(z.string().min(1)).max(6),
    risks: z
      .array(
        z.object({
          risk: z.string().min(1),
          severity: z.enum(['LOW', 'MEDIUM', 'HIGH']),
          mitigation: z.string().default(''),
        }),
      )
      .max(6),
    transcriptHighlights: z
      .array(
        z.object({
          quote: z.string().min(1),
          turn: z.number().int().nullable().optional(),
          dimension: z.string().default('general'),
          whyItMatters: z.string().default(''),
        }),
      )
      .max(8),
    recommendation: z.enum(HIRING_RECOMMENDATIONS),
    recommendationRationale: z.string().min(1),
  }),
});
export type ComposeClientBriefOutput = z.infer<typeof composeClientBriefTool.schema>;

export interface ClientFeedbackAgentInput {
  candidate: { candidateId: string; firstName: string };
  job: JobSnapshotDTO;
  match: MatchSnapshotDTO;
  caliber: CaliberSnapshotDTO;
  /** PII-scrubbed transcript (surname/email/phone redacted). */
  transcript: TranscriptLineDTO[];
  policyRecommendation: HiringRecommendation;
}

export interface ClientFeedbackAgentOutput {
  headline: string;
  executiveSummary: string;
  topStrengths: string[];
  risks: BriefRisk[];
  transcriptHighlights: TranscriptHighlight[];
  recommendation: HiringRecommendation;
  recommendationRationale: string;
  policyRecommendation: HiringRecommendation;
  highlightVerification: { proposed: number; verified: number; dropped: string[] };
}

export const CLIENT_FEEDBACK_SYSTEM_PROMPT = `You are ClientFeedbackAgent, an executive search partner writing a concise Client Brief for a hiring manager.
Rules:
- Use ONLY the facts provided. Never invent scores, employers, or quotes.
- Refer to the candidate by first name only. Never include surnames, emails, phone numbers, age, gender or photos.
- transcriptHighlights: 3-5 quotes copied VERBATIM from CANDIDATE lines of the transcript (no paraphrase), each with the turn number and the caliber dimension it evidences.
- recommendation: ADVANCE_TO_FINAL | HOLD | DO_NOT_ADVANCE. A policy recommendation is provided; deviate only with an explicit rationale.
- Risks must be concrete and paired with a mitigation (e.g. a focused final-round probe).
Respond by calling the compose_client_brief tool.`;

const FACTS_OPEN = '<<BRIEF_FACTS>>';
const FACTS_CLOSE = '<<END_BRIEF_FACTS>>';

export function buildUserPrompt(input: ClientFeedbackAgentInput): string {
  const facts = {
    candidate: input.candidate,
    job: input.job,
    blindMatch: {
      score: input.match.overallScore,
      verdict: input.match.verdict,
      rubric: input.match.rubric,
      gaps: input.match.gaps,
    },
    interview: {
      caliberScore: input.caliber.caliberScore,
      dimensions: input.caliber.dimensions,
      strengths: input.caliber.strengths,
      redFlags: input.caliber.redFlags,
      evidence: input.caliber.evidence,
      summary: input.caliber.summary,
    },
    policyRecommendation: input.policyRecommendation,
    transcript: input.transcript,
  };
  return `Compose the Client Brief from these facts.\n${FACTS_OPEN}\n${JSON.stringify(facts)}\n${FACTS_CLOSE}`;
}

export class ClientFeedbackAgent extends BaseAgent<ClientFeedbackAgentInput, ClientFeedbackAgentOutput> {
  readonly name = 'ClientFeedbackAgent';
  readonly featureName = FEATURE_NAME;

  protected async execute(input: ClientFeedbackAgentInput, exec: AgentExecution): Promise<ClientFeedbackAgentOutput> {
    const draft = await exec.structured(composeClientBriefTool, {
      system: CLIENT_FEEDBACK_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: buildUserPrompt(input) }],
      temperature: 0.2,
      maxTokens: 2000,
      metadata: { agent: this.name },
    });

    // 1) Highlight verification: keep only quotes found verbatim in the transcript (max 5).
    const verified: TranscriptHighlight[] = [];
    const dropped: string[] = [];
    for (const h of draft.transcriptHighlights) {
      const quote = cleanQuote(h.quote);
      const hit = locateQuote(quote, input.transcript);
      if (!hit || verified.length >= 5 || verified.some((v) => v.turn === hit.turn)) {
        if (!hit) dropped.push(quote);
        continue;
      }
      verified.push({ quote, turn: hit.turn, dimension: h.dimension, whyItMatters: h.whyItMatters, verified: true });
    }
    // Back-fill from deterministic verbatim picks so the brief carries 3-5 highlights when the transcript allows.
    if (verified.length < 3) {
      const extra = pickHighlightQuotes(
        input.transcript,
        input.caliber.evidence,
        5 - verified.length,
        verified.map((v) => v.quote),
      ).filter((p) => !verified.some((v) => v.turn === p.turn));
      for (const p of extra) {
        if (verified.length >= 5) break;
        verified.push({
          quote: p.quote,
          turn: p.turn,
          dimension: p.dimension ?? 'general',
          whyItMatters: 'Representative verbatim answer selected from the interview transcript.',
          verified: true,
        });
      }
    }
    verified.sort((a, b) => (a.turn ?? 0) - (b.turn ?? 0));
    const highlightVerification = { proposed: draft.transcriptHighlights.length, verified: verified.length, dropped };
    exec.recordToolCall({
      id: `verify_${input.match.matchId}`,
      name: 'verify_transcript_highlights',
      input: { proposed: draft.transcriptHighlights.map((h) => h.quote) },
      output: highlightVerification,
    });

    // 2) Recommendation guardrail.
    const recommendation = reconcileRecommendation(draft.recommendation, input.policyRecommendation);
    const overridden = recommendation !== draft.recommendation;
    exec.recordToolCall({
      id: `policy_${input.match.matchId}`,
      name: 'apply_recommendation_policy',
      input: { proposed: draft.recommendation, policy: input.policyRecommendation },
      output: { final: recommendation, overridden },
    });

    return {
      headline: draft.headline,
      executiveSummary: draft.executiveSummary,
      topStrengths: draft.topStrengths.slice(0, 5),
      risks: draft.risks.slice(0, 5).map((r) => ({ risk: r.risk, severity: r.severity, mitigation: r.mitigation })),
      transcriptHighlights: verified,
      recommendation,
      recommendationRationale: overridden
        ? `${draft.recommendationRationale} (Adjusted to ${recommendation} by the scoring policy guardrail.)`
        : draft.recommendationRationale,
      policyRecommendation: input.policyRecommendation,
      highlightVerification,
    };
  }

  protected override summarizeInput(input: ClientFeedbackAgentInput): unknown {
    return {
      candidateId: input.candidate.candidateId,
      jobId: input.job.jobId,
      matchId: input.match.matchId,
      sessionId: input.caliber.sessionId,
      transcriptLines: input.transcript.length,
      policyRecommendation: input.policyRecommendation,
    };
  }
}

// ---------------------------------------------------------------------------
// Deterministic mock (MOCK_LLM_MODE): realistic brief derived purely from the supplied facts.
// ---------------------------------------------------------------------------

const REC_LABEL: Record<HiringRecommendation, string> = {
  ADVANCE_TO_FINAL: 'Advance to final round',
  HOLD: 'Hold pending further signal',
  DO_NOT_ADVANCE: 'Do not advance',
};

export function mockComposeClientBrief(userMessage: string): ComposeClientBriefOutput {
  const start = userMessage.indexOf(FACTS_OPEN);
  const end = userMessage.indexOf(FACTS_CLOSE);
  const facts = JSON.parse(
    start >= 0 && end > start ? userMessage.slice(start + FACTS_OPEN.length, end) : '{}',
  ) as Partial<{
    candidate: { firstName: string };
    job: JobSnapshotDTO;
    blindMatch: { score: number | null; verdict: string | null; rubric: MatchSnapshotDTO['rubric']; gaps: string[] };
    interview: Omit<CaliberSnapshotDTO, 'sessionId' | 'completedAt'>;
    policyRecommendation: HiringRecommendation;
    transcript: TranscriptLineDTO[];
  }>;

  const name = facts.candidate?.firstName ?? 'The candidate';
  const title = facts.job?.title ?? 'the role';
  const client = facts.job?.client ?? 'the client';
  const caliber = facts.interview?.caliberScore ?? null;
  const matchScore = facts.blindMatch?.score ?? null;
  const verdict = facts.blindMatch?.verdict ?? 'UNSCORED';
  const rec = facts.policyRecommendation ?? HiringRecommendation.HOLD;
  const dims = facts.interview?.dimensions ?? ({} as Record<string, number | null>);
  const strengths = facts.interview?.strengths ?? [];
  const redFlags = facts.interview?.redFlags ?? [];
  const gaps = facts.blindMatch?.gaps ?? [];
  const transcript = facts.transcript ?? [];
  const composite = compositeScore(matchScore, caliber);

  const dimEntries = Object.entries(dims).filter((e): e is [string, number] => typeof e[1] === 'number');
  const best = [...dimEntries].sort((a, b) => b[1] - a[1])[0];
  const weakest = [...dimEntries].sort((a, b) => a[1] - b[1])[0];
  const labelOf = (k: string) => DIMENSION_LABELS[normaliseDimension(k) ?? 'roleFit'] ?? k;

  const rubricStrengths = (facts.blindMatch?.rubric ?? [])
    .filter((r) => typeof r.score === 'number' && (to100(r.score) ?? 0) >= 75)
    .map((r) => `Strong ${r.label} alignment in blind screening (${to100(r.score)}/100)`);
  const topStrengths = [...strengths, ...rubricStrengths].slice(0, 4);
  if (topStrengths.length === 0 && best) topStrengths.push(`${labelOf(best[0])} was the strongest interview dimension (${best[1]}/100)`);

  const risks: ComposeClientBriefOutput['risks'] = [];
  for (const f of redFlags.slice(0, 3)) {
    risks.push({ risk: f, severity: redFlags.length >= 2 ? 'HIGH' : 'MEDIUM', mitigation: 'Probe directly in the final round with a scenario-based question.' });
  }
  for (const g of gaps.slice(0, 2)) {
    risks.push({ risk: `Skill gap flagged in screening: ${g}`, severity: 'MEDIUM', mitigation: `Validate ${g} depth with a short technical exercise.` });
  }
  if (weakest && weakest[1] < 65) {
    risks.push({ risk: `${labelOf(weakest[0])} scored ${weakest[1]}/100 in the interview`, severity: weakest[1] < 50 ? 'HIGH' : 'MEDIUM', mitigation: 'Calibrate with a reference check focused on this area.' });
  }
  if (risks.length === 0) risks.push({ risk: 'No material risks surfaced in screening or interview', severity: 'LOW', mitigation: 'Standard reference checks.' });

  const picks = pickHighlightQuotes(transcript, facts.interview?.evidence ?? [], 5);
  const transcriptHighlights = picks.map((p) => {
    const dim = p.dimension ? labelOf(p.dimension) : best ? labelOf(best[0]) : 'General';
    return { quote: p.quote, turn: p.turn, dimension: dim, whyItMatters: `Evidence of ${dim.toLowerCase()} in the candidate's own words (turn ${p.turn}).` };
  });

  const scoreLine = `Caliber ${caliber ?? 'n/a'}/100 · Blind match ${matchScore === null ? 'n/a' : Math.round(matchScore)}/100 (${verdict})`;
  const headline = `${name} for ${title} at ${client}: ${REC_LABEL[rec]} - ${scoreLine}`;
  const executiveSummary = [
    `${name} was surfaced by blind, PII-redacted screening as ${verdict.replace(/_/g, ' ').toLowerCase()} for ${title}${matchScore === null ? '' : ` with a match score of ${Math.round(matchScore)}/100`}.`,
    `In a ${transcript.filter((l) => l.role === 'CANDIDATE').length}-answer adaptive chat interview ${name} earned a Caliber Score of ${caliber ?? 'n/a'}/100${best ? `, strongest in ${labelOf(best[0])} (${best[1]})` : ''}${weakest && weakest !== best ? ` and weakest in ${labelOf(weakest[0])} (${weakest[1]})` : ''}.`,
    composite === null ? '' : `Composite score (40% match / 60% interview): ${composite}/100.`,
  ]
    .filter(Boolean)
    .join(' ');

  const rationale =
    rec === 'ADVANCE_TO_FINAL'
      ? `Interview caliber (${caliber}) and blind match (${matchScore === null ? 'n/a' : Math.round(matchScore)}) both clear the bar with ${redFlags.length === 0 ? 'no' : 'limited'} red flags; recommend a final-round panel focused on ${weakest ? labelOf(weakest[0]).toLowerCase() : 'role fit'}.`
      : rec === 'HOLD'
        ? `Mixed signal: composite ${composite ?? 'n/a'}/100${redFlags.length ? ` with ${redFlags.length} red flag(s)` : ''}. Hold while stronger pipeline candidates are reviewed, or run a targeted follow-up on ${weakest ? labelOf(weakest[0]).toLowerCase() : 'open gaps'}.`
        : `Caliber ${caliber ?? 'n/a'}/100${verdict === 'REJECT' ? ' and a REJECT screening verdict' : ''}${redFlags.length ? ` with ${redFlags.length} red flag(s)` : ''} fall below the advancement bar for ${title}.`;

  return {
    headline,
    executiveSummary,
    topStrengths,
    risks: risks.slice(0, 5),
    transcriptHighlights,
    recommendation: rec,
    recommendationRationale: rationale,
  };
}


/** Registers the deterministic mock output unless a test/host already registered one. */
export function registerClientFeedbackMocks(llm: LLMProvider): void {
  if (llm instanceof MockLLMProvider && !llm.hasToolHandler(COMPOSE_CLIENT_BRIEF_TOOL)) {
    llm.onTool(COMPOSE_CLIENT_BRIEF_TOOL, ({ lastUserMessage }) => mockComposeClientBrief(lastUserMessage));
  }
}
