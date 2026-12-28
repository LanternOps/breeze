/**
 * Ingestion and binding of third-party install outcomes against real PostgreSQL (#14129, plan W2a
 * Task 3), as `breeze_app` in the device's org context, the context both result transports hold.
 *
 * The rows a result may write are bound to the command the server sent: its stored payload names
 * the packages, never the result. Package ids and versions are validated before storage, and the
 * device facts come from the devices row.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import { deviceCommands, patches, patchInstallOutcomes } from '../../db/schema';
import { ingestPatchOutcomes } from '../../services/patchOutcomes/ingest';
import { boundPackagesForCommand } from '../../services/patchOutcomes/binding';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const orgContext = (orgId: string): DbAccessContext => ({
  scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null,
});

async function seed() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const device = await createDevice({ orgId: org.id, siteId: site.id });
  await getTestDb().execute(sql`UPDATE devices SET os_build = '26100.1', agent_version = '0.140.0' WHERE id = ${device.id}::uuid`);
  return { orgId: org.id, siteId: site.id, deviceId: device.id };
}

async function insertCommand(deviceId: string, type: string, payload: Record<string, unknown>) {
  const [row] = await getTestDb().insert(deviceCommands).values({ deviceId, type, payload, status: 'sent' }).returning();
  return row!;
}

function ref(packageId: string, id = randomUUID()) {
  return { id, source: 'third_party', externalId: `winget:${packageId}`, title: packageId };
}

function installEntry(r: { id: string; externalId: string }, fields: Record<string, unknown> = {}) {
  return {
    id: r.id, externalId: r.externalId, status: 'installed', provider: 'winget', outcome: 'updated',
    fromVersion: '6.3.9.1100', expectedVersion: '6.4.1.1234', actedVersion: '6.4.1.1234', toVersion: '6.4.1.1234',
    wingetCode: '0x00000000', timedOut: false, ...fields,
  };
}

const verified = (results: unknown[]) => JSON.stringify({ success: true, outcomeVerification: 1, results });

async function ingest(ctx: { orgId: string; deviceId: string }, command: typeof deviceCommands.$inferSelect, stdout: string | undefined) {
  return withDbAccessContext(orgContext(ctx.orgId), () =>
    ingestPatchOutcomes({ command, orgId: ctx.orgId, deviceId: ctx.deviceId, stdout, executor: db }));
}

async function rowsFor(deviceId: string) {
  return getTestDb().select().from(patchInstallOutcomes).where(eq(patchInstallOutcomes.deviceId, deviceId));
}

describe('patch outcome ingestion (#14129 W2a Task 3)', () => {
  runDb('a job command stores one install row with the entry versions and the device facts', async () => {
    const ctx = await seed();
    const zoom = ref('Zoom.Zoom');
    const jobId = randomUUID();
    const cmd = await insertCommand(ctx.deviceId, 'install_patches', { patchJobId: jobId, patches: [zoom], outcomeVerification: 1 });

    const stored = await ingest(ctx, cmd, verified([installEntry(zoom, { rebootRequired: true })]));

    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ kind: 'install', outcome: 'updated', key: { provider: 'winget', packageId: 'Zoom.Zoom' }, patchId: zoom.id });
    const [row] = await rowsFor(ctx.deviceId);
    expect(row).toMatchObject({
      orgId: ctx.orgId, kind: 'install', commandId: cmd.id, reportedByCommandId: cmd.id, patchJobId: jobId,
      patchId: zoom.id, source: 'winget', packageId: 'Zoom.Zoom', fromVersion: '6.3.9.1100',
      expectedVersion: '6.4.1.1234', actedVersion: '6.4.1.1234', toVersion: '6.4.1.1234', outcome: 'updated',
      bound: true, failureClass: null, wingetCode: '0x00000000', rebootPending: true, agentVersion: '0.140.0',
      osBuild: '26100.1', arch: 'amd64',
    });
  });

  runDb('a jobless command stores one too (P6)', async () => {
    const ctx = await seed();
    const zoom = ref('Zoom.Zoom');
    const cmd = await insertCommand(ctx.deviceId, 'install_patches', { patches: [zoom], outcomeVerification: 1 });
    await ingest(ctx, cmd, verified([installEntry(zoom, { outcome: 'missing', wingetCode: '0x8A150115', installerExitCode: 1603 })]));
    const rows = await rowsFor(ctx.deviceId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ patchJobId: null, outcome: 'missing', failureClass: 'installer_failed', installerExitCode: 1603 });
  });

  runDb('an entry for a package the command did not name stores nothing', async () => {
    const ctx = await seed();
    const zoom = ref('Zoom.Zoom');
    const cmd = await insertCommand(ctx.deviceId, 'install_patches', { patches: [zoom], outcomeVerification: 1 });
    const stranger = ref('Evil.Package');
    const stored = await ingest(ctx, cmd, verified([installEntry(stranger)]));
    expect(stored).toEqual([]);
    expect(await rowsFor(ctx.deviceId)).toHaveLength(0);
  });

  runDb('an entry naming a bound id but another package is stored under the server\'s package', async () => {
    const ctx = await seed();
    const zoom = ref('Zoom.Zoom');
    const cmd = await insertCommand(ctx.deviceId, 'install_patches', { patches: [zoom], outcomeVerification: 1 });
    await ingest(ctx, cmd, verified([{ ...installEntry(zoom), externalId: 'winget:Evil.Package' }]));
    const rows = await rowsFor(ctx.deviceId);
    expect(rows.map((r) => r.packageId)).toEqual(['Zoom.Zoom']);
  });

  runDb('a 4 KB version stores nothing for that entry and the others are stored', async () => {
    const ctx = await seed();
    const zoom = ref('Zoom.Zoom');
    const sevenZip = ref('7zip.7zip');
    const cmd = await insertCommand(ctx.deviceId, 'install_patches', { patches: [zoom, sevenZip], outcomeVerification: 1 });
    await ingest(ctx, cmd, verified([installEntry(zoom, { toVersion: '9'.repeat(4096) }), installEntry(sevenZip)]));
    const rows = await rowsFor(ctx.deviceId);
    expect(rows.map((r) => r.packageId)).toEqual(['7zip.7zip']);
  });

  runDb('a duplicate key stores one row, the first', async () => {
    const ctx = await seed();
    const zoom = ref('Zoom.Zoom');
    const cmd = await insertCommand(ctx.deviceId, 'install_patches', { patches: [zoom], outcomeVerification: 1 });
    await ingest(ctx, cmd, verified([installEntry(zoom, { outcome: 'updated' }), installEntry(zoom, { outcome: 'missing' })]));
    const rows = await rowsFor(ctx.deviceId);
    expect(rows.map((r) => r.outcome)).toEqual(['updated']);
  });

  runDb('an old-agent result stores one unverified row per bound winget package, versions null', async () => {
    const ctx = await seed();
    const zoom = ref('Zoom.Zoom');
    const kb = { id: randomUUID(), source: 'microsoft', externalId: 'KB5031234', title: 'KB' };
    const cmd = await insertCommand(ctx.deviceId, 'install_patches', { patches: [zoom, kb] });
    await ingest(ctx, cmd, JSON.stringify({ success: true, results: [{ id: zoom.id, externalId: zoom.externalId, status: 'installed' }] }));
    const rows = await rowsFor(ctx.deviceId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'install', packageId: 'Zoom.Zoom', outcome: 'unverified', bound: true, patchId: zoom.id,
      fromVersion: null, expectedVersion: null, actedVersion: null, toVersion: null,
    });
  });

  runDb('patchIds are bound through the patches row\'s external id', async () => {
    const ctx = await seed();
    const [patch] = await getTestDb().insert(patches).values({
      source: 'third_party', externalId: `winget:Bound.ById${randomUUID().slice(0, 6)}`, title: 'Bound by id',
    }).returning();
    const cmd = await insertCommand(ctx.deviceId, 'install_patches', { patchIds: [patch!.id], outcomeVerification: 1 });
    const keys = await withDbAccessContext(orgContext(ctx.orgId), () => boundPackagesForCommand(cmd, db));
    expect([...keys]).toEqual([`winget:${patch!.externalId.slice('winget:'.length).toLowerCase()}`]);
    await ingest(ctx, cmd, verified([installEntry({ id: patch!.id, externalId: patch!.externalId })]));
    const rows = await rowsFor(ctx.deviceId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.patchId).toBe(patch!.id);
  });

  runDb('the same result ingested twice stores one row and reports nothing the second time', async () => {
    const ctx = await seed();
    const zoom = ref('Zoom.Zoom');
    const cmd = await insertCommand(ctx.deviceId, 'install_patches', { patches: [zoom], outcomeVerification: 1 });
    const stdout = verified([installEntry(zoom)]);
    expect(await ingest(ctx, cmd, stdout)).toHaveLength(1);
    expect(await ingest(ctx, cmd, stdout)).toEqual([]);
    expect(await rowsFor(ctx.deviceId)).toHaveLength(1);
  });

  runDb('a restore writes a second row, kind restore', async () => {
    const ctx = await seed();
    const zoom = ref('Zoom.Zoom');
    const cmd = await insertCommand(ctx.deviceId, 'install_patches', { patches: [zoom], outcomeVerification: 1 });
    const stored = await ingest(ctx, cmd, verified([installEntry(zoom, {
      outcome: 'missing', toVersion: '',
      restore: { attempted: true, version: '6.3.9.1100', result: 'restored', wingetCode: '0x00000000', installerExitCode: 0 },
    })]));
    expect(stored.map((s) => [s.kind, s.outcome, s.restore])).toEqual([
      ['install', 'missing', 'restored'],
      ['restore', 'updated', null],
    ]);
    const rows = await rowsFor(ctx.deviceId);
    const restore = rows.find((r) => r.kind === 'restore');
    expect(restore).toMatchObject({ outcome: 'updated', actedVersion: '6.3.9.1100', commandId: cmd.id });
    expect(rows.find((r) => r.kind === 'install')).toMatchObject({ toVersion: null, outcome: 'missing' });
  });

  runDb('verify: a settled block from an install of the same device writes an install row; a forged one from another device is dropped', async () => {
    const ctx = await seed();
    const other = await createDevice({ orgId: ctx.orgId, siteId: ctx.siteId });
    const zoom = ref('Zoom.Zoom');
    const jobId = randomUUID();
    const ownInstall = await insertCommand(ctx.deviceId, 'install_patches', { patchJobId: jobId, patches: [zoom], outcomeVerification: 1 });
    const foreignInstall = await insertCommand(other.id, 'install_patches', { patches: [ref('7zip.7zip')], outcomeVerification: 1 });
    const verify = await insertCommand(ctx.deviceId, 'verify_packages', {
      outcomeVerification: 1,
      packages: [{ provider: 'winget', packageId: 'Zoom.Zoom' }, { provider: 'winget', packageId: '7zip.7zip' }],
    });

    const stored = await ingest(ctx, verify, JSON.stringify({ outcomeVerification: 1, results: [
      { provider: 'winget', packageId: 'Zoom.Zoom', state: 'absent', installedVersion: '', availableVersion: '6.4.1.1234',
        settled: { commandId: ownInstall.id, ...installEntry(zoom, { outcome: 'missing', toVersion: '' }) } },
      { provider: 'winget', packageId: '7zip.7zip', state: 'present', installedVersion: '24.09', availableVersion: '',
        settled: { commandId: foreignInstall.id, ...installEntry(ref('7zip.7zip'), { outcome: 'missing' }) } },
    ] }));

    expect(stored.map((s) => [s.kind, s.key.packageId, s.outcome, s.commandId])).toEqual([
      ['verify', 'Zoom.Zoom', 'missing', verify.id],
      ['install', 'Zoom.Zoom', 'missing', ownInstall.id],
      ['verify', '7zip.7zip', 'unchanged', verify.id],
    ]);
    const rows = await rowsFor(ctx.deviceId);
    const settled = rows.find((r) => r.kind === 'install');
    expect(settled).toMatchObject({ commandId: ownInstall.id, reportedByCommandId: verify.id, patchJobId: jobId, patchId: zoom.id });
    expect(rows.find((r) => r.kind === 'verify' && r.packageId === '7zip.7zip')).toMatchObject({ toVersion: '24.09' });
  });

  runDb('verify: an install is settled once per package; a later check that settles it again stores only its own row', async () => {
    const ctx = await seed();
    const zoom = ref('Zoom.Zoom');
    const install = await insertCommand(ctx.deviceId, 'install_patches', { patches: [zoom], outcomeVerification: 1 });
    const check = async (actedVersion: string) => {
      const verify = await insertCommand(ctx.deviceId, 'verify_packages', {
        outcomeVerification: 1, packages: [{ provider: 'winget', packageId: 'Zoom.Zoom' }],
      });
      const stored = await ingest(ctx, verify, JSON.stringify({ outcomeVerification: 1, results: [
        { provider: 'winget', packageId: 'Zoom.Zoom', state: 'absent', installedVersion: '', availableVersion: '',
          settled: { commandId: install.id, ...installEntry(zoom, { outcome: 'missing', toVersion: '', actedVersion }) } },
      ] }));
      return stored.map((s) => [s.kind, s.actedVersion]);
    };
    expect(await check('6.4.1')).toEqual([['verify', null], ['install', '6.4.1']]);
    expect(await check('7.0.0')).toEqual([['verify', null]]);
  });

  runDb('verify: a settled block naming an install that did not name the package is dropped', async () => {
    const ctx = await seed();
    const install = await insertCommand(ctx.deviceId, 'install_patches', { patches: [ref('7zip.7zip')], outcomeVerification: 1 });
    const verify = await insertCommand(ctx.deviceId, 'verify_packages', {
      outcomeVerification: 1, packages: [{ provider: 'winget', packageId: 'Zoom.Zoom' }],
    });
    await ingest(ctx, verify, JSON.stringify({ outcomeVerification: 1, results: [
      { provider: 'winget', packageId: 'Zoom.Zoom', state: 'absent', installedVersion: '', availableVersion: '',
        settled: { commandId: install.id, ...installEntry(ref('Zoom.Zoom'), { outcome: 'missing' }) } },
    ] }));
    expect((await rowsFor(ctx.deviceId)).map((r) => r.kind)).toEqual(['verify']);
  });

  runDb('repair: one repair row for the package the payload named', async () => {
    const ctx = await seed();
    const repair = await insertCommand(ctx.deviceId, 'repair_package', {
      outcomeVerification: 1, provider: 'winget', packageId: 'Zoom.Zoom', version: '6.3.9.1100',
    });
    await ingest(ctx, repair, JSON.stringify({ outcomeVerification: 1, results: [
      { provider: 'winget', packageId: 'Zoom.Zoom', status: 'installed', outcome: 'updated', actedVersion: '6.3.9.1100',
        toVersion: '6.3.9.1100', wingetCode: '0x00000000', timedOut: false },
      { provider: 'winget', packageId: 'Other.App', status: 'installed', outcome: 'updated', actedVersion: '1.0', toVersion: '1.0' },
    ] }));
    const rows = await rowsFor(ctx.deviceId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'repair', packageId: 'Zoom.Zoom', outcome: 'updated', toVersion: '6.3.9.1100' });
  });

  runDb('verify: a settled block naming a same-device command that is not an install is dropped', async () => {
    const ctx = await seed();
    const zoom = ref('Zoom.Zoom');
    // Payload shaped like an install that named the package, but the command is a repair.
    const notInstall = await insertCommand(ctx.deviceId, 'repair_package', {
      outcomeVerification: 1, provider: 'winget', packageId: 'Zoom.Zoom', patches: [zoom],
    });
    const verify = await insertCommand(ctx.deviceId, 'verify_packages', {
      outcomeVerification: 1, packages: [{ provider: 'winget', packageId: 'Zoom.Zoom' }],
    });
    await ingest(ctx, verify, JSON.stringify({ outcomeVerification: 1, results: [
      { provider: 'winget', packageId: 'Zoom.Zoom', state: 'absent', installedVersion: '', availableVersion: '',
        settled: { commandId: notInstall.id, ...installEntry(zoom, { outcome: 'missing' }) } },
    ] }));
    expect((await rowsFor(ctx.deviceId)).map((r) => r.kind)).toEqual(['verify']);
  });

  runDb('verify: a settled block for another package than its entry is dropped, even one the install named', async () => {
    const ctx = await seed();
    const zoom = ref('Zoom.Zoom');
    const git = ref('Git.Git');
    const install = await insertCommand(ctx.deviceId, 'install_patches', { patches: [zoom, git], outcomeVerification: 1 });
    const verify = await insertCommand(ctx.deviceId, 'verify_packages', {
      outcomeVerification: 1, packages: [{ provider: 'winget', packageId: 'Zoom.Zoom' }],
    });
    await ingest(ctx, verify, JSON.stringify({ outcomeVerification: 1, results: [
      { provider: 'winget', packageId: 'Zoom.Zoom', state: 'present', installedVersion: '6.4.1', availableVersion: '',
        settled: { commandId: install.id, ...installEntry(git, { outcome: 'missing' }), packageId: 'Git.Git' } },
    ] }));
    expect((await rowsFor(ctx.deviceId)).map((r) => [r.kind, r.packageId])).toEqual([['verify', 'Zoom.Zoom']]);
  });

  runDb('malformed entries are dropped and the valid one is still stored, without throwing', async () => {
    const ctx = await seed();
    const zoom = ref('Zoom.Zoom');
    const git = ref('Git.Git');
    const sevenZip = ref('7zip.7zip');
    const cmd = await insertCommand(ctx.deviceId, 'install_patches', { patches: [zoom, git, sevenZip], outcomeVerification: 1 });
    const stored = await ingest(ctx, cmd, verified([
      installEntry(zoom),
      installEntry(git, { outcome: 'exploded' }),
      installEntry(sevenZip, { timedOut: 'yes', fromVersion: { nested: true } }),
      'not an object',
      null,
    ]));
    expect(stored.map((s) => s.key.packageId)).toEqual(['Zoom.Zoom']);
    expect(await rowsFor(ctx.deviceId)).toHaveLength(1);
  });
});

