import { z } from 'zod';
import { SOFTWARE_REMOVAL_MAX_DEVICES, SOFTWARE_REMOVAL_STOP_MAX_RUNS } from '../constants/softwareRemoval';
import { SOFTWARE_REMOVAL_SUMMARY_MAX_TITLES } from '../constants/softwareRemoval';

const titleFields = {
  orgId: z.string().uuid().optional(),
  name: z.string().trim().min(1).max(500),
  vendor: z.string().trim().min(1).max(200).optional(),
};

const unique = (values: string[]) => new Set(values).size === values.length;

export const softwareRemovalPreviewSchema = z.object(titleFields).strict();

export const softwareRemovalRunSchema = z
  .object({
    ...titleFields,
    deviceIds: z.array(z.string().uuid()).min(1).max(SOFTWARE_REMOVAL_MAX_DEVICES),
  })
  .strict()
  .refine((v) => unique(v.deviceIds), { message: 'deviceIds must be unique', path: ['deviceIds'] });

export const softwareRemovalStopSchema = z
  .object({
    runIds: z.array(z.string().uuid()).min(1).max(SOFTWARE_REMOVAL_STOP_MAX_RUNS),
  })
  .strict()
  .refine((v) => unique(v.runIds), { message: 'runIds must be unique', path: ['runIds'] });

/** Query-string shape for listing runs of one title. */
export const softwareRemovalListQuerySchema = z.object(titleFields);

/** One page of inventory titles whose removal progress the row shows. */
export const softwareRemovalSummarySchema = z
  .object({
    orgId: z.string().uuid().optional(),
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
