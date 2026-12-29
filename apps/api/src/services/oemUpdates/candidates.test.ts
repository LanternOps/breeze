import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { OEM_LANES, type OemCategory, type OemLane } from '@breeze/shared';

const state = vi.hoisted(() => ({
  results: [] as unknown[][],
  wheres: [] as unknown[],
  selects: 0,
  openLanes: new Set<string>(['dell', 'hp', 'surface']),
  openCategories: ['bios', 'firmware', 'driver', 'application'] as string[],
}));

vi.mock('../../db', () => {
  const chainFor = (rows: unknown[]) => {
    const chain: Record<string, unknown> = {
      from: () => chain,
      innerJoin: () => chain,
      leftJoin: () => chain,
      where: (condition: unknown) => {
        state.wheres.push(condition);
        return chain;
      },
      orderBy: () => chain,
      limit: () => chain,
      then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows).then(resolve),
    };
    return chain;
  };
  return {
    db: {
      select: vi.fn(() => {
        state.selects += 1;
        return chainFor(state.results.shift() ?? []);
      }),
    },
    withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
  };
});

vi.mock('./resolver', () => ({ resolveOemUpdatesLinksForDevices: vi.fn() }));
vi.mock('../featureConfigResolver', () => ({
  checkDeviceMaintenanceWindow: vi.fn(),
  partnerTimezoneFrom: (column: string | null) => column,
}));
vi.mock('../sentry', () => ({ captureException: vi.fn() }));
vi.mock('./toolManifest', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./toolManifest')>();
  return {
    ...actual,
    isLaneOpen: vi.fn((lane: string) => state.openLanes.has(lane)),
    openCategoriesForLane: vi.fn(() => state.openCategories),
    getLaneManifest: vi.fn(() => ({ tool: { version: '5.7.2' } })),
  };
});

import { checkDeviceMaintenanceWindow } from '../featureConfigResolver';
import { captureException } from '../sentry';
import {
  decideScheduledRun,
  maxDispatchPerTick,
  selectDueDevices,
  type CandidateRow,
  type ScheduledRunStatus,
} from './candidates';
import { OEM_MAX_ATTEMPTS_PER_OCCURRENCE, stableOffsetMinutes } from './occurrence';
import { resolveOemUpdatesLinksForDevices, type ResolvedOemUpdatesLink } from './resolver';

// Third Wednesday of January 2027, an hour into a 01:00 to 05:00 UTC window.
const NOW = new Date('2027-01-20T02:00:00.000Z');
const OCCURRENCE = '2027-01';
const D1 = '00000000-0000-4000-8000-000000000001';

function device(over: Partial<CandidateRow> = {}): CandidateRow {
  return {
    deviceId: D1,
    orgId: 'org-1',
    partnerId: 'partner-1',
    osType: 'windows',
    isVirtual: false,
    deviceRole: 'workstation',
    agentVersion: '0.127.0',
    manufacturer: 'Dell Inc.',
    model: 'Latitude 5450',
    siteTimezone: null,
    orgSettings: null,
    partnerTimezone: 'UTC',
    partnerSettings: null,
    occurrenceKey: null,
    attempts: null,
    lastOutcome: null,
    lastAttemptAt: null,
    lastScheduledAttemptAt: null,
    applicability: null,
    notSupportedToolVersion: null,
    notSupportedModel: null,
    rebootPendingSince: null,
    takeoverState: null,
    commandStatus: null,
    ...over,
  } as CandidateRow;
}

/** The same link, with only the HP lane turned on. */
function hpLink(over: Record<string, unknown> = {}): ResolvedOemUpdatesLink {
  const resolved = link(over);
  resolved.settings.vendors = {
    hp: { enabled: true, categories: { bios: true, driver: true }, blockedUpdateIds: [] },
  } as ResolvedOemUpdatesLink['settings']['vendors'];
  return resolved;
}

function link(over: Record<string, unknown> = {}, vendor: Record<string, unknown> = {}): ResolvedOemUpdatesLink {
  return {
    linkId: 'link-1',
    configPolicyId: 'policy-1',
    assignedPolicyId: 'policy-1',
    invalidStoredSettings: false,
    settings: {
      version: 1,
      enabled: true,
      schedule: { weekOfMonth: 'third', dayOfWeek: 'wed', windowStart: '01:00', windowHours: 4 },
      catchUpNights: 7,
      reboot: 'overnight',
      vendors: {
        dell: {
          enabled: true,
          categories: { bios: true, driver: true },
          blockedUpdateIds: [] as string[],
          ...vendor,
        },
      },
      ...over,
    },
  } as ResolvedOemUpdatesLink;
}

const ARMED_POLICY = {
  orgId: null,
  partnerId: 'partner-1',
  inlineSettings: { enabled: true, vendors: { dell: { enabled: true, categories: { driver: true } } } },
};

/** The scope query, then one page of devices. */
function seed(rows: CandidateRow[], resolved: ResolvedOemUpdatesLink | null = link()) {
  state.results = [[ARMED_POLICY], rows];
  vi.mocked(resolveOemUpdatesLinksForDevices).mockResolvedValue(
    new Map(resolved ? rows.map((row) => [row.deviceId, resolved]) : []),
  );
}

beforeEach(() => {
  process.env.BREEZE_OEM_UPDATES_ENABLED = 'true';
  delete process.env.BREEZE_OEM_UPDATES_PARTNER_ALLOWLIST;
  delete process.env.BREEZE_OEM_UPDATES_DISABLED_LANES;
  delete process.env.OEM_UPDATES_MAX_DISPATCH_PER_TICK;
  state.results = [];
  state.wheres = [];
  state.selects = 0;
  state.openLanes = new Set(['dell', 'hp', 'surface']);
  state.openCategories = ['bios', 'firmware', 'driver', 'application'];
  vi.mocked(resolveOemUpdatesLinksForDevices).mockReset();
  vi.mocked(checkDeviceMaintenanceWindow).mockReset();
  vi.mocked(checkDeviceMaintenanceWindow).mockResolvedValue({ active: false, suppressPatching: false } as never);
  vi.mocked(captureException).mockClear();
});

