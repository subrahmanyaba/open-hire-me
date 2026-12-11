import { defineTool } from '@platform/shared';
import { zNextTurn, zPlan, zScore } from '../domain/types';

export const TOOL_PLAN = 'plan_interview';
export const TOOL_NEXT_TURN = 'next_interviewer_turn';
export const TOOL_SCORE = 'score_interview';

export const planInterviewTool = defineTool({
  name: TOOL_PLAN,
  description:
    'Plan a 6-8 turn adaptive chat interview: ordered topics (must-have skills, matcher gaps/BORDERLINE criteria, behavioral, role fit) with starting difficulty 1-3.',
  schema: zPlan,
});

export const nextInterviewerTurnTool = defineTool({
  name: TOOL_NEXT_TURN,
  description:
    "Assess the candidate's last answer (depth 0-5, vagueness, skills demonstrated, consistency/integrity flags) and decide the next move: PROBE deeper on vague answers, STEP_UP difficulty on strong answers, NEW_TOPIC otherwise, CLOSE when the interview is complete. Return the next interviewer message.",
  schema: zNextTurn,
});

export const scoreInterviewTool = defineTool({
  name: TOOL_SCORE,
  description:
    'Score the finished interview: technicalDepth, problemSolving, communication, roleFit (0-100 each), strengths, red flags and verbatim transcript evidence quotes (candidate words only).',
  schema: zScore,
});

/** The LLM receives interview state as JSON between these tags (mock handlers parse it back). */
export const STATE_OPEN = '<interview_state>';
export const STATE_CLOSE = '</interview_state>';

export function encodeState(instruction: string, state: unknown): string {
  return `${instruction}\n\n${STATE_OPEN}\n${JSON.stringify(state)}\n${STATE_CLOSE}`;
}

export function decodeState<T>(message: string): T | null {
  const start = message.indexOf(STATE_OPEN);
  const end = message.lastIndexOf(STATE_CLOSE);
  if (start < 0 || end < start) return null;
  try {
    return JSON.parse(message.slice(start + STATE_OPEN.length, end)) as T;
  } catch {
    return null;
  }
}
