/**
 * The interaction sweep against real PostgreSQL: bounded ctid batches under
 * the production `db` pool, each in its own system transaction.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { inArray } from 'drizzle-orm';
import { oauthInteractions } from '../../db/schema';
import { cleanupExpiredOauthInteractions } from '../../oauth/provider';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

describe('expired OAuth interaction cleanup', () => {
  runDb('removes expired interaction rows and keeps live ones', async () => {
    const now = new Date();
    const expired = [randomUUID(), randomUUID(), randomUUID()];
    const live = randomUUID();
    await getTestDb().insert(oauthInteractions).values([
      ...expired.map((id) => ({ id, payload: {}, expiresAt: new Date(now.getTime() - 60_000) })),
      { id: live, payload: {}, expiresAt: new Date(now.getTime() + 15 * 60_000) },
    ]);

    const result = await cleanupExpiredOauthInteractions(now);

    expect(result.deleted).toBeGreaterThanOrEqual(3);
    expect(result.hasMore).toBe(false);
    const left = await getTestDb()
      .select({ id: oauthInteractions.id })
      .from(oauthInteractions)
      .where(inArray(oauthInteractions.id, [...expired, live]));
    expect(left).toEqual([{ id: live }]);
  });
});
