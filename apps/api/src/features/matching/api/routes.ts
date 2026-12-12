/**
 * HITL gate 1 HTTP API (prefix /api is applied by core):
 *   GET  /matches?jobId=&state=&limit=   -> { items: MatchView[] }
 *   GET  /matches/:id                    -> MatchView (redacted profile, evidence, rubric scores, verdict, fairness notes)
 *   POST /matches/:id/approve {note?}    -> MatchView   (409 if not pending / already approved)
 *   POST /matches/:id/reject  {reason}   -> MatchView   (409 if not awaiting review)
 * Auth: staff only (core default roles admin, recruiter). approvedBy / rejectedBy = the token's email; a
 * `recruiter` field in the body is ignored.
 * Review is blind: views expose the redacted profile only, never the candidate's name or contact details.
 */
import type { FastifyInstance } from 'fastify';
import { NotFoundError, parseOrThrow, zId } from '@platform/shared';
import { z } from 'zod';
import { MATCH_STATES, requireUser, type Job, type JobMatch, type MatchState } from '../../../core/contracts';
import type { MatchingRepository } from '../repository/matching-repository';
import type { MatchingService } from '../workers/matching-service';

const ListQuery = z.object({
  jobId: z.string().trim().min(1).optional(),
  state: z.enum(MATCH_STATES as [MatchState, ...MatchState[]]).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});
const IdParams = z.object({ id: zId });
const ApproveBody = z.object({ note: z.string().trim().max(2000).optional() });
const RejectBody = z.object({ reason: z.string().trim().min(1).max(2000) });

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export function toMatchView(m: JobMatch, job: Job | null | undefined) {
  const scores = obj(m.scores);
  const redacted = obj(m.redactedProfile);
  const fields = obj(redacted.fields);
  return {
    id: m.id,
    jobId: m.jobId,
    jobTitle: job?.title ?? null,
    jobClient: job?.client ?? null,
    candidateId: m.candidateId,
    batchId: m.batchId,
    state: m.state,
    verdict: m.verdict,
    overallScore: m.overallScore,
    vectorSimilarity: m.vectorSimilarity,
    summary: (scores.summary as string | undefined) ?? null,
    rubricScores: (scores.rubric as unknown[] | undefined) ?? [],
    hardConstraints: (scores.hardConstraints as unknown[] | undefined) ?? [],
    scoreBreakdown: scores.breakdown ?? null,
    evidence: (m.evidence as unknown[] | null) ?? [],
    fairnessNotes: m.fairnessNotes ?? null,
    redactedProfile: m.redactedProfile ?? null,
    candidate: {
      headline: (fields.headline as string | null | undefined) ?? null,
      yearsExperience: (fields.yearsExperience as number | null | undefined) ?? null,
      skills: (fields.skills as string[] | undefined) ?? [],
    },
    gaps: m.gaps,
    approvedBy: m.approvedBy,
    approvedAt: m.approvedAt,
    approvalNote: m.approvalNote,
    rejectedBy: m.rejectedBy,
    rejectedAt: m.rejectedAt,
    rejectedReason: m.rejectedReason,
    stateChangedAt: m.stateChangedAt,
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
  };
}
export type MatchView = ReturnType<typeof toMatchView>;

export async function registerMatchingRoutes(app: FastifyInstance, repo: MatchingRepository, service: MatchingService) {
  const view = async (m: JobMatch) => toMatchView(m, await repo.getJob(m.jobId));

  app.get('/matches', async (req) => {
    const q = parseOrThrow(ListQuery, req.query ?? {}, 'Invalid query');
    const rows = await repo.listMatches(q);
    const jobs = new Map((await repo.getJobs([...new Set(rows.map((r) => r.jobId))])).map((j) => [j.id, j]));
    return { items: rows.map((r) => toMatchView(r, jobs.get(r.jobId))) };
  });

  app.get('/matches/:id', async (req) => {
    const { id } = parseOrThrow(IdParams, req.params);
    const m = await repo.getMatch(id);
    if (!m) throw new NotFoundError('Match', id);
    return view(m);
  });

  app.post('/matches/:id/approve', async (req) => {
    const { id } = parseOrThrow(IdParams, req.params);
    const body = parseOrThrow(ApproveBody, req.body ?? {}, 'Invalid body');
    return view(await service.approve(id, requireUser(req).email, body.note ?? null));
  });

  app.post('/matches/:id/reject', async (req) => {
    const { id } = parseOrThrow(IdParams, req.params);
    const body = parseOrThrow(RejectBody, req.body ?? {}, 'Invalid body');
    return view(await service.reject(id, requireUser(req).email, body.reason));
  });
}
