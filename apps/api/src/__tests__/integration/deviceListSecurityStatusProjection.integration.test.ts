/**
 * The `securityStatus` projection of `POST /devices/query` (feature #13852
 * W6b) against real Postgres as `breeze_app`, through the real auth middleware
 * and request RLS context:
 *
 * - every value of a device with a report row equals what the page's own
 *   endpoint returns for the same device and caller (`/security/encryption`,
 *   `/security/firewall`, `/security/password-policy`, `/security/status`),
 *   for a partner, an organization, a site-restricted and an out-of-scope
 *   caller, over a corpus of agent reports that walks the endpoints' parsers;
 * - a device with no report row is `reported: false` with every report value
 *   null (the endpoints give it defaults), its escrow value still the keys';
 * - the list's population is the endpoints' less Quick Support devices (a
 *   parked device is in neither for a tenant caller: the holding organization
 *   is never reachable);
 * - each sort key orders by the projection's own value, blanks (a device with
 *   no report row among them) last both ways;
 * - each filter field keeps exactly the rows whose projection value matches;
 *   a device with no report row matches no value filter on either side;
 * - a caller without the endpoints' read permission gets no rows or values.
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts src/__tests__/integration/deviceListSecurityStatusProjection.integration.test.ts
 */
import './setup';
import { getTestDb } from './setup';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { DEVICE_LIST_SECURITY_STATUS_SORT_KEYS, type DeviceListSecurityStatusProjection } from '@breeze/shared';
import { deviceOemUpdateStatus, deviceRecoveryKeys, devices, organizationUsers, securityStatus } from '../../db/schema';
import { deviceRoutes } from '../../routes/devices';
import { securityRoutes } from '../../routes/security';
import { createAccessToken } from '../../services/jwt';
import {
  assignUserToOrganization,
  assignUserToPartner,
  createRole,
  createUser,
  grantRolePermissions,
} from './db-utils';
import { insertDevices, insertNetworkAssets, listQuery, seedTwoPartners, type TwoPartners } from './deviceListQuery.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const app = new Hono().route('/devices', deviceRoutes).route('/security', securityRoutes);

type Value = DeviceListSecurityStatusProjection;
type Row = { id: string; projections: { securityStatus: Value } };

interface Client {
  list(body?: Record<string, unknown>): Promise<Response>;
  get(path: string): Promise<Response>;
  post(path: string, body: unknown): Promise<Response>;
}

const withProjection = (body: Record<string, unknown> = {}) => listQuery({ include: [{ name: 'securityStatus' }], ...body });
const where = (field: string, operator: string, value?: unknown) =>
  ({ filter: { operator: 'AND' as const, conditions: [{ field, operator, value }] } });

function client(token: string): Client {
  const headers = { Authorization: `Bearer ${token}` };
  const post = (path: string, body: unknown) => Promise.resolve(app.request(path, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }));
  return {
    list: (body = {}) => post('/devices/query', withProjection(body)),
    get: (path) => Promise.resolve(app.request(path, { headers })),
    post,
  };
}

const token = (o: { userId: string; email: string; roleId: string; scope: 'partner' | 'organization'; partnerId: string; orgId: string | null }) =>
  createAccessToken({
    sub: o.userId, email: o.email, roleId: o.roleId, orgId: o.orgId, partnerId: o.partnerId, scope: o.scope,
    mfa: false, aep: 1, mep: 1, sid: randomUUID(),
  });

const ALL = [{ resource: '*', action: '*' }];

async function partnerClient(partnerId: string, permissions = ALL): Promise<Client> {
  const user = await createUser({ partnerId, email: `sec-proj-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'partner', partnerId });
  await grantRolePermissions(role.id, permissions);
  await assignUserToPartner(user.id, partnerId, role.id, 'all');
  return client(await token({ userId: user.id, email: user.email, roleId: role.id, scope: 'partner', partnerId, orgId: null }));
}

async function orgClient(partnerId: string, orgId: string, siteIds?: string[]): Promise<Client> {
  const user = await createUser({ partnerId, orgId, email: `sec-proj-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'organization', orgId });
  await grantRolePermissions(role.id, ALL);
  await assignUserToOrganization(user.id, orgId, role.id);
  if (siteIds) await getTestDb().update(organizationUsers).set({ siteIds }).where(eq(organizationUsers.userId, user.id));
  return client(await token({ userId: user.id, email: user.email, roleId: role.id, scope: 'organization', partnerId, orgId }));
}

type StatusRow = typeof securityStatus.$inferInsert;
type Report = Omit<StatusRow, 'deviceId' | 'orgId' | 'provider'> & { provider?: StatusRow['provider'] };

