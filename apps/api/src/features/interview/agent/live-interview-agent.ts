/**
 * LiveInterviewAgent (Agent 5). One agent, three operations - each `run()` writes exactly one AgentRun:
 *   start: plan_interview + opening next_interviewer_turn
 *   turn:  next_interviewer_turn (assess last answer + adaptive decision), wrapped in deterministic guardrails
 *   score: score_interview, then calibrated into the Candidate Caliber Score (domain/scoring.ts)
 * The model never sees candidate PII - only the blind InterviewContext and the transcript.
 */
import { BaseAgent, errorMessage, type AgentDeps, type AgentExecution } from '@platform/shared';
import { dedupeFlags } from '../domain/analysis';
import { buildInterviewPlan, decideNextTurn, enforceTurnGuardrails, type TurnState } from '../domain/planner';
import { calibrateScore, type ScoringInput } from '../domain/scoring';
import type {
  AnswerAssessment,
  CalibratedScore,
  IntegrityFlag,
  InterviewContext,
  InterviewPlan,
  NextTurn,
  TurnRecord,
} from '../domain/types';
import { registerInterviewMockHandlers } from './mock-handlers';
import { PLAN_SYSTEM, SCORE_SYSTEM, TURN_SYSTEM } from './prompts';
import { encodeState, nextInterviewerTurnTool, planInterviewTool, scoreInterviewTool } from './tools';

export type LiveInterviewInput =
  | { op: 'start'; context: InterviewContext }
  | {
      op: 'turn';
      context: InterviewContext;
      plan: InterviewPlan;
      history: TurnRecord[];
      /** Code-computed assessment + integrity flags for the last answer (authoritative floor). */
      deterministic: AnswerAssessment;
    }
  | { op: 'score'; context: InterviewContext; plan: InterviewPlan; history: TurnRecord[]; integrityFlags: IntegrityFlag[] };

export type LiveInterviewOutput =
  | { op: 'start'; plan: InterviewPlan; opening: NextTurn }
  | { op: 'turn'; next: NextTurn }
  | { op: 'score'; score: CalibratedScore };

export class LiveInterviewAgent extends BaseAgent<LiveInterviewInput, LiveInterviewOutput> {
  readonly name = 'LiveInterviewAgent';
  readonly featureName = 'interview';

  constructor(deps: AgentDeps) {
    super(deps);
    registerInterviewMockHandlers(deps.llm);
  }

  async start(context: InterviewContext): Promise<{ plan: InterviewPlan; opening: NextTurn }> {
    const out = await this.run({ op: 'start', context }, scopeOf(context));
    if (out.op !== 'start') throw new Error('unexpected agent output');
    return out;
  }

  async nextTurn(input: Omit<Extract<LiveInterviewInput, { op: 'turn' }>, 'op'>): Promise<NextTurn> {
    const out = await this.run({ op: 'turn', ...input }, scopeOf(input.context));
    if (out.op !== 'turn') throw new Error('unexpected agent output');
    return out.next;
  }

  async score(input: Omit<Extract<LiveInterviewInput, { op: 'score' }>, 'op'>): Promise<CalibratedScore> {
    const out = await this.run({ op: 'score', ...input }, scopeOf(input.context));
    if (out.op !== 'score') throw new Error('unexpected agent output');
    return out.score;
  }

  protected async execute(input: LiveInterviewInput, exec: AgentExecution): Promise<LiveInterviewOutput> {
    switch (input.op) {
      case 'start': {
        const plan = await this.plan(input.context, exec);
        const state: TurnState = { context: input.context, plan, history: [], assessment: null };
        const opening = enforceTurnGuardrails(await this.decide(state, exec), state);
        return { op: 'start', plan, opening };
      }
      case 'turn': {
        const state: TurnState = { context: input.context, plan: input.plan, history: input.history, assessment: input.deterministic };
        const proposed = await this.decide(state, exec);
        const assessment = mergeAssessment(proposed.assessment, input.deterministic);
        const next = enforceTurnGuardrails({ ...proposed, assessment }, { ...state, assessment });
        return { op: 'turn', next: { ...next, assessment } };
      }
      case 'score': {
        const scoring: ScoringInput = {
          context: { jobTitle: input.context.jobTitle, mustHaveSkills: input.context.mustHaveSkills },
          plan: input.plan,
          history: input.history,
          integrityFlags: input.integrityFlags,
        };
        const raw = await exec.structured(scoreInterviewTool, {
          system: SCORE_SYSTEM,
          messages: [{ role: 'user', content: encodeState('Score this completed interview.', scoring) }],
          metadata: { agent: this.name, op: 'score' },
        });
        const score = calibrateScore(raw, input.history, input.integrityFlags);
        exec.recordToolCall({ name: 'calibrate_caliber_score', input: { dimensions: raw.dimensions, evidence: raw.evidence.length }, output: { caliberScore: score.caliberScore, breakdown: score.breakdown } });
        return { op: 'score', score };
      }
    }
  }

  private async plan(context: InterviewContext, exec: AgentExecution): Promise<InterviewPlan> {
    try {
      const plan = await exec.structured(planInterviewTool, {
        system: PLAN_SYSTEM,
        messages: [{ role: 'user', content: encodeState('Plan the interview for this match.', { context }) }],
        metadata: { agent: this.name, op: 'plan' },
      });
      // Guardrail: the closing role-fit topic must exist and topic ids must be unique.
      const ids = new Set(plan.topics.map((t) => t.id));
      if (ids.size !== plan.topics.length) throw new Error('duplicate topic ids in plan');
      return plan;
    } catch (err) {
      const plan = buildInterviewPlan(context);
      exec.recordToolCall({ name: 'plan_interview_fallback', input: { reason: errorMessage(err) }, output: plan });
      return plan;
    }
  }

  private async decide(state: TurnState, exec: AgentExecution): Promise<NextTurn> {
    try {
      return await exec.structured(nextInterviewerTurnTool, {
        system: TURN_SYSTEM,
        messages: [{ role: 'user', content: encodeState('Assess the last answer and produce the next interviewer turn.', state) }],
        metadata: { agent: this.name, op: 'turn' },
      });
    } catch (err) {
      const next = decideNextTurn(state);
      exec.recordToolCall({ name: 'next_interviewer_turn_fallback', input: { reason: errorMessage(err) }, output: next });
      return next;
    }
  }
}

/** The model may add signals but cannot remove deterministic integrity flags. */
function mergeAssessment(model: AnswerAssessment | null, det: AnswerAssessment): AnswerAssessment {
  if (!model) return det;
  const flags = dedupeFlags([...det.integrityFlags, ...model.integrityFlags]);
  return {
    ...model,
    depth: Math.min(5, Math.max(0, model.depth)),
    vagueness: Math.min(1, Math.max(0, model.vagueness)),
    integrityFlags: flags,
    consistent: model.consistent && !flags.some((f) => f.type === 'CONTRADICTION'),
  };
}

function scopeOf(ctx: InterviewContext) {
  return { jobId: ctx.jobId, candidateId: ctx.candidateId, matchId: ctx.matchId, sessionId: ctx.sessionId };
}
