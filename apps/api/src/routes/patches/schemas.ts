import { z } from 'zod';
import { COMPLIANCE_DEVICE_STATUSES, COMPLIANCE_DEVICES_MAX_LIMIT } from './complianceDevices';

// Whitelisted sortable columns for the patches list. Never feed raw user input
// into orderBy — list.ts maps these keys to real columns (issue #1316).
export const PATCH_SORT_KEYS = [
  'title',
  'severity',
  'source',
  'releaseDate',
  'createdAt'
] as const;

export const listPatchesSchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  orgId: z.string().guid().optional(),
  ringId: z.string().guid().optional(),
  source: z.enum(['microsoft', 'apple', 'linux', 'third_party', 'custom']).optional(),
  severity: z.enum(['critical', 'important', 'moderate', 'low', 'unknown']).optional(),
  os: z.enum(['windows', 'macos', 'linux']).optional(),
  sortBy: z.enum(PATCH_SORT_KEYS).optional(),
  sortDir: z.enum(['asc', 'desc']).optional()
});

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

export const listJobsSchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  status: z.enum(['scheduled', 'running', 'completed', 'failed', 'cancelled']).optional()
});

export const jobIdParamSchema = z.object({
  id: z.string().guid()
});
