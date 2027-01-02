/**
 * The windows of many devices in one read (#15454): a fixed number of
 * statements per 500 devices, and each device gets the window of its own
 * organization's policies. When a window opens and closes is
 * `services/deviceWindows.test.ts`.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

const recorder = vi.hoisted(() => ({ recording: false, statements: [] as string[] }));

// Counts what the request pool sends; fixtures use the superuser test client or run while the recorder is off.
vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('postgres')>();
  const original = (actual as unknown as { default: (...args: unknown[]) => unknown }).default;
  const wrapped = (url: unknown, options?: { connection?: { application_name?: string } }) => {
    if (options?.connection?.application_name !== 'breeze-api') return original(url, options);
    return original(url, {
      ...options,
      debug: (_connection: number, query: string) => {
        // postgres.js 4 also reports its own array-type lookup, once per pool.
        if (recorder.recording && !query.includes('typelem')) recorder.statements.push(query);
      },
    });
  };
  Object.assign(wrapped, original);
  return { ...actual, default: wrapped };
});

import { runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { deviceGroupMemberships, deviceGroups, devices } from '../../db/schema';
import { readDeviceWindows, type DeviceWindow } from '../../services/deviceWindows';
import { checkDeviceMaintenanceWindow } from '../../services/featureConfigResolver';
import { alertDevice, alertPolicy, alertTenant, orgOwned, partnerOwned, reviewedGroup, staticGroup, type AlertTenant } from './alertEvaluationFixtures';
import { createOrganization, createSite } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const NOW = new Date('2027-06-10T12:00:00Z');
const asSystem = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));
const daily = (windowStart: string, over: Record<string, unknown> = {}) => ({ recurrence: 'daily', windowStart, durationHours: 1, timezone: 'UTC', ...over });
/** `HH:MM` of the next opening: every policy here has its own, so a wrong winner gives another one. */
const nextAt = (window: DeviceWindow | null | undefined) => window?.next?.opensAt.toISOString().slice(11, 16);

async function siblingOrg(t: AlertTenant): Promise<AlertTenant> {
  const orgId = (await createOrganization({ partnerId: t.partnerId })).id;
  return { partnerId: t.partnerId, orgId, siteId: (await createSite({ orgId })).id };
}

async function recorded<T>(fn: () => Promise<T>): Promise<{ result: T; statements: string[] }> {
  return asSystem(async () => {
    recorder.statements = [];
    recorder.recording = true;
    try {
      return { result: await fn(), statements: [...recorder.statements] };
    } finally {
      recorder.recording = false;
    }
  });
}

/** `count` devices, spread over `policies` groups with a window each; every tenth has no group. */
async function fleet(count: number, policies: number): Promise<{ ids: string[]; without: number }> {
  const t = await alertTenant();
  const pg = getTestDb();
  const rows = await pg.insert(devices).values(Array.from({ length: count }, (_, i) => ({
    orgId: t.orgId, siteId: t.siteId, agentId: `windows-${randomUUID()}`, hostname: `windows-${i}`,
    osType: 'windows' as const, osVersion: '11', architecture: 'amd64', agentVersion: '2.0.0', status: 'online' as const,
  }))).returning({ id: devices.id });
  const ids = rows.map((row) => row.id);
  const groups = await pg.insert(deviceGroups).values(Array.from({ length: policies }, (_, i) => ({
    orgId: t.orgId, name: `Group ${i} ${randomUUID().slice(0, 8)}`, type: 'static' as const,
  }))).returning({ id: deviceGroups.id });
  const members = ids.filter((_, i) => i % 10 !== 0);
  await pg.insert(deviceGroupMemberships).values(members.map((deviceId, i) => ({
    deviceId, groupId: groups[i % policies]!.id, orgId: t.orgId, addedBy: 'manual' as const,
  })));
  for (const [i, group] of groups.entries()) {
    const minutes = String(i % 60).padStart(2, '0');
    await alertPolicy(orgOwned(t), {
      maintenance: daily(`${String(1 + Math.floor(i / 60)).padStart(2, '0')}:${minutes}`), assignments: [{ level: 'device_group', targetId: group.id }],
    });
  }
  return { ids, without: ids.length - members.length };
}

