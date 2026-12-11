/**
 * Interview planning + adaptive turn policy (pure functions).
 *  - buildInterviewPlan: topics from must-have skills, matcher gaps/BORDERLINE criteria, behavioral + role fit.
 *  - decideNextTurn: PROBE on vague answers (once per topic), STEP_UP on strong answers (once per topic, max
 *    difficulty 3), otherwise NEW_TOPIC; CLOSE at the turn limit or when the plan is exhausted (>= MIN_TURNS).
 *  - enforceTurnGuardrails: applied to whatever the LLM proposes so turn bounds and topic ids always hold.
 */
import { dedupe } from './context';
import {
  MAX_TURNS,
  MIN_TURNS,
  type AnswerAssessment,
  type InterviewContext,
  type InterviewPlan,
  type InterviewTopic,
  type NextTurn,
  type TurnIntent,
  type TurnRecord,
} from './types';

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'topic';

export function buildInterviewPlan(ctx: InterviewContext): InterviewPlan {
  const gapSet = new Set([...ctx.gaps, ...ctx.borderlineCriteria].map((g) => g.toLowerCase()));
  const skills = dedupe(ctx.mustHaveSkills).slice(0, 4);
  const gaps = dedupe([...ctx.gaps, ...ctx.borderlineCriteria])
    .filter((g) => !skills.some((s) => s.toLowerCase() === g.toLowerCase()))
    .slice(0, 2);

  const technical: InterviewTopic[] = skills.map((s) => ({
    id: `tech-${slug(s)}`,
    kind: 'TECHNICAL',
    skill: s,
    rationale: gapSet.has(s.toLowerCase()) ? 'Must-have skill flagged as a gap by matching' : 'Must-have skill from the JD',
    startDifficulty: 1,
  }));
  const gapTopics: InterviewTopic[] = gaps.map((g) => ({
    id: `gap-${slug(g)}`,
    kind: 'GAP',
    skill: g,
    rationale: 'Gap / BORDERLINE criterion flagged by MatchingAgent - verify or rule out',
    startDifficulty: 1,
  }));
  const behavioral: InterviewTopic[] = [
    { id: 'behavioral-ownership', kind: 'BEHAVIORAL', skill: 'ownership', rationale: 'Production ownership & incident handling', startDifficulty: 1 },
    { id: 'behavioral-collaboration', kind: 'BEHAVIORAL', skill: 'collaboration', rationale: 'Disagreement & collaboration', startDifficulty: 1 },
  ];
  const roleFit: InterviewTopic = { id: 'role-fit', kind: 'ROLE_FIT', skill: 'role fit', rationale: `Motivation and fit for ${ctx.jobTitle}`, startDifficulty: 1 };

  // Gap-flagged must-haves go first: those are where the interview adds the most signal.
  technical.sort((a, b) => Number(gapSet.has(b.skill.toLowerCase())) - Number(gapSet.has(a.skill.toLowerCase())));

  const ordered: InterviewTopic[] = [];
  const queues = [technical.slice(0, 2), gapTopics.slice(0, 1), behavioral.slice(0, 1), technical.slice(2), gapTopics.slice(1), behavioral.slice(1)];
  for (const q of queues) ordered.push(...q);
  // Pad so the plan can never be exhausted before MIN_TURNS.
  const padding: InterviewTopic[] = [
    { id: 'tech-system-design', kind: 'TECHNICAL', skill: 'system design', rationale: 'Generic depth check (padding)', startDifficulty: 2 },
    { id: 'tech-debugging', kind: 'TECHNICAL', skill: 'debugging', rationale: 'Generic depth check (padding)', startDifficulty: 1 },
  ];
  for (const p of padding) if (ordered.length < MIN_TURNS - 1) ordered.push(p);
  ordered.push(roleFit);

  const maxTurns = clamp(5 + Math.ceil((technical.length + gapTopics.length) / 2), MIN_TURNS, MAX_TURNS);
  return {
    maxTurns,
    topics: ordered,
    focusAreas: dedupe([...skills, ...gaps]),
    rationale: `${technical.length} must-have skill(s), ${gapTopics.length} matcher gap(s); ${maxTurns} turns budgeted`,
  };
}

