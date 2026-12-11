/** Outreach state rules, schemas and pure helpers (slot generation, link building, canned replies). */
import { StateMachine, z } from '@platform/shared';
import { MATCH_TRANSITIONS, type MatchState, type ReplyIntent } from '../../../core/contracts';

export const matchMachine = StateMachine.fromTable<MatchState>('match', MATCH_TRANSITIONS);

export const ThreadStatus = {
  OPEN: 'OPEN',
  AWAITING_SLOT: 'AWAITING_SLOT',
  SCHEDULED: 'SCHEDULED',
  CLOSED: 'CLOSED',
} as const;

export const MessageKind = {
  INITIAL_OUTREACH: 'INITIAL_OUTREACH',
  CANDIDATE_REPLY: 'CANDIDATE_REPLY',
  AGENT_ANSWER: 'AGENT_ANSWER',
  SLOT_LINK: 'SLOT_LINK',
  DECLINE_CLOSE: 'DECLINE_CLOSE',
  BOOKING_CONFIRMATION: 'BOOKING_CONFIRMATION',
} as const;

export const ACTOR = 'ReachoutAgent';

export const ReplyBodySchema = z.object({ body: z.string().trim().min(1).max(5000) });
export const SimulateReplySchema = z.object({ intent: z.enum(['POSITIVE_ACK', 'DECLINE', 'QUESTION']) });
export const BookSlotSchema = z.object({ slotId: z.string().trim().min(1) });
export const IdParamSchema = z.object({ id: z.string().trim().min(1) });
export const TokenParamSchema = z.object({ token: z.string().trim().min(1) });

/** Idempotency keys for messages that must be sent at most once (in addition to queue jobIds). */
export const MESSAGE_KEYS = {
  initial: (matchId: string) => `outreach:${matchId}:initial`,
  slotLink: (matchId: string) => `slotlink:${matchId}`,
  confirmation: (matchId: string) => `confirm:${matchId}`,
  declineClose: (matchId: string) => `decline:${matchId}`,
  answer: (inboundMessageId: string) => `answer:${inboundMessageId}`,
} as const;

export const SLOT_HOURS_UTC = [10, 15] as const;
export const SLOT_BUSINESS_DAYS = 3;
export const SLOT_DURATION_MINUTES = 30;

/** Start times for `days` business days after `now` (exclusive), at SLOT_HOURS_UTC. */
export function generateSlotTimes(now: Date, days = SLOT_BUSINESS_DAYS): Date[] {
  const out: Date[] = [];
  const cursor = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  let added = 0;
  while (added < days) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    const dow = cursor.getUTCDay();
    if (dow === 0 || dow === 6) continue;
    for (const h of SLOT_HOURS_UTC) {
      out.push(new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth(), cursor.getUTCDate(), h)));
    }
    added++;
  }
  return out;
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function formatSlot(d: Date): string {
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${DAYS[d.getUTCDay()]}, ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()} at ${hh}:${mm} UTC`;
}

export const scheduleUrl = (webBaseUrl: string, token: string) => `${webBaseUrl.replace(/\/$/, '')}/schedule/${token}`;
export const interviewUrl = (webBaseUrl: string, token: string) => `${webBaseUrl.replace(/\/$/, '')}/interview/${token}`;

/** Realistic canned candidate replies for the "Simulate Candidate Reply" button. */
export function cannedReply(intent: ReplyIntent, ctx: { firstName: string; jobTitle: string; client: string }): string {
  switch (intent) {
    case 'POSITIVE_ACK':
      return `Hi,\n\nThanks for reaching out - the ${ctx.jobTitle} role at ${ctx.client} sounds great and I'm definitely interested. Happy to set up a conversation; please send over a few times that work.\n\nBest,\n${ctx.firstName}`;
    case 'DECLINE':
      return `Hi,\n\nThank you for thinking of me for the ${ctx.jobTitle} position. I'm not interested in a move right now - I recently committed to a new project - so I'll pass on this one. Best of luck with the search.\n\nRegards,\n${ctx.firstName}`;
    case 'QUESTION':
    default:
      return `Hi,\n\nThanks for the note. Before I decide, could you tell me whether the ${ctx.jobTitle} role is remote-friendly, and what the compensation range looks like?\n\nThanks,\n${ctx.firstName}`;
  }
}