afterEach(() => {
  delete process.env.BREEZE_OEM_UPDATES_ENABLED;
  delete process.env.OEM_UPDATES_MAX_DISPATCH_PER_TICK;
});

describe('selectDueDevices: the early exits', () => {
  it('reads nothing with the flag off', async () => {
    process.env.BREEZE_OEM_UPDATES_ENABLED = 'false';
    await expect(selectDueDevices(NOW, { limit: 200 })).resolves.toEqual([]);
    expect(state.selects).toBe(0);
  });

  it('stops after one read when no active link exists', async () => {
    state.results = [[]];
    await expect(selectDueDevices(NOW, { limit: 200 })).resolves.toEqual([]);
    expect(state.selects).toBe(1);
  });

  it('stops after one read when no active link arms anything', async () => {
    state.results = [[{ orgId: 'org-1', partnerId: null, inlineSettings: { enabled: false } }]];
    await expect(selectDueDevices(NOW, { limit: 200 })).resolves.toEqual([]);
    expect(state.selects).toBe(1);
  });

  it('flag off for the partner: an allowlist that leaves out the only armed partner reads no devices', async () => {
    process.env.BREEZE_OEM_UPDATES_PARTNER_ALLOWLIST = 'partner-2';
    state.results = [[ARMED_POLICY]];
    await expect(selectDueDevices(NOW, { limit: 200 })).resolves.toEqual([]);
    expect(state.selects).toBe(1);
  });

  it('flag off for the partner: an org-owned policy in another partner still leaves this device out', async () => {
    process.env.BREEZE_OEM_UPDATES_PARTNER_ALLOWLIST = 'partner-2';
    state.results = [[{ ...ARMED_POLICY, orgId: 'org-1', partnerId: null }], [device()]];
    vi.mocked(resolveOemUpdatesLinksForDevices).mockResolvedValue(new Map([[D1, link()]]));
    await expect(selectDueDevices(NOW, { limit: 200 })).resolves.toEqual([]);
  });
});

describe('selectDueDevices: the device query', () => {
  async function deviceWhere(): Promise<{ sql: string; params: unknown[] }> {
    seed([]);
    await selectDueDevices(NOW, { limit: 200 });
    const query = new PgDialect().sqlToQuery(state.wheres[1] as SQL);
    return { sql: query.sql, params: query.params };
  }

  it('is Windows and online', async () => {
    const { sql, params } = await deviceWhere();
    expect(sql).toContain('"devices"."os_type" =');
    expect(params).toContain('windows');
    expect(sql).toContain('"devices"."status" =');
    expect(params).toContain('online');
  });

  it('excludes ephemeral devices', async () => {
    expect((await deviceWhere()).sql).toContain('"devices"."is_ephemeral" =');
  });

  it('excludes parked devices', async () => {
    expect((await deviceWhere()).sql).toContain("'unassigned_pool'");
  });

  it('excludes virtual machines', async () => {
    expect((await deviceWhere()).sql).toContain('"devices"."is_virtual" =');
  });

  it('excludes the server role', async () => {
    const { sql, params } = await deviceWhere();
    expect(sql).toContain('"devices"."device_role" <>');
    expect(params).toContain('server');
  });

  it('reads only the orgs and partners an armed policy can reach', async () => {
    const { sql, params } = await deviceWhere();
    expect(sql).toContain('"organizations"."partner_id" in');
    expect(params).toContain('partner-1');
  });
});

describe('selectDueDevices: what a due device carries', () => {
  it('carries the decision: org, occurrence, notAfter, the policy side', async () => {
    seed([device()]);
    const [due] = await selectDueDevices(NOW, { limit: 200 });
    expect(due).toMatchObject({
      deviceId: D1,
      orgId: 'org-1',
      lane: 'dell',
      timezone: 'UTC',
      occurrenceKey: OCCURRENCE,
      requestedCategories: ['bios', 'driver'],
      blockedUpdateIds: [],
      rebootControlled: true,
      // Two hours before the 05:00 close: a Dell run ends with a restart inside the window (#14713).
      notAfter: new Date('2027-01-20T03:00:00.000Z'),
    });
  });

  it('reads the window in the device site timezone', async () => {
    seed([device({ siteTimezone: 'America/New_York' })]);
    // 02:00 UTC is 21:00 the evening before in New York: not in a window.
    await expect(selectDueDevices(NOW, { limit: 200 })).resolves.toEqual([]);
  });
});

