/**
 * #14572 part C: the security-scan schedule looks up the winning policy of
 * every candidate device in one batch per tick.
 *
 * The first suite pins the statements against real Postgres; the second that
 * the batch picks what the per-device resolver (the one the scan's claim uses)
 * picks, and that the schedule lists exactly the devices each policy wins.
 */
import './setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const recorder = vi.hoisted(() => ({ recording: false, statements: [] as Array<{ query: string; params: unknown }> }));

// Counts what the request pool sends; fixtures use the superuser test client or run while the recorder is off.
vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('postgres')>();
  const original = (actual as unknown as { default: (...args: unknown[]) => unknown }).default;
  const wrapped = (url: unknown, options?: { connection?: { application_name?: string } }) => {
    if (options?.connection?.application_name !== 'breeze-api') return original(url, options);
    return original(url, {
      ...options,
      debug: (_connection: number, query: string, params: unknown) => {
        if (recorder.recording) recorder.statements.push({ query, params });
      },
    });
  };
  Object.assign(wrapped, original);
  return { ...actual, default: wrapped };
});

import {
  resolveAllSecurityScanScheduledDevices, resolveSecurityScanPolicyForDevice, resolveSecurityScanPolicyWinnersForDevices,
} from '../../services/featureConfigResolver';
import { alertDevice, alertMonitor, alertPolicy, alertTenant, orgOwned, partnerOwned } from './alertEvaluationFixtures';
import { createOrganization, createSite } from './db-utils';
import { policyWinnerFleet } from './policyWinnerFleet';
import { seedDevice, sys } from './policySetFixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);

