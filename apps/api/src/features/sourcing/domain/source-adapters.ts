/**
 * RecruitmentSourceAdapter interface + implementations:
 *  - LinkedInSimulatorAdapter / GitHubSimulatorAdapter / OpenWebSimulatorAdapter: deterministic searches over
 *    TALENT_POOL, each returning a channel-specific view (LinkedIn has work history, GitHub has repos, the open
 *    web has personal-site contact details).
 *  - LiveWebSourceAdapter: env-gated hook for a real search/scrape backend (HTTP JSON endpoint).
 */
import { AppError } from '@platform/shared';
import { z } from 'zod';
import { scoreKeywords, searchableText } from './skills';
import { TALENT_POOL } from './talent-pool.fixture';
import { RawProfileSchema, type RawProfile, type SourceChannel, type SourcingQuery, type TalentPoolProfile } from './types';

export interface RecruitmentSourceAdapter {
  /** Adapter id recorded in provenance, e.g. 'linkedin-simulator'. */
  readonly name: string;
  readonly channel: SourceChannel;
  search(query: SourcingQuery): Promise<RawProfile[]>;
}

const DEFAULT_LIMIT = 10;

function slug(url: string | undefined, fallback: string): string {
  if (!url) return fallback;
  return url.replace(/\/+$/, '').split('/').pop() || fallback;
}

abstract class SimulatedSourceAdapter implements RecruitmentSourceAdapter {
  abstract readonly name: string;
  abstract readonly channel: Exclude<SourceChannel, 'LIVE_WEB'>;

  constructor(protected readonly pool: readonly TalentPoolProfile[] = TALENT_POOL) {}

  protected abstract view(p: TalentPoolProfile): Omit<RawProfile, 'relevance' | 'source'>;

  async search(query: SourcingQuery): Promise<RawProfile[]> {
    const limit = query.limit ?? DEFAULT_LIMIT;
    const hits: RawProfile[] = [];
    for (const person of this.pool) {
      if (!person.channels.includes(this.channel)) continue;
      const v = this.view(person);
      const text = searchableText([v.headline, v.summary, JSON.stringify(v.raw.experience ?? ''), ...v.skills]);
      const { score } = scoreKeywords(query.keywords, v.skills, text);
      if (score <= 0) continue;
      hits.push({ ...v, source: this.channel, relevance: score });
    }
    // deterministic ordering: relevance desc, then externalId
    hits.sort((a, b) => b.relevance - a.relevance || a.externalId.localeCompare(b.externalId));
    return hits.slice(0, limit);
  }
}

export class LinkedInSimulatorAdapter extends SimulatedSourceAdapter {
  readonly name = 'linkedin-simulator';
  readonly channel = 'LINKEDIN' as const;

  protected view(p: TalentPoolProfile) {
    return {
      externalId: `li:${slug(p.links.linkedin, p.id)}`,
      fullName: p.fullName,
      headline: p.headline,
      location: p.location,
      email: p.email, // simulated "contact info" visibility
      phone: null,
      profileUrl: p.links.linkedin ?? null,
      yearsExperience: p.yearsExperience,
      skills: [...p.skills],
      summary: p.summary,
      raw: {
        channel: 'LINKEDIN',
        experience: p.experience,
        education: p.education,
        photoUrl: p.photoUrl ?? null,
        pronouns: p.pronouns ?? null,
        openToWork: p.openToWork,
        links: p.links,
      },
    };
  }
}

export class GitHubSimulatorAdapter extends SimulatedSourceAdapter {
  readonly name = 'github-simulator';
  readonly channel = 'GITHUB' as const;

  protected view(p: TalentPoolProfile) {
    const languages = p.github?.topRepos.map((r) => r.language) ?? [];
    return {
      externalId: `gh:${p.github?.username ?? slug(p.links.github, p.id)}`,
      fullName: p.fullName,
      headline: p.headline,
      location: p.location,
      email: p.email, // public commit email
      phone: null,
      profileUrl: p.links.github ?? null,
      yearsExperience: p.yearsExperience,
      skills: [...new Set([...p.skills, ...languages])],
      summary: p.github ? `${p.github.publicRepos} public repos, ${p.github.followers} followers. ${p.summary}` : p.summary,
      raw: {
        channel: 'GITHUB',
        github: p.github ?? null,
        bio: p.summary,
        links: p.links,
      },
    };
  }
}

