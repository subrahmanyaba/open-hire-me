import { describe, expect, it } from 'vitest';
import { InvalidTransitionError } from './errors';
import { StateMachine } from './state-machine';

type Light = 'RED' | 'GREEN' | 'YELLOW' | 'OFF';

describe('StateMachine', () => {
  const sm = new StateMachine<Light, 'GO' | 'SLOW' | 'STOP' | 'SHUTDOWN'>('light', [
    { from: 'RED', event: 'GO', to: 'GREEN' },
    { from: 'GREEN', event: 'SLOW', to: 'YELLOW' },
    { from: 'YELLOW', event: 'STOP', to: 'RED' },
    { from: ['RED', 'GREEN', 'YELLOW'], event: 'SHUTDOWN', to: 'OFF' },
  ]);

  it('applies declared transitions', () => {
    expect(sm.transition('RED', 'GO')).toBe('GREEN');
    expect(sm.transition('YELLOW', 'SHUTDOWN')).toBe('OFF');
    expect(sm.can('GREEN', 'SLOW')).toBe(true);
  });

  it('throws InvalidTransitionError with details', () => {
    expect(() => sm.transition('RED', 'SLOW')).toThrow(InvalidTransitionError);
    try {
      sm.transition('OFF', 'GO');
    } catch (e) {
      const err = e as InvalidTransitionError;
      expect(err.code).toBe('INVALID_TRANSITION');
      expect(err.statusCode).toBe(409);
      expect(err.from).toBe('OFF');
      expect(err.event).toBe('GO');
    }
  });

  it('reports allowed events, next states and terminal states', () => {
    expect(sm.allowedEvents('RED').sort()).toEqual(['GO', 'SHUTDOWN']);
    expect(sm.nextStates('GREEN').sort()).toEqual(['OFF', 'YELLOW']);
    expect(sm.isTerminal('OFF')).toBe(true);
    expect(sm.allStates().sort()).toEqual(['GREEN', 'OFF', 'RED', 'YELLOW']);
  });

  it('rejects ambiguous definitions', () => {
    expect(
      () =>
        new StateMachine<'A' | 'B' | 'C', 'E'>('bad', [
          { from: 'A', event: 'E', to: 'B' },
          { from: 'A', event: 'E', to: 'C' },
        ]),
    ).toThrow(/ambiguous/);
  });

  it('builds target-driven machines from an adjacency table', () => {
    const t = StateMachine.fromTable<'DRAFT' | 'LIVE' | 'DONE'>('doc', {
      DRAFT: ['LIVE'],
      LIVE: ['DRAFT', 'DONE'],
      DONE: [],
    });
    expect(t.transition('DRAFT', 'LIVE')).toBe('LIVE');
    expect(t.can('DRAFT', 'DONE')).toBe(false);
    expect(t.isTerminal('DONE')).toBe(true);
    expect(t.allStates()).toContain('DONE');
  });
});
