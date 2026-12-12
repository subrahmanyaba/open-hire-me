/**
 * ScreeningSourcingAgent (Agent 2). One run = one job within one batch:
 *   1. plan_source_queries (structured LLM tool call; deterministic in MOCK_LLM_MODE)
 *   2. fan out to RecruitmentSourceAdapters (each search recorded as a tool call)
 *   3. light screening: identity dedupe + drop obvious non-fits
 *   4. persist SourcedCandidate rows with provenance; never re-source the same person for the same job
 */
import { BaseAgent, embed, errorMessage, type AgentDeps, type AgentExecution } from '@platform/shared';
import type { SourcingJobCriteria } from '../domain/job-criteria';
import {
  appendDiscovery,
  dedupeKeyFor,
  mergeProfiles,
  newProvenance,
  readProvenance,
  screenProfile,
} from '../domain/screening';
import type { RecruitmentSourceAdapter } from '../domain/source-adapters';
import { normalizeSkills } from '../domain/skills';
import type { ProvenanceDiscovery, RawProfile } from '../domain/types';
import type { SourcingRepository } from '../repository/sourcing.repository';
import {
  buildPlanningMessage,
  deterministicQueryPlan,
  planSourceQueriesTool,
  SOURCING_SYSTEM_PROMPT,
  type QueryPlan,
} from './query-plan';

export interface SourcingAgentInput {
  job: SourcingJobCriteria;
  batchId: string;
  trigger: string;
}

export interface DroppedProfile {
  externalId: string;
  source: string;
  reason: string;
  confidence: number;
}

export interface SourcingAgentOutput {
  jobId: string;
  queries: QueryPlan['queries'];
  /** Unique people surfaced (after cross-channel dedupe). */
  found: number;
  /** Rows created in this run. */
  newCandidateIds: string[];
  /** Existing rows newly associated with this job in this run. */
  reassociatedCandidateIds: string[];
  /** Existing rows already sourced for this job (skipped). */
  duplicateCandidateIds: string[];
  dropped: DroppedProfile[];
  perAdapter: Record<string, number>;
  adapterErrors: Array<{ adapter: string; error: string }>;
}

export interface SourcingAgentDeps extends AgentDeps {
  repo: SourcingRepository;
  adapters: RecruitmentSourceAdapter[];
}

interface Group {
  key: string;
  profile: RawProfile;
  first: { adapter: string; source: string; query: string; relevance: number };
  seenOn: string[];
}

export class ScreeningSourcingAgent extends BaseAgent<SourcingAgentInput, SourcingAgentOutput> {
  readonly name = 'ScreeningSourcingAgent';
  readonly featureName = 'sourcing';

  constructor(private readonly sdeps: SourcingAgentDeps) {
    super(sdeps);
  }

  protected override summarizeInput(input: SourcingAgentInput): unknown {
    return { jobId: input.job.jobId, title: input.job.title, batchId: input.batchId, trigger: input.trigger };
  }

  protected override summarizeOutput(o: SourcingAgentOutput): unknown {
    return {
      jobId: o.jobId,
      queries: o.queries.length,
      found: o.found,
      new: o.newCandidateIds.length,
      reassociated: o.reassociatedCandidateIds.length,
      duplicates: o.duplicateCandidateIds.length,
      dropped: o.dropped.length,
      perAdapter: o.perAdapter,
      adapterErrors: o.adapterErrors,
    };
  }