/** Agent reports that walk the endpoints' parsers: coercions, aliases, fallbacks and enum codes. */
const REPORTS: Array<{ name: string; os?: 'windows' | 'macos' | 'linux'; status?: 'online' | 'offline'; report?: Report; keys?: Array<'active' | 'superseded'> }> = [
  { name: 'never-reported-online', os: 'windows' },
  { name: 'never-reported-offline', os: 'macos', status: 'offline' },
  { name: 'never-reported-linux', os: 'linux' },
  {
    name: 'healthy-windows', os: 'windows', keys: ['active', 'superseded'],
    report: {
      provider: 'windows_defender', providerVersion: '4.18.1', definitionsVersion: '1.401.2',
      definitionsDate: new Date('2026-12-01T10:11:12.345Z'), realTimeProtection: true, threatCount: 0,
      firewallEnabled: true, encryptionStatus: 'encrypted', gatekeeperEnabled: null,
      lastScan: new Date('2026-12-02T03:04:05.678Z'), lastScanType: 'quick',
      encryptionDetails: { source: 'BitLocker', volumes: [
        { mount: 'C:', method: '6', protected: true, status: 1, percentEncrypted: 100 },
        { mount: ' D: ', method: 99, protected: 'yes', status: '-0', percentEncrypted: '50.5' },
        { method: 'XtsAes256', protected: 0, status: 'EncryptionInProgress' },
        'not-a-volume',
      ] },
      passwordPolicySummary: { checks: [
        { rule: 'Length', key: 'min_length', pass: true, current: 14, required: '12 chars' },
        { key: 'complexity', pass: 'yes' },
        { pass: 1, rule: '  ', current: '' },
      ] },
      localAdminSummary: { accounts: [{ username: 'a' }, { username: 'b' }, 7], adminCount: '3.6', localAccountCount: null, accountCount: 9 },
    },
  },
  {
    name: 'unprotected', os: 'windows',
    report: {
      provider: 'sophos', realTimeProtection: false, threatCount: 4, firewallEnabled: false, encryptionStatus: 'unencrypted',
      encryptionDetails: { source: 'bitlocker', volumes: [] },
      passwordPolicySummary: { checks: [{ key: 'a', pass: true }, { key: 'b', pass: 'off' }] },
      localAdminSummary: { adminAccounts: [{ name: 'x' }], members: [{}, {}, {}], totalAdmins: -4, localAccounts: 'many' },
    },
  },
  {
    name: 'partial-linux', os: 'linux',
    report: {
      provider: 'other', realTimeProtection: null, threatCount: 0, firewallEnabled: true, encryptionStatus: 'Partially Encrypted',
      lastScan: new Date('2026-11-30T23:59:59.999Z'),
      encryptionDetails: { source: 'lsblk', volumes: [
        { mount: '/', method: 'none', protected: true },
        { mount: '/boot', method: 'LUKS', protected: 'false' },
        { mount: '/home', method: ' LUKS2 ', protected: ' Enabled ' },
      ] },
      passwordPolicySummary: { minLength: ' 14 ', complexity: 'enabled', maxAgeDays: '0', lockoutThreshold: 5.4, historyCount: null, passwordHistory: '7' },
      localAdminSummary: { users: [{ username: 'u' }], count: null, localAccountCount: '2' },
    },
  },
  {
    name: 'all-thresholds-met', os: 'windows',
    report: {
      provider: 'crowdstrike', realTimeProtection: true, threatCount: 1, firewallEnabled: null, encryptionStatus: 'encrypted',
      encryptionDetails: { source: 'FileVault' },
      passwordPolicySummary: { minimumLength: 12, passwordComplexity: true, maxPasswordAgeDays: 90, accountLockoutThreshold: '1', passwordHistoryCount: 5, checks: [] },
      localAdminSummary: { accounts: [], members: [{ name: 'skip' }], adminCount: 2.5 },
    },
  },
  {
    name: 'odd-shapes', os: 'macos', keys: ['superseded'],
    report: {
      provider: 'malwarebytes', realTimeProtection: false, threatCount: 1, firewallEnabled: false, encryptionStatus: 'EncryptionInProgress',
      encryptionDetails: ['not', 'an', 'object'],
      passwordPolicySummary: { checks: ['x', 1, null], minLength: 'abc', passwordMinLength: 20, complexityEnabled: 0, maxAgeDays: 91, lockoutThreshold: 0, historyCount: '4.5' },
      localAdminSummary: [{ username: 'array-summary' }],
      gatekeeperEnabled: true,
    },
  },
  {
    name: 'offline-reported', os: 'windows', status: 'offline', keys: ['active'],
    report: {
      provider: 'eset', realTimeProtection: false, threatCount: 9, firewallEnabled: false, encryptionStatus: 'encrypted',
      encryptionDetails: { source: 'lsblk', volumes: [{ mount: '/', method: 'zfs', protected: 1 }] },
      passwordPolicySummary: null, localAdminSummary: { defaultAccountCount: 2 },
    },
  },
  {
    name: 'many-threats', os: 'linux',
    report: {
      provider: 'kaspersky', realTimeProtection: true, threatCount: 7, firewallEnabled: true, encryptionStatus: 'encrypted',
      encryptionDetails: { source: 'lsblk', volumes: [{ mount: '/', method: 'luks', protected: true }] },
      passwordPolicySummary: { minLength: '1e400', maxAgeDays: -3, lockoutThreshold: '  ', historyCount: '1e-400', complexity: 'maybe' },
    },
  },
];

/** More of the parsers' branches: what each value falls back to, the third alias of each setting, and number forms. */
REPORTS.push(
  {
    name: 'lsblk-unprotected', os: 'linux',
    report: {
      realTimeProtection: null, threatCount: 2, firewallEnabled: true, encryptionStatus: 'encrypted', definitionsDate: new Date('2026-10-01T00:00:00.001Z'),
      encryptionDetails: { source: 'lsblk', volumes: [{ mount: '/', method: 'luks', protected: false }, { mount: '/b', method: 'none', protected: true }] },
      passwordPolicySummary: { passwordMinLength: '12', passwordComplexity: 'on', passwordMaxAgeDays: 1, maxFailedAttempts: '5', passwordHistory: 5.5 },
      localAdminSummary: { accounts: [null, 'x'], totalAdmins: '7', localAccounts: 12 },
    },
  },
  {
    name: 'number-forms', os: 'linux',
    report: {
      realTimeProtection: true, threatCount: 3, firewallEnabled: false, encryptionStatus: 'encrypted', definitionsDate: new Date('2026-12-09T00:00:00Z'),
      encryptionDetails: { volumes: [
        { mount: 12.5, method: true, protected: '1', status: 'locked', percentEncrypted: '+5' },
        { protected: 'on', percentEncrypted: '.5' }, { protected: 2, percentEncrypted: '5.' }, { protected: '0', percentEncrypted: 'Infinity' },
        { protected: 'disabled', percentEncrypted: '1e5' }, { protected: 'maybe', percentEncrypted: true }, { percentEncrypted: '\u00a0' },
      ] },
      passwordPolicySummary: { minLength: 11.5, complexityEnabled: '1', maxAgeDays: 0.4, lockoutThreshold: -2.5, historyCount: '9'.repeat(500) },
      localAdminSummary: { count: '1e2', accountCount: `${'9'.repeat(400)}x` },
    },
  },
  {
    name: 'lsblk-odd-methods', os: 'linux',
    report: {
      realTimeProtection: true, threatCount: 0, firewallEnabled: true, encryptionStatus: 'encrypted',
      encryptionDetails: { source: 'LSBLK', volumes: [{ protected: true }, { protected: true, method: '  ' }, { protected: true, method: 7 }] },
      passwordPolicySummary: { checks: [{ key: 8.25, rule: false, pass: 'maybe', required: 3 }, null, { key: 'b' }] },
      localAdminSummary: { adminCount: 0 },
    },
  },
  {
    name: 'bitlocker-codes', os: 'windows',
    report: {
      realTimeProtection: false, threatCount: 0, firewallEnabled: false, encryptionStatus: null,
      encryptionDetails: { source: 'bitlocker', volumes: [
        { mount: 'C:', method: '-1', status: '007', protected: true }, { mount: 'D:', method: '007', status: 42, protected: true },
        { mount: 'E:', method: '9'.repeat(300), status: 'Custom', protected: true }, { mount: 'F:', method: 0, status: 0 },
      ] },
    },
  },
  {
    name: 'number-text', os: 'linux',
    report: {
      realTimeProtection: true, firewallEnabled: true, encryptionStatus: 'partial',
      encryptionDetails: { source: 'zfs', volumes: [1e21, 1.5e300, 1e-7, 0.000001, 1234567890123456, -0.25, 0].map((mount) => ({ mount })) },
      passwordPolicySummary: { minLength: 1234567890123456, maxAgeDays: '1e-310', lockoutThreshold: 1e21, historyCount: '1.7e308' },
    },
  },
  { name: 'encrypted-no-detail', os: 'linux', keys: ['active'], report: { realTimeProtection: true, firewallEnabled: true, encryptionStatus: 'encrypted', encryptionDetails: null } },
);

