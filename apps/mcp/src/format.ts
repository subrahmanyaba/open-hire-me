/**
 * Projections that turn API payloads into compact, model-friendly output.
 *
 * PII policy: match views are blind in the API (no name / email / phone / links). The MCP layer never widens that:
 * `safeMatch` whitelists fields, and `scrubPII` defensively drops contact-ish keys and masks e-mail / phone / URL
 * patterns in any string, so a regression in the API cannot leak contact details to an MCP client.
 */
import type { AgentRun, Job, MatchView, ReportDetail, ReportListItem, SourcingBatch } from './api-client';

const PII_KEYS = new Set([
  'fullname',
  'candidatename',
  'firstname',
  'lastname',
  'email',
  'emails',
  'phone',
  'phones',
  'phonenumber',
  'links',
  'link',
  'url',
  'urls',
  'linkedin',
  'github',
  'website',
  'photo',
  'photourl',
  'avatar',
  'address',
  'location',
  'dob',
  'dateofbirth',
  'age',
  'gender',
  'contact',
  'valuehash',
]);

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const URL_RE = /\bhttps?:\/\/[^\s)]+/gi;
// 9+ digits with common separators, optionally with a leading +; avoids plain years / scores.
const PHONE_RE = /(?<![\w.])\+?\d[\d\s().-]{7,}\d(?![\w.])/g;

export function scrubText(s: string): string {
  return s.replace(EMAIL_RE, '[REDACTED_EMAIL]').replace(URL_RE, '[REDACTED_URL]').replace(PHONE_RE, (m) =>
    m.replace(/\D/g, '').length >= 9 ? '[REDACTED_PHONE]' : m,
  );
}

/** Deep copy without PII-keyed fields; strings are pattern-scrubbed. */
export function scrubPII<T>(value: T): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return scrubText(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, inner] of Object.entries(v as Record<string, unknown>)) {
        if (PII_KEYS.has(k.toLowerCase())) continue;
        out[k] = walk(inner);
      }
      return out;
    }
    return v;
  };
  return walk(value) as T;
}

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

export function jobRow(j: Job) {
  return {
    id: j.id,
    title: j.title,
    client: j.client,
    state: j.state,
    allowedTransitions: j.allowedTransitions ?? [],
    lastSourcedAt: j.lastSourcedAt ?? null,
    createdAt: j.createdAt,
  };
}

export function jobDetail(j: Job) {
  return {
    ...jobRow(j),
    constraints: j.constraints ?? null,
    criteria: j.criteria ?? null,
    rubric: j.rubric ?? null,
    booleanQueries: j.booleanQueries ?? [],
    onboardedAt: j.onboardedAt ?? null,
    onboardingError: j.onboardingError ?? null,
    rawDescription: j.rawDescription,
  };
}

export function jobLine(j: Job): string {
  return `- ${j.id} | ${j.title} @ ${j.client} | ${j.state}`;
}

export function jobText(j: Job): string {
  const crit = rec(j.criteria);
  const must = Array.isArray(crit.mustHaveSkills) ? (crit.mustHaveSkills as unknown[]).map(String) : [];
  const nice = Array.isArray(crit.niceToHaveSkills) ? (crit.niceToHaveSkills as unknown[]).map(String) : [];
  const rubric = (j.rubric ?? []).map((r) => {
    const label = str(r.label) ?? str(r.key) ?? str(r.criterion) ?? 'criterion';
    const w = num(r.weight);
    return `  - ${label}${w !== null ? ` (weight ${w})` : ''}`;
  });
  return [
    `Job ${j.id}: ${j.title} @ ${j.client}`,
    `State: ${j.state}; allowed next: ${(j.allowedTransitions ?? []).join(', ') || 'none'}`,
    j.onboardingError ? `Onboarding error: ${j.onboardingError}` : null,
    must.length ? `Must-have: ${must.join(', ')}` : null,
    nice.length ? `Nice-to-have: ${nice.join(', ')}` : null,
    rubric.length ? `Rubric:\n${rubric.join('\n')}` : null,
    `Last sourced: ${j.lastSourcedAt ?? 'never'}`,
  ]
    .filter(Boolean)
    .join('\n');
}

