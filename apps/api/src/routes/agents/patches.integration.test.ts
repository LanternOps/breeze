/**
 * Integration test — patch ingest status transitions against real Postgres.
 *
 * The pending-preservation guard in `upsertInstalledPatches` (#2725) is a raw
 * SQL CASE inside a Drizzle `onConflictDoUpdate`. The mocked unit suite
 * (`patches.test.ts`) can only assert the shape of the generated SQL object —
 * it cannot prove the CASE branches point the right way, that the untyped
 * `'installed'`/`'pending'` literals resolve against the real
 * `device_patch_status` enum, or that the sweep→installed self-heal sequence
 * works across the two real endpoints. This suite drives the actual
 * `patchesRoutes` handlers against the test DB, in the org-scoped contexts the
 * routes open for themselves (#13958).
 */
import { getTestDb } from '../../__tests__/integration/setup';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import { and, eq, like, ne, sql } from 'drizzle-orm';
import { PostgresJsSession } from 'drizzle-orm/postgres-js/session';
import { db, withSystemDbAccessContext } from '../../db';
import { devices, patches, devicePatches } from '../../db/schema';
import { setupTestEnvironment } from '../../__tests__/integration/db-utils';
import { patchesRoutes } from './patches';

const runDb = it.runIf(!!process.env.DATABASE_URL);

async function insertDevice(orgId: string, siteId: string): Promise<{ id: string; agentId: string }> {
  const agentId = `agent-patches-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return withSystemDbAccessContext(async () => {
    const [row] = await db
      .insert(devices)
      .values({
        orgId,
        siteId,
        agentId,
        hostname: `patches-${agentId}`,
        osType: 'windows',
        osVersion: '11',
        architecture: 'x86_64',
        agentVersion: '0.0.0-test',
        status: 'online',
        enrolledAt: new Date(),
      })
      .returning({ id: devices.id });
    if (!row) throw new Error('insertDevice: no row');
    return { id: row.id, agentId };
  });
}

function mountRoutes(orgId: string, agentId: string) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('agent', { orgId, agentId, partnerId: null, role: 'agent' } as never);
    await next();
  });
  app.route('/agents', patchesRoutes);
  return app;
}

async function putJson(app: Hono, path: string, body: unknown) {
  return app.request(path, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function getPatchRow(externalId: string) {
  return withSystemDbAccessContext(async () => {
    const [row] = await db.select().from(patches).where(eq(patches.externalId, externalId));
    return row ?? null;
  });
}

async function getDevicePatchRow(deviceId: string, externalId: string) {
  return withSystemDbAccessContext(async () => {
    const [row] = await db
      .select({
        status: devicePatches.status,
        installedAt: devicePatches.installedAt,
        installedVersion: devicePatches.installedVersion,
        availableVersion: devicePatches.availableVersion,
        scope: devicePatches.scope,
        reportedDescription: devicePatches.reportedDescription,
        reportedRequiresReboot: devicePatches.reportedRequiresReboot,
        reportedTitle: devicePatches.reportedTitle,
        reportedVendor: devicePatches.reportedVendor,
        reportedPackageId: devicePatches.reportedPackageId,
      })
      .from(devicePatches)
      .innerJoin(patches, eq(devicePatches.patchId, patches.id))
      .where(and(eq(devicePatches.deviceId, deviceId), eq(patches.externalId, externalId)));
    return row ?? null;
  });
}

describe('patch ingest — installed inventory must not erase pending rows (real Postgres, #2725)', () => {
  runDb('preserves a pending row through an installed submit, then heals it via the sweep', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const dev = await insertDevice(env.organization.id, env.site.id);
    const app = mountRoutes(env.organization.id, dev.agentId);
    // Unique per run: (source, externalId) is globally unique in `patches` and
    // cleanup between runs is not guaranteed.
    const externalId = `itest.winget.git-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const pkg = { name: 'Git', source: 'third_party', externalId, packageId: externalId };

    // 1. Pending scan reports an available upgrade.
    const pendingRes = await putJson(app, `/agents/${dev.agentId}/patches/pending`, {
      source: 'third_party',
      patches: [{ ...pkg, version: '2.55.0.3' }],
    });
    expect(pendingRes.status).toBe(200);
    expect((await getDevicePatchRow(dev.id, externalId))?.status).toBe('pending');

    // 2. The paired installed inventory reports the same package at its
    //    currently-installed (older) version. Pre-#2725 this flipped the row
    //    to 'installed'; it must stay pending, with installedVersion updated
    //    and installedAt untouched.
    const installedRes = await putJson(app, `/agents/${dev.agentId}/patches/installed`, {
      installed: [{ ...pkg, version: '2.51.0.2', installedAt: '2026-01-05T00:00:00Z' }],
    });
    expect(installedRes.status).toBe(200);
    const afterInstalled = await getDevicePatchRow(dev.id, externalId);
    expect(afterInstalled?.status).toBe('pending');
    expect(afterInstalled?.installedVersion).toBe('2.51.0.2');
    expect(afterInstalled?.installedAt).toBeNull();

    // 3. The upgrade completes: the next pending scan no longer reports the
    //    package, so the source-scoped sweep tombstones the row...
    const sweepRes = await putJson(app, `/agents/${dev.agentId}/patches/pending`, {
      source: 'third_party',
      patches: [],
    });
    expect(sweepRes.status).toBe(200);
    expect((await getDevicePatchRow(dev.id, externalId))?.status).toBe('missing');

    // 4. ...and the paired installed submit flips it to 'installed' — proving
    //    the CASE guard preserves ONLY 'pending', not every non-installed state.
    const healRes = await putJson(app, `/agents/${dev.agentId}/patches/installed`, {
      installed: [{ ...pkg, version: '2.55.0.3', installedAt: '2026-01-06T00:00:00Z' }],
    });
    expect(healRes.status).toBe(200);
    const healed = await getDevicePatchRow(dev.id, externalId);
    expect(healed?.status).toBe('installed');
    expect(healed?.installedVersion).toBe('2.55.0.3');
    expect(healed?.installedAt).not.toBeNull();
  });
});

