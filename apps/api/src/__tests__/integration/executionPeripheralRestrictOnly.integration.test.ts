/**
 * Peripheral rules through a reviewed or a refused group (#13824 A3d, #14050).
 * Same tenant shape as
 * `executionRemainingReaders`: a reviewed group bound to site 1 whose rule keys
 * on `hostname`, and its devices
 *
 *   P  stored member (the rule matches), no admission row: waiting for admission
 *   A  stored member, admitted
 *   N  admitted, no membership row: the rule no longer matches it
 *   X  stored member, dismissed
 *   S  admitted, in site 2, not a member
 *
 * plus an ordinary static group (P, X, S) and a refused group (a reference
 * cycle under a hostname rule: P, A and C, a device in no other group).
 *
 * A group's peripheral rule applies in full to a device that executes in the
 * group (an admitted device, an ordinary group's member). To a stored member
 * that does not (P and X in the reviewed group; every member of the refused
 * group) it applies per device class only where it is at least as strict as
 * the rule the device has without the group (`peripheralStrictness.ts`).
 * Expectations are written from that definition. Real Postgres as `breeze_app`.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { queueAdds, recorder } = vi.hoisted(() => ({
  queueAdds: [] as Array<{ name: string; data: Record<string, unknown> }>,
  recorder: { recording: false, statements: [] as string[] },
}));
// Counts the statements the API pool sends (the query budget's postgres.js debug hook).
vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('postgres')>();
  const original = (actual as unknown as { default: (...args: unknown[]) => unknown }).default;
  const wrapped = (...args: unknown[]) => {
    const urlOrOptions = args[0];
    const options = (typeof urlOrOptions === 'string' ? args[1] : urlOrOptions) as { connection?: { application_name?: string } } | undefined;
    if (options?.connection?.application_name === 'breeze-api') {
      const instrumented = { ...options, debug: (_c: number, query: string) => { if (recorder.recording) recorder.statements.push(query); } };
      return typeof urlOrOptions === 'string' ? original(urlOrOptions, instrumented) : original(instrumented);
    }
    return original(...args);
  };
  Object.assign(wrapped, original);
  return { ...actual, default: wrapped };
});
vi.mock('bullmq', async (importOriginal) => ({
  ...(await importOriginal<typeof import('bullmq')>()),
  Queue: class {
    getJob = async () => undefined;
    add = async (name: string, data: Record<string, unknown>, opts?: { jobId?: string }) => {
      queueAdds.push({ name, data });
      return { id: opts?.jobId ?? randomUUID() };
    };
    close = async () => undefined;
  },
}));
vi.mock('../../services/redis', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/redis')>()),
  isRedisAvailable: () => true,
  getBullMQConnection: () => ({}),
}));
vi.mock('../../services/eventBus', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/eventBus')>()),
  publishEvent: vi.fn(async () => randomUUID()),
  getEventBus: () => ({ subscribe: () => () => undefined }) as never,
}));

import { runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configurationPolicies,
  peripheralPolicies,
  type PeripheralExceptionRule,
  type PeripheralPolicyAction,
  type PeripheralDeviceClass,
} from '../../db/schema';
import { resolvePeripheralPolicyDeviceIds } from '../../jobs/peripheralJobs';
import { __setReviewedGroupsExecuteForTest, reviewedGroupsExecute } from '../../services/executionGroupMembers';
import { resetRefusedExecutionGroupAuditThrottle } from '../../services/executionTargetGating';
import { decideGroupAdmissions } from '../../services/groupAdmissions';
import { loadAndResolveEffectivePeripheralPolicySet, type PeripheralPolicyV2 } from '../../services/peripheralEffectivePolicy';
import { resolvePeripheralLinkAffectedDeviceIds, schedulePeripheralReconcileForGroupStanding } from '../../services/peripheralLinkReconcileTrigger';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

const cond = (field: string, operator: string, value: unknown) => ({ field, operator, value });
const all = (...conditions: unknown[]) => ({ operator: 'AND', conditions });

type Sym = 'P' | 'A' | 'N' | 'X' | 'S';
type GroupKey = 'reviewed' | 'ordinary' | 'refused';

async function seedTenant() {
  const db = getTestDb();
  const partnerId = (await createPartner()).id;
  const orgId = (await createOrganization({ partnerId }))!.id;
  const site1 = (await createSite({ orgId, name: 'Site 1' }))!.id;
  const site2 = (await createSite({ orgId, name: 'Site 2' }))!.id;
  const device = async (hostname: string, siteId: string) => (await createDevice({ orgId, siteId, hostname })).id;
  const d: Record<Sym, string> = {
    P: await device('pos-p', site1),
    A: await device('pos-a', site1),
    N: await device('office-n', site1),
    X: await device('pos-x', site1),
    S: await device('pos-s', site2),
  };
  const member = (groupId: string, deviceId: string, addedBy: 'manual' | 'dynamic_rule') => db.execute(sql`
    INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by)
    VALUES (${deviceId}::uuid, ${groupId}::uuid, ${orgId}::uuid, ${addedBy})
  `);
  const decide = (groupId: string, deviceId: string, state: 'admitted' | 'dismissed', kept = false) => db.execute(sql`
    INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision, kept_at)
    VALUES (${groupId}::uuid, ${deviceId}::uuid, ${orgId}::uuid, ${state}, 1, ${kept ? sql`now()` : sql`NULL`})
  `);
  const group = async (label: string, opts: { siteId?: string; type: 'static' | 'dynamic'; filter?: unknown; fields: string[] }) => {
    const [row] = await db.execute<{ id: string }>(sql`
      INSERT INTO device_groups (org_id, site_id, name, type, filter_conditions, filter_fields_used)
      VALUES (${orgId}::uuid, ${opts.siteId ?? null}, ${`periph-${label}-${randomUUID().slice(0, 8)}`}, ${opts.type},
              ${opts.filter === undefined ? null : JSON.stringify(opts.filter)}::jsonb, ${`{${opts.fields.join(',')}}`}::text[])
      RETURNING id
    `);
    return row!.id;
  };

  const reviewed = await group('reviewed', { siteId: site1, type: 'dynamic', filter: all(cond('hostname', 'contains', 'pos')), fields: ['hostname'] });
  for (const deviceId of [d.P, d.A, d.X]) await member(reviewed, deviceId, 'dynamic_rule');
  await decide(reviewed, d.A, 'admitted');
  await decide(reviewed, d.N, 'admitted', true);
  await decide(reviewed, d.X, 'dismissed');
  await decide(reviewed, d.S, 'admitted');

  const ordinary = await group('static', { type: 'static', fields: [] });
  for (const deviceId of [d.P, d.X, d.S]) await member(ordinary, deviceId, 'manual');
  await decide(ordinary, d.A, 'admitted');

  const refused = await group('cycle', { type: 'dynamic', filter: all(cond('hostname', 'contains', 'pos')), fields: ['hostname'] });
  const refusedRef = await group('cycle-ref', { type: 'dynamic', filter: all(cond('groupId', 'equals', refused)), fields: ['groupId'] });
  await db.execute(sql`
    UPDATE device_groups SET filter_conditions = ${JSON.stringify(all(cond('hostname', 'contains', 'pos'), cond('groupId', 'equals', refusedRef)))}::jsonb,
      filter_fields_used = '{hostname,groupId}' WHERE id = ${refused}::uuid
  `);
  for (const deviceId of [d.P, d.A]) await member(refused, deviceId, 'dynamic_rule');
  const C = await device('pos-c', site1);
  await member(refused, C, 'dynamic_rule');

  const groups: Record<GroupKey, string> = { reviewed, ordinary, refused };
  return { partnerId, orgId, site1, site2, d, C, groups, everyDevice: { ...d, C } as Record<Sym | 'C', string> };
}

type Tenant = Awaited<ReturnType<typeof seedTenant>>;

interface PolicySpec {
  deviceClass?: PeripheralDeviceClass;
  action: PeripheralPolicyAction;
  target: { type: 'organization' } | { type: 'site'; siteId: string } | { type: 'group'; groupId: string };
  exceptions?: PeripheralExceptionRule[];
  priority?: number;
}

async function peripheral(t: Tenant, label: string, spec: PolicySpec): Promise<string> {
  const targetIds = spec.target.type === 'site' ? { siteIds: [spec.target.siteId] }
    : spec.target.type === 'group' ? { groupIds: [spec.target.groupId] } : {};
  const [row] = await getTestDb().insert(peripheralPolicies).values({
    orgId: t.orgId, name: `periph-${label}`, deviceClass: spec.deviceClass ?? 'storage', action: spec.action,
    targetType: spec.target.type, targetIds, exceptions: spec.exceptions ?? [], priority: spec.priority ?? 100,
  }).returning({ id: peripheralPolicies.id });
  return row!.id;
}

/** A config policy assigned at `level` whose `peripheral_control` link points at a peripheral policy. */
async function linkFrom(t: Tenant, level: 'organization' | 'site' | 'device_group', targetId: string, peripheralPolicyId: string): Promise<string> {
  const db = getTestDb();
  const [policy] = await db.insert(configurationPolicies)
    .values({ orgId: t.orgId, name: `periph-cp-${randomUUID().slice(0, 8)}`, status: 'active' })
    .returning({ id: configurationPolicies.id });
  await db.insert(configPolicyFeatureLinks).values({ configPolicyId: policy!.id, featureType: 'peripheral_control', featurePolicyId: peripheralPolicyId });
  await db.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level, targetId, priority: 0 });
  return policy!.id;
}

