import { z } from 'zod';

/**
 * `confirmReviewChange` on a group save: one entry per change the 409 listed,
 * bound to the revision it named. Read apart from the group fields, so it is
 * never stored or listed as a changed field.
 */
export const confirmReviewChangeSchema = z.object({
  confirmReviewChange: z.array(z.object({
    groupId: z.string().guid(),
    direction: z.enum(['enter', 'exit']),
    revision: z.number().int().min(0),
  }).strict()).max(500).optional(),
});
