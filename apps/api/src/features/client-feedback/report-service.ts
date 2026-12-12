/**
 * client-feedback application service: report generation (Agent 6), HITL Gate 2 sign-off, delivery to
 * the Client Portal outbox, hiring decisions and the per-match audit trail.
 */
import { ConflictError, NotFoundError, NotReadyError, PIIRedactor, createId } from '@platform/shared';
import {
  EVENTS,
  MatchState,
  outboxMessage,
  SETTINGS,
  ClientReportStatus,
  transitionMatch,
  type AgentRun,
  type AuditLog,
  type ClientReport,
  type FeatureContext,
  type HiringDecision,
  type JobMatch,
} from '../../core/contracts';
import { ClientFeedbackAgent } from './agent/client-feedback-agent';
import { compositeScore, matchMachine, policyRecommendation, reportMachine } from './domain/policy';
import {
  CALIBER_DIMENSIONS,
  DELIVERY_CHANNEL,
  DIMENSION_LABELS,
  firstNameOf,
  num,
  otherNamePartsOf,
  readBooleanSetting,
  readBrief,
  readDimensions,
  readMatchEvidence,
  readMustHaveSkills,
  readRubric,
  readSessionEvidence,
  str,
  strArray,
  rubricTo100,
  to100,
  type AuditTrailEntry,
  type CaliberSnapshotDTO,
  type ClientBrief,
  type JobSnapshotDTO,
  type MatchSnapshotDTO,
  type TranscriptLineDTO,
} from './domain/types';
import type { ClientFeedbackRepository } from './repository/client-feedback-repository';

const SYSTEM_ACTOR = 'system:client-feedback';
/** Match states from which a report can never be generated (skip instead of retrying). */
const REPORT_NEVER_STATES = new Set<string>([MatchState.CLIENT_NOTIFIED, MatchState.HIRED, MatchState.REJECTED]);
const redactor = new PIIRedactor();

export interface ReportListItem {
  id: string;
  matchId: string;
  jobId: string;
  jobTitle: string | null;
  client: string | null;
  candidateId: string;
  candidateFirstName: string;
  headline: string | null;
  matchScore: number | null;
  caliberScore: number | null;
  recommendation: string | null;
  status: ClientReport['status'];
  matchState: string | null;
  decision: ClientReport['decision'];
  signedOffBy: string | null;
  signedOffAt: Date | null;
  deliveredAt: Date | null;
  deliveryChannel: typeof DELIVERY_CHANNEL | null;
  createdAt: Date;
}

export class ClientFeedbackService {
  private readonly agent: ClientFeedbackAgent;

  constructor(
    private readonly repo: ClientFeedbackRepository,
    private readonly ctx: Pick<FeatureContext, 'llm' | 'agentRuns' | 'clock' | 'audit' | 'eventBus' | 'config' | 'mode' | 'db' | 'memory'>,
  ) {
    this.agent = new ClientFeedbackAgent({ llm: ctx.llm, agentRuns: ctx.agentRuns, clock: ctx.clock });
  }

  // -------------------------------------------------------------------------
  // HITL Gate 2 setting
  // -------------------------------------------------------------------------

  async getHitlSettings(): Promise<{ gate2Enabled: boolean; source: 'setting' | 'config' }> {
    const stored = readBooleanSetting(await this.repo.getSetting(SETTINGS.HITL_GATE2_ENABLED));
    return stored === null
      ? { gate2Enabled: this.ctx.config.hitlGate2Enabled, source: 'config' }
      : { gate2Enabled: stored, source: 'setting' };
  }

  async setHitlSettings(gate2Enabled: boolean, actor = 'recruiter'): Promise<{ gate2Enabled: boolean; source: 'setting' }> {
    const before = await this.getHitlSettings();
    await this.repo.setSetting(SETTINGS.HITL_GATE2_ENABLED, gate2Enabled);
    await this.ctx.audit.log({
      actor,
      action: 'HITL_GATE2_SETTING_CHANGED',
      entityType: 'AppSetting',
      entityId: SETTINGS.HITL_GATE2_ENABLED,
      before: { gate2Enabled: before.gate2Enabled },
      after: { gate2Enabled },
    });
    return { gate2Enabled, source: 'setting' };
  }

