/**
 * #3616 — the Remediate preview's target-set SQL against real Postgres,
 * through the breeze_app role and an org-scoped RLS context.
 *
 * The route and unit tests mock `db`, so they cannot prove the queries this
 * preview depends on are valid or select the right rows. Only a live database
 * exercises:
 *   - the `violations @> '[{"type":"unauthorized"}]'::jsonb` containment
 *     predicate (a `missing`-only row must NOT be a target; a row mixing
 *     `missing` and `unauthorized` must be),
 *   - `count(distinct device_id)::int` as the uncapped total,
 *   - `ORDER BY hostname` + the site-ceiling `inArray` narrowing, and
 *   - RLS + the tenant condition keeping another org's device out even when
 *     its compliance row names this org's policy.
 *
 * Fixture: one partner, orgs A and B. Policy P is org A's.
 *   alpha   (org A, site 1): unauthorized Zoom 5 (twice) + Steam, plus a missing → target, 2 uninstalls
 *   bravo   (org A, site 1): missing only                                       → NOT a target
 *   charlie (org A, site 2): unauthorized Zoom 6                                → target, 1 uninstall
 *   delta   (org B):         unauthorized Zoom 5 under P                        → never visible to org A
 *   foxtrot (org A, site 1): unauthorized Breeze Agent + Breeze Helper only     → NOT a target (the job leaves them out)
 *   echo    (org A, site 3): unauthorized Zoom 5, but P covers sites 1 and 2 only → NOT a target (#13950)
 */
import './setup';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configurationPolicies,
  deviceCommands,
  devices,
  organizations,
  partners,
  sites,
  softwareComplianceStatus,
  softwareInventory,
  softwarePolicies,
  softwareRemediationRequests,
  type SoftwarePolicyViolation,
} from '../../db/schema';
import { getSoftwareRemediationQueue, processRemediateDevice, scheduleSoftwareRemediation, shutdownSoftwareRemediationWorker } from '../../jobs/softwareRemediationWorker';
import { queryRemediationPreview } from '../../services/softwarePolicyRemediationPreview';

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    await cleanup.pop()!();
  }
});

function orgContext(orgId: string, partnerId: string): DbAccessContext {
  return {
    scope: 'organization',
    orgId,
    accessibleOrgIds: [orgId],
    accessiblePartnerIds: [],
    userId: null,
    currentPartnerId: partnerId,
  };
}

const at = () => new Date().toISOString();
const unauthorized = (name: string, version?: string): SoftwarePolicyViolation => ({
  type: 'unauthorized',
  severity: 'medium',
  detectedAt: at(),
  software: { name, version: version ?? null },
});
const missing = (name: string): SoftwarePolicyViolation => ({
  type: 'missing',
  severity: 'high',
  detectedAt: at(),
  rule: { name },
});

