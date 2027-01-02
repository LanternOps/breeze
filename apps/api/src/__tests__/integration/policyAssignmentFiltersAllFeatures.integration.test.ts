/**
 * An assignment's role and OS filters decide which devices get its settings:
 * Privileged Access, Breeze Assist, OneDrive and Warranty. For each of these
 * features, at an organization, a site, a device group and a
 * partner target, with a role filter and with an OS filter:
 *  - a device inside the filter gets the filtered assignment's settings;
 *  - a device outside it falls back to the next assignment that applies (an
 *    unfiltered partner-level policy) or, at the partner target, to the
 *    feature's default;
 *  - what the agent is sent (the device's own reads in the system and in the
 *    heartbeat's organization context, and the heartbeat's policy set), the
 *    server's own reads and the effective configuration all agree.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { HP_CMSL_EULA_ID } from '@breeze/shared/validators';
import { describe, expect, it } from 'vitest';
import { deviceGroupMemberships, deviceGroups, devices } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import {
  buildOnedriveHelperConfigUpdate,
  buildPamConfigUpdate,
  buildWarrantyConfigUpdate,
} from '../../routes/agents/helpers';
import { resolveEffectiveConfig } from '../../services/configurationPolicy';
import { loadDeviceHierarchy } from '../../services/deviceHierarchy';
import { loadDevicePolicySet, withPolicySet, type DevicePolicySetOpts } from '../../services/devicePolicySet';
import { resolveHelperPermissionLevelForDevice } from '../../services/helperPermissions';
import { buildHelperConfigUpdate } from '../../services/helperSettings';
import { countUacInterception } from '../../services/uacInterceptionCount';
import { resolveEffectiveWarrantyInlineSettings } from '../../services/warrantyPolicyResolution';
import { createOrganization, createPartner, createSite } from './db-utils';
import { dropDeviceRedisCaches, inOrg, seedDevice, seedPolicy, sys, type SeedLink } from './policySetFixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

type Outcome = 'filtered' | 'fallback' | 'default';
type FeatureType = 'pam' | 'helper' | 'onedrive_helper' | 'warranty';
type TargetLevel = 'organization' | 'site' | 'device_group' | 'partner';

interface World {
  partnerId: string;
  orgId: string;
  siteId: string;
  groupId: string;
  /** Windows workstation, Windows server, macOS workstation. */
  devices: { winWorkstation: string; winServer: string; macWorkstation: string };
  osTypes: Record<string, string>;
}

async function seedWorld(): Promise<World> {
  const partner = (await createPartner())!;
  const org = (await createOrganization({ partnerId: partner.id }))!;
  const site = (await createSite({ orgId: org.id }))!;
  const winWorkstation = await seedDevice(org.id, site.id, 'win-ws');
  const winServer = await seedDevice(org.id, site.id, 'win-srv');
  const macWorkstation = await seedDevice(org.id, site.id, 'mac-ws', 'macos');
  const admin = getTestDb();
  await admin.update(devices).set({ deviceRole: 'server' }).where(eq(devices.id, winServer));
  const [group] = await admin.insert(deviceGroups)
    .values({ orgId: org.id, name: `filters ${randomUUID().slice(0, 8)}`, type: 'static' }).returning();
  await admin.insert(deviceGroupMemberships).values([winWorkstation, winServer, macWorkstation].map((deviceId) => ({
    groupId: group!.id, deviceId, orgId: org.id, addedBy: 'manual' as const,
  })));
  return {
    partnerId: partner.id, orgId: org.id, siteId: site.id, groupId: group!.id,
    devices: { winWorkstation, winServer, macWorkstation },
    osTypes: { [winWorkstation]: 'windows', [winServer]: 'windows', [macWorkstation]: 'macos' },
  };
}

function orgAuth(orgId: string, partnerId: string): AuthContext {
  return {
    user: { id: randomUUID(), email: 'org@example.com', name: 'Org User', isPlatformAdmin: false },
    token: {} as never,
    partnerId,
    orgId,
    scope: 'organization',
    accessibleOrgIds: [orgId],
    orgCondition: (col: unknown) => eq(col as never, orgId),
    canAccessOrg: (id: string) => id === orgId,
  } as unknown as AuthContext;
}

