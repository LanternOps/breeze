/**
 * GET /users/me — `serviceManagementMode`, through the real sign-in check and
 * row security. No mocks. `siteFixture` asserts that the API connects as the
 * unprivileged `breeze_app` role.
 */
import './setup';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { db } from '../../db';
import { partners } from '../../db/schema';
import { authMiddleware } from '../../middleware/auth';
import { userRoutes } from '../../routes/users';
import { getTestDb } from './setup';
import { request, siteFixture } from './siteHttpFixtures';

const app = new Hono();
app.use('*', authMiddleware);
app.route('/users', userRoutes);

it('tells an organization user the mode of the partner that owns the organization, and only that', async () => {
  const f = await siteFixture();
  const { user, token } = await f.actor(null, [{ resource: 'tickets', action: 'read' }]);
  // The user's own database context does not see the partner row, so the answer
  // below can only come from the scoped system read.
  expect(await f.scoped(() => db.select({ id: partners.id }).from(partners).where(eq(partners.id, f.partner.id)))).toEqual([]);

  const readMe = async (query = '') => {
    const res = await request(app, token, 'GET', `/users/me${query}`);
    const text = await res.text();
    expect(res.status, text).toBe(200);
    return { text, body: JSON.parse(text) };
  };

  expect((await readMe()).body).toMatchObject({ id: user.id, scope: 'organization', serviceManagementMode: 'native' });

  await getTestDb().update(partners).set({ serviceManagementMode: 'off' }).where(eq(partners.id, f.partner.id));
  const { body, text } = await readMe();
  expect(body.serviceManagementMode).toBe('off');
  expect(text).not.toContain(f.partner.name);
  expect(text).not.toContain('PsaConnection');

  // Another partner's mode is never read, whatever the request names.
  expect((await readMe(`?partnerId=${f.foreignPartner.id}`)).body.serviceManagementMode).toBe('off');
  await getTestDb().update(partners).set({ serviceManagementMode: 'native' }).where(eq(partners.id, f.partner.id));
  await getTestDb().update(partners).set({ serviceManagementMode: 'off' }).where(eq(partners.id, f.foreignPartner.id));
  expect((await readMe()).body.serviceManagementMode).toBe('native');
});
