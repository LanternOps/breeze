/**
 * Integration test: buildOnedriveHelperConfigUpdate(deviceId) + heartbeat ingest
 *
 * Verifies that the resolver correctly joins config policy assignments →
 * active policies → feature links (onedrive_helper) → settings + libraries,
 * applying closest-level-wins hierarchy, and that it returns null when no
 * onedrive_helper policy is assigned to the device.
 *
 * Also verifies that the heartbeat route accepts an optional onedriveDeviceState
 * payload and upserts it into the onedrive_device_state table (Task 9).
 *
 * All seeding runs under withSystemDbAccessContext so RLS does not hide
 * the freshly inserted rows. The function under test uses the bare `db`
 * pool (breeze_app, same as the monitoring resolver), so it must be called
 * inside a withSystemDbAccessContext wrapper in these tests.
 *
 * Fixtures are re-seeded per test — setup.ts cleanupDatabase() TRUNCATEs
 * partners/organizations CASCADE on beforeEach, wiping all policy rows.
 */
import './setup';
import { createHash } from 'node:crypto';
import { beforeEach, describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import {
  configPolicyOnedriveSettings,
  configPolicyOnedriveLibraries,
  configurationPolicies,
  configPolicyFeatureLinks,
  configPolicyAssignments,
  devices,
  organizations,
  partners,
  sites,
  onedriveDeviceState,
} from '../../db/schema';

vi.mock('../../services/onedriveGraph', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/onedriveGraph')>();
  return {
    ...actual,
    resolveUserGroupMembershipCached: vi.fn(),
  };
});

import { resolveUserGroupMembershipCached } from '../../services/onedriveGraph';
import { buildOnedriveHelperConfigUpdate } from '../../routes/agents/helpers';
import { agentRoutes } from '../../routes/agents';

const runDb = it.runIf(!!process.env.DATABASE_URL);

// ============================================================================
// Seed helpers
// ============================================================================

interface LibrarySeed {
  libraryId: string;
  displayName: string;
  targetingMode?: string;
  groupId?: string;
  groupName?: string;
  hiveScope?: string;
  enabled?: boolean;
  /** Explicit sort_order; defaults to the array index when omitted. */
  sortOrder?: number;
}

interface SeedResult {
  deviceId: string;
  settingsId: string | null;
  agentId: string;
  agentToken: string;
  orgId: string;
  siteId: string;
}

/**
 * Seeds a partner → org → site → device → (optionally) config policy chain.
 * When `base` is null, no config policy is assigned (tests the null path).
 */
async function seedDeviceWithOnedrivePolicy(options: {
  base: {
    silentAccountConfig?: boolean;
    filesOnDemand?: boolean;
    kfmSilentOptIn?: boolean;
    kfmBlockOptOut?: boolean;
    restartOnChange?: boolean;
  } | null;
  libraries?: LibrarySeed[];
}): Promise<SeedResult> {
  return withSystemDbAccessContext(async () => {
    const ts = Date.now();
    const rand = Math.random().toString(36).slice(2, 7);

    // 1. Partner
    const [partner] = await db
      .insert(partners)
      .values({
        name: `OD Test Partner ${ts}-${rand}`,
        slug: `od-tp-${ts}-${rand}`,
        type: 'msp',
        plan: 'pro',
        status: 'active',
      })
      .returning({ id: partners.id });
    if (!partner) throw new Error('seedDeviceWithOnedrivePolicy: failed to insert partner');

    // 2. Organization
    const [org] = await db
      .insert(organizations)
      .values({
        currencyCode: 'USD',
        partnerId: partner.id,
        name: `OD Test Org ${ts}-${rand}`,
        slug: `od-org-${ts}-${rand}`,
        type: 'customer',
        status: 'active',
      })
      .returning({ id: organizations.id });
    if (!org) throw new Error('seedDeviceWithOnedrivePolicy: failed to insert organization');

    // 3. Site
    const [site] = await db
      .insert(sites)
      .values({ orgId: org.id, name: `OD Site ${ts}`, timezone: 'UTC' })
      .returning({ id: sites.id });
    if (!site) throw new Error('seedDeviceWithOnedrivePolicy: failed to insert site');

    // 4. Device — include agentTokenHash so the heartbeat route can auth
    const agentId = `od-delivery-test-${ts}-${rand}`;
    const agentToken = `brz_od_test_${ts}_${rand}`;
    const agentTokenHash = createHash('sha256').update(agentToken).digest('hex');
    const [device] = await db
      .insert(devices)
      .values({
        orgId: org.id,
        siteId: site.id,
        agentId,
        hostname: `od-host-${rand}`,
        osType: 'windows',
        osVersion: '11',
        architecture: 'x86_64',
        agentVersion: '0.0.0-test',
        status: 'online',
        agentTokenHash,
        enrolledAt: new Date(),
      })
      .returning({ id: devices.id });
    if (!device) throw new Error('seedDeviceWithOnedrivePolicy: failed to insert device');

    if (options.base === null) {
      // No policy — test the null path
      return { deviceId: device.id, settingsId: null, agentId, agentToken, orgId: org.id, siteId: site.id };
    }

    // 5. Configuration policy (active)
    const [policy] = await db
      .insert(configurationPolicies)
      .values({ orgId: org.id, name: `OD Policy ${ts}`, status: 'active' })
      .returning({ id: configurationPolicies.id });
    if (!policy) throw new Error('seedDeviceWithOnedrivePolicy: failed to insert policy');

    // 6. Feature link
    const [featureLink] = await db
      .insert(configPolicyFeatureLinks)
      .values({ configPolicyId: policy.id, featureType: 'onedrive_helper' })
      .returning({ id: configPolicyFeatureLinks.id });
    if (!featureLink) throw new Error('seedDeviceWithOnedrivePolicy: failed to insert feature link');

    // 7. Onedrive settings row
    const [settings] = await db
      .insert(configPolicyOnedriveSettings)
      .values({
        featureLinkId: featureLink.id,
        orgId: org.id,
        silentAccountConfig: options.base.silentAccountConfig ?? true,
        filesOnDemand: options.base.filesOnDemand ?? true,
        kfmSilentOptIn: options.base.kfmSilentOptIn ?? false,
        kfmBlockOptOut: options.base.kfmBlockOptOut ?? false,
        restartOnChange: options.base.restartOnChange ?? true,
      })
      .returning({ id: configPolicyOnedriveSettings.id });
    if (!settings) throw new Error('seedDeviceWithOnedrivePolicy: failed to insert settings');

    // 8. Library rows
    for (let i = 0; i < (options.libraries ?? []).length; i++) {
      const lib = options.libraries![i]!;
      await db.insert(configPolicyOnedriveLibraries).values({
        settingsId: settings.id,
        orgId: org.id,
        libraryId: lib.libraryId,
        displayName: lib.displayName,
        targetingMode: lib.targetingMode ?? 'everyone',
        groupId: lib.groupId ?? null,
        groupName: lib.groupName ?? null,
        hiveScope: lib.hiveScope ?? 'hkcu',
        sortOrder: lib.sortOrder ?? i,
        enabled: lib.enabled ?? true,
      });
    }

    // 9. Assignment at organization level
    await db.insert(configPolicyAssignments).values({
      configPolicyId: policy.id,
      level: 'organization',
      targetId: org.id,
      priority: 10,
    });

    return { deviceId: device.id, settingsId: settings.id, agentId, agentToken, orgId: org.id, siteId: site.id };
  });
}

