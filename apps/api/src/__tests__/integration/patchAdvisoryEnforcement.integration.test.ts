/**
 * #14135: an active instance advisory stops every install path the way an automatic hold does, with
 * no change to those paths beyond the resolver (breeze_patch_held_versions). Real PostgreSQL, as
 * `breeze_app`.
 *
 * One case per path that already has a hold test (#14133):
 *   - the shared payload helper (device-tab install and the patch job executor build through it):
 *     refused `held_version` / `agent_too_old_for_held_package`, held list carried otherwise, and
 *     let through when automatic holds are off or the version is confirmed;
 *   - `software_update` (the route and the AI tool share `checkSoftwareUpdateHolds`);
 *   - the eligibility gate (`held_version` with `holdUntil`, beating a manual approval);
 *   - CVE remediation (`POST /vulnerabilities/remediate` skips the finding `held_version`);
 *   - delivery of an already-queued command (cancelled `held_versions_changed`).
 * A candidate advisory and an advisory the partner released stop nothing.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';

import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import {
  deviceCommands, devicePatches, devices, deviceVulnerabilities, patchAdvisories, patchApprovals, patches, patchVersionHolds,
  softwareInventory, vulnerabilities,
} from '../../db/schema';
import { vulnerabilityRoutes } from '../../routes/vulnerabilities';
import { claimPendingCommandsForDevice } from '../../services/commandDispatch';
import { HELD_VERSIONS_CHANGED } from '../../services/installPatchesRevalidation';
import { createAccessToken } from '../../services/jwt';
import {
  evaluatePatchInstallEligibility, resolveDevicePatchEvaluationConfig, resolvePatchInstallEligibility,
} from '../../services/patchEligibility';
import { checkSoftwareUpdateHolds } from '../../services/patchHolds/softwareUpdate';
import { buildInstallPatchesPayload } from '../../services/patchOutcomes/installPayload';
import { deviceAgentId, setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const DAY = 24 * 60 * 60 * 1000;
/** Unique per test: `patches` is global reference data that setup.ts does not truncate. */
let PKG = 'Mozilla.Firefox';
const HELD = '129.0';
/** Any version >= PATCH_OUTCOME_MIN_AGENT_VERSION checks held versions itself. */
const CAPABLE_AGENT = '999.0.0';

let env: Awaited<ReturnType<typeof setupTestEnvironment>>;

beforeEach(async () => {
  env = await setupTestEnvironment({ scope: 'organization' });
  PKG = `Mozilla.Firefox${randomUUID().slice(0, 8)}`;
});

async function advisory(state: 'active' | 'candidate' = 'active', version = HELD) {
  const expiresAt = new Date(Date.now() + 20 * DAY);
  await withSystemDbAccessContext(() => db.insert(patchAdvisories).values({
    origin: 'instance', source: 'winget', packageId: PKG, version, severity: 'removes_app', state,
    activatedAt: state === 'active' ? new Date() : null, expiresAt,
  }));
  return expiresAt;
}

async function release(version = HELD) {
  await withSystemDbAccessContext(() => db.insert(patchVersionHolds).values({
    partnerId: env.partner.id, source: 'winget', packageId: PKG.toLowerCase(), version, origin: 'manual',
    reasonCode: 'manual', state: 'released', releasedAt: new Date(),
  }));
}

async function device(status: 'online' | 'offline' = 'online') {
  const [d] = await getTestDb().insert(devices).values({
    orgId: env.organization.id, siteId: env.site.id, agentId: `adv-${randomUUID()}`,
    hostname: `adv-${randomUUID().slice(0, 8)}`, osType: 'windows', osVersion: '11', architecture: 'x64',
    agentVersion: CAPABLE_AGENT, status,
  }).returning({ id: devices.id });
  return d!.id;
}

/** A pending, approved winget patch offered to the device at `offered`. */
async function offeredPatch(deviceId: string, offered = HELD) {
  const [p] = await getTestDb().insert(patches).values({
    source: 'third_party', externalId: `winget:${PKG}`, title: 'Mozilla Firefox', packageId: PKG, version: offered,
    severity: 'important', category: 'application', releaseDate: '2026-12-01', requiresReboot: false,
  }).returning({ id: patches.id });
  await getTestDb().insert(devicePatches).values({
    deviceId, orgId: env.organization.id, patchId: p!.id, status: 'pending', availableVersion: offered,
  });
  await getTestDb().insert(patchApprovals).values({ partnerId: env.partner.id, patchId: p!.id, status: 'approved' });
  return p!.id;
}

const ref = (expectedVersion: string | null = HELD) => ({
  patchId: randomUUID(), source: 'third_party', externalId: `winget:${PKG}`, title: 'Mozilla Firefox',
  packageId: PKG, expectedVersion,
});

