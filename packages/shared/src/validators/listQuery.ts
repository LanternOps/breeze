import { z } from 'zod';

/**
 * Query parameters shared by the invoice, quote and contract lists. All are
 * optional: a request without them gets the answer it always got.
 */
export const billingListSearchFields = {
  /** Free text over the document number / title / name and the customer name. */
  search: z.string().trim().max(200).refine((s) => !s.includes('\0'), 'invalid character').optional(),
  dir: z.enum(['asc', 'desc']).optional(),
  /** Adds `total`, the number of rows the filters match, to the answer. */
  includeTotal: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
};

/** Query of the totals above a list: only the organization in view, never the list's filters. */
export const billingListTotalsQuerySchema = z.object({ orgId: z.string().guid().optional() });