/**
 * Attaches an *additional* onedrive_helper policy (policy → feature link →
 * settings + one marker library → assignment) to an existing org, at a given
 * assignment level/target/priority. Used to set up competing assignments so
 * the closest-level-wins resolution and same-level priority tiebreak can be
 * exercised. The marker library id identifies which policy won.
 */
async function attachOnedrivePolicy(opts: {
  orgId: string;
  level: 'organization' | 'site' | 'device' | 'device_group' | 'partner';
  targetId: string;
  priority: number;
  /** Distinguishing library id, so the delivered config reveals which policy won. */
  marker: string;
  kfmSilentOptIn?: boolean;
}): Promise<void> {
  await withSystemDbAccessContext(async () => {
    const ts = Date.now();
    const [policy] = await db
      .insert(configurationPolicies)
      .values({ orgId: opts.orgId, name: `OD Policy ${opts.level} ${ts}-${opts.marker}`, status: 'active' })
      .returning({ id: configurationPolicies.id });
    if (!policy) throw new Error('attachOnedrivePolicy: failed to insert policy');

    const [featureLink] = await db
      .insert(configPolicyFeatureLinks)
      .values({ configPolicyId: policy.id, featureType: 'onedrive_helper' })
      .returning({ id: configPolicyFeatureLinks.id });
    if (!featureLink) throw new Error('attachOnedrivePolicy: failed to insert feature link');

    const [settings] = await db
      .insert(configPolicyOnedriveSettings)
      .values({ featureLinkId: featureLink.id, orgId: opts.orgId, kfmSilentOptIn: opts.kfmSilentOptIn ?? false })
      .returning({ id: configPolicyOnedriveSettings.id });
    if (!settings) throw new Error('attachOnedrivePolicy: failed to insert settings');

    await db.insert(configPolicyOnedriveLibraries).values({
      settingsId: settings.id,
      orgId: opts.orgId,
      libraryId: opts.marker,
      displayName: opts.marker,
      targetingMode: 'everyone',
      hiveScope: 'hkcu',
      sortOrder: 0,
      enabled: true,
    });

    await db.insert(configPolicyAssignments).values({
      configPolicyId: policy.id,
      level: opts.level,
      targetId: opts.targetId,
      priority: opts.priority,
    });
  });
}

async function seedSignedInUpns(deviceId: string, orgId: string, signedInUpns: string[]): Promise<void> {
  await withSystemDbAccessContext(() =>
    db.insert(onedriveDeviceState).values({
      deviceId,
      orgId,
      signedInUpns,
    })
  );
}

// ============================================================================
// Heartbeat app for ingest tests
// ============================================================================

function buildHeartbeatApp(): Hono {
  const app = new Hono();
  app.route('/', agentRoutes);
  return app;
}

// ============================================================================
// Tests
// ============================================================================

