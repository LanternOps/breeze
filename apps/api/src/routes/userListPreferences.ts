/**
 * Per-list display preferences of the signed-in user. Each request is one
 * statement that writes one key of `users.preferences.lists`.
 *
 * Mounted under `/users` BEFORE `userRoutes`, so the partner user-management
 * gate there does not apply. The row written is always `auth.user.id`.
 */
import { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { ERROR_CODES, LIST_ID_PATTERN, listPreferencesSchema } from '@breeze/shared';
import { db } from '../db';
import { users } from '../db/schema';
import { jsonError } from '../lib/jsonError';
import { zValidator } from '../lib/validation';
import { authMiddleware } from '../middleware/auth';
import {
  preferencesWithinCap,
  preferencesWithList,
  preferencesWithoutList,
} from '../services/userPreferencesSql';

export const userListPreferenceRoutes = new Hono();

const PATH = '/me/preferences/lists/:listId';
const paramSchema = z.object({ listId: z.string().regex(LIST_ID_PATTERN, 'Invalid list id') });

// authMiddleware is attached per route: a router-wide `use('*')` mounted at
// `/users` would also run for every route of `userRoutes`.
userListPreferenceRoutes.patch(
  PATH,
  authMiddleware,
  zValidator('param', paramSchema),
  zValidator('json', listPreferencesSchema),
  async (c) => {
    const { listId } = c.req.valid('param');
    const next = preferencesWithList(listId, c.req.valid('json'));
    const [updated] = await db
      .update(users)
      .set({ preferences: next })
      .where(and(eq(users.id, c.get('auth').user.id), preferencesWithinCap(next)))
      .returning({ entry: sql<unknown>`${users.preferences} -> 'lists' -> ${listId}::text` });

    if (!updated) {
      return jsonError(c, 400, ERROR_CODES.PREFERENCES_TOO_LARGE, 'preferences payload too large (64KB max)');
    }
    return c.json({ data: updated.entry });
  },
);

userListPreferenceRoutes.delete(PATH, authMiddleware, zValidator('param', paramSchema), async (c) => {
  const { listId } = c.req.valid('param');
  const [updated] = await db
    .update(users)
    .set({ preferences: preferencesWithoutList(listId) })
    .where(eq(users.id, c.get('auth').user.id))
    .returning({ id: users.id });

  if (!updated) {
    return jsonError(c, 404, ERROR_CODES.NOT_FOUND, 'User not found');
  }
  return c.json({ success: true });
});