describe('statements', () => {
  runDb('1,000 devices take the statements of two batches, whatever the number of policies', async () => {
    const read = async (count: number, policies: number) => {
      const { ids, without } = await fleet(count, policies);
      const { result, statements } = await recorded(() => readDeviceWindows(ids, NOW));
      expect(result.size).toBe(count);
      expect([...result.values()].filter((window) => window === null)).toHaveLength(without);
      expect(new Set([...result.values()].filter(Boolean).map(nextAt)).size).toBe(policies);
      return statements.length;
    };
    const batch = await read(10, 1);
    expect(batch).toBeGreaterThan(0);
    expect(batch).toBeLessThan(10);
    expect(await read(500, 1)).toBe(batch);
    expect(await read(500, 60)).toBe(batch);
    // A transaction's own statements are part of a batch, so two batches are exactly twice one.
    expect(await read(1000, 60)).toBe(2 * batch);
  });

  runDb('groups whose rules name other groups cost one more statement per level, not per group', async () => {
    const read = async (count: number) => {
      const t = await alertTenant();
      const ids: string[] = [];
      for (let i = 0; i < count; i += 1) {
        const deviceId = await alertDevice(t);
        ids.push(deviceId);
        const named = await staticGroup(t, [deviceId]);
        const [group] = await getTestDb().insert(deviceGroups).values({
          orgId: t.orgId, name: `Names ${named}`, type: 'dynamic',
          filterConditions: { operator: 'AND', conditions: [{ field: 'groupId', operator: 'equals', value: named }] } as never, filterFieldsUsed: ['groupId'],
        }).returning({ id: deviceGroups.id });
        await getTestDb().insert(deviceGroupMemberships).values({ deviceId, groupId: group!.id, orgId: t.orgId, addedBy: 'dynamic_rule' });
        await alertPolicy(orgOwned(t), {
          maintenance: daily(`01:${String(i).padStart(2, '0')}`), assignments: [{ level: 'device_group', targetId: group!.id }],
        });
      }
      const { result, statements } = await recorded(() => readDeviceWindows(ids, NOW));
      expect(ids.map((id) => nextAt(result.get(id)))).toEqual(ids.map((_, i) => `01:${String(i).padStart(2, '0')}`));
      return statements.length;
    };
    // The five of a batch, and one for the groups that the rules name.
    expect(await read(2)).toBe(6);
    expect(await read(12)).toBe(6);
  });

  runDb('no devices: no statement', async () => {
    expect(await recorded(() => readDeviceWindows([], NOW))).toEqual({ result: new Map(), statements: [] });
  });
});