  // -------------------------------------------------------------------------
  // Generation (INTERVIEW_SCORED -> queue job `report:{matchId}`)
  // -------------------------------------------------------------------------

  async generateReport(payload: { matchId: string; sessionId?: string }): Promise<ClientReport | null> {
    const existing = await this.repo.findReportByMatch(payload.matchId);
    if (existing) {
      // idempotent: one report per match. Resume an auto-delivery that crashed after the report was created.
      if (existing.status === ClientReportStatus.DRAFT) {
        const m = await this.repo.getMatch(existing.matchId);
        if (m?.state === MatchState.SCORED) return this.deliver(existing, SYSTEM_ACTOR, { autoDelivered: true });
      }
      return existing;
    }

    const match = await this.repo.getMatch(payload.matchId);
    if (!match) throw new NotFoundError('JobMatch', payload.matchId);
    if (match.state !== MatchState.SCORED) {
      // Terminal / already-past states can never produce a report; anything earlier is "not yet": throw so the
      // queue retries with backoff instead of completing the job and burning `report:{matchId}`.
      if (REPORT_NEVER_STATES.has(match.state)) return null;
      throw new NotReadyError(`JobMatch '${match.id}' is ${match.state}; a client report needs SCORED`, { state: match.state });
    }
    const session =
      (payload.sessionId ? await this.repo.getSession(payload.sessionId) : null) ??
      (await this.repo.getSessionByMatch(match.id));
    if (!session) throw new NotFoundError('InterviewSession for match', match.id);

    const [job, candidate, messages] = await Promise.all([
      this.repo.getJob(match.jobId),
      this.repo.getCandidate(match.candidateId),
      this.repo.listInterviewMessages(session.id),
    ]);
    const firstName = firstNameOf(candidate?.fullName);
    const scrubNames = otherNamePartsOf(candidate?.fullName);

    const jobDto: JobSnapshotDTO = {
      jobId: match.jobId,
      title: job?.title ?? 'Untitled role',
      client: job?.client ?? 'Client',
      mustHaveSkills: readMustHaveSkills(job?.criteria),
    };
    const matchDto: MatchSnapshotDTO = {
      matchId: match.id,
      jobId: match.jobId,
      candidateId: match.candidateId,
      state: match.state,
      verdict: match.verdict ?? null,
      overallScore: to100(num(match.overallScore)),
      rubric: readRubric(match.scores).map((r) => ({ ...r, score: rubricTo100(r.score) })),
      evidence: readMatchEvidence(match.evidence),
      gaps: strArray(match.gaps),
    };
    const caliberDto: CaliberSnapshotDTO = {
      sessionId: session.id,
      caliberScore: to100(num(session.caliberScore)),
      dimensions: readDimensions(session.scoreBreakdown),
      strengths: strArray(session.strengths),
      redFlags: strArray(session.redFlags),
      evidence: readSessionEvidence(session.evidence).map((e) => ({ ...e, quote: this.scrub(e.quote, scrubNames) })),
      summary: str(session.summary) ? this.scrub(session.summary as string, scrubNames) : null,
      completedAt: session.completedAt ?? null,
    };
    const transcript: TranscriptLineDTO[] = messages.map((m) => ({
      turn: m.turn,
      role: m.role,
      content: m.role === 'CANDIDATE' ? this.scrub(m.content, scrubNames) : m.content,
    }));
    const policy = policyRecommendation(matchDto, caliberDto);

    const composed = await this.agent.run(
      { candidate: { candidateId: match.candidateId, firstName }, job: jobDto, match: matchDto, caliber: caliberDto, transcript, policyRecommendation: policy },
      { jobId: match.jobId, candidateId: match.candidateId, matchId: match.id, batchId: match.batchId ?? undefined },
    );

    const { gate2Enabled } = await this.getHitlSettings();
    const reportId = createId('rpt');
    const brief: ClientBrief = {
      version: 1,
      headline: composed.headline,
      executiveSummary: composed.executiveSummary,
      candidate: { candidateId: match.candidateId, firstName },
      job: { jobId: jobDto.jobId, title: jobDto.title, client: jobDto.client },
      matchAssessment: {
        blindMatchScore: matchDto.overallScore,
        verdict: matchDto.verdict,
        rubric: matchDto.rubric,
        note: 'Scored blind: the matching agent evaluated a PII-redacted profile (no name, contact, gender, age or photo).',
      },
      interviewAssessment: {
        caliberScore: caliberDto.caliberScore,
        dimensions: CALIBER_DIMENSIONS.map((key) => ({ key, label: DIMENSION_LABELS[key], score: caliberDto.dimensions[key] })),
        summary: caliberDto.summary,
      },
      topStrengths: composed.topStrengths,
      risks: composed.risks,
      transcriptHighlights: composed.transcriptHighlights,
      recommendation: {
        action: composed.recommendation,
        rationale: composed.recommendationRationale,
        policyAction: composed.policyRecommendation,
        compositeScore: compositeScore(matchDto.overallScore, caliberDto.caliberScore),
      },
      highlightVerification: composed.highlightVerification,
      auditTrail: [],
      delivery: { channel: DELIVERY_CHANNEL },
      generatedAt: this.ctx.clock().toISOString(),
    };
    brief.auditTrail = await this.buildAuditTrail(match, reportId);

    const created = await this.repo.createReport({
      id: reportId,
      matchId: match.id,
      jobId: match.jobId,
      candidateId: match.candidateId,
      sessionId: session.id,
      status: gate2Enabled ? ClientReportStatus.PENDING_SIGNOFF : ClientReportStatus.DRAFT,
      brief,
      matchScore: matchDto.overallScore,
      caliberScore: caliberDto.caliberScore,
      recommendation: composed.recommendation,
    });
    if (!created) return this.repo.findReportByMatch(match.id); // lost a race - another worker created it

    await this.ctx.audit.log({
      actor: 'ClientFeedbackAgent',
      action: 'CLIENT_REPORT_GENERATED',
      entityType: 'ClientReport',
      entityId: created.id,
      after: { status: created.status, recommendation: created.recommendation, caliberScore: created.caliberScore },
      metadata: { matchId: match.id, jobId: match.jobId, candidateId: match.candidateId, gate2Enabled },
    });

    if (gate2Enabled) return created;
    return this.deliver(created, SYSTEM_ACTOR, { autoDelivered: true });
  }