const asSystem = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));

async function effective(deviceId: string): Promise<PeripheralPolicyV2[]> {
  const resolved = await loadAndResolveEffectivePeripheralPolicySet(deviceId);
  if (!resolved) throw new Error('device missing');
  return resolved.effectivePolicies;
}

/** Per device, the policy that is the device's rule for `deviceClass` (null: no rule). */
async function ruleOf(devices: Record<string, string>, deviceClass: string): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  for (const [symbol, id] of Object.entries(devices)) {
    out[symbol] = (await effective(id)).find((p) => p.effectiveClass === deviceClass)?.policyId ?? null;
  }
  return out;
}

/**
 * Statements of one device's peripheral resolution, measured. With no group
 * rule it is the count before #14050 (12, measured on origin/main): no group
 * is judged. A group that carries a rule adds two: the device's rows in that
 * group and their judgement. The resolution runs in the peripheral push job,
 * not on the heartbeat.
 */
const NO_GROUP_RULE_STATEMENTS = 12;
const GROUP_RULE_STATEMENTS = 14;

let t: Tenant;

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  resetRefusedExecutionGroupAuditThrottle();
  __setReviewedGroupsExecuteForTest(true);
  queueAdds.length = 0;
  t = await seedTenant();
});
afterEach(() => __setReviewedGroupsExecuteForTest(null));