interface Seeded {
  f: TwoPartners;
  /** name → device id, organization A site A1. */
  corpus: Record<string, string>;
  siteA2: string;
  orgB: string;
  parked: string;
  quickSupport: string;
  otherPartner: string;
}

async function report(deviceId: string, orgId: string, r: Report | undefined, keys: Array<'active' | 'superseded'> = []) {
  if (r) await getTestDb().insert(securityStatus).values({ provider: 'windows_defender', ...r, deviceId, orgId });
  for (const [i, status] of keys.entries()) {
    await getTestDb().insert(deviceRecoveryKeys).values({
      deviceId, orgId, keyType: 'bitlocker', volumeMount: `V${i}:`, encryptedKey: 'ciphertext', keyFingerprint: randomUUID().replace(/-/g, ''),
      status, supersededAt: status === 'superseded' ? new Date() : null,
    });
  }
}

async function seed(): Promise<Seeded> {
  const f = await seedTwoPartners();
  const corpus: Record<string, string> = {};
  for (const r of REPORTS) {
    const [id] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: `sec-${r.name}`, osType: r.os ?? 'windows', status: r.status ?? 'online' }]);
    corpus[r.name] = id!;
    await report(id!, f.p1.orgA, r.report, r.keys);
  }
  const healthy = REPORTS.find((r) => r.name === 'healthy-windows')!;
  const [siteA2] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA2, hostname: 'sec-site-a2', osType: 'windows' }]);
  await report(siteA2!, f.p1.orgA, healthy.report, ['active']);
  const [orgB] = await insertDevices([{ orgId: f.p1.orgB, siteId: f.p1.siteB1, hostname: 'sec-org-b', osType: 'macos' }]);
  await report(orgB!, f.p1.orgB, REPORTS.find((r) => r.name === 'partial-linux')!.report);
  const parked = randomUUID();
  await getTestDb().transaction(async (tx) => {
    await tx.execute(sql`select set_config('breeze.parked_device_admission', 'enrollment', true)`);
    await tx.insert(devices).values({
      id: parked, agentId: parked, orgId: f.p1.holding, siteId: f.p1.siteHolding, hostname: 'sec-parked',
      status: 'online', osType: 'windows', osVersion: 'test', architecture: 'amd64', agentVersion: '1.0.0',
    });
  });
  await report(parked, f.p1.holding, healthy.report, ['active']);
  const [quickSupport] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'sec-quick-support', osType: 'windows', isEphemeral: true }]);
  await report(quickSupport!, f.p1.orgA, healthy.report);
  const [otherPartner] = await insertDevices([{ orgId: f.p2.orgC, siteId: f.p2.siteC1, hostname: 'sec-other-partner', osType: 'windows' }]);
  await report(otherPartner!, f.p2.orgC, healthy.report, ['active']);
  unreportedIds = new Set(REPORTS.filter((r) => !r.report).map((r) => corpus[r.name]!));
  noAccountSummaryIds = new Set([
    ...REPORTS.filter((r) => r.report && !hasAccountSummary(r.report)).map((r) => corpus[r.name]!),
    ...(hasAccountSummary(healthy.report) ? [] : [siteA2!]),
    ...(hasAccountSummary(REPORTS.find((r) => r.name === 'partial-linux')!.report) ? [] : [orgB!]),
  ]);
  return { f, corpus, siteA2: siteA2!, orgB: orgB!, parked, quickSupport: quickSupport!, otherPartner: otherPartner! };
}

async function listRows(c: Client, body: Record<string, unknown> = {}): Promise<Row[]> {
  const res = await c.list(body);
  if (res.status !== 200) throw new Error(`list: ${res.status} ${await res.text()}`);
  return ((await res.json()) as { data: Row[] }).data;
}

async function endpoint<T extends { deviceId: string }>(c: Client, path: string): Promise<Map<string, T>> {
  const res = await c.get(`/security/${path}?limit=100`);
  if (res.status !== 200) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { data: T[]; pagination?: { total: number } };
  // One page holds every device the caller sees, so parity skips none.
  expect(body.pagination?.total).toBe(body.data.length);
  return new Map(body.data.map((row) => [row.deviceId, row]));
}

/** What each endpoint says about each device it lists, in the projection's field names. */
async function endpointValues(c: Client): Promise<Map<string, Partial<Value>>> {
  const [encryption, firewall, password, status] = [
    await endpoint<Record<string, unknown> & { deviceId: string }>(c, 'encryption'),
    await endpoint<Record<string, unknown> & { deviceId: string }>(c, 'firewall'),
    await endpoint<Record<string, unknown> & { deviceId: string }>(c, 'password-policy'),
    await endpoint<Record<string, unknown> & { deviceId: string }>(c, 'status'),
  ];
  const ids = new Set([...encryption.keys(), ...firewall.keys(), ...password.keys(), ...status.keys()]);
  const out = new Map<string, Partial<Value>>();
  for (const id of ids) {
    const e = encryption.get(id)!; const fw = firewall.get(id)!; const p = password.get(id)!; const s = status.get(id)!;
    // Every endpoint lists the same devices.
    expect({ id, lists: [!!e, !!fw, !!p, !!s] }).toEqual({ id, lists: [true, true, true, true] });
    expect(s.firewallEnabled).toEqual(fw.firewallEnabled);
    expect(s.encryptionStatus).toEqual(e.encryptionStatus);
    out.set(id, {
      provider: s.provider as Value['provider'],
      providerVersion: s.providerVersion as string | null,
      definitionsVersion: s.definitionsVersion as string | null,
      definitionsUpdatedAt: s.definitionsUpdatedAt as string | null,
      realTimeProtection: s.realTimeProtection as boolean | null,
      threatsDetected: s.threatsDetected as number,
      lastScanAt: s.lastScanAt as string | null,
      lastScanType: s.lastScanType as string | null,
      status: s.status as Value['status'],
      antivirusStatus: s.antivirusStatus as Value['antivirusStatus'],
      riskLevel: s.riskLevel as Value['riskLevel'],
      gatekeeperEnabled: s.gatekeeperEnabled as boolean | null,
      firewallEnabled: fw.firewallEnabled as boolean | null,
      encryptionStatus: e.encryptionStatus as Value['encryptionStatus'],
      encryptionMethod: e.encryptionMethod as string,
      encryptionVolumes: e.volumes as Value['encryptionVolumes'],
      recoveryKeyEscrowed: e.recoveryKeyEscrowed as boolean,
      passwordPolicyCompliant: ({ compliant: true, non_compliant: false, unknown: null, not_reported: null } as Record<string, boolean | null>)[p.compliance as string]!,
      passwordPolicyChecks: p.checks as Value['passwordPolicyChecks'],
      localAccounts: p.localAccounts as number,
      adminAccounts: p.adminAccounts as number,
    });
  }
  return out;
}