describe('buildOnedriveHelperConfigUpdate', () => {
  beforeEach(() => {
    vi.mocked(resolveUserGroupMembershipCached).mockReset();
  });

  runDb('returns base config + library rules for an assigned device', async () => {
    const { deviceId } = await seedDeviceWithOnedrivePolicy({
      base: { silentAccountConfig: true, filesOnDemand: true, kfmSilentOptIn: true },
      libraries: [
        { libraryId: 'lib-fin', displayName: 'Finance', targetingMode: 'graph_group', groupId: 'g-fin' },
        { libraryId: 'lib-all', displayName: 'Company', targetingMode: 'everyone' },
      ],
    });

    const cfg = await withSystemDbAccessContext(() => buildOnedriveHelperConfigUpdate(deviceId));
    expect(cfg).not.toBeNull();
    expect(cfg!.base.kfmSilentOptIn).toBe(true);
    expect(cfg!.base.silentAccountConfig).toBe(true);
    expect(cfg!.base.filesOnDemand).toBe(true);
    expect(cfg!.libraries).toHaveLength(2);
    const finLib = cfg!.libraries.find((l) => l.libraryId === 'lib-fin');
    expect(finLib).toBeDefined();
    expect(finLib!.targetingMode).toBe('graph_group');
    expect(finLib!.groupId).toBe('g-fin');
    const allLib = cfg!.libraries.find((l) => l.libraryId === 'lib-all');
    expect(allLib).toBeDefined();
    expect(allLib!.targetingMode).toBe('everyone');
  });

  runDb('returns null for a device with no onedrive_helper policy assigned', async () => {
    const { deviceId } = await seedDeviceWithOnedrivePolicy({ base: null, libraries: [] });
    const result = await withSystemDbAccessContext(() => buildOnedriveHelperConfigUpdate(deviceId));
    expect(result).toBeNull();
  });

  runDb('returns null for an unknown device id', async () => {
    const result = await withSystemDbAccessContext(() =>
      buildOnedriveHelperConfigUpdate('00000000-0000-0000-0000-000000000000')
    );
    expect(result).toBeNull();
  });

  runDb('only returns enabled libraries', async () => {
    const { deviceId } = await seedDeviceWithOnedrivePolicy({
      base: { kfmSilentOptIn: false },
      libraries: [
        { libraryId: 'lib-on', displayName: 'Enabled', targetingMode: 'everyone', enabled: true },
        { libraryId: 'lib-off', displayName: 'Disabled', targetingMode: 'everyone', enabled: false },
      ],
    });

    const cfg = await withSystemDbAccessContext(() => buildOnedriveHelperConfigUpdate(deviceId));
    expect(cfg).not.toBeNull();
    expect(cfg!.libraries).toHaveLength(1);
    expect(cfg!.libraries[0]!.libraryId).toBe('lib-on');
  });

  runDb('closest-level-wins: a device-level assignment beats an organization-level one', async () => {
    const { deviceId, orgId } = await seedDeviceWithOnedrivePolicy({ base: null, libraries: [] });
    // Two competing policies for the same device: org-level vs device-level.
    // Device is the closer level, so its config must win regardless of priority.
    await attachOnedrivePolicy({ orgId, level: 'organization', targetId: orgId, priority: 1, marker: 'org-loses', kfmSilentOptIn: false });
    await attachOnedrivePolicy({ orgId, level: 'device', targetId: deviceId, priority: 99, marker: 'device-wins', kfmSilentOptIn: true });

    const cfg = await withSystemDbAccessContext(() => buildOnedriveHelperConfigUpdate(deviceId));
    expect(cfg).not.toBeNull();
    expect(cfg!.libraries.map((l) => l.libraryId)).toEqual(['device-wins']);
    expect(cfg!.base.kfmSilentOptIn).toBe(true);
  });

  runDb('same-level tiebreak: the lower priority number wins', async () => {
    const { deviceId, orgId } = await seedDeviceWithOnedrivePolicy({ base: null, libraries: [] });
    // Two org-level assignments at the same level — the lower priority number wins.
    await attachOnedrivePolicy({ orgId, level: 'organization', targetId: orgId, priority: 50, marker: 'high-number-loses', kfmSilentOptIn: false });
    await attachOnedrivePolicy({ orgId, level: 'organization', targetId: orgId, priority: 1, marker: 'low-number-wins', kfmSilentOptIn: true });

    const cfg = await withSystemDbAccessContext(() => buildOnedriveHelperConfigUpdate(deviceId));
    expect(cfg).not.toBeNull();
    expect(cfg!.libraries.map((l) => l.libraryId)).toEqual(['low-number-wins']);
    expect(cfg!.base.kfmSilentOptIn).toBe(true);
  });

  runDb('delivers enabled libraries ordered by sortOrder, not insertion order', async () => {
    // Insert order deliberately differs from sortOrder so a dropped ORDER BY
    // would surface as a mismatch rather than passing by accident.
    const { deviceId } = await seedDeviceWithOnedrivePolicy({
      base: {},
      libraries: [
        { libraryId: 'lib-third', displayName: 'Third', sortOrder: 2 },
        { libraryId: 'lib-first', displayName: 'First', sortOrder: 0 },
        { libraryId: 'lib-second', displayName: 'Second', sortOrder: 1 },
      ],
    });

    const cfg = await withSystemDbAccessContext(() => buildOnedriveHelperConfigUpdate(deviceId));
    expect(cfg).not.toBeNull();
    expect(cfg!.libraries.map((l) => l.libraryId)).toEqual(['lib-first', 'lib-second', 'lib-third']);
  });

  runDb('returns correct base defaults when minimal settings seeded', async () => {
    const { deviceId } = await seedDeviceWithOnedrivePolicy({
      base: {},
      libraries: [],
    });

    const cfg = await withSystemDbAccessContext(() => buildOnedriveHelperConfigUpdate(deviceId));
    expect(cfg).not.toBeNull();
    // Schema defaults: silentAccountConfig=true, filesOnDemand=true, kfmSilentOptIn=false
    expect(cfg!.base.silentAccountConfig).toBe(true);
    expect(cfg!.base.filesOnDemand).toBe(true);
    expect(cfg!.base.kfmSilentOptIn).toBe(false);
    expect(cfg!.libraries).toHaveLength(0);
  });

  runDb('tags graph_group libraries with allowed UPNs from reported sign-ins', async () => {
    const { deviceId, orgId } = await seedDeviceWithOnedrivePolicy({
      base: {},
      libraries: [
        { libraryId: 'lib-fin', displayName: 'Finance', targetingMode: 'graph_group', groupId: 'g-fin' },
        { libraryId: 'lib-all', displayName: 'Company', targetingMode: 'everyone' },
      ],
    });
    await seedSignedInUpns(deviceId, orgId, ['todd@contoso.com', 'other@contoso.com']);
    vi.mocked(resolveUserGroupMembershipCached).mockImplementation(async (_orgId, upn) => ({
      kind: 'ok',
      data: { groupIds: upn === 'todd@contoso.com' ? ['g-fin', 'g-x'] : ['g-x'] },
    }));

    const cfg = await withSystemDbAccessContext(() => buildOnedriveHelperConfigUpdate(deviceId));

    const fin = cfg!.libraries.find((l) => l.libraryId === 'lib-fin')!;
    expect(fin.allowedUpns).toEqual(['todd@contoso.com']);
    const all = cfg!.libraries.find((l) => l.libraryId === 'lib-all')!;
    expect(all.allowedUpns).toEqual([]);
  });

  runDb('does not call Graph when the policy has no graph_group libraries', async () => {
    const { deviceId, orgId } = await seedDeviceWithOnedrivePolicy({
      base: {},
      libraries: [{ libraryId: 'lib-all', displayName: 'Company', targetingMode: 'everyone' }],
    });
    await seedSignedInUpns(deviceId, orgId, ['todd@contoso.com']);

    const cfg = await withSystemDbAccessContext(() => buildOnedriveHelperConfigUpdate(deviceId));

    expect(resolveUserGroupMembershipCached).not.toHaveBeenCalled();
    expect(cfg!.libraries[0]!.allowedUpns).toEqual([]);
  });

  runDb('does not call Graph when no UPNs reported', async () => {
    const { deviceId } = await seedDeviceWithOnedrivePolicy({
      base: {},
      libraries: [
        { libraryId: 'lib-fin', displayName: 'Finance', targetingMode: 'graph_group', groupId: 'g-fin' },
      ],
    });

    const cfg = await withSystemDbAccessContext(() => buildOnedriveHelperConfigUpdate(deviceId));

    expect(resolveUserGroupMembershipCached).not.toHaveBeenCalled();
    expect(cfg!.libraries[0]!.allowedUpns).toEqual([]);
  });

  runDb('graph_group with only groupName stays untagged', async () => {
    const { deviceId, orgId } = await seedDeviceWithOnedrivePolicy({
      base: {},
      libraries: [
        { libraryId: 'lib-fin', displayName: 'Finance', targetingMode: 'graph_group', groupName: 'Finance' },
      ],
    });
    await seedSignedInUpns(deviceId, orgId, ['todd@contoso.com']);

    const cfg = await withSystemDbAccessContext(() => buildOnedriveHelperConfigUpdate(deviceId));

    expect(resolveUserGroupMembershipCached).not.toHaveBeenCalled();
    expect(cfg!.libraries[0]!.allowedUpns).toEqual([]);
  });

  runDb('Graph error leaves the library untagged (fail closed)', async () => {
    const { deviceId, orgId } = await seedDeviceWithOnedrivePolicy({
      base: {},
      libraries: [
        { libraryId: 'lib-fin', displayName: 'Finance', targetingMode: 'graph_group', groupId: 'g-fin' },
      ],
    });
    await seedSignedInUpns(deviceId, orgId, ['failed@contoso.com', 'member@contoso.com']);
    vi.mocked(resolveUserGroupMembershipCached).mockImplementation(async (_orgId, upn) =>
      upn === 'failed@contoso.com'
        ? { kind: 'error', code: 'graph_unavailable', message: 'Graph unavailable' }
        : { kind: 'ok', data: { groupIds: ['g-fin'] } }
    );

    const cfg = await withSystemDbAccessContext(() => buildOnedriveHelperConfigUpdate(deviceId));

    expect(cfg!.libraries[0]!.allowedUpns).toEqual(['member@contoso.com']);
  });

  runDb('case-variant duplicate UPNs dedupe to one entry and one Graph resolution', async () => {
    const { deviceId, orgId } = await seedDeviceWithOnedrivePolicy({
      base: {},
      libraries: [
        { libraryId: 'lib-fin', displayName: 'Finance', targetingMode: 'graph_group', groupId: 'g-fin' },
      ],
    });
    await seedSignedInUpns(deviceId, orgId, ['Todd@contoso.com', 'todd@contoso.com']);
    vi.mocked(resolveUserGroupMembershipCached).mockResolvedValue({
      kind: 'ok', data: { groupIds: ['g-fin'] },
    });

    const cfg = await withSystemDbAccessContext(() => buildOnedriveHelperConfigUpdate(deviceId));

    expect(cfg!.libraries[0]!.allowedUpns).toEqual(['Todd@contoso.com']); // first occurrence's casing
    expect(resolveUserGroupMembershipCached).toHaveBeenCalledTimes(1);
  });

  runDb('multiple matching UPNs all land in allowedUpns', async () => {
    const { deviceId, orgId } = await seedDeviceWithOnedrivePolicy({
      base: {},
      libraries: [
        { libraryId: 'lib-fin', displayName: 'Finance', targetingMode: 'graph_group', groupId: 'g-fin' },
      ],
    });
    await seedSignedInUpns(deviceId, orgId, ['a@contoso.com', 'b@contoso.com']);
    vi.mocked(resolveUserGroupMembershipCached).mockResolvedValue({
      kind: 'ok', data: { groupIds: ['g-fin'] },
    });

    const cfg = await withSystemDbAccessContext(() => buildOnedriveHelperConfigUpdate(deviceId));

    expect(cfg!.libraries[0]!.allowedUpns).toEqual(['a@contoso.com', 'b@contoso.com']);
  });

  // #2336: the per-UPN Graph resolutions used to run strictly one at a time.
  // A multi-session host (RDS/VDI) reports one UPN per logged-on user, and
  // serialized round-trips sum into the 15s tagging budget fast enough that the
  // last users go untagged — their libraries then silently never mount. They
  // now run through a small fixed-size pool.
  runDb('resolves the per-UPN Graph memberships concurrently, capped, and order-stably', async () => {
    const upns = ['a@contoso.com', 'b@contoso.com', 'c@contoso.com', 'd@contoso.com', 'e@contoso.com', 'f@contoso.com'];
    const { deviceId, orgId } = await seedDeviceWithOnedrivePolicy({
      base: {},
      libraries: [
        { libraryId: 'lib-fin', displayName: 'Finance', targetingMode: 'graph_group', groupId: 'g-fin' },
      ],
    });
    await seedSignedInUpns(deviceId, orgId, upns);

    let inFlight = 0;
    let peakInFlight = 0;
    // Each call parks on a macrotask before resolving, so a serialized
    // implementation can never show more than one call in flight at a time —
    // making peakInFlight > 1 real evidence of overlap rather than an artifact
    // of already-resolved promises.
    vi.mocked(resolveUserGroupMembershipCached).mockImplementation(async () => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return { kind: 'ok', data: { groupIds: ['g-fin'] } };
    });

    const cfg = await withSystemDbAccessContext(() => buildOnedriveHelperConfigUpdate(deviceId));

    expect(resolveUserGroupMembershipCached).toHaveBeenCalledTimes(upns.length);
    expect(peakInFlight).toBeGreaterThan(1);
    // Capped on purpose: these calls share one org's Graph token and rate
    // limit, so an unbounded fan-out trades 429s for the latency win.
    expect(peakInFlight).toBeLessThanOrEqual(4);
    // Reported in the ORIGINAL UPN order, not completion order — allowedUpns
    // must be deterministic for a given input however the pool interleaved.
    expect(cfg!.libraries[0]!.allowedUpns).toEqual(upns);
  });

  runDb('group id matching is brace/case-insensitive (stored {UPPER} vs Graph lower)', async () => {
    const { deviceId, orgId } = await seedDeviceWithOnedrivePolicy({
      base: {},
      libraries: [
        {
          libraryId: 'lib-fin', displayName: 'Finance', targetingMode: 'graph_group',
          groupId: '{ABCDEF01-2345-6789-ABCD-EF0123456789}',
        },
      ],
    });
    await seedSignedInUpns(deviceId, orgId, ['todd@contoso.com']);
    vi.mocked(resolveUserGroupMembershipCached).mockResolvedValue({
      kind: 'ok', data: { groupIds: ['abcdef01-2345-6789-abcd-ef0123456789'] },
    });

    const cfg = await withSystemDbAccessContext(() => buildOnedriveHelperConfigUpdate(deviceId));

    expect(cfg!.libraries[0]!.allowedUpns).toEqual(['todd@contoso.com']);
  });

  runDb('corrupt (non-array) signed_in_upns jsonb degrades to no tagging without throwing', async () => {
    const { deviceId, orgId } = await seedDeviceWithOnedrivePolicy({
      base: {},
      libraries: [
        { libraryId: 'lib-fin', displayName: 'Finance', targetingMode: 'graph_group', groupId: 'g-fin' },
        { libraryId: 'lib-all', displayName: 'Company', targetingMode: 'everyone' },
      ],
    });
    // zod protects ingest, so corrupt the column out-of-band.
    await seedSignedInUpns(deviceId, orgId, []);
    await withSystemDbAccessContext(() =>
      db.execute(sql`UPDATE onedrive_device_state SET signed_in_upns = '"oops"'::jsonb WHERE device_id = ${deviceId}`)
    );

    const cfg = await withSystemDbAccessContext(() => buildOnedriveHelperConfigUpdate(deviceId));

    expect(resolveUserGroupMembershipCached).not.toHaveBeenCalled();
    expect(cfg!.libraries).toHaveLength(2); // delivery of the everyone library survives
    expect(cfg!.libraries.every((l) => l.allowedUpns.length === 0)).toBe(true);
  });
});

