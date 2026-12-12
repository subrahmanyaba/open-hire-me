import { currentCorrelationId } from './correlation';
import { createId } from './ids';

// ---------------------------------------------------------------------------
// Audit log
// ---------------------------------------------------------------------------

export interface AuditEntry {
  /** Who did it: a user id/email, or 'system' / an agent name. */
  actor: string;
  /** Verb-ish code, e.g. 'APPROVED', 'STATE_CHANGED'. */
  action: string;
  entityType: string;
  entityId: string;
  before?: unknown;
  after?: unknown;
  metadata?: Record<string, unknown>;
  /** Defaults to the current async context's correlation id. */
  correlationId?: string | null;
}

export interface AuditRecord extends AuditEntry {
  id: string;
  createdAt: Date;
  correlationId: string | null;
}

function auditRecord(entry: AuditEntry, now: Date): AuditRecord {
  return { ...entry, id: createId(), createdAt: now, correlationId: entry.correlationId ?? currentCorrelationId() };
}

export interface AuditLogger {
  log(entry: AuditEntry): Promise<AuditRecord>;
}

export class MemoryAuditLogger implements AuditLogger {
  readonly records: AuditRecord[] = [];
  constructor(private readonly clock: () => Date = () => new Date()) {}

  async log(entry: AuditEntry): Promise<AuditRecord> {
    const record = auditRecord(entry, this.clock());
    this.records.push(record);
    return record;
  }
}

/** Forwards every record to a sink (DB insert, array push, stdout...). */
export class SinkAuditLogger implements AuditLogger {
  constructor(
    private readonly sink: (record: AuditRecord) => Promise<void> | void,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async log(entry: AuditEntry): Promise<AuditRecord> {
    const record = auditRecord(entry, this.clock());
    await this.sink(record);
    return record;
  }
}

// ---------------------------------------------------------------------------
// Agent runs
// ---------------------------------------------------------------------------

export type AgentRunStatus = 'SUCCESS' | 'FAILED';

/** Correlation ids attached to an agent run. Keys are generic; apps decide what they mean. */
export interface AgentRunScope {
  batchId?: string | null;
  jobId?: string | null;
  candidateId?: string | null;
  matchId?: string | null;
  [key: string]: string | null | undefined;
}

export interface AgentToolCallLog {
  name: string;
  input: unknown;
  output?: unknown;
  id?: string;
}

export interface AgentRunRecord {
  id: string;
  agentName: string;
  featureName: string;
  batchId: string | null;
  jobId: string | null;
  candidateId: string | null;
  matchId: string | null;
  toolCalls: AgentToolCallLog[];
  tokensUsed: number;
  latencyMs: number;
  status: AgentRunStatus;
  error: string | null;
  model: string | null;
  input: unknown;
  output: unknown;
  startedAt: Date;
  finishedAt: Date;
  /** Filled by the loggers from the current async context when absent. */
  correlationId?: string | null;
}

function withCorrelation(record: AgentRunRecord): AgentRunRecord {
  return record.correlationId === undefined ? { ...record, correlationId: currentCorrelationId() } : record;
}

export interface AgentRunLogger {
  log(record: AgentRunRecord): Promise<void>;
}

export class MemoryAgentRunLogger implements AgentRunLogger {
  readonly records: AgentRunRecord[] = [];
  async log(record: AgentRunRecord): Promise<void> {
    this.records.push(withCorrelation(record));
  }
}

export class SinkAgentRunLogger implements AgentRunLogger {
  constructor(private readonly sink: (record: AgentRunRecord) => Promise<void> | void) {}
  async log(record: AgentRunRecord): Promise<void> {
    await this.sink(withCorrelation(record));
  }
}

export class CompositeAgentRunLogger implements AgentRunLogger {
  constructor(private readonly loggers: AgentRunLogger[]) {}
  async log(record: AgentRunRecord): Promise<void> {
    await Promise.all(this.loggers.map((l) => l.log(record)));
  }
}
