import { StateMachine } from '@platform/shared';
import { MATCH_TRANSITIONS, type MatchState } from '../../../core/contracts';

export const matchStateMachine = StateMachine.fromTable<MatchState>('match', MATCH_TRANSITIONS);
