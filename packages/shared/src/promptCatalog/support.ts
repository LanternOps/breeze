import { z } from 'zod';

const SUPPORT_HOURS_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export const promptIdentitySupportHoursSchema = z.strictObject({
  timezone: z.string().min(1).max(64),
  days: z
    .array(
      z.strictObject({
        /** ISO weekday: Monday = 1 .. Sunday = 7. */
        day: z.number().int().min(1).max(7),
        open: z.string().regex(SUPPORT_HOURS_TIME),
        close: z.union([z.string().regex(SUPPORT_HOURS_TIME), z.literal('24:00')]),
      }),
    )
    .max(14),
});

/** The partner's support contact; present only for agents advertising the separate promptIdentitySupportVersion capability. */
export const promptIdentitySupportSchema = z.strictObject({
  phone: z.string().min(1).max(50).optional(),
  email: z.string().email().min(1).max(255).optional(),
  hours: promptIdentitySupportHoursSchema.optional(),
});
