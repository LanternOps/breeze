/**
 * Per-list preferences (PATCH/DELETE /users/me/preferences/lists/:listId) and the
 * PATCH /users/me merge, against real Postgres as breeze_app. The routers are
 * mounted in the same order as index.ts.
 */
import './setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';

let activeUser: { id: string; partnerId: string; orgId: string; partnerSelected?: boolean } | null = null;

vi.mock('../../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../middleware/auth')>();
  const { withDbAccessContext } = await import('../../db');
  return {
    ...actual,
    authMiddleware: (c: any, next: any) => {
      if (!activeUser) return c.json({ error: 'Unauthorized' }, 401);
      const { id, partnerId, orgId, partnerSelected } = activeUser;
      const scope = partnerSelected ? 'partner' : 'organization';
      c.set('auth', {
        scope,
        partnerId,
        orgId,
        accessibleOrgIds: [orgId],
        user: { id, email: 'integration@test' },
      });
      return withDbAccessContext(
        {
          scope,
          orgId,
          accessibleOrgIds: [orgId],
          accessiblePartnerIds: partnerSelected ? [partnerId] : [],
          userId: id,
          currentPartnerId: partnerId,
        },
        () => next(),
      );
    },
  };
});

import { db, withSystemDbAccessContext } from '../../db';
import { users } from '../../db/schema';
import { userListPreferenceRoutes } from '../../routes/userListPreferences';
import { userRoutes } from '../../routes/users';
import { createPartner, createOrganization, createUser } from './db-utils';

const app = new Hono().route('/users', userListPreferenceRoutes).route('/users', userRoutes);

const entry = (column: string) => ({ v: 1, columns: [{ id: column, visible: true }], pageSize: 50 });