describe('a group allow over a site block (#14050)', () => {
  it('the reviewed group: an admitted device is allowed; a waiting, dismissed or non-member device stays blocked', async () => {
    const siteBlock = await peripheral(t, 'site-block', { action: 'block', target: { type: 'site', siteId: t.site1 } });
    const groupAllow = await peripheral(t, 'group-allow', { action: 'allow', target: { type: 'group', groupId: t.groups.reviewed } });
    expect(reviewedGroupsExecute()).toBe(true);
    expect(await ruleOf(t.d, 'storage')).toEqual({ P: siteBlock, A: groupAllow, N: siteBlock, X: siteBlock, S: null });
  });

  it('an ordinary group: every member is allowed, as before', async () => {
    const siteBlock = await peripheral(t, 'site-block', { action: 'block', target: { type: 'site', siteId: t.site1 } });
    const groupAllow = await peripheral(t, 'group-allow', { action: 'allow', target: { type: 'group', groupId: t.groups.ordinary } });
    expect(await ruleOf(t.d, 'storage')).toEqual({ P: groupAllow, A: siteBlock, N: siteBlock, X: groupAllow, S: groupAllow });
  });

  it('a refused group: no member is allowed through it', async () => {
    const siteBlock = await peripheral(t, 'site-block', { action: 'block', target: { type: 'site', siteId: t.site1 } });
    await peripheral(t, 'group-allow', { action: 'allow', target: { type: 'group', groupId: t.groups.refused } });
    expect(await ruleOf({ P: t.d.P, A: t.d.A, C: t.C }, 'storage')).toEqual({ P: siteBlock, A: siteBlock, C: siteBlock });
  });

  it('with reviewed groups not running, the reviewed group is refused: no device is allowed through it', async () => {
    __setReviewedGroupsExecuteForTest(false);
    const siteBlock = await peripheral(t, 'site-block', { action: 'block', target: { type: 'site', siteId: t.site1 } });
    await peripheral(t, 'group-allow', { action: 'allow', target: { type: 'group', groupId: t.groups.reviewed } });
    expect(await ruleOf(t.d, 'storage')).toEqual({ P: siteBlock, A: siteBlock, N: siteBlock, X: siteBlock, S: null });
  });
});