export interface TurnState {
  context: Pick<InterviewContext, 'jobTitle' | 'client'>;
  plan: InterviewPlan;
  /** All exchanges so far; the last one carries the answer being assessed (if any). */
  history: TurnRecord[];
  /** Assessment of the last answer (null at interview start). */
  assessment: AnswerAssessment | null;
}

const countIntent = (history: TurnRecord[], topicId: string | null, intent: TurnIntent) =>
  history.filter((h) => h.topicId === topicId && h.intent === intent).length;

/** Deterministic adaptive policy. Returns the full `next_interviewer_turn` payload. */
export function decideNextTurn(state: TurnState): NextTurn {
  const { plan, history, assessment, context } = state;
  const answered = history.filter((h) => h.answer !== null).length;
  const topics = plan.topics;

  if (history.length === 0) {
    const first = topics[0]!;
    return {
      assessment: null,
      decision: { intent: 'OPEN', topicId: first.id, difficulty: first.startDifficulty, reason: 'Opening question on the highest-priority topic' },
      question: `Hi, thanks for joining the ${context.jobTitle} interview. ${questionFor(first, 'OPEN', first.startDifficulty, null)}`,
      done: false,
    };
  }

  const last = history[history.length - 1]!;
  if (answered >= plan.maxTurns) return closing(assessment, `Turn limit (${plan.maxTurns}) reached`);

  const covered = new Set(history.map((h) => h.topicId));
  const remaining = topics.filter((t) => !covered.has(t.id));
  const roleFit = remaining.find((t) => t.kind === 'ROLE_FIT');
  const current = topics.find((t) => t.id === last.topicId) ?? null;
  const finalTurnNext = answered + 1 === plan.maxTurns;

  // Final question is reserved for role fit if it has not been covered.
  if (!(finalTurnNext && roleFit) && current && assessment) {
    if (assessment.vague && last.intent !== 'PROBE' && countIntent(history, current.id, 'PROBE') < 1) {
      return {
        assessment,
        decision: { intent: 'PROBE', topicId: current.id, difficulty: last.difficulty, reason: `Answer was vague (vagueness ${assessment.vagueness}, depth ${assessment.depth}) - probing for specifics` },
        question: questionFor(current, 'PROBE', last.difficulty, last.answer),
        done: false,
      };
    }
    if (
      assessment.depth >= 4 &&
      !assessment.vague &&
      last.difficulty < 3 &&
      (current.kind === 'TECHNICAL' || current.kind === 'GAP') &&
      countIntent(history, current.id, 'STEP_UP') < 1
    ) {
      const difficulty = last.difficulty + 1;
      return {
        assessment,
        decision: { intent: 'STEP_UP', topicId: current.id, difficulty, reason: `Strong answer (depth ${assessment.depth}) - raising difficulty to ${difficulty}` },
        question: questionFor(current, 'STEP_UP', difficulty, last.answer),
        done: false,
      };
    }
  }

  const next = finalTurnNext && roleFit ? roleFit : (remaining.find((t) => t.kind !== 'ROLE_FIT') ?? roleFit);
  if (!next) {
    if (answered >= MIN_TURNS) return closing(assessment, 'Interview plan exhausted');
    // Defensive: plan exhausted early - deepen the strongest topic.
    const best = [...history].sort((a, b) => (b.assessment?.depth ?? 0) - (a.assessment?.depth ?? 0))[0]!;
    const topic = topics.find((t) => t.id === best.topicId) ?? topics[0]!;
    const difficulty = Math.min(3, best.difficulty + 1);
    return {
      assessment,
      decision: { intent: 'STEP_UP', topicId: topic.id, difficulty, reason: 'Plan exhausted before minimum turns - deepening strongest topic' },
      question: questionFor(topic, 'STEP_UP', difficulty, best.answer),
      done: false,
    };
  }
  return {
    assessment,
    decision: {
      intent: 'NEW_TOPIC',
      topicId: next.id,
      difficulty: next.startDifficulty,
      reason: assessment?.vague ? 'Still vague after probing - moving on' : 'Adequate answer - moving to next planned topic',
    },
    question: questionFor(next, 'NEW_TOPIC', next.startDifficulty, null),
    done: false,
  };
}

