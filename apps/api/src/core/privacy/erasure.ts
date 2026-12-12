/**
 * Candidate erasure + PII retention (docs/CONTRACTS.md section 13.3).
 *
 * Design: erasure is a cross-cutting compliance operation owned by CORE (like the outbox and observability), not
 * by any feature. It runs as ONE transaction (prisma) / one synchronous step (memory) over every table that can
 * hold the candidate's personal data, so there is never a half-erased candidate and no feature needs to import
 * another. What it keeps: ids, states, scores, verdicts, timestamps and every audit row (scrubbed). What it
 * removes: name, contact data, links, raw profile, embedding, message bodies, transcripts (candidate turns), the
 * report's candidate section, quotes, and live candidate link tokens (schedule + interview links are revoked).
 * `SourcedCandidate.erasedAt` is the tombstone; `dedupeKey` (a SHA-256) is kept as a suppression key so the same
 * person is recognised (and not silently re-ingested) if sourced again.
 */
import { Prisma, type PrismaClient } from '@prisma/client';
import { createId, currentCorrelationId, NotFoundError } from '@platform/shared';
import type {
  AgentRun,
  AuditLog,
  ClientReport,
  DeadLetter,
  FeatureContext,
  InterviewMessage,
  InterviewSession,
  JobMatch,
  MemoryStore,
  OutboxEvent,
  OutreachMessage,
  OutreachThread,
  SourcedCandidate,
  SourcingBatch,
} from '../contracts';
import { containsPii, ERASED, ERASED_NAME, needlesFor, scrubJson, scrubText, type PiiNeedles } from './scrub';

export const CANDIDATE_ERASED = 'CANDIDATE_ERASED';
export const RETENTION_ACTOR = 'system:pii-retention';
const SESSION_REVOKER = 'system:privacy';

export interface EraseOptions {
  /** Audit actor (the admin's email, or RETENTION_ACTOR). */
  actor: string;
  reason: 'request' | 'retention';
}

export interface ErasureCounts {
  matches: number;
  threads: number;
  messages: number;
  sessions: number;
  interviewMessages: number;
  reports: number;
  agentRuns: number;
  auditLogs: number;
  outboxEvents: number;
  deadLetters: number;
  batches: number;
}

export interface EraseResult {
  candidateId: string;
  erasedAt: string;
  alreadyErased: boolean;
  /** Matches that were not in a terminal state when erased (their tokens were revoked; outreach stops). */
  activeMatches: number;
  counts: ErasureCounts | null;
}

export type PrivacyCtx = Pick<FeatureContext, 'mode' | 'db' | 'memory' | 'clock' | 'config'>;

const TERMINAL = new Set(['REJECTED', 'HIRED']);
const emptyCounts = (): ErasureCounts => ({
  matches: 0,
  threads: 0,
  messages: 0,
  sessions: 0,
  interviewMessages: 0,
  reports: 0,
  agentRuns: 0,
  auditLogs: 0,
  outboxEvents: 0,
  deadLetters: 0,
  batches: 0,
});

// ---------------------------------------------------------------------------
// Row transforms (shared by the memory and prisma paths)
// ---------------------------------------------------------------------------

type Json = Prisma.JsonValue;

function candidatePatch(c: SourcedCandidate, needles: PiiNeedles, now: Date) {
  const provenance = scrubJson(c.provenance, needles, 'linked');
  return {
    fullName: ERASED_NAME,
    email: null,
    profileUrl: null,
    headline: null,
    location: null,
    externalId: `erased:${c.id}`,
    rawProfile: { erased: true, erasedAt: now.toISOString() } as Json,
    provenance: provenance as Json,
    embeddingJson: null as Json,
    erasedAt: now,
  };
}

function matchPatch(m: JobMatch, needles: PiiNeedles) {
  return {
    scores: scrubJson(m.scores, needles, 'linked'),
    evidence: scrubJson(m.evidence, needles, 'linked'),
    fairnessNotes: scrubJson(m.fairnessNotes, needles, 'linked'),
    redactedProfile: scrubJson(m.redactedProfile, needles, 'linked'),
    approvalNote: m.approvalNote === null ? null : scrubText(m.approvalNote, needles, 'linked'),
    rejectedReason: m.rejectedReason === null ? null : scrubText(m.rejectedReason, needles, 'linked'),
  };
}