// ============================================================================
// Full round-trip: heartbeat reports UPNs AND receives tagged delivery in the
// same response (proves the ingest-before-delivery ordering across the
// #1105 post-transaction hoist, and pins the onedrive_helper_settings wire key).
// ============================================================================

describe('heartbeat round-trip: UPN ingest → tagged config delivery', () => {
  beforeEach(() => {
    vi.mocked(resolveUserGroupMembershipCached).mockReset();
  });

  runDb('response configUpdate carries allowedUpns derived from the UPNs reported in that same heartbeat', async () => {
    const { agentId, agentToken } = await seedDeviceWithOnedrivePolicy({
      base: {},
      libraries: [
        { libraryId: 'lib-fin', displayName: 'Finance', targetingMode: 'graph_group', groupId: 'g-fin' },
        { libraryId: 'lib-all', displayName: 'Company', targetingMode: 'everyone' },
      ],
    });
    vi.mocked(resolveUserGroupMembershipCached).mockResolvedValue({
      kind: 'ok', data: { groupIds: ['g-fin'] },
    });

    const app = buildHeartbeatApp();
    const res = await app.request(`/${agentId}/heartbeat`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${agentToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        status: 'ok',
        agentVersion: '1.0.0-test',
        onedriveDeviceState: {
          signedIn: true,
          filesOnDemandOn: true,
          kfmFolderStates: {},
          mountedLibraries: [],
          entitledLibraries: [],
          driftEntries: [],
          signedInUpns: ['todd@contoso.com'],
        },
      }),
    });

    expect(res.status, `heartbeat returned ${res.status}: ${await res.clone().text()}`).toBe(200);
    const body = (await res.json()) as {
      configUpdate: { onedrive_helper_settings?: { libraries: Array<{ libraryId: string; allowedUpns: string[] }> } } | null;
    };
    const settings = body.configUpdate?.onedrive_helper_settings;
    expect(settings, 'configUpdate must carry onedrive_helper_settings').toBeDefined();
    const fin = settings!.libraries.find((l) => l.libraryId === 'lib-fin')!;
    expect(fin.allowedUpns).toEqual(['todd@contoso.com']);
    const all = settings!.libraries.find((l) => l.libraryId === 'lib-all')!;
    expect(all.allowedUpns).toEqual([]);
  });
});

