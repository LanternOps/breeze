/**
 * #14571: the policies an alert evaluation loads once
 * (`loadAlertEvaluationPolicies`) give the resolvers the SAME answer as their
 * own reads, against real Postgres in the evaluator's system context.
 *
 * Every case resolves each device both ways and compares the whole result:
 * the maintenance settings row, the monitor resolution and the applicable
 * rules with their effective conditions. Each case also states the answer, so
 * two empty results cannot pass as agreement.
 */
import './setup';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { db } from '../../db';
import { alertRules, alertTemplates } from '../../db/schema';
import { loadAlertEvaluationPolicies } from '../../services/alertEvaluationPolicySet';
import { getApplicableRules } from '../../services/alertService';
import { loadDeviceHierarchy } from '../../services/deviceHierarchy';
import {
  DevicePolicySetFeatureNotReadError, DevicePolicySetMismatchError, loadDevicePolicySet, withPolicySet, type DevicePolicySetOpts,
} from '../../services/devicePolicySet';
import { resolveMaintenanceConfigForDevice } from '../../services/featureConfigResolver';
import { resolveDeviceHelperSettings } from '../../services/helperSettings';
import { resolveMonitorsForDevice } from '../../services/monitors/monitorResolver';
import {
  alertDevice, alertMonitor, alertPolicy, alertTenant, ALWAYS_OPEN, NEVER_OPEN, orgOwned, partnerOwned, reviewedGroup, staticGroup,
  type AlertTenant,
} from './alertEvaluationFixtures';
import { createOrganization, createSite } from './db-utils';
import { seedDevice, sys } from './policySetFixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const byId = <T>(id: (row: T) => string) => (a: T, b: T) => (id(a) < id(b) ? -1 : 1);

async function resolveAll(deviceId: string, policies?: DevicePolicySetOpts) {
  const maintenance = await resolveMaintenanceConfigForDevice(deviceId, policies);
  const resolution = await resolveMonitorsForDevice(deviceId, db, policies);
  const rules = await getApplicableRules(deviceId, policies);
  return {
    maintenance,
    // Neither read has an ORDER BY; the evaluation does not depend on the order.
    monitors: resolution.kind === 'resolved' ? [...resolution.monitors].sort(byId((m) => m.monitorId)) : resolution.kind,
    rules: [...rules].sort(byId((r) => r.rule.id)),
  };
}

interface Summary {
  /** `durationHours` of the winning window: each fixture window has its own. */
  window: number | null;
  /** Each resolved monitor's winning level, `off` appended when that attachment disables it. */
  monitors: Record<string, string>;
  /** The rules' targets: a monitor's name for its compiled rule, else the target type. */
  rules: string[];
}

/** Resolve one device both ways, require the same answer, and return it with `names` for the monitor ids. */
async function agreed(deviceId: string, names: Record<string, string> = {}): Promise<Summary> {
  const name = (id: string) => Object.keys(names).find((key) => names[key] === id) ?? id;
  const own = await sys(() => resolveAll(deviceId));
  const once = await sys(async () => {
    const policies = await loadAlertEvaluationPolicies(deviceId);
    expect(policies?.policySet).toBeDefined();
    return resolveAll(deviceId, policies);
  });
  expect(once).toEqual(own);
  if (typeof own.monitors === 'string') throw new Error(`fixture: ${own.monitors}`);
  return {
    window: own.maintenance?.durationHours ?? null,
    monitors: Object.fromEntries(own.monitors.map((m) => [name(m.monitorId), `${m.sourceLevel}${m.enabled ? '' : ' off'}`])),
    rules: own.rules.map(({ rule }) => (rule.managedByMonitorId ? name(rule.managedByMonitorId) : rule.targetType)).sort(),
  };
}

const window = (durationHours: number) => ({ ...NEVER_OPEN, durationHours });

