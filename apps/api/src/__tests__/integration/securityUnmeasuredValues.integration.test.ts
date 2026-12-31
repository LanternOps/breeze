/**
 * A value no device reported is never shown as good or bad, against real
 * Postgres as `breeze_app` through the real auth middleware: the Encryption,
 * Password policy, Admin audit and Recommendations reads, and the
 * `securityStatus` projection behind the first two pages' columns, filters,
 * tiles and export.
 *
 * The fleet: `good` (everything read and in order), `bad` (everything read and
 * failing), `blank` (a report without one of these readings), `partly` (a report
 * whose password policy misses a setting) and `silent` (no report at all).
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts src/__tests__/integration/securityUnmeasuredValues.integration.test.ts
 */
import './setup';
import { getTestDb } from './setup';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { devices, securityStatus } from '../../db/schema';
import { authMiddleware } from '../../middleware/auth';
import { securityRoutes } from '../../routes/security';
import { computeAndPersistOrgSecurityPosture } from '../../services/securityPosture';
import { withSystemDbAccessContext } from '../../db';
import { setupTestEnvironment } from './db-utils';
import { ENCRYPTION_CASES, PASSWORD_CASES } from './securityReportCases.fixtures';
import { insertDevices, listQuery, partnerCaller, seedTwoPartners, type Caller } from './deviceListQuery.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);

type Report = Partial<Omit<typeof securityStatus.$inferInsert, 'deviceId' | 'orgId'>>;
type Condition = { field: string; operator: string; value?: unknown };

const GOOD_POLICY = { minLength: 14, complexityEnabled: true, maxAgeDays: 60, lockoutThreshold: 5, historyCount: 10 };
const REPORTS: Record<string, Report | null> = {
  good: {
    realTimeProtection: true, definitionsDate: new Date(), firewallEnabled: true, encryptionStatus: 'encrypted',
    encryptionDetails: { source: 'bitlocker' }, passwordPolicySummary: GOOD_POLICY, localAdminSummary: { accounts: [], adminCount: 0 },
  },
  bad: {
    realTimeProtection: false, definitionsDate: new Date(), firewallEnabled: false, encryptionStatus: 'unencrypted',
    passwordPolicySummary: { ...GOOD_POLICY, minLength: 6 },
    localAdminSummary: { adminCount: 8, accounts: [{ username: 'Administrator', isBuiltIn: true, enabled: true }] },
  },
  // The agent's words for readings that failed: `unknown`, and nothing at all.
  blank: { realTimeProtection: null, firewallEnabled: null, encryptionStatus: 'unknown', encryptionDetails: { source: 'bitlocker', volumes: [] } },
  partly: {
    realTimeProtection: true, definitionsDate: new Date(), firewallEnabled: true, encryptionStatus: 'encrypted',
    passwordPolicySummary: { minLength: 14 }, localAdminSummary: { adminCount: 1 },
  },
  silent: null,
};

async function insertReports(orgId: string, ids: Record<string, string>) {
  for (const [name, report] of Object.entries(REPORTS)) {
    if (report) await getTestDb().insert(securityStatus).values({ provider: 'windows_defender', ...report, deviceId: ids[name]!, orgId });
  }
}