describe('a group block over an organization allow (#14050)', () => {
  it('the reviewed group\'s block applies to every stored member, admitted, waiting or dismissed', async () => {
    const orgAllow = await peripheral(t, 'org-allow', { action: 'allow', target: { type: 'organization' } });
    const groupBlock = await peripheral(t, 'group-block', { action: 'block', target: { type: 'group', groupId: t.groups.reviewed } });
    expect(await ruleOf(t.d, 'storage')).toEqual({ P: groupBlock, A: groupBlock, N: orgAllow, X: groupBlock, S: orgAllow });
  });

  it('a refused group\'s block applies to its stored members', async () => {
    await peripheral(t, 'org-allow', { action: 'allow', target: { type: 'organization' } });
    const groupBlock = await peripheral(t, 'group-block', { action: 'block', target: { type: 'group', groupId: t.groups.refused } });
    expect(await ruleOf({ P: t.d.P, A: t.d.A, C: t.C }, 'storage')).toEqual({ P: groupBlock, A: groupBlock, C: groupBlock });
  });

  it('a group block with no broader rule applies to a waiting device', async () => {
    const groupBlock = await peripheral(t, 'group-block', { action: 'block', target: { type: 'group', groupId: t.groups.reviewed } });
    expect(await ruleOf(t.d, 'storage')).toEqual({ P: groupBlock, A: groupBlock, N: null, X: groupBlock, S: null });
  });

  it('read-only and alert order between block and allow', async () => {
    const orgAlert = await peripheral(t, 'org-alert', { action: 'alert', target: { type: 'organization' } });
    const groupReadOnly = await peripheral(t, 'group-ro', { action: 'read_only', target: { type: 'group', groupId: t.groups.reviewed } });
    expect((await ruleOf(t.d, 'storage')).P).toBe(groupReadOnly);
    await getTestDb().execute(sql`UPDATE peripheral_policies SET action = 'allow' WHERE id = ${groupReadOnly}::uuid`);
    expect((await ruleOf(t.d, 'storage')).P).toBe(orgAlert);
    expect((await ruleOf(t.d, 'storage')).A).toBe(groupReadOnly);
  });
});

describe('allow exceptions (#14050)', () => {
  const sandisk: PeripheralExceptionRule = { vendor: '0781', allow: true, reason: 'approved drives' };

  it('a group block with an exception the broader block lacks does not apply to a waiting device', async () => {
    const orgBlock = await peripheral(t, 'org-block', { action: 'block', target: { type: 'organization' } });
    const groupBlock = await peripheral(t, 'group-block-exc', { action: 'block', target: { type: 'group', groupId: t.groups.reviewed }, exceptions: [sandisk] });
    expect(await ruleOf(t.d, 'storage')).toEqual({ P: orgBlock, A: groupBlock, N: orgBlock, X: orgBlock, S: orgBlock });
  });

  it('when the broader block carries the same exception, the group\'s rule applies to a waiting device', async () => {
    await peripheral(t, 'org-block', { action: 'block', target: { type: 'organization' }, exceptions: [sandisk] });
    const groupBlock = await peripheral(t, 'group-block-exc', { action: 'block', target: { type: 'group', groupId: t.groups.reviewed }, exceptions: [sandisk] });
    expect((await ruleOf(t.d, 'storage')).P).toBe(groupBlock);
  });

  it('an ordinary group\'s exception applies to its members, as before', async () => {
    await peripheral(t, 'org-block', { action: 'block', target: { type: 'organization' } });
    const groupBlock = await peripheral(t, 'group-block-exc', { action: 'block', target: { type: 'group', groupId: t.groups.ordinary }, exceptions: [sandisk] });
    const rules = await ruleOf(t.d, 'storage');
    expect([rules.P, rules.X, rules.S]).toEqual([groupBlock, groupBlock, groupBlock]);
  });
});