describe('alert evaluation policies: read once = each resolver\'s own reads (#14571)', () => {
  runDb('no policy', async () => {
    const t = await alertTenant();
    expect(await agreed(await alertDevice(t))).toEqual({ window: null, monitors: {}, rules: [] });
  });

  runDb('an org-level and a partner-wide policy; other tenants\' rows never count', async () => {
    const t = await alertTenant();
    const deviceId = await alertDevice(t);
    const m = { org: await alertMonitor(orgOwned(t)), partner: await alertMonitor(partnerOwned(t)) };
    await alertPolicy(partnerOwned(t), {
      monitors: { attach: [{ monitorId: m.partner }] }, maintenance: window(2),
      assignments: [{ level: 'partner', targetId: t.partnerId }],
    });
    expect(await agreed(deviceId, m)).toEqual({ window: 2, monitors: { partner: 'partner' }, rules: ['partner'] });

    await alertPolicy(orgOwned(t), {
      monitors: { attach: [{ monitorId: m.org }, { monitorId: m.partner, enabled: false }] }, maintenance: window(3),
      assignments: [{ level: 'organization', targetId: t.orgId }],
    });

    // Another org of the same partner, and another partner, each naming this
    // device or its partner. The evaluator's context is system scope, so the
    // ownership condition alone keeps these out.
    const sibling: AlertTenant = { ...t, orgId: (await createOrganization({ partnerId: t.partnerId })).id };
    const stranger = await alertTenant();
    for (const [owner, assignment] of [
      [orgOwned(sibling), { level: 'device', targetId: deviceId }],
      [orgOwned(stranger), { level: 'device', targetId: deviceId }],
      [partnerOwned(stranger), { level: 'partner', targetId: t.partnerId }],
    ] as const) {
      await alertPolicy(owner, {
        monitors: { attach: [{ monitorId: await alertMonitor(owner) }] }, maintenance: { ...ALWAYS_OPEN },
        assignments: [{ ...assignment, priority: -10 }], forgeAssignments: true,
      });
    }
    expect(await agreed(deviceId, m)).toEqual({
      window: 3, monitors: { org: 'organization', partner: 'organization off' }, rules: ['org'],
    });
  });

  runDb('a policy on an ordinary group: members only, and no second group row', async () => {
    const t = await alertTenant();
    const [member, outsider] = [await alertDevice(t), await alertDevice(t)];
    const m = { detects: await alertMonitor(orgOwned(t)), acts: await alertMonitor(orgOwned(t), 'runsScript') };
    await alertPolicy(orgOwned(t), {
      monitors: { attach: [{ monitorId: m.detects }, { monitorId: m.acts }] }, maintenance: window(2),
      assignments: [{ level: 'device_group', targetId: await staticGroup(t, [member]) }],
    });
    expect(await agreed(member, m)).toEqual({
      window: 2, monitors: { detects: 'device_group', acts: 'device_group' }, rules: ['acts', 'detects'],
    });
    expect(await agreed(outsider, m)).toEqual({ window: null, monitors: {}, rules: [] });
  });

  runDb('a policy on a reviewed group: admitted, proposed, dismissed, and admitted without a membership row', async () => {
    const t = await alertTenant();
    const [admitted, proposed, dismissed, admittedOnly] = [
      await alertDevice(t, 'pos-a'), await alertDevice(t, 'pos-p'), await alertDevice(t, 'pos-x'), await alertDevice(t, 'office-n'),
    ];
    const m = {
      detects: await alertMonitor(orgOwned(t)),
      runsScript: await alertMonitor(orgOwned(t), 'runsScript'),
      responds: await alertMonitor(orgOwned(t), 'responds'),
    };
    const groupId = await reviewedGroup(t, {
      members: [admitted, proposed, dismissed], admitted: [admitted, admittedOnly], dismissed: [dismissed],
    });
    await alertPolicy(orgOwned(t), {
      monitors: { attach: Object.values(m).map((monitorId) => ({ monitorId })) }, maintenance: window(2),
      assignments: [{ level: 'device_group', targetId: groupId }],
    });
    // What a device falls back to where it does not execute in the group.
    await alertPolicy(orgOwned(t), {
      monitors: { attach: [{ monitorId: m.runsScript }] }, maintenance: window(3),
      assignments: [{ level: 'organization', targetId: t.orgId }],
    });

    for (const deviceId of [admitted, admittedOnly]) {
      expect(await agreed(deviceId, m)).toEqual({
        window: 2,
        monitors: { detects: 'device_group', runsScript: 'device_group', responds: 'device_group' },
        rules: ['detects', 'responds', 'runsScript'],
      });
    }
    for (const deviceId of [proposed, dismissed]) {
      expect(await agreed(deviceId, m)).toEqual({
        window: 3,
        monitors: { detects: 'device_group', runsScript: 'organization' },
        rules: ['detects', 'runsScript'],
      });
    }
  });

  runDb('a device-level override: threshold and severity, a monitor switched off, its own window', async () => {
    const t = await alertTenant();
    const [overridden, sibling] = [await alertDevice(t), await alertDevice(t)];
    const m = { tuned: await alertMonitor(orgOwned(t)), off: await alertMonitor(orgOwned(t)) };
    await alertPolicy(orgOwned(t), {
      monitors: { attach: [{ monitorId: m.tuned }, { monitorId: m.off }] }, maintenance: window(2),
      assignments: [{ level: 'site', targetId: t.siteId }],
    });
    await alertPolicy(orgOwned(t), {
      monitors: { attach: [{ monitorId: m.tuned, overrides: { value: 97, severity: 'critical' } }, { monitorId: m.off, enabled: false }] },
      maintenance: window(4),
      assignments: [{ level: 'device', targetId: overridden }],
    });
    expect(await agreed(overridden, m)).toEqual({ window: 4, monitors: { tuned: 'device', off: 'device off' }, rules: ['tuned'] });
    expect(await agreed(sibling, m)).toEqual({ window: 2, monitors: { tuned: 'site', off: 'site' }, rules: ['off', 'tuned'] });

    const [rule] = await sys(async () => getApplicableRules(overridden, await loadAlertEvaluationPolicies(overridden)));
    expect(rule).toMatchObject({ effectiveSeverity: 'critical' });
    expect(JSON.stringify(rule!.effectiveConditions)).toContain('97');
  });

  runDb('an open maintenance window: the same row, whichever way it is read', async () => {
    const t = await alertTenant();
    const deviceId = await alertDevice(t);
    await alertPolicy(orgOwned(t), {
      maintenance: { ...ALWAYS_OPEN, suppressPatching: true, dayOfWeek: 'wed', notifyBeforeMinutes: 45 },
      assignments: [{ level: 'organization', targetId: t.orgId }],
    });
    expect(await agreed(deviceId)).toEqual({ window: 24, monitors: {}, rules: [] });
    const row = await sys(async () => resolveMaintenanceConfigForDevice(deviceId, await loadAlertEvaluationPolicies(deviceId)));
    expect(row).toMatchObject({ recurrence: 'daily', suppressAlerts: true, suppressPatching: true, dayOfWeek: 'wed', notifyBeforeMinutes: 45 });
    expect(row!.createdAt).toBeInstanceOf(Date);
  });

  runDb('a maintenance link with no settings row, an inactive policy and a role or OS filter are passed over', async () => {
    const t = await alertTenant();
    const deviceId = await alertDevice(t);
    const m = { filtered: await alertMonitor(orgOwned(t)), windows: await alertMonitor(orgOwned(t)), inactive: await alertMonitor(orgOwned(t)) };
    await alertPolicy(orgOwned(t), { maintenance: 'no settings', assignments: [{ level: 'device', targetId: deviceId }] });
    await alertPolicy(orgOwned(t), {
      status: 'inactive', monitors: { attach: [{ monitorId: m.inactive }] }, maintenance: window(5),
      assignments: [{ level: 'device', targetId: deviceId }],
    });
    await alertPolicy(orgOwned(t), {
      monitors: { attach: [{ monitorId: m.filtered }] }, maintenance: window(6),
      assignments: [{ level: 'device', targetId: deviceId, osFilter: ['linux'] }, { level: 'site', targetId: t.siteId, roleFilter: ['printer'] }],
    });
    await alertPolicy(orgOwned(t), {
      monitors: { attach: [{ monitorId: m.windows }] }, maintenance: window(7),
      assignments: [{ level: 'organization', targetId: t.orgId, osFilter: ['windows'] }],
    });
    expect(await agreed(deviceId, m)).toEqual({ window: 7, monitors: { windows: 'organization' }, rules: ['windows'] });
  });

  runDb('inheritance: links from a parent policy, and replace links with and without attachments', async () => {
    const t = await alertTenant();
    const [inherits, replaced, emptied] = [await alertDevice(t), await alertDevice(t), await alertDevice(t)];
    const m = {
      parent: await alertMonitor(orgOwned(t)), base: await alertMonitor(orgOwned(t)),
      near: await alertMonitor(orgOwned(t)), far: await alertMonitor(orgOwned(t)),
    };
    const parentPolicyId = await alertPolicy(orgOwned(t), {
      status: 'inactive', monitors: { attach: [{ monitorId: m.parent }] }, maintenance: window(8),
    });
    await alertPolicy(orgOwned(t), { parentPolicyId, assignments: [{ level: 'device', targetId: inherits }] });
    await alertPolicy(orgOwned(t), {
      monitors: { attach: [{ monitorId: m.base }] }, assignments: [{ level: 'organization', targetId: t.orgId }],
    });
    // A replace link at the site shadows no cumulative link, only farther replace links.
    await alertPolicy(orgOwned(t), {
      monitors: { attach: [{ monitorId: m.far }], inheritance: 'replace' }, assignments: [{ level: 'site', targetId: t.siteId }],
    });
    // A child whose own link replaces: its parent's attachments do not come with it.
    await alertPolicy(orgOwned(t), {
      parentPolicyId, monitors: { attach: [{ monitorId: m.near }], inheritance: 'replace' }, assignments: [{ level: 'device', targetId: replaced }],
    });
    // A replace link that attaches nothing still shadows the farther one.
    await alertPolicy(orgOwned(t), { monitors: { inheritance: 'replace' }, assignments: [{ level: 'device', targetId: emptied }] });

    expect(await agreed(inherits, m)).toEqual({
      window: 8, monitors: { parent: 'device', base: 'organization', far: 'site' }, rules: ['base', 'far', 'parent'],
    });
    expect(await agreed(replaced, m)).toEqual({ window: 8, monitors: { near: 'device', base: 'organization' }, rules: ['base', 'near'] });
    expect(await agreed(emptied, m)).toEqual({ window: null, monitors: { base: 'organization' }, rules: ['base'] });
  });

  // Both insert orders: a read that left the tie to the plan could pass one, never both.
  for (const lowFirst of [true, false]) {
    runDb(`equal level, priority and time: the lowest assignment id wins (${lowFirst ? 'low' : 'high'} id written first)`, async () => {
      const t = await alertTenant();
      const deviceId = await alertDevice(t);
      const monitorId = await alertMonitor(orgOwned(t));
      const createdAt = new Date(Date.UTC(2026, 0, 1));
      const policies = { low: '11111111-0000-4000-8000-000000014571', high: 'ffffffff-0000-4000-8000-000000014571' };
      for (const which of lowFirst ? ['low', 'high'] as const : ['high', 'low'] as const) {
        await alertPolicy(orgOwned(t), {
          monitors: { attach: [{ monitorId, enabled: which === 'low' }] }, maintenance: window(which === 'low' ? 2 : 3),
          assignments: [{ id: policies[which], level: 'organization', targetId: t.orgId, createdAt }],
        });
      }
      expect(await agreed(deviceId, { tied: monitorId })).toEqual({ window: 2, monitors: { tied: 'organization' }, rules: ['tied'] });
    });
  }

  runDb('standalone rules: every target type, group rules by stored membership, own and partner-wide owners only', async () => {
    const t = await alertTenant();
    const [member, admittedOnly] = [await alertDevice(t, 'pos-a'), await alertDevice(t, 'office-n')];
    const groupId = await reviewedGroup(t, { members: [member], admitted: [admittedOnly] });
    const stranger = await alertTenant();
    const rule = async (owner: { orgId: string; partnerId: null } | { orgId: null; partnerId: string }, targetType: string, targetId: string) => {
      const [template] = await getTestDb().insert(alertTemplates).values({
        ...owner, name: `alert-eval-${targetType}`, conditions: { type: 'metric', metric: 'cpu', operator: 'gt', value: 95 },
        severity: 'high', titleTemplate: 'CPU', messageTemplate: 'CPU',
      }).returning({ id: alertTemplates.id });
      await getTestDb().insert(alertRules).values({ ...owner, templateId: template!.id, name: `alert-eval-${targetType}`, targetType, targetId } as never);
    };
    await rule(partnerOwned(t), 'all', t.partnerId);
    await rule(orgOwned(t), 'org', t.orgId);
    await rule(orgOwned(t), 'site', t.siteId);
    await rule(orgOwned(t), 'group', groupId);
    await rule(orgOwned(t), 'device', member);
    await rule(orgOwned(stranger), 'all', stranger.orgId);
    await rule(partnerOwned(stranger), 'all', stranger.partnerId);

    expect((await agreed(member)).rules).toEqual(['all', 'device', 'group', 'org', 'site']);
    expect((await agreed(admittedOnly)).rules).toEqual(['all', 'org', 'site']);
  });

  // Neither org is evaluated at all; the resolvers still have to agree. A
  // window never follows the partner to a parked device, whatever level it is
  // assigned at; a monitor drops only the partner-level assignment.
  runDb.each([['quick_support', 3, 2], ['unassigned_pool', null, null]] as const)(
    'partner-wide policies and a device in the %s org', async (type, orgLevelWindow, partnerLevelWindow) => {
      const t = await alertTenant();
      const m = { atPartner: await alertMonitor(partnerOwned(t)), atOrg: await alertMonitor(partnerOwned(t)) };
      const orgId = (await createOrganization({ partnerId: t.partnerId, type })).id;
      const deviceId = await seedDevice(orgId, (await createSite({ orgId })).id, type);
      await alertPolicy(partnerOwned(t), {
        monitors: { attach: [{ monitorId: m.atPartner }] }, maintenance: window(2), assignments: [{ level: 'partner', targetId: t.partnerId }],
      });
      expect(await agreed(deviceId, m)).toEqual({ window: partnerLevelWindow, monitors: {}, rules: [] });

      await alertPolicy(partnerOwned(t), {
        monitors: { attach: [{ monitorId: m.atOrg }] }, maintenance: window(3), assignments: [{ level: 'organization', targetId: orgId }],
      });
      expect(await agreed(deviceId, m)).toEqual({ window: orgLevelWindow, monitors: { atOrg: 'organization' }, rules: ['atOrg'] });
    },
  );

  runDb('a device that is gone: nothing is loaded and every resolver finds that itself', async () => {
    const t = await alertTenant();
    const deviceId = await alertDevice(t);
    await getTestDb().execute(sql`DELETE FROM devices WHERE id = ${deviceId}::uuid`);
    const policies = await sys(() => loadAlertEvaluationPolicies(deviceId));
    expect(policies).toBeUndefined();
    expect(await sys(() => resolveAll(deviceId, policies))).toEqual({ maintenance: null, monitors: 'device_missing', rules: [] });
  });
});