interface FeatureCase {
  featureType: FeatureType;
  /** OneDrive settings are organization-owned only. */
  orgOwnedOnly: boolean;
  link(outcome: 'filtered' | 'fallback', orgId: string): SeedLink;
  /** What the agent is sent for the device. */
  push(w: World, deviceId: string, opts?: DevicePolicySetOpts): Promise<unknown>;
  expectPush(answer: unknown, outcome: Outcome): void;
  /** The server's own read for the device, where the feature has one beside the push. */
  server?(w: World, deviceId: string): Promise<unknown>;
  expectServer?(answer: unknown, outcome: Outcome): void;
}

const CONSENT = { acceptedByUserId: 'filters-user', acceptedAt: '2026-09-10T00:00:00.000Z', eulaId: HP_CMSL_EULA_ID };

const FEATURES: FeatureCase[] = [
  {
    featureType: 'pam',
    orgOwnedOnly: false,
    link: (outcome) => ({ featureType: 'pam', inlineSettings: { uacInterceptionEnabled: outcome === 'filtered' } }),
    push: (_w, deviceId, opts) => buildPamConfigUpdate(deviceId, { ...opts, skipCacheWrite: true }),
    // No organization setting: the default is off, like the fallback policy.
    expectPush: (answer, outcome) => expect(answer).toEqual({ uacInterceptionEnabled: outcome === 'filtered' }),
  },
  {
    featureType: 'helper',
    orgOwnedOnly: false,
    link: (outcome) => ({ featureType: 'helper', inlineSettings: outcome === 'filtered'
      ? { enabled: true, portalUrl: 'https://filtered.example', permissionLevel: 'extended' }
      : { enabled: true, portalUrl: 'https://fallback.example', permissionLevel: 'basic' } }),
    push: (w, deviceId, opts) => buildHelperConfigUpdate(deviceId, w.orgId, { ...opts, skipCacheRead: true, skipCacheWrite: true }),
    expectPush: (answer, outcome) => {
      if (outcome === 'default') {
        expect(answer).toMatchObject({ enabled: false });
        expect(answer).not.toHaveProperty('portalUrl');
      } else {
        expect(answer).toMatchObject({ enabled: true, portalUrl: `https://${outcome}.example` });
      }
    },
    server: (_w, deviceId) => resolveHelperPermissionLevelForDevice(deviceId),
    expectServer: (answer, outcome) =>
      expect(answer).toBe(outcome === 'filtered' ? 'extended' : outcome === 'fallback' ? 'basic' : 'standard'),
  },
  {
    featureType: 'onedrive_helper',
    orgOwnedOnly: true,
    link: (outcome, orgId) => ({
      featureType: 'onedrive_helper', orgId, filesOnDemand: outcome === 'filtered',
      libraryName: outcome === 'filtered' ? 'Filtered Docs' : 'Fallback Docs',
    }),
    push: (_w, deviceId, opts) => buildOnedriveHelperConfigUpdate(deviceId, opts),
    expectPush: (answer, outcome) => {
      if (outcome === 'default') {
        expect(answer).toBeNull();
        return;
      }
      expect(answer).toMatchObject({
        base: { filesOnDemand: outcome === 'filtered' },
        libraries: [expect.objectContaining({ displayName: outcome === 'filtered' ? 'Filtered Docs' : 'Fallback Docs' })],
      });
    },
  },
  {
    featureType: 'warranty',
    orgOwnedOnly: false,
    link: (outcome) => ({ featureType: 'warranty', inlineSettings: outcome === 'filtered'
      ? { enabled: true, warnDays: 91, criticalDays: 31, hpCmsl: { enabled: true, consent: CONSENT } }
      : { enabled: true, warnDays: 45, criticalDays: 10 } }),
    push: (_w, deviceId, opts) => buildWarrantyConfigUpdate(deviceId, opts),
    expectPush: (answer, outcome) => expect(answer).toEqual({ hpCmslOptedIn: outcome === 'filtered' }),
    // The warranty alerting reads the same link without the heartbeat's set.
    server: (_w, deviceId) => resolveEffectiveWarrantyInlineSettings(deviceId),
    expectServer: (answer, outcome) => {
      if (outcome === 'default') expect(answer).toBeUndefined();
      else expect(answer).toMatchObject({ warnDays: outcome === 'filtered' ? 91 : 45 });
    },
  },
];