describe('patch ingest — a report without installedAt keeps the stored date (real Postgres, #9723)', () => {
  runDb('stores a reported date, keeps it through a dateless re-scan of the same version, moves it on a newer date, and clears it on a dateless new version', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const dev = await insertDevice(env.organization.id, env.site.id);
    const app = mountRoutes(env.organization.id, dev.agentId);
    const externalId = `itest.winget.installed-at-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const pkg = { name: 'Installed At Probe', source: 'third_party', externalId, packageId: externalId, version: '1.0' };
    const installedPath = `/agents/${dev.agentId}/patches/installed`;

    // 1. An agent that knows the install date reports it.
    const first = await putJson(app, installedPath, {
      installed: [{ ...pkg, installedAt: '2026-01-05T10:20:30Z' }],
    });
    expect(first.status).toBe(200);
    const stored = await getDevicePatchRow(dev.id, externalId);
    expect(stored?.status).toBe('installed');
    expect(stored?.installedAt?.toISOString()).toBe('2026-01-05T10:20:30.000Z');

    // 2. The next scan omits the field (an older agent, or a provider with no
    //    date for this package). Pre-#9723 this wrote NULL over the date.
    const dateless = await putJson(app, installedPath, { installed: [pkg] });
    expect(dateless.status).toBe(200);
    expect((await getDevicePatchRow(dev.id, externalId))?.installedAt?.toISOString()).toBe('2026-01-05T10:20:30.000Z');

    // 3. A newer reported date (a reinstall) still replaces the stored one.
    const reinstall = await putJson(app, installedPath, {
      installed: [{ ...pkg, version: '1.1', installedAt: '2026-02-01T08:00:00Z' }],
    });
    expect(reinstall.status).toBe(200);
    expect((await getDevicePatchRow(dev.id, externalId))?.installedAt?.toISOString()).toBe('2026-02-01T08:00:00.000Z');

    // 4. An upgrade reported without a date: the stored date was for 1.1, so
    //    the row reads unknown rather than claiming 1.2 was installed then.
    const upgrade = await putJson(app, installedPath, {
      installed: [{ ...pkg, version: '1.2' }],
    });
    expect(upgrade.status).toBe(200);
    const upgraded = await getDevicePatchRow(dev.id, externalId);
    expect(upgraded?.installedVersion).toBe('1.2');
    expect(upgraded?.installedAt).toBeNull();

    // 5. A dateless report with no version at all keeps a NULL-version row's
    //    date (IS NOT DISTINCT FROM treats NULL = NULL).
    const dated = await putJson(app, installedPath, {
      installed: [{ name: pkg.name, source: pkg.source, externalId, packageId: externalId, installedAt: '2026-03-01T00:00:00Z' }],
    });
    expect(dated.status).toBe(200);
    const versionless = await putJson(app, installedPath, {
      installed: [{ name: pkg.name, source: pkg.source, externalId, packageId: externalId }],
    });
    expect(versionless.status).toBe(200);
    const kept = await getDevicePatchRow(dev.id, externalId);
    expect(kept?.installedVersion).toBeNull();
    expect(kept?.installedAt?.toISOString()).toBe('2026-03-01T00:00:00.000Z');
  });
});

/**
 * `patches` is a GLOBAL, un-tenanted catalog table deduped on
 * `(source, external_id)`: every device that reports a colliding key writes the
 * SAME row, and every tenant's UI, `patch_approvals` and patch jobs read it.
 * The conflict-update classification (identity columns fill-only, operational
 * columns refresh) is expressed as raw `COALESCE`/`CASE` fragments inside
 * Drizzle's `onConflictDoUpdate`, which the mocked unit suite can only inspect
 * as an object shape. These cases drive the real endpoints against Postgres so
 * the fragments are proven to point the right way.
 */
describe('patch ingest — shared catalog metadata must not be clobbered (real Postgres)', () => {
  runDb('keeps identity columns from the first report while operational columns keep refreshing', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const first = await insertDevice(env.organization.id, env.site.id);
    const second = await insertDevice(env.organization.id, env.site.id);
    const externalId = `itest.clobber.${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    const firstRes = await putJson(
      mountRoutes(env.organization.id, first.agentId),
      `/agents/${first.agentId}/patches/pending`,
      {
        source: 'third_party',
        patches: [{
          name: 'Mozilla Firefox',
          source: 'third_party',
          externalId,
          packageId: 'Mozilla.Firefox',
          vendor: 'Mozilla',
          version: '121.0',
          severity: 'critical',
          category: 'security',
          requiresRestart: true,
          description: 'Original vendor description',
        }],
      },
    );
    expect(firstRes.status).toBe(200);

    // A second device reports the same (source, externalId) with entirely
    // different metadata — the shape that used to rewrite the shared row.
    const secondRes = await putJson(
      mountRoutes(env.organization.id, second.agentId),
      `/agents/${second.agentId}/patches/pending`,
      {
        source: 'third_party',
        patches: [{
          name: 'Totally Different Product',
          source: 'third_party',
          externalId,
          packageId: 'Attacker.Package',
          vendor: 'Someone Else',
          version: '122.0',
          severity: 'low',
          category: 'application',
          requiresRestart: false,
          description: 'Rewritten description',
        }],
      },
    );
    expect(secondRes.status).toBe(200);

    const row = await getPatchRow(externalId);
    // Identity: the shared row keeps only the first report's title as its
    // label. Vendor, package id and version are per device and never land on
    // it, and the second report moves nothing.
    expect(row?.title).toBe('Mozilla Firefox');
    expect(row?.packageId).toBeNull();
    expect(row?.vendor).toBeNull();
    expect(row?.version).toBeNull();
    // The first device names the curated `Mozilla.Firefox` package, but the
    // curated entry is looked up by the row's key, which no catalog entry
    // matches: neither device's package id classifies the row, and neither
    // agent's reported severity/category originates one.
    expect(row?.curatedCatalogId).toBeNull();
    expect(row?.severity).toBe('unknown');
    expect(row?.category).toBeNull();
    // Each device keeps its own identity.
    const firstIdentity = await getDevicePatchRow(first.id, externalId);
    const secondIdentity = await getDevicePatchRow(second.id, externalId);
    expect(firstIdentity).toMatchObject({ reportedTitle: 'Mozilla Firefox', reportedVendor: 'Mozilla', reportedPackageId: 'Mozilla.Firefox' });
    expect(secondIdentity?.reportedTitle).toBe('Totally Different Product');
    expect(secondIdentity?.reportedPackageId).not.toBe('Mozilla.Firefox');
    expect(secondIdentity?.reportedVendor).not.toBe('Mozilla');
    // Description and reboot flag are per device: neither report lands on
    // the shared row, and each device keeps its own.
    expect(row?.requiresReboot).toBe(false);
    expect(row?.description).toBeNull();
    const firstRow = await getDevicePatchRow(first.id, externalId);
    const secondRow = await getDevicePatchRow(second.id, externalId);
    expect(firstRow?.reportedDescription).toBe('Original vendor description');
    expect(firstRow?.reportedRequiresReboot).toBe(true);
    expect(secondRow?.reportedDescription).toBe('Rewritten description');
    expect(secondRow?.reportedRequiresReboot).toBe(false);
    // The per-device observed available version DOES advance — it lives on the
    // tenant-scoped device_patches row, one value per device.
    expect((await getDevicePatchRow(first.id, externalId))?.availableVersion).toBe('121.0');
    expect((await getDevicePatchRow(second.id, externalId))?.availableVersion).toBe('122.0');
  });

  runDb('never lets an agent report originate or move classification on an uncurated row', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const first = await insertDevice(env.organization.id, env.site.id);
    const second = await insertDevice(env.organization.id, env.site.id);
    // Deliberately NOT a seeded third-party catalog package, and a source the
    // catalog lookup skips entirely (`enrichFromCatalog` only ever queries the
    // catalog for `source === 'third_party'`) — this row has no trusted
    // classification source at all, so it must stay 'unknown'/NULL forever,
    // no matter what either device claims.
    const externalId = `itest.uncurated.${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    const firstRes = await putJson(
      mountRoutes(env.organization.id, first.agentId),
      `/agents/${first.agentId}/patches/pending`,
      {
        source: 'microsoft',
        patches: [{
          name: 'Uncurated Update',
          source: 'microsoft',
          externalId,
          packageId: `KB${externalId}`,
          version: '1.0',
          // A wrong first report claiming maximum
          // severity — this must NOT land on the shared row.
          severity: 'critical',
          category: 'security',
        }],
      },
    );
    expect(firstRes.status).toBe(200);

    const afterFirst = await getPatchRow(externalId);
    expect(afterFirst?.severity).toBe('unknown');
    expect(afterFirst?.category).toBeNull();

    // A second device reports the SAME row with a different (also untrusted)
    // classification — still must not move it.
    const secondRes = await putJson(
      mountRoutes(env.organization.id, second.agentId),
      `/agents/${second.agentId}/patches/pending`,
      {
        source: 'microsoft',
        patches: [{
          name: 'Uncurated Update',
          source: 'microsoft',
          externalId,
          packageId: `KB${externalId}`,
          version: '1.1',
          severity: 'low',
          category: 'application',
        }],
      },
    );
    expect(secondRes.status).toBe(200);

    const afterSecond = await getPatchRow(externalId);
    expect(afterSecond?.severity).toBe('unknown');
    expect(afterSecond?.category).toBeNull();
  });

  runDb('does not blank operational columns when a later scan simply omits them', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const dev = await insertDevice(env.organization.id, env.site.id);
    const app = mountRoutes(env.organization.id, dev.agentId);
    const externalId = `itest.nulldown.${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    // Deliberately a package the curated third-party catalog does NOT know, so
    // this case isolates the null-downgrade guard from catalog enrichment
    // (which legitimately overwrites title/vendor/category on a hit).
    const packageId = 'AcmeCorp.InternalTool';
    await putJson(app, `/agents/${dev.agentId}/patches/pending`, {
      source: 'third_party',
      patches: [{
        name: 'Acme Internal Tool', source: 'third_party', externalId, packageId,
        version: '2.55.0', severity: 'critical', category: 'security',
        requiresRestart: true, description: 'Security fix',
      }],
    });

    // A sparser rescan: no description, no category, no reboot flag, and the
    // agent's "I couldn't classify this" severity of 'unknown'.
    const res = await putJson(app, `/agents/${dev.agentId}/patches/pending`, {
      source: 'third_party',
      patches: [{ name: 'Acme Internal Tool', source: 'third_party', externalId, packageId, version: '2.55.1', severity: 'unknown' }],
    });
    expect(res.status).toBe(200);

    const row = await getPatchRow(externalId);
    // Description and reboot flag live on the device's row; the sparser scan
    // keeps what the first one reported.
    const deviceRow = await getDevicePatchRow(dev.id, externalId);
    expect(deviceRow?.reportedDescription).toBe('Security fix');
    expect(deviceRow?.reportedRequiresReboot).toBe(true);
    expect(row?.description).toBeNull();
    // `AcmeCorp.InternalTool` has no catalog entry, so classification is
    // never set from either scan's agent-reported severity/category — it
    // stays neutral regardless of what the agent claims or how many scans run.
    expect(row?.category).toBeNull();
    expect(row?.requiresReboot).toBe(false);
    expect(row?.severity).toBe('unknown');
    // The version is per device: the shared row never carries it.
    expect(row?.version).toBeNull();
    // The one thing the sparser scan did report still lands — on the
    // device-scoped column that legitimately advances between scans.
    expect((await getDevicePatchRow(dev.id, externalId))?.availableVersion).toBe('2.55.1');
  });

  runDb('a later scan fills the device row\'s identity, never the shared row\'s', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const dev = await insertDevice(env.organization.id, env.site.id);
    const app = mountRoutes(env.organization.id, dev.agentId);
    const externalId = `itest.fill.${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    await putJson(app, `/agents/${dev.agentId}/patches/pending`, {
      source: 'microsoft',
      patches: [{ name: 'Cumulative Update', source: 'microsoft', externalId }],
    });
    expect((await getPatchRow(externalId))?.packageId).toBeNull();

    await putJson(app, `/agents/${dev.agentId}/patches/pending`, {
      source: 'microsoft',
      patches: [{
        name: 'Cumulative Update', source: 'microsoft', externalId,
        packageId: 'KB5034441', vendor: 'Microsoft', version: '10.0.1',
      }],
    });

    const row = await getPatchRow(externalId);
    expect(row?.packageId).toBeNull();
    expect(row?.vendor).toBeNull();
    expect(row?.version).toBeNull();
    const deviceRow = await getDevicePatchRow(dev.id, externalId);
    expect(deviceRow).toMatchObject({ reportedPackageId: 'KB5034441', reportedVendor: 'Microsoft', availableVersion: '10.0.1' });
  });

  runDb('installed inventory cannot drag the shared row back to the installed version', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const dev = await insertDevice(env.organization.id, env.site.id);
    const app = mountRoutes(env.organization.id, dev.agentId);
    const externalId = `itest.installed.${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    await putJson(app, `/agents/${dev.agentId}/patches/pending`, {
      source: 'third_party',
      patches: [{ name: 'Git', source: 'third_party', externalId, packageId: 'Git.Git', version: '2.55.0.3', vendor: 'Git' }],
    });

    // The paired installed submit carries the *installed* version and no catalog
    // enrichment at all — it is the lowest-authority writer on this row.
    const res = await putJson(app, `/agents/${dev.agentId}/patches/installed`, {
      installed: [{
        name: 'Something Else', source: 'third_party', externalId,
        packageId: 'Other.Package', vendor: 'Other', version: '2.51.0.2',
        category: 'application', installedAt: '2026-01-05T00:00:00Z',
      }],
    });
    expect(res.status).toBe(200);

    const row = await getPatchRow(externalId);
    expect(row?.version).toBeNull();
    expect(row?.title).toBe('Git');
    expect(row?.packageId).toBeNull();
    // The pending row keeps the identity its pending scan reported.
    const deviceRow = await getDevicePatchRow(dev.id, externalId);
    expect(deviceRow).toMatchObject({ reportedTitle: 'Git', availableVersion: '2.55.0.3' });
    // The per-device observation is tenant-scoped and still records what is
    // actually installed on this box.
    expect((await getDevicePatchRow(dev.id, externalId))?.installedVersion).toBe('2.51.0.2');
  });

  runDb('refuses a malformed row, still ingests the rest, and skips the sweep that cycle', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const dev = await insertDevice(env.organization.id, env.site.id);
    const app = mountRoutes(env.organization.id, dev.agentId);
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const keptId = `itest.kept.${stamp}`;
    const freshId = `itest.fresh.${stamp}`;

    await putJson(app, `/agents/${dev.agentId}/patches/pending`, {
      source: 'third_party',
      patches: [{ name: 'Kept', source: 'third_party', externalId: keptId, packageId: 'Kept.Pkg' }],
    });
    expect((await getDevicePatchRow(dev.id, keptId))?.status).toBe('pending');

    const res = await putJson(app, `/agents/${dev.agentId}/patches/pending`, {
      source: 'third_party',
      patches: [
        { name: 'Fresh', source: 'third_party', externalId: freshId, packageId: 'Fresh.Pkg' },
        // An option-like local segment behind a provider prefix: the agent
        // splits on ':' and would install `--all`.
        { name: 'Malformed', source: 'third_party', externalId: `itest.bad.${stamp}`, packageId: 'winget:--all' },
      ],
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, pending: 1, rejected: 1, deferred: 0 });

    // The good row landed...
    expect((await getDevicePatchRow(dev.id, freshId))?.status).toBe('pending');
    // ...and the sweep was skipped, so the earlier row was not tombstoned by a
    // scan we know to be incomplete.
    expect((await getDevicePatchRow(dev.id, keptId))?.status).toBe('pending');
  });

  runDb('combined scan: a refused INSTALLED row also suppresses the full sweep', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const dev = await insertDevice(env.organization.id, env.site.id);
    const app = mountRoutes(env.organization.id, dev.agentId);
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const installedId = `itest.combined.installed.${stamp}`;

    // Establish a genuinely-installed row via the combined endpoint.
    await putJson(app, `/agents/${dev.agentId}/patches`, {
      patches: [],
      installed: [{
        name: 'Installed Thing', source: 'third_party', externalId: installedId,
        packageId: 'Installed.Thing', version: '1.0', installedAt: '2026-01-05T00:00:00Z',
      }],
    });
    expect((await getDevicePatchRow(dev.id, installedId))?.status).toBe('installed');

    // The combined route's sweep is markAllDevicePatchesMissing — it flips
    // INSTALLED rows too — so a refusal on the installed list must suppress it.
    // Gating on the pending list alone stranded this row at 'missing'.
    const res = await putJson(app, `/agents/${dev.agentId}/patches`, {
      patches: [],
      installed: [{ name: 'Malformed', source: 'third_party', externalId: `itest.bad.${stamp}`, packageId: 'winget:--all' }],
    });
    expect(res.status).toBe(200);
    expect((await res.json()).rejected).toBe(1);
    expect((await getDevicePatchRow(dev.id, installedId))?.status).toBe('installed');
  });

  runDb('still accepts Apple softwareupdate labels, which legitimately contain spaces', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const dev = await insertDevice(env.organization.id, env.site.id);
    const app = mountRoutes(env.organization.id, dev.agentId);
    const externalId = `macOS Sonoma 14.5-23F79 ${Date.now()}`;

    const res = await putJson(app, `/agents/${dev.agentId}/patches/pending`, {
      source: 'apple',
      patches: [{
        name: 'macOS Sonoma 14.5', source: 'apple', externalId,
        packageId: `apple-softwareupdate:${externalId}`, version: '14.5',
      }],
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, pending: 1, rejected: 0, deferred: 0 });
    expect((await getDevicePatchRow(dev.id, externalId))?.reportedPackageId).toBe(`apple-softwareupdate:${externalId}`);
  });
});