function closing(assessment: AnswerAssessment | null, reason: string): NextTurn {
  return {
    assessment,
    decision: { intent: 'CLOSE', topicId: null, difficulty: 1, reason },
    question:
      'Thank you - that completes the interview. Your answers have been recorded and the hiring team will follow up with next steps shortly.',
    done: true,
  };
}

function excerpt(answer: string | null): string {
  if (!answer) return '';
  const t = answer.replace(/\s+/g, ' ').trim();
  return t.length > 70 ? `${t.slice(0, 67)}...` : t;
}

export function questionFor(topic: InterviewTopic, intent: TurnIntent, difficulty: number, lastAnswer: string | null): string {
  const s = topic.skill;
  if (intent === 'PROBE') {
    return `You said "${excerpt(lastAnswer)}". Can you make that concrete? Pick one specific situation involving ${s}: what exactly did you do yourself, which tools did you use, and what measurable result (numbers like latency, scale, or % improvement) came out of it?`;
  }
  if (topic.kind === 'BEHAVIORAL') {
    return topic.skill === 'ownership'
      ? 'Tell me about a production incident or high-stakes delivery you personally owned. What happened, what did you do step by step, and what changed afterwards?'
      : 'Describe a time you disagreed with a teammate or lead on a technical decision. How did you handle it, and what was the outcome?';
  }
  if (topic.kind === 'ROLE_FIT') {
    return 'Last question: what draws you to this role, and what would you aim to accomplish in your first 90 days?';
  }
  const prefix = intent === 'STEP_UP' ? 'Great, let us go deeper. ' : '';
  if (topic.kind === 'GAP' && difficulty <= 1) {
    return `${prefix}The role needs ${s}, and that was not clear from your background. How have you worked with ${s} - or, if you have not, how would you ramp up and what would you build first?`;
  }
  if (difficulty <= 1) {
    return `${prefix}Walk me through a recent project where you used ${s}. What was your specific role, and what did you build?`;
  }
  if (difficulty === 2) {
    return `${prefix}Suppose you are designing a new service that leans heavily on ${s}. What are the key design decisions and trade-offs you would make, and how would you validate them?`;
  }
  return `${prefix}Imagine ${s} becomes the bottleneck under 10x traffic. How would you diagnose it, what exactly would you measure, and what would you change first - and why?`;
}

/**
 * Guardrails over a model-proposed turn: never close before MIN_TURNS (unless plan is exhausted), always close at
 * maxTurns, unknown topic ids fall back to the deterministic policy, difficulty clamped 1..3.
 */
export function enforceTurnGuardrails(proposed: NextTurn, state: TurnState): NextTurn {
  const answered = state.history.filter((h) => h.answer !== null).length;
  const fallback = () => decideNextTurn(state);
  if (answered >= state.plan.maxTurns) {
    const c = fallback();
    return { ...c, assessment: proposed.assessment ?? c.assessment };
  }
  if (proposed.done || proposed.decision.intent === 'CLOSE') {
    const covered = new Set(state.history.map((h) => h.topicId));
    const exhausted = state.plan.topics.every((t) => covered.has(t.id));
    if (answered < MIN_TURNS || !exhausted) return { ...fallback(), assessment: proposed.assessment };
    return { ...proposed, done: true, decision: { ...proposed.decision, intent: 'CLOSE' } };
  }
  if (!state.plan.topics.some((t) => t.id === proposed.decision.topicId)) return { ...fallback(), assessment: proposed.assessment };
  return {
    ...proposed,
    decision: { ...proposed.decision, difficulty: clamp(Math.round(proposed.decision.difficulty), 1, 3) },
    done: false,
  };
}
