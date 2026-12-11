/**
 * Sourcing feature-local DTOs. Re-declared here on purpose (features never import siblings).
 */
import { z } from 'zod';

export const SOURCE_CHANNELS = ['LINKEDIN', 'GITHUB', 'OPEN_WEB', 'LIVE_WEB'] as const;
export type SourceChannel = (typeof SOURCE_CHANNELS)[number];

export interface WorkHistoryEntry {
  title: string;
  company: string;
  /** YYYY-MM */
  start: string;
  /** YYYY-MM, null = current */
  end: string | null;
  location?: string;
  achievements: string[];
}

export interface EducationEntry {
  school: string;
  degree: string;
  field?: string;
  year: number;
}

export interface ProfileLinks {
  linkedin?: string;
  github?: string;
  website?: string;
  twitter?: string;
}

export interface GitHubStats {
  username: string;
  publicRepos: number;
  followers: number;
  topRepos: Array<{ name: string; stars: number; language: string; description: string }>;
}

/** One person in the simulated open talent market (the "pool"). */
export interface TalentPoolProfile {
  /** Stable pool id, e.g. 'tp-01'. */
  id: string;
  fullName: string;
  email: string;
  phone: string;
  location: string;
  headline: string;
  summary: string;
  yearsExperience: number;
  skills: string[];
  pronouns?: string;
  age?: number;
  photoUrl?: string;
  openToWork: boolean;
  experience: WorkHistoryEntry[];
  education: EducationEntry[];
  links: ProfileLinks;
  github?: GitHubStats;
  /** Which simulated channels expose this person. */
  channels: Array<'LINKEDIN' | 'GITHUB' | 'OPEN_WEB'>;
  /** Which seeded job family the profile was written for (fixture metadata, not shown to agents). */
  archetype: 'BACKEND' | 'ML' | 'FRONTEND' | 'WEAK';
}

/** A profile as returned by one adapter (channel-specific view of a person). */
export const RawProfileSchema = z.object({
  source: z.string(),
  externalId: z.string(),
  fullName: z.string(),
  headline: z.string().nullable().optional(),
  location: z.string().nullable().optional(),
  email: z.string().nullable().optional(),
  phone: z.string().nullable().optional(),
  profileUrl: z.string().nullable().optional(),
  yearsExperience: z.number().nullable().optional(),
  skills: z.array(z.string()).default([]),
  summary: z.string().nullable().optional(),
  /** Adapter-specific full payload (experience, education, photoUrl, repos...). */
  raw: z.record(z.unknown()).default({}),
  /** Adapter's own relevance score for the query (0..1). */
  relevance: z.number().min(0).max(1).default(0),
});
export type RawProfile = z.infer<typeof RawProfileSchema>;

export interface SourcingQuery {
  /** Human/boolean-ish query string, as an adapter would receive it. */
  query: string;
  /** Normalized keywords used for matching. */
  keywords: string[];
  location?: string | null;
  minYears?: number | null;
  limit?: number;
}

/** Provenance stored on SourcedCandidate.provenance. */
export interface ProvenanceDiscovery {
  batchId: string;
  jobId: string;
  source: string;
  adapter: string;
  query: string;
  sourceUrl: string | null;
  fetchedAt: string;
  trigger: string;
  relevance: number;
}

export interface SourcedProvenance {
  /** First discovery (flattened for convenience). */
  adapter: string;
  source: string;
  query: string;
  sourceUrl: string | null;
  fetchedAt: string;
  batchId: string;
  trigger: string;
  confidence: number;
  /** Every job this person has been sourced for (never re-sourced for the same job). */
  matchedJobIds: string[];
  /** Every channel the person was seen on. */
  seenOn: string[];
  /** Full discovery log, one entry per (batch, job) discovery. */
  discoveries: ProvenanceDiscovery[];
}