  protected async execute(input: SourcingAgentInput, exec: AgentExecution): Promise<SourcingAgentOutput> {
    const { job, batchId, trigger } = input;
    const clock = this.deps.clock ?? (() => new Date());
    const byChannel = new Map(this.sdeps.adapters.map((a) => [a.channel as string, a]));
    const channels = [...byChannel.keys()];

    // 1. plan
    let plan = await exec.structured(planSourceQueriesTool, {
      system: SOURCING_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: buildPlanningMessage(job, channels) }],
      temperature: 0,
    });
    plan = { ...plan, queries: plan.queries.filter((q) => byChannel.has(q.channel)) };
    if (plan.queries.length === 0) plan = deterministicQueryPlan(job, channels);

    // 2. fan out
    const groups = new Map<string, Group>();
    const perAdapter: Record<string, number> = {};
    const adapterErrors: SourcingAgentOutput['adapterErrors'] = [];
    for (const q of plan.queries) {
      const adapter = byChannel.get(q.channel)!;
      const searchInput = { query: q.query, keywords: q.keywords, location: q.location ?? null, minYears: q.minYears ?? null };
      let results: RawProfile[] = [];
      try {
        results = await adapter.search(searchInput);
        exec.recordToolCall({
          name: 'source_search',
          input: { adapter: adapter.name, ...searchInput },
          output: { count: results.length, externalIds: results.map((r) => r.externalId) },
        });
      } catch (err) {
        adapterErrors.push({ adapter: adapter.name, error: errorMessage(err) });
        exec.recordToolCall({ name: 'source_search', input: { adapter: adapter.name, ...searchInput }, output: { error: errorMessage(err) } });
        continue;
      }
      perAdapter[adapter.name] = (perAdapter[adapter.name] ?? 0) + results.length;
      for (const r of results) {
        const key = dedupeKeyFor(r);
        const g = groups.get(key);
        if (g) {
          g.profile = mergeProfiles(g.profile, r);
          g.seenOn = [...new Set([...g.seenOn, r.source])];
        } else {
          groups.set(key, {
            key,
            profile: r,
            first: { adapter: adapter.name, source: r.source, query: q.query, relevance: r.relevance },
            seenOn: [r.source],
          });
        }
      }
    }

    // 3. screen
    const kept: Array<{ g: Group; confidence: number }> = [];
    const dropped: DroppedProfile[] = [];
    for (const g of groups.values()) {
      const d = screenProfile(g.profile, job);
      if (d.keep) kept.push({ g, confidence: d.confidence });
      else dropped.push({ externalId: g.profile.externalId, source: g.profile.source, reason: d.reason, confidence: d.confidence });
    }
    exec.recordToolCall({
      name: 'screen_profiles',
      input: { jobId: job.jobId, unique: groups.size },
      output: { kept: kept.length, dropped: dropped.map((d) => ({ externalId: d.externalId, reason: d.reason })) },
    });

    // 4. persist (idempotent per job)
    const existing = new Map(
      (await this.sdeps.repo.findCandidatesByDedupeKeys(kept.map((k) => k.g.key))).map((c) => [c.dedupeKey, c]),
    );
    const fetchedAt = clock().toISOString();
    const newIds: string[] = [];
    const reassociated: string[] = [];
    const duplicates: string[] = [];
    for (const { g, confidence } of kept) {
      const discovery: ProvenanceDiscovery = {
        batchId,
        jobId: job.jobId,
        source: g.first.source,
        adapter: g.first.adapter,
        query: g.first.query,
        sourceUrl: g.profile.profileUrl ?? null,
        fetchedAt,
        trigger,
        relevance: g.first.relevance,
      };
      const row = existing.get(g.key);
      if (!row) {
        const p = g.profile;
        const created = await this.sdeps.repo.createCandidate({
          batchId,
          jobId: job.jobId,
          source: p.source,
          externalId: p.externalId,
          dedupeKey: g.key,
          fullName: p.fullName,
          headline: p.headline ?? null,
          location: p.location ?? null,
          email: p.email ?? null,
          profileUrl: p.profileUrl ?? null,
          yearsExperience: p.yearsExperience ?? null,
          skills: p.skills,
          rawProfile: { ...p.raw, summary: p.summary ?? null, phone: p.phone ?? null, seenOn: g.seenOn },
          provenance: newProvenance(discovery, confidence, g.seenOn),
          // embedding text deliberately excludes name/email/phone/photo
          embedding: embed([p.headline, p.summary, normalizeSkills(p.skills).join(' ')].filter(Boolean).join('\n')),
        });
        existing.set(g.key, created);
        newIds.push(created.id);
        continue;
      }
      // Privacy tombstone: an erased person (dedupeKey kept as a suppression key) is never re-ingested or re-matched.
      if (row.erasedAt) continue;
      const prov = readProvenance(row.provenance) ?? newProvenance(discovery, confidence, g.seenOn);
      if (prov.matchedJobIds.includes(job.jobId)) {
        duplicates.push(row.id);
        continue;
      }
      const rawPrev = (row.rawProfile ?? {}) as Record<string, unknown>;
      await this.sdeps.repo.updateCandidateDiscovery(row.id, {
        provenance: appendDiscovery(prov, discovery, g.seenOn, confidence),
        rawProfile: { ...g.profile.raw, ...rawPrev, seenOn: [...new Set([...((rawPrev.seenOn as string[]) ?? []), ...g.seenOn])] },
        skills: [...new Set([...row.skills, ...g.profile.skills])],
      });
      reassociated.push(row.id);
    }
    exec.recordToolCall({
      name: 'persist_sourced_candidates',
      input: { jobId: job.jobId, batchId },
      output: { created: newIds.length, reassociated: reassociated.length, duplicates: duplicates.length },
    });

    return {
      jobId: job.jobId,
      queries: plan.queries,
      found: groups.size,
      newCandidateIds: newIds,
      reassociatedCandidateIds: reassociated,
      duplicateCandidateIds: duplicates,
      dropped,
      perAdapter,
      adapterErrors,
    };
  }
}