const FILTERS: Array<{ name: string; filter: { roleFilter?: string[]; osFilter?: string[] }; inside: (w: World) => string[] }> = [
  { name: 'role filter', filter: { roleFilter: ['server'] }, inside: (w) => [w.devices.winServer] },
  { name: 'OS filter', filter: { osFilter: ['macos'] }, inside: (w) => [w.devices.macWorkstation] },
];

const LEVELS: TargetLevel[] = ['organization', 'site', 'device_group', 'partner'];

function targetIdFor(w: World, level: TargetLevel): string {
  return level === 'organization' ? w.orgId : level === 'site' ? w.siteId : level === 'device_group' ? w.groupId : w.partnerId;
}

/** The agent's answer three ways; all three must agree. */
async function pushThreeWays(f: FeatureCase, w: World, deviceId: string): Promise<unknown> {
  await dropDeviceRedisCaches(deviceId);
  const legacySystem = await sys(() => f.push(w, deviceId));
  await dropDeviceRedisCaches(deviceId);
  const legacyOrg = await inOrg(w.orgId, w.partnerId, () => f.push(w, deviceId));
  await dropDeviceRedisCaches(deviceId);
  const viaSet = await inOrg(w.orgId, w.partnerId, async () => {
    const hierarchy = await loadDeviceHierarchy(deviceId);
    return f.push(w, deviceId, withPolicySet(await loadDevicePolicySet(hierarchy!), hierarchy));
  });
  await dropDeviceRedisCaches(deviceId);
  expect(legacyOrg, `${f.featureType}: own reads in the organization context`).toEqual(legacySystem);
  expect(viaSet, `${f.featureType}: heartbeat policy set`).toEqual(legacySystem);
  return legacySystem;
}

describe('helper: a role that the agent reported, other than workstation or server', () => {
  const helper = FEATURES.find((f) => f.featureType === 'helper')!;

  runDb.each([
    ['auto', 'nas', false], ['auto', 'unknown', false], ['manual', 'nas', true], ['auto', 'server', true],
  ] as const)('set by "%s" to %s: the device leaves the workstation assignment %s', async (deviceRoleSource, deviceRole, leaves) => {
    const w = await seedWorld();
    const owner = { orgId: w.orgId, partnerId: null };
    const policy = (enabled: boolean, permissionLevel: string) => ({ featureType: 'helper' as const, inlineSettings: { enabled, permissionLevel } });
    await seedPolicy({ owner, links: [policy(false, 'basic')], assignments: [{ level: 'site', targetId: w.siteId, roleFilter: ['workstation'] }] });
    await seedPolicy({ owner, links: [policy(true, 'extended')], assignments: [{ level: 'organization', targetId: w.orgId }] });
    const deviceId = w.devices.winWorkstation;
    await getTestDb().update(devices).set({ deviceRole, deviceRoleSource }).where(eq(devices.id, deviceId));

    expect(await pushThreeWays(helper, w, deviceId)).toMatchObject({ enabled: leaves });
    expect(await sys(() => resolveHelperPermissionLevelForDevice(deviceId))).toBe(leaves ? 'extended' : 'basic');
  });

  runDb.each([
    ['unknown', 'a stricter assignment for the reported role', ['unknown'], false],
    ['unknown', 'a wider assignment for the reported role', ['unknown'], true],
    ['nas', 'a wider assignment for workstations', ['workstation'], true],
  ] as const)('%s, %s: the stricter of the two settings holds', async (deviceRole, _which, roleFilter, wider) => {
    const w = await seedWorld();
    const owner = { orgId: w.orgId, partnerId: null };
    const policy = (wide: boolean) => ({ featureType: 'helper' as const, inlineSettings: wide
      ? { enabled: true, showOpenPortal: true, showDeviceInfo: true, showRequestSupport: true, permissionLevel: 'extended' }
      : { enabled: true, showOpenPortal: false, showDeviceInfo: false, showRequestSupport: true, permissionLevel: 'basic' } });
    await seedPolicy({ owner, links: [policy(wider)], assignments: [{ level: 'site', targetId: w.siteId, roleFilter: [...roleFilter] }] });
    await seedPolicy({ owner, links: [policy(!wider)], assignments: [{ level: 'organization', targetId: w.orgId }] });
    const deviceId = w.devices.winWorkstation;
    await getTestDb().update(devices).set({ deviceRole, deviceRoleSource: 'auto' }).where(eq(devices.id, deviceId));

    expect(await pushThreeWays(helper, w, deviceId)).toMatchObject({ enabled: true, showOpenPortal: false, showDeviceInfo: false, showRequestSupport: true });
    expect(await sys(() => resolveHelperPermissionLevelForDevice(deviceId))).toBe('basic');
  });

  runDb.each([['workstation'], ['nas']])('no assignment but one for %s devices: a device that reports "nas" gets what the organization gives without one', async (role) => {
    const w = await seedWorld();
    await seedPolicy({
      owner: { orgId: w.orgId, partnerId: null },
      links: [{ featureType: 'helper', inlineSettings: { enabled: true, permissionLevel: 'extended' } }],
      assignments: [{ level: 'organization', targetId: w.orgId, roleFilter: [role] }],
    });
    const deviceId = w.devices.winWorkstation;
    await getTestDb().update(devices).set({ deviceRole: 'nas', deviceRoleSource: 'auto' }).where(eq(devices.id, deviceId));

    // Assist is off for this organization where no policy applies.
    expect(await pushThreeWays(helper, w, deviceId)).toMatchObject({ enabled: false });
    expect(await sys(() => resolveHelperPermissionLevelForDevice(deviceId))).toBe('standard');
  });
});