describe('device classes are judged one at a time (#14050)', () => {
  it('a waiting device takes the group\'s rule only for the classes where it is at least as strict', async () => {
    const orgStorageAllow = await peripheral(t, 'org-storage', { deviceClass: 'storage', action: 'allow', target: { type: 'organization' } });
    const orgBluetoothBlock = await peripheral(t, 'org-bt', { deviceClass: 'bluetooth', action: 'block', target: { type: 'organization' } });
    const groupStorageBlock = await peripheral(t, 'group-storage', { deviceClass: 'storage', action: 'block', target: { type: 'group', groupId: t.groups.reviewed } });
    const groupBluetoothAllow = await peripheral(t, 'group-bt', { deviceClass: 'bluetooth', action: 'allow', target: { type: 'group', groupId: t.groups.reviewed } });
    const thunderboltOnlyGroup = await peripheral(t, 'group-tb', { deviceClass: 'thunderbolt', action: 'allow', target: { type: 'group', groupId: t.groups.reviewed } });
    for (const [symbol, expected] of [
      ['P', { storage: groupStorageBlock, bluetooth: orgBluetoothBlock, thunderbolt: thunderboltOnlyGroup }],
      ['X', { storage: groupStorageBlock, bluetooth: orgBluetoothBlock, thunderbolt: thunderboltOnlyGroup }],
      ['A', { storage: groupStorageBlock, bluetooth: groupBluetoothAllow, thunderbolt: thunderboltOnlyGroup }],
      ['N', { storage: orgStorageAllow, bluetooth: orgBluetoothBlock, thunderbolt: null }],
    ] as const) {
      const rules = await effective(t.d[symbol]);
      const of = (c: string) => rules.find((p) => p.effectiveClass === c)?.policyId ?? null;
      expect({ storage: of('storage'), bluetooth: of('bluetooth'), thunderbolt: of('thunderbolt') }, symbol).toEqual(expected);
    }
  });

  it('an all-USB group rule is judged against the storage rule it would replace', async () => {
    const orgStorageBlock = await peripheral(t, 'org-storage', { deviceClass: 'storage', action: 'block', target: { type: 'organization' } });
    const groupAllUsbAllow = await peripheral(t, 'group-usb', { deviceClass: 'all_usb', action: 'allow', target: { type: 'group', groupId: t.groups.reviewed } });
    // Storage: a group target outranks an organization one before the class is compared, so the
    // group's all_usb allow is the storage winner with the group. It is looser than the storage
    // block, so the waiting device keeps the block; the admitted device takes the group's rule.
    const storage = await ruleOf(t.d, 'storage');
    expect(storage.P).toBe(orgStorageBlock);
    expect(storage.A).toBe(groupAllUsbAllow);
    // All USB: only the group has a rule; with no broader rule it applies to the waiting device too.
    expect((await ruleOf(t.d, 'all_usb')).P).toBe(groupAllUsbAllow);
  });
});