/** What a device with no report row carries: every report value null, the escrow value the keys'. */
const notReported = (recoveryKeyEscrowed: boolean): Value => ({
  reported: false, provider: null, providerVersion: null, definitionsVersion: null, definitionsUpdatedAt: null,
  realTimeProtection: null, threatsDetected: null, lastScanAt: null, lastScanType: null, status: null, antivirusStatus: null, riskLevel: null,
  gatekeeperEnabled: null, firewallEnabled: null, encryptionStatus: null, encryptionMethod: null, encryptionVolumes: null,
  recoveryKeyEscrowed, passwordPolicyCompliant: null, passwordPolicyChecks: null, localAccounts: null, adminAccounts: null,
});

/** Ids of the devices that never sent a report. */
let unreportedIds = new Set<string>();
/**
 * Ids of the devices whose report says nothing of its accounts: no summary (or
 * no JSON object), or one with neither a list nor a count of them. The endpoint
 * reads 0 accounts, the list no count (#14388).
 */
let noAccountSummaryIds = new Set<string>();
const ACCOUNT_KEYS = ['accounts', 'adminAccounts', 'members', 'users', 'adminCount', 'totalAdmins', 'count', 'localAccountCount', 'localAccounts', 'accountCount'];
const hasAccountSummary = (r: Report | undefined) => {
  const summary = r?.localAdminSummary;
  return !!summary && typeof summary === 'object' && !Array.isArray(summary) && ACCOUNT_KEYS.some((key) => (summary as Record<string, unknown>)[key] != null);
};

/**
 * The list's rows equal the endpoints' rows for the same devices that have a
 * report; a device without one carries `notReported`. Returns the ids each one lists.
 */
async function expectParity(c: Client): Promise<{ list: string[]; endpoints: string[] }> {
  const rows = await listRows(c);
  const expected = await endpointValues(c);
  for (const row of rows) {
    const endpointValue = expected.get(row.id);
    const want = unreportedIds.has(row.id)
      ? notReported(endpointValue?.recoveryKeyEscrowed as boolean)
      : { reported: true, ...endpointValue, ...(noAccountSummaryIds.has(row.id) ? { localAccounts: null, adminAccounts: null } : {}) };
    expect({ id: row.id, value: row.projections.securityStatus }).toStrictEqual({ id: row.id, value: want });
  }
  return { list: rows.map((r) => r.id).sort(), endpoints: [...expected.keys()].sort() };
}

const sorted = (ids: string[]) => [...ids].sort();