// ---------------------------------------------------------------------------
// Sourcing
// ---------------------------------------------------------------------------

export function batchRow(b: SourcingBatch) {
  return {
    id: b.id,
    trigger: b.trigger,
    status: b.status,
    jobIds: b.jobIds ?? [],
    requestedBy: b.requestedBy ?? null,
    jobsProcessed: b.jobsProcessed ?? 0,
    candidatesFound: b.candidatesFound ?? 0,
    candidatesNew: b.candidatesNew ?? 0,
    candidatesDuplicate: b.candidatesDuplicate ?? 0,
    sourcedCandidateCount: (b.sourcedCandidateIds ?? []).length,
    error: b.error ?? null,
    createdAt: b.createdAt,
    completedAt: b.completedAt ?? null,
  };
}

export function batchLine(b: SourcingBatch): string {
  return `- ${b.id} | ${b.status} (${b.trigger}) | jobs ${b.jobsProcessed ?? 0} | found ${b.candidatesFound ?? 0}, new ${
    b.candidatesNew ?? 0
  }, dup ${b.candidatesDuplicate ?? 0}${b.error ? ` | error: ${b.error}` : ''}`;
}

// ---------------------------------------------------------------------------
// Matches (blind)
// ---------------------------------------------------------------------------

/** Whitelisted, PII-scrubbed match projection. */
export function safeMatch(m: MatchView) {
  const profile = rec(m.redactedProfile);
  const fields = rec(profile.fields);
  const redactions = Array.isArray(profile.redactions) ? (profile.redactions as unknown[]) : [];
  const redactionCounts: Record<string, number> = {};
  for (const r of redactions) {
    const t = str(rec(r).type) ?? 'OTHER';
    redactionCounts[t] = (redactionCounts[t] ?? 0) + 1;
  }
  const safe = scrubPII({
    id: m.id,
    jobId: m.jobId,
    jobTitle: m.jobTitle ?? null,
    jobClient: m.jobClient ?? null,
    candidateId: m.candidateId,
    batchId: m.batchId ?? null,
    state: m.state,
    verdict: m.verdict ?? null,
    overallScore: m.overallScore ?? null,
    vectorSimilarity: m.vectorSimilarity ?? null,
    summary: m.summary ?? null,
    candidate: {
      headline: m.candidate?.headline ?? null,
      yearsExperience: m.candidate?.yearsExperience ?? null,
      skills: m.candidate?.skills ?? [],
    },
    rubricScores: m.rubricScores ?? [],
    hardConstraints: m.hardConstraints ?? [],
    evidence: m.evidence ?? [],
    gaps: m.gaps ?? [],
    fairnessNotes: m.fairnessNotes ?? null,
    redactedProfile: {
      summary: fields.summary ?? null,
      experience: fields.experience ?? [],
      education: fields.education ?? [],
    },
    approvedBy: m.approvedBy ?? null,
    approvedAt: m.approvedAt ?? null,
    approvalNote: m.approvalNote ?? null,
    rejectedBy: m.rejectedBy ?? null,
    rejectedAt: m.rejectedAt ?? null,
    rejectedReason: m.rejectedReason ?? null,
    stateChangedAt: m.stateChangedAt ?? null,
  });
  // Added after scrubbing: the keys are redaction TYPES (e.g. EMAIL), which the key filter would otherwise drop.
  return { ...safe, redactedProfile: { ...safe.redactedProfile, redactionCounts } };
}

export function matchRow(m: MatchView) {
  return scrubPII({
    id: m.id,
    jobId: m.jobId,
    jobTitle: m.jobTitle ?? null,
    candidateId: m.candidateId,
    state: m.state,
    verdict: m.verdict ?? null,
    overallScore: m.overallScore ?? null,
    headline: m.candidate?.headline ?? null,
    yearsExperience: m.candidate?.yearsExperience ?? null,
    gaps: m.gaps ?? [],
    stateChangedAt: m.stateChangedAt ?? null,
  });
}

const fmtScore = (n: number | null | undefined) => (typeof n === 'number' ? String(Math.round(n)) : 'n/a');

