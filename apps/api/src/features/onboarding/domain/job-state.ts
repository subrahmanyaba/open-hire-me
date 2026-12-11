import { StateMachine } from '@platform/shared';
import { JOB_TRANSITIONS, type JobState } from '../../../core/contracts';

/** Job lifecycle: DRAFT -> ACTIVE_SOURCING <-> PAUSED -> CLOSED (built from the contracts' transition table). */
export const jobStateMachine = StateMachine.fromTable<JobState>('job', JOB_TRANSITIONS);

/** Throws InvalidTransitionError (409) when `from -> to` is not allowed. */
export function assertJobTransition(from: JobState, to: JobState): JobState {
  return jobStateMachine.transition(from, to);
}

export function allowedJobTransitions(from: JobState): JobState[] {
  return jobStateMachine.nextStates(from);
}