function threadPatch(t: OutreachThread, needles: PiiNeedles) {
  return { candidateName: ERASED_NAME, candidateEmail: null, subject: scrubText(t.subject, needles, 'linked'), scheduleTokenHash: null };
}

function outreachMessagePatch(m: OutreachMessage, needles: PiiNeedles) {
  return {
    body: ERASED,
    subject: m.subject === null ? null : scrubText(m.subject, needles, 'linked'),
    // Links, personalization facts and rationales go; the classified intent (a column) stays.
    metadata: { erased: true } as Json,
  };
}

function sessionPatch(s: InterviewSession, needles: PiiNeedles, now: Date) {
  return {
    plan: scrubJson(s.plan, needles, 'linked'),
    signals: scrubJson(s.signals, needles, 'linked'),
    evidence: scrubJson(s.evidence, needles, 'linked'),
    summary: s.summary === null ? null : scrubText(s.summary, needles, 'linked'),
    strengths: s.strengths.map((x) => scrubText(x, needles, 'linked')),
    redFlags: s.redFlags.map((x) => scrubText(x, needles, 'linked')),
    linkRevokedAt: s.linkRevokedAt ?? now,
    linkRevokedBy: s.linkRevokedBy ?? SESSION_REVOKER,
  };
}

function interviewMessagePatch(m: InterviewMessage, needles: PiiNeedles) {
  // The candidate's own answers are erased; interviewer turns are kept (scrubbed) so the score stays explainable.
  return m.role === 'CANDIDATE'
    ? { content: ERASED, metadata: scrubJson(m.metadata, needles, 'linked') }
    : { content: scrubText(m.content, needles, 'linked'), metadata: scrubJson(m.metadata, needles, 'linked') };
}

function reportPatch(r: ClientReport, needles: PiiNeedles) {
  const brief = scrubJson(r.brief, needles, 'linked');
  if (brief && typeof brief === 'object' && !Array.isArray(brief)) {
    const b = brief as Record<string, unknown>;
    b.candidate = { candidateId: r.candidateId, firstName: ERASED_NAME, erased: true };
    if (Array.isArray(b.transcriptHighlights)) b.transcriptHighlights = [];
  }
  return { brief: brief as Json };
}

function agentRunPatch(r: AgentRun, needles: PiiNeedles, linked: boolean) {
  const level = linked ? 'linked' : 'exact';
  return {
    input: scrubJson(r.input, needles, level),
    output: scrubJson(r.output, needles, level),
    toolCallsJson: scrubJson(r.toolCallsJson, needles, level),
    error: r.error === null ? null : scrubText(r.error, needles, level),
  };
}

