/**
 * The security-scan schedule asks which policies could be due before it looks
 * up their devices. These suites pin that the scans stay the same, and that a
 * run with nothing due reads no devices at all.
 */
import './setup';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';

const recorder = vi.hoisted(() => ({ recording: false, statements: [] as string[] }));
/** `off`: every policy's devices are looked up. `zone-blind`: the filter does not see the partner's time zone. */
const filter = vi.hoisted(() => ({ mode: 'on' as 'on' | 'off' | 'zone-blind' }));

// Counts what the request pool sends; fixtures use the superuser test client or run while the recorder is off.
vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('postgres')>();
  const original = (actual as unknown as { default: (...args: unknown[]) => unknown }).default;
  const wrapped = (url: unknown, options?: { connection?: { application_name?: string } }) => {
    if (options?.connection?.application_name !== 'breeze-api') return original(url, options);
    return original(url, {
      ...options,
      debug: (_connection: number, query: string) => {
        if (recorder.recording) recorder.statements.push(query);
      },
    });
  };
  Object.assign(wrapped, original);
  return { ...actual, default: wrapped };
});

vi.mock('../../services/featureConfigResolver', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/featureConfigResolver')>();
  const resolveAll: typeof actual.resolveAllSecurityScanScheduledDevices = (couldBeDue) => {
    if (filter.mode === 'off') return actual.resolveAllSecurityScanScheduledDevices();
    if (filter.mode === 'on') return actual.resolveAllSecurityScanScheduledDevices(couldBeDue);
    return actual.resolveAllSecurityScanScheduledDevices((policy) => couldBeDue!({ ...policy, partnerTimezone: null }));
  };
  return { ...actual, resolveAllSecurityScanScheduledDevices: resolveAll };
});

