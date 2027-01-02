import { z } from 'zod';
import type { SoftwareTitleKey } from '../types/bulkActions';
import { SOFTWARE_TITLE_BULK_MAX } from '../constants/bulkActionCaps';

export const SOFTWARE_TITLE_BULK_ACTIONS = ['approve', 'deny', 'clear'] as const;
export const SOFTWARE_POLICY_STATUSES = ['no_policy', 'allowed', 'blocked', 'audit'] as const;
export type SoftwarePolicyStatusFilter = typeof SOFTWARE_POLICY_STATUSES[number];

/** Trim the name; a blank or missing vendor becomes null. */
export function normalizeTitleKey(key: { name: string; vendor?: string | null }): SoftwareTitleKey {
  const vendor = key.vendor?.trim();
  return { name: key.name.trim(), vendor: vendor ? vendor : null };
}

/** Case-insensitive identity used to fold duplicates (Zoom/zoom, vendor null/"" are one key). */
export function titleKeyIdentity(key: { name: string; vendor?: string | null }): string {
  return JSON.stringify([key.name.trim().toLowerCase(), (key.vendor ?? '').trim().toLowerCase()]);
}

export const softwareTitleKeySchema = z
  .object({
    name: z.string().trim().min(1).max(500),
    vendor: z.string().max(200).nullable().optional(),
  })
  .transform(normalizeTitleKey);

/**
 * The questions of a Deny or of "keep removing" that a person answered yes, by
 * the code each came with (SoftwareListConfirm). The server works the code out
 * again and compares: a wrong one only brings the question back.
 */
export const softwareListConfirmSchema = z.object({
  takeover: z.string().max(128).optional(),
  otherVendors: z.string().max(128).optional(),
});

export const softwareInventoryBulkSchema = z.object({
  action: z.enum(SOFTWARE_TITLE_BULK_ACTIONS),
  titles: z.array(softwareTitleKeySchema).min(1).max(SOFTWARE_TITLE_BULK_MAX),
  // Read by Deny only.
  confirm: softwareListConfirmSchema.optional(),
});

export const softwarePolicyStatusFilterSchema = z.enum(SOFTWARE_POLICY_STATUSES);

export const softwareInventoryTargetsQuerySchema = z.object({
  orgId: z.string().guid(),
  siteId: z.string().guid().optional(),
  search: z.string().max(500).optional(),
  vendor: z.string().max(200).optional(),
  policyStatus: z.array(softwarePolicyStatusFilterSchema).max(4).optional(),
});

export const softwareInventoryTargetsSchema = z.object({
  query: softwareInventoryTargetsQuerySchema,
  excluded: z.array(softwareTitleKeySchema).max(SOFTWARE_TITLE_BULK_MAX).default([]),
  action: z.enum(SOFTWARE_TITLE_BULK_ACTIONS),
});

export type SoftwareInventoryBulkInput = z.input<typeof softwareInventoryBulkSchema>;
export type SoftwareInventoryBulk = z.output<typeof softwareInventoryBulkSchema>;
export type SoftwareInventoryTargetsInput = z.input<typeof softwareInventoryTargetsSchema>;
export type SoftwareInventoryTargets = z.output<typeof softwareInventoryTargetsSchema>;
