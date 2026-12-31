/**
 * #14135 (W4a Task 1): patch_advisories RLS and the advisory branch of breeze_patch_held_versions
 * (migration 2027-02-24-100300-patch-advisories.sql).
 *
 * Runs as the unprivileged `breeze_app` role under vitest.integration.config.ts, so RLS is enforced.
 * Proves against real Postgres:
 *   - a tenant context reads `active` and `withdrawn` advisories, never `candidate` or `expired`;
 *   - a tenant context cannot insert, update or delete an advisory; system scope can;
 *   - the resolver returns an active, unexpired advisory as origin `advisory` with the severity as
 *     its reason, and not a candidate, not an expired or withdrawn one, not one the org's partner
 *     released (case-insensitively), and nothing when automatic holds are not asked for;
 *   - a partner's release suppresses the advisory for that partner only;
 *   - the resolver still answers every real caller when its owner is subject to RLS, and changes no
 *     tenant setting.
 *
 * Fixtures are re-seeded per test: setup.ts TRUNCATEs between tests.
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { buildDbAccessContext } from '../../middleware/auth';
import { patchAdvisories, patchVersionHolds } from '../../db/schema';
import { createOrganization, createPartner } from './db-utils';
import { getTestDb } from './setup';
import { findHeld, loadHeldVersions } from '../../services/patchHolds/resolver';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const DAY = 24 * 60 * 60 * 1000;

function orgCtx(orgId: string, partnerId: string | null): DbAccessContext {
  return buildDbAccessContext({ scope: 'organization', orgId, accessibleOrgIds: [orgId], partnerId, userId: null });
}

function partnerCtx(partnerId: string, orgIds: string[]): DbAccessContext {
  return buildDbAccessContext({ scope: 'partner', orgId: null, accessibleOrgIds: orgIds, partnerId, userId: null });
}

type AdvisorySeed = {
  version: string;
  state: 'candidate' | 'active' | 'withdrawn' | 'expired';
  severity?: 'removes_app' | 'fails_to_install';
  expiresInDays?: number;
  packageId?: string;
};

async function seedAdvisories(rows: AdvisorySeed[]) {
  await withSystemDbAccessContext(() =>
    db.insert(patchAdvisories).values(rows.map((r) => ({
      origin: 'instance' as const,
      source: 'winget' as const,
      packageId: r.packageId ?? 'Zoom.Zoom',
      version: r.version,
      severity: r.severity ?? 'removes_app',
      state: r.state,
      activatedAt: r.state === 'active' ? new Date() : null,
      withdrawnAt: r.state === 'withdrawn' ? new Date() : null,
      withdrawalReason: r.state === 'withdrawn' ? 'false positive' : null,
      expiresAt: new Date(Date.now() + (r.expiresInDays ?? 30) * DAY),
    })))
  );
}

async function seed() {
  const partnerA = await createPartner();
  const partnerB = await createPartner();
  const orgA = await createOrganization({ partnerId: partnerA.id });
  const orgB = await createOrganization({ partnerId: partnerB.id });
  await seedAdvisories([
    { version: '6.5.0', state: 'active', severity: 'removes_app' },
    { version: '6.5.1', state: 'active', severity: 'fails_to_install' },
    { version: '6.5.2', state: 'candidate' },
    { version: '6.5.3', state: 'withdrawn' },
    { version: '6.5.4', state: 'expired' },
    // `active` but past its expiry (the aggregator has not flipped it yet).
    { version: '6.5.5', state: 'active', expiresInDays: -1 },
    // Released by partner A below (in another case).
    { version: '6.5.6', state: 'active' },
  ]);
  await withSystemDbAccessContext(() =>
    db.insert(patchVersionHolds).values({
      partnerId: partnerA.id, source: 'winget', packageId: 'ZOOM.zoom', version: '6.5.6', origin: 'manual',
      reasonCode: 'manual', state: 'released', releasedAt: new Date(),
    })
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
  return (rows as unknown as Array<{ version: string; origin: string; reason_code: string }>)
    .map((r) => `${r.version}:${r.origin}:${r.reason_code}`);
}

describe('patch_advisories RLS (#14135)', () => {
  runDb('a tenant context reads active and withdrawn rows only; system scope reads all', async () => {
    const { partnerA, orgA } = await seed();
    for (const ctx of [orgCtx(orgA.id, partnerA.id), partnerCtx(partnerA.id, [orgA.id]), orgCtx(orgA.id, null)]) {
      const rows = await withDbAccessContext(ctx, () =>
        db.select({ version: patchAdvisories.version, state: patchAdvisories.state }).from(patchAdvisories)
      );
      expect(new Set(rows.map((r) => r.state))).toEqual(new Set(['active', 'withdrawn']));
      expect(rows.map((r) => r.version).sort()).toEqual(['6.5.0', '6.5.1', '6.5.3', '6.5.5', '6.5.6']);
    }
    const all = await withSystemDbAccessContext(() => db.select({ id: patchAdvisories.id }).from(patchAdvisories));
    expect(all).toHaveLength(7);
  });

  runDb('a tenant context cannot insert, update or delete an advisory', async () => {
    const { partnerA, orgA } = await seed();
    for (const ctx of [orgCtx(orgA.id, partnerA.id), partnerCtx(partnerA.id, [orgA.id])]) {
      await expect(
        withDbAccessContext(ctx, () =>
          db.insert(patchAdvisories).values({
            origin: 'instance', source: 'winget', packageId: 'Forge.Forge', version: '1.0', severity: 'removes_app',
            state: 'active', activatedAt: new Date(), expiresAt: new Date(Date.now() + DAY),
          })
        )
      ).rejects.toMatchObject({ cause: { code: '42501' } });

      const updated = await withDbAccessContext(ctx, () =>
        db.update(patchAdvisories).set({ state: 'withdrawn', withdrawnAt: new Date(), withdrawalReason: 'x' })
          .where(eq(patchAdvisories.version, '6.5.0')).returning({ id: patchAdvisories.id })
      );
      expect(updated).toHaveLength(0);
      const promoted = await withDbAccessContext(ctx, () =>
        db.update(patchAdvisories).set({ state: 'active', activatedAt: new Date() })
          .where(eq(patchAdvisories.version, '6.5.2')).returning({ id: patchAdvisories.id })
      );
      expect(promoted).toHaveLength(0);
      const deleted = await withDbAccessContext(ctx, () =>
        db.delete(patchAdvisories).where(eq(patchAdvisories.version, '6.5.0')).returning({ id: patchAdvisories.id })
      );
      expect(deleted).toHaveLength(0);
    }

    const rows = await withSystemDbAccessContext(() =>
      db.select({ version: patchAdvisories.version, state: patchAdvisories.state }).from(patchAdvisories)
        .where(sql`${patchAdvisories.version} IN ('6.5.0', '6.5.2')`).orderBy(patchAdvisories.version)
    );
    expect(rows).toEqual([{ version: '6.5.0', state: 'active' }, { version: '6.5.2', state: 'candidate' }]);

    // Non-vacuous: system scope writes.
    const written = await withSystemDbAccessContext(() =>
      db.update(patchAdvisories).set({ state: 'active', activatedAt: new Date() })
        .where(eq(patchAdvisories.version, '6.5.2')).returning({ id: patchAdvisories.id })
    );
    expect(written).toHaveLength(1);
  });

  runDb('a second advisory for the same key in another case is refused', async () => {
    await seed();
    await expect(
      withSystemDbAccessContext(() =>
        db.insert(patchAdvisories).values({
          origin: 'instance', source: 'winget', packageId: 'ZOOM.ZOOM', version: '6.5.0', severity: 'removes_app',
          expiresAt: new Date(Date.now() + DAY),
        })
      )
    ).rejects.toMatchObject({ cause: { code: '23505' } });
  });
});

describe('breeze_patch_held_versions, advisory branch (#14135)', () => {
  runDb('returns active, unexpired advisories as origin advisory; nothing when automatic holds are off', async () => {
    const { orgA, orgB } = await seed();
    await withSystemDbAccessContext(async () => {
      // Partner A released 6.5.6; partner B did not.
      expect(await callResolver(orgA.id, true)).toEqual(['6.5.0:advisory:removes_app', '6.5.1:advisory:fails_to_install']);
      expect(await callResolver(orgB.id, true)).toEqual([
        '6.5.0:advisory:removes_app', '6.5.1:advisory:fails_to_install', '6.5.6:advisory:removes_app',
      ]);
      expect(await callResolver(orgA.id, false)).toEqual([]);
      expect(await callResolver(orgB.id, false)).toEqual([]);
    });
  });

  runDb('matches package ids case-insensitively and returns partner holds alongside advisories', async () => {
    const { partnerA, orgA } = await seed();
    await withSystemDbAccessContext(() =>
      db.insert(patchVersionHolds).values({
        partnerId: partnerA.id, source: 'winget', packageId: 'Zoom.Zoom', version: '6.4.1', origin: 'manual', reasonCode: 'manual',
      })
    );
    await withSystemDbAccessContext(async () => {
      expect(await callResolver(orgA.id, true, ['ZOOM.zoom'])).toEqual([
        '6.4.1:manual:manual', '6.5.0:advisory:removes_app', '6.5.1:advisory:fails_to_install',
      ]);
      expect(await callResolver(orgA.id, false, ['ZOOM.zoom'])).toEqual(['6.4.1:manual:manual']);
      expect(await callResolver(orgA.id, true, ['Other.Pkg'])).toEqual([]);
    });
  });

  runDb('returns nothing for an org the caller cannot access', async () => {
    const { partnerA, orgA, orgB } = await seed();
    expect(await withDbAccessContext(orgCtx(orgA.id, partnerA.id), () => callResolver(orgB.id, true))).toEqual([]);
    expect(await withDbAccessContext(partnerCtx(partnerA.id, [orgA.id]), () => callResolver(orgB.id, true))).toEqual([]);
    expect(await withSystemDbAccessContext(() => callResolver(orgB.id, true))).toHaveLength(3);
  });

  runDb('answers the agent claim context (org scope, no partner axis) and leaves its scope as it was', async () => {
    const { partnerA, orgA } = await seed();
    const agentCtx: DbAccessContext = {
      scope: 'organization', orgId: orgA.id, accessibleOrgIds: [orgA.id], accessiblePartnerIds: [], currentPartnerId: partnerA.id,
    };
    const { versions, scopeAfter, orgAfter } = await withDbAccessContext(agentCtx, async () => {
      const versions = await callResolver(orgA.id, true);
      const [row] = (await db.execute(sql`
        SELECT current_setting('breeze.scope', true) AS scope, current_setting('breeze.org_id', true) AS org`)) as unknown as Array<{ scope: string; org: string }>;
      return { versions, scopeAfter: row?.scope, orgAfter: row?.org };
    });
    expect(versions).toEqual(['6.5.0:advisory:removes_app', '6.5.1:advisory:fails_to_install']);
    expect(scopeAfter).toBe('organization');
    expect(orgAfter).toBe(orgA.id);
  });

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
    await sup.execute(sql`GRANT SELECT ON public.organizations, public.patch_version_holds, public.patch_advisories TO breeze_holds_probe_owner`);
    await sup.execute(sql`ALTER FUNCTION ${fn} OWNER TO breeze_holds_probe_owner`);
    try {
      const [probe] = (await sup.execute(sql`
        SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'breeze_holds_probe_owner'`)) as unknown as Array<{ rolsuper: boolean; rolbypassrls: boolean }>;
      expect(probe).toEqual({ rolsuper: false, rolbypassrls: false });

      // Partner A's release is visible to each of these callers, so 6.5.6 stays suppressed.
      const expected = ['6.5.0:advisory:removes_app', '6.5.1:advisory:fails_to_install'];
      expect(await withDbAccessContext(orgCtx(orgA.id, partnerA.id), () => callResolver(orgA.id, true))).toEqual(expected);
      expect(await withDbAccessContext(partnerCtx(partnerA.id, [orgA.id]), () => callResolver(orgA.id, true))).toEqual(expected);
      expect(await withSystemDbAccessContext(() => callResolver(orgA.id, true))).toEqual(expected);
      expect(await withDbAccessContext(orgCtx(orgA.id, partnerA.id), () => callResolver(orgB.id, true))).toEqual([]);
    } finally {
      await sup.execute(sql`ALTER FUNCTION ${fn} OWNER TO ${sql.raw(`"${current!.owner.replace(/"/g, '""')}"`)}`);
    }
  });

  runDb('loadHeldVersions maps an advisory and findHeld matches its version case-insensitively', async () => {
    const { partnerA, orgA } = await seed();
    const zoom = { provider: 'winget' as const, packageId: 'Zoom.Zoom' };
    const index = await withDbAccessContext(orgCtx(orgA.id, partnerA.id), () => loadHeldVersions(orgA.id, [zoom]));
    expect(findHeld(index, zoom, ' 6.5.0 ')).toMatchObject({ origin: 'advisory', reasonCode: 'removes_app' });
    expect(findHeld(index, zoom, '6.5.0')?.expiresAt).toBeInstanceOf(Date);
    expect(findHeld(index, zoom, '6.5.2')).toBeNull();
    expect(findHeld(index, zoom, '6.5.6')).toBeNull();

    const manualOnly = await withDbAccessContext(orgCtx(orgA.id, partnerA.id), () =>
      loadHeldVersions(orgA.id, [zoom], { includeAutomatic: false })
    );
    expect(findHeld(manualOnly, zoom, '6.5.0')).toBeNull();
  });
});