describe('the security endpoints', () => {
  async function seed() {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const names = Object.keys(REPORTS);
    const rows = await getTestDb().insert(devices).values(names.map((name) => ({
      orgId: env.organization.id, siteId: env.site.id, agentId: `${name}-${env.site.id}`, hostname: name,
      osType: 'windows' as const, osVersion: 'Windows 11', architecture: 'x86_64', agentVersion: 'test', status: 'online' as const,
    }))).returning({ id: devices.id, hostname: devices.hostname });
    await insertReports(env.organization.id, Object.fromEntries(rows.map((r) => [r.hostname, r.id])));
    const app = new Hono();
    app.use(authMiddleware);
    app.route('/security', securityRoutes);
    const get = async (path: string) => {
      const res = await app.request(`/security/${path}`, { headers: { Authorization: `Bearer ${env.token}` } });
      if (res.status !== 200) throw new Error(`${path}: ${res.status} ${await res.text()}`);
      return await res.json() as { data: any[]; summary: any };
    };
    const names_ = async (path: string) => (await get(path)).data.map((d) => d.deviceName).sort();
    return { orgId: env.organization.id, get, names: names_ };
  }

  runDb('encryption: unknown and not reported stand apart from unencrypted', async () => {
    const { get, names } = await seed();
    const body = await get('encryption');
    expect(body.summary).toMatchObject({ total: 5, fullyEncrypted: 2, partial: 0, unencrypted: 1, unknown: 1, notReported: 1 });
    expect(body.summary.methodCounts).toMatchObject({ bitlocker: 1, none: 1, unknown: 2 });
    const byName = Object.fromEntries(body.data.map((d) => [d.deviceName, d]));
    expect(byName.blank).toMatchObject({ reported: true, encryptionStatus: 'unknown', encryptionMethod: 'unknown' });
    expect(byName.blank.volumes).toEqual([expect.objectContaining({ encrypted: null })]);
    expect(byName.silent).toMatchObject({ reported: false, encryptionStatus: 'unknown' });
    expect(await names('encryption?status=unencrypted')).toEqual(['bad']);
    expect(await names('encryption?status=unknown')).toEqual(['blank']);
    expect(await names('encryption?status=not_reported')).toEqual(['silent']);
  });

  runDb('password policy: non-compliant is a measured failure only', async () => {
    const { get, names } = await seed();
    const body = await get('password-policy');
    expect(body.summary).toEqual({
      total: 5, compliant: 1, nonCompliant: 1, unknown: 2, notReported: 1, compliancePercent: 50,
      commonFailures: [{ rule: 'Minimum length (12+)', count: 1 }],
    });
    expect(await names('password-policy?compliance=compliant')).toEqual(['good']);
    expect(await names('password-policy?compliance=non_compliant')).toEqual(['bad']);
    expect(await names('password-policy?compliance=unknown')).toEqual(['blank', 'partly']);
    expect(await names('password-policy?compliance=not_reported')).toEqual(['silent']);
  });

  runDb('admin audit: a device that never sent its administrators is not clean', async () => {
    const { orgId, get, names } = await seed();
    const check = async () => {
      const body = await get('admin-audit');
      expect(body.summary).toMatchObject({ totalDevices: 5, devicesWithIssues: 1, notReported: 2 });
      expect(Object.fromEntries(body.data.map((d) => [d.deviceName, d.reported])))
        .toEqual({ good: true, bad: true, partly: true, blank: false, silent: false });
      expect(await names('admin-audit?issue=no_issues')).toEqual(['good', 'partly']);
      expect(await names('admin-audit?issue=not_reported')).toEqual(['blank', 'silent']);
    };
    await check();
    // An empty summary says as little as none.
    const [blank] = await getTestDb().select({ id: devices.id }).from(devices).where(and(eq(devices.orgId, orgId), eq(devices.hostname, 'blank')));
    await getTestDb().update(securityStatus).set({ localAdminSummary: {} }).where(eq(securityStatus.deviceId, blank!.id));
    await check();
  });

  runDb('recommendations: only measured problems are affected, and no data is its own number', async () => {
    const { orgId, get } = await seed();
    await withSystemDbAccessContext(() => computeAndPersistOrgSecurityPosture(orgId));
    const body = await get('recommendations');
    const affected = Object.fromEntries(body.data.map((r) => [r.category, [r.affectedDevices, r.noDataDevices]]));
    expect(affected).toEqual({
      antivirus: [1, 2], firewall: [1, 2], encryption: [1, 2], password_policy: [1, 3], admin_accounts: [1, 2],
    });
    // No device sent ports or patches: nothing to recommend, and that is said.
    expect(body.summary.noDataDevices).toBe(5);
    expect(Object.fromEntries(body.summary.noData.map((n: { category: string; devices: number }) => [n.category, n.devices]))).toEqual({
      antivirus: 2, firewall: 2, encryption: 2, password_policy: 3, admin_accounts: 2, patch_compliance: 5, vulnerability_management: 5,
    });
  });
});

