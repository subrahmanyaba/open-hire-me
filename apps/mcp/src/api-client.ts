/**
 * Typed client for the platform's PUBLIC REST API (docs/CONTRACTS.md §7, §10-§11).
 * This is the MCP server's only integration surface: nothing here imports apps/api or apps/web.
 *
 * Conventions mirrored from the API:
 *  - every route lives under `/api`; list endpoints return `{ items: T[] }`, single resources the object itself;
 *  - errors are `{ error: { code, message, details? } }` with 400 / 401 / 403 / 404 / 409 / 410 / 429 status codes;
 *  - every non-public route needs `Authorization: Bearer <jwt>` (§13). Identity (approvedBy, signedOffBy, audit actor)
 *    comes from that token, so no request body carries a recruiter / actor field.
 *
 * Auth: either a pre-issued JWT (`token`) or `email` + `password`, exchanged at POST /api/auth/login on first use and
 * re-exchanged once when the API answers 401 (expired token). Credentials and tokens are never logged or put in errors.
 */

export type JobState = 'DRAFT' | 'ACTIVE_SOURCING' | 'PAUSED' | 'CLOSED';
export const JOB_STATES = ['DRAFT', 'ACTIVE_SOURCING', 'PAUSED', 'CLOSED'] as const;

export const MATCH_STATES = [
  'SOURCED',
  'MATCHED',
  'PENDING_HITL_APPROVAL',
  'OUTREACH_SENT',
  'ACKNOWLEDGED',
  'SLOT_SELECTED',
  'INTERVIEW_IN_PROGRESS',
  'SCORED',
  'CLIENT_NOTIFIED',
  'HIRED',
  'REJECTED',
] as const;
export type MatchState = (typeof MATCH_STATES)[number];

export type HiringDecision = 'HIRED' | 'REJECTED';
export type ReportStatus = 'DRAFT' | 'PENDING_SIGNOFF' | 'DELIVERED';

export interface Job {
  id: string;
  title: string;
  client: string;
  rawDescription: string;
  constraints: unknown;
  state: JobState;
  criteria: Record<string, unknown> | null;
  rubric: Array<Record<string, unknown>> | null;
  booleanQueries: string[];
  allowedTransitions: JobState[];
  onboardedAt: string | null;
  lastSourcedAt: string | null;
  createdAt: string;
  updatedAt: string;
  onboardingError?: string | null;
  [k: string]: unknown;
}

export interface CreateJobInput {
  title: string;
  client: string;
  rawDescription: string;
  constraints?: {
    location?: string | null;
    remote?: boolean | string | null;
    minYears?: number | null;
    salaryRange?: { min?: number; max?: number; currency?: string; period?: 'YEAR' | 'MONTH' | 'HOUR' } | string | null;
  };
}

export interface SourcingBatch {
  id: string;
  trigger: string;
  status: string;
  jobIds: string[];
  requestedBy: string | null;
  jobsProcessed: number;
  candidatesFound: number;
  candidatesNew: number;
  candidatesDuplicate: number;
  error: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  sourcedCandidateIds: string[];
  [k: string]: unknown;
}

export interface MatchView {
  id: string;
  jobId: string;
  jobTitle: string | null;
  jobClient: string | null;
  candidateId: string;
  batchId: string | null;
  state: MatchState;
  verdict: string | null;
  overallScore: number | null;
  vectorSimilarity: number | null;
  summary: string | null;
  rubricScores: unknown[];
  hardConstraints: unknown[];
  scoreBreakdown: unknown;
  evidence: unknown[];
  fairnessNotes: unknown;
  redactedProfile: unknown;
  candidate: { headline: string | null; yearsExperience: number | null; skills: string[] };
  gaps: string[];
  approvedBy: string | null;
  approvedAt: string | null;
  approvalNote: string | null;
  rejectedBy: string | null;
  rejectedAt: string | null;
  rejectedReason: string | null;
  stateChangedAt: string | null;
  createdAt: string;
  updatedAt: string;
  [k: string]: unknown;
}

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
  status: ReportStatus;
  matchState: string | null;
  decision: HiringDecision | null;
  signedOffBy: string | null;
  signedOffAt: string | null;
  deliveredAt: string | null;
  createdAt: string;
  [k: string]: unknown;
}

export interface ReportDetail extends ReportListItem {
  brief?: Record<string, unknown> | null;
  auditTrail?: Array<{ kind: string; at: string; actor: string; action: string; detail: string; refId: string }>;
}

export interface HitlSettings {
  gate2Enabled: boolean;
  [k: string]: unknown;
}

export interface PipelineSummary {
  jobs: Record<string, number>;
  matches: Record<string, number>;
  totals: Record<string, number>;
}