  // -------------------------------------------------------------------------
  // HITL Gate 2 sign-off + delivery
  // -------------------------------------------------------------------------

  async signoff(matchOrReportId: string, recruiter: string, note?: string): Promise<ClientReport> {
    const report = await this.resolveReport(matchOrReportId);
    if (report.status !== ClientReportStatus.PENDING_SIGNOFF) {
      reportMachine.assert(report.status, ClientReportStatus.DELIVERED); // DELIVERED -> DELIVERED throws 409
      throw new ConflictError(`ClientReport '${report.id}' is ${report.status}; sign-off requires PENDING_SIGNOFF`);
    }
    const signedOffAt = this.ctx.clock();
    await this.ctx.audit.log({
      actor: recruiter,
      action: 'CLIENT_REPORT_SIGNED_OFF',
      entityType: 'ClientReport',
      entityId: report.id,
      before: { status: report.status },
      after: { status: ClientReportStatus.DELIVERED, signedOffBy: recruiter },
      metadata: { matchId: report.matchId, gate: 'HITL_GATE_2', ...(note ? { note } : {}) },
    });
    return this.deliver(report, recruiter, { signedOffBy: recruiter, signedOffAt });
  }

  private async deliver(
    report: ClientReport,
    actor: string,
    opts: { signedOffBy?: string; signedOffAt?: Date; autoDelivered?: boolean },
  ): Promise<ClientReport> {
    const match = await this.repo.getMatch(report.matchId);
    if (!match) throw new NotFoundError('JobMatch', report.matchId);
    reportMachine.assert(report.status, ClientReportStatus.DELIVERED);
    matchMachine.assert(match.state, MatchState.CLIENT_NOTIFIED);

    const deliveredAt = this.ctx.clock();
    // Match CLIENT_NOTIFIED + report DELIVERED + audit + CLIENT_REPORT_DELIVERED outbox row: one transaction.
    const moved = await transitionMatch(this.ctx, {
      feature: 'client-feedback',
      matchId: match.id,
      from: match.state,
      to: MatchState.CLIENT_NOTIFIED,
      also: this.repo.reportWrites(report.id, report.status, {
        status: ClientReportStatus.DELIVERED,
        deliveredAt,
        ...(opts.signedOffBy ? { signedOffBy: opts.signedOffBy, signedOffAt: opts.signedOffAt ?? deliveredAt } : {}),
      }),
      audit: {
        actor,
        action: 'MATCH_STATE_CHANGED',
        before: { state: match.state },
        after: { state: MatchState.CLIENT_NOTIFIED },
        metadata: { reportId: report.id, reason: opts.autoDelivered ? 'gate2_disabled_auto_delivery' : 'gate2_signoff' },
      },
      events: [outboxMessage(EVENTS.CLIENT_REPORT_DELIVERED, { matchId: match.id, reportId: report.id }, `report-delivered:${report.id}`)],
    });
    if (!moved.ok) throw new ConflictError(`JobMatch '${match.id}' is no longer ${match.state}`);
    const delivered = (await this.repo.findReportById(report.id)) ?? report;

    await this.ctx.audit.log({
      actor,
      action: 'CLIENT_REPORT_DELIVERED',
      entityType: 'ClientReport',
      entityId: report.id,
      before: { status: report.status },
      after: { status: ClientReportStatus.DELIVERED, deliveredAt: deliveredAt.toISOString(), deliveryChannel: DELIVERY_CHANNEL },
      metadata: { matchId: match.id, autoDelivered: !!opts.autoDelivered },
    });
    return delivered;
  }

