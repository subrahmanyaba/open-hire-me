/**
 * Deterministic MOCK_LLM_MODE outputs for the interview tools. They decode the JSON interview state the agent sends
 * and run the same pure policy functions (domain/*), so mock interviews genuinely react to answer content.
 */
import { MockLLMProvider, type LLMProvider } from '@platform/shared';
import { buildInterviewPlan, decideNextTurn, type TurnState } from '../domain/planner';
import { heuristicScore, type ScoringInput } from '../domain/scoring';
import type { InterviewContext } from '../domain/types';
import { decodeState, TOOL_NEXT_TURN, TOOL_PLAN, TOOL_SCORE } from './tools';

export function registerInterviewMockHandlers(llm: LLMProvider): void {
  if (!(llm instanceof MockLLMProvider)) return;
  if (!llm.hasToolHandler(TOOL_PLAN)) {
    llm.onTool(TOOL_PLAN, ({ lastUserMessage }) => {
      const state = decodeState<{ context: InterviewContext }>(lastUserMessage);
      if (!state) throw new Error('plan_interview mock: missing interview state');
      return buildInterviewPlan(state.context);
    });
  }
  if (!llm.hasToolHandler(TOOL_NEXT_TURN)) {
    llm.onTool(TOOL_NEXT_TURN, ({ lastUserMessage }) => {
      const state = decodeState<TurnState>(lastUserMessage);
      if (!state) throw new Error('next_interviewer_turn mock: missing interview state');
      return decideNextTurn(state);
    });
  }
  if (!llm.hasToolHandler(TOOL_SCORE)) {
    llm.onTool(TOOL_SCORE, ({ lastUserMessage }) => {
      const state = decodeState<ScoringInput>(lastUserMessage);
      if (!state) throw new Error('score_interview mock: missing interview state');
      return heuristicScore(state);
    });
  }
}
