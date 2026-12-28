/**
 * GET /users/me — `siteRestricted`, through the real sign-in check, the real
 * permission resolver and row security. No mocks.
 */
import './setup';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { authMiddleware } from '../../middleware/auth';
import { userRoutes } from '../../routes/users';
import { request, siteFixture } from './siteHttpFixtures';

const app = new Hono();
app.use('*', authMiddleware);
app.route('/users', userRoutes);

it('tells a person limited to some sites, or to none, from a person without the limit', async () => {
  const f = await siteFixture();
  const read = [{ resource: 'devices', action: 'read' }];
  for (const [siteIds, expected] of [
    [[f.allowedSite.id], true],
    [[], true],
    [null, false],
  ] as const) {
    const { user, token } = await f.actor(siteIds as string[] | null, read);
    const res = await request(app, token, 'GET', '/users/me');
    const text = await res.text();
    expect(res.status, text).toBe(200);
    const body = JSON.parse(text);
    expect(body).toMatchObject({ id: user.id, siteRestricted: expected, permissions: read });
    for (const id of [f.allowedSite.id, f.hiddenSite.id]) expect(text).not.toContain(id);
  }
});