describe('a peripheral_control link assigned to the group (#14050)', () => {
  it('a waiting device keeps the site link\'s block; an admitted device takes the group link\'s allow', async () => {
    const block = await peripheral(t, 'linked-block', { action: 'block', target: { type: 'organization' } });
    const allow = await peripheral(t, 'linked-allow', { action: 'allow', target: { type: 'organization' } });
    await linkFrom(t, 'site', t.site1, block);
    await linkFrom(t, 'device_group', t.groups.reviewed, allow);
    expect(await ruleOf(t.d, 'storage')).toEqual({ P: block, A: allow, N: block, X: block, S: null });
  });

  it('a link that blocks through the group applies to a waiting device', async () => {
    const allow = await peripheral(t, 'linked-allow', { action: 'allow', target: { type: 'organization' } });
    const block = await peripheral(t, 'linked-block', { action: 'block', target: { type: 'organization' } });
    await linkFrom(t, 'site', t.site1, allow);
    await linkFrom(t, 'device_group', t.groups.reviewed, block);
    expect(await ruleOf(t.d, 'storage')).toEqual({ P: block, A: block, N: allow, X: block, S: null });
  });

  it('an ordinary group\'s link applies to its members, as before', async () => {
    const block = await peripheral(t, 'linked-block', { action: 'block', target: { type: 'organization' } });
    const allow = await peripheral(t, 'linked-allow', { action: 'allow', target: { type: 'organization' } });
    await linkFrom(t, 'site', t.site1, block);
    await linkFrom(t, 'device_group', t.groups.ordinary, allow);
    expect(await ruleOf(t.d, 'storage')).toEqual({ P: allow, A: block, N: block, X: allow, S: allow });
  });
});

describe('the push list and the per-device rule agree (#14050)', () => {
  it('every device whose rule is a group\'s policy is on that policy\'s push list', async () => {
    await peripheral(t, 'site-block', { action: 'block', target: { type: 'site', siteId: t.site1 } });
    const groupBlock = await peripheral(t, 'group-block', { deviceClass: 'bluetooth', action: 'block', target: { type: 'group', groupId: t.groups.reviewed } });
    const groupAllow = await peripheral(t, 'group-allow', { action: 'allow', target: { type: 'group', groupId: t.groups.reviewed } });
    for (const policyId of [groupBlock, groupAllow]) {
      const [row] = await getTestDb().select().from(peripheralPolicies).where(sql`id = ${policyId}::uuid`);
      const pushed = new Set(await asSystem(() => resolvePeripheralPolicyDeviceIds(row!)));
      for (const [symbol, id] of Object.entries(t.everyDevice)) {
        const ruled = (await effective(id)).some((p) => p.policyId === policyId);
        if (ruled) expect(pushed.has(id), `${symbol} has ${policyId} and must be pushed it`).toBe(true);
      }
    }
  });

  it('a group link\'s push list holds every device the link reaches', async () => {
    const allow = await peripheral(t, 'linked-allow', { action: 'allow', target: { type: 'organization' } });
    const configPolicyId = await linkFrom(t, 'device_group', t.groups.reviewed, allow);
    const pushed = new Set(await asSystem(() => resolvePeripheralLinkAffectedDeviceIds({ configPolicyId })));
    for (const [symbol, id] of Object.entries(t.everyDevice)) {
      if ((await effective(id)).some((p) => p.policyId === allow)) expect(pushed.has(id), symbol).toBe(true);
    }
  });
});