  // -------------------------------------------------------------------------
  // Client hiring decision
  // -------------------------------------------------------------------------

  async decide(reportOrMatchId: string, decision: HiringDecision, decidedBy = 'client', note?: string): Promise<ClientReport> {
    const report = await this.resolveReport(reportOrMatchId);
    const match = await this.repo.getMatch(report.matchId);
    if (!match) throw new NotFoundError('JobMatch', report.matchId);
    if (report.status !== ClientReportStatus.DELIVERED) {
      throw new ConflictError(`ClientReport '${report.id}' is ${report.status}; a decision requires a DELIVERED report`);
    }
    if (report.decision) throw new ConflictError(`ClientReport '${report.id}' already has decision ${report.decision}`);
    if (match.state !== MatchState.CLIENT_NOTIFIED) {
      throw new ConflictError(`JobMatch '${match.id}' is ${match.state}; a decision requires CLIENT_NOTIFIED`);
    }
    const target = decision === 'HIRED' ? MatchState.HIRED : MatchState.REJECTED;
    matchMachine.assert(match.state, target);

    const moved = await transitionMatch(this.ctx, {
      feature: 'client-feedback',
      matchId: match.id,
      from: match.state,
      to: target,
      also: this.repo.reportWrites(report.id, ClientReportStatus.DELIVERED, { decision, decidedBy, decidedAt: this.ctx.clock() }),
      audit: {
        actor: decidedBy,
        action: 'MATCH_STATE_CHANGED',
        before: { state: match.state },
        after: { state: target },
        metadata: { reportId: report.id, reason: 'client_decision' },
      },
    });
    if (!moved.ok) throw new ConflictError(`JobMatch '${match.id}' is no longer ${match.state}`);
    const updated = (await this.repo.findReportById(report.id)) ?? report;
    await this.ctx.audit.log({
      actor: decidedBy,
      action: 'CLIENT_HIRING_DECISION',
      entityType: 'ClientReport',
      entityId: report.id,
      before: { decision: null },
      after: { decision },
      metadata: { matchId: match.id, ...(note ? { note } : {}) },
    });
    return updated;
  }

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  async list(filter: { status?: ClientReport['status']; jobId?: string } = {}): Promise<ReportListItem[]> {
    const reports = await this.repo.listReports(filter);
    const [jobs, matches, candidates] = await Promise.all([
      this.repo.getJobs([...new Set(reports.map((r) => r.jobId))]),
      this.repo.getMatches(reports.map((r) => r.matchId)),
      this.repo.getCandidates([...new Set(reports.map((r) => r.candidateId))]),
    ]);
    return reports.map((r) => {
      const job = jobs.find((j) => j.id === r.jobId);
      const brief = readBrief(r.brief);
      return {
        id: r.id,
        matchId: r.matchId,
        jobId: r.jobId,
        jobTitle: job?.title ?? brief.job?.title ?? null,
        client: job?.client ?? brief.job?.client ?? null,
        candidateId: r.candidateId,
        candidateFirstName: brief.candidate?.firstName ?? firstNameOf(candidates.find((c) => c.id === r.candidateId)?.fullName),
        headline: brief.headline ?? null,
        matchScore: r.matchScore,
        caliberScore: r.caliberScore,
        recommendation: r.recommendation,
        status: r.status,
        matchState: matches.find((m) => m.id === r.matchId)?.state ?? null,
        decision: r.decision,
        signedOffBy: r.signedOffBy,
        signedOffAt: r.signedOffAt,
        deliveredAt: r.deliveredAt,
        deliveryChannel: r.status === ClientReportStatus.DELIVERED ? DELIVERY_CHANNEL : null,
        createdAt: r.createdAt,
      };
    });
  }