export interface AgentRun {
  id: string;
  agentName: string;
  featureName: string;
  batchId: string | null;
  jobId: string | null;
  candidateId: string | null;
  matchId: string | null;
  toolCallsJson: unknown;
  tokensUsed: number;
  latencyMs: number;
  status: 'SUCCESS' | 'FAILED';
  error: string | null;
  model: string | null;
  startedAt: string;
  finishedAt: string;
  createdAt: string;
  [k: string]: unknown;
}

export interface AgentRunFilter {
  jobId?: string;
  candidateId?: string;
  batchId?: string;
  matchId?: string;
  limit?: number;
}

/** A non-2xx response (or a transport failure, status 0) from the platform API. */
export class PlatformApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'PlatformApiError';
  }
}

type Query = Record<string, string | number | boolean | undefined | null>;
type Method = 'GET' | 'POST' | 'PATCH' | 'PUT';

export type Role = 'admin' | 'recruiter' | 'client';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: Role;
  clientName: string | null;
}

export interface LoginResult {
  accessToken: string;
  tokenType: 'Bearer';
  expiresIn: number | string;
  user: AuthUser;
}

/** How the client authenticates to the API. Both fields of `credentials` are required together. */
export interface PlatformApiAuth {
  /** Pre-issued JWT (PLATFORM_API_TOKEN). Used as-is; cannot be refreshed. */
  token?: string | null;
  /** Service account (PLATFORM_API_EMAIL / PLATFORM_API_PASSWORD); logs in lazily and once more after a 401. */
  credentials?: { email: string; password: string } | null;
}

export interface PlatformApiClientOptions {
  baseUrl: string;
  timeoutMs?: number;
  auth?: PlatformApiAuth;
  /** Injected for tests; defaults to the global fetch. */
  fetch?: typeof fetch;
}