async function seed() {
  return withSystemDbAccessContext(async () => {
    const sfx = Math.random().toString(36).slice(2, 10);
    const [partner] = await db
      .insert(partners)
      .values({ name: `RP ${sfx}`, slug: `rp-${sfx}`, type: 'msp', plan: 'pro', status: 'active' })
      .returning({ id: partners.id });
    const partnerId = partner!.id;

    const [orgA, orgB] = await db
      .insert(organizations)
      .values([
        { currencyCode: 'USD', partnerId, name: `RA ${sfx}`, slug: `ra-${sfx}` },
        { currencyCode: 'USD', partnerId, name: `RB ${sfx}`, slug: `rb-${sfx}` },
      ])
      .returning({ id: organizations.id });
    const orgAId = orgA!.id;
    const orgBId = orgB!.id;

    const [site1, site2, siteB, site3] = await db
      .insert(sites)
      .values([
        { orgId: orgAId, name: `S1-${sfx}` },
        { orgId: orgAId, name: `S2-${sfx}` },
        { orgId: orgBId, name: `SB-${sfx}` },
        { orgId: orgAId, name: `S3-${sfx}` },
      ])
      .returning({ id: sites.id });

    const base = { osVersion: '1.0', architecture: 'x86_64', agentVersion: '1.0.0', osType: 'windows' as const, status: 'online' as const };
    const inserted = await db
      .insert(devices)
      .values([
        { ...base, orgId: orgAId, siteId: site1!.id, agentId: `ra-${sfx}`, hostname: `alpha-${sfx}` },
        { ...base, orgId: orgAId, siteId: site1!.id, agentId: `rb-${sfx}`, hostname: `bravo-${sfx}` },
        { ...base, orgId: orgAId, siteId: site2!.id, agentId: `rc-${sfx}`, hostname: `charlie-${sfx}` },
        { ...base, orgId: orgBId, siteId: siteB!.id, agentId: `rd-${sfx}`, hostname: `delta-${sfx}` },
        { ...base, orgId: orgAId, siteId: site3!.id, agentId: `re-${sfx}`, hostname: `echo-${sfx}` },
        { ...base, orgId: orgAId, siteId: site1!.id, agentId: `rf-${sfx}`, hostname: `foxtrot-${sfx}` },
      ])
      .returning({ id: devices.id, hostname: devices.hostname });
    const id = (prefix: string) => inserted.find((d) => d.hostname!.startsWith(prefix))!.id;

    const [policy] = await db
      .insert(softwarePolicies)
      .values({ orgId: orgAId, name: `Allowlist ${sfx}`, mode: 'allowlist' as const, rules: { software: [{ name: 'Chrome' }] } })
      .returning({ id: softwarePolicies.id });
    const policyId = policy!.id;
    // P covers sites 1 and 2 through an active configuration policy: the devices
    // the compliance worker evaluates, and the only ones remediation may select.
    const [configPolicy] = await db
      .insert(configurationPolicies)
      .values({ orgId: orgAId, name: `Software ${sfx}`, status: 'active' })
      .returning({ id: configurationPolicies.id });
    await db.insert(configPolicyFeatureLinks).values({ configPolicyId: configPolicy!.id, featureType: 'software_policy', featurePolicyId: policyId });
    await db.insert(configPolicyAssignments).values([
      { configPolicyId: configPolicy!.id, level: 'site', targetId: site1!.id, priority: 0 },
      { configPolicyId: configPolicy!.id, level: 'site', targetId: site2!.id, priority: 0 },
    ]);

    const now = new Date();
    await db.insert(softwareComplianceStatus).values([
      {
        deviceId: id('alpha'), policyId, status: 'violation', lastChecked: now,
        violations: [missing('Chrome'), unauthorized('Zoom', '5'), unauthorized('zoom', '5'), unauthorized('Steam'), unauthorized('Breeze Agent', '1.0.0')],
      },
      { deviceId: id('bravo'), policyId, status: 'violation', lastChecked: now, violations: [missing('Chrome')] },
      { deviceId: id('charlie'), policyId, status: 'violation', lastChecked: now, violations: [unauthorized('Zoom', '6')] },
      { deviceId: id('delta'), policyId, status: 'violation', lastChecked: now, violations: [unauthorized('Zoom', '5')] },
      { deviceId: id('foxtrot'), policyId, status: 'violation', lastChecked: now, violations: [unauthorized(' BREEZE Agent\t', '1.0.0'), unauthorized('Breeze Helper')] },
      { deviceId: id('echo'), policyId, status: 'violation', lastChecked: now, violations: [unauthorized('Zoom', '5')] },
    ]);

    const deviceIds = inserted.map((d) => d.id);
    cleanup.push(async () => {
      await withSystemDbAccessContext(async () => {
        await db.delete(softwareComplianceStatus).where(inArray(softwareComplianceStatus.deviceId, deviceIds));
        await db.delete(configPolicyAssignments).where(eq(configPolicyAssignments.configPolicyId, configPolicy!.id));
        await db.delete(configPolicyFeatureLinks).where(eq(configPolicyFeatureLinks.configPolicyId, configPolicy!.id));
        await db.delete(configurationPolicies).where(eq(configurationPolicies.id, configPolicy!.id));
        await db.delete(softwarePolicies).where(eq(softwarePolicies.id, policyId));
        await db.delete(devices).where(inArray(devices.id, deviceIds));
        await db.delete(sites).where(inArray(sites.id, [site1!.id, site2!.id, siteB!.id, site3!.id]));
        await db.delete(organizations).where(inArray(organizations.id, [orgAId, orgBId]));
        await db.delete(partners).where(eq(partners.id, partnerId));
      });
    });

    return {
      partnerId, orgAId, policyId,
      alpha: id('alpha'), bravo: id('bravo'), charlie: id('charlie'), delta: id('delta'), echo: id('echo'), foxtrot: id('foxtrot'),
    };
  });
}

