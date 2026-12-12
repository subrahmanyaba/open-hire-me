import { z } from 'zod';
import type {
  AgentRun,
  AuditLog,
  ClientReport,
  ClientReportDetail,
  CreateJobInput,
  InboxThread,
  InterviewScore,
  Health,
  HiringDecision,
  HitlSettings,
  InterviewTurnResult,
  InterviewView,
  Job,
  JobMatch,
  JobState,
  MatchState,
  OutreachThread,
  PipelineSummary,
  ReplyIntent,
  ReplyResult,
  ScheduleBooking,
  ScheduleInfo,
  SourcedCandidate,
  SourcingBatch,
  TraceFilter,
} from './types';
import { clearSession, getSession, getToken, type AuthUser, type Role } from './auth';

/** NEXT_PUBLIC_API_URL may be the API origin (http://localhost:4000) or include the /api prefix - both work. */
export const API_URL = (() => {
  const base = (process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000/api').replace(/\/+$/, '');
  return base.endsWith('/api') ? base : `${base}/api`;
})();

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

// ---- Zod-light envelopes: validate the wire shape, pass the payload through untouched. ----
const ErrorEnvelope = z.object({
  error: z.object({ code: z.string().optional(), message: z.string().optional(), details: z.unknown().optional() }),
});
const ItemsEnvelope = z.object({ items: z.array(z.unknown()) });
const Entity = z.object({ id: z.string() }).passthrough();

type Query = Record<string, string | number | boolean | undefined | null>;

function buildUrl(path: string, query?: Query): string {
  const url = `${API_URL}${path.startsWith('/') ? path : `/${path}`}`;
  if (!query) return url;
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  }
  const s = qs.toString();
  return s ? `${url}?${s}` : url;
}

interface RequestOptions {
  body?: unknown;
  query?: Query;
  /**
   * Public endpoints (login, health, candidate token links) are called without the staff JWT, and a 401 from them
   * does not end the staff session.
   */
  public?: boolean;
}

async function request<T>(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, opts: RequestOptions = {}): Promise<T> {
  const hasBody = method !== 'GET';
  const headers: Record<string, string> = hasBody ? { 'content-type': 'application/json', accept: 'application/json' } : { accept: 'application/json' };
  if (!opts.public) {
    const token = getToken();
    if (!token) {
      // Signed out or expired: don't send an unauthenticated request; the route guard redirects to /login.
      if (getSession()) clearSession('expired');
      throw new ApiError(401, 'UNAUTHENTICATED', 'Your session has ended. Please sign in again.');
    }
    headers.authorization = `Bearer ${token}`;
  }
  let res: Response;
  try {
    res = await fetch(buildUrl(path, opts.query), {
      method,
      headers,
      body: hasBody ? JSON.stringify(opts.body ?? {}) : undefined,
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'strict-origin-when-cross-origin',
    });
  } catch {
    throw new ApiError(0, 'NETWORK_ERROR', `Cannot reach the API at ${API_URL}. Is it running?`);
  }

  const text = await res.text();
  let data: unknown = undefined;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }

  if (!res.ok) {
    if (res.status === 401 && !opts.public) clearSession('unauthorized');
    const parsed = ErrorEnvelope.safeParse(data);
    if (parsed.success) {
      const e = parsed.data.error;
      throw new ApiError(res.status, e.code ?? `HTTP_${res.status}`, e.message ?? res.statusText, e.details);
    }
    throw new ApiError(res.status, `HTTP_${res.status}`, typeof data === 'string' && data ? data : res.statusText || `HTTP ${res.status}`);
  }
  return data as T;
}

function warnShape(kind: string, data: unknown) {
  if (process.env.NODE_ENV !== 'production') {
    // eslint-disable-next-line no-console -- development-only diagnostic for API contract drift
    console.warn(`[api] unexpected ${kind} response shape`, data);
  }
}

/** Every list endpoint returns `{ items: T[] }`. */
function items<T>(data: unknown): T[] {
  const parsed = ItemsEnvelope.safeParse(data);
  if (parsed.success) return parsed.data.items as T[];
  warnShape('list', data);
  return [];
}

function entity<T>(data: unknown): T {
  if (!Entity.safeParse(data).success) warnShape('entity', data);
  return data as T;
}

const get = <T>(path: string, query?: Query) => request<T>('GET', path, { query });
const post = <T>(path: string, body?: unknown) => request<T>('POST', path, { body: body ?? {} });
/** Candidate-facing token routes: the token in the URL is the credential, no staff JWT. */
const pub = {
  get: <T>(path: string) => request<T>('GET', path, { public: true }),
  post: <T>(path: string, body?: unknown) => request<T>('POST', path, { body: body ?? {}, public: true }),
};
const enc = encodeURIComponent;

export interface LoginResponse {
  accessToken: string;
  tokenType: 'Bearer';
  expiresIn: number | string;
  user: AuthUser;
}

