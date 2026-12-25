/**
 * #14133 (W3a Task 1): patch_version_holds RLS and the breeze_patch_held_versions resolver
 * (migration 2027-02-23-100300-patch-version-holds.sql).
 *
 * Runs as the unprivileged `breeze_app` role under vitest.integration.config.ts, so RLS is enforced.
 * Proves against real Postgres:
 *   - partner A cannot read or write partner B's holds;
 *   - an organization-scope context reads its own partner's holds and cannot insert, update or delete;
 *   - the resolver returns nothing for an org the caller cannot access, returns a `held` row, not an
 *     expired one, not a `released` one, and automatic holds only when asked;
 *   - the resolver answers in an org context (the delivery re-check's shape), and `loadHeldVersions`
 *     maps its rows.
 *
 * Fixtures are re-seeded per test: setup.ts TRUNCATEs between tests.
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { buildDbAccessContext } from '../../middleware/auth';
import { patchPolicies, patchVersionHolds } from '../../db/schema';
import { createOrganization, createPartner } from './db-utils';
import { getTestDb } from './setup';
import { findHeld, loadHeldVersions } from '../../services/patchHolds/resolver';

const runDb = it.runIf(!!process.env.DATABASE_URL);

function orgCtx(orgId: string, partnerId: string | null): DbAccessContext {
  return buildDbAccessContext({ scope: 'organization', orgId, accessibleOrgIds: [orgId], partnerId, userId: null });
}

function partnerCtx(partnerId: string, orgIds: string[]): DbAccessContext {
  return buildDbAccessContext({ scope: 'partner', orgId: null, accessibleOrgIds: orgIds, partnerId, userId: null });
}

const DAY = 24 * 60 * 60 * 1000;

async function seed() {
  const partnerA = await createPartner();
  const partnerB = await createPartner();
  const orgA = await createOrganization({ partnerId: partnerA.id });
  const orgB = await createOrganization({ partnerId: partnerB.id });

  await withSystemDbAccessContext(() =>
    db.insert(patchVersionHolds).values([
      // A manual hold, no expiry.
      { partnerId: partnerA.id, source: 'winget', packageId: 'Zoom.Zoom', version: '6.4.1', origin: 'manual', reasonCode: 'manual' },
      // An automatic hold, unexpired.
      {
        partnerId: partnerA.id, source: 'winget', packageId: 'Zoom.Zoom', version: '6.4.2', origin: 'auto',
        reasonCode: 'removes_app', damagedDevices: 1, expiresAt: new Date(Date.now() + 7 * DAY),
      },
      // An automatic hold that has expired.
      {
        partnerId: partnerA.id, source: 'winget', packageId: 'Zoom.Zoom', version: '6.4.0', origin: 'auto',
        reasonCode: 'removes_app', expiresAt: new Date(Date.now() - DAY),
      },
      // A released row.
      {
        partnerId: partnerA.id, source: 'winget', packageId: 'Zoom.Zoom', version: '6.3.9', origin: 'manual',
        reasonCode: 'manual', state: 'released', releasedAt: new Date(),
      },
      // Another package.
      { partnerId: partnerA.id, source: 'winget', packageId: '7zip.7zip', version: '24.09', origin: 'manual', reasonCode: 'manual' },
      // Partner B's hold on the same package.
      { partnerId: partnerB.id, source: 'winget', packageId: 'Zoom.Zoom', version: '9.9.9', origin: 'manual', reasonCode: 'manual' },
    ])
  );
  return { partnerA, partnerB, orgA, orgB };
}

async function callResolver(orgId: string, includeAutomatic: boolean, packageIds = ['zoom.zoom']) {
  const rows = await db.execute(sql`
    SELECT package_id, version, origin, reason_code, expires_at
    FROM public.breeze_patch_held_versions(${orgId}::uuid, 'winget',
      ARRAY[${sql.join(packageIds.map((id) => sql`${id}`), sql`, `)}]::text[], ${includeAutomatic}::boolean)
    ORDER BY version
  `);
  return (rows as unknown as Array<{ version: string; origin: string }>).map((r) => `${r.version}:${r.origin}`);
}

describe('patch_version_holds RLS (#14133)', () => {
  runDb('partner A reads only its own holds and cannot write partner B rows', async () => {
    const { partnerA, partnerB, orgA } = await seed();
    const ctx = partnerCtx(partnerA.id, [orgA.id]);

    const rows = await withDbAccessContext(ctx, () =>
      db.select({ partnerId: patchVersionHolds.partnerId }).from(patchVersionHolds)
    );
    expect(rows.length).toBe(5);
    expect(new Set(rows.map((r) => r.partnerId))).toEqual(new Set([partnerA.id]));

    await expect(
      withDbAccessContext(ctx, () =>
        db.insert(patchVersionHolds).values({
          partnerId: partnerB.id, source: 'winget', packageId: 'Forge.Forge', version: '1.0', origin: 'manual', reasonCode: 'manual',
        })
      )
    ).rejects.toMatchObject({ cause: { code: '42501' } });

    const updated = await withDbAccessContext(ctx, () =>
      db.update(patchVersionHolds).set({ note: 'hijacked' })
        .where(eq(patchVersionHolds.partnerId, partnerB.id)).returning({ id: patchVersionHolds.id })
    );
    expect(updated).toHaveLength(0);
    const deleted = await withDbAccessContext(ctx, () =>
      db.delete(patchVersionHolds).where(eq(patchVersionHolds.partnerId, partnerB.id)).returning({ id: patchVersionHolds.id })
    );
    expect(deleted).toHaveLength(0);

    // Non-vacuous: partner A can write its own.
    const own = await withDbAccessContext(ctx, () =>
      db.insert(patchVersionHolds).values({
        partnerId: partnerA.id, source: 'winget', packageId: 'Own.Own', version: '1.0', origin: 'manual', reasonCode: 'manual',
      }).returning({ id: patchVersionHolds.id })
    );
    expect(own).toHaveLength(1);
    const bRows = await withSystemDbAccessContext(() =>
      db.select({ note: patchVersionHolds.note }).from(patchVersionHolds).where(eq(patchVersionHolds.partnerId, partnerB.id))
    );
    expect(bRows).toEqual([{ note: null }]);
  });

  runDb('a hold limited to one org is read and enforced for that org only', async () => {
    const { partnerA, orgA } = await seed();
    const sibling = await createOrganization({ partnerId: partnerA.id });
    await withSystemDbAccessContext(() => db.insert(patchVersionHolds).values({
      partnerId: partnerA.id, source: 'winget', packageId: 'Limited.App', version: '5.5', origin: 'auto', reasonCode: 'removes_app',
      expiresAt: new Date(Date.now() + DAY), limitedToOrgId: orgA.id,
    }));
    const seen = (orgId: string) => withDbAccessContext(orgCtx(orgId, partnerA.id), async () => ({
      rows: (await db.select({ version: patchVersionHolds.version }).from(patchVersionHolds).where(eq(patchVersionHolds.packageId, 'Limited.App'))).length,
      held: await callResolver(orgId, true, ['limited.app']),
    }));
    expect(await seen(orgA.id)).toEqual({ rows: 1, held: ['5.5:auto'] });
    expect(await seen(sibling.id)).toEqual({ rows: 0, held: [] });
    // Asked about its own org, a partner or system caller gets the same answer.
    expect(await withSystemDbAccessContext(() => callResolver(sibling.id, true, ['limited.app']))).toEqual([]);
    expect(await withSystemDbAccessContext(() => callResolver(orgA.id, true, ['limited.app']))).toEqual(['5.5:auto']);
    // Only an active automatic hold may be limited.
    for (const over of [{ origin: 'manual' as const, reasonCode: 'manual' as const }, { state: 'released' as const, releasedAt: new Date() }]) {
      await expect(withSystemDbAccessContext(() => db.insert(patchVersionHolds).values({
        partnerId: partnerA.id, source: 'winget', packageId: 'Bad.App', version: '1', origin: 'auto', reasonCode: 'removes_app', limitedToOrgId: orgA.id, ...over,
      }))).rejects.toMatchObject({ cause: { code: '23514' } });
    }
  });

  runDb('an org-scoped context reads its own partner holds and cannot insert, update or delete', async () => {
    const { partnerA, orgA } = await seed();
    const ctx = orgCtx(orgA.id, partnerA.id);

    const rows = await withDbAccessContext(ctx, () =>
      db.select({ partnerId: patchVersionHolds.partnerId }).from(patchVersionHolds)
    );
    expect(rows.length).toBe(5);
    expect(new Set(rows.map((r) => r.partnerId))).toEqual(new Set([partnerA.id]));

    await expect(
      withDbAccessContext(ctx, () =>
        db.insert(patchVersionHolds).values({
          partnerId: partnerA.id, source: 'winget', packageId: 'Forge.Forge', version: '1.0', origin: 'manual', reasonCode: 'manual',
        })
      )
    ).rejects.toMatchObject({ cause: { code: '42501' } });
    const updated = await withDbAccessContext(ctx, () =>
      db.update(patchVersionHolds).set({ note: 'hijacked' })
        .where(eq(patchVersionHolds.partnerId, partnerA.id)).returning({ id: patchVersionHolds.id })
    );
    expect(updated).toHaveLength(0);
    const deleted = await withDbAccessContext(ctx, () =>
      db.delete(patchVersionHolds).where(eq(patchVersionHolds.partnerId, partnerA.id)).returning({ id: patchVersionHolds.id })
    );
    expect(deleted).toHaveLength(0);

    const left = await withSystemDbAccessContext(() =>
      db.select({ id: patchVersionHolds.id }).from(patchVersionHolds).where(eq(patchVersionHolds.partnerId, partnerA.id))
    );
    expect(left).toHaveLength(5);
  });

  runDb('a context with no own partner (portal shape) reads no holds', async () => {
    const { orgA } = await seed();
    const rows = await withDbAccessContext(orgCtx(orgA.id, null), () =>
      db.select({ id: patchVersionHolds.id }).from(patchVersionHolds)
    );
    expect(rows).toHaveLength(0);
  });

  runDb('the ring switches default to true for a ring that does not set them', async () => {
    const { partnerA } = await seed();
    const [ring] = await withSystemDbAccessContext(() =>
      db.insert(patchPolicies).values({ partnerId: partnerA.id, kind: 'ring', name: 'switch-defaults' })
        .returning({ hold: patchPolicies.holdFailingVersions, restore: patchPolicies.restorePreviousOnMissing })
    );
    expect(ring).toEqual({ hold: true, restore: true });
  });

  runDb('a second row for the same key in another case is refused', async () => {
    const { partnerA } = await seed();
    await expect(
      withSystemDbAccessContext(() =>
        db.insert(patchVersionHolds).values({
          partnerId: partnerA.id, source: 'winget', packageId: 'ZOOM.ZOOM', version: '6.4.1', origin: 'manual', reasonCode: 'manual',
        })
      )
    ).rejects.toMatchObject({ cause: { code: '23505' } });
  });
});

describe('breeze_patch_held_versions (#14133)', () => {
  runDb('returns held, unexpired rows; automatic ones only when asked; never released or expired', async () => {
    const { orgA } = await seed();
    await withSystemDbAccessContext(async () => {
      expect(await callResolver(orgA.id, true)).toEqual(['6.4.1:manual', '6.4.2:auto']);
      expect(await callResolver(orgA.id, false)).toEqual(['6.4.1:manual']);
    });
  });

  runDb('returns nothing for an org the caller cannot access', async () => {
    const { partnerA, orgA, orgB } = await seed();
    // An org-scoped caller of org A asking about org B; a partner caller of A asking about B.
    expect(await withDbAccessContext(orgCtx(orgA.id, partnerA.id), () => callResolver(orgB.id, true))).toEqual([]);
    expect(await withDbAccessContext(partnerCtx(partnerA.id, [orgA.id]), () => callResolver(orgB.id, true))).toEqual([]);
    // Non-vacuous: org B does have a hold.
    expect(await withSystemDbAccessContext(() => callResolver(orgB.id, true))).toEqual(['9.9.9:manual']);
  });

  runDb('answers an org-scoped caller (the delivery shape) and leaves its scope as it was', async () => {
    const { partnerA, orgA } = await seed();
    const { versions, scopeAfter } = await withDbAccessContext(orgCtx(orgA.id, partnerA.id), async () => {
      const versions = await callResolver(orgA.id, true);
      const [row] = (await db.execute(sql`SELECT current_setting('breeze.scope', true) AS scope`)) as unknown as Array<{ scope: string }>;
      return { versions, scopeAfter: row?.scope };
    });
    expect(versions).toEqual(['6.4.1:manual', '6.4.2:auto']);
    expect(scopeAfter).toBe('organization');
  });

  // The function changes no tenant setting, so when its owner is NOT exempt from RLS (a database
  // owned by a role that is neither superuser nor BYPASSRLS) the table policies apply with the
  // caller's settings. Every real caller must still get its answer: an org-scoped session and the
  // agent's claim context (own-partner branch), a partner user (partner access), system scope.
  runDb('answers every real caller when its owner is subject to RLS', async () => {
    const { partnerA, orgA, orgB } = await seed();
    const sup = getTestDb();
    const fn = sql.raw('public.breeze_patch_held_versions(uuid, text, text[], boolean)');
    const [current] = (await sup.execute(sql`
      SELECT r.rolname AS owner FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
      WHERE p.proname = 'breeze_patch_held_versions'`)) as unknown as Array<{ owner: string }>;
    await sup.execute(sql.raw(`DO $do$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'breeze_holds_probe_owner') THEN
        CREATE ROLE breeze_holds_probe_owner NOLOGIN NOSUPERUSER NOBYPASSRLS;
      END IF; END $do$`));
    // The probe stands in for the migration owner, which owns every table the function reads
    // (patch_advisories since #14135, 2027-02-24-100300).
    await sup.execute(sql`GRANT SELECT ON public.organizations, public.patch_version_holds, public.patch_advisories TO breeze_holds_probe_owner`);
    await sup.execute(sql`ALTER FUNCTION ${fn} OWNER TO breeze_holds_probe_owner`);
    try {
      const [probe] = (await sup.execute(sql`
        SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'breeze_holds_probe_owner'`)) as unknown as Array<{ rolsuper: boolean; rolbypassrls: boolean }>;
      expect(probe).toEqual({ rolsuper: false, rolbypassrls: false });

      const expected = ['6.4.1:manual', '6.4.2:auto'];
      expect(await withDbAccessContext(orgCtx(orgA.id, partnerA.id), () => callResolver(orgA.id, true))).toEqual(expected);
      expect(await withDbAccessContext(partnerCtx(partnerA.id, [orgA.id]), () => callResolver(orgA.id, true))).toEqual(expected);
      expect(await withSystemDbAccessContext(() => callResolver(orgA.id, true))).toEqual(expected);
      // Still nothing for an org the caller cannot access.
      expect(await withDbAccessContext(orgCtx(orgA.id, partnerA.id), () => callResolver(orgB.id, true))).toEqual([]);
    } finally {
      await sup.execute(sql`ALTER FUNCTION ${fn} OWNER TO ${sql.raw(`"${current!.owner.replace(/"/g, '""')}"`)}`);
    }
  });

  runDb('matches package ids case-insensitively and ignores packages not asked about', async () => {
    const { orgA } = await seed();
    await withSystemDbAccessContext(async () => {
      expect(await callResolver(orgA.id, true, ['ZOOM.zoom'])).toEqual(['6.4.1:manual', '6.4.2:auto']);
      expect(await callResolver(orgA.id, true, ['Other.Pkg'])).toEqual([]);
    });
  });

  runDb('loadHeldVersions maps the rows and findHeld matches a version exactly after trimming', async () => {
    const { partnerA, orgA } = await seed();
    const index = await withDbAccessContext(orgCtx(orgA.id, partnerA.id), () =>
      loadHeldVersions(orgA.id, [{ provider: 'winget', packageId: 'zoom.zoom' }, { provider: 'winget', packageId: '7zip.7zip' }])
    );
    const zoom = { provider: 'winget' as const, packageId: 'Zoom.Zoom' };
    expect(findHeld(index, zoom, ' 6.4.1 ')).toMatchObject({ origin: 'partner_manual', reasonCode: 'manual', expiresAt: null });
    expect(findHeld(index, zoom, '6.4.2')).toMatchObject({ origin: 'partner_auto', reasonCode: 'removes_app' });
    expect(findHeld(index, zoom, '6.4.2')?.expiresAt).toBeInstanceOf(Date);
    expect(findHeld(index, zoom, '6.4')).toBeNull();
    expect(findHeld(index, zoom, null)).toBeNull();
    expect(findHeld(index, { provider: 'winget', packageId: '7zip.7zip' }, '24.09')).not.toBeNull();

    const manualOnly = await withDbAccessContext(orgCtx(orgA.id, partnerA.id), () =>
      loadHeldVersions(orgA.id, [zoom], { includeAutomatic: false })
    );
    expect(findHeld(manualOnly, zoom, '6.4.2')).toBeNull();
    expect(findHeld(manualOnly, zoom, '6.4.1')).not.toBeNull();
  });
});