  async get(reportOrMatchId: string) {
    const report = await this.resolveReport(reportOrMatchId);
    const [item] = await this.list({}).then((all) => all.filter((i) => i.id === report.id));
    const match = await this.repo.getMatch(report.matchId);
    return {
      ...item,
      sessionId: report.sessionId,
      decidedBy: report.decidedBy,
      decidedAt: report.decidedAt,
      brief: report.brief,
      auditTrail: match ? await this.buildAuditTrail(match, report.id) : [],
    };
  }

  private async resolveReport(id: string): Promise<ClientReport> {
    const report = (await this.repo.findReportById(id)) ?? (await this.repo.findReportByMatch(id));
    if (!report) throw new NotFoundError('ClientReport', id);
    return report;
  }

  /** Agent runs + HITL decisions + state changes for this match, oldest first. */
  async buildAuditTrail(match: JobMatch, reportId?: string): Promise<AuditTrailEntry[]> {
    const session = await this.repo.getSessionByMatch(match.id);
    const ids = [match.id, reportId, session?.id].filter((x): x is string => !!x);
    const [runs, logs] = await Promise.all([this.repo.listAgentRunsForMatch(match), this.repo.listAuditLogs(ids)]);
    const entries: AuditTrailEntry[] = [...runs.map(runEntry), ...logs.map(auditEntry)];
    return entries.sort((a, b) => a.at.localeCompare(b.at));
  }

  private scrub(text: string, names: string[]): string {
    return redactor.redact(text, { names }).text;
  }
}

function runEntry(r: AgentRun): AuditTrailEntry {
  const calls = Array.isArray(r.toolCallsJson) ? r.toolCallsJson.length : 0;
  return {
    kind: 'AGENT_RUN',
    at: r.startedAt.toISOString(),
    actor: r.agentName,
    action: `${r.agentName} ${r.status}`,
    detail: `${r.featureName} | ${calls} tool call(s) | ${r.tokensUsed} tokens | ${r.latencyMs} ms${r.error ? ` | error: ${r.error}` : ''}`,
    refId: r.id,
  };
}

const HITL_ACTION = /APPROV|REJECT|SIGNED_OFF|DECISION|HITL/i;

function auditEntry(a: AuditLog): AuditTrailEntry {
  const state = (v: unknown) =>
    v && typeof v === 'object' ? ((v as Record<string, unknown>).state ?? (v as Record<string, unknown>).status ?? (v as Record<string, unknown>).decision) : undefined;
  const from = state(a.before);
  const to = state(a.after);
  return {
    kind: HITL_ACTION.test(a.action) ? 'HITL_DECISION' : 'AUDIT',
    at: a.createdAt.toISOString(),
    actor: a.actor,
    action: a.action,
    detail: `${a.entityType}${from !== undefined || to !== undefined ? `: ${String(from ?? '-')} -> ${String(to ?? '-')}` : ''}`,
    refId: a.id,
  };
}