describe('selectDueDevices: one exclusion each', () => {
  async function selected(row: CandidateRow, resolved: ResolvedOemUpdatesLink | null = link(), now = NOW) {
    seed([row], resolved);
    return (await selectDueDevices(now, { limit: 200 })).map((due) => due.deviceId);
  }

  it('the control: a plain due device is selected', async () => {
    await expect(selected(device())).resolves.toEqual([D1]);
  });

  it('a Dell blocklist stored before #12265: the agent would refuse the run, so none is selected, and it is reported once per link', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const legacy = { ...link({}, { blockedUpdateIds: ['BLOCKED-1'] }), linkId: 'link-legacy-dell' };
    await expect(selected(device(), legacy)).resolves.toEqual([]);
    await expect(selected(device(), legacy)).resolves.toEqual([]);
    const reports = vi.mocked(captureException).mock.calls
      .filter(([error]) => String((error as Error).message).includes('link-legacy-dell'));
    expect(reports).toHaveLength(1);
    expect(String((reports[0]![0] as Error).message)).toMatch(/blocked update IDs for dell/);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  // #12265 x #12266: a run in flight and tonight's scheduled attempt are refused inside
  // the decision now, after the blocklist. Neither may swallow the report.
  it('a Dell blocklist is still reported when a run is in flight or tonight was attempted', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const cases = {
      'link-legacy-in-flight': device({ lastTrigger: 'on_demand', commandStatus: 'sent' }),
      'link-legacy-attempted': device({
        occurrenceKey: OCCURRENCE,
        attempts: 1,
        lastTrigger: 'scheduled',
        lastOutcome: 'failed',
        lastAttemptAt: new Date('2027-01-20T01:20:00.000Z'),
        lastScheduledAttemptAt: new Date('2027-01-20T01:20:00.000Z'),
        commandStatus: 'completed',
      }),
    };
    for (const [linkId, row] of Object.entries(cases)) {
      const legacy = { ...link({}, { blockedUpdateIds: ['BLOCKED-1'] }), linkId };
      await expect(selected(row, legacy), linkId).resolves.toEqual([]);
      const reports = vi.mocked(captureException).mock.calls
        .filter(([error]) => String((error as Error).message).includes(linkId));
      expect(reports, linkId).toHaveLength(1);
    }
    warn.mockRestore();
  });

  it('virtual, in case the query ever widens', async () => {
    await expect(selected(device({ isVirtual: true }))).resolves.toEqual([]);
  });

  it('server role, in case the query ever widens', async () => {
    await expect(selected(device({ deviceRole: 'server' }))).resolves.toEqual([]);
  });

  it('a manufacturer near-miss', async () => {
    await expect(selected(device({ manufacturer: 'Dell EMC' }))).resolves.toEqual([]);
  });

  it('not_supported for this tool version and model', async () => {
    await expect(selected(device({
      applicability: 'not_supported',
      notSupportedToolVersion: '5.7.2',
      notSupportedModel: 'Latitude 5450',
    }))).resolves.toEqual([]);
  });

  it('not_supported for an older tool version asks again', async () => {
    await expect(selected(device({
      applicability: 'not_supported',
      notSupportedToolVersion: '5.6.0',
      notSupportedModel: 'Latitude 5450',
    }))).resolves.toEqual([D1]);
  });

  it('finished this occurrence', async () => {
    for (const lastOutcome of ['success', 'success_reboot_required', 'no_updates'] as const) {
      await expect(selected(device({ occurrenceKey: OCCURRENCE, lastOutcome, lastTrigger: 'scheduled', attempts: 1 })), lastOutcome).resolves.toEqual([]);
    }
  });

  it('a Run Now success does not finish the occurrence: it may have skipped bios and firmware', async () => {
    await expect(selected(device({ occurrenceKey: OCCURRENCE, lastOutcome: 'success', lastTrigger: 'on_demand', attempts: 1 })))
      .resolves.toEqual([D1]);
  });

  it('a site left on its UTC default does not hide the org zone', async () => {
    // 02:00 UTC is 13:00 in Sydney: working hours, not the 01:00 window.
    await expect(selected(device({ siteTimezone: 'UTC', orgSettings: { timezone: 'Australia/Sydney' } }))).resolves.toEqual([]);
    // 14:30 UTC on the 20th is 01:30 on the 21st in Sydney: catch-up night 1 is open there.
    await expect(selected(
      device({ siteTimezone: 'UTC', orgSettings: { timezone: 'Australia/Sydney' } }),
      link(),
      new Date('2027-01-20T14:30:00.000Z'),
    )).resolves.toEqual([D1]);
  });

  it('a site, org and partner all on UTC is UTC', async () => {
    await expect(selected(device({ siteTimezone: 'utc', orgSettings: { timezone: 'UTC' }, partnerTimezone: 'UTC' }))).resolves.toEqual([D1]);
  });

  it('a finish from last month does not count', async () => {
    await expect(selected(device({ occurrenceKey: '2026-12', lastOutcome: 'success', lastTrigger: 'scheduled', attempts: 1 }))).resolves.toEqual([D1]);
  });

  it('run in flight', async () => {
    for (const commandStatus of ['pending', 'sent']) {
      await expect(selected(device({ commandStatus })), commandStatus).resolves.toEqual([]);
    }
  });

  it('a settled last command is not in flight', async () => {
    await expect(selected(device({ commandStatus: 'completed' }))).resolves.toEqual([D1]);
  });

  it('attempts at 3', async () => {
    await expect(selected(device({ occurrenceKey: OCCURRENCE, attempts: 3, lastOutcome: 'failed' }))).resolves.toEqual([]);
  });

  it('attempts at 3 from last month do not count', async () => {
    await expect(selected(device({ occurrenceKey: '2026-12', attempts: 3, lastOutcome: 'failed' }))).resolves.toEqual([D1]);
  });

  it('already attempted tonight: one run a night, the next night retries', async () => {
    const tonight = new Date('2027-01-20T01:20:00.000Z');
    const attempted = {
      occurrenceKey: OCCURRENCE,
      attempts: 1,
      lastOutcome: 'failed',
      lastTrigger: 'scheduled',
      lastAttemptAt: tonight,
      lastScheduledAttemptAt: tonight,
      commandStatus: 'completed',
    } as const;
    await expect(selected(device(attempted))).resolves.toEqual([]);
    await expect(selected(device(attempted), link(), new Date('2027-01-21T02:00:00.000Z'))).resolves.toEqual([D1]);
  });

  it('a Run now inside the window leaves the scheduled run due (#12266)', async () => {
    await expect(selected(device({
      lastOutcome: 'success',
      lastTrigger: 'on_demand',
      lastAttemptAt: new Date('2027-01-20T01:30:00.000Z'),
      lastScheduledAttemptAt: null,
      commandStatus: 'completed',
    }))).resolves.toEqual([D1]);
  });

  it('not in window', async () => {
    await expect(selected(device(), link(), new Date('2027-01-20T12:00:00.000Z'))).resolves.toEqual([]);
  });

  it('a scheduled run never starts after its notAfter, inside the last of the window', async () => {
    await expect(selected(device(), link(), new Date('2027-01-20T02:59:00.000Z'))).resolves.toEqual([D1]);
    await expect(selected(device(), link(), new Date('2027-01-20T03:00:00.000Z'))).resolves.toEqual([]);
  });

  // #14713: the same on every night a run can start. The catch-up nights and the retry
  // after a failed night come through this selection too.
  it('no catch-up night and no retry selects a Dell device after the cut-off', async () => {
    const retry = {
      occurrenceKey: OCCURRENCE,
      attempts: 1,
      lastOutcome: 'failed',
      lastTrigger: 'scheduled',
      lastAttemptAt: new Date('2027-01-20T01:20:00.000Z'),
      lastScheduledAttemptAt: new Date('2027-01-20T01:20:00.000Z'),
      commandStatus: 'completed',
    } as const;
    for (const day of ['21', '24', '27']) {
      for (const row of [device(), device(retry)]) {
        await expect(selected(row, link(), new Date(`2027-01-${day}T02:59:00.000Z`)), day).resolves.toEqual([D1]);
        await expect(selected(row, link(), new Date(`2027-01-${day}T03:00:00.000Z`)), day).resolves.toEqual([]);
      }
    }
  });

  it('a window too short to hold a Dell run selects no Dell device', async () => {
    const short = link({ schedule: { weekOfMonth: 'third', dayOfWeek: 'wed', windowStart: '01:00', windowHours: 2 } });
    for (const minute of ['00', '01', '30', '59']) {
      await expect(selected(device(), short, new Date(`2027-01-20T01:${minute}:00.000Z`)), minute).resolves.toEqual([]);
    }
  });

  it('offset not reached', async () => {
    const id = Array.from({ length: 50 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
      .find((candidate) => stableOffsetMinutes(candidate, 240, 'dell') >= 5)!;
    const offset = stableOffsetMinutes(id, 240, 'dell');
    const start = new Date('2027-01-20T01:00:00.000Z').getTime();
    await expect(selected(device({ deviceId: id }), link(), new Date(start + (offset - 1) * 60_000))).resolves.toEqual([]);
    await expect(selected(device({ deviceId: id }), link(), new Date(start + offset * 60_000))).resolves.toEqual([id]);
  });

  it('maintenance suppressed', async () => {
    vi.mocked(checkDeviceMaintenanceWindow).mockResolvedValue({ active: true, suppressPatching: true } as never);
    await expect(selected(device())).resolves.toEqual([]);
  });

  it('a maintenance window that does not suppress patching runs', async () => {
    vi.mocked(checkDeviceMaintenanceWindow).mockResolvedValue({ active: true, suppressPatching: false } as never);
    await expect(selected(device())).resolves.toEqual([D1]);
  });

  it('a maintenance lookup that fails leaves the device out and says so', async () => {
    vi.mocked(checkDeviceMaintenanceWindow).mockRejectedValue(new Error('boom'));
    await expect(selected(device())).resolves.toEqual([]);
    expect(captureException).toHaveBeenCalledTimes(1);
  });

  it('flag off for the partner', async () => {
    process.env.BREEZE_OEM_UPDATES_PARTNER_ALLOWLIST = 'partner-2';
    state.results = [[{ ...ARMED_POLICY, partnerId: 'partner-1', orgId: 'org-1' }], [device()]];
    vi.mocked(resolveOemUpdatesLinksForDevices).mockResolvedValue(new Map([[D1, link()]]));
    await expect(selectDueDevices(NOW, { limit: 200 })).resolves.toEqual([]);
  });

  it('no link reaches it', async () => {
    await expect(selected(device(), null)).resolves.toEqual([]);
  });

  it('policy off, vendor off, or stored settings unreadable', async () => {
    await expect(selected(device(), link({ enabled: false }))).resolves.toEqual([]);
    await expect(selected(device(), link({}, { enabled: false }))).resolves.toEqual([]);
    await expect(selected(device(), { ...link(), invalidStoredSettings: true })).resolves.toEqual([]);
  });

  it('a vendor the policy does not name', async () => {
    await expect(selected(device({ manufacturer: 'HP' }))).resolves.toEqual([]);
  });

  it('the agent is too old, so it cannot use up the tick', async () => {
    await expect(selected(device({ agentVersion: '0.126.0' }))).resolves.toEqual([]);
  });

  it('a closed lane, so it cannot use up the tick', async () => {
    state.openLanes = new Set();
    await expect(selected(device())).resolves.toEqual([]);
  });

  it('a lane kill switch', async () => {
    process.env.BREEZE_OEM_UPDATES_DISABLED_LANES = 'dell';
    await expect(selected(device())).resolves.toEqual([]);
  });

  it('no asked-for category is open', async () => {
    state.openCategories = ['application'];
    await expect(selected(device())).resolves.toEqual([]);
  });

  it('reboot never with only bios and firmware asked for has nothing to send', async () => {
    await expect(selected(device(), link({ reboot: 'never' }, { categories: { bios: true, firmware: true } }))).resolves.toEqual([]);
  });

  it('a pending reboot under overnight waits for the reboot', async () => {
    await expect(selected(device({ rebootPendingSince: new Date('2027-01-19T02:00:00.000Z') }))).resolves.toEqual([]);
  });

  // #14673: every Dell category needs a reboot Breeze controls, so `never` sends no
  // Dell run at all. The HP lane keeps asking the tool (decideScheduledRun below).
  it('reboot never sends a Dell device nothing, drivers and applications included', async () => {
    await expect(selected(device(), link({ reboot: 'never' }, {
      categories: { bios: true, firmware: true, driver: true, application: true },
    }))).resolves.toEqual([]);
    await expect(selected(
      device({ rebootPendingSince: new Date('2027-01-19T02:00:00.000Z') }),
      link({ reboot: 'never' }, { categories: { driver: true } }),
    )).resolves.toEqual([]);
  });

  it('a release still on its way to the agent', async () => {
    await expect(selected(device({ takeoverState: 'releasing' }))).resolves.toEqual([]);
  });
});

describe('selectDueDevices: paging', () => {
  it('reads the next page after the last id of a full one, and selects from it', async () => {
    const full = Array.from({ length: 500 }, (_, i) =>
      device({ deviceId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, agentVersion: '0.126.0' }));
    const last = full[full.length - 1]!.deviceId;
    const onPageTwo = '00000000-0000-4000-9000-000000000001';
    state.results = [[ARMED_POLICY], full, [device({ deviceId: onPageTwo })]];
    vi.mocked(resolveOemUpdatesLinksForDevices).mockImplementation(async (deviceIds) =>
      new Map(deviceIds.map((deviceId) => [deviceId, link()])));

    const due = await selectDueDevices(NOW, { limit: 200 });

    expect(due.map((d) => d.deviceId)).toEqual([onPageTwo]);
    const second = new PgDialect().sqlToQuery(state.wheres[2] as SQL);
    expect(second.sql).toContain('"devices"."id" >');
    expect(second.params).toContain(last);
  });

  it('the wrap-round pass stops at the cursor it started from', async () => {
    state.results = [[ARMED_POLICY], [], []];
    await selectDueDevices(NOW, { limit: 200, startAfter: D1 });
    const wrap = new PgDialect().sqlToQuery(state.wheres[2] as SQL);
    expect(wrap.sql).toContain('"devices"."id" <=');
    expect(wrap.params).toContain(D1);
  });

  it('an org-owned policy scopes the query to that org', async () => {
    state.results = [[{ ...ARMED_POLICY, orgId: 'org-1', partnerId: null }], []];
    await selectDueDevices(NOW, { limit: 200 });
    const { sql, params } = new PgDialect().sqlToQuery(state.wheres[1] as SQL);
    expect(sql).toContain('"devices"."org_id" in');
    expect(params).toContain('org-1');
  });
});

describe('selectDueDevices: the cap', () => {
  const ids = ['1', '2', '3', '4'].map((n) => `00000000-0000-4000-8000-00000000000${n}`);

  it('stops at the limit', async () => {
    seed(ids.map((deviceId) => device({ deviceId })));
    const due = await selectDueDevices(NOW, { limit: 2 });
    expect(due.map((d) => d.deviceId)).toEqual(ids.slice(0, 2));
  });

  it('checks maintenance only for devices that are otherwise due', async () => {
    seed([device({ deviceId: ids[0] }), device({ deviceId: ids[1], commandStatus: 'sent' })]);
    await selectDueDevices(NOW, { limit: 200 });
    expect(checkDeviceMaintenanceWindow).toHaveBeenCalledTimes(1);
    expect(checkDeviceMaintenanceWindow).toHaveBeenCalledWith(ids[0], NOW);
  });

  it('resumes after the cursor, then wraps round to the start', async () => {
    state.results = [[ARMED_POLICY], [device({ deviceId: ids[2] })], [device({ deviceId: ids[0] })]];
    vi.mocked(resolveOemUpdatesLinksForDevices).mockImplementation(async (deviceIds) =>
      new Map(deviceIds.map((deviceId) => [deviceId, link()])));
    const due = await selectDueDevices(NOW, { limit: 200, startAfter: ids[1] });
    expect(due.map((d) => d.deviceId)).toEqual([ids[2], ids[0]]);
  });

  it('defaults to 200 and takes the env', () => {
    expect(maxDispatchPerTick()).toBe(200);
    process.env.OEM_UPDATES_MAX_DISPATCH_PER_TICK = '50';
    expect(maxDispatchPerTick()).toBe(50);
  });

  it('an unusable env value keeps the default', () => {
    for (const value of ['0', '-1', 'lots', '1.5']) {
      process.env.OEM_UPDATES_MAX_DISPATCH_PER_TICK = value;
      expect(maxDispatchPerTick(), value).toBe(200);
    }
  });
});

describe('decideScheduledRun', () => {
  const lane: OemLane = 'dell';
  const base = { deviceId: D1, lane, status: {}, timezone: 'UTC', now: NOW };

  it('asks for what the policy turned on, in the fixed order', () => {
    const decision = decideScheduledRun({
      ...base,
      link: link({}, { categories: { driver: true, firmware: false, bios: true } }),
    });
    expect(decision).toMatchObject({ due: true, requestedCategories: ['bios', 'driver'] satisfies OemCategory[] });
  });

  it('reboot never is not a reboot Breeze controls (HP)', () => {
    expect(decideScheduledRun({ ...base, lane: 'hp', link: hpLink({ reboot: 'never' }) }))
      .toMatchObject({ due: true, rebootControlled: false, requestedCategories: ['bios', 'driver'] });
  });

  it('a pending reboot under never keeps asking the HP tool', () => {
    expect(decideScheduledRun({
      ...base,
      lane: 'hp',
      status: { rebootPendingSince: new Date('2027-01-19T02:00:00.000Z') },
      link: hpLink({ reboot: 'never' }),
    })).toMatchObject({ due: true, rebootControlled: false });
  });

  // #14713: a Dell run may take the 110 minutes the agent allows it, and the Dell tool then
  // restarts the device, so its last start is 120 minutes before the window closes.
  describe('the cut-off before the window closes', () => {
    const SCHEDULE = { weekOfMonth: 'third', dayOfWeek: 'wed', windowStart: '01:00' } as const;
    const at = (time: string) => new Date(`2027-01-20T${time}.000Z`);

    it('Dell: due a second before 03:00 in a 01:00 to 05:00 window, refused at 03:00', () => {
      expect(decideScheduledRun({ ...base, link: link(), now: at('02:59:59') })).toMatchObject({ due: true, notAfter: at('03:00:00') });
      expect(decideScheduledRun({ ...base, link: link(), now: at('03:00:00') })).toEqual({ due: false, reason: 'past_not_after' });
    });

    it('HP: unchanged, due until 04:00', () => {
      const hp = { ...base, lane: 'hp' as const, link: hpLink() };
      expect(decideScheduledRun({ ...hp, now: at('03:59:59') })).toMatchObject({ due: true, notAfter: at('04:00:00') });
      expect(decideScheduledRun({ ...hp, now: at('04:00:00') })).toEqual({ due: false, reason: 'past_not_after' });
    });

    it.each([1, 2])('a %i-hour window holds no Dell run, all window long, with a reason of its own', (windowHours) => {
      const short = link({ schedule: { ...SCHEDULE, windowHours } });
      for (let minute = 0; minute < windowHours * 60; minute += 10) {
        const now = new Date(at('01:00:00').getTime() + minute * 60_000);
        expect(decideScheduledRun({ ...base, link: short, now }), `minute ${minute}`).toEqual({ due: false, reason: 'window_too_short' });
      }
    });

    it('3 hours is enough', () => {
      const enough = link({ schedule: { ...SCHEDULE, windowHours: 3 } });
      expect(decideScheduledRun({ ...base, link: enough, now: at('01:59:59') })).toMatchObject({ due: true, notAfter: at('02:00:00') });
    });

    it('the same short window still runs the HP lane of the policy', () => {
      const short = hpLink({ schedule: { ...SCHEDULE, windowHours: 1 } });
      expect(decideScheduledRun({ ...base, lane: 'hp', link: short, now: at('01:15:00') })).toMatchObject({ due: true });
    });

    it('a clock change that shortens tonight to 2 hours starts no Dell run', () => {
      // New York springs forward at 02:00 on 14 March 2027, so 01:00 to 04:00 lasts 2 hours.
      const shortened = link({ schedule: { weekOfMonth: 'second', dayOfWeek: 'sun', windowStart: '01:00', windowHours: 3 } });
      const night = { ...base, link: shortened, timezone: 'America/New_York' };
      expect(decideScheduledRun({ ...night, now: new Date('2027-03-14T06:00:00.000Z') })).toEqual({ due: false, reason: 'window_too_short' });
      // The next night is 3 hours again.
      expect(decideScheduledRun({ ...night, now: new Date('2027-03-15T05:50:00.000Z') })).toMatchObject({ due: true });
    });

    it('a clock change that lengthens a 2-hour window does not make it long enough: the policy page says no Dell run', () => {
      // New York falls back at 02:00 on 7 November 2027, so 01:00 to 03:00 lasts 3 hours.
      const lengthened = link({ schedule: { weekOfMonth: 'first', dayOfWeek: 'sun', windowStart: '01:00', windowHours: 2 } });
      expect(decideScheduledRun({ ...base, link: lengthened, timezone: 'America/New_York', now: new Date('2027-11-07T05:50:00.000Z') }))
        .toEqual({ due: false, reason: 'window_too_short' });
    });
  });

  // #14673: the Dell tool restarts the device by itself when nobody is signed in.
  it.each([
    [{ driver: true }],
    [{ application: true }],
    [{ driver: true, application: true }],
    [{ bios: true, firmware: true, driver: true, application: true }],
  ])('reboot never sends no Dell run: %j', (categories) => {
    expect(decideScheduledRun({ ...base, link: link({ reboot: 'never' }, { categories }) }))
      .toEqual({ due: false, reason: 'no_open_categories' });
  });

  it('reboot overnight sends a Dell driver run, under reboot control', () => {
    expect(decideScheduledRun({ ...base, link: link({}, { categories: { driver: true } }) }))
      .toMatchObject({ due: true, rebootControlled: true, requestedCategories: ['driver'] });
  });

  it('names why a device is not due', () => {
    expect(decideScheduledRun({ ...base, link: null })).toEqual({ due: false, reason: 'no_link' });
    expect(decideScheduledRun({ ...base, link: link({ enabled: false }) })).toEqual({ due: false, reason: 'link_disabled' });
    expect(decideScheduledRun({ ...base, link: link({}, { enabled: false }) })).toEqual({ due: false, reason: 'vendor_disabled' });
    expect(decideScheduledRun({ ...base, link: link(), now: new Date('2027-01-20T12:00:00.000Z') }))
      .toEqual({ due: false, reason: 'not_in_window' });
  });

  // #12265: a Dell policy saved with blocked IDs before the validator refused them.
  it('a stored Dell blocklist is not due, with its own reason; an empty one runs', () => {
    expect(decideScheduledRun({ ...base, link: link({}, { blockedUpdateIds: ['BLOCKED-1'] }) }))
      .toEqual({ due: false, reason: 'blocked_ids_unsupported' });
    expect(decideScheduledRun({ ...base, link: link({}, { blockedUpdateIds: [] }) })).toMatchObject({ due: true, blockedUpdateIds: [] });
  });

  it("another vendor's blocklist still reaches the run, and a Dell list does not stop the HP lane", () => {
    const both = link({}, { blockedUpdateIds: ['BLOCKED-1'] });
    both.settings.vendors.hp = { enabled: true, categories: { driver: true }, blockedUpdateIds: ['HP-1'] };
    expect(decideScheduledRun({ ...base, lane: 'hp', link: both })).toMatchObject({ due: true, blockedUpdateIds: ['HP-1'] });
    expect(decideScheduledRun({ ...base, link: both })).toEqual({ due: false, reason: 'blocked_ids_unsupported' });
  });
});

// #12266: a Run now must not use up the night's scheduled run. The decision is shared
// by every lane, so each case runs for each of them.
describe.each(OEM_LANES)('decideScheduledRun: scheduled and on-demand attempts (%s)', (lane) => {
  // The window opens at 01:00 UTC on the 20th; NOW is 02:00, past every device offset.
  const BEFORE_WINDOW = new Date('2027-01-20T00:50:00.000Z');
  const SCHEDULED_AT = new Date('2027-01-20T01:20:00.000Z');
  const RUN_NOW_AT = new Date('2027-01-20T01:40:00.000Z');
  const LAST_NIGHT = new Date('2027-01-19T01:20:00.000Z');
  const laneLink = () => link({
    vendors: { [lane]: { enabled: true, categories: { driver: true }, blockedUpdateIds: [] } },
  });
  const decide = (status: ScheduledRunStatus, now = NOW) =>
    decideScheduledRun({ deviceId: D1, lane, status, link: laneLink(), timezone: 'UTC', now });

  it('a finished Run now inside the window leaves the scheduled run due', () => {
    expect(decide({
      lastTrigger: 'on_demand',
      lastOutcome: 'success',
      lastAttemptAt: RUN_NOW_AT,
      lastScheduledAttemptAt: null,
      commandStatus: 'completed',
    })).toMatchObject({ due: true, occurrenceKey: OCCURRENCE });
  });

  it('a scheduled attempt tonight still refuses a second scheduled attempt', () => {
    expect(decide({
      occurrenceKey: OCCURRENCE,
      attempts: 1,
      lastTrigger: 'scheduled',
      lastOutcome: 'failed',
      lastAttemptAt: SCHEDULED_AT,
      lastScheduledAttemptAt: SCHEDULED_AT,
      commandStatus: 'completed',
    })).toEqual({ due: false, reason: 'attempted_tonight' });
  });

  it('a Run now after tonight\'s scheduled attempt does not reopen the night', () => {
    expect(decide({
      occurrenceKey: OCCURRENCE,
      attempts: 1,
      lastTrigger: 'on_demand',
      lastOutcome: 'failed',
      lastAttemptAt: RUN_NOW_AT,
      lastScheduledAttemptAt: SCHEDULED_AT,
      commandStatus: 'completed',
    })).toEqual({ due: false, reason: 'attempted_tonight' });
  });

  it('a scheduled run still in flight tonight reads as attempted, not in progress', () => {
    expect(decide({
      occurrenceKey: OCCURRENCE,
      lastTrigger: 'scheduled',
      lastAttemptAt: SCHEDULED_AT,
      lastScheduledAttemptAt: SCHEDULED_AT,
      commandStatus: 'sent',
    })).toEqual({ due: false, reason: 'attempted_tonight' });
  });

  it('a Run now still in flight holds the scheduled run with its own reason, and records nothing', () => {
    for (const commandStatus of ['pending', 'sent']) {
      expect(decide({
        lastTrigger: 'on_demand',
        lastAttemptAt: BEFORE_WINDOW,
        lastScheduledAttemptAt: null,
        commandStatus,
      }), commandStatus).toEqual({ due: false, reason: 'run_in_progress' });
    }
  });

  it('once that Run now settles, the same night\'s scheduled run is due', () => {
    expect(decide({
      lastTrigger: 'on_demand',
      lastOutcome: 'no_updates',
      lastAttemptAt: BEFORE_WINDOW,
      lastScheduledAttemptAt: null,
      commandStatus: 'completed',
    })).toMatchObject({ due: true });
  });

  it('a run in flight never hides an earlier reason: the window, the notAfter, a finish, the attempts', () => {
    const inFlight = { lastTrigger: 'on_demand', lastAttemptAt: BEFORE_WINDOW, commandStatus: 'sent' } as const;
    expect(decide(inFlight, new Date('2027-01-20T12:00:00.000Z'))).toEqual({ due: false, reason: 'not_in_window' });
    expect(decide(inFlight, new Date('2027-01-20T04:00:00.000Z'))).toEqual({ due: false, reason: 'past_not_after' });
    expect(decide({ ...inFlight, occurrenceKey: OCCURRENCE, lastTrigger: 'scheduled', lastOutcome: 'success', attempts: 1 }))
      .toEqual({ due: false, reason: 'finished' });
    expect(decide({ ...inFlight, occurrenceKey: OCCURRENCE, lastOutcome: 'failed', attempts: 3 }))
      .toEqual({ due: false, reason: 'attempts_exhausted' });
  });

  it('a run in flight is named before a pending reboot', () => {
    expect(decide({ lastTrigger: 'on_demand', lastAttemptAt: BEFORE_WINDOW, commandStatus: 'pending', rebootPendingSince: BEFORE_WINDOW }))
      .toEqual({ due: false, reason: 'run_in_progress' });
  });

  it('last night\'s scheduled attempt does not count tonight', () => {
    expect(decide({
      occurrenceKey: OCCURRENCE,
      attempts: 1,
      lastTrigger: 'scheduled',
      lastOutcome: 'failed',
      lastAttemptAt: LAST_NIGHT,
      lastScheduledAttemptAt: LAST_NIGHT,
      commandStatus: 'completed',
    })).toMatchObject({ due: true });
  });
});

// #12265 x #12266: the order of the refusals. A stored blocklist the lane cannot honour
// (Dell) is a property of the policy, not of tonight, so it is named before every
// window, attempt and in-flight reason: those would otherwise hide it from the report,
// and a refusal never reaches the seam, so nothing is recorded either way. Only a link
// or vendor that is off outranks it. Lanes that honour a blocklist keep the #12266
// reasons unchanged and carry the IDs on a due run.
describe.each(OEM_LANES)('decideScheduledRun: a stored blocklist against the other reasons (%s)', (lane) => {
  const BEFORE_WINDOW = new Date('2027-01-20T00:50:00.000Z');
  const SCHEDULED_AT = new Date('2027-01-20T01:20:00.000Z');
  const unsupported = lane === 'dell';
  const blockedLink = (vendor: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => link({
    vendors: { [lane]: { enabled: true, categories: { driver: true }, blockedUpdateIds: ['BLOCKED-1'], ...vendor } },
    ...over,
  });
  const decide = (status: ScheduledRunStatus, now = NOW, resolved = blockedLink()) =>
    decideScheduledRun({ deviceId: D1, lane, status, link: resolved, timezone: 'UTC', now });
  const refusal = (otherwise: string) => ({ due: false, reason: unsupported ? 'blocked_ids_unsupported' : otherwise });

  it('a Run now in flight', () => {
    expect(decide({ lastTrigger: 'on_demand', lastAttemptAt: BEFORE_WINDOW, lastScheduledAttemptAt: null, commandStatus: 'sent' }))
      .toEqual(refusal('run_in_progress'));
  });

  it('a scheduled attempt tonight', () => {
    expect(decide({
      occurrenceKey: OCCURRENCE,
      attempts: 1,
      lastTrigger: 'scheduled',
      lastOutcome: 'failed',
      lastAttemptAt: SCHEDULED_AT,
      lastScheduledAttemptAt: SCHEDULED_AT,
      commandStatus: 'completed',
    })).toEqual(refusal('attempted_tonight'));
  });

  it("tonight's scheduled run still in flight", () => {
    expect(decide({
      occurrenceKey: OCCURRENCE,
      lastTrigger: 'scheduled',
      lastAttemptAt: SCHEDULED_AT,
      lastScheduledAttemptAt: SCHEDULED_AT,
      commandStatus: 'sent',
    })).toEqual(refusal('attempted_tonight'));
  });

  it('outside the window, attempts used up, a reboot pending', () => {
    expect(decide({}, new Date('2027-01-20T12:00:00.000Z'))).toEqual(refusal('not_in_window'));
    expect(decide({ occurrenceKey: OCCURRENCE, attempts: 3, lastTrigger: 'scheduled', lastOutcome: 'failed', commandStatus: 'completed' }))
      .toEqual(refusal('attempts_exhausted'));
    expect(decide({ rebootPendingSince: BEFORE_WINDOW, commandStatus: 'completed' })).toEqual(refusal('reboot_pending'));
  });

  it('a link or vendor that is off still outranks the blocklist', () => {
    expect(decide({}, NOW, blockedLink({}, { enabled: false }))).toEqual({ due: false, reason: 'link_disabled' });
    expect(decide({}, NOW, blockedLink({ enabled: false }))).toEqual({ due: false, reason: 'vendor_disabled' });
  });

  it('once nothing else stands in the way', () => {
    const decision = decide({ lastTrigger: 'on_demand', lastAttemptAt: BEFORE_WINDOW, lastScheduledAttemptAt: null, commandStatus: 'completed' });
    if (unsupported) expect(decision).toEqual({ due: false, reason: 'blocked_ids_unsupported' });
    else expect(decision).toMatchObject({ due: true, blockedUpdateIds: ['BLOCKED-1'] });
  });
});

// #14673: every Dell run is treated as one that restarts the device, and the Dell tool
// restarts it by itself within minutes of an install when nobody is signed in. So no
// scheduled Dell run may start outside the policy's nightly window: not on the regular
// night, not on a catch-up night, not on a retry. This walks a whole occurrence in
// five-minute steps, sends a run whenever one is due, fails it so the next night
// retries, and checks each start against the window computed here from the device's
// own wall clock, independently of the scheduler's occurrence code.
describe('decideScheduledRun: a Dell run starts only inside the nightly window', () => {
  const STEP_MS = 5 * 60_000;

  function localHourMinute(at: Date, timezone: string): number {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(at);
    const hour = Number(parts.find((p) => p.type === 'hour')!.value);
    const minute = Number(parts.find((p) => p.type === 'minute')!.value);
    return hour * 60 + minute;
  }

  it.each([
    ['UTC', '01:00', 4],
    ['America/New_York', '22:00', 3],
    ['Australia/Sydney', '00:30', 8],
  ] as const)('in %s, a %s window of %i hours', (timezone, windowStart, windowHours) => {
    const resolved = link(
      { schedule: { weekOfMonth: 'third', dayOfWeek: 'wed', windowStart, windowHours }, catchUpNights: 3 },
      { categories: { driver: true, application: true } },
    );
    const [h, m] = windowStart.split(':').map(Number) as [number, number];
    const openMinute = h * 60 + m;
    const closeMinute = openMinute + windowHours * 60;
    const inWindow = (at: Date) => {
      let local = localHourMinute(at, timezone);
      // A window that runs past midnight: the small hours belong to the night before.
      if (local < openMinute && closeMinute > 24 * 60) local += 24 * 60;
      return local >= openMinute && local < closeMinute;
    };

    let status: ScheduledRunStatus = {};
    const starts: Date[] = [];
    // The third Wednesday of January 2027 is the 20th: walk from the 19th to the 26th.
    for (let at = Date.parse('2027-01-19T00:00:00.000Z'); at < Date.parse('2027-01-26T00:00:00.000Z'); at += STEP_MS) {
      const now = new Date(at);
      const decision = decideScheduledRun({ deviceId: D1, lane: 'dell', status, link: resolved, timezone, now });
      if (!decision.due) continue;
      expect(decision.rebootControlled, now.toISOString()).toBe(true);
      expect(inWindow(now), `a Dell run due at ${now.toISOString()} (${timezone})`).toBe(true);
      expect(now.getTime()).toBeGreaterThanOrEqual(decision.windowStart.getTime());
      // The agent refuses to start at or after notAfter, and notAfter is inside the window.
      expect(now.getTime()).toBeLessThan(decision.notAfter.getTime());
      expect(decision.notAfter.getTime()).toBeLessThanOrEqual(decision.windowEnd.getTime());
      expect(inWindow(new Date(decision.notAfter.getTime() - 1))).toBe(true);
      // #14713: every night, retries included, 110 minutes for the run and 10 for Dell's own restart.
      expect(decision.windowEnd.getTime() - now.getTime()).toBeGreaterThan(120 * 60_000);
      starts.push(now);
      // The run fails: the next night retries (spec 4.2).
      status = {
        occurrenceKey: decision.occurrenceKey,
        attempts: (status.attempts ?? 0) + 1,
        lastOutcome: 'failed',
        lastTrigger: 'scheduled',
        lastAttemptAt: now,
        lastScheduledAttemptAt: now,
        commandStatus: 'completed',
      };
    }
    // The regular night and the retries on the catch-up nights all happened, each in a window.
    expect(starts.length).toBe(OEM_MAX_ATTEMPTS_PER_OCCURRENCE);
    expect(new Set(starts.map((s) => s.toISOString().slice(0, 10))).size).toBe(starts.length);
  });
});