async function send(method: string, path: string, body?: unknown) {
  return app.request(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const patchList = (listId: string, body: unknown) => send('PATCH', `/users/me/preferences/lists/${listId}`, body);
const patchMe = (preferences: Record<string, unknown>) => send('PATCH', '/users/me', { preferences });

async function stored(userId: string): Promise<any> {
  const [row] = await withSystemDbAccessContext(() =>
    db.select({ preferences: users.preferences }).from(users).where(eq(users.id, userId)),
  );
  return row!.preferences;
}
async function seed(userId: string, preferences: unknown) {
  await withSystemDbAccessContext(() =>
    db.update(users).set({ preferences: sql`${JSON.stringify(preferences)}::jsonb` }).where(eq(users.id, userId)),
  );
}

// Holds the user row locked until `count` other statements are waiting on it, so
// both requests are in flight together whatever the connection timing. A
// read-then-write implementation has read its stale copy by then.
async function raceOnRow<T>(userId: string, count: number, start: () => Promise<T>[]): Promise<T[]> {
  let locked!: () => void;
  let release!: () => void;
  const isLocked = new Promise<void>((resolve) => (locked = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  const holder = withSystemDbAccessContext(async () => {
    await db.execute(sql`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`);
    locked();
    await released;
  });
  await isLocked;
  const requests = Promise.all(start());
  try {
    await vi.waitFor(async () => {
      const rows = await withSystemDbAccessContext(() =>
        db.execute(sql`SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`),
      );
      expect(Number((rows as unknown as { waiting: number }[])[0]!.waiting)).toBeGreaterThanOrEqual(count);
    }, { timeout: 10_000, interval: 25 });
  } finally {
    release();
    await holder;
  }
  return requests;
}

let me: string;
let other: string;

beforeEach(async () => {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const make = (tag: string) =>
    createUser({
      partnerId: partner.id,
      orgId: org.id,
      email: `list-prefs-${tag}-${Date.now()}-${Math.random()}@example.com`,
      status: 'active',
      withMembership: true,
    });
  me = (await make('me')).id;
  other = (await make('other')).id;
  activeUser = { id: me, partnerId: partner.id, orgId: org.id };
});

describe('per-list preference write', () => {
  it('keeps both of two concurrent PATCHes to different lists', async () => {
    const results = await raceOnRow(me, 2, () => [
      patchList('devices', entry('hostname')),
      patchList('org.devices', entry('site')),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect((await stored(me)).lists).toEqual({ devices: entry('hostname'), 'org.devices': entry('site') });
  });

  it('returns the stored entry and leaves theme and other keys unchanged', async () => {
    await seed(me, { theme: 'dark', customKey: 'keep' });
    const res = await patchList('devices', entry('hostname'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: entry('hostname') });
    expect(await stored(me)).toEqual({ theme: 'dark', customKey: 'keep', lists: { devices: entry('hostname') } });
  });

  it('writes when the stored preferences are not an object', async () => {
    await seed(me, ['x']);
    expect((await patchList('devices', entry('hostname'))).status).toBe(200);
    expect(await stored(me)).toEqual({ lists: { devices: entry('hostname') } });
  });

  it('keeps lists unchanged when PATCH /users/me carries a stale lists object', async () => {
    await patchList('devices', entry('hostname'));
    const res = await patchMe({ theme: 'light', lists: { devices: entry('stale') } });
    expect(res.status).toBe(200);
    expect((await res.json()).preferences.lists).toEqual({ devices: entry('hostname') });
    expect(await stored(me)).toEqual({ theme: 'light', lists: { devices: entry('hostname') } });
  });

  it('keeps both changes when PATCH /users/me races a list PATCH', async () => {
    const results = await raceOnRow(me, 2, () => [
      patchMe({ density: 'compact' }),
      patchList('devices', entry('hostname')),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(await stored(me)).toEqual({ density: 'compact', lists: { devices: entry('hostname') } });
  });

  it('answers 401 without a session', async () => {
    activeUser = null;
    expect((await patchList('devices', entry('hostname'))).status).toBe(401);
    expect((await send('DELETE', '/users/me/preferences/lists/devices')).status).toBe(401);
  });

  it('refuses a list write that would push the row past 64 KB and changes nothing', async () => {
    const before = { blob: 'x'.repeat(65_500) };
    await seed(me, before);
    const res = await patchList('devices', entry('hostname'));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('PREFERENCES_TOO_LARGE');
    expect(await stored(me)).toEqual(before);
  });

  it('refuses a PATCH /users/me that would push the row past 64 KB and changes nothing', async () => {
    const before = { lists: { devices: { blob: 'x'.repeat(65_000) } } };
    await seed(me, before);
    const res = await patchMe({ note: 'y'.repeat(1000) });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('PREFERENCES_TOO_LARGE');
    expect(await stored(me)).toEqual(before);
  });

  it('counts stored bytes, not characters, for PATCH /users/me', async () => {
    // About 33,000 characters but 66,000 bytes: only the check in the UPDATE sees it.
    const before = { blob: '\u00e9'.repeat(33_000) };
    await seed(me, before);
    const res = await patchMe({ theme: 'dark' });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('PREFERENCES_TOO_LARGE');
    expect(await stored(me)).toEqual(before);
  });

  it.each([[['x']], ['x']])('replaces a stored lists value that is not an object (%j)', async (lists) => {
    await seed(me, { theme: 'dark', lists });
    expect((await send('DELETE', '/users/me/preferences/lists/devices')).status).toBe(200);
    await seed(me, { theme: 'dark', lists });
    expect((await patchList('devices', entry('hostname'))).status).toBe(200);
    expect(await stored(me)).toEqual({ theme: 'dark', lists: { devices: entry('hostname') } });
  });

  it('lets a partner user with selected org access write their own list', async () => {
    activeUser = { ...activeUser!, partnerSelected: true };
    expect((await patchList('devices', entry('hostname'))).status).toBe(200);
    expect((await send('DELETE', '/users/me/preferences/lists/devices')).status).toBe(200);
  });

  it('removes only the named list on DELETE', async () => {
    await seed(me, { theme: 'dark', lists: { devices: entry('hostname'), 'org.devices': entry('site') } });
    expect((await send('DELETE', '/users/me/preferences/lists/devices')).status).toBe(200);
    expect(await stored(me)).toEqual({ theme: 'dark', lists: { 'org.devices': entry('site') } });
  });

  it('writes only the caller row', async () => {
    await seed(other, { theme: 'dark' });
    expect((await patchList('devices', { ...entry('hostname'), userId: other })).status).toBe(400);
    expect((await patchList('devices', entry('hostname'))).status).toBe(200);
    expect(await stored(other)).toEqual({ theme: 'dark' });
  });
});