describe('POST /devices/query: the securityStatus projection', () => {
  let s: Seeded;
  beforeEach(async () => {
    if (process.env.DATABASE_URL) s = await seed();
  });

  runDb('a partner sees the endpoints\' values for every listed device; the list leaves out Quick Support devices, and parked ones are in neither', async () => {
    const { list, endpoints } = await expectParity(await partnerClient(s.f.p1.id));
    const own = [...Object.values(s.corpus), s.siteA2, s.orgB];
    expect(list).toEqual(sorted(own));
    expect(endpoints).toEqual(sorted([...own, s.quickSupport]));
    expect(endpoints).not.toContain(s.parked);
    // The corpus walks every value at least once (a guard on the fixture, not the code).
    const all = (await listRows(await partnerClient(s.f.p1.id))).map((r) => r.projections.securityStatus);
    // The devices that never reported, and only they, are not reported.
    expect(all.filter((v) => !v.reported)).toHaveLength(unreportedIds.size);
    const values = all.filter((v) => v.reported);
    expect(new Set(values.map((v) => v.status))).toEqual(new Set(['protected', 'at_risk', 'unprotected', 'offline']));
    expect(new Set(values.map((v) => v.antivirusStatus))).toEqual(new Set(['protected', 'unprotected', 'unknown']));
    expect(new Set(values.map((v) => v.riskLevel))).toEqual(new Set(['low', 'medium', 'high', 'critical']));
    expect(new Set(values.map((v) => v.encryptionStatus))).toEqual(new Set(['encrypted', 'partial', 'unencrypted', 'unknown']));
    expect(new Set(values.map((v) => v.passwordPolicyCompliant))).toEqual(new Set([true, false, null]));
    expect(new Set(values.map((v) => v.recoveryKeyEscrowed))).toEqual(new Set([true, false]));
    expect(new Set(values.map((v) => v.encryptionMethod))).toEqual(new Set(['none', 'bitlocker', 'filevault', 'luks', 'luks2', 'zfs', 'unknown', '7']));
  });

  runDb('an organization caller and a site-restricted caller see the same values as their endpoints, and only their devices', async () => {
    const org = await expectParity(await orgClient(s.f.p1.id, s.f.p1.orgA));
    expect(org.list).toEqual(sorted([...Object.values(s.corpus), s.siteA2]));
    expect(org.endpoints).toEqual(sorted([...Object.values(s.corpus), s.siteA2, s.quickSupport]));

    const site = await expectParity(await orgClient(s.f.p1.id, s.f.p1.orgA, [s.f.p1.siteA2]));
    expect(site.list).toEqual([s.siteA2]);
    expect(site.endpoints).toEqual([s.siteA2]);

    const none = await expectParity(await orgClient(s.f.p1.id, s.f.p1.orgA, []));
    expect(none.list).toEqual([]);
    expect(none.endpoints).toEqual([]);
  });

  runDb('an out-of-scope caller sees none of the other partner\'s devices or values', async () => {
    const other = await expectParity(await partnerClient(s.f.p2.id));
    expect(other.list).toEqual([s.otherPartner]);
    expect(other.endpoints).toEqual([s.otherPartner]);
    // Naming the other partner's organization is refused, not answered with its values.
    const res = await (await partnerClient(s.f.p2.id)).list({ scope: { orgIds: [s.f.p1.orgA] } });
    expect(res.status).toBe(403);
  });

  runDb('devices:read is what the list and the endpoints take: with it the values agree, without it every path refuses', async () => {
    const reader = await expectParity(await partnerClient(s.f.p1.id, [{ resource: 'devices', action: 'read' }]));
    expect(reader.list).toContain(s.corpus['healthy-windows']);

    const c = await partnerClient(s.f.p1.id, [{ resource: 'alerts', action: 'read' }]);
    const query = withProjection(where('securityStatus.recoveryKeyEscrowed', 'equals', true));
    for (const [path, body] of [
      ['/devices/query', query],
      ['/devices/query/targets', { query, excluded: [], action: 'run-script' }],
      ['/devices/query/export', { query, columns: ['hostname'] }],
    ] as const) {
      const res = await c.post(path, body);
      expect(res.status, path).toBe(403);
      expect(await res.text(), path).not.toMatch(/securityStatus|sec-/);
    }
    for (const path of ['encryption', 'firewall', 'password-policy', 'status']) {
      expect((await c.get(`/security/${path}`)).status, path).toBe(403);
    }
  });

  runDb('the escrow value is a yes/no only: no key material or key id reaches the row', async () => {
    const rows = await listRows(await partnerClient(s.f.p1.id));
    const text = JSON.stringify(rows);
    expect(text).not.toContain('ciphertext');
    const keys = await getTestDb().select().from(deviceRecoveryKeys);
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) for (const secret of [key.id, key.keyFingerprint, key.volumeMount!]) expect(text).not.toContain(secret);
  });

  runDb('a report is read to its first 100 volumes and checks and 1000 accounts, the same entries for every value', async () => {
    // Within the bound (its last entry decides), and one entry past it: the deciding entry is no longer read.
    const report100 = (n: number): Report => ({
      encryptionStatus: 'encrypted',
      encryptionDetails: { source: 'lsblk', volumes: ['skipped', ...Array.from({ length: n - 1 }, (_, i) => ({ mount: `/${i}`, method: 'luks', protected: i === n - 2 }))] },
      passwordPolicySummary: { checks: ['skipped', ...Array.from({ length: n - 1 }, (_, i) => ({ key: `c${i}`, pass: i !== n - 2 }))] },
      localAdminSummary: { accounts: ['skipped', ...Array.from({ length: n * 10 - 1 }, (_, i) => ({ username: `u${i}` }))] },
    });
    const [within, beyond] = await insertDevices([{ orgId: s.f.p1.orgA, siteId: s.f.p1.siteA1 }, { orgId: s.f.p1.orgA, siteId: s.f.p1.siteA1 }]);
    await report(within!, s.f.p1.orgA, report100(100));
    await report(beyond!, s.f.p1.orgA, report100(101));
    const rows = await listRows(await partnerClient(s.f.p1.id));
    for (const [id, decided] of [[within, true], [beyond, false]] as const) {
      const value = rows.find((r) => r.id === id)!.projections.securityStatus;
      expect(value.encryptionVolumes!.map((v) => v.drive)).toEqual(Array.from({ length: 99 }, (_, i) => `/${i}`));
      expect(value.passwordPolicyChecks!.map((c) => c.key)).toEqual(Array.from({ length: 99 }, (_, i) => `c${i}`));
      expect({ method: value.encryptionMethod, compliant: value.passwordPolicyCompliant, local: value.localAccounts, admin: value.adminAccounts })
        .toEqual({ method: decided ? 'luks' : 'unknown', compliant: !decided, local: 999, admin: 999 });
    }
  });

  runDb('takes no args: anything else is a 400 at include.0.args', async () => {
    const c = await partnerClient(s.f.p1.id);
    expect((await c.list({ include: [{ name: 'securityStatus', args: {} }] })).status).toBe(200);
    const res = await c.list({ include: [{ name: 'securityStatus', args: { orgId: s.f.p1.orgA } }] });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_LIST_QUERY', details: { path: ['include', 0, 'args'] } });
  });

  runDb('each sort key orders by the projection\'s own value, blanks last both ways, ties by id in the sort direction', async () => {
    const c = await partnerClient(s.f.p1.id);
    const rows = await listRows(c);
    const byId = new Map(rows.map((r) => [r.id, r.projections.securityStatus]));
    for (const key of DEVICE_LIST_SECURITY_STATUS_SORT_KEYS) {
      for (const dir of ['asc', 'desc'] as const) {
        const got = (await listRows(c, { sort: { key, dir } })).map((r) => r.id);
        const expected = [...byId.keys()].sort((a, b) => compareBy(key, dir, byId.get(a)!, byId.get(b)!) || (dir === 'asc' ? cmp(a, b) : cmp(b, a)));
        expect({ key, dir, got }).toEqual({ key, dir, got: expected });
      }
    }
    // Ties keep their place across pages.
    const sort = { key: 'securityStatus.recoveryKeyEscrowed', dir: 'desc' };
    const whole = (await listRows(c, { sort })).map((r) => r.id);
    const pages = [...(await listRows(c, { sort, pageSize: 10 })), ...(await listRows(c, { sort, pageSize: 10, page: 2 }))].map((r) => r.id);
    expect(pages).toEqual(whole.slice(0, 20));
  });

  runDb('each filter field keeps exactly the rows whose projection value matches', async () => {
    const c = await partnerClient(s.f.p1.id);
    const rows = await listRows(c);
    for (const [field, operator, value, matches] of FILTER_CASES) {
      const got = (await listRows(c, where(field, operator, value))).map((r) => r.id);
      const expected = rows.filter((r) => matches(r.projections.securityStatus)).map((r) => r.id);
      expect({ field, operator, value, got: sorted(got) }).toEqual({ field, operator, value, got: sorted(expected) });
    }
    // A device with no report row matches no value filter, on either side.
    const unreported = rows.filter((r) => !r.projections.securityStatus.reported).map((r) => r.id);
    expect(unreported.length).toBeGreaterThan(0);
    for (const [field, operator, value] of FILTER_CASES) {
      if (REPORT_INDEPENDENT.has(field)) continue;
      const got = (await listRows(c, where(field, operator, value))).map((r) => r.id);
      expect({ field, operator, unreported: got.filter((id) => unreported.includes(id)) }).toEqual({ field, operator, unreported: [] });
    }
    // Every case keeps some rows and drops some, so a constant condition fails it.
    const constant = FILTER_CASES.filter(([, , , m]) => [0, rows.length].includes(rows.filter((r) => m(r.projections.securityStatus)).length));
    expect(constant.map(([field, operator, value]) => ({ field, operator, value }))).toEqual([]);
    const both = await listRows(c, { filter: { operator: 'OR', conditions: [
      { field: 'securityStatus.status', operator: 'equals', value: 'offline' }, { field: 'osType', operator: 'equals', value: 'macos' },
    ] } });
    // An offline device with no report is in it only for being a Mac.
    const expected = (rows as Array<Row & { os: string }>).filter((r) => r.projections.securityStatus.status === 'offline' || r.os === 'macos');
    expect(expected.map((r) => r.id)).toContain(s.corpus['never-reported-offline']);
    expect(sorted(both.map((r) => r.id))).toEqual(sorted(expected.map((r) => r.id)));
  });

  runDb('conditions that share a read, beside other conditions, in AND and OR, and beside another projection\'s', async () => {
    for (const [name, lane] of [['healthy-windows', 'dell'], ['never-reported-linux', 'dell'], ['odd-shapes', 'hp']] as const) {
      await getTestDb().insert(deviceOemUpdateStatus).values({ deviceId: s.corpus[name]!, orgId: s.f.p1.orgA, applicability: 'applicable', lane, lastOutcome: 'success' });
    }
    type Mixed = { id: string; hostname: string; os: string; projections: { securityStatus: Value; oemUpdate: { lane: string | null } } };
    const c = await partnerClient(s.f.p1.id);
    const list = async (body: Record<string, unknown> = {}) => {
      const res = await c.list({ include: [{ name: 'securityStatus' }, { name: 'oemUpdate' }], ...body });
      if (res.status !== 200) throw new Error(`list: ${res.status} ${await res.text()}`);
      return (await res.json()) as { data: Mixed[]; pagination: { total: number } };
    };
    const is = (field: string, value: unknown, operator = 'equals') => ({ field, operator, value });
    const and = (...conditions: unknown[]) => ({ operator: 'AND', conditions });
    const or = (...conditions: unknown[]) => ({ operator: 'OR', conditions });
    const sec = (row: Mixed) => row.projections.securityStatus;
    const cases: Array<[unknown, (row: Mixed) => boolean]> = [
      [and(is('securityStatus.passwordPolicyCompliant', true), is('osType', 'windows')), (r) => sec(r).passwordPolicyCompliant === true && r.os === 'windows'],
      [and(is('securityStatus.passwordPolicyCompliant', false), is('securityStatus.localAccounts', 1, 'greaterThan'), is('securityStatus.firewallEnabled', false)),
        (r) => sec(r).passwordPolicyCompliant === false && sec(r).localAccounts! > 1 && sec(r).firewallEnabled === false],
      [or(is('securityStatus.passwordPolicyCompliant', true), is('osType', 'macos')), (r) => sec(r).passwordPolicyCompliant || r.os === 'macos'],
      [or(is('securityStatus.encryptionMethod', 'bitlocker'), is('securityStatus.adminAccounts', 2)), (r) => sec(r).encryptionMethod === 'bitlocker' || sec(r).adminAccounts === 2],
      [and(is('osType', 'linux', 'notEquals'), or(is('securityStatus.status', 'offline'), is('securityStatus.localAccounts', 3, 'greaterThan'))),
        (r) => r.os !== 'linux' && (sec(r).status === 'offline' || sec(r).localAccounts! > 3)],
      // Both "not none" and "not compliant" leave out the devices that never reported (`sec-never-…`).
      [and(and(is('securityStatus.encryptionMethod', 'none', 'notEquals'), is('hostname', 'sec-n', 'startsWith')), is('securityStatus.passwordPolicyCompliant', false)),
        (r) => sec(r).reported && sec(r).encryptionMethod !== 'none' && r.hostname.startsWith('sec-n') && sec(r).passwordPolicyCompliant === false],
      // Any count at all: the Dell device that never reported has none.
      [and(is('oemUpdate.lane', 'dell'), is('securityStatus.adminAccounts', 0, 'greaterThanOrEquals')),
        (r) => r.projections.oemUpdate.lane === 'dell' && sec(r).reported && sec(r).adminAccounts !== null && sec(r).adminAccounts! >= 0],
      [or(is('securityStatus.passwordPolicyCompliant', true), is('oemUpdate.lane', 'dell'), is('osType', 'macos')),
        (r) => sec(r).passwordPolicyCompliant || r.projections.oemUpdate.lane === 'dell' || r.os === 'macos'],
    ];
    const all = (await list()).data;
    for (const [filter, matches] of cases) {
      const expected = sorted(all.filter(matches).map((r) => r.id));
      // The condition decides: neither every device nor none.
      expect({ filter, some: expected.length > 0, every: expected.length === all.length }).toEqual({ filter, some: true, every: false });
      const got = await list({ filter });
      expect({ filter, ids: sorted(got.data.map((r) => r.id)), total: got.pagination.total }).toEqual({ filter, ids: expected, total: expected.length });
    }
  });

  runDb('a filter or a sort adds no device: each caller gets only its own', async () => {
    const callers: Array<[Client, string[]]> = [
      [await partnerClient(s.f.p1.id), [...Object.values(s.corpus), s.siteA2, s.orgB]],
      [await orgClient(s.f.p1.id, s.f.p1.orgA, [s.f.p1.siteA2]), [s.siteA2]],
      [await orgClient(s.f.p1.id, s.f.p1.orgA, []), []],
      [await partnerClient(s.f.p2.id), [s.otherPartner]],
    ];
    for (const [c, own] of callers) {
      // Each pair of conditions splits the devices that reported in two; with the
      // devices that did not, they are the caller's own, once each. Escrow is not
      // a report value: its pair splits every device.
      const unreported = (await listRows(c, where('securityStatus.reported', 'equals', false))).map((r) => r.id);
      for (const [field, operator, value, opposite] of [
        ['securityStatus.recoveryKeyEscrowed', 'equals', true, 'notEquals'],
        ['securityStatus.status', 'equals', 'protected', 'notEquals'],
        ['securityStatus.encryptionStatus', 'equals', 'unencrypted', 'notEquals'],
        ['securityStatus.passwordPolicyCompliant', 'equals', true, 'notEquals'],
      ] as const) {
        const rest = field === 'securityStatus.recoveryKeyEscrowed' ? [] : unreported;
        const split = [...(await listRows(c, where(field, operator, value))), ...(await listRows(c, where(field, opposite, value)))].map((r) => r.id);
        split.push(...rest);
        expect({ field, split: sorted(split) }).toEqual({ field, split: sorted(own) });
      }
      for (const key of ['securityStatus.recoveryKeyEscrowed', 'securityStatus.riskLevel', 'securityStatus.adminAccounts']) {
        expect(sorted((await listRows(c, { sort: { key, dir: 'desc' } })).map((r) => r.id)), key).toEqual(sorted(own));
      }
    }
  });

  runDb('"select all matching" and the export use the same filter and order, and name the fields as device-reported', async () => {
    const c = await partnerClient(s.f.p1.id);
    const query = withProjection({ ...where('securityStatus.threatsDetected', 'greaterThan', 0), sort: { key: 'securityStatus.threatsDetected', dir: 'desc' } });
    const targets = await c.post('/devices/query/targets', { query, excluded: [], action: 'run-script' });
    expect(targets.status).toBe(200);
    const resolution = await targets.json() as { eligibleIds: string[]; skipped: Record<string, number>; deviceReportedFields: string[] };
    expect(resolution.deviceReportedFields).toEqual(['securityStatus.threatsDetected']);
    // Every matching device is eligible or counted as skipped.
    const matching = (await listRows(c, where('securityStatus.threatsDetected', 'greaterThan', 0))).map((r) => r.id);
    expect(resolution.eligibleIds.length).toBeGreaterThan(0);
    for (const id of resolution.eligibleIds) expect(matching).toContain(id);
    expect(resolution.eligibleIds.length + Object.values(resolution.skipped).reduce((a, b) => a + b, 0)).toBe(matching.length);

    const file = await c.post('/devices/query/export', { query, columns: ['hostname'] });
    expect(file.status).toBe(200);
    const lines = (await file.text()).replace(/^\uFEFF/, '').trim().split(/\r?\n/).map((line) => line.split(',')[0]!.replace(/^"|"$/g, ''));
    const order = (await listRows(c, { ...where('securityStatus.threatsDetected', 'greaterThan', 0), sort: { key: 'securityStatus.threatsDetected', dir: 'desc' } }))
      .map((r) => (r as unknown as { hostname: string }).hostname);
    expect(lines.slice(1)).toEqual(order);
  });

  runDb('a network row carries what a device with no report does (not reported, no values), and sorts last both ways', async () => {
    const [asset] = await insertNetworkAssets([{ orgId: s.f.p1.orgA, siteId: s.f.p1.siteA1 }]);
    const [bare] = await insertDevices([{ orgId: s.f.p1.orgA, siteId: s.f.p1.siteA1, status: 'offline', osType: 'linux' }]);
    const c = await partnerClient(s.f.p1.id);
    for (const key of DEVICE_LIST_SECURITY_STATUS_SORT_KEYS) {
      for (const dir of ['asc', 'desc'] as const) {
        const rows = await listRows(c, { class: 'all', sort: { key, dir } });
        const value = (id: string) => rows.find((r) => r.id === id)!.projections.securityStatus;
        expect(value(asset!), key).toStrictEqual(value(bare!));
        // After every device with a value; a device without one ties with it.
        const after = rows.slice(rows.findIndex((r) => r.id === asset) + 1).map((r) => sortValue(key, r.projections.securityStatus));
        expect({ key, dir, after: after.filter((v) => v !== null) }).toEqual({ key, dir, after: [] });
      }
    }
  });

  runDb('a filter value of the wrong type or an operator the field does not take is a 400', async () => {
    const c = await partnerClient(s.f.p1.id);
    for (const [field, operator, value] of [
      ['securityStatus.status', 'equals', 'healthy'],
      ['securityStatus.status', 'greaterThan', 'protected'],
      ['securityStatus.firewallEnabled', 'equals', 'yes'],
      ['securityStatus.threatsDetected', 'equals', -1],
      ['securityStatus.threatsDetected', 'equals', 1.5],
      ['securityStatus.encryptionMethod', 'in', []],
      ['securityStatus.recoveryKeyEscrowed', 'isNull', undefined],
    ] as const) {
      const res = await c.list(where(field, operator, value));
      expect({ field, operator, status: res.status }).toEqual({ field, operator, status: 400 });
    }
    // Without the projection in include the field is unknown.
    const res = await c.list({ include: [], filter: { operator: 'AND', conditions: [{ field: 'securityStatus.status', operator: 'equals', value: 'protected' }] } });
    expect(res.status).toBe(400);
  });
});

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const STATUS_RANK: Record<string, number> = { protected: 0, offline: 1, at_risk: 2, unprotected: 3 };
const ANTIVIRUS_RANK: Record<string, number> = { protected: 0, unknown: 1, unprotected: 2 };
const RISK_RANK: Record<string, number> = { low: 0, medium: 1, high: 2, critical: 3 };
const ENCRYPTION_RANK: Record<string, number> = { unencrypted: 0, unknown: 1, partial: 2, encrypted: 3 };

