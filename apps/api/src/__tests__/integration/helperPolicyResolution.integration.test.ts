/**
 * Integration test — helper policy resolution against real Postgres.
 *
 * Two pre-existing bugs in routes/agents/helpers.ts:
 *
 *  Bug 1 (dual-axis): resolveDeviceHelperSettings joined on
 *  `configurationPolicies.orgId = device.orgId`, so a partner-owned helper
 *  policy (org_id NULL, partner_id set — the "partner-wide" ownership shape,
 *  epic #2135) never matched, even when correctly assigned at the partner
 *  level. Fixed with the same dual-axis WHERE shape as
 *  resolveEffectiveConfigWithExecutor (services/configurationPolicy.ts).
 *
 *  Bug 2 (disabled precedence): buildHelperConfigUpdate treated
 *  `!settings.enabled` as "no policy" and fell through to the legacy
 *  organizations.settings.helper fallback, so an explicit enabled:false
 *  policy was silently overridden. Fixed by giving resolveDeviceHelperSettings
 *  a HelperSettings | null contract — null means "no policy matched" — so the
 *  fallback in buildHelperConfigUpdate can fire ONLY on that, not on a
 *  resolved-but-disabled result. This file proves the resolver-level
 *  precondition (a disabled policy resolves non-null); the fallback branch
 *  itself is a small, directly-readable change in buildHelperConfigUpdate.
 *
 * resolveDeviceHelperSettings is exercised under withSystemDbAccessContext,
 * mirroring the production call site: routes/agents/heartbeat.ts resolves
 * helper settings OUTSIDE the request's org-scoped RLS context (see its
 * #1105 comment) precisely because a partner-wide policy row is invisible
 * under that context (accessiblePartnerIds: [] there) — RLS would hide it
 * regardless of this resolver's own WHERE clause.
 *
 * setup.ts's global beforeEach TRUNCATEs core tenant tables (partners,
 * organizations, devices — which cascade through the config-policy FKs)
 * before EVERY test in this run, so each `it()` below seeds its own fresh
 * partner/org/site/device rather than sharing beforeAll fixtures across
 * tests (same "why no memoization" reasoning as
 * remote-access-settings-rls.integration.test.ts).
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { db, withSystemDbAccessContext } from '../../db';
import {
  devices,
  configurationPolicies,
  configPolicyFeatureLinks,
  configPolicyAssignments,
} from '../../db/schema';
import { createOrganization, createPartner, createSite } from './db-utils';
import { resolveDeviceHelperSettings } from '../../routes/agents/helpers';
import { endpointMessagingMayBeEnabled } from '../../services/helperSettings';

const runDb = it.runIf(!!process.env.DATABASE_URL);

interface BaseFixture {
  partnerId: string;
  orgId: string;
  deviceId: string;
}

// Seeds a fresh partner -> org -> site -> device chain. partners/organizations
// use db-utils (superuser test pool, bypasses RLS for convenience seeding);
// the device insert goes through the real app pool (`db` from '../../db')
// under a system context, matching how config-policy fixtures are seeded
// below and in the sibling RLS integration tests.
async function seedBase(): Promise<BaseFixture> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });

  return withSystemDbAccessContext(async () => {
    const agentId = `hpr-agent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const [device] = await db
      .insert(devices)
      .values({
        orgId: org.id,
        siteId: site.id,
        agentId,
        hostname: `hpr-${agentId}`,
        osType: 'windows',
        osVersion: '11',
        architecture: 'x86_64',
        agentVersion: '0.0.0-test',
        status: 'online',
        enrolledAt: new Date(),
      })
      .returning({ id: devices.id });
    if (!device) throw new Error('seedBase: device insert failed');
    return { partnerId: partner.id, orgId: org.id, deviceId: device.id };
  });
}

describe('helper policy resolution (dual-axis + disabled precedence)', () => {
  // #13016: the two settings the report named, set at partner level and then
  // overridden at org level, resolve to the values the device must receive.
  runDb('showDeviceInfo and portalUrl resolve from a partner policy, then an org override (#13016)', async () => {
    const { partnerId, orgId, deviceId } = await seedBase();

    async function addPolicy(
      owner: { orgId: string | null; partnerId: string | null },
      level: 'partner' | 'organization',
      targetId: string,
      inlineSettings: Record<string, unknown>,
    ) {
      await withSystemDbAccessContext(async () => {
        const [policy] = await db
          .insert(configurationPolicies)
          .values({ name: `hpr-${level}-${Date.now()}`, status: 'active', ...owner })
          .returning({ id: configurationPolicies.id });
        if (!policy) throw new Error('policy insert failed');
        await db.insert(configPolicyFeatureLinks).values({ configPolicyId: policy.id, featureType: 'helper', inlineSettings });
        await db.insert(configPolicyAssignments).values({ configPolicyId: policy.id, level, targetId });
      });
    }

    const assist = {
      assistantEnabled: false, firstTab: 'computer', firstRunNotice: true,
      customLinks: [{ label: 'Status', url: 'https://status.example.test' }],
    };
    await addPolicy({ orgId: null, partnerId }, 'partner', partnerId, {
      ...assist,
      enabled: true, showDeviceInfo: false, portalUrl: 'https://partner.example.test',
    });
    const fromPartner = await withSystemDbAccessContext(() => resolveDeviceHelperSettings(deviceId));
    expect(fromPartner).toMatchObject({ ...assist, enabled: true, showDeviceInfo: false, portalUrl: 'https://partner.example.test' });

    await addPolicy({ orgId, partnerId: null }, 'organization', orgId, {
      enabled: true, showDeviceInfo: true, portalUrl: 'https://org.example.test',
    });
    const fromOrg = await withSystemDbAccessContext(() => resolveDeviceHelperSettings(deviceId));
    expect(fromOrg).toMatchObject({
      enabled: true, showDeviceInfo: true, portalUrl: 'https://org.example.test',
      assistantEnabled: true, firstTab: 'home', firstRunNotice: false, customLinks: [],
    });
  });

  runDb('resolves a PARTNER-OWNED helper policy assigned at partner level (bug 1)', async () => {
    const { partnerId, deviceId } = await seedBase();

    await withSystemDbAccessContext(async () => {
      const [policy] = await db
        .insert(configurationPolicies)
        .values({
          name: `partner-wide-helper-${Date.now()}`,
          status: 'active',
          orgId: null,
          partnerId,
        })
        .returning({ id: configurationPolicies.id });
      if (!policy) throw new Error('policy insert failed');

      await db.insert(configPolicyFeatureLinks).values({
        configPolicyId: policy.id,
        featureType: 'helper',
        inlineSettings: {
          enabled: true,
          showOpenPortal: false,
          showDeviceInfo: true,
          showRequestSupport: true,
        },
      });

      await db.insert(configPolicyAssignments).values({
        configPolicyId: policy.id,
        level: 'partner',
        targetId: partnerId,
      });
    });

    const settings = await withSystemDbAccessContext(() =>
      resolveDeviceHelperSettings(deviceId)
    );

    expect(settings).not.toBeNull();
    expect(settings!.enabled).toBe(true);
    // A resolved field surviving (false), not the HELPER_DEFAULTS true,
    // proves the policy's OWN row was matched — not a defaults fallback.
    expect(settings!.showOpenPortal).toBe(false);
  });

  runDb('an explicitly DISABLED policy resolves as disabled, not null (bug 2 precondition)', async () => {
    const { orgId, deviceId } = await seedBase();

    await withSystemDbAccessContext(async () => {
      const [policy] = await db
        .insert(configurationPolicies)
        .values({
          name: `org-disabled-helper-${Date.now()}`,
          status: 'active',
          orgId,
          partnerId: null,
        })
        .returning({ id: configurationPolicies.id });
      if (!policy) throw new Error('policy insert failed');

      await db.insert(configPolicyFeatureLinks).values({
        configPolicyId: policy.id,
        featureType: 'helper',
        inlineSettings: {
          enabled: false,
          showOpenPortal: true,
          showDeviceInfo: true,
          showRequestSupport: true,
        },
      });

      await db.insert(configPolicyAssignments).values({
        configPolicyId: policy.id,
        level: 'organization',
        targetId: orgId,
      });
    });

    const settings = await withSystemDbAccessContext(() =>
      resolveDeviceHelperSettings(deviceId)
    );

    expect(settings).not.toBeNull();
    expect(settings!.enabled).toBe(false);
  });

  // #8138: the tray icon is no longer a policy setting. A policy saved before
  // the removal may still store showTrayIcon:false; it must not resolve into
  // the heartbeat payload, where a pre-#8138 agent would still hide the tray.
  runDb('drops a legacy showTrayIcon key from resolved settings', async () => {
    const { orgId, deviceId } = await seedBase();

    await withSystemDbAccessContext(async () => {
      const [policy] = await db
        .insert(configurationPolicies)
        .values({
          name: `org-tray-helper-${Date.now()}`,
          status: 'active',
          orgId,
          partnerId: null,
        })
        .returning({ id: configurationPolicies.id });
      if (!policy) throw new Error('policy insert failed');

      await db.insert(configPolicyFeatureLinks).values({
        configPolicyId: policy.id,
        featureType: 'helper',
        inlineSettings: {
          enabled: true,
          showTrayIcon: false,
          showOpenPortal: true,
          showDeviceInfo: true,
          showRequestSupport: true,
        },
      });

      await db.insert(configPolicyAssignments).values({
        configPolicyId: policy.id,
        level: 'organization',
        targetId: orgId,
      });
    });

    const settings = await withSystemDbAccessContext(() =>
      resolveDeviceHelperSettings(deviceId)
    );
    expect(settings).not.toBeNull();
    expect(settings!.enabled).toBe(true);
    expect(settings).not.toHaveProperty('showTrayIcon');
  });

  runDb('returns null when no helper feature link exists at all', async () => {
    const { deviceId } = await seedBase();

    const settings = await withSystemDbAccessContext(() =>
      resolveDeviceHelperSettings(deviceId)
    );

    expect(settings).toBeNull();
  });
});

describe('endpoint messaging org-level check', () => {
  async function addHelperPolicy(
    owner: { orgId: string | null; partnerId: string | null },
    inlineSettings: Record<string, unknown>,
    status: 'active' | 'inactive' = 'active',
  ) {
    await withSystemDbAccessContext(async () => {
      const [policy] = await db
        .insert(configurationPolicies)
        .values({ name: `emo-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, status, ...owner })
        .returning({ id: configurationPolicies.id });
      if (!policy) throw new Error('policy insert failed');
      await db.insert(configPolicyFeatureLinks).values({ configPolicyId: policy.id, featureType: 'helper', inlineSettings });
    });
  }
  const check = (orgIds: string[]) => withSystemDbAccessContext(() => endpointMessagingMayBeEnabled(orgIds));

  runDb('is false with no helper policy, or only ones that leave messaging off', async () => {
    const { orgId, partnerId } = await seedBase();
    expect(await check([orgId])).toBe(false);
    await addHelperPolicy({ orgId, partnerId: null }, { enabled: true, endpointMessaging: { enabled: false } });
    // The per-device resolver needs a JSON true; a string does not turn it on.
    await addHelperPolicy({ orgId, partnerId: null }, { enabled: true, endpointMessaging: { enabled: 'true' } });
    await addHelperPolicy({ orgId: null, partnerId }, { enabled: true, endpointMessaging: { enabled: true } }, 'inactive');
    expect(await check([orgId])).toBe(false);
  });

  runDb('is true for an active org policy, or a partner-wide policy of the org partner, that turns messaging on', async () => {
    const own = await seedBase();
    await addHelperPolicy({ orgId: own.orgId, partnerId: null }, { enabled: true, endpointMessaging: { enabled: true } });
    expect(await check([own.orgId])).toBe(true);

    const viaPartner = await seedBase();
    await addHelperPolicy({ orgId: null, partnerId: viaPartner.partnerId }, { enabled: true, endpointMessaging: { enabled: true } });
    expect(await check([viaPartner.orgId])).toBe(true);
  });

  runDb('does not count another organization or another partner policy', async () => {
    const target = await seedBase();
    const other = await seedBase();
    await addHelperPolicy({ orgId: other.orgId, partnerId: null }, { enabled: true, endpointMessaging: { enabled: true } });
    await addHelperPolicy({ orgId: null, partnerId: other.partnerId }, { enabled: true, endpointMessaging: { enabled: true } });
    expect(await check([target.orgId])).toBe(false);
    expect(await check([target.orgId, other.orgId])).toBe(true);
  });
});
