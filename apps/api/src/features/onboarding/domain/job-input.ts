import { z } from 'zod';
import { JOB_STATES, type JobState } from '../../../core/contracts';

/** Remote policy vocabulary used across the onboarding feature. */
export const REMOTE_POLICIES = ['REMOTE', 'HYBRID', 'ONSITE'] as const;
export type RemotePolicy = (typeof REMOTE_POLICIES)[number];

/**
 * Accepts the recruiter's remote rule in the forms a UI is likely to send:
 * `true`/`false`, 'REMOTE'|'HYBRID'|'ONSITE' (any case), 'on-site', 'remote-first', 'in office'...
 * Normalizes to a RemotePolicy or `undefined` ("let the agent infer it from the JD").
 */
export const RemoteInputSchema = z
  .union([z.boolean(), z.string()])
  .optional()
  .nullable()
  .transform((v, ctx): RemotePolicy | undefined => {
    if (v === undefined || v === null) return undefined;
    if (typeof v === 'boolean') return v ? 'REMOTE' : 'ONSITE';
    const s = v.trim().toLowerCase().replace(/[\s_-]+/g, '');
    if (s === '' || s === 'any' || s === 'unspecified') return undefined;
    if (s.startsWith('hybrid')) return 'HYBRID';
    if (s.startsWith('remote') || s === 'fullyremote' || s === 'wfh' || s === 'true') return 'REMOTE';
    if (['onsite', 'office', 'inoffice', 'inperson', 'false'].includes(s)) return 'ONSITE';
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `remote must be a boolean or one of ${REMOTE_POLICIES.join('|')}` });
    return z.NEVER;
  });

export const SalaryRangeSchema = z
  .object({
    min: z.number().nonnegative().optional(),
    max: z.number().nonnegative().optional(),
    currency: z.string().trim().min(1).max(8).optional(),
    period: z.enum(['YEAR', 'MONTH', 'HOUR']).optional(),
  })
  .refine((r) => r.min === undefined || r.max === undefined || r.min <= r.max, {
    message: 'salaryRange.min must be <= salaryRange.max',
  });

export const JobConstraintsInputSchema = z
  .object({
    location: z.string().trim().max(200).optional().nullable(),
    remote: RemoteInputSchema,
    minYears: z.coerce.number().int().min(0).max(40).optional().nullable(),
    salaryRange: z.union([SalaryRangeSchema, z.string().trim().max(100)]).optional().nullable(),
  })
  .passthrough()
  .default({});

export const CreateJobInputSchema = z.object({
  title: z.string().trim().min(2, 'title is required').max(200),
  client: z.string().trim().min(1, 'client is required').max(200),
  rawDescription: z
    .string()
    .trim()
    .min(40, 'rawDescription must be at least 40 characters - paste the full job description')
    .max(50_000),
  constraints: JobConstraintsInputSchema,
  createdBy: z.string().trim().min(1).max(200).optional(),
});
export type CreateJobInput = z.infer<typeof CreateJobInputSchema>;
export type JobConstraints = CreateJobInput['constraints'];

export const UpdateJobStatusInputSchema = z.object({
  status: z
    .string()
    .trim()
    .transform((s) => s.toUpperCase())
    .pipe(z.enum(JOB_STATES as [JobState, ...JobState[]])),
  actor: z.string().trim().min(1).max(200).optional(),
  reason: z.string().trim().max(1000).optional(),
});
export type UpdateJobStatusInput = z.infer<typeof UpdateJobStatusInputSchema>;

export const ListJobsQuerySchema = z.object({
  state: z
    .string()
    .trim()
    .transform((s) => s.toUpperCase())
    .pipe(z.enum(JOB_STATES as [JobState, ...JobState[]]))
    .optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export type ListJobsQuery = z.infer<typeof ListJobsQuerySchema>;

export const JobIdParamsSchema = z.object({ id: z.string().trim().min(1) });