describe('whose window', () => {
  runDb('windows of two organizations in one batch do not mix', async () => {
    const a = await alertTenant();
    const b = await siblingOrg(a);
    const [deviceA, deviceB, groupedA, groupedB] = [await alertDevice(a), await alertDevice(b), await alertDevice(a), await alertDevice(b)];
    for (const [t, organization, group, member] of [[a, '01:00', '02:00', groupedA], [b, '03:00', '04:00', groupedB]] as const) {
      await alertPolicy(orgOwned(t), { maintenance: daily(organization), assignments: [{ level: 'organization', targetId: t.orgId }] });
      await alertPolicy(orgOwned(t), {
        maintenance: daily(group, { suppressPatching: t === b }), assignments: [{ level: 'device_group', targetId: await staticGroup(t, [member]) }],
      });
    }
    await alertPolicy(partnerOwned(a), { maintenance: daily('05:00'), assignments: [{ level: 'partner', targetId: a.partnerId }] });

    const windows = await asSystem(() => readDeviceWindows([deviceA, deviceB, groupedA, groupedB], NOW));

    expect([deviceA, groupedA, deviceB, groupedB].map((id) => nextAt(windows.get(id)))).toEqual(['01:00', '02:00', '03:00', '04:00']);
    expect([groupedA, groupedB].map((id) => windows.get(id)?.suppressPatching)).toEqual([false, true]);
  });

  runDb('a partner-wide policy reaches the devices of both, and no device of another partner', async () => {
    const a = await alertTenant();
    const [b, other] = [await siblingOrg(a), await alertTenant()];
    const [deviceA, deviceB, stranger] = [await alertDevice(a), await alertDevice(b), await alertDevice(other)];
    await alertPolicy(partnerOwned(a), { maintenance: daily('05:00'), assignments: [{ level: 'partner', targetId: a.partnerId }] });

    const windows = await asSystem(() => readDeviceWindows([deviceA, deviceB, stranger], NOW));

    expect([deviceA, deviceB].map((id) => nextAt(windows.get(id)))).toEqual(['05:00', '05:00']);
    expect(windows.has(stranger)).toBe(true);
    expect(windows.get(stranger)).toBeNull();
  });

  runDb('a device that is not visible is absent, in an organization\'s and in a partner\'s context', async () => {
    const a = await alertTenant();
    const [b, other] = [await siblingOrg(a), await alertTenant()];
    const ids = { own: await alertDevice(a), sibling: await alertDevice(b), stranger: await alertDevice(other), unknown: randomUUID() };
    for (const t of [a, b, other]) {
      await alertPolicy(orgOwned(t), { maintenance: daily('01:00'), assignments: [{ level: 'organization', targetId: t.orgId }] });
    }
    const readIn = (context: Partial<DbAccessContext>) => runOutsideDbContext(() => withDbAccessContext(
      { userId: null, currentPartnerId: a.partnerId, ...context } as DbAccessContext, () => readDeviceWindows(Object.values(ids), NOW),
    ));

    const organization = await readIn({ scope: 'organization', orgId: a.orgId, accessibleOrgIds: [a.orgId], accessiblePartnerIds: [] });
    expect([...organization.keys()]).toEqual([ids.own]);
    expect(nextAt(organization.get(ids.own))).toBe('01:00');

    const partner = await readIn({ scope: 'partner', orgId: null, accessibleOrgIds: [a.orgId, b.orgId], accessiblePartnerIds: [a.partnerId] });
    expect([...partner.keys()].sort()).toEqual([ids.own, ids.sibling].sort());
    expect([...partner.values()].map(nextAt)).toEqual(['01:00', '01:00']);
  });

  runDb('gives each device of a batch what it gets alone, whatever its groups\' rules name', async () => {
    const t = await alertTenant();
    const pg = getTestDb();
    const [unexplained, named, refused, outside, admitted, proposed] = [
      await alertDevice(t), await alertDevice(t), await alertDevice(t), await alertDevice(t), await alertDevice(t, 'pos-a'), await alertDevice(t, 'pos-p'),
    ];
    const addRow = (groupId: string, deviceId: string) => pg.insert(deviceGroupMemberships).values({ deviceId, groupId, orgId: t.orgId, addedBy: 'dynamic_rule' });
    // Holds one member that no person added: refused for that device only.
    const mixed = await staticGroup(t, [named]);
    await addRow(mixed, unexplained);
    // The same behind an exclusion refuses the group for everyone.
    const mixedOutside = await staticGroup(t, []);
    await addRow(mixedOutside, unexplained);
    const cleanOutside = await staticGroup(t, [proposed]);
    const naming = async (operator: 'equals' | 'notEquals', groupId: string, members: string[], windowStart: string) => {
      const [group] = await pg.insert(deviceGroups).values({
        orgId: t.orgId, name: `Names ${randomUUID().slice(0, 8)}`, type: 'dynamic',
        filterConditions: { operator: 'AND', conditions: [{ field: 'groupId', operator, value: groupId }] } as never, filterFieldsUsed: ['groupId'],
      }).returning({ id: deviceGroups.id });
      for (const deviceId of members) await addRow(group!.id, deviceId);
      await alertPolicy(orgOwned(t), { maintenance: daily(windowStart), assignments: [{ level: 'device_group', targetId: group!.id }] });
    };
    await naming('equals', mixed, [unexplained, named], '01:00');
    await naming('notEquals', mixedOutside, [refused], '02:00');
    await naming('notEquals', cleanOutside, [outside], '03:00');
    await alertPolicy(orgOwned(t), {
      maintenance: daily('04:00'),
      assignments: [{ level: 'device_group', targetId: await reviewedGroup(t, { members: [admitted, proposed], admitted: [admitted] }) }],
    });
    const ids = [unexplained, named, refused, outside, admitted, proposed];

    const { batch, alone } = await asSystem(async () => {
      const one = new Map<string, DeviceWindow | null>();
      for (const id of ids) one.set(id, (await readDeviceWindows([id], NOW)).get(id)!);
      return { batch: await readDeviceWindows(ids, NOW), alone: one };
    });

    expect(ids.map((id) => batch.get(id))).toEqual(ids.map((id) => alone.get(id)));
    expect(ids.map((id) => nextAt(batch.get(id)))).toEqual([undefined, '01:00', undefined, '03:00', '04:00', undefined]);
  });

  runDb('is open for exactly the devices that the one-device check calls open', async () => {
    const t = await alertTenant();
    const [closed, open, none, admitted, proposed] = [
      await alertDevice(t), await alertDevice(t), await alertDevice(t), await alertDevice(t, 'pos-a'), await alertDevice(t, 'pos-p'),
    ];
    await alertPolicy(orgOwned(t), { maintenance: daily('01:00'), assignments: [{ level: 'device', targetId: closed }] });
    await alertPolicy(orgOwned(t), { maintenance: daily('11:30', { durationHours: 2 }), assignments: [{ level: 'device', targetId: open }] });
    // A reviewed group chooses a window only for the device a person admitted.
    await alertPolicy(orgOwned(t), {
      maintenance: daily('11:00', { durationHours: 4 }),
      assignments: [{ level: 'device_group', targetId: await reviewedGroup(t, { members: [admitted, proposed], admitted: [admitted] }) }],
    });
    const ids = [closed, open, none, admitted, proposed];

    const { windows, single } = await asSystem(async () => {
      const one = new Map<string, boolean>();
      for (const id of ids) one.set(id, (await checkDeviceMaintenanceWindow(id, NOW)).active);
      return { windows: await readDeviceWindows(ids, NOW), single: one };
    });

    expect(ids.map((id) => Boolean(windows.get(id)?.open))).toEqual(ids.map((id) => single.get(id)));
    expect([...single.values()]).toEqual([false, true, false, true, false]);
    expect(windows.get(open)?.open).toEqual({ opensAt: new Date('2027-06-10T11:30:00Z'), closesAt: new Date('2027-06-10T13:30:00Z') });
    expect([none, proposed].map((id) => windows.get(id))).toEqual([null, null]);
  });
});