// ============================================================================
// Task 9: Heartbeat ingest — persisting onedriveDeviceState
// ============================================================================

describe('heartbeat ingest: onedriveDeviceState', () => {
  runDb('persists reported onedrive device state via heartbeat (insert)', async () => {
    const { deviceId, agentId, agentToken } = await seedDeviceWithOnedrivePolicy({
      base: null,
      libraries: [],
    });

    const app = buildHeartbeatApp();
    const res = await app.request(`/${agentId}/heartbeat`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${agentToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        status: 'ok',
        agentVersion: '1.0.0-test',
        onedriveDeviceState: {
          signedIn: true,
          filesOnDemandOn: true,
          kfmFolderStates: { Documents: 'redirected' },
          mountedLibraries: ['lib-all'],
          entitledLibraries: ['lib-all'],
          driftEntries: [],
        },
      }),
    });

    expect(res.status, `heartbeat returned ${res.status}: ${await res.text()}`).toBe(200);

    const [row] = await withSystemDbAccessContext(() =>
      db.select().from(onedriveDeviceState).where(eq(onedriveDeviceState.deviceId, deviceId))
    );
    expect(row, 'onedrive_device_state row should exist after heartbeat').toBeDefined();
    expect(row!.signedIn).toBe(true);
    expect(row!.filesOnDemandOn).toBe(true);
    expect(row!.mountedLibraries).toEqual(['lib-all']);
    expect(row!.kfmFolderStates).toEqual({ Documents: 'redirected' });
  });

  runDb('second heartbeat updates (not duplicates) the state row', async () => {
    const { deviceId, agentId, agentToken } = await seedDeviceWithOnedrivePolicy({
      base: null,
      libraries: [],
    });

    const app = buildHeartbeatApp();

    // First heartbeat — signedIn: true
    await app.request(`/${agentId}/heartbeat`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${agentToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        status: 'ok',
        agentVersion: '1.0.0-test',
        onedriveDeviceState: {
          signedIn: true,
          filesOnDemandOn: false,
          kfmFolderStates: {},
          mountedLibraries: ['lib-v1'],
          entitledLibraries: ['lib-v1'],
          driftEntries: [],
        },
      }),
    });

    // Second heartbeat — signedIn: false, different libraries
    await app.request(`/${agentId}/heartbeat`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${agentToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        status: 'ok',
        agentVersion: '1.0.0-test',
        onedriveDeviceState: {
          signedIn: false,
          filesOnDemandOn: true,
          kfmFolderStates: { Desktop: 'redirected' },
          mountedLibraries: ['lib-v2'],
          entitledLibraries: ['lib-v2'],
          driftEntries: [],
        },
      }),
    });

    const rows = await withSystemDbAccessContext(() =>
      db.select().from(onedriveDeviceState).where(eq(onedriveDeviceState.deviceId, deviceId))
    );
    // Must be exactly one row (upsert, not duplicate insert)
    expect(rows).toHaveLength(1);
    expect(rows[0]!.signedIn).toBe(false);
    expect(rows[0]!.filesOnDemandOn).toBe(true);
    expect(rows[0]!.mountedLibraries).toEqual(['lib-v2']);
  });

  runDb('heartbeat without an onedriveDeviceState field creates no state row', async () => {
    const { deviceId, agentId, agentToken } = await seedDeviceWithOnedrivePolicy({
      base: null,
      libraries: [],
    });

    const app = buildHeartbeatApp();
    const res = await app.request(`/${agentId}/heartbeat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'ok', agentVersion: '1.0.0-test' }),
    });
    expect(res.status, `heartbeat returned ${res.status}: ${await res.text()}`).toBe(200);

    const rows = await withSystemDbAccessContext(() =>
      db.select().from(onedriveDeviceState).where(eq(onedriveDeviceState.deviceId, deviceId))
    );
    expect(rows).toHaveLength(0);
  });

  runDb('malformed onedriveDeviceState is dropped — heartbeat still 200, no row written', async () => {
    const { deviceId, agentId, agentToken } = await seedDeviceWithOnedrivePolicy({
      base: null,
      libraries: [],
    });

    const app = buildHeartbeatApp();
    const res = await app.request(`/${agentId}/heartbeat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        status: 'ok',
        agentVersion: '1.0.0-test',
        // signedIn must be a boolean — this fails the inner object schema, which
        // is `.catch(undefined)`, so the field is dropped rather than 400-ing.
        onedriveDeviceState: { signedIn: 'yes-please', filesOnDemandOn: true },
      }),
    });
    expect(res.status, `heartbeat returned ${res.status}: ${await res.text()}`).toBe(200);

    const rows = await withSystemDbAccessContext(() =>
      db.select().from(onedriveDeviceState).where(eq(onedriveDeviceState.deviceId, deviceId))
    );
    expect(rows).toHaveLength(0);
  });

  runDb('persists signedInUpns, and a follow-up heartbeat without the field resets it to []', async () => {
    const { deviceId, agentId, agentToken } = await seedDeviceWithOnedrivePolicy({
      base: null,
      libraries: [],
    });

    const app = buildHeartbeatApp();

    // First heartbeat — reports signed-in UPNs.
    const res1 = await app.request(`/${agentId}/heartbeat`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${agentToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        status: 'ok',
        agentVersion: '1.0.0-test',
        onedriveDeviceState: {
          signedIn: true,
          filesOnDemandOn: true,
          kfmFolderStates: {},
          mountedLibraries: ['lib-all'],
          entitledLibraries: ['lib-all'],
          signedInUpns: ['Todd@example.com', 'second@example.com'],
          driftEntries: [],
        },
      }),
    });
    expect(res1.status, `heartbeat returned ${res1.status}: ${await res1.text()}`).toBe(200);

    const [row1] = await withSystemDbAccessContext(() =>
      db.select().from(onedriveDeviceState).where(eq(onedriveDeviceState.deviceId, deviceId))
    );
    expect(row1, 'onedrive_device_state row should exist after heartbeat').toBeDefined();
    expect(row1!.signedInUpns).toEqual(['Todd@example.com', 'second@example.com']);

    // Second heartbeat — omits signedInUpns entirely; the zod default must
    // reset the stored value to [] rather than leaving the stale UPNs behind.
    const res2 = await app.request(`/${agentId}/heartbeat`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${agentToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        status: 'ok',
        agentVersion: '1.0.0-test',
        onedriveDeviceState: {
          signedIn: true,
          filesOnDemandOn: true,
          kfmFolderStates: {},
          mountedLibraries: ['lib-all'],
          entitledLibraries: ['lib-all'],
          driftEntries: [],
        },
      }),
    });
    expect(res2.status, `heartbeat returned ${res2.status}: ${await res2.text()}`).toBe(200);

    const [row2] = await withSystemDbAccessContext(() =>
      db.select().from(onedriveDeviceState).where(eq(onedriveDeviceState.deviceId, deviceId))
    );
    expect(row2, 'onedrive_device_state row should still exist after second heartbeat').toBeDefined();
    expect(row2!.signedInUpns).toEqual([]);
  });
});

