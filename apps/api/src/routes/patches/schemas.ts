import { z } from 'zod';
import { withFilterBounds } from '@breeze/shared/validators';
import { COMPLIANCE_DEVICE_STATUSES, COMPLIANCE_DEVICES_MAX_LIMIT } from './complianceDevices';
import { PATCH_JOB_RESULT_SORT_KEYS, PATCH_JOB_RESULT_STATES } from '../../services/patchJobResultRows';

// Whitelisted sortable columns for the patches list. Never feed raw user input
// into orderBy — list.ts maps these keys to real expressions (issue #1316).
export const PATCH_SORT_KEYS = [
  'title',
  'severity',
  'source',
  'releaseDate',
  'createdAt',
  'os',
  'approvalStatus'
] as const;

/** Longest text one patch search takes. */
export const PATCH_SEARCH_MAX_LENGTH = 200;
/** Longest `filter` parameter, in characters. */
const PATCH_FILTER_MAX_LENGTH = 8_000;
/** Most patches one `rows=selection` answer holds; with more of them it holds none past it and is marked `truncated`. */
export const PATCH_SELECTION_MAX_ROWS = 10_000;

/** The fields the patch list can be filtered by, each with the values it knows. */
const PATCH_FILTER_VALUES = {
  severity: ['critical', 'important', 'moderate', 'low', 'unknown'],
  approvalStatus: ['pending', 'approved', 'rejected', 'deferred'],
  os: ['windows', 'macos', 'linux', 'unknown'],
  source: ['microsoft', 'apple', 'linux', 'third_party', 'custom']
} as const;

export type PatchFilterField = keyof typeof PATCH_FILTER_VALUES;
export type PatchFilterCondition =
  | { field: PatchFilterField; operator: 'equals' | 'notEquals'; value: string }
  | { field: PatchFilterField; operator: 'in' | 'notIn'; value: string[] };
export type PatchFilterGroup = { operator: 'AND' | 'OR'; conditions: Array<PatchFilterCondition | PatchFilterGroup> };

const conditionsOn = <F extends PatchFilterField>(field: F) => {
  const value = z.enum(PATCH_FILTER_VALUES[field] as readonly [string, ...string[]]);
  return [
    z.strictObject({ field: z.literal(field), operator: z.enum(['equals', 'notEquals']), value }),
    z.strictObject({ field: z.literal(field), operator: z.enum(['in', 'notIn']), value: z.array(value).min(1).max(PATCH_FILTER_VALUES[field].length) })
  ] as const;
};

const patchFilterGroupSchema: z.ZodType<PatchFilterGroup> = z.lazy(() => z.strictObject({
  operator: z.enum(['AND', 'OR']),
  conditions: z.array(z.union([
    ...conditionsOn('severity'),
    ...conditionsOn('approvalStatus'),
    ...conditionsOn('os'),
    ...conditionsOn('source'),
    patchFilterGroupSchema
  ])).min(1)
})) as z.ZodType<PatchFilterGroup>;

/**
 * How a list page asks for the catalog, on GET /patches and on
 * GET /update-rings/:id/patches: `view=catalog` reads the catalog view
 * (`catalogViewTerms` in list.ts). GET /patches also reads it for a `search` or
 * a `filter` alone; the ring route takes none of these without `view`. Without
 * them both routes answer as they always did.
 */
export const catalogViewQueryShape = {
  /** Reads the catalog view also without a search or a filter. */
  view: z.literal('catalog').optional(),
  // PostgreSQL holds no NUL in a text, and answers a search for one with an error.
  search: z.string().trim().max(PATCH_SEARCH_MAX_LENGTH).refine((text) => !text.includes('\0')).optional(),
  /** A `PatchFilterGroup` as JSON. */
  filter: z.string().max(PATCH_FILTER_MAX_LENGTH).transform((raw, ctx): unknown => {
    try {
      return JSON.parse(raw);
    } catch {
      ctx.addIssue({ code: 'custom', message: 'The filter is not valid JSON' });
      return z.NEVER;
    }
  }).pipe(withFilterBounds(patchFilterGroupSchema)).optional(),
  sortBy: z.enum(PATCH_SORT_KEYS).optional(),
  sortDir: z.enum(['asc', 'desc']).optional(),
  /**
   * With `view=catalog`: every matching patch in one answer, each with what a
   * selection needs (`catalogSelectionAnswer` in list.ts), and no pages.
   */
  rows: z.literal('selection').optional()
};

/** `rows=selection` is a form of the catalog view and has no pages. */
export const selectionHasNoPages = (query: { view?: string; rows?: string; page?: string; limit?: string }): boolean =>
  query.rows === undefined || (query.view === 'catalog' && query.page === undefined && query.limit === undefined);
export const SELECTION_HAS_NO_PAGES = { message: 'rows=selection needs view=catalog and takes neither page nor limit', path: ['rows'] };

export const listPatchesSchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  orgId: z.string().guid().optional(),
  ringId: z.string().guid().optional(),
  source: z.enum(['microsoft', 'apple', 'linux', 'third_party', 'custom']).optional(),
  severity: z.enum(['critical', 'important', 'moderate', 'low', 'unknown']).optional(),
  os: z.enum(['windows', 'macos', 'linux']).optional(),
  ...catalogViewQueryShape
}).refine(selectionHasNoPages, SELECTION_HAS_NO_PAGES);

export const listPatchDevicesSchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  orgId: z.string().guid().optional()
});

export const patchIdParamSchema = z.object({
  id: z.string().guid()
});