function auditPatch(a: AuditLog, needles: PiiNeedles, linked: boolean) {
  const level = linked ? 'linked' : 'exact';
  return {
    actor: scrubText(a.actor, needles, 'exact'),
    before: scrubJson(a.before, needles, level),
    after: scrubJson(a.after, needles, level),
    metadata: scrubJson(a.metadata, needles, level),
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Erases one candidate's PII. Idempotent: an already-erased candidate returns `alreadyErased: true` and writes
 * nothing. Unknown id -> NotFoundError (404).
 */
export async function eraseCandidate(ctx: PrivacyCtx, candidateId: string, opts: EraseOptions): Promise<EraseResult> {
  return ctx.mode === 'prisma' ? erasePrisma(ctx, candidateId, opts) : Promise.resolve(eraseMemory(ctx, candidateId, opts));
}

function auditRow(candidateId: string, opts: EraseOptions, now: Date, counts: ErasureCounts, activeMatches: number) {
  return {
    id: createId(),
    actor: opts.actor,
    action: CANDIDATE_ERASED,
    entityType: 'SourcedCandidate',
    entityId: candidateId,
    before: null,
    after: { erasedAt: now.toISOString() },
    metadata: { reason: opts.reason, activeMatches, counts },
    correlationId: currentCorrelationId(),
    createdAt: now,
  };
}

// --- memory ----------------------------------------------------------------

function eraseMemory(ctx: PrivacyCtx, candidateId: string, opts: EraseOptions): EraseResult {
  const m: MemoryStore = ctx.memory;
  const candidate = m.SourcedCandidate.find((c) => c.id === candidateId);
  if (!candidate) throw new NotFoundError('Candidate', candidateId);
  if (candidate.erasedAt) {
    return { candidateId, erasedAt: candidate.erasedAt.toISOString(), alreadyErased: true, activeMatches: 0, counts: null };
  }
  const now = ctx.clock();
  const needles = needlesFor(candidate);
  const counts = emptyCounts();

  const matches = m.JobMatch.filter((x) => x.candidateId === candidateId);
  const matchIds = new Set(matches.map((x) => x.id));
  const activeMatches = matches.filter((x) => !TERMINAL.has(x.state)).length;
  const threads = m.OutreachThread.filter((t) => matchIds.has(t.matchId) || t.candidateId === candidateId);
  const threadIds = new Set(threads.map((t) => t.id));
  const sessions = m.InterviewSession.filter((s) => matchIds.has(s.matchId));
  const sessionIds = new Set(sessions.map((s) => s.id));

  Object.assign(candidate, candidatePatch(candidate, needles, now), { updatedAt: now });
  for (const x of matches) Object.assign(x, matchPatch(x, needles), { updatedAt: now });
  counts.matches = matches.length;
  for (const t of threads) Object.assign(t, threadPatch(t, needles), { updatedAt: now });
  counts.threads = threads.length;
  for (const msg of m.OutreachMessage) {
    if (!threadIds.has(msg.threadId)) continue;
    Object.assign(msg, outreachMessagePatch(msg, needles));
    counts.messages += 1;
  }
  for (const slot of m.InterviewSlot) if (slot.bookedMatchId && matchIds.has(slot.bookedMatchId)) slot.interviewTokenHash = null;
  for (const s of sessions) Object.assign(s, sessionPatch(s, needles, now), { updatedAt: now });
  counts.sessions = sessions.length;
  for (const im of m.InterviewMessage) {
    if (!sessionIds.has(im.sessionId)) continue;
    Object.assign(im, interviewMessagePatch(im, needles));
    counts.interviewMessages += 1;
  }
  for (const r of m.ClientReport) {
    if (!matchIds.has(r.matchId) && r.candidateId !== candidateId) continue;
    Object.assign(r, reportPatch(r, needles), { updatedAt: now });
    counts.reports += 1;
  }
  for (const r of m.AgentRun) {
    const linked = r.candidateId === candidateId || (!!r.matchId && matchIds.has(r.matchId));
    if (!linked && !containsPii([r.input, r.output, r.toolCallsJson, r.error], needles)) continue;
    Object.assign(r, agentRunPatch(r, needles, linked));
    counts.agentRuns += 1;
  }
  const linkedEntities = new Set<string>([candidateId, ...matchIds, ...threadIds, ...sessionIds]);
  for (const a of m.AuditLog) {
    const linked = linkedEntities.has(a.entityId);
    if (!linked && !containsPii([a.actor, a.before, a.after, a.metadata], needles)) continue;
    Object.assign(a, auditPatch(a, needles, linked));
    counts.auditLogs += 1;
  }
  for (const e of m.OutboxEvent) {
    if (!containsPii(e.payload, needles)) continue;
    e.payload = scrubJson(e.payload, needles, 'exact');
    counts.outboxEvents += 1;
  }
  for (const d of m.DeadLetter) {
    if (!containsPii([d.payload, d.error], needles)) continue;
    Object.assign(d, { payload: scrubJson(d.payload, needles, 'exact'), error: scrubText(d.error, needles, 'exact') });
    counts.deadLetters += 1;
  }
  for (const b of m.SourcingBatch) {
    if (!containsPii([b.stats, b.error], needles)) continue;
    Object.assign(b, { stats: scrubJson(b.stats, needles, 'exact'), error: b.error === null ? null : scrubText(b.error, needles, 'exact') });
    counts.batches += 1;
  }
  m.AuditLog.push(auditRow(candidateId, opts, now, counts, activeMatches) as unknown as AuditLog);
  return { candidateId, erasedAt: now.toISOString(), alreadyErased: false, activeMatches, counts };
}

// --- prisma ----------------------------------------------------------------

const jsonIn = (v: unknown): Prisma.InputJsonValue | typeof Prisma.DbNull =>
  v === null || v === undefined ? Prisma.DbNull : (JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue);

/** ILIKE patterns for the exact needles (LIKE metacharacters escaped). */
function likePatterns(needles: PiiNeedles): string[] {
  return needles.exact.map((n) => `%${n.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
}

/** Ids of rows in `table` whose given columns (cast to text) mention any needle. Identifiers are constants. */
async function idsMentioning(tx: Prisma.TransactionClient, table: string, columns: string[], patterns: string[]): Promise<string[]> {
  if (patterns.length === 0) return [];
  const where = columns.map((c) => `COALESCE("${c}"::text, '') ILIKE ANY($1::text[])`).join(' OR ');
  const rows = await tx.$queryRawUnsafe<Array<{ id: string }>>(`SELECT "id" FROM "${table}" WHERE ${where}`, patterns);
  return rows.map((r) => r.id);
}

async function erasePrisma(ctx: PrivacyCtx, candidateId: string, opts: EraseOptions): Promise<EraseResult> {
  const db = ctx.db as PrismaClient | null;
  if (!db) throw new Error("privacy: mode is 'prisma' but ctx.db is null");
  return db.$transaction(
    async (tx) => {
      // Row lock: concurrent erasures of the same candidate serialize here (the second sees erasedAt).
      const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "SourcedCandidate" WHERE "id" = ${candidateId} FOR UPDATE`;
      if (locked.length === 0) throw new NotFoundError('Candidate', candidateId);
      const candidate = await tx.sourcedCandidate.findUniqueOrThrow({ where: { id: candidateId } });
      if (candidate.erasedAt) {
        return { candidateId, erasedAt: candidate.erasedAt.toISOString(), alreadyErased: true, activeMatches: 0, counts: null };
      }
      const now = ctx.clock();
      const needles = needlesFor(candidate);
      const patterns = likePatterns(needles);
      const counts = emptyCounts();

      const cp = candidatePatch(candidate, needles, now);
      await tx.sourcedCandidate.update({
        where: { id: candidateId },
        data: { ...cp, rawProfile: jsonIn(cp.rawProfile) as Prisma.InputJsonValue, provenance: jsonIn(cp.provenance) as Prisma.InputJsonValue, embeddingJson: Prisma.DbNull },
      });
      await tx.$executeRaw`UPDATE "SourcedCandidate" SET "embedding" = NULL WHERE "id" = ${candidateId}`;

      const matches = await tx.jobMatch.findMany({ where: { candidateId } });
      const matchIds = matches.map((x) => x.id);
      const activeMatches = matches.filter((x) => !TERMINAL.has(x.state)).length;
      for (const x of matches) {
        const p = matchPatch(x, needles);
        await tx.jobMatch.update({
          where: { id: x.id },
          data: {
            ...p,
            scores: jsonIn(p.scores),
            evidence: jsonIn(p.evidence),
            fairnessNotes: jsonIn(p.fairnessNotes),
            redactedProfile: jsonIn(p.redactedProfile),
          },
        });
      }
      counts.matches = matches.length;

      const threads = await tx.outreachThread.findMany({ where: { OR: [{ matchId: { in: matchIds } }, { candidateId }] } });
      const threadIds = threads.map((t) => t.id);
      for (const t of threads) await tx.outreachThread.update({ where: { id: t.id }, data: threadPatch(t, needles) });
      counts.threads = threads.length;
      const messages = await tx.outreachMessage.findMany({ where: { threadId: { in: threadIds } } });
      for (const msg of messages) {
        const p = outreachMessagePatch(msg, needles);
        await tx.outreachMessage.update({ where: { id: msg.id }, data: { ...p, metadata: jsonIn(p.metadata) } });
      }
      counts.messages = messages.length;

      await tx.interviewSlot.updateMany({ where: { bookedMatchId: { in: matchIds } }, data: { interviewTokenHash: null } });
      const sessions = await tx.interviewSession.findMany({ where: { matchId: { in: matchIds } } });
      const sessionIds = sessions.map((s) => s.id);
      for (const s of sessions) {
        const p = sessionPatch(s, needles, now);
        await tx.interviewSession.update({
          where: { id: s.id },
          data: { ...p, plan: jsonIn(p.plan), signals: jsonIn(p.signals), evidence: jsonIn(p.evidence) },
        });
      }
      counts.sessions = sessions.length;
      const ims = await tx.interviewMessage.findMany({ where: { sessionId: { in: sessionIds } } });
      for (const im of ims) {
        const p = interviewMessagePatch(im, needles);
        await tx.interviewMessage.update({ where: { id: im.id }, data: { ...p, metadata: jsonIn(p.metadata) } });
      }
      counts.interviewMessages = ims.length;

      const reports = await tx.clientReport.findMany({ where: { OR: [{ matchId: { in: matchIds } }, { candidateId }] } });
      for (const r of reports) {
        await tx.clientReport.update({ where: { id: r.id }, data: { brief: jsonIn(reportPatch(r, needles).brief) as Prisma.InputJsonValue } });
      }
      counts.reports = reports.length;

      // Logs: linked rows by id, plus any other row that mentions an identifier.
      const runIds = new Set([
        ...(await tx.agentRun.findMany({ where: { OR: [{ candidateId }, { matchId: { in: matchIds } }] }, select: { id: true } })).map((r) => r.id),
        ...(await idsMentioning(tx, 'AgentRun', ['input', 'output', 'toolCallsJson', 'error'], patterns)),
      ]);
      for (const id of runIds) {
        const r = await tx.agentRun.findUniqueOrThrow({ where: { id } });
        const p = agentRunPatch(r, needles, r.candidateId === candidateId || (!!r.matchId && matchIds.includes(r.matchId)));
        await tx.agentRun.update({ where: { id }, data: { input: jsonIn(p.input), output: jsonIn(p.output), toolCallsJson: jsonIn(p.toolCallsJson) as Prisma.InputJsonValue, error: p.error } });
      }
      counts.agentRuns = runIds.size;

      const linkedEntities = [candidateId, ...matchIds, ...threadIds, ...sessionIds];
      const auditIds = new Set([
        ...(await tx.auditLog.findMany({ where: { entityId: { in: linkedEntities } }, select: { id: true } })).map((r) => r.id),
        ...(await idsMentioning(tx, 'AuditLog', ['actor', 'before', 'after', 'metadata'], patterns)),
      ]);
      for (const id of auditIds) {
        const a = await tx.auditLog.findUniqueOrThrow({ where: { id } });
        const p = auditPatch(a, needles, linkedEntities.includes(a.entityId));
        await tx.auditLog.update({ where: { id }, data: { actor: p.actor, before: jsonIn(p.before), after: jsonIn(p.after), metadata: jsonIn(p.metadata) } });
      }
      counts.auditLogs = auditIds.size;

      for (const id of await idsMentioning(tx, 'OutboxEvent', ['payload'], patterns)) {
        const e: OutboxEvent = await tx.outboxEvent.findUniqueOrThrow({ where: { id } });
        await tx.outboxEvent.update({ where: { id }, data: { payload: jsonIn(scrubJson(e.payload, needles, 'exact')) as Prisma.InputJsonValue } });
        counts.outboxEvents += 1;
      }
      for (const id of await idsMentioning(tx, 'DeadLetter', ['payload', 'error'], patterns)) {
        const d: DeadLetter = await tx.deadLetter.findUniqueOrThrow({ where: { id } });
        await tx.deadLetter.update({ where: { id }, data: { payload: jsonIn(scrubJson(d.payload, needles, 'exact')), error: scrubText(d.error, needles, 'exact') } });
        counts.deadLetters += 1;
      }
      for (const id of await idsMentioning(tx, 'SourcingBatch', ['stats', 'error'], patterns)) {
        const b: SourcingBatch = await tx.sourcingBatch.findUniqueOrThrow({ where: { id } });
        await tx.sourcingBatch.update({
          where: { id },
          data: { stats: jsonIn(scrubJson(b.stats, needles, 'exact')), error: b.error === null ? null : scrubText(b.error, needles, 'exact') },
        });
        counts.batches += 1;
      }

      const audit = auditRow(candidateId, opts, now, counts, activeMatches);
      await tx.auditLog.create({ data: { ...audit, before: Prisma.DbNull, after: jsonIn(audit.after), metadata: jsonIn(audit.metadata) } });
      return { candidateId, erasedAt: now.toISOString(), alreadyErased: false, activeMatches, counts };
    },
    { timeout: 60_000, maxWait: 10_000 },
  );
}

// ---------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------

/**
 * Candidates eligible for retention erasure: not yet erased, every match terminal (REJECTED / HIRED, or
 * CLIENT_NOTIFIED with a recorded client decision) and untouched (matches + candidate) since the cutoff.
 * A candidate with no match at all is eligible once it was last seen before the cutoff (stale sourcing data).
 */
export async function findRetentionCandidates(ctx: PrivacyCtx, now: Date, limit = 200): Promise<string[]> {
  const days = ctx.config.piiRetentionDays;
  if (!days || days <= 0) return [];
  const cutoff = new Date(now.getTime() - days * 86_400_000);

  if (ctx.mode === 'prisma') {
    const db = ctx.db as PrismaClient | null;
    if (!db) throw new Error("privacy: mode is 'prisma' but ctx.db is null");
    const rows = await db.sourcedCandidate.findMany({
      where: {
        erasedAt: null,
        updatedAt: { lt: cutoff },
        lastSeenAt: { lt: cutoff },
        matches: {
          every: {
            updatedAt: { lt: cutoff },
            OR: [{ state: { in: ['REJECTED', 'HIRED'] } }, { state: 'CLIENT_NOTIFIED', report: { decision: { not: null } } }],
          },
        },
      },
      select: { id: true },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    });
    return rows.map((r) => r.id);
  }

  const m = ctx.memory;
  const decided = new Set(m.ClientReport.filter((r) => r.decision !== null).map((r) => r.matchId));
  const out: string[] = [];
  for (const c of m.SourcedCandidate) {
    if (out.length >= limit) break;
    if (c.erasedAt || c.updatedAt >= cutoff || c.lastSeenAt >= cutoff) continue;
    const matches = m.JobMatch.filter((x) => x.candidateId === c.id);
    const allDone = matches.every(
      (x) => x.updatedAt < cutoff && (TERMINAL.has(x.state) || (x.state === 'CLIENT_NOTIFIED' && decided.has(x.id))),
    );
    if (allDone) out.push(c.id);
  }
  return out;
}

/** One retention sweep: erases every eligible candidate (bounded batch). Returns the erased ids. */
export async function runRetentionSweep(ctx: PrivacyCtx, limit = 200): Promise<string[]> {
  const ids = await findRetentionCandidates(ctx, ctx.clock(), limit);
  const erased: string[] = [];
  const failures: unknown[] = [];
  for (const id of ids) {
    // One bad row must not block the others: erase what we can, then surface the failure (queue retry / DLQ).
    try {
      const res = await eraseCandidate(ctx, id, { actor: RETENTION_ACTOR, reason: 'retention' });
      if (!res.alreadyErased) erased.push(id);
    } catch (err) {
      failures.push(err);
    }
  }
  if (failures.length > 0 && erased.length === 0) throw failures[0];
  return erased;
}
