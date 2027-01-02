import { z } from 'zod';

const lineId = z.string().guid();
const quantity = z.string().regex(/^-?\d{1,10}(\.\d{1,4})?$/);
const amount = z.string().regex(/^-?\d{1,12}(\.\d{1,4})?$/);

/** A line as the question before the issue showed it: see InvoiceSourceChange. What else the line carried is ignored. */
export const shownSourceChanges = z.array(z.object({
  lineId, kind: z.enum(['changed', 'not_billable', 'no_rate', 'gone']),
  lineQuantity: quantity, lineUnitPrice: amount, lineTotal: amount,
  sourceQuantity: quantity.nullable(), sourceUnitPrice: amount.nullable(), sourceTotal: amount.nullable(),
})).max(1000).refine((lines) => new Set(lines.map((l) => l.lineId)).size === lines.length, 'a line is named twice');

/** What the person answered before one draft is issued. */
export const sourceChangesAnswer = z.object({ kept: shownSourceChanges, taken: shownSourceChanges });