const enc = encodeURIComponent;

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export class PlatformApiClient {
  readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly credentials: { email: string; password: string } | null;
  private token: string | null;
  private loginInFlight: Promise<string> | null = null;
  /** The identity the API resolved for the current token (set after a credentials login). */
  user: AuthUser | null = null;

  constructor(opts: PlatformApiClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
    this.token = opts.auth?.token?.trim() || null;
    const c = opts.auth?.credentials;
    this.credentials = c && c.email && c.password ? { email: c.email, password: c.password } : null;
  }

  /** 'token' | 'credentials' | 'none' - for start-up diagnostics (never exposes the secret itself). */
  get authMode(): 'token' | 'credentials' | 'none' {
    if (this.credentials) return 'credentials';
    return this.token ? 'token' : 'none';
  }

  /**
   * Exchanges the configured credentials for a JWT. Concurrent callers share one in-flight login.
   * Throws PlatformApiError (401 INVALID_CREDENTIALS, 429, network...) on failure.
   */
  async login(): Promise<AuthUser> {
    if (!this.credentials) {
      throw new PlatformApiError(401, 'NO_CREDENTIALS', 'PLATFORM_API_EMAIL and PLATFORM_API_PASSWORD are not configured.');
    }
    if (!this.loginInFlight) {
      const { email, password } = this.credentials;
      this.loginInFlight = this.send<LoginResult>('POST', '/auth/login', { body: { email, password }, auth: false })
        .then((res) => {
          if (!res || typeof res.accessToken !== 'string' || !res.accessToken) {
            throw new PlatformApiError(502, 'BAD_RESPONSE', 'Login succeeded but no accessToken was returned.');
          }
          this.token = res.accessToken;
          this.user = res.user ?? null;
          return res.accessToken;
        })
        .finally(() => {
          this.loginInFlight = null;
        });
    }
    await this.loginInFlight;
    return this.user as AuthUser;
  }

  url(path: string, query?: Query): string {
    const url = `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
    if (!query) return url;
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    }
    const s = qs.toString();
    return s ? `${url}?${s}` : url;
  }

  /** Authenticated request: logs in first when only credentials are configured, and re-logs in once on a 401. */
  async request<T>(method: Method, path: string, opts: { body?: unknown; query?: Query } = {}): Promise<T> {
    if (!this.token && this.credentials) await this.login();
    try {
      return await this.send<T>(method, path, { ...opts, auth: true });
    } catch (err) {
      if (err instanceof PlatformApiError && err.status === 401 && this.credentials) {
        this.token = null;
        await this.login();
        return this.send<T>(method, path, { ...opts, auth: true });
      }
      throw err;
    }
  }

  private async send<T>(method: Method, path: string, opts: { body?: unknown; query?: Query; auth: boolean }): Promise<T> {
    const hasBody = method !== 'GET';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const headers: Record<string, string> = hasBody ? { 'content-type': 'application/json', accept: 'application/json' } : { accept: 'application/json' };
    if (opts.auth && this.token) headers.authorization = `Bearer ${this.token}`;
    let res: Response;
    try {
      res = await this.fetchImpl(this.url(path, opts.query), {
        method,
        headers,
        body: hasBody ? JSON.stringify(opts.body ?? {}) : undefined,
        signal: controller.signal,
      });
    } catch (err) {
      if (controller.signal.aborted) {
        throw new PlatformApiError(0, 'TIMEOUT', `The platform API did not answer ${method} ${path} within ${this.timeoutMs} ms.`);
      }
      const reason = err instanceof Error ? err.message : String(err);
      throw new PlatformApiError(0, 'NETWORK_ERROR', `Cannot reach the platform API at ${this.baseUrl} (${reason}). Is it running?`);
    } finally {
      clearTimeout(timer);
    }

    const text = await res.text();
    let data: unknown;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }

    if (!res.ok) {
      const e = isRecord(data) && isRecord(data.error) ? data.error : null;
      if (e) {
        throw new PlatformApiError(
          res.status,
          typeof e.code === 'string' ? e.code : `HTTP_${res.status}`,
          typeof e.message === 'string' && e.message ? e.message : res.statusText || `HTTP ${res.status}`,
          e.details,
        );
      }
      const msg = typeof data === 'string' && data ? data.slice(0, 500) : res.statusText || `HTTP ${res.status}`;
      throw new PlatformApiError(res.status, `HTTP_${res.status}`, msg);
    }
    return data as T;
  }

  private async items<T>(path: string, query?: Query): Promise<T[]> {
    const data = await this.request<unknown>('GET', path, { query });
    if (isRecord(data) && Array.isArray(data.items)) return data.items as T[];
    throw new PlatformApiError(502, 'BAD_RESPONSE', `Expected { items: [] } from GET ${path}`);
  }

  // ---- core / observability ----
  health = () => this.request<Record<string, unknown>>('GET', '/health');
  me = () => this.request<{ user: AuthUser }>('GET', '/auth/me');
  pipelineSummary = () => this.request<PipelineSummary>('GET', '/pipeline/summary');
  agentRuns = (filter: AgentRunFilter = {}) => this.items<AgentRun>('/agent-runs', { ...filter });

  // ---- onboarding ----
  listJobs = (filter: { state?: JobState; limit?: number } = {}) => this.items<Job>('/jobs', filter);
  getJob = (id: string) => this.request<Job>('GET', `/jobs/${enc(id)}`);
  createJob = (input: CreateJobInput) => this.request<Job>('POST', '/jobs', { body: input });
  setJobStatus = (id: string, status: JobState, reason?: string) =>
    this.request<Job>('PATCH', `/jobs/${enc(id)}/status`, { body: { status, ...(reason ? { reason } : {}) } });

  // ---- sourcing ----
  runSourcingBatch = (jobIds?: string[]) =>
    this.request<SourcingBatch>('POST', '/sourcing/batches/run', { body: jobIds?.length ? { jobIds } : {} });
  listSourcingBatches = (limit?: number) => this.items<SourcingBatch>('/sourcing/batches', { limit });
  getSourcingBatch = (id: string) => this.request<SourcingBatch>('GET', `/sourcing/batches/${enc(id)}`);

  // ---- matching (HITL gate 1) ----
  listMatches = (filter: { jobId?: string; state?: MatchState; limit?: number } = {}) => this.items<MatchView>('/matches', filter);
  getMatch = (id: string) => this.request<MatchView>('GET', `/matches/${enc(id)}`);
  approveMatch = (id: string, note?: string) =>
    this.request<MatchView>('POST', `/matches/${enc(id)}/approve`, { body: note ? { note } : {} });
  rejectMatch = (id: string, reason: string) => this.request<MatchView>('POST', `/matches/${enc(id)}/reject`, { body: { reason } });

  // ---- client-feedback (HITL gate 2) ----
  listReports = (filter: { status?: ReportStatus; jobId?: string } = {}) => this.items<ReportListItem>('/reports', filter);
  /** id may be a reportId or a matchId. */
  getReport = (id: string) => this.request<ReportDetail>('GET', `/reports/${enc(id)}`);
  signoffReport = (id: string, note?: string) =>
    this.request<Record<string, unknown>>('POST', `/reports/${enc(id)}/signoff`, { body: note ? { note } : {} });
  recordDecision = (id: string, decision: HiringDecision, note?: string) =>
    this.request<Record<string, unknown>>('POST', `/reports/${enc(id)}/decision`, { body: { decision, ...(note ? { note } : {}) } });
  getHitlSettings = () => this.request<HitlSettings>('GET', '/settings/hitl');
  setHitlGate2 = (gate2Enabled: boolean) => this.request<HitlSettings>('PUT', '/settings/hitl', { body: { gate2Enabled } });
}
