import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const { returning, where, set, update, authMiddleware } = vi.hoisted(() => {
  const returning = vi.fn();
  const where = vi.fn(() => ({ returning }));
  const set = vi.fn(() => ({ where }));
  const update = vi.fn(() => ({ set }));
  const authMiddleware = vi.fn((c: any, next: any) => {
    c.set('auth', { user: { id: 'user-123' } });
    return next();
  });
  return { returning, where, set, update, authMiddleware };
});

vi.mock('../db', () => ({ db: { update } }));
vi.mock('../middleware/auth', () => ({ authMiddleware }));

import { userListPreferenceRoutes } from './userListPreferences';

const app = new Hono().route('/users', userListPreferenceRoutes);
const body = { v: 1, columns: [{ id: 'hostname', visible: true }], pageSize: 50 };
const patch = (listId: string, payload: unknown) =>
  app.request(`/users/me/preferences/lists/${listId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
const render = (value: unknown) => new PgDialect().sqlToQuery(value as SQL);

beforeEach(() => {
  vi.clearAllMocks();
  returning.mockResolvedValue([{ entry: body }]);
});

describe('list preference routes', () => {
  it('writes one statement keyed on the caller and returns the stored entry', async () => {
    const res = await patch('devices', body);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: body });
    expect(update).toHaveBeenCalledTimes(1);
    const condition = render((where.mock.calls[0] as unknown[])[0]);
    expect(condition.params).toContain('user-123');
    expect(condition.sql).toContain('octet_length');
  });

  it.each([
    ['a listId outside the pattern', 'Devices', body],
    ['more than 120 columns', 'devices', { ...body, columns: Array.from({ length: 121 }, (_, i) => ({ id: `c${i}`, visible: true })) }],
    ['a version other than 1', 'devices', { ...body, v: 2 }],
    ['a user id in the body', 'devices', { ...body, userId: 'someone-else' }],
  ])('rejects %s without writing', async (_name, listId, payload) => {
    const res = await patch(listId, payload);
    expect(res.status).toBe(400);
    expect(update).not.toHaveBeenCalled();
  });

  it('answers PREFERENCES_TOO_LARGE when the statement matches no row', async () => {
    returning.mockResolvedValue([]);
    const res = await patch('devices', body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'PREFERENCES_TOO_LARGE' });
  });

  it('deletes the key for the caller', async () => {
    returning.mockResolvedValue([{ id: 'user-123' }]);
    const res = await app.request('/users/me/preferences/lists/org.devices', { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(render((where.mock.calls[0] as unknown[])[0]).params).toContain('user-123');
    expect(render((set.mock.calls[0] as unknown as [{ preferences: unknown }])[0].preferences).params).toContain('org.devices');
  });

  it('answers 404 when the DELETE matches no row', async () => {
    returning.mockResolvedValue([]);
    const res = await app.request('/users/me/preferences/lists/devices', { method: 'DELETE' });
    expect(res.status).toBe(404);
  });

  it('is mounted before userRoutes in index.ts', () => {
    // userRoutes' partner gate would otherwise run first on these paths.
    const index = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
    const mine = index.indexOf("api.route('/users', userListPreferenceRoutes)");
    expect(mine).toBeGreaterThan(-1);
    expect(mine).toBeLessThan(index.indexOf("api.route('/users', userRoutes)"));
  });

  it('rejects a DELETE with a listId outside the pattern', async () => {
    const res = await app.request('/users/me/preferences/lists/NOPE', { method: 'DELETE' });
    expect(res.status).toBe(400);
    expect(update).not.toHaveBeenCalled();
  });

  it('runs its auth middleware on its own paths only', async () => {
    const shared = new Hono()
      .route('/users', userListPreferenceRoutes)
      .route('/users', new Hono().get('/me', (c) => c.text('ok')));
    await shared.request('/users/me');
    expect(authMiddleware).not.toHaveBeenCalled();
  });
});