import { processSchedulePolicies, shutdownSecurityScanWorkers } from '../../jobs/securityScanJobs';
import { closeScheduleScan, openScheduleScan } from '../../services/scheduleLookback';
import { resetUnevaluableScheduleReportsForTest } from '../../services/unevaluableScheduleReport';
import { alertDevice, alertPolicy, alertTenant, orgOwned, partnerOwned, type AlertTenant } from './alertEvaluationFixtures';
import { createOrganization, createSite } from './db-utils';
import { sys } from './policySetFixtures';
import { getTestDb, getTestRedis } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const PLUMBING = /^\s*(begin|commit|rollback|savepoint|release|set )|set_config\(|pg_catalog\.pg_type/i;
const MINUTE = 60_000;
const SCAN = 'due-first-test';

beforeEach(() => { recorder.recording = false; filter.mode = 'on'; });
afterAll(shutdownSecurityScanWorkers);

const at = (scanHour: string, scanMinute = '0') => ({ scheduledScans: true, scanHour, scanMinute });
const orgPolicy = (t: AlertTenant, security: Record<string, unknown>) =>
  alertPolicy(orgOwned(t), { security, assignments: [{ level: 'organization', targetId: t.orgId }] });
const setZone = (t: AlertTenant, column: string, setting: string | null) => getTestDb().execute(sql`
  UPDATE partners SET timezone = ${column}, settings = ${JSON.stringify(setting === null ? {} : { timezone: setting })}::jsonb
  WHERE id = ${t.partnerId}::uuid`);
/** An occurrence from before a policy changed is not caught up. */
async function settle() {
  await getTestDb().execute(sql`UPDATE configuration_policies SET updated_at = '2020-01-01'`);
  await getTestDb().execute(sql`UPDATE config_policy_feature_links SET updated_at = '2020-01-01'`);
  await getTestDb().execute(sql`UPDATE config_policy_assignments SET created_at = '2020-01-01'`);
}
const scans = async () => Array.from(await getTestDb().execute<{ device_id: string; at: string }>(sql`
  SELECT device_id, to_char(started_at, 'YYYY-MM-DD HH24:MI') AS at FROM security_scans ORDER BY device_id, started_at`));

describe('the due filter creates the same scans', () => {
  // [column, settings.timezone]: half-hour and 45-minute zones, a clock change of 30 minutes, unknown and missing zones.
  const ZONES: Array<[string, string | null]> = [
    ['America/Toronto', null], ['Asia/Kolkata', null], ['Asia/Kathmandu', null], ['Australia/Lord_Howe', null],
    ['UTC', 'America/St_Johns'], ['UTC', 'Not/A_Zone'], ['UTC', null],
  ];
  // Both 2026 clock changes of Toronto and St. John's, then of Lord Howe.
  const DAYS = ['2026-03-08', '2026-11-01', '2026-04-04', '2026-10-03'];
  const STEPS = [1, 2, 9, 14, 5, 13];

  /** Ticks of one UTC day: late ones, and one gap longer than the look-back. */
  function ticks(day: string): Date[] {
    const start = Date.parse(`${day}T00:00:00Z`);
    const out: Date[] = [];
    for (let minute = 0, i = 0; minute < 24 * 60; minute += i === 48 ? 40 : STEPS[i % STEPS.length]!, i++) {
      out.push(new Date(start + minute * MINUTE + 7_000));
    }
    return out;
  }

  for (const day of DAYS) {
    runDb(`on ${day}`, async () => {
      const names = new Map<string, string>();
      for (const [column, setting] of ZONES) {
        const t = await alertTenant();
        await setZone(t, column, setting);
        const siblingOrg = (await createOrganization({ partnerId: t.partnerId })).id;
        const sibling = { ...t, orgId: siblingOrg, siteId: (await createSite({ orgId: siblingOrg })).id };
        const zone = setting ?? column;
        const device = async (tenant: AlertTenant, name: string) => {
          const id = await alertDevice(tenant);
          names.set(id, `${zone} ${name}`);
          return id;
        };
        await device(t, 'org');
        await device(sibling, 'partner-wide');
        await orgPolicy(t, at('2'));
        for (const [name, hour, minute] of [['quarter', '2', '15'], ['midnight', '0', '45'], ['noon', '12', '30']] as const) {
          await alertPolicy(orgOwned(t), {
            security: at(hour, minute), assignments: [{ level: 'device', targetId: await device(t, name) }],
          });
        }
        await alertPolicy(partnerOwned(t), { security: at('2', '30'), assignments: [{ level: 'partner', targetId: t.partnerId }] });
      }
      await settle();

      const replay = async (mode: typeof filter.mode) => {
        filter.mode = mode;
        await getTestRedis().flushdb();
        resetUnevaluableScheduleReportsForTest();
        const reports = vi.spyOn(console, 'error').mockImplementation(() => {});
        const created: string[] = [];
        try {
          for (const now of ticks(day)) {
            const minutes = await openScheduleScan(SCAN, now);
            const failed: string[] = [];
            await sys(() => processSchedulePolicies(now, minutes, failed));
            await closeScheduleScan(SCAN, now, minutes, failed);
            expect(failed).toEqual([]);
            const rows = await scans();
            created.push(...rows.map((row) => `${now.toISOString()} ${names.get(row.device_id)} ${row.at}`));
            if (rows.length > 0) await getTestDb().execute(sql`DELETE FROM security_scans`);
          }
          return { created: created.sort(), reports: reports.mock.calls.map((call) => String(call[0])).sort() };
        } finally {
          reports.mockRestore();
        }
      };

      const unfiltered = await replay('off');
      expect(await replay('on')).toEqual(unfiltered);
      // Every zone and both kinds of policy created scans, so equal is not empty; some were caught up.
      // Not every policy did: a clock change skips 02:00, and the gap drops what is older than the look-back.
      for (const [column, setting] of ZONES) {
        expect(unfiltered.created.some((line) => line.includes(` ${setting ?? column} `))).toBe(true);
      }
      expect(unfiltered.created.some((line) => line.includes(' partner-wide '))).toBe(true);
      expect(unfiltered.created.some((line) => line.slice(0, 16).replace('T', ' ') !== line.slice(-16))).toBe(true);
      expect(unfiltered.reports.length).toBeGreaterThan(0);
      // Control: a filter that does not see the partner's zone loses scans, so this replay would notice.
      if (day === DAYS[0]) expect((await replay('zone-blind')).created.length).toBeLessThan(unfiltered.created.length);
    }, 120_000);
  }
});

describe('a closer policy that is not due', () => {
  for (const [name, closer] of [['runs at another time', at('6')], ['has scheduled scans off', { scheduledScans: false }]] as const) {
    runDb(`still blocks a farther one that is due when it ${name}`, async () => {
      const t = await alertTenant();
      const [plain, blocked] = [await alertDevice(t), await alertDevice(t)];
      await orgPolicy(t, at('2'));
      await alertPolicy(orgOwned(t), { security: closer, assignments: [{ level: 'device', targetId: blocked }] });
      await sys(() => processSchedulePolicies(new Date('2026-12-20T02:00:10Z')));
      expect((await scans()).map((row) => row.device_id)).toEqual([plain]);
    });
  }
});

describe('statements of one run', () => {
  async function statements(now: Date): Promise<number> {
    recorder.statements = [];
    recorder.recording = true;
    try {
      await sys(() => processSchedulePolicies(now));
    } finally {
      recorder.recording = false;
    }
    return recorder.statements.filter((query) => !PLUMBING.test(query)).length;
  }
  const IDLE = new Date('2026-12-20T10:07:10Z');
  const DUE = new Date('2026-12-20T02:00:10Z');

  runDb('do not grow with the policies that are not due', async () => {
    const addOrg = async (hour: string) => {
      const t = await alertTenant();
      await alertDevice(t);
      await orgPolicy(t, at(hour));
    };
    await addOrg('2');
    // The lock, and the policies with their partners' time zones.
    expect(await statements(IDLE)).toBe(2);
    const oneDue = await statements(DUE);
    expect(oneDue).toBeGreaterThan(2);
    await getTestDb().execute(sql`DELETE FROM security_scans`);

    for (let i = 0; i < 6; i++) await addOrg('6');
    expect(await statements(IDLE)).toBe(2);
    expect(await statements(DUE)).toBe(oneDue);
  });

  runDb('an unknown partner time zone takes the full path', async () => {
    const t = await alertTenant();
    await setZone(t, 'UTC', 'Not/A_Zone');
    await alertDevice(t);
    await orgPolicy(t, at('2'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      resetUnevaluableScheduleReportsForTest();
      expect(await statements(IDLE)).toBeGreaterThan(2);
      expect(error.mock.calls.map((call) => String(call[0])).join('\n')).toContain('unknown_partner_time_zone');
    } finally {
      error.mockRestore();
    }
  });
});