export class OpenWebSimulatorAdapter extends SimulatedSourceAdapter {
  readonly name = 'open-web-simulator';
  readonly channel = 'OPEN_WEB' as const;

  protected view(p: TalentPoolProfile) {
    const site = p.links.website ?? p.links.linkedin ?? p.links.github;
    return {
      externalId: `web:${(site ?? p.id).replace(/^https?:\/\//, '')}`,
      fullName: p.fullName,
      headline: p.headline,
      location: p.location,
      email: p.email,
      phone: p.phone, // personal sites/resumes usually list a phone number
      profileUrl: site ?? null,
      yearsExperience: p.yearsExperience,
      skills: [...p.skills],
      summary: p.summary,
      raw: {
        channel: 'OPEN_WEB',
        resumeText: `${p.fullName} - ${p.headline}. ${p.summary}`,
        experience: p.experience,
        education: p.education,
        photoUrl: p.photoUrl ?? null,
        pronouns: p.pronouns ?? null,
        age: p.age ?? null,
        links: p.links,
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Live web hook
// ---------------------------------------------------------------------------

export class LiveSourceNotConfiguredError extends AppError {
  constructor() {
    super(
      'NOT_IMPLEMENTED',
      'LiveWebSourceAdapter is not configured: set SOURCING_LIVE_WEB_ENDPOINT (and optionally SOURCING_LIVE_WEB_API_KEY) to a search backend returning { profiles: RawProfile[] }',
      501,
    );
  }
}

export interface LiveWebSourceOptions {
  endpoint?: string;
  apiKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const LiveResponseSchema = z.object({ profiles: z.array(RawProfileSchema.extend({ source: z.string().default('LIVE_WEB') })) });

/**
 * Hook for a real web/API search backend. POSTs `{ query, keywords, location, minYears, limit }` as JSON to the
 * configured endpoint and expects `{ profiles: RawProfile[] }`. Throws LiveSourceNotConfiguredError when no
 * endpoint is configured, so it is only wired in when SOURCING_LIVE_WEB_ENABLED=true.
 */
export class LiveWebSourceAdapter implements RecruitmentSourceAdapter {
  readonly name = 'live-web';
  readonly channel = 'LIVE_WEB' as const;

  constructor(private readonly options: LiveWebSourceOptions = {}) {}

  async search(query: SourcingQuery): Promise<RawProfile[]> {
    const { endpoint, apiKey, timeoutMs = 10_000 } = this.options;
    if (!endpoint) throw new LiveSourceNotConfiguredError();
    const doFetch = this.options.fetchImpl ?? fetch;
    const res = await doFetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({
        query: query.query,
        keywords: query.keywords,
        location: query.location ?? null,
        minYears: query.minYears ?? null,
        limit: query.limit ?? DEFAULT_LIMIT,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new AppError('LIVE_SOURCE_FAILED', `live source responded ${res.status}`, 502);
    const parsed = LiveResponseSchema.safeParse(await res.json());
    if (!parsed.success) throw new AppError('LIVE_SOURCE_FAILED', 'live source returned an invalid payload', 502);
    return parsed.data.profiles.map((p) => ({ ...p, source: 'LIVE_WEB' }));
  }
}

export interface LiveWebConfig {
  enabled: boolean;
  endpoint?: string;
  apiKey?: string;
}

/** Reads SOURCING_LIVE_WEB_ENABLED / _ENDPOINT / _API_KEY (fallback when no AppConfig is at hand). */
export function liveWebConfigFromEnv(env: Record<string, string | undefined> = process.env): LiveWebConfig {
  return {
    enabled: /^(1|true|yes)$/i.test(env.SOURCING_LIVE_WEB_ENABLED ?? ''),
    endpoint: env.SOURCING_LIVE_WEB_ENDPOINT || undefined,
    apiKey: env.SOURCING_LIVE_WEB_API_KEY || undefined,
  };
}

/** Default adapter set; the live hook joins only when explicitly enabled (AppConfig.sourcingLiveWeb). */
export function createDefaultSourceAdapters(live: LiveWebConfig = liveWebConfigFromEnv()): RecruitmentSourceAdapter[] {
  const adapters: RecruitmentSourceAdapter[] = [new LinkedInSimulatorAdapter(), new GitHubSimulatorAdapter(), new OpenWebSimulatorAdapter()];
  if (live.enabled) {
    adapters.push(new LiveWebSourceAdapter({ endpoint: live.endpoint, apiKey: live.apiKey }));
  }
  return adapters;
}