// Transaction statements, and the type catalogue the driver reads once on its first connection.
const PLUMBING = /^\s*(begin|commit|rollback|savepoint|release|set )|set_config\(|pg_catalog\.pg_type/i;
const SCHEDULED = { scheduledScans: true };

beforeEach(() => { recorder.recording = false; });

/** The batch and the per-device resolver name the same winning link for each device; returns the winning policies. */
async function agreed(deviceIds: string[]): Promise<Array<string | null>> {
  const winners = await sys(() => resolveSecurityScanPolicyWinnersForDevices(deviceIds));
  for (const deviceId of deviceIds) {
    const own = await sys(() => resolveSecurityScanPolicyForDevice(deviceId));
    expect(winners.get(deviceId)?.featureLinkId ?? null).toBe(own?.featureLinkId ?? null);
  }
  return deviceIds.map((id) => winners.get(id)?.configPolicyId ?? null);
}

describe('statements of one security-scan schedule lookup (#14572)', () => {
  /** `policies` scheduled policies, all assigned to one organization of `devices` devices. */
  async function lookup(policies: number, devices: number): Promise<number> {
    const t = await alertTenant();
    for (let i = 0; i < devices; i++) await alertDevice(t);
    for (let i = 0; i < policies; i++) {
      await alertPolicy(orgOwned(t), { security: SCHEDULED, assignments: [{ level: 'organization', targetId: t.orgId, priority: i }] });
    }
    recorder.statements = [];
    recorder.recording = true;
    try {
      const entries = await sys(() => resolveAllSecurityScanScheduledDevices());
      expect(entries.map((e) => e.deviceIds.length)).toEqual([devices]);
    } finally {
      recorder.recording = false;
    }
    return recorder.statements.filter(({ query }) => !PLUMBING.test(query)).length;
  }

  // The links, their assignments, one expansion per assignment, then the
  // hierarchies and the candidate assignments of every device.
  runDb('2 policies, 10 devices', async () => {
    expect(await lookup(2, 10)).toBe(6);
  });

  runDb('2 policies, 3 devices: the same', async () => {
    expect(await lookup(2, 3)).toBe(6);
  });

  runDb('1 policy, 10 devices: one expansion fewer', async () => {
    expect(await lookup(1, 10)).toBe(5);
  });
});

describe('the batch picks the per-device winner (#14572)', () => {
  runDb('reviewed group, device override, partner-wide policy and a sibling organization', async () => {
    const fleet = await policyWinnerFleet({ makeMonitor: (owner) => alertMonitor(owner), groupOverrides: {}, deviceOverrides: {} });
    const { devices, policies } = fleet;
    const names = Object.keys(devices) as Array<keyof typeof devices>;
    const winners = await agreed(names.map((name) => devices[name]));
    const nameOfPolicy = (id: string | null) => Object.entries(policies).find(([, policyId]) => policyId === id)?.[0] ?? id;
    expect(Object.fromEntries(names.map((name, i) => [name, nameOfPolicy(winners[i]!)]))).toEqual({
      plain: 'partnerWide',
      // A scan only detects: every stored member is covered, admitted or not; an admission alone does not count.
      admitted: 'group', proposed: 'group', admittedOnly: 'partnerWide',
      overridden: 'device', replaced: 'partnerWide', sibling: 'partnerWide',
    });

    const entries = await sys(() => resolveAllSecurityScanScheduledDevices());
    expect(Object.fromEntries(entries.map((e) => [nameOfPolicy(e.configPolicyId), e.deviceIds.map(fleet.nameOf).sort()]))).toEqual({
      partnerWide: ['admittedOnly', 'plain', 'replaced', 'sibling'],
      group: ['admitted', 'proposed'],
    });
    expect(entries.find((e) => e.configPolicyId === policies.partnerWide)).toMatchObject({
      orgId: null, partnerId: fleet.tenant.partnerId, settings: { scheduledScans: true, scanType: 'quick' },
    });
  });

  runDb('priority, role and OS filters, an inactive policy, a link from a parent policy', async () => {
    const t = await alertTenant();
    const [atSite, inherits] = [await alertDevice(t), await alertDevice(t)];
    const site = { level: 'site', targetId: t.siteId } as const;
    await alertPolicy(orgOwned(t), { security: SCHEDULED, assignments: [{ ...site, priority: -3, osFilter: ['linux'] }] });
    await alertPolicy(orgOwned(t), { security: SCHEDULED, assignments: [{ ...site, priority: -2, roleFilter: ['printer'] }] });
    await alertPolicy(orgOwned(t), { security: SCHEDULED, status: 'inactive', assignments: [{ ...site, priority: -1 }] });
    await alertPolicy(orgOwned(t), { security: SCHEDULED, assignments: [{ ...site, priority: 5 }] });
    const wins = await alertPolicy(orgOwned(t), { security: SCHEDULED, assignments: [{ ...site, priority: 1, osFilter: ['windows'] }] });
    const parentPolicyId = await alertPolicy(orgOwned(t), { security: SCHEDULED, status: 'inactive' });
    const child = await alertPolicy(orgOwned(t), { parentPolicyId, assignments: [{ level: 'device', targetId: inherits }] });
    expect(await agreed([atSite, inherits])).toEqual([wins, child]);
  });

  for (const lowFirst of [true, false]) {
    runDb(`equal level, priority and time: the lowest assignment id wins (${lowFirst ? 'low' : 'high'} id written first)`, async () => {
      const t = await alertTenant();
      const deviceId = await alertDevice(t);
      const createdAt = new Date(Date.UTC(2026, 0, 1));
      const ids = { low: '11111111-0000-4000-8000-000000014572', high: 'ffffffff-0000-4000-8000-000000014572' };
      const written: Record<string, string> = {};
      for (const which of lowFirst ? ['low', 'high'] as const : ['high', 'low'] as const) {
        written[which] = await alertPolicy(orgOwned(t), {
          security: SCHEDULED, assignments: [{ id: ids[which], level: 'organization', targetId: t.orgId, createdAt }],
        });
      }
      expect(await agreed([deviceId])).toEqual([written.low]);
    });
  }

  runDb.each([['quick_support', true], ['unassigned_pool', false]] as const)(
    'a device in the %s organization', async (type, partnerWideReaches) => {
      const t = await alertTenant();
      const orgId = (await createOrganization({ partnerId: t.partnerId, type })).id;
      const deviceId = await seedDevice(orgId, (await createSite({ orgId })).id, type);
      const policyId = await alertPolicy(partnerOwned(t), {
        security: SCHEDULED, assignments: [{ level: 'partner', targetId: t.partnerId }, { level: 'organization', targetId: orgId }],
      });
      expect(await agreed([deviceId])).toEqual([partnerWideReaches ? policyId : null]);
    },
  );

  runDb('a device that is gone, and no devices at all', async () => {
    const t = await alertTenant();
    const deviceId = await alertDevice(t);
    expect(await agreed([deviceId, '00000000-0000-4000-8000-000000014572'])).toEqual([null, null]);
    expect((await sys(() => resolveSecurityScanPolicyWinnersForDevices([]))).size).toBe(0);
  });
});