function orgContext(): DbAccessContext {
  return {
    scope: 'organization', orgId: env.organization.id, accessibleOrgIds: [env.organization.id],
    accessiblePartnerIds: [], currentPartnerId: env.partner.id,
  };
}

describe('the shared install payload helper (#14135)', () => {
  it('refuses the held version as it would for an automatic hold, and lets it through when automatic holds are off', async () => {
    const expiresAt = await advisory();
    const run = (opts: Partial<Parameters<typeof buildInstallPatchesPayload>[0]> = {}, r = ref()) =>
      withDbAccessContext(orgContext(), () => buildInstallPatchesPayload({
        orgId: env.organization.id, agentVersion: CAPABLE_AGENT, refs: [r], base: {}, ...opts,
      }));

    const refused = await run();
    expect(refused).toEqual({
      ok: false,
      refused: [expect.objectContaining({
        reason: 'held_version', packageId: PKG, version: HELD, reasonCode: 'removes_app', origin: 'advisory', expiresAt: expiresAt.toISOString(),
      })],
    });

    // Another version of the package goes out carrying the held list for the agent to check.
    const other = await run({}, ref('130.0'));
    expect(other.ok).toBe(true);
    if (other.ok) expect((other.payload.patches as Array<Record<string, unknown>>)[0]!.heldVersions).toEqual([HELD]);

    // An agent too old to check gets nothing for a package with an advisory.
    const old = await run({ agentVersion: '0.0.1' }, ref('130.0'));
    expect(old).toMatchObject({ ok: false, refused: [{ reason: 'agent_too_old_for_held_package' }] });

    // A ring that does not follow automatic holds does not follow advisories either.
    expect((await run({ followAutomaticHolds: false })).ok).toBe(true);
    // A confirmed one-off install goes through.
    const r = ref();
    expect((await run({ confirmedHeld: [{ patchId: r.patchId, version: HELD }] }, r)).ok).toBe(true);
  });

  it('a candidate advisory and a released one stop nothing', async () => {
    await advisory('candidate');
    const run = () => withDbAccessContext(orgContext(), () => buildInstallPatchesPayload({
      orgId: env.organization.id, agentVersion: CAPABLE_AGENT, refs: [ref()], base: {},
    }));
    expect((await run()).ok).toBe(true);
    await withSystemDbAccessContext(() => db.update(patchAdvisories).set({ state: 'active', activatedAt: new Date() }));
    expect((await run()).ok).toBe(false);
    await release();
    expect((await run()).ok).toBe(true);
  });
});

describe('software_update (#14135)', () => {
  it('refuses a package with an active advisory, pin or no pin, unless confirmed', async () => {
    const expiresAt = await advisory();
    const check = (confirmedVersions?: string[], version: string | null = null) =>
      withDbAccessContext(orgContext(), () => checkSoftwareUpdateHolds({
        orgId: env.organization.id, packageId: PKG, version, confirmedVersions,
      }));
    expect(await check()).toEqual({
      refused: { code: 'held_version', held: [{ packageId: PKG, version: HELD, reasonCode: 'removes_app', origin: 'advisory', expiresAt: expiresAt.toISOString() }] },
      overridden: [],
    });
    expect((await check(undefined, '130.0')).refused).not.toBeNull();
    expect(await check([HELD])).toEqual({ refused: null, overridden: [HELD] });
    await release();
    expect(await check()).toEqual({ refused: null, overridden: [] });
  });
});

describe('the eligibility gate (#14135)', () => {
  it('an approved patch offered at the advised version is ineligible held_version', async () => {
    const deviceId = await device();
    const patchId = await offeredPatch(deviceId);
    const eligibility = () => withDbAccessContext(orgContext(), () =>
      resolvePatchInstallEligibility({ deviceId, orgId: env.organization.id, patchIds: [patchId] }));

    // CONTROL: approved and eligible with no advisory.
    expect((await eligibility()).eligible.map((e) => e.patchId)).toEqual([patchId]);

    const expiresAt = await advisory();
    const judged = await eligibility();
    expect(judged.eligible).toEqual([]);
    expect(judged.ineligible).toEqual([{ patchId, reason: 'held_version', holdUntil: expiresAt.toISOString(), hold: { reasonCode: 'removes_app', origin: 'advisory' } }]);
  });

  it('a ring with "hold versions that are failing" off does not follow an advisory', async () => {
    const deviceId = await device();
    const patchId = await offeredPatch(deviceId);
    await advisory();
    const judged = await withDbAccessContext(orgContext(), async () => {
      const config = await resolveDevicePatchEvaluationConfig(deviceId);
      return evaluatePatchInstallEligibility({
        deviceId, orgId: env.organization.id, config: { ...config, holdFailingVersions: false }, patchIds: [patchId],
      });
    });
    expect(judged.eligible.map((e) => e.patchId)).toEqual([patchId]);
  });
});