export function matchLine(m: MatchView): string {
  return scrubText(
    `- ${m.id} | ${m.jobTitle ?? m.jobId} | score ${fmtScore(m.overallScore)}/100 | ${m.verdict ?? 'no verdict'} | ${
      m.candidate?.headline ?? 'no headline'
    }${m.gaps?.length ? ` | gaps: ${m.gaps.join('; ')}` : ''}`,
  );
}

function describeItem(item: unknown): string {
  const r = rec(item);
  const label = str(r.label) ?? str(r.criterion) ?? str(r.key) ?? str(r.name) ?? str(r.constraint);
  const score = num(r.score);
  const detail = str(r.quote) ?? str(r.rationale) ?? str(r.detail) ?? str(r.reason) ?? str(r.evidence);
  const status = typeof r.passed === 'boolean' ? (r.passed ? 'PASS' : 'FAIL') : str(r.status) ?? str(r.result);
  if (!label && !detail) return JSON.stringify(item);
  return [label, score !== null ? `${score}/5` : null, status, detail ? `"${detail}"` : null].filter(Boolean).join(' - ');
}

function fairnessText(notes: unknown): string | null {
  if (!notes) return null;
  if (typeof notes === 'string') return `Fairness notes: ${notes}`;
  const n = rec(notes);
  const list = (v: unknown) => (Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))) : []);
  const warnings = list(n.proxySignalWarnings);
  const unverified = list(n.unverifiedCitations);
  const extra = list(n.notes);
  return [
    `Fairness: ${str(n.statement) ?? JSON.stringify(notes)}`,
    typeof n.protectedAttributesExcluded === 'boolean' ? `  protected attributes excluded: ${n.protectedAttributesExcluded}` : null,
    ...warnings.map((w) => `  ! ${w}`),
    ...unverified.map((u) => `  unverified citation: ${u}`),
    ...extra.map((x) => `  note: ${x}`),
  ]
    .filter(Boolean)
    .join('\n');
}

export function matchText(m: MatchView): string {
  const s = safeMatch(m);
  const lines = [
    `Match ${s.id} (${s.state}) for ${s.jobTitle ?? s.jobId}${s.jobClient ? ` @ ${s.jobClient}` : ''}`,
    `Candidate (blind): ${s.candidate.headline ?? 'n/a'}; ${s.candidate.yearsExperience ?? '?'} yrs; skills: ${
      s.candidate.skills.join(', ') || 'n/a'
    }`,
    `Overall ${fmtScore(s.overallScore)}/100, verdict ${s.verdict ?? 'n/a'}, vector similarity ${
      typeof s.vectorSimilarity === 'number' ? s.vectorSimilarity.toFixed(3) : 'n/a'
    }`,
    s.summary ? `Summary: ${s.summary}` : null,
    s.rubricScores.length ? `Rubric:\n${s.rubricScores.map((r) => `  - ${describeItem(r)}`).join('\n')}` : null,
    s.hardConstraints.length ? `Hard constraints:\n${s.hardConstraints.map((r) => `  - ${describeItem(r)}`).join('\n')}` : null,
    s.evidence.length ? `Evidence:\n${s.evidence.map((r) => `  - ${describeItem(r)}`).join('\n')}` : null,
    s.gaps.length ? `Gaps: ${s.gaps.join('; ')}` : null,
    fairnessText(s.fairnessNotes),
    s.approvedBy ? `Approved by ${s.approvedBy} at ${s.approvedAt}${s.approvalNote ? ` (${s.approvalNote})` : ''}` : null,
    s.rejectedBy ? `Rejected by ${s.rejectedBy} at ${s.rejectedAt}: ${s.rejectedReason ?? ''}` : null,
  ];
  return scrubText(lines.filter(Boolean).join('\n'));
}

// ---------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------