export interface ManagedUser extends AuthUser {
  active: boolean;
  lastLoginAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateUserInput {
  email: string;
  name: string;
  password: string;
  role: Role;
  clientName?: string;
}

export const api = {
  auth: {
    login: (email: string, password: string) => pub.post<LoginResponse>('/auth/login', { email, password }),
    me: async () => (await get<{ user: AuthUser }>('/auth/me')).user,
  },

  users: {
    list: async () => items<ManagedUser>(await get('/users')),
    create: async (input: CreateUserInput) => entity<ManagedUser>(await post('/users', input)),
    update: async (id: string, patch: Partial<Pick<ManagedUser, 'role' | 'active'>>) =>
      entity<ManagedUser>(await request('PATCH', `/users/${enc(id)}`, { body: patch })),
  },

  health: () => pub.get<Health>('/health'),

  /** Admin: GDPR-style erasure of a candidate's PII (scores and audit kept). Idempotent (`alreadyErased: true`). */
  eraseCandidate: (candidateId: string) => request<{ alreadyErased?: boolean } & Record<string, unknown>>('DELETE', `/candidates/${enc(candidateId)}`),
  pipelineSummary: () => get<PipelineSummary>('/pipeline/summary'),

  jobs: {
    list: async () => items<Job>(await get('/jobs')),
    get: async (id: string) => entity<Job>(await get(`/jobs/${enc(id)}`)),
    create: async (input: CreateJobInput) => entity<Job>(await post('/jobs', input)),
    setStatus: async (id: string, status: JobState) =>
      entity<Job>(await request('PATCH', `/jobs/${enc(id)}/status`, { body: { status } })),
  },

  sourcing: {
    run: (jobIds?: string[]) => post<SourcingBatch>('/sourcing/batches/run', jobIds?.length ? { jobIds } : {}),
    batches: async () => items<SourcingBatch>(await get('/sourcing/batches')),
    batch: async (id: string) => entity<SourcingBatch>(await get(`/sourcing/batches/${enc(id)}`)),
    candidates: async (batchId?: string) => items<SourcedCandidate>(await get('/sourcing/candidates', { batchId })),
  },

  matches: {
    list: async (filter: { jobId?: string; state?: MatchState } = {}) => items<JobMatch>(await get('/matches', filter)),
    get: async (id: string) => entity<JobMatch>(await get(`/matches/${enc(id)}`)),
    approve: (id: string, note?: string) =>
      post<JobMatch>(`/matches/${enc(id)}/approve`, note ? { note } : {}),
    reject: (id: string, reason: string) => post<JobMatch>(`/matches/${enc(id)}/reject`, { reason }),
  },

  outreach: {
    inbox: async () => items<InboxThread>(await get('/inbox')),
    thread: async (id: string) => entity<OutreachThread>(await get(`/outreach/threads/${enc(id)}`)),
    reply: (id: string, body: string) => post<ReplyResult>(`/outreach/threads/${enc(id)}/reply`, { body }),
    simulateReply: (id: string, intent: ReplyIntent) => post<ReplyResult>(`/outreach/threads/${enc(id)}/simulate-reply`, { intent }),
  },

  schedule: {
    get: (token: string) => pub.get<ScheduleInfo>(`/schedule/${enc(token)}`),
    book: (token: string, slotId: string) => pub.post<ScheduleBooking>(`/schedule/${enc(token)}`, { slotId }),
  },

  interview: {
    get: (token: string) => pub.get<InterviewView>(`/interview/${enc(token)}`),
    start: (token: string) => pub.post<InterviewTurnResult>(`/interview/${enc(token)}/start`),
    send: (token: string, content: string) => pub.post<InterviewTurnResult>(`/interview/${enc(token)}/messages`, { content }),
    score: (sessionId: string) => get<InterviewScore>(`/interview/sessions/${enc(sessionId)}/score`),
    /** Staff: kills the candidate's interview link (it answers 410 LINK_REVOKED afterwards). Idempotent. */
    revokeLink: (sessionId: string) => post<Record<string, unknown>>(`/interviews/${enc(sessionId)}/revoke-link`, {}),
  },

  reports: {
    list: async () => items<ClientReport>(await get('/reports')),
    /** id may be a reportId or a matchId. */
    get: async (id: string) => entity<ClientReportDetail>(await get(`/reports/${enc(id)}`)),
    signoff: (matchId: string) => post<unknown>(`/reports/${enc(matchId)}/signoff`, {}),
    decision: (id: string, decision: HiringDecision) => post<unknown>(`/reports/${enc(id)}/decision`, { decision }),
  },

  settings: {
    hitl: () => get<HitlSettings>('/settings/hitl'),
    setHitl: (gate2Enabled: boolean) => request<HitlSettings>('PUT', '/settings/hitl', { body: { gate2Enabled } }),
  },

  agentRuns: async (filter: TraceFilter & { limit?: number } = {}) => {
    const { label: _label, ...query } = filter;
    return items<AgentRun>(await get('/agent-runs', { limit: 100, ...query }));
  },
  auditLogs: async (filter: { entityId?: string; limit?: number } = {}) =>
    items<AuditLog>(await get('/audit-logs', { limit: 50, ...filter })),
};

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 403) return 'You do not have permission to do this. Ask an admin if you need access.';
    if (err.status === 429) return 'Too many requests - please slow down and try again in a minute.';
    return err.message || err.code;
  }
  if (err instanceof Error) return err.message;
  return 'Something went wrong';
}

export function isApiStatus(err: unknown, ...statuses: number[]): boolean {
  return err instanceof ApiError && statuses.includes(err.status);
}