/** Most devices one `POST /patches/scan` takes (`DEVICE_BULK_ACTIONS['patch-scan']`). */
export const PATCH_SCAN_MAX_DEVICES = 500;
/** Most devices one `POST /patches/install` takes (`DEVICE_BULK_ACTIONS['patch-install']`). */
export const PATCH_INSTALL_MAX_DEVICES = 100;

export const scanSchema = z.object({
  deviceIds: z.array(z.string().guid()).min(1).max(PATCH_SCAN_MAX_DEVICES),
  source: z.string().min(1).max(100).optional()
});

export const bulkInstallSchema = z.object({
  deviceIds: z.array(z.string().guid()).min(1).max(PATCH_INSTALL_MAX_DEVICES, {
    message: `An install takes at most ${PATCH_INSTALL_MAX_DEVICES} devices. Narrow the selection or install in smaller sets.`,
  })
});

export const listSourcesSchema = z.object({
  os: z.enum(['windows', 'macos', 'linux']).optional()
});

export const listApprovalsSchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  partnerId: z.string().guid().optional(),
  ringId: z.string().guid().optional(),
  status: z.enum(['approved', 'rejected', 'deferred', 'pending']).optional(),
  patchId: z.string().guid().optional()
});

export const approvalActionSchema = z.object({
  partnerId: z.string().guid().optional(),
  ringId: z.string().guid().optional(),
  note: z.string().max(1000).optional()
});

// Decline needs one extra knob approve/defer don't: `allRings` clears every
// ring-specific approval row for the patch (not just the blanket/current-ring
// one), closing the loophole where a partner-wide decline left previously
// approved ring rows live (issue #5585). Mutually exclusive with `ringId` —
// "decline this one ring" and "decline every ring" are different requests.
export const declineActionSchema = approvalActionSchema.extend({
  allRings: z.boolean().optional()
}).superRefine((value, ctx) => {
  if (value.allRings && value.ringId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['ringId'],
      message: 'ringId cannot be combined with allRings'
    });
  }
});

export const deferSchema = z.object({
  partnerId: z.string().guid().optional(),
  ringId: z.string().guid().optional(),
  deferUntil: z.string().datetime(),
  note: z.string().max(1000).optional()
});

export const rollbackSchema = z.object({
  reason: z.string().max(2000).optional(),
  scheduleType: z.enum(['immediate', 'scheduled']).default('immediate'),
  scheduledTime: z.string().datetime().optional(),
  deviceIds: z.array(z.string().guid()).optional()
}).superRefine((value, ctx) => {
  if (value.scheduleType === 'scheduled' && !value.scheduledTime) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['scheduledTime'],
      message: 'scheduledTime is required when scheduleType is scheduled'
    });
  }
});

export const bulkApproveSchema = z.object({
  partnerId: z.string().guid().optional(),
  ringId: z.string().guid().optional(),
  patchIds: z.array(z.string().guid()).min(1),
  note: z.string().max(1000).optional()
});

export const complianceSchema = z.object({
  orgId: z.string().guid().optional(),
  ringId: z.string().guid().optional(),
  source: z.enum(['microsoft', 'apple', 'linux', 'third_party', 'custom']).optional(),
  severity: z.enum(['critical', 'important', 'moderate', 'low', 'unknown']).optional(),
  // #9791 C: the paginated device list. Narrows `devices` only; every summary
  // field still describes the whole counted device set.
  status: z.enum(COMPLIANCE_DEVICE_STATUSES).optional(),
  search: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(COMPLIANCE_DEVICES_MAX_LIMIT).optional(),
  offset: z.coerce.number().int().min(0).optional()
});

export const complianceReportSchema = z.object({
  orgId: z.string().guid().optional(),
  source: z.enum(['microsoft', 'apple', 'linux', 'third_party', 'custom']).optional(),
  severity: z.enum(['critical', 'important', 'moderate', 'low', 'unknown']).optional(),
  format: z.enum(['csv', 'pdf']).optional()
});

/** What the list of patch jobs can be ordered by; operations.ts maps these to columns. */
export const PATCH_JOB_SORT_KEYS = ['createdAt', 'name', 'status', 'scheduledAt', 'completedAt'] as const;
// PostgreSQL holds no NUL in a text, and answers a search for one with an error.
const jobSearch = z.string().trim().max(PATCH_SEARCH_MAX_LENGTH).refine((text) => !text.includes('\0')).optional();
const jobOrder = z.enum(['asc', 'desc']).optional();

export const listJobsSchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  status: z.enum(['scheduled', 'running', 'completed', 'failed', 'cancelled']).optional(),
  /** A part of the job's name. */
  search: jobSearch,
  /** Newest first (`createdAt`, `desc`) without it. */
  sort: z.enum(PATCH_JOB_SORT_KEYS).optional(),
  order: jobOrder
});

/** Most results one page of a patch job holds. */
export const PATCH_JOB_RESULTS_MAX_LIMIT = 200;

/** How GET /patches/jobs/:id is asked for a part of its results. Without any of these it sends them all. */
export const jobResultsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(PATCH_JOB_RESULTS_MAX_LIMIT).optional(),
  /** One state or several, separated by commas: a result in any of them. */
  status: z.string().transform((text) => text.split(',')).pipe(z.array(z.enum(PATCH_JOB_RESULT_STATES))).optional(),
  /** A part of the device's display name or hostname, or of the patch's title. */
  search: jobSearch,
  sort: z.enum(PATCH_JOB_RESULT_SORT_KEYS).optional(),
  order: jobOrder
});

export const jobIdParamSchema = z.object({
  id: z.string().guid()
});
