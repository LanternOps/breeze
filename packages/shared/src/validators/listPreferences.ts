/**
 * Per-user, per-list display preferences, stored at
 * `users.preferences.lists[listId]` and written by
 * `PATCH /users/me/preferences/lists/:listId`.
 */
import { z } from 'zod';

export const LIST_PAGE_SIZES = [10, 25, 50, 100, 200] as const;
export type ListPageSize = (typeof LIST_PAGE_SIZES)[number];

export const LIST_ID_PATTERN = /^[a-z][a-z0-9.-]{0,63}$/;

// jsonb cannot store NUL or an unpaired surrogate.
const storableKey = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => !/[\u0000\p{Surrogate}]/u.test(value), 'Invalid characters');

export const listPreferencesSchema = z.strictObject({
  v: z.literal(1),
  columns: z.array(z.strictObject({ id: storableKey, visible: z.boolean() })).max(120),
  pageSize: z.literal(LIST_PAGE_SIZES),
  sort: z.strictObject({ key: storableKey, dir: z.enum(['asc', 'desc']) }).optional(),
});

export type ListPreferences = z.infer<typeof listPreferencesSchema>;