export function reportRow(r: ReportListItem) {
  return {
    id: r.id,
    matchId: r.matchId,
    jobId: r.jobId,
    jobTitle: r.jobTitle ?? null,
    client: r.client ?? null,
    candidateId: r.candidateId,
    candidateFirstName: r.candidateFirstName,
    headline: r.headline ?? null,
    matchScore: r.matchScore ?? null,
    caliberScore: r.caliberScore ?? null,
    recommendation: r.recommendation ?? null,
    status: r.status,
    matchState: r.matchState ?? null,
    decision: r.decision ?? null,
    signedOffBy: r.signedOffBy ?? null,
    deliveredAt: r.deliveredAt ?? null,
    createdAt: r.createdAt,
  };
}

export function reportLine(r: ReportListItem): string {
  return `- ${r.id} (match ${r.matchId}) | ${r.jobTitle ?? r.jobId} | ${r.candidateFirstName} | match ${fmtScore(
    r.matchScore,
  )}, caliber ${fmtScore(r.caliberScore)} | ${r.recommendation ?? 'n/a'} | ${r.status}${r.decision ? ` | ${r.decision}` : ''}`;
}

export function reportText(r: ReportDetail): string {
  const brief = rec(r.brief);
  const trail = (r.auditTrail ?? []).slice(-10).map((a) => `  - ${a.at} ${a.kind} ${a.actor}: ${a.action}`);
  return scrubText(
    [
      `Report ${r.id} for match ${r.matchId} - ${r.jobTitle ?? r.jobId}${r.client ? ` @ ${r.client}` : ''}`,
      `Candidate: ${r.candidateFirstName ?? 'n/a'}; status ${r.status}; match state ${r.matchState ?? 'n/a'}`,
      `Match ${fmtScore(r.matchScore)}/100, caliber ${fmtScore(r.caliberScore)}/100, recommendation ${r.recommendation ?? 'n/a'}`,
      r.decision ? `Client decision: ${r.decision}` : null,
      r.signedOffBy ? `Signed off by ${r.signedOffBy} at ${r.signedOffAt}` : null,
      str(brief.headline) ? `Headline: ${brief.headline}` : null,
      str(brief.executiveSummary) ? `Executive summary: ${brief.executiveSummary}` : null,
      trail.length ? `Recent audit trail:\n${trail.join('\n')}` : null,
    ]
      .filter(Boolean)
      .join('\n'),
  );
}

// ---------------------------------------------------------------------------
// Agent trace
// ---------------------------------------------------------------------------

export function traceRow(run: AgentRun, verbose = false) {
  const calls = Array.isArray(run.toolCallsJson) ? (run.toolCallsJson as unknown[]) : [];
  const toolNames = [...new Set(calls.map((c) => str(rec(c).name) ?? str(rec(c).tool) ?? 'unknown'))];
  const row: Record<string, unknown> = {
    id: run.id,
    agentName: run.agentName,
    featureName: run.featureName,
    status: run.status,
    error: run.error ?? null,
    model: run.model ?? null,
    tokensUsed: run.tokensUsed ?? 0,
    latencyMs: run.latencyMs ?? 0,
    toolCallCount: calls.length,
    tools: toolNames,
    jobId: run.jobId ?? null,
    candidateId: run.candidateId ?? null,
    matchId: run.matchId ?? null,
    batchId: run.batchId ?? null,
    startedAt: run.startedAt,
  };
  if (verbose) row.toolCalls = scrubPII(calls);
  return row;
}

export function traceLine(run: AgentRun): string {
  const calls = Array.isArray(run.toolCallsJson) ? run.toolCallsJson.length : 0;
  return `- ${run.startedAt} ${run.featureName}/${run.agentName} ${run.status} ${run.latencyMs ?? 0}ms ${run.tokensUsed ?? 0}tok ${calls} tool calls${
    run.error ? ` | error: ${run.error}` : ''
  }`;
}

export function pipelineText(s: { jobs: Record<string, number>; matches: Record<string, number>; totals: Record<string, number> }): string {
  const fmt = (o: Record<string, number>) =>
    Object.entries(o)
      .map(([k, v]) => `${k}=${v}`)
      .join(', ');
  return [`Jobs: ${fmt(s.jobs ?? {})}`, `Matches: ${fmt(s.matches ?? {})}`, `Totals: ${fmt(s.totals ?? {})}`].join('\n');
}
