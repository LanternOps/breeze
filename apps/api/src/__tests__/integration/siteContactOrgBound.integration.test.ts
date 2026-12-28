/**
 * Writers of a site row and its contact stay inside the org they were given
 * (real driver, app role).
 *
 * 1. The site contact helper (`services/contacts/compat.ts`) looks up the
 *    site's primary contact and writes the `sites.contact` blob by site id AND
 *    org. Called with one org and another org's site id under a context that
 *    can see both orgs, it writes nothing: the other org's contact row and
 *    blob are unchanged. The unit suite checks the predicate text over a
 *    mocked executor; this checks what Postgres does.
 *
 * 2. `PATCH /orgs/sites/:id` writes the site row by id AND the org it checked
 *    access for. If the site changes org between that check and the write
 *    (an org merge moves sites), the write matches no row instead of landing
 *    in the other org under the first org's audit row.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import { contacts, sites } from '../../db/schema';
import { replaceSiteContact, syncSiteContactRow } from '../../services/contacts/compat';
import { orgRoutes } from '../../routes/orgs';
import { createAccessToken } from '../../services/jwt';
import { createOrganization, createSite, setupTestEnvironment } from './db-utils';
import { getAppDb, getTestDb } from './setup';

const ORIGINAL_BLOB = { name: 'Site B Lead', email: 'lead-b@example.test', phone: '555-0100' };

async function twoOrgFixture() {
  const appRole = await getAppDb().execute(sql`select current_user, rolsuper, rolbypassrls from pg_roles where rolname = current_user`);
  expect(appRole[0]).toMatchObject({ current_user: 'breeze_app', rolsuper: false, rolbypassrls: false });

  const env = await setupTestEnvironment({ scope: 'partner' });
  const orgA = env.organization;
  const orgB = await createOrganization({ partnerId: env.partner.id });
  const siteB = await createSite({ orgId: orgB.id });
  const admin = getTestDb() as any;
  await admin.update(sites).set({ contact: ORIGINAL_BLOB }).where(eq(sites.id, siteB.id));
  const [contactB] = await admin
    .insert(contacts)
    .values({
      orgId: orgB.id,
      siteId: siteB.id,
      name: ORIGINAL_BLOB.name,
      email: ORIGINAL_BLOB.email,
      phone: ORIGINAL_BLOB.phone,
      roles: ['site'],
      isPrimary: true,
      createdVia: 'staff',
    })
    .returning({ id: contacts.id });

  // A partner context that can see both orgs: row-level security alone does
  // not stop a write that names the wrong org.
  const bothOrgs: DbAccessContext = {
    scope: 'partner',
    orgId: null,
    accessibleOrgIds: [orgA.id, orgB.id],
    accessiblePartnerIds: [env.partner.id],
    userId: env.user.id,
  };

  const snapshot = async () => {
    const [site] = await admin.select({ contact: sites.contact }).from(sites).where(eq(sites.id, siteB.id));
    const rows = await admin
      .select({ id: contacts.id, orgId: contacts.orgId, name: contacts.name, email: contacts.email })
      .from(contacts)
      .where(eq(contacts.siteId, siteB.id));
    return { blob: site?.contact, rows };
  };

  return { env, orgA, orgB, siteB, contactBId: contactB!.id as string, bothOrgs, snapshot };
}

describe('site contact helper bounds its lookup and write to the org', () => {
  it('lookup: syncing another org\'s site under the wrong org leaves that site\'s contact alone', async () => {
    const f = await twoOrgFixture();
    const before = await f.snapshot();
    expect(before.rows).toHaveLength(1);

    // An empty blob deletes a matched primary contact; it must match none.
    await withDbAccessContext(f.bothOrgs, () => syncSiteContactRow(db, f.orgA.id, f.siteB.id, null, 'staff', f.env.user.id));

    expect(await f.snapshot()).toEqual(before);
  });

  it('write: replacing another org\'s site contact under the wrong org writes nothing', async () => {
    const f = await twoOrgFixture();
    const before = await f.snapshot();

    await withDbAccessContext(f.bothOrgs, () =>
      replaceSiteContact(db, f.orgA.id, f.siteB.id, null, 'staff', f.env.user.id),
    );

    const after = await f.snapshot();
    expect(after.blob).toEqual(ORIGINAL_BLOB);
    expect(after).toEqual(before);
  });

  it('write with a value: refused by the database, nothing written', async () => {
    const f = await twoOrgFixture();
    const before = await f.snapshot();

    await expect(
      withDbAccessContext(f.bothOrgs, () =>
        replaceSiteContact(db, f.orgA.id, f.siteB.id, { name: 'Replacement Lead' }, 'staff', f.env.user.id),
      ),
    ).rejects.toThrow();

    expect(await f.snapshot()).toEqual(before);
  });

  it('honest path: the right org replaces the contact', async () => {
    const f = await twoOrgFixture();

    await withDbAccessContext(f.bothOrgs, () =>
      replaceSiteContact(db, f.orgB.id, f.siteB.id, { name: 'New Lead', email: 'new-b@example.test' }, 'staff', f.env.user.id),
    );

    const after = await f.snapshot();
    expect(after.blob).toEqual({ name: 'New Lead', email: 'new-b@example.test' });
    expect(after.rows).toEqual([{ id: f.contactBId, orgId: f.orgB.id, name: 'New Lead', email: 'new-b@example.test' }]);
  });
});

describe('PATCH /orgs/sites/:id writes the site only inside the org it checked', () => {
  async function patchFixture() {
    const env = await setupTestEnvironment({ scope: 'partner' });
    const orgB = await createOrganization({ partnerId: env.partner.id });
    const site = await createSite({ orgId: env.organization.id });
    const token = await createAccessToken({
      sub: env.user.id,
      email: env.user.email,
      roleId: env.role.id,
      orgId: null,
      partnerId: env.partner.id,
      scope: 'partner',
      mfa: true,
      aep: 1,
      mep: 1,
      sid: randomUUID(),
    });
    const app = new Hono();
    app.route('/orgs', orgRoutes);
    const patch = (body: unknown) =>
      app.request(`/orgs/sites/${site.id}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    const readSite = async () => {
      const [row] = await (getTestDb() as any)
        .select({ orgId: sites.orgId, name: sites.name })
        .from(sites)
        .where(eq(sites.id, site.id));
      return row as { orgId: string; name: string };
    };
    return { env, orgA: env.organization, orgB, site, patch, readSite };
  }

  it('honest path: updates the site', async () => {
    const f = await patchFixture();
    const res = await f.patch({ name: 'Renamed Site' });
    expect(res.status).toBe(200);
    expect(await f.readSite()).toEqual({ orgId: f.orgA.id, name: 'Renamed Site' });
  });

  it('a site that changes org between the access check and the write is not written', async () => {
    const f = await patchFixture();
    const originalName = (await f.readSite()).name;
    const admin = getTestDb() as any;

    // Hold the site row so the route's UPDATE waits behind it, move the site
    // to the other org (as an org merge does), then release.
    let pending: Promise<Response> | undefined;
    await admin.transaction(async (tx: any) => {
      await tx.execute(sql`SELECT id FROM sites WHERE id = ${f.site.id} FOR UPDATE`);
      pending = Promise.resolve(f.patch({ name: 'Written After Move' }));
      const deadline = Date.now() + 15_000;
      for (;;) {
        const waiting = await admin.execute(sql`
          SELECT 1 FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND query ILIKE 'update "sites"%'
        `);
        if (waiting.length > 0) break;
        if (Date.now() > deadline) throw new Error('the route UPDATE never waited on the site row');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await tx.execute(sql`UPDATE sites SET org_id = ${f.orgB.id} WHERE id = ${f.site.id}`);
    });

    const res = await pending!;
    expect(res.status).toBe(500);
    expect(await f.readSite()).toEqual({ orgId: f.orgB.id, name: originalName });
  });
});
