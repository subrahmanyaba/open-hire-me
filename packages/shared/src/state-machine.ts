import { InvalidTransitionError } from './errors';

export interface TransitionDefinition<S extends string, E extends string> {
  from: S | readonly S[];
  event: E;
  to: S;
}

/** Adjacency form: state -> list of states it may move to. */
export type TransitionTable<S extends string> = Readonly<Record<S, readonly S[]>>;

/**
 * Declarative finite-state machine. Pure: it never stores the current state, it only
 * validates and computes transitions so callers can persist state wherever they like.
 *
 * Two styles:
 *  - event-driven: `new StateMachine('order', [{ from: 'NEW', event: 'PAY', to: 'PAID' }])`
 *  - target-driven: `StateMachine.fromTable('order', { NEW: ['PAID'], PAID: [] })`
 *    where the event *is* the target state (`sm.transition('NEW', 'PAID')`).
 */
export class StateMachine<S extends string, E extends string = S> {
  readonly name: string;
  private readonly index = new Map<string, S>();
  private readonly states = new Set<S>();

  constructor(name: string, transitions: ReadonlyArray<TransitionDefinition<S, E>>) {
    this.name = name;
    for (const t of transitions) {
      const froms = (Array.isArray(t.from) ? t.from : [t.from]) as S[];
      for (const from of froms) {
        const key = StateMachine.key(from, t.event);
        const existing = this.index.get(key);
        if (existing !== undefined && existing !== t.to) {
          throw new Error(`${name}: ambiguous transition '${t.event}' from '${from}'`);
        }
        this.index.set(key, t.to);
        this.states.add(from);
      }
      this.states.add(t.to);
    }
  }

  static fromTable<S extends string>(name: string, table: TransitionTable<S>): StateMachine<S, S> {
    const defs: TransitionDefinition<S, S>[] = [];
    for (const from of Object.keys(table) as S[]) {
      for (const to of table[from]) defs.push({ from, event: to, to });
    }
    const sm = new StateMachine<S, S>(name, defs);
    for (const s of Object.keys(table) as S[]) sm.states.add(s);
    return sm;
  }

  private static key(from: string, event: string): string {
    return `${from}\u0000${event}`;
  }

  can(from: S, event: E): boolean {
    return this.index.has(StateMachine.key(from, event));
  }

  /** Returns the next state or throws InvalidTransitionError. */
  transition(from: S, event: E): S {
    const to = this.index.get(StateMachine.key(from, event));
    if (to === undefined) throw new InvalidTransitionError(this.name, from, event);
    return to;
  }

  /** Throws InvalidTransitionError when the transition is not allowed. */
  assert(from: S, event: E): void {
    this.transition(from, event);
  }

  /** Events allowed from `from`. */
  allowedEvents(from: S): E[] {
    const out: E[] = [];
    const prefix = `${from}\u0000`;
    for (const key of this.index.keys()) {
      if (key.startsWith(prefix)) out.push(key.slice(prefix.length) as E);
    }
    return out;
  }

  /** States reachable in one step from `from`. */
  nextStates(from: S): S[] {
    return [...new Set(this.allowedEvents(from).map((e) => this.transition(from, e)))];
  }

  isTerminal(state: S): boolean {
    return this.allowedEvents(state).length === 0;
  }

  allStates(): S[] {
    return [...this.states];
  }
}