for (const f of FEATURES) {
  describe(`${f.featureType}: an assignment's role and OS filters decide which devices get its settings`, () => {
    for (const level of LEVELS) {
      for (const filter of FILTERS) {
        runDb(`${level} target with a ${filter.name}`, async () => {
          const w = await seedWorld();
          const orgOwner = { orgId: w.orgId, partnerId: null };
          const partnerOwner = f.orgOwnedOnly ? orgOwner : { orgId: null, partnerId: w.partnerId };
          const filteredPolicy = await seedPolicy({
            owner: level === 'partner' ? partnerOwner : orgOwner,
            links: [f.link('filtered', w.orgId)],
            assignments: [{ level, targetId: targetIdFor(w, level), ...filter.filter }],
          });
          // The next assignment that applies: an unfiltered partner-level policy,
          // except at the partner target itself, where the default applies.
          const fallbackPolicy = level === 'partner' ? null : await seedPolicy({
            owner: partnerOwner,
            links: [f.link('fallback', w.orgId)],
            assignments: [{ level: 'partner', targetId: w.partnerId }],
          });

          const inside = new Set<string>(filter.inside(w));
          const outsideOutcome: Outcome = fallbackPolicy ? 'fallback' : 'default';
          const auth = orgAuth(w.orgId, w.partnerId);
          const expected = new Map<string, Outcome>();

          for (const deviceId of Object.values(w.devices)) {
            const outcome: Outcome = inside.has(deviceId) ? 'filtered' : outsideOutcome;
            expected.set(deviceId, outcome);
            const label = `${f.featureType} ${level} ${filter.name}, device ${w.osTypes[deviceId]} ${outcome}`;

            f.expectPush(await pushThreeWays(f, w, deviceId), outcome);

            if (f.server && f.expectServer) {
              const bySystem = await sys(() => f.server!(w, deviceId));
              const byOrg = await inOrg(w.orgId, w.partnerId, () => f.server!(w, deviceId));
              expect(byOrg, label).toEqual(bySystem);
              f.expectServer(bySystem, outcome);
            }

            const effective = await inOrg(w.orgId, w.partnerId, () => resolveEffectiveConfig(deviceId, auth));
            expect(effective, label).not.toBeNull();
            const winner = effective!.features[f.featureType];
            const expectedWinner = outcome === 'filtered' ? filteredPolicy : outcome === 'fallback' ? fallbackPolicy : null;
            expect(winner?.sourcePolicyId ?? null, `${label}: effective configuration`).toBe(expectedWinner);
          }

          if (f.featureType === 'pam') {
            // The posture report's count: Windows devices only, the answer the agent is sent.
            const asked = Object.values(w.devices).map((id) => ({ id, osType: w.osTypes[id]! }));
            const enabled = asked.filter((d) => d.osType === 'windows' && expected.get(d.id) === 'filtered').length;
            const counted = await inOrg(w.orgId, w.partnerId, () => countUacInterception(w.orgId, asked));
            expect(counted).toEqual({ windowsDevices: 2, enabledDevices: enabled });
            expect(await sys(() => countUacInterception(w.orgId, asked))).toEqual(counted);
          }
        });
      }
    }
  });
}