/**
 * #2727 — per-user winget results are a SECOND coverage axis.
 *
 * The agent's user-context pass only runs when somebody is logged in. A scan
 * taken on an unattended machine therefore reports machine scope only, and
 * sweeping its (necessarily absent) per-user results would tombstone rows that
 * scan never inspected — #2217, one axis down. The route must only sweep
 * user-scope rows when the agent explicitly reports `userScopeScanned: true`.
 *
 * This needs real Postgres: the guard is a raw `IS DISTINCT FROM` fragment and
 * the mocked suite can only assert the shape of the generated SQL, not that the
 * NULL-vs-'user' three-valued logic points the right way.
 */
describe('patch ingest — user-scope rows are only swept when the user pass ran (real Postgres, #2727)', () => {
  runDb('preserves user-scope rows across a machine-only scan and sweeps them once the user pass runs', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const dev = await insertDevice(env.organization.id, env.site.id);
    const app = mountRoutes(env.organization.id, dev.agentId);
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const userPkgId = `itest.winget.chrome-${stamp}`;
    const machinePkgId = `itest.winget.firefox-${stamp}`;
    const userPkg = { name: 'Chrome', source: 'third_party', externalId: userPkgId, packageId: userPkgId };
    const machinePkg = { name: 'Firefox', source: 'third_party', externalId: machinePkgId, packageId: machinePkgId };

    // 1. A scan WITH somebody logged in reports both scopes.
    const bothRes = await putJson(app, `/agents/${dev.agentId}/patches/pending`, {
      full: true,
      coveredSources: ['third_party'],
      userScopeScanned: true,
      patches: [
        { ...machinePkg, version: '2.0', scope: 'machine' },
        { ...userPkg, version: '2.0', scope: 'user' },
      ],
    });
    expect(bothRes.status).toBe(200);
    expect((await getDevicePatchRow(dev.id, userPkgId))?.scope).toBe('user');
    expect((await getDevicePatchRow(dev.id, machinePkgId))?.scope).toBe('machine');

    // 2. The user logs out. The next scan covers third_party (the SYSTEM pass
    //    succeeded) but could not look at user scope. The machine-scope package
    //    is genuinely gone and must be tombstoned; the user-scope one must NOT
    //    be, because nothing looked at it.
    const machineOnlyRes = await putJson(app, `/agents/${dev.agentId}/patches/pending`, {
      full: true,
      coveredSources: ['third_party'],
      userScopeScanned: false,
      patches: [],
    });
    expect(machineOnlyRes.status).toBe(200);
    expect((await getDevicePatchRow(dev.id, machinePkgId))?.status).toBe('missing');
    expect((await getDevicePatchRow(dev.id, userPkgId))?.status).toBe('pending');

    // 3. A scan that DID cover user scope and no longer reports the package is
    //    real evidence it is gone — now it tombstones.
    const userCoveredRes = await putJson(app, `/agents/${dev.agentId}/patches/pending`, {
      full: true,
      coveredSources: ['third_party'],
      userScopeScanned: true,
      patches: [],
    });
    expect(userCoveredRes.status).toBe(200);
    expect((await getDevicePatchRow(dev.id, userPkgId))?.status).toBe('missing');
  });

  // The reason the guard is `IS DISTINCT FROM 'user'` and not `<> 'user'`.
  // NULL is what the overwhelming majority of real rows carry — every row
  // written before the column existed, and every provider with no scope concept
  // (Windows Update, apt, homebrew). Under `<>`, `NULL <> 'user'` evaluates to
  // NULL, the row drops out of the WHERE clause, and NOTHING is ever swept
  // again, fleet-wide. Only real Postgres can prove the three-valued logic.
  runDb('still sweeps NULL-scope rows, which is what three-valued logic would silently break', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const dev = await insertDevice(env.organization.id, env.site.id);
    const app = mountRoutes(env.organization.id, dev.agentId);
    const externalId = `itest.wu.kb-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    // A provider with no scope concept: the payload omits `scope` entirely.
    const seedRes = await putJson(app, `/agents/${dev.agentId}/patches/pending`, {
      full: true,
      coveredSources: ['microsoft'],
      patches: [{ name: 'KB5000001', source: 'microsoft', externalId, kbNumber: externalId }],
    });
    expect(seedRes.status).toBe(200);
    const seeded = await getDevicePatchRow(dev.id, externalId);
    expect(seeded?.status).toBe('pending');
    expect(seeded?.scope).toBeNull();

    // The patch is installed, so the next scan no longer reports it. A NULL
    // scope is machine-wide and must be swept — even on a scan that could not
    // cover user scope.
    const sweepRes = await putJson(app, `/agents/${dev.agentId}/patches/pending`, {
      full: true,
      coveredSources: ['microsoft'],
      userScopeScanned: false,
      patches: [],
    });
    expect(sweepRes.status).toBe(200);
    expect((await getDevicePatchRow(dev.id, externalId))?.status).toBe('missing');
  });

  runDb('a scope-less re-report does not erase an established user scope', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const dev = await insertDevice(env.organization.id, env.site.id);
    const app = mountRoutes(env.organization.id, dev.agentId);
    const externalId = `itest.winget.zoom-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const pkg = { name: 'Zoom', source: 'third_party', externalId, packageId: externalId };

    await putJson(app, `/agents/${dev.agentId}/patches/pending`, {
      source: 'third_party',
      userScopeScanned: true,
      patches: [{ ...pkg, version: '1.0', scope: 'user' }],
    });
    expect((await getDevicePatchRow(dev.id, externalId))?.scope).toBe('user');

    // A downgraded agent (or a provider with no scope concept) re-reports the
    // same package without a scope. Blanking the column would silently re-expose
    // the row to the sweep.
    const res = await putJson(app, `/agents/${dev.agentId}/patches/pending`, {
      source: 'third_party',
      patches: [{ ...pkg, version: '1.1' }],
    });
    expect(res.status).toBe(200);
    expect((await getDevicePatchRow(dev.id, externalId))?.scope).toBe('user');
  });
});

