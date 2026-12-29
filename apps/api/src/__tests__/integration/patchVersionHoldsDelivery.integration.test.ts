import './setup';

import { randomUUID } from 'node:crypto';

import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Count every step outside the ambient DB context taken while the claim holds one: the hold read
// must stay on the claim's own connection (#1105).
const dbSpy = vi.hoisted(() => ({ outside: 0 }));
vi.mock('../../db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db')>();
  return {
    ...actual,
    runOutsideDbContext: ((fn: () => unknown) => {
      if (actual.getCurrentDbAccessContext() !== undefined) dbSpy.outside += 1;
      return (actual.runOutsideDbContext as (f: () => unknown) => unknown)(fn);
    }) as typeof actual.runOutsideDbContext,
  };
});

import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { deviceCommands, devicePatches, devices, patchVersionHolds, patches } from '../../db/schema';
import { claimPendingCommandsForDevice } from '../../services/commandDispatch';
import { HELD_VERSIONS_CHANGED } from '../../services/installPatchesRevalidation';
import { deviceAgentId, setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

/**
 * #14133 (W3a Task 6, plan P4): a queued `install_patches` whose winget package gains a held
 * version after the command was built is cancelled at delivery (`held_versions_changed`), because
 * a delivery cannot rewrite the payload. Runs as `breeze_app` under the exact context the agent
 * heartbeat builds (org scope, no partner axis, current partner = the device org's partner): it
 * reads its own partner's holds only through the SELECT-only own-partner branch, so this proves
 * the resolver answers on the claim's own connection without changing any tenant setting.
 */

const AGENT_CAPS = {
  peripheralPolicyProtocolVersion: 2,
  rollbackProtocolVersion: 1,
  pamLifetimeProtocolVersion: 2,
} as const;

describe('install_patches delivery: held versions (#14133) — real PostgreSQL, agent claim context', () => {
  let env: Awaited<ReturnType<typeof setupTestEnvironment>>;

  beforeEach(async () => {
    dbSpy.outside = 0;
    env = await setupTestEnvironment({ scope: 'organization' });
  });

  function agentContext(): DbAccessContext {
    return {
      scope: 'organization',
      orgId: env.organization.id,
      accessibleOrgIds: [env.organization.id],
      accessiblePartnerIds: [],
      currentPartnerId: env.partner.id,
    };
  }

  async function makeDevice() {
    const [device] = await getTestDb()
      .insert(devices)
      .values({
        orgId: env.organization.id,
        siteId: env.site.id,
        agentId: `holds-${randomUUID()}`,
        hostname: `host-${randomUUID().slice(0, 8)}`,
        osType: 'windows',
        osVersion: '11',
        architecture: 'x64',
        agentVersion: '0.0.0-test',
        status: 'offline',
      })
      .returning();
    if (!device) throw new Error('device fixture insert failed');
    return device;
  }

  /** A technician's queued install (no patch job) naming one winget package. */
  async function queuedInstall(deviceId: string, extra: Record<string, unknown> = {}) {
    const patchId = randomUUID();
    const [cmd] = await getTestDb()
      .insert(deviceCommands)
      .values({
        deviceId,
        type: 'install_patches',
        payload: {
          patchIds: [patchId],
          patches: [{
            id: patchId, source: 'third_party', externalId: 'winget:Zoom.Zoom', title: 'Zoom',
            expectedVersion: '6.4.1', restoreOnMissing: true, heldVersions: ['6.4.1'],
          }],
          ...extra,
        },
        status: 'pending',
        targetRole: 'agent',
        submittedOrgId: env.organization.id,
        deliverBy: new Date(Date.now() + 60 * 60 * 1000),
      })
      .returning();
    if (!cmd) throw new Error('command fixture insert failed');
    return { cmd, patchId };
  }

  async function hold(
    version: string,
    origin: 'manual' | 'auto' = 'manual',
    state: 'held' | 'released' = 'held',
    packageId = 'Zoom.Zoom',
  ) {
    await withSystemDbAccessContext(() =>
      db.insert(patchVersionHolds).values({
        partnerId: env.partner.id, source: 'winget', packageId, version, origin,
        reasonCode: origin === 'auto' ? 'removes_app' : 'manual',
        state, releasedAt: state === 'released' ? new Date() : null,
        expiresAt: origin === 'auto' ? new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) : null,
      })
    );
  }

  async function claimAsAgent(deviceId: string) {
    return withDbAccessContext(agentContext(), async () =>
      claimPendingCommandsForDevice(
        { deviceId, agentId: await deviceAgentId(deviceId), installIncarnation: 1 },
        10,
        'agent',
        undefined,
        { ...AGENT_CAPS },
      ),
    );
  }

  async function commandRow(id: string) {
    const [row] = await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, id)).limit(1);
    return row!;
  }

  it('the agent context reads its own partner\'s holds through the own-partner branch, and only with it', async () => {
    await hold('6.4.1');
    const own = await withDbAccessContext(agentContext(), () =>
      db.select({ id: patchVersionHolds.id }).from(patchVersionHolds)
    );
    expect(own).toHaveLength(1);
    const none = await withDbAccessContext({ ...agentContext(), currentPartnerId: null }, () =>
      db.select({ id: patchVersionHolds.id }).from(patchVersionHolds)
    );
    expect(none).toHaveLength(0);
  });

  it('CONTROL: the holds the command already carries → delivered, read on the claim connection', async () => {
    await hold('6.4.1');
    const device = await makeDevice();
    const { cmd } = await queuedInstall(device.id);

    const claimed = await claimAsAgent(device.id);

    expect(claimed.map((c) => c.id)).toEqual([cmd.id]);
    expect((await commandRow(cmd.id)).status).toBe('sent');
    expect(dbSpy.outside).toBe(0);
  });

  it('a hold added after queueing on a named package → cancelled held_versions_changed with the version', async () => {
    const device = await makeDevice();
    const { cmd } = await queuedInstall(device.id);
    await hold('6.4.1');
    await hold('6.5.0', 'auto');

    const claimed = await claimAsAgent(device.id);

    expect(claimed).toHaveLength(0);
    const row = await commandRow(cmd.id);
    expect(row.status).toBe('cancelled');
    expect(row.result).toMatchObject({
      status: 'cancelled',
      reason: HELD_VERSIONS_CHANGED,
      cancelledBy: 'claim_eligibility',
      detail: { packages: [{ packageId: 'Zoom.Zoom', version: '6.5.0' }] },
    });
    expect(dbSpy.outside).toBe(0);
  });

  it('a command built with automatic holds off ignores a new automatic hold', async () => {
    const device = await makeDevice();
    const { cmd } = await queuedInstall(device.id, { followAutomaticHolds: false });
    await hold('6.5.0', 'auto');

    const claimed = await claimAsAgent(device.id);

    expect(claimed.map((c) => c.id)).toEqual([cmd.id]);
  });

  it('a released hold or a confirmed version is not a change', async () => {
    const device = await makeDevice();
    const { cmd, patchId } = await queuedInstall(device.id, {});
    await hold('6.6.0', 'manual', 'released');
    await getTestDb().update(deviceCommands)
      .set({ payload: { ...(cmd.payload as Record<string, unknown>), confirmedHeld: [{ patchId, version: '6.7.0' }] } })
      .where(eq(deviceCommands.id, cmd.id));
    await hold('6.7.0');

    const claimed = await claimAsAgent(device.id);

    expect(claimed.map((c) => c.id)).toEqual([cmd.id]);
  });

  it('a remediation install (patchIds only) goes out with no hold and is cancelled by any held version of the package', async () => {
    const device = await makeDevice();
    // `patches` is a global catalog the per-test truncate does not clear: a package of its own.
    const pkg = `Holds.Remediation${randomUUID().slice(0, 8)}`;
    const [patch] = await getTestDb().insert(patches).values({
      source: 'third_party', externalId: `winget:${pkg}`, title: 'Zoom', severity: 'important',
    }).returning();
    await getTestDb().insert(devicePatches).values({
      deviceId: device.id, patchId: patch!.id, orgId: env.organization.id, status: 'pending', availableVersion: '6.4.1',
    });
    async function remediationCommand() {
      const [cmd] = await getTestDb().insert(deviceCommands).values({
        deviceId: device.id, type: 'install_patches', payload: { patchIds: [patch!.id] }, status: 'pending',
        targetRole: 'agent', submittedOrgId: env.organization.id, deliverBy: new Date(Date.now() + 60 * 60 * 1000),
      }).returning();
      return cmd!;
    }

    // No hold: it goes out.
    const ok = await remediationCommand();
    expect((await claimAsAgent(device.id)).map((c) => c.id)).toEqual([ok.id]);

    // A hold on a version this device was NOT offered still cancels: the payload carries no held
    // list and the agent's legacy path installs whatever winget offers (security review, #14602).
    await hold('6.5.0', 'manual', 'held', pkg);
    const blocked = await remediationCommand();
    expect(await claimAsAgent(device.id)).toHaveLength(0);
    expect((await commandRow(blocked.id)).result).toMatchObject({
      reason: HELD_VERSIONS_CHANGED,
      detail: { packages: [{ packageId: pkg, version: '6.5.0' }] },
    });
    expect(dbSpy.outside).toBe(0);
  });
});