describe('a policy set is used only for the device and the features it was read for (#14571)', () => {
  runDb('another device\'s policies are refused by all three resolvers', async () => {
    const t = await alertTenant();
    const [deviceId, other] = [await alertDevice(t), await alertDevice(t)];
    await sys(async () => {
      const { policySet } = (await loadAlertEvaluationPolicies(other))!;
      // The set alone, so the set's own guard is what refuses.
      await expect(resolveMaintenanceConfigForDevice(deviceId, { policySet })).rejects.toBeInstanceOf(DevicePolicySetMismatchError);
      await expect(resolveMonitorsForDevice(deviceId, db, { policySet })).rejects.toBeInstanceOf(DevicePolicySetMismatchError);
      await expect(getApplicableRules(deviceId, { policySet })).rejects.toBeInstanceOf(DevicePolicySetMismatchError);
    });
  });

  runDb('the heartbeat\'s set has no maintenance in it: refused, never read as "no window"', async () => {
    const t = await alertTenant();
    const deviceId = await alertDevice(t);
    await alertPolicy(orgOwned(t), { maintenance: { ...ALWAYS_OPEN }, assignments: [{ level: 'organization', targetId: t.orgId }] });
    await sys(async () => {
      const hierarchy = (await loadDeviceHierarchy(deviceId))!;
      const heartbeat = withPolicySet(await loadDevicePolicySet(hierarchy), hierarchy);
      await expect(resolveMaintenanceConfigForDevice(deviceId, heartbeat)).rejects.toBeInstanceOf(DevicePolicySetFeatureNotReadError);
      const evaluation = await loadAlertEvaluationPolicies(deviceId);
      expect(await resolveMaintenanceConfigForDevice(deviceId, evaluation)).toMatchObject({ durationHours: 24 });
      // And the other way round: a heartbeat feature is not in the evaluation's set.
      await expect(resolveDeviceHelperSettings(deviceId, evaluation)).rejects.toBeInstanceOf(DevicePolicySetFeatureNotReadError);
    });
  });
});