/** The value each sort key orders by, `null` for a blank: every report value of a device with no report row. */
function sortValue(key: string, v: Value): number | string | boolean | null {
  if (!v.reported && key !== 'securityStatus.recoveryKeyEscrowed') return null;
  switch (key) {
    case 'securityStatus.status': return STATUS_RANK[v.status!]!;
    case 'securityStatus.antivirusStatus': return ANTIVIRUS_RANK[v.antivirusStatus!]!;
    case 'securityStatus.riskLevel': return RISK_RANK[v.riskLevel!]!;
    case 'securityStatus.provider': return v.provider!.name.toLowerCase();
    case 'securityStatus.realTimeProtection': return v.realTimeProtection;
    case 'securityStatus.threatsDetected': return v.threatsDetected;
    case 'securityStatus.lastScanAt': return v.lastScanAt;
    case 'securityStatus.definitionsUpdatedAt': return v.definitionsUpdatedAt;
    case 'securityStatus.firewallEnabled': return v.firewallEnabled;
    case 'securityStatus.encryptionStatus': return ENCRYPTION_RANK[v.encryptionStatus!]!;
    case 'securityStatus.encryptionMethod': return v.encryptionMethod;
    case 'securityStatus.recoveryKeyEscrowed': return v.recoveryKeyEscrowed;
    case 'securityStatus.passwordPolicyCompliant': return v.passwordPolicyCompliant;
    case 'securityStatus.localAccounts': return v.localAccounts;
    case 'securityStatus.adminAccounts': return v.adminAccounts;
    default: throw new Error(`no sort value for ${key}`);
  }
}

