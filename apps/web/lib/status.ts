export type Tone =
  | 'neutral'
  | 'slate'
  | 'sky'
  | 'blue'
  | 'indigo'
  | 'violet'
  | 'fuchsia'
  | 'teal'
  | 'cyan'
  | 'green'
  | 'amber'
  | 'red';

export const toneClasses: Record<Tone, string> = {
  neutral: 'bg-muted text-muted-foreground border-border',
  slate: 'bg-slate-500/10 text-slate-700 border-slate-500/20 dark:text-slate-300',
  sky: 'bg-sky-500/10 text-sky-700 border-sky-500/25 dark:text-sky-300',
  blue: 'bg-blue-500/10 text-blue-700 border-blue-500/25 dark:text-blue-300',
  indigo: 'bg-indigo-500/10 text-indigo-700 border-indigo-500/25 dark:text-indigo-300',
  violet: 'bg-violet-500/10 text-violet-700 border-violet-500/25 dark:text-violet-300',
  fuchsia: 'bg-fuchsia-500/10 text-fuchsia-700 border-fuchsia-500/25 dark:text-fuchsia-300',
  teal: 'bg-teal-500/10 text-teal-700 border-teal-500/25 dark:text-teal-300',
  cyan: 'bg-cyan-500/10 text-cyan-700 border-cyan-500/25 dark:text-cyan-300',
  green: 'bg-emerald-500/10 text-emerald-700 border-emerald-500/25 dark:text-emerald-300',
  amber: 'bg-amber-500/15 text-amber-800 border-amber-500/30 dark:text-amber-300',
  red: 'bg-red-500/10 text-red-700 border-red-500/25 dark:text-red-300',
};

/** Solid fill colors, used by funnel / chart bars. */
export const toneFill: Record<Tone, string> = {
  neutral: 'bg-muted-foreground/40',
  slate: 'bg-slate-400',
  sky: 'bg-sky-500',
  blue: 'bg-blue-500',
  indigo: 'bg-indigo-500',
  violet: 'bg-violet-500',
  fuchsia: 'bg-fuchsia-500',
  teal: 'bg-teal-500',
  cyan: 'bg-cyan-500',
  green: 'bg-emerald-500',
  amber: 'bg-amber-500',
  red: 'bg-red-500',
};

const STATUS_TONES: Record<string, Tone> = {
  // JobState
  DRAFT: 'slate',
  ACTIVE_SOURCING: 'green',
  PAUSED: 'amber',
  CLOSED: 'neutral',
  // MatchState
  SOURCED: 'slate',
  MATCHED: 'sky',
  PENDING_HITL_APPROVAL: 'amber',
  OUTREACH_SENT: 'blue',
  ACKNOWLEDGED: 'indigo',
  SLOT_SELECTED: 'violet',
  INTERVIEW_IN_PROGRESS: 'fuchsia',
  SCORED: 'teal',
  CLIENT_NOTIFIED: 'cyan',
  HIRED: 'green',
  REJECTED: 'red',
  // Verdict
  STRONG_MATCH: 'green',
  BORDERLINE: 'amber',
  REJECT: 'red',
  // Batches / runs
  PENDING: 'slate',
  RUNNING: 'blue',
  COMPLETED: 'green',
  FAILED: 'red',
  SUCCESS: 'green',
  // Triggers
  CRON: 'indigo',
  THRESHOLD: 'violet',
  MANUAL: 'sky',
  // Reports
  PENDING_SIGNOFF: 'amber',
  DELIVERED: 'green',
  // Interview
  NOT_STARTED: 'slate',
  IN_PROGRESS: 'blue',
  ABANDONED: 'red',
  // Reply intents
  POSITIVE_ACK: 'green',
  DECLINE: 'red',
  QUESTION: 'amber',
  // Recommendation
  STRONG_HIRE: 'green',
  HIRE: 'teal',
  LEAN_NO: 'amber',
  NO_HIRE: 'red',
  // Thread status
  OPEN: 'slate',
  AWAITING_REPLY: 'blue',
  SCHEDULING: 'violet',
  SCHEDULED: 'green',
  DECLINED: 'red',
};

export function toneFor(value: string | null | undefined): Tone {
  return (value && STATUS_TONES[value]) || 'neutral';
}

const LABELS: Record<string, string> = {
  PENDING_HITL_APPROVAL: 'Pending approval',
  ACTIVE_SOURCING: 'Active sourcing',
  INTERVIEW_IN_PROGRESS: 'Interviewing',
  CLIENT_NOTIFIED: 'Client notified',
  POSITIVE_ACK: 'Positive',
  STRONG_MATCH: 'Strong match',
  PENDING_SIGNOFF: 'Pending sign-off',
};

export function statusLabel(value: string | null | undefined): string {
  if (!value) return '—';
  if (LABELS[value]) return LABELS[value];
  const s = value.replace(/_/g, ' ').toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Tone for a 0..100 score. */
export function scoreTone(pct: number | null | undefined): Tone {
  if (pct == null) return 'neutral';
  if (pct >= 75) return 'green';
  if (pct >= 50) return 'amber';
  return 'red';
}