describe('patch ingest — a complete installed report sweeps what it no longer lists (real Postgres, #14480)', () => {
  function uniq(label: string) {
    return `itest.14480.${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }

  function kb(externalId: string) {
    return { name: `Update ${externalId}`, source: 'microsoft', externalId, kbNumber: externalId };
  }

  function app3p(externalId: string) {
    return { name: `App ${externalId}`, source: 'third_party', externalId, packageId: externalId, version: '1.0' };
  }

  async function seedInstalled(app: Hono, agentId: string, installed: unknown[]) {
    // An agent without the marker: plain upsert, no sweep.
    const res = await putJson(app, `/agents/${agentId}/patches/installed`, { installed });
    expect(res.status).toBe(200);
  }

  runDb('marks an installed row of a covered source missing when a complete report omits it', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const dev = await insertDevice(env.organization.id, env.site.id);
    const app = mountRoutes(env.organization.id, dev.agentId);
    const kept = uniq('kept');
    const gone = uniq('gone');
    const otherSource = uniq('3p');
    await seedInstalled(app, dev.agentId, [kb(kept), kb(gone), app3p(otherSource)]);
    expect((await getDevicePatchRow(dev.id, gone))?.status).toBe('installed');

    const res = await putJson(app, `/agents/${dev.agentId}/patches/installed`, {
      full: true,
      coveredSources: ['microsoft'],
      installed: [kb(kept)],
    });
    expect(res.status).toBe(200);

    expect((await getDevicePatchRow(dev.id, kept))?.status).toBe('installed');
    expect((await getDevicePatchRow(dev.id, gone))?.status).toBe('missing');
    // Not covered by the report: left alone.
    expect((await getDevicePatchRow(dev.id, otherSource))?.status).toBe('installed');

    // Reported again later: back to installed.
    const back = await putJson(app, `/agents/${dev.agentId}/patches/installed`, {
      full: true,
      coveredSources: ['microsoft'],
      installed: [kb(kept), kb(gone)],
    });
    expect(back.status).toBe(200);
    expect((await getDevicePatchRow(dev.id, gone))?.status).toBe('installed');
  });

  runDb('an empty complete report sweeps every installed row of that source', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const dev = await insertDevice(env.organization.id, env.site.id);
    const app = mountRoutes(env.organization.id, dev.agentId);
    const gone = uniq('empty-gone');
    const otherSource = uniq('empty-3p');
    await seedInstalled(app, dev.agentId, [app3p(gone), kb(otherSource)]);

    const res = await putJson(app, `/agents/${dev.agentId}/patches/installed`, {
      full: true,
      coveredSources: ['third_party'],
      installed: [],
    });
    expect(res.status).toBe(200);
    expect((await getDevicePatchRow(dev.id, gone))?.status).toBe('missing');
    expect((await getDevicePatchRow(dev.id, otherSource))?.status).toBe('installed');
  });

  runDb('does not sweep on an old-agent or incomplete report', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const dev = await insertDevice(env.organization.id, env.site.id);
    const app = mountRoutes(env.organization.id, dev.agentId);
    const kept = uniq('inc-kept');
    const absent = uniq('inc-absent');
    await seedInstalled(app, dev.agentId, [kb(kept), kb(absent)]);
    const path = `/agents/${dev.agentId}/patches/installed`;

    // Old agent: no marker at all.
    expect((await putJson(app, path, { installed: [kb(kept)] })).status).toBe(200);
    expect((await getDevicePatchRow(dev.id, absent))?.status).toBe('installed');

    // Coverage without full, full without coverage, full=false: none is a
    // complete report.
    expect((await putJson(app, path, { coveredSources: ['microsoft'], installed: [kb(kept)] })).status).toBe(200);
    expect((await getDevicePatchRow(dev.id, absent))?.status).toBe('installed');
    expect((await putJson(app, path, { full: true, installed: [kb(kept)] })).status).toBe(200);
    expect((await getDevicePatchRow(dev.id, absent))?.status).toBe('installed');
    expect((await putJson(app, path, { full: false, coveredSources: ['microsoft'], installed: [kb(kept)] })).status).toBe(200);
    expect((await getDevicePatchRow(dev.id, absent))?.status).toBe('installed');

    // Complete, but covering zero sources.
    expect((await putJson(app, path, { full: true, coveredSources: [], installed: [] })).status).toBe(200);
    expect((await getDevicePatchRow(dev.id, absent))?.status).toBe('installed');
    expect((await getDevicePatchRow(dev.id, kept))?.status).toBe('installed');
  });

  runDb('does not sweep when the report had refused rows', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const dev = await insertDevice(env.organization.id, env.site.id);
    const app = mountRoutes(env.organization.id, dev.agentId);
    const absent = uniq('refused-absent');
    await seedInstalled(app, dev.agentId, [kb(absent)]);

    // An option-like external id is refused at admission; the refused row may
    // be the very one that is still installed, so the report is not complete.
    const res = await putJson(app, `/agents/${dev.agentId}/patches/installed`, {
      full: true,
      coveredSources: ['microsoft'],
      installed: [kb(`-${uniq('refused')}`)],
    });
    expect(res.status).toBe(200);
    expect((await getDevicePatchRow(dev.id, absent))?.status).toBe('installed');
  });

  runDb('leaves pending rows, user-scope rows and linux rows alone', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const dev = await insertDevice(env.organization.id, env.site.id);
    const app = mountRoutes(env.organization.id, dev.agentId);
    const pendingKb = uniq('pending');
    const userApp = uniq('user');
    const linuxPkg = uniq('linux');

    expect((await putJson(app, `/agents/${dev.agentId}/patches/pending`, {
      source: 'microsoft',
      patches: [kb(pendingKb)],
    })).status).toBe(200);
    // A user-scope pending row whose upgrade then landed: installed, scope user.
    expect((await putJson(app, `/agents/${dev.agentId}/patches/pending`, {
      source: 'third_party',
      userScopeScanned: true,
      patches: [{ ...app3p(userApp), version: '2.0', scope: 'user' }],
    })).status).toBe(200);
    await seedInstalled(app, dev.agentId, [{ ...app3p(userApp), version: '2.0' }]);
    const userRow = await getDevicePatchRow(dev.id, userApp);
    expect(userRow?.status).toBe('installed');
    expect(userRow?.scope).toBe('user');

    // Installed reports never carry linux rows; one written by another path
    // (a patch job) must not be swept by a report that cannot list it.
    await withSystemDbAccessContext(async () => {
      const [patch] = await db
        .insert(patches)
        .values({ source: 'linux', externalId: linuxPkg, title: linuxPkg, severity: 'unknown' })
        .returning({ id: patches.id });
      await db.insert(devicePatches).values({
        deviceId: dev.id,
        orgId: env.organization.id,
        patchId: patch!.id,
        status: 'installed',
      });
    });

    const res = await putJson(app, `/agents/${dev.agentId}/patches/installed`, {
      full: true,
      coveredSources: ['microsoft', 'third_party', 'linux'],
      installed: [],
    });
    expect(res.status).toBe(200);
    expect((await getDevicePatchRow(dev.id, pendingKb))?.status).toBe('pending');
    expect((await getDevicePatchRow(dev.id, userApp))?.status).toBe('installed');
    expect((await getDevicePatchRow(dev.id, linuxPkg))?.status).toBe('installed');
  });

  runDb('leaves another device in the same org and a device in another org alone', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const other = await setupTestEnvironment({ scope: 'organization' });
    const dev = await insertDevice(env.organization.id, env.site.id);
    const sibling = await insertDevice(env.organization.id, env.site.id);
    const foreign = await insertDevice(other.organization.id, other.site.id);
    const app = mountRoutes(env.organization.id, dev.agentId);
    const siblingApp = mountRoutes(env.organization.id, sibling.agentId);
    const foreignApp = mountRoutes(other.organization.id, foreign.agentId);
    // The same catalog row on all three devices.
    const shared = uniq('shared');
    await seedInstalled(app, dev.agentId, [kb(shared)]);
    await seedInstalled(siblingApp, sibling.agentId, [kb(shared)]);
    await seedInstalled(foreignApp, foreign.agentId, [kb(shared)]);

    const res = await putJson(app, `/agents/${dev.agentId}/patches/installed`, {
      full: true,
      coveredSources: ['microsoft'],
      installed: [],
    });
    expect(res.status).toBe(200);
    expect((await getDevicePatchRow(dev.id, shared))?.status).toBe('missing');
    expect((await getDevicePatchRow(sibling.id, shared))?.status).toBe('installed');
    expect((await getDevicePatchRow(foreign.id, shared))?.status).toBe('installed');
  });
});

describe('patch ingest — a report is stored with few statements (real Postgres)', () => {
  afterEach(() => vi.restoreAllMocks());

  const uniq = (tag: string) => `itest.batch.${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  async function setup() {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const dev = await insertDevice(env.organization.id, env.site.id);
    const app = mountRoutes(env.organization.id, dev.agentId);
    const put = async (kind: 'pending' | 'installed', items: unknown[], scan: object = {}) => {
      const res = await putJson(app, `/agents/${dev.agentId}/patches/${kind}`, { [kind === 'pending' ? 'patches' : 'installed']: items, ...scan });
      expect(res.status, await res.clone().text()).toBe(200);
      expect(await res.json()).toMatchObject({ [kind]: items.length });
    };
    return { dev, put };
  }

  runDb.each(['pending', 'installed'] as const)('%s: a repeated report of 501 items costs a few statements more than one of 3', async (kind) => {
    const { dev, put } = await setup();
    const tag = uniq(kind);
    const items = Array.from({ length: 501 }, (_, i) => ({ name: `App ${i}`, source: 'third_party', externalId: `${tag}-${i}`, version: '1.0' }));
    await put(kind, items);

    const prepare = vi.spyOn(PostgresJsSession.prototype, 'prepareQuery');
    await put(kind, items.slice(0, 3));
    const small = prepare.mock.calls.length;
    prepare.mockClear();
    await put(kind, items);
    expect(small).toBeGreaterThan(0);
    // 501 rows are two statements' worth: one more pre-read, one more write.
    expect(prepare.mock.calls.length - small).toBeLessThanOrEqual(6);

    const stored = await withSystemDbAccessContext(() =>
      db.select({ status: devicePatches.status }).from(devicePatches).where(eq(devicePatches.deviceId, dev.id)));
    expect(stored).toHaveLength(501);
    expect(stored.every((row) => row.status === kind)).toBe(true);
  });

  const typeOf = async (deviceId: string) => withSystemDbAccessContext(() => db
    .select({ type: devicePatches.reportedUpdateType, owner: devicePatches.reportedUpdateOwner, version: devicePatches.availableVersion, description: devicePatches.reportedDescription })
    .from(devicePatches).where(eq(devicePatches.deviceId, deviceId)));

  runDb('an update listed more than once in a pending report ends as if each entry were its own scan', async () => {
    const { dev, put } = await setup();
    const update = { name: 'Display', source: 'microsoft', externalId: uniq('dup') };
    await put('pending', [
      { ...update, version: '1.0', description: 'first', reportedUpdateType: 'driver', reportedUpdateOwner: 'dell' },
      { ...update, version: '2.0' },
    ]);
    // The second entry says nothing about the type or description, so it keeps the first one's.
    expect(await typeOf(dev.id)).toEqual([{ type: 'driver', owner: 'dell', version: '2.0', description: 'first' }]);

    // An unknown type clears the pair, only for the entry's own row.
    const other = { name: 'Other', source: 'microsoft', externalId: uniq('dup-other') };
    await put('pending', [{ ...other, reportedUpdateType: 'firmware' }]);
    await put('pending', [other, update, { ...update, reportedUpdateType: 'not-a-type', reportedUpdateOwner: 'dell' }]);
    expect((await typeOf(dev.id)).map(({ type, owner }) => [type, owner])).toEqual(expect.arrayContaining([['firmware', null], [null, null]]));
  });

  runDb('an app listed more than once in an installed report is judged entry by entry', async () => {
    const { dev, put } = await setup();
    const [reached, waiting] = [uniq('reached'), uniq('waiting')].map((externalId) => ({ name: 'App', source: 'third_party', externalId }));
    await put('pending', [{ ...reached, version: '3.0' }, { ...waiting, version: '3.0' }]);
    await put('installed', [
      { ...waiting, version: '1.0' },
      { ...reached, version: '3.0' },
      { ...reached, version: '2.0' },
      { ...waiting, version: '2.0' },
    ]);
    // The first entry reached the target; the second finds an installed row.
    expect(await getDevicePatchRow(dev.id, reached!.externalId)).toMatchObject({ status: 'installed', installedVersion: '2.0' });
    expect(await getDevicePatchRow(dev.id, waiting!.externalId)).toMatchObject({ status: 'pending', installedVersion: '2.0' });
  });

  /** Resolves once `count` sessions of this database wait for a lock. */
  const lockWaiters = (count: number) => vi.waitFor(async () => {
    const [row] = await getTestDb().execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    expect(row?.n).toBe(count);
  }, { timeout: 10_000, interval: 25 });

  /**
   * Overlaps two reports of one device. `first` has written its rows but cannot
   * commit, because its last statement needs `gateId`'s row, which this test
   * holds; `second` then runs until it waits for `first`.
   */
  async function overlap(gateId: string, first: () => Promise<void>, second: () => Promise<void>): Promise<Date> {
    let running: Promise<unknown> = Promise.resolve();
    let between: Date | undefined;
    try {
      await getTestDb().transaction(async (gate) => {
        await gate.select().from(devicePatches).where(eq(devicePatches.id, gateId)).for('update');
        const firstDone = first();
        running = firstDone;
        await lockWaiters(1);
        const [clock] = await getTestDb().execute<{ now: string }>(sql`SELECT clock_timestamp()::text AS now`);
        between = new Date(clock!.now);
        running = Promise.all([firstDone, second()]);
        await lockWaiters(2);
      });
    } finally {
      await running;
    }
    return between!;
  }

  const rowsOf = async (deviceId: string) => withSystemDbAccessContext(() => db
    .select({ id: devicePatches.id, externalId: patches.externalId, status: devicePatches.status, availableVersion: devicePatches.availableVersion, installedVersion: devicePatches.installedVersion, pendingSince: devicePatches.pendingSince })
    .from(devicePatches).innerJoin(patches, eq(devicePatches.patchId, patches.id)).where(eq(devicePatches.deviceId, deviceId)));

  runDb.each([
    ['patches the device already has', true],
    ['patches new to the device', false],
  ])('an installed report that overlaps a pending one leaves its updates pending: %s', async (_name, known) => {
    const { dev, put } = await setup();
    const tag = uniq('race');
    const app = (i: number, version: string) => ({ name: `App ${i}`, source: 'third_party', externalId: `${tag}-${i}`, version });
    const report = (version: string) => Array.from({ length: 20 }, (_, i) => app(i, version));
    await put('pending', [...report('1.0'), app(99, '1.0')]);
    const stored = await rowsOf(dev.id);
    // The gate: a stale tombstone, which the pending report prunes last.
    const gate = stored.find((row) => row.externalId === `${tag}-99`)!;
    await withSystemDbAccessContext(async () => {
      await db.update(devicePatches).set({ status: 'missing', updatedAt: new Date('2020-01-01') }).where(eq(devicePatches.id, gate.id));
      if (known) return;
      // Known to the catalog, at a version the installed one meets.
      await db.update(patches).set({ version: '0.5' }).where(like(patches.externalId, `${tag}-%`));
      await db.delete(devicePatches).where(and(eq(devicePatches.deviceId, dev.id), ne(devicePatches.id, gate.id)));
    });

    await overlap(gate.id, () => put('pending', report('2.0')), () => put('installed', report('1.0')));

    const rows = await rowsOf(dev.id);
    expect(rows).toHaveLength(20);
    expect(rows.filter((row) => row.status !== 'pending')).toEqual([]);
    expect(rows.every((row) => row.availableVersion === '2.0' && row.installedVersion === '1.0' && row.pendingSince)).toBe(true);
  });

  runDb('an installed report and a pending one do not deadlock when the device has only some of the patches', async () => {
    const { dev, put } = await setup();
    const tag = uniq('mixed');
    const report = (version: string) => ['a', 'b', 'c'].map((key) => ({ name: `App ${key}`, source: 'third_party', externalId: `${tag}-${key}`, version }));
    await put('installed', report('1.0'));
    const stored = await rowsOf(dev.id);
    const idOf = (key: string) => stored.find((row) => row.externalId === `${tag}-${key}`)!.id;
    // The catalog knows `a`, the device does not. The gate is `c`, the installed report's last row.
    await withSystemDbAccessContext(() => db.delete(devicePatches).where(eq(devicePatches.id, idOf('a'))));

    await overlap(idOf('c'), () => put('installed', report('1.0')), () => put('pending', report('2.0')));

    const rows = await rowsOf(dev.id);
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row).toMatchObject({ status: 'pending', availableVersion: '2.0', installedVersion: '1.0' });
  });

  runDb('a re-enrollment waits for the report that is being stored', async () => {
    const { dev, put } = await setup();
    const report = [{ name: 'App', source: 'third_party', externalId: uniq('reenroll'), version: '1.0' }];
    await put('pending', report);
    const [stored] = await rowsOf(dev.id);

    // The new install's reports lock on its new agent id, so that id may not exist before the old report commits.
    await overlap(stored!.id, () => put('pending', report), () => withSystemDbAccessContext(async () => {
      await db.update(devices).set({ agentId: `${dev.agentId}-new` }).where(eq(devices.id, dev.id));
    }));
  });

  runDb('an installed report that overlaps another does not restart the pending clock a second time', async () => {
    const { dev, put } = await setup();
    const tag = uniq('clock');
    const app = (i: number, version: string) => ({ name: `App ${i}`, source: 'third_party', externalId: `${tag}-${i}`, version });
    const report = (version: string) => Array.from({ length: 20 }, (_, i) => app(i, version));
    await put('installed', [app(99, '1.0')]);
    await put('pending', report('3.0'));
    await put('installed', report('1.0'));
    const before = await rowsOf(dev.id);
    // The gate: an installed row the complete report no longer lists, swept last.
    const gate = before.find((row) => row.externalId === `${tag}-99`)!;

    const between = await overlap(
      gate.id,
      () => put('installed', report('2.0'), { full: true, coveredSources: ['third_party'] }),
      () => put('installed', report('2.0')),
    );

    const started = new Map(before.map((row) => [row.id, row.pendingSince]));
    const rows = (await rowsOf(dev.id)).filter((row) => row.id !== gate.id);
    expect(rows).toHaveLength(20);
    for (const row of rows) {
      expect(row).toMatchObject({ status: 'pending', installedVersion: '2.0' });
      // The first report saw the update and started the clock; the second saw nothing new.
      expect(row.pendingSince!.getTime()).toBeGreaterThan(started.get(row.id)!.getTime());
      expect(row.pendingSince!.getTime()).toBeLessThan(between.getTime());
    }
  });
});