describe('a person\'s admission decision re-pushes the peripheral rule (#14050)', () => {
  const orgContext = (orgId: string, userId: string): DbAccessContext => ({
    scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId,
  });
  const decideAs = async (action: 'admit' | 'dismiss' | 'remove' | 'undismiss' | 'keep', deviceIds: string[]) => {
    const user = await createUser({ orgId: t.orgId, partnerId: t.partnerId, email: `periph-${randomUUID()}@example.test` });
    const [row] = await getTestDb().execute<{ filter_revision: number; name: string; site_id: string | null; type: 'static' | 'dynamic'; filter_conditions: unknown }>(sql`
      SELECT filter_revision, name, site_id, type, filter_conditions FROM device_groups WHERE id = ${t.groups.reviewed}::uuid
    `);
    return runOutsideDbContext(() => withDbAccessContext(orgContext(t.orgId, user.id), () => decideGroupAdmissions(
      { id: t.groups.reviewed, orgId: t.orgId, siteId: row!.site_id, name: row!.name, type: row!.type, filterConditions: row!.filter_conditions },
      { action, deviceIds, groupRevision: row!.filter_revision },
      { userId: user.id, request: { req: { header: () => undefined } } as never },
    )));
  };
  const pushedDevices = () => queueAdds.filter((a) => a.name === 'policy-reconciliation').map((a) => a.data.deviceId as string).sort();

  it('admitting a waiting device to a group with a peripheral rule queues its reconciliation; the rule then applies', async () => {
    const siteBlock = await peripheral(t, 'site-block', { action: 'block', target: { type: 'site', siteId: t.site1 } });
    const groupAllow = await peripheral(t, 'group-allow', { action: 'allow', target: { type: 'group', groupId: t.groups.reviewed } });
    expect((await ruleOf(t.d, 'storage')).P).toBe(siteBlock);
    const decided = await decideAs('admit', [t.d.P]);
    expect(decided.ok).toBe(true);
    await vi.waitFor(() => expect(pushedDevices()).toEqual([t.d.P]));
    expect((await ruleOf(t.d, 'storage')).P).toBe(groupAllow);
  });

  it('dismissing and removing queue the decided devices', async () => {
    await peripheral(t, 'group-allow', { action: 'allow', target: { type: 'group', groupId: t.groups.reviewed } });
    expect((await decideAs('dismiss', [t.d.A])).ok).toBe(true);
    await vi.waitFor(() => expect(pushedDevices()).toEqual([t.d.A]));
    queueAdds.length = 0;
    expect((await decideAs('admit', [t.d.P])).ok).toBe(true);
    queueAdds.length = 0;
    expect((await decideAs('remove', [t.d.P])).ok).toBe(true);
    await vi.waitFor(() => expect(pushedDevices()).toEqual([t.d.P]));
  });

  it('a group moving into or out of review re-pushes its stored members once the save commits', async () => {
    await peripheral(t, 'group-allow', { action: 'allow', target: { type: 'group', groupId: t.groups.reviewed } });
    await runOutsideDbContext(() => withDbAccessContext(orgContext(t.orgId, randomUUID()), async () => {
      schedulePeripheralReconcileForGroupStanding(t.groups.reviewed, 'group_review_changed');
    }));
    await vi.waitFor(() => expect(pushedDevices()).toEqual([t.d.P, t.d.A, t.d.X].sort()));
  });

  it('a group with no peripheral rule queues nothing', async () => {
    expect((await decideAs('admit', [t.d.P])).ok).toBe(true);
    // Give the after-commit work time to run before asserting nothing was queued.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(pushedDevices()).toEqual([]);
  });
});

describe('statements per resolution (#14050)', () => {
  /** Data statements of one resolution, transaction bookkeeping left out. */
  const statementsFor = async (deviceId: string) => {
    // Once unrecorded first, so a one-time process cache fill is not counted.
    await effective(deviceId);
    recorder.statements.length = 0;
    recorder.recording = true;
    try {
      await effective(deviceId);
    } finally {
      recorder.recording = false;
    }
    return recorder.statements.filter((q) => !/^(begin|commit|rollback|savepoint|release|select set_config)/i.test(q.trim())).length;
  };

  it('a device whose groups carry no peripheral rule pays no statement for judging them', async () => {
    await peripheral(t, 'org-block', { action: 'block', target: { type: 'organization' } });
    expect(await statementsFor(t.d.P)).toBe(NO_GROUP_RULE_STATEMENTS);
    expect(await statementsFor(t.d.N)).toBe(NO_GROUP_RULE_STATEMENTS);
  });

  it('a device in a group that carries a peripheral rule pays the judgement of that group only', async () => {
    await peripheral(t, 'org-block', { action: 'block', target: { type: 'organization' } });
    await peripheral(t, 'group-allow', { action: 'allow', target: { type: 'group', groupId: t.groups.reviewed } });
    expect(await statementsFor(t.d.P)).toBe(GROUP_RULE_STATEMENTS);
    expect(await statementsFor(t.d.A)).toBe(GROUP_RULE_STATEMENTS);
  });
});