describe('queryRemediationPreview — live Postgres (#3616)', () => {
  it('targets only devices with an unauthorized violation, in hostname order, within the caller org', async () => {
    const f = await seed();

    const preview = await withDbAccessContext(orgContext(f.orgAId, f.partnerId), () =>
      queryRemediationPreview({
        policyId: f.policyId,
        orgCondition: eq(devices.orgId, f.orgAId),
        siteAllowedDeviceIds: null,
      }),
    );

    // bravo is missing-only; delta is org B's; echo is outside the policy's coverage.
    expect(preview.deviceIds).toEqual([f.alpha, f.charlie]);
    expect(preview.deviceCount).toBe(2);
    expect(preview.totalTargetDevices).toBe(2);
    expect(preview.capped).toBe(false);
    // alpha: Zoom 5 (deduped case-insensitively) + Steam; charlie: Zoom 6.
    expect(preview.uninstallCount).toBe(3);
    expect(preview.software).toEqual([
      { name: 'Zoom', deviceCount: 2 },
      { name: 'Steam', deviceCount: 1 },
    ]);
  });

  it('keeps another org\'s device out through RLS alone, even without the tenant condition', async () => {
    const f = await seed();

    const preview = await withDbAccessContext(orgContext(f.orgAId, f.partnerId), () =>
      queryRemediationPreview({ policyId: f.policyId, orgCondition: undefined, siteAllowedDeviceIds: null }),
    );

    expect(preview.deviceIds).not.toContain(f.delta);
    expect(preview.totalTargetDevices).toBe(2);
  });

  it('selects only devices the policy covers, whatever their compliance rows say (#13950)', async () => {
    const f = await seed();

    const preview = await withDbAccessContext(orgContext(f.orgAId, f.partnerId), () =>
      queryRemediationPreview({ policyId: f.policyId, orgCondition: eq(devices.orgId, f.orgAId), siteAllowedDeviceIds: null }),
    );

    expect(preview.deviceIds).not.toContain(f.echo);
    expect(preview.totalTargetDevices).toBe(2);
  });

  it('does not count a device whose only titles are the Breeze agent and Breeze Assist', async () => {
    const f = await seed();

    const preview = await withDbAccessContext(orgContext(f.orgAId, f.partnerId), () =>
      queryRemediationPreview({ policyId: f.policyId, orgCondition: eq(devices.orgId, f.orgAId), siteAllowedDeviceIds: null }),
    );

    expect(preview.deviceIds).not.toContain(f.foxtrot);
    // The uncapped count agrees with the list, so the dialog does not call the run capped.
    expect(preview.totalTargetDevices).toBe(preview.deviceCount);
    expect(preview.capped).toBe(false);
    expect(preview.software.map((s) => s.name.toLowerCase())).not.toContain('breeze agent');
  });

  it('narrows to the site ceiling', async () => {
    const f = await seed();

    const preview = await withDbAccessContext(orgContext(f.orgAId, f.partnerId), () =>
      queryRemediationPreview({
        policyId: f.policyId,
        orgCondition: eq(devices.orgId, f.orgAId),
        // Site 1 only: alpha (target) and bravo (missing-only).
        siteAllowedDeviceIds: [f.alpha, f.bravo],
      }),
    );

    expect(preview.deviceIds).toEqual([f.alpha]);
    expect(preview.totalTargetDevices).toBe(1);
  });

  it('returns an empty preview for an empty site ceiling', async () => {
    const f = await seed();

    const preview = await withDbAccessContext(orgContext(f.orgAId, f.partnerId), () =>
      queryRemediationPreview({ policyId: f.policyId, orgCondition: undefined, siteAllowedDeviceIds: [] }),
    );

    expect(preview.deviceIds).toEqual([]);
    expect(preview.totalTargetDevices).toBe(0);
  });
});

describe('Remediate straight after an Approve (#15436)', () => {
  afterAll(() => shutdownSoftwareRemediationWorker());

  it('with stored findings from before the approval, the approved title stays', async () => {
    const f = await seed();
    // The command leaves an audit entry, which nobody may delete; `./setup` clears the tables before the next test.
    cleanup.length = 0;
    await withSystemDbAccessContext(() => db.insert(softwareInventory).values([
      { deviceId: f.alpha, orgId: f.orgAId, name: 'Zoom', version: '5' },
      { deviceId: f.alpha, orgId: f.orgAId, name: 'Steam' },
    ]));
    // The Approve; no compliance pass follows it, so the findings still name both titles.
    await withSystemDbAccessContext(() => db.update(softwarePolicies)
      .set({ rules: { software: [{ name: 'Chrome' }, { name: 'Zoom', permittedOnly: true }] } }).where(eq(softwarePolicies.id, f.policyId)));

    const preview = await withDbAccessContext(orgContext(f.orgAId, f.partnerId), () =>
      queryRemediationPreview({ policyId: f.policyId, orgCondition: eq(devices.orgId, f.orgAId), siteAllowedDeviceIds: null }));
    const target = preview.targets.find((entry) => entry.deviceId === f.alpha)!;
    expect(target.titles).toEqual([{ name: 'Zoom', vendor: null, version: '5' }, { name: 'Steam', vendor: null, version: null }]);

    await scheduleSoftwareRemediation(f.policyId, [f.alpha], { trigger: 'manual', requestedByUserId: null, titles: new Map([[f.alpha, target.titles]]) });
    await getSoftwareRemediationQueue().obliterate({ force: true });
    const [order] = await withSystemDbAccessContext(() => db.select().from(softwareRemediationRequests).where(eq(softwareRemediationRequests.deviceId, f.alpha)));
    await withSystemDbAccessContext(() => processRemediateDevice({
      type: 'remediate-device', policyId: f.policyId, deviceId: f.alpha, trigger: 'manual', manualRequestId: order!.id,
    }));
    const commands = await withSystemDbAccessContext(() => db.select({ payload: deviceCommands.payload }).from(deviceCommands).where(eq(deviceCommands.deviceId, f.alpha)));
    expect(commands.map(({ payload }) => (payload as { name: string }).name)).toEqual(['Steam']);
  });
});