describe('the securityStatus projection of the device list', () => {
  const where = (...conditions: Condition[]) => ({ operator: 'AND', conditions });
  const query = (orgId: string) => listQuery({ scope: { orgIds: [orgId] }, include: [{ name: 'securityStatus', args: {} }], pageSize: 200 });
  async function seed() {
    const f = await seedTwoPartners();
    const names = Object.keys(REPORTS);
    const ids = await insertDevices(names.map((name) => ({ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: name, osType: 'windows' as const })));
    await insertReports(f.p1.orgA, Object.fromEntries(names.map((name, i) => [name, ids[i]!])));
    return { orgId: f.p1.orgA, caller: await partnerCaller(f.p1.id) };
  }
  async function listed(caller: Caller, orgId: string, extra: Record<string, unknown> = {}) {
    const res = await caller.post({ ...query(orgId), ...extra });
    if (res.status !== 200) throw new Error(`list: ${res.status} ${await res.text()}`);
    return (await res.json() as { data: Array<{ hostname: string; projections: { securityStatus: any } }> }).data;
  }

  runDb('values and filters', async () => {
    const { caller, orgId } = await seed();
    const all = Object.fromEntries((await listed(caller, orgId)).map((r) => [r.hostname, r.projections.securityStatus]));
    expect(all.blank).toMatchObject({ reported: true, encryptionStatus: 'unknown', encryptionMethod: 'unknown', passwordPolicyCompliant: null });
    expect(all.blank.encryptionVolumes).toEqual([expect.objectContaining({ encrypted: null })]);
    expect(all.blank.passwordPolicyChecks.map((c: { result: string }) => c.result)).toEqual(Array(5).fill('unknown'));
    expect(all.partly).toMatchObject({ passwordPolicyCompliant: null });
    expect(all.bad).toMatchObject({ encryptionStatus: 'unencrypted', passwordPolicyCompliant: false });
    expect(all.good).toMatchObject({ encryptionStatus: 'encrypted', passwordPolicyCompliant: true });
    expect(all.silent).toMatchObject({ reported: false, encryptionStatus: null, passwordPolicyCompliant: null });

    const matching = async (c: Condition) => (await listed(caller, orgId, { filter: where(c) })).map((r) => r.hostname).sort();
    const encryption = (value: string) => matching({ field: 'securityStatus.encryptionStatus', operator: 'equals', value });
    expect(await encryption('unknown')).toEqual(['blank']);
    expect(await encryption('unencrypted')).toEqual(['bad']);
    const password = (operator: string, value: unknown) => matching({ field: 'securityStatus.passwordPolicyCompliant', operator, value });
    expect(await password('isNull', '')).toEqual(['blank', 'partly']);
    expect(await password('equals', false)).toEqual(['bad']);
    expect(await password('equals', true)).toEqual(['good']);
    const order = (await listed(caller, orgId, { sort: { key: 'securityStatus.encryptionStatus', dir: 'asc' } })).map((r) => r.hostname);
    expect(order.slice(0, 2)).toEqual(['bad', 'blank']);
    expect(order.at(-1)).toBe('silent');
  });

  runDb('reads every case of the shared table as the helpers do, in the row, the filter and the sort', async () => {
    const f = await seedTwoPartners();
    const cases = [
      ...ENCRYPTION_CASES.map((c) => ({ name: c.name, os: c.os, report: { encryptionStatus: c.encryptionStatus, encryptionDetails: c.encryptionDetails } })),
      ...PASSWORD_CASES.map((c) => ({ name: c.name, os: c.os, report: { encryptionStatus: 'encrypted', passwordPolicySummary: c.summary } })),
    ];
    const ids = await insertDevices(cases.map((c) => ({ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: c.name, osType: c.os })));
    await getTestDb().insert(securityStatus).values(cases.map((c, i) => ({
      provider: 'windows_defender' as const, realTimeProtection: true, firewallEnabled: true, ...c.report, deviceId: ids[i]!, orgId: f.p1.orgA,
    })));
    const caller = await partnerCaller(f.p1.id);
    const rows = Object.fromEntries((await listed(caller, f.p1.orgA)).map((r) => [r.hostname, r.projections.securityStatus]));

    const compliant = { compliant: true, non_compliant: false, unknown: null } as const;
    expect(ENCRYPTION_CASES.map(({ name }) => [name, rows[name].encryptionStatus, rows[name].encryptionMethod]))
      .toEqual(ENCRYPTION_CASES.map((c) => [c.name, c.state, c.method]));
    expect(PASSWORD_CASES.map(({ name }) => [name, rows[name].passwordPolicyCompliant, rows[name].passwordPolicyChecks.map((c: { result: string }) => c.result)]))
      .toEqual(PASSWORD_CASES.map((c) => [c.name, compliant[c.compliance], c.results]));
    // The posture reads the state word alone: every unread one keeps its point.
    for (const c of ENCRYPTION_CASES.filter((e) => e.name !== 'enc-read-state')) expect(rows[c.name], c.name).toMatchObject({ status: 'at_risk', riskLevel: 'medium' });

    const names = async (field: string, operator: string, value: unknown) =>
      (await listed(caller, f.p1.orgA, { filter: where({ field: `securityStatus.${field}`, operator, value }) })).map((r) => r.hostname).sort();
    for (const state of ['unencrypted', 'partial', 'unknown'] as const) {
      expect(await names('encryptionStatus', 'equals', state), state).toEqual(ENCRYPTION_CASES.filter((c) => c.state === state).map((c) => c.name).sort());
    }
    const withMethod = await names('encryptionMethod', 'equals', 'none');
    expect(withMethod).toEqual(ENCRYPTION_CASES.filter((c) => c.method === 'none').map((c) => c.name).sort());
    const inState = (compliance: string) => PASSWORD_CASES.filter((c) => c.compliance === compliance).map((c) => c.name).sort();
    const pw = (list: string[]) => list.filter((name) => name.startsWith('pw-'));
    expect(await names('passwordPolicyCompliant', 'equals', false)).toEqual(inState('non_compliant'));
    expect(await names('passwordPolicyCompliant', 'equals', true)).toEqual(inState('compliant'));
    expect(pw(await names('passwordPolicyCompliant', 'isNull', ''))).toEqual(inState('unknown'));

    const sorted = async (key: string) => (await listed(caller, f.p1.orgA, { sort: { key: `securityStatus.${key}`, dir: 'asc' } })).map((r) => rows[r.hostname][key]);
    const states = await sorted('encryptionStatus');
    expect(states).toEqual(['unencrypted', 'unknown', 'partial', 'encrypted'].flatMap((state) => states.filter((s) => s === state)));
    const verdicts = await sorted('passwordPolicyCompliant');
    expect(verdicts).toEqual([false, true, null].flatMap((verdict) => verdicts.filter((v) => v === verdict)));
  });

  runDb('the CSV names the missing readings', async () => {
    const { caller, orgId } = await seed();
    const res = await caller.post({
      query: { ...query(orgId), pageSize: 25, sort: { key: 'hostname', dir: 'asc' } },
      columns: ['hostname'],
      projectionColumns: [
        { header: 'Encryption', projection: 'securityStatus', field: 'encryptionStatus' },
        { header: 'Password', projection: 'securityStatus', field: 'passwordPolicyCompliant' },
      ],
    }, '/query/export');
    expect(res.status).toBe(200);
    const rows = (await res.text()).trim().split('\n').slice(1).map((line) => line.trim().split(',').map((cell) => cell.replace(/^"|"$/g, '')));
    expect(Object.fromEntries(rows.map(([host, , ...cells]) => [host, cells]))).toEqual({
      good: ['encrypted', 'Yes'], bad: ['unencrypted', 'No'], blank: ['unknown', 'Unknown'],
      partly: ['encrypted', 'Unknown'], silent: ['Not reported', 'Not reported'],
    });
  });
});