// ============================================================================
// Heartbeat ingest: every list, map and string of onedriveDeviceState is
// bounded (db/schema/onedriveStateBounds.ts). A list or map over its bound is
// stored as JSON null (unknown: its count is NULL), replacing what the row held,
// and the rest of the report is stored; a report at every bound is stored
// whole, and the stored counts are its exact entry counts.
// ============================================================================

describe('heartbeat ingest: onedriveDeviceState field bounds', () => {
  const strings = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => `${prefix}-${i}`);
  const report = {
    signedIn: true,
    filesOnDemandOn: true,
    oneDriveVersion: '24.1.0.1',
    kfmFolderStates: { Desktop: 'redirected', Documents: 'redirected', Pictures: 'not_redirected' },
    mountedLibraries: ['C:\\Users\\u\\Contoso\\Finance', 'C:\\Users\\u\\Contoso\\HR'],
    entitledLibraries: ['lib-fin', 'lib-hr', 'lib-ops'],
    driftEntries: [{ libraryId: 'lib-ops', displayName: 'Operations', reason: 'not_mounted' }],
    signedInUpns: ['u@contoso.com'],
  };
  const COUNTS = { kfm_folder_count: 3, kfm_redirected_count: 2, mounted_library_count: 2, entitled_library_count: 3, drift_entry_count: 1 };

  async function send(agentId: string, agentToken: string, state: Record<string, unknown>) {
    const res = await buildHeartbeatApp().request(`/${agentId}/heartbeat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'ok', agentVersion: '1.0.0-test', onedriveDeviceState: state }),
    });
    expect(res.status, `heartbeat returned ${res.status}: ${await res.text()}`).toBe(200);
  }

  async function storedRow(deviceId: string) {
    const [row] = await withSystemDbAccessContext(() =>
      db.select().from(onedriveDeviceState).where(eq(onedriveDeviceState.deviceId, deviceId)));
    expect(row, 'the state row is stored').toBeDefined();
    const [raw] = await withSystemDbAccessContext(() => db.execute(sql`
      SELECT kfm_folder_count, kfm_redirected_count, mounted_library_count, entitled_library_count, drift_entry_count,
             jsonb_typeof(kfm_folder_states) AS kfm_type, jsonb_typeof(mounted_libraries) AS mounted_type,
             jsonb_typeof(entitled_libraries) AS entitled_type, jsonb_typeof(drift_entries) AS drift_type
        FROM onedrive_device_state WHERE device_id = ${deviceId}::uuid`)) as unknown as Array<Record<string, number | string | null>>;
    const { kfm_type, mounted_type, entitled_type, drift_type, ...counts } = raw!;
    return { row: row!, counts, types: { kfm_type, mounted_type, entitled_type, drift_type } };
  }

  async function beat(state: Record<string, unknown>) {
    const { deviceId, agentId, agentToken } = await seedDeviceWithOnedrivePolicy({ base: null, libraries: [] });
    await send(agentId, agentToken, state);
    return storedRow(deviceId);
  }

  const stored = (row: typeof onedriveDeviceState.$inferSelect) => ({
    signedIn: row.signedIn,
    filesOnDemandOn: row.filesOnDemandOn,
    oneDriveVersion: row.oneDriveVersion,
    kfmFolderStates: row.kfmFolderStates,
    mountedLibraries: row.mountedLibraries,
    entitledLibraries: row.entitledLibraries,
    driftEntries: row.driftEntries,
    signedInUpns: row.signedInUpns,
  });

  runDb('a report with one oversized list stores it as unknown (JSON null, a NULL count) and stores the other fields', async () => {
    const { row, counts, types } = await beat({ ...report, mountedLibraries: strings(20_001, 'C:\\m') });
    expect(stored(row)).toEqual({ ...report, mountedLibraries: null });
    expect(types.mounted_type).toBe('null');
    expect(counts).toEqual({ ...COUNTS, mounted_library_count: null });
  });

  runDb('an oversized folder map, drift entry or entitled list is stored as unknown; an oversized version as no version', async () => {
    const { row, counts, types } = await beat({
      ...report,
      kfmFolderStates: Object.fromEntries(strings(65, 'F').map((name) => [name, 'redirected'])),
      driftEntries: [{ libraryId: 'l'.repeat(1025), displayName: 'x', reason: 'not_mounted' }],
      entitledLibraries: strings(1001, 'lib'),
      oneDriveVersion: 'v'.repeat(65),
    });
    expect(stored(row)).toEqual({ ...report, kfmFolderStates: null, driftEntries: null, entitledLibraries: null, oneDriveVersion: null });
    expect(types).toEqual({ kfm_type: 'null', mounted_type: 'array', entitled_type: 'null', drift_type: 'null' });
    expect(counts).toEqual({ kfm_folder_count: null, kfm_redirected_count: null, mounted_library_count: 2, entitled_library_count: null, drift_entry_count: null });
  });

  runDb('an oversized field replaces what the row held for it with unknown', async () => {
    const { deviceId, agentId, agentToken } = await seedDeviceWithOnedrivePolicy({ base: null, libraries: [] });
    await send(agentId, agentToken, report);
    expect((await storedRow(deviceId)).counts).toEqual(COUNTS);
    await send(agentId, agentToken, { ...report, driftEntries: strings(1001, 'lib').map((libraryId) => ({ libraryId })) });
    const { row, counts } = await storedRow(deviceId);
    expect(stored(row)).toEqual({ ...report, driftEntries: null });
    expect(counts).toEqual({ ...COUNTS, drift_entry_count: null });
  });

  runDb('a report at every bound is stored whole and counted exactly', async () => {
    const atBound = {
      ...report,
      oneDriveVersion: 'v'.repeat(64),
      kfmFolderStates: Object.fromEntries(strings(64, 'F').map((name, i) => [name, i % 2 ? 'redirected' : 'not_redirected'])),
      mountedLibraries: [...strings(19_999, 'C:\\m'), 'm'.repeat(1024)],
      entitledLibraries: [...strings(999, 'lib'), 'e'.repeat(1024)],
      driftEntries: strings(1000, 'lib').map((libraryId) => ({ libraryId, displayName: libraryId, reason: 'not_mounted' })),
    };
    const { row, counts } = await beat(atBound);
    expect(stored(row)).toEqual(atBound);
    expect(counts).toEqual({ kfm_folder_count: 64, kfm_redirected_count: 32, mounted_library_count: 20_000, entitled_library_count: 1000, drift_entry_count: 1000 });
  });
});
