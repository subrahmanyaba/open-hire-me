/** Test-only fixtures: Prisma-shaped Job / SourcedCandidate rows for ctx.memory. */
import { createId } from '@platform/shared';
import type { Job, SourcedCandidate } from '../../../core/contracts';

const NOW = new Date('2026-12-11T09:00:00.000Z');

export function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: createId('job'),
    title: 'Senior Backend Engineer',
    client: 'Globex',
    rawDescription:
      'We are hiring a Senior Backend Engineer to build TypeScript and Node.js services on PostgreSQL, deployed on AWS with Kubernetes.',
    constraints: { location: 'Berlin', remote: false, minYears: 5 },
    criteria: {
      targetTitles: ['Backend Engineer', 'Software Engineer'],
      mustHaveSkills: ['TypeScript', 'Node.js', 'PostgreSQL'],
      niceToHaveSkills: ['Kubernetes', 'AWS'],
      minYearsExperience: 5,
      location: { allowed: ['Berlin'], remotePolicy: 'HYBRID' },
      seniority: 'senior',
      summary: 'Senior backend engineer building TypeScript and Node.js APIs on PostgreSQL, owning services end to end.',
    },
    rubric: [
      { key: 'technical_skills', label: 'Technical skills', weight: 0.4, description: 'TypeScript, Node.js, PostgreSQL depth' },
      { key: 'relevant_experience', label: 'Relevant experience', weight: 0.3, description: 'Backend engineering years' },
      { key: 'scope_impact', label: 'Scope & impact', weight: 0.3, description: 'Ownership and measurable impact' },
    ],
    booleanQueries: [],
    state: 'ACTIVE_SOURCING',
    embeddingJson: null,
    onboardedAt: NOW,
    lastSourcedAt: null,
    createdBy: 'recruiter@globex.test',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  } as Job;
}

export interface CandidateSpec {
  fullName?: string;
  email?: string | null;
  location?: string | null;
  yearsExperience?: number | null;
  skills?: string[];
  headline?: string;
  rawProfile?: Record<string, unknown>;
}

export function makeCandidate(spec: CandidateSpec = {}, overrides: Partial<SourcedCandidate> = {}): SourcedCandidate {
  const fullName = spec.fullName ?? 'Ada Lovelace';
  const email = spec.email === undefined ? 'ada.lovelace@example.com' : spec.email;
  const id = createId('cand');
  return {
    id,
    batchId: 'batch_1',
    jobId: null,
    source: 'GITHUB',
    externalId: id,
    dedupeKey: `dedupe:${id}`,
    fullName,
    headline: spec.headline ?? 'Senior Backend Engineer',
    location: spec.location === undefined ? 'Berlin, Germany' : spec.location,
    email,
    profileUrl: 'https://github.com/ada-lovelace',
    yearsExperience: spec.yearsExperience === undefined ? 8 : spec.yearsExperience,
    skills: spec.skills ?? ['TypeScript', 'Node.js', 'PostgreSQL', 'AWS', 'Kubernetes'],
    rawProfile: spec.rawProfile ?? {
      name: fullName,
      email,
      summary: `${fullName} is a backend engineer. She is 34 years old and can be reached at +1 415 555 0134 or ${email}.`,
      experience: [
        {
          title: 'Senior Backend Engineer',
          company: 'Acme Payments',
          start: '2020-01',
          end: 'present',
          description: 'Led migration of payment services to Node.js and PostgreSQL, reducing p99 latency by 40%.',
          highlights: ['Designed TypeScript API platform used by 30 teams', 'Mentored 5 engineers'],
        },
        {
          title: 'Software Engineer',
          company: 'Initech',
          start: '2015-06',
          end: '2018-03',
          description: 'Built REST services in Node.js on AWS; owned the Kubernetes deployment pipeline.',
        },
      ],
      education: [{ degree: 'BSc', field: 'Computer Science', school: 'Imperial College London', graduationYear: '2014' }],
      links: { github: 'https://github.com/ada-lovelace', photo: 'https://cdn.example.com/photos/ada.jpg' },
    },
    provenance: { adapter: 'mock' },
    embeddingJson: null,
    lastSeenAt: new Date('2026-12-11T09:00:00.000Z'),
    createdAt: new Date('2026-12-11T09:00:00.000Z'),
    updatedAt: new Date('2026-12-11T09:00:00.000Z'),
    ...overrides,
  } as SourcedCandidate;
}