describe('CVE remediation (#14135)', () => {
  it('skips the finding held_version', async () => {
    const deviceId = await device();
    const patchId = await offeredPatch(deviceId);
    const cveId = `CVE-2026-${Math.floor(Math.random() * 90000) + 10000}`;
    const [vuln] = await getTestDb().insert(vulnerabilities).values({
      cveId, source: 'msrc', description: 'advisory enforcement', severity: 'critical', cvssVersion: '3.1',
      cvssScore: '9.8', knownExploited: true, patchAvailable: true, rawPayload: { test: true },
    }).returning({ id: vulnerabilities.id });
    const [inv] = await getTestDb().insert(softwareInventory).values({
      deviceId, orgId: env.organization.id, name: 'Mozilla Firefox (x64 en-US)', version: '128.0', vendor: 'Mozilla',
    }).returning({ id: softwareInventory.id });
    const [dv] = await getTestDb().insert(deviceVulnerabilities).values({
      orgId: env.organization.id, deviceId, vulnerabilityId: vuln!.id, softwareInventoryId: inv!.id, status: 'open',
      riskScore: '100.00', detectedAt: new Date('2026-12-01T12:00:00Z'),
    }).returning({ id: deviceVulnerabilities.id });
    await advisory();

    const token = await createAccessToken({
      sub: env.user.id, email: env.user.email, roleId: env.role.id, orgId: env.organization.id, partnerId: env.partner.id,
      scope: 'organization', mfa: true, aep: 1, mep: 1, sid: 'adv-session',
    });
    const app = new Hono().route('/api/v1/vulnerabilities', vulnerabilityRoutes);
    const res = await app.request('/api/v1/vulnerabilities/remediate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceVulnerabilityIds: [dv!.id] }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { scheduled: number; skipped: Array<{ reason: string }> };
    expect(body.scheduled).toBe(0);
    expect(body.skipped.map((s) => s.reason)).toEqual(['held_version']);
    const cmds = await getTestDb().select().from(deviceCommands)
      .where(and(eq(deviceCommands.deviceId, deviceId), eq(deviceCommands.type, 'install_patches')));
    expect(cmds).toHaveLength(0);
    // The pending patch the finding resolved to is the one held.
    expect((await getTestDb().select().from(devicePatches).where(eq(devicePatches.patchId, patchId)))).toHaveLength(1);
  });
});

describe('delivery of an already-queued install (#14135)', () => {
  async function queued(extra: Record<string, unknown> = {}) {
    const deviceId = await device('offline');
    const patchId = randomUUID();
    const [cmd] = await getTestDb().insert(deviceCommands).values({
      deviceId,
      type: 'install_patches',
      payload: {
        patchIds: [patchId],
        patches: [{
          id: patchId, source: 'third_party', externalId: `winget:${PKG}`, title: 'Mozilla Firefox',
          expectedVersion: '130.0', restoreOnMissing: true, heldVersions: [],
        }],
        ...extra,
      },
      status: 'pending',
      targetRole: 'agent',
      submittedOrgId: env.organization.id,
      deliverBy: new Date(Date.now() + 60 * 60 * 1000),
    }).returning();
    return { deviceId, id: cmd!.id };
  }

  async function claim(deviceId: string, id: string) {
    await withDbAccessContext(orgContext(), async () =>
      claimPendingCommandsForDevice(
        { deviceId, agentId: await deviceAgentId(deviceId), installIncarnation: 1 },
        10,
        'agent',
        undefined,
        { peripheralPolicyProtocolVersion: 2, rollbackProtocolVersion: 1, pamLifetimeProtocolVersion: 2 },
      ));
    const [row] = await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, id));
    return row!;
  }

  it('a candidate advisory, a released one, or a command built with automatic holds off is delivered', async () => {
    await advisory('candidate');
    const a = await queued();
    expect((await claim(a.deviceId, a.id)).status).toBe('sent');

    await withSystemDbAccessContext(() => db.update(patchAdvisories).set({ state: 'active', activatedAt: new Date() }));
    const b = await queued({ followAutomaticHolds: false });
    expect((await claim(b.deviceId, b.id)).status).toBe('sent');

    await release();
    const c = await queued();
    expect((await claim(c.deviceId, c.id)).status).toBe('sent');
  });

  it('a command queued before an advisory became active is cancelled held_versions_changed', async () => {
    const { deviceId, id } = await queued();
    await advisory();
    const row = await claim(deviceId, id);
    expect(row.status).toBe('cancelled');
    expect(JSON.stringify(row.result)).toContain(HELD_VERSIONS_CHANGED);
    expect(JSON.stringify(row.result)).toContain(HELD);
  });
});
