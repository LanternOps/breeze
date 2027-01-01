import { z } from 'zod';
import { SOFTWARE_REMOVAL_MAX_DEVICES, SOFTWARE_REMOVAL_STOP_MAX_RUNS } from '../constants/softwareRemoval';
import { SOFTWARE_REMOVAL_SUMMARY_MAX_TITLES } from '../constants/softwareRemoval';
import { KEEP_REMOVING_MAX_TITLES } from '../constants/softwareRemoval';
import { softwareListConfirmSchema, softwareTitleKeySchema } from './softwareInventoryBulk';

const titleFields = {
  orgId: z.string().uuid().optional(),
  name: z.string().trim().min(1).max(500),
  vendor: z.string().trim().min(1).max(200).optional(),
};

const unique = (values: string[]) => new Set(values).size === values.length;

/**
 * Only devices whose current site is this one (#14786): the site scope chip of
 * the inventory. A site the caller cannot reach is refused, never ignored.
 */
const siteField = { siteId: z.string().uuid().optional() };

export const softwareRemovalPreviewSchema = z
  .object({
    ...titleFields,
    ...siteField,
    // The devices the person ticked (#14757): the preview answers for exactly
    // these, so a device past the first SOFTWARE_REMOVAL_MAX_DEVICES by
    // hostname is still previewed. Absent = every device in scope.
    deviceIds: z.array(z.string().uuid()).min(1).max(SOFTWARE_REMOVAL_MAX_DEVICES).optional(),
  })
  .strict()
  .refine((v) => !v.deviceIds || unique(v.deviceIds), { message: 'deviceIds must be unique', path: ['deviceIds'] });

export const softwareRemovalRunSchema = z
  .object({
    ...titleFields,
    ...siteField,
    deviceIds: z.array(z.string().uuid()).min(1).max(SOFTWARE_REMOVAL_MAX_DEVICES),
    // Also keep removing the title (#8959 W4a): sets autoRemove on its
    // denial on a default list first. One organization only.
    keepRemoving: z.boolean().optional(),
    // Read with keepRemoving only.
    confirm: softwareListConfirmSchema.optional(),
  })
  .strict()
  .refine((v) => unique(v.deviceIds), { message: 'deviceIds must be unique', path: ['deviceIds'] });

export const softwareRemovalStopSchema = z
  .object({
    runIds: z.array(z.string().uuid()).min(1).max(SOFTWARE_REMOVAL_STOP_MAX_RUNS),
  })
  .strict()
  .refine((v) => unique(v.runIds), { message: 'runIds must be unique', path: ['runIds'] });

/**
 * Keep removing / stop removing (#8959 W4a): titles that one
 * organization's default lists deny. `orgId` is required for a caller who can reach more than
 * one organization (the route answers 400 without it).
 */
export const keepRemovingSchema = z
  .object({
    orgId: z.string().uuid().optional(),
    titles: z.array(softwareTitleKeySchema).min(1).max(KEEP_REMOVING_MAX_TITLES),
    // Read by keep removing only.
    confirm: softwareListConfirmSchema.optional(),
  })
  .strict();

/** Query-string shape for listing runs of one title. */
export const softwareRemovalListQuerySchema = z.object(titleFields);

/** One page of inventory titles whose removal progress the row shows. */
export const softwareRemovalSummarySchema = z
  .object({
    orgId: z.string().uuid().optional(),
    ...siteField,
    titles: z
      .array(z.object({ name: titleFields.name, vendor: titleFields.vendor }).strict())
      .min(1)
      .max(SOFTWARE_REMOVAL_SUMMARY_MAX_TITLES),
  })
  .strict();

export type SoftwareRemovalPreviewInput = z.infer<typeof softwareRemovalPreviewSchema>;
export type SoftwareRemovalRunInput = z.infer<typeof softwareRemovalRunSchema>;
export type SoftwareRemovalStopInput = z.infer<typeof softwareRemovalStopSchema>;
export type SoftwareRemovalListQuery = z.infer<typeof softwareRemovalListQuerySchema>;
export type SoftwareRemovalSummaryInput = z.infer<typeof softwareRemovalSummarySchema>;
export type KeepRemovingInput = z.infer<typeof keepRemovingSchema>;