function compareBy(key: string, dir: 'asc' | 'desc', a: Value, b: Value): number {
  const x = sortValue(key, a); const y = sortValue(key, b);
  if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
  const order = x < y ? -1 : x > y ? 1 : 0;
  return dir === 'asc' ? order : -order;
}

type FilterCase = readonly [string, string, unknown, (v: Value) => boolean];
/** The fields not made from the report: a device with no report row is tested on them like any other. */
const REPORT_INDEPENDENT = new Set(['securityStatus.recoveryKeyEscrowed', 'securityStatus.reported']);
/** As the cases read below, where every predicate is over a device that reported (values read as on the endpoints). */
// The account counts stay nullable: a report with no account summary has none (#14388),
// and so does the compliance: a report with an unread setting and no failure is unknown.
type Reported = { [K in keyof Value]: K extends 'localAccounts' | 'adminAccounts' | 'passwordPolicyCompliant' ? Value[K] : NonNullable<Value[K]> };
const REPORT_CASES: Array<readonly [string, string, unknown, (v: Reported) => boolean]> = [
  ['securityStatus.status', 'equals', 'protected', (v) => v.status === 'protected'],
  ['securityStatus.status', 'notEquals', 'at_risk', (v) => v.status !== 'at_risk'],
  ['securityStatus.status', 'in', ['offline', 'unprotected'], (v) => ['offline', 'unprotected'].includes(v.status)],
  ['securityStatus.status', 'notIn', ['offline', 'protected'], (v) => !['offline', 'protected'].includes(v.status)],
  ['securityStatus.antivirusStatus', 'equals', 'protected', (v) => v.antivirusStatus === 'protected'],
  ['securityStatus.antivirusStatus', 'notIn', ['protected', 'unknown'], (v) => !['protected', 'unknown'].includes(v.antivirusStatus)],
  ['securityStatus.riskLevel', 'equals', 'medium', (v) => v.riskLevel === 'medium'],
  ['securityStatus.riskLevel', 'in', ['high', 'critical'], (v) => ['high', 'critical'].includes(v.riskLevel)],
  ['securityStatus.provider', 'equals', 'other', (v) => v.provider.id === 'other'],
  ['securityStatus.provider', 'notIn', ['other', 'sophos'], (v) => !['other', 'sophos'].includes(v.provider.id)],
  ['securityStatus.realTimeProtection', 'equals', false, (v) => v.realTimeProtection === false],
  ['securityStatus.realTimeProtection', 'notEquals', true, (v) => v.realTimeProtection !== true],
  ['securityStatus.realTimeProtection', 'isNull', undefined, (v) => v.realTimeProtection === null],
  ['securityStatus.firewallEnabled', 'equals', true, (v) => v.firewallEnabled === true],
  ['securityStatus.firewallEnabled', 'isNotNull', undefined, (v) => v.firewallEnabled !== null],
  ['securityStatus.threatsDetected', 'greaterThan', 0, (v) => v.threatsDetected > 0],
  ['securityStatus.threatsDetected', 'lessThanOrEquals', 1, (v) => v.threatsDetected <= 1],
  ['securityStatus.encryptionStatus', 'equals', 'unencrypted', (v) => v.encryptionStatus === 'unencrypted'],
  ['securityStatus.encryptionStatus', 'equals', 'unknown', (v) => v.encryptionStatus === 'unknown'],
  ['securityStatus.encryptionStatus', 'in', ['partial', 'encrypted'], (v) => ['partial', 'encrypted'].includes(v.encryptionStatus)],
  ['securityStatus.encryptionMethod', 'equals', 'none', (v) => v.encryptionMethod === 'none'],
  ['securityStatus.encryptionMethod', 'in', ['bitlocker', 'luks2', 'zfs'], (v) => ['bitlocker', 'luks2', 'zfs'].includes(v.encryptionMethod)],
  ['securityStatus.encryptionMethod', 'notEquals', 'unknown', (v) => v.encryptionMethod !== 'unknown'],
  ['securityStatus.recoveryKeyEscrowed', 'equals', true, (v) => v.recoveryKeyEscrowed],
  ['securityStatus.recoveryKeyEscrowed', 'notEquals', true, (v) => !v.recoveryKeyEscrowed],
  ['securityStatus.passwordPolicyCompliant', 'equals', true, (v) => v.passwordPolicyCompliant === true],
  ['securityStatus.passwordPolicyCompliant', 'equals', false, (v) => v.passwordPolicyCompliant === false],
  ['securityStatus.passwordPolicyCompliant', 'isNull', undefined, (v) => v.passwordPolicyCompliant === null],
  ['securityStatus.passwordPolicyCompliant', 'isNotNull', undefined, (v) => v.passwordPolicyCompliant !== null],
  ['securityStatus.adminAccounts', 'greaterThanOrEquals', 2, (v) => v.adminAccounts !== null && v.adminAccounts >= 2],
  ['securityStatus.adminAccounts', 'equals', 0, (v) => v.adminAccounts === 0],
  ['securityStatus.localAccounts', 'greaterThan', 3, (v) => v.localAccounts !== null && v.localAccounts > 3],
  // A report with no account summary has no count (null), which no count filter matches (#14388).
  ['securityStatus.localAccounts', 'lessThan', 1, (v) => v.localAccounts !== null && v.localAccounts < 1],
  ['securityStatus.status', 'equals', 'offline', (v) => v.status === 'offline'],
  ['securityStatus.status', 'notEquals', 'offline', (v) => v.status !== 'offline'],
  ['securityStatus.riskLevel', 'notIn', ['medium', 'low'], (v) => !['medium', 'low'].includes(v.riskLevel)],
  ['securityStatus.provider', 'notEquals', 'windows_defender', (v) => v.provider.id !== 'windows_defender'],
  ['securityStatus.provider', 'in', ['other', 'eset'], (v) => ['other', 'eset'].includes(v.provider.id)],
  ['securityStatus.realTimeProtection', 'isNotNull', undefined, (v) => v.realTimeProtection !== null],
  ['securityStatus.realTimeProtection', 'notEquals', false, (v) => v.realTimeProtection !== false],
  ['securityStatus.firewallEnabled', 'isNull', undefined, (v) => v.firewallEnabled === null],
  ['securityStatus.threatsDetected', 'notEquals', 0, (v) => v.threatsDetected !== 0],
  ['securityStatus.adminAccounts', 'notEquals', 0, (v) => v.adminAccounts !== null && v.adminAccounts !== 0],
  ['securityStatus.encryptionStatus', 'notIn', ['encrypted'], (v) => v.encryptionStatus !== 'encrypted'],
  ['securityStatus.encryptionMethod', 'notIn', ['none', 'unknown'], (v) => !['none', 'unknown'].includes(v.encryptionMethod)],
  ['securityStatus.recoveryKeyEscrowed', 'equals', false, (v) => !v.recoveryKeyEscrowed],
  ['securityStatus.passwordPolicyCompliant', 'notEquals', true, (v) => v.passwordPolicyCompliant !== true],
];
/** Each case: on a device with a report its predicate; on one without, only the report-independent fields can match. */
const FILTER_CASES: FilterCase[] = [
  ...REPORT_CASES.map(([field, operator, value, matches]): FilterCase => [field, operator, value,
    (v) => (REPORT_INDEPENDENT.has(field) || v.reported) && matches(v as Reported)]),
  ['securityStatus.reported', 'equals', false, (v) => !v.reported],
  ['securityStatus.reported', 'equals', true, (v) => v.reported],
  ['securityStatus.reported', 'notEquals', true, (v) => !v.reported],
];
