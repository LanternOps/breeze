/**
 * The security facts on every device list (#15690), against real Postgres as
 * `breeze_app`, through the real routes:
 *
 * - a fact finds the same devices whether or not the request includes the
 *   `securityStatus` projection, and those whose own value answers it; a page
 *   field finds those too, and is refused without the projection;
 * - a device without a report, one whose report leaves a value out, and a 0
 *   stay three answers;
 * - class `all` sorts by every sort key of the projection, network and manual
 *   devices after every device with a value;
 * - rows, tile counts, export and "all matching" give each caller the devices
 *   of that caller's own organizations and sites, and one refusal otherwise.
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts src/__tests__/integration/deviceListSecurityFacts.integration.test.ts
 */
import './setup';
import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DEVICE_FACTS,
  DEVICE_LIST_SECURITY_STATUS_SORT_KEYS,
  type DeviceListSecurityStatusProjection,
} from '@breeze/shared';
import { apiKeys, deviceRecoveryKeys, securityStatus } from '../../db/schema';
import { orgActor, partnerActor, type Actor } from './deviceGroupReview.fixtures';
import { app, insertDevices, insertManualAssets, insertNetworkAssets, listQuery, seedTwoPartners, type TwoPartners } from './deviceListQuery.fixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

type Value = DeviceListSecurityStatusProjection;
type Report = Omit<typeof securityStatus.$inferInsert, 'deviceId' | 'orgId' | 'provider'> & { provider?: typeof securityStatus.$inferInsert.provider };
type Field = { key: string; type: string; operators: readonly string[]; alwaysKnown?: boolean };
type Row = { id: string; class: string; hostname: string; projections?: { securityStatus: Value } };

const FACTS = DEVICE_FACTS.security.fields;
/** Page fields on the report's JSON, which are no facts: a request names the projection to filter by one. */
const COUNT = ['equals', 'notEquals', 'greaterThan', 'greaterThanOrEquals', 'lessThan', 'lessThanOrEquals', 'isNull', 'isNotNull'];
const PAGE_FIELDS: Field[] = [
  { key: 'securityStatus.encryptionStatus', type: 'enum', operators: ['equals', 'notEquals', 'in', 'notIn'] },
  { key: 'securityStatus.encryptionMethod', type: 'string', operators: ['equals', 'notEquals', 'in', 'notIn'] },
  { key: 'securityStatus.passwordPolicyCompliant', type: 'boolean', operators: ['equals', 'notEquals', 'isNull', 'isNotNull'] },
  { key: 'securityStatus.localAccounts', type: 'number', operators: COUNT },
  { key: 'securityStatus.adminAccounts', type: 'number', operators: COUNT },
];
const FIELDS: Field[] = [...FACTS, ...PAGE_FIELDS];
const PROJECTION = [{ name: 'securityStatus' }];
const nameOf = (key: string) => key.slice('securityStatus.'.length) as keyof Value;

/** A report whose every reading was left out, one whose counts are 0 and whose switches are off, and two with values. */
const REPORTS: Record<string, { report?: Report; key?: true }> = {
  silent: {},
  'silent-with-key': { key: true },
  'without-values': { report: { provider: 'unknown' } },
  zero: {
    report: {
      provider: 'other', realTimeProtection: false, threatCount: 0, firewallEnabled: false, encryptionStatus: 'unencrypted',
      encryptionDetails: { source: 'bitlocker', volumes: [{ mount: 'C:', protected: false }] },
      passwordPolicySummary: { checks: [{ key: 'length', pass: false }] }, localAdminSummary: { accounts: [], adminCount: 0, localAccountCount: 0 },
    },
  },
  healthy: {
    key: true,
    report: {
      provider: 'windows_defender', realTimeProtection: true, threatCount: 0, firewallEnabled: true, encryptionStatus: 'encrypted',
      encryptionDetails: { source: 'lsblk', volumes: [{ mount: '/', method: 'luks', protected: true }] },
      passwordPolicySummary: { checks: [{ key: 'length', pass: true }] }, localAdminSummary: { adminCount: 1, localAccountCount: 3 },
      lastScan: new Date('2026-12-02T00:00:00Z'), definitionsDate: new Date('2026-12-01T00:00:00Z'),
    },
  },
  infected: {
    report: {
      provider: 'sophos', realTimeProtection: true, threatCount: 3, firewallEnabled: false, encryptionStatus: 'partial',
      encryptionDetails: { source: 'filevault' },
      passwordPolicySummary: { checks: [{ key: 'length', pass: false }] }, localAdminSummary: { adminCount: 4, localAccountCount: 6 },
      lastScan: new Date('2026-12-04T00:00:00Z'), definitionsDate: new Date('2026-12-03T00:00:00Z'),
    },
  },
};

async function seedReports(orgId: string, siteId: string, names = Object.keys(REPORTS), prefix = ''): Promise<string[]> {
  const ids = await insertDevices(names.map((name) => ({ orgId, siteId, hostname: `${prefix}${name}`, osType: 'windows' as const })));
  for (const [i, name] of names.entries()) {
    const { report, key } = REPORTS[name]!;
    if (report) await getTestDb().insert(securityStatus).values({ provider: 'other', ...report, deviceId: ids[i]!, orgId });
    if (key) {
      await getTestDb().insert(deviceRecoveryKeys).values({
        deviceId: ids[i]!, orgId, keyType: 'bitlocker', volumeMount: 'C:', encryptedKey: 'ciphertext', keyFingerprint: randomBytes(16).toString('hex'), status: 'active',
      });
    }
  }
  return ids;
}

const post = (actor: Actor, path: string, body: unknown) => Promise.resolve(app.request(`/devices${path}`, {
  method: 'POST', headers: { Authorization: `Bearer ${actor.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}));

async function ok<T>(res: Response): Promise<T> {
  if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
  return await res.json() as T;
}

const rows = async (actor: Actor, over: Record<string, unknown>): Promise<Row[]> => (await ok<{ data: Row[] }>(await post(actor, '/query', listQuery(over)))).data;
const names = (found: Row[]) => found.map((row) => row.hostname).sort();
const one = (field: string, operator: string, value?: unknown) =>
  ({ filter: { operator: 'AND', conditions: [value === undefined ? { field, operator } : { field, operator, value }] } });

/** Whether a device's own value answers the condition; the words of §4.2, not the server's code. */
function answers(field: Field, row: Row, operator: string, wanted: unknown): boolean {
  const values = row.projections!.securityStatus;
  if (!values.reported && !field.alwaysKnown) return false;
  const raw = values[nameOf(field.key)];
  const value = field.key === 'securityStatus.provider' ? (raw as Value['provider'])!.id : raw as string | number | boolean | null;
  if (operator === 'isNull' || operator === 'isNotNull') return (value === null) === (operator === 'isNull');
  if (value === null && field.type === 'number') return false;
  switch (operator) {
    case 'equals': return value === wanted;
    case 'notEquals': return value !== wanted;
    case 'in': return (wanted as unknown[]).includes(value);
    case 'notIn': return !(wanted as unknown[]).includes(value);
    case 'greaterThan': return (value as number) > (wanted as number);
    case 'greaterThanOrEquals': return (value as number) >= (wanted as number);
    case 'lessThan': return (value as number) < (wanted as number);
    case 'lessThanOrEquals': return (value as number) <= (wanted as number);
    default: throw new Error(`no answer for ${operator}`);
  }
}

function valuesFor(field: Field, operator: string): unknown[] {
  if (operator === 'isNull' || operator === 'isNotNull') return [undefined];
  const single = field.type === 'boolean' ? [true, false]
    : field.type === 'number' ? [0, 1, 3]
      : { provider: ['sophos', 'other', 'unknown'], antivirusStatus: ['protected', 'unknown'], encryptionStatus: ['partial', 'unknown'], encryptionMethod: ['luks', 'unknown', 'LUKS'] }[nameOf(field.key) as string]!;
  return operator === 'in' || operator === 'notIn' ? [[single[0]], single] : single;
}

describe('what a security fact finds', () => {
  runDb('each fact finds the same devices with and without the projection, a page field those with it', async () => {
    const f = await seedTwoPartners();
    await seedReports(f.p1.orgA, f.p1.siteA1);
    const actor = await partnerActor(f.p1.id);
    const fleet = await rows(actor, { include: PROJECTION });
    expect(names(fleet)).toEqual(Object.keys(REPORTS).sort());

    let conditions = 0;
    for (const field of FIELDS) {
      const isFact = !PAGE_FIELDS.includes(field);
      const found = new Set<string>();
      for (const operator of field.operators) {
        for (const value of valuesFor(field, operator)) {
          const label = `${field.key} ${operator} ${JSON.stringify(value)}`;
          const request = one(field.key, operator, value);
          const included = names(await rows(actor, { ...request, include: PROJECTION }));
          expect(included, label).toEqual(names(fleet.filter((row) => answers(field, row, operator, value))));
          if (isFact) expect(names(await rows(actor, request)), label).toEqual(included);
          else expect((await post(actor, '/query', listQuery(request))).status, label).toBe(400);
          found.add(included.join());
          conditions += 1;
        }
      }
      // The conditions of a field do not all give one answer.
      expect(found.size, field.key).toBeGreaterThan(2 - (field.key === 'securityStatus.reported' || field.key === 'securityStatus.recoveryKeyEscrowed' ? 1 : 0));
    }
    expect(conditions).toBeGreaterThan(100);
  }, 120_000);

  runDb('each field tells not reported, unknown and zero apart', async () => {
    const f = await seedTwoPartners();
    await seedReports(f.p1.orgA, f.p1.siteA1);
    const actor = await partnerActor(f.p1.id);
    const reported = ['without-values', 'zero', 'healthy', 'infected'];
    /** Per fact: the devices whose value is unknown and how one asks for them, and those with the zero, the empty or the off. */
    const cases: Record<string, { unknown?: [string, unknown?]; zero: [string, unknown, string[]] }> = {
      reported: { zero: ['equals', false, ['silent', 'silent-with-key']] },
      provider: { unknown: ['equals', 'unknown'], zero: ['equals', 'other', ['zero']] },
      antivirusStatus: { unknown: ['equals', 'unknown'], zero: ['equals', 'unprotected', ['zero', 'infected']] },
      realTimeProtection: { unknown: ['isNull'], zero: ['equals', false, ['zero']] },
      firewallEnabled: { unknown: ['isNull'], zero: ['equals', false, ['zero', 'infected']] },
      passwordPolicyCompliant: { unknown: ['isNull'], zero: ['equals', false, ['zero', 'infected']] },
      // Stored as 0 where the report has no count: "None reported" on both.
      threatsDetected: { zero: ['equals', 0, ['without-values', 'zero', 'healthy']] },
      encryptionStatus: { unknown: ['equals', 'unknown'], zero: ['equals', 'unencrypted', ['zero']] },
      encryptionMethod: { unknown: ['equals', 'unknown'], zero: ['equals', 'none', ['zero']] },
      recoveryKeyEscrowed: { zero: ['equals', false, ['silent', 'without-values', 'zero', 'infected']] },
      localAccounts: { unknown: ['isNull'], zero: ['equals', 0, ['zero']] },
      adminAccounts: { unknown: ['isNull'], zero: ['equals', 0, ['zero']] },
    };
    expect(Object.keys(cases).sort()).toEqual(FIELDS.map(({ key }) => nameOf(key)).sort());

    for (const [name, { unknown, zero }] of Object.entries(cases)) {
      const key = `securityStatus.${name}`;
      const [operator, value, expected] = zero;
      expect(names(await rows(actor, { ...one(key, operator, value), include: PROJECTION })), `${name} zero`).toEqual([...expected].sort());
      if (unknown) expect(names(await rows(actor, { ...one(key, ...unknown), include: PROJECTION })), `${name} unknown`).toEqual(['without-values']);
      // A device without a report answers no condition on a value, "is not" included.
      if (name !== 'reported' && name !== 'recoveryKeyEscrowed') {
        const other = typeof value === 'boolean' ? !value : typeof value === 'number' ? 99 : 'sophos';
        const negative = name === 'encryptionStatus' ? 'partial' : name === 'antivirusStatus' ? 'protected' : other;
        const counts = name === 'localAccounts' || name === 'adminAccounts';
        const found = names(await rows(actor, { ...one(key, 'notEquals', negative), include: PROJECTION }));
        for (const silent of ['silent', 'silent-with-key']) expect(found, `${name} is not`).not.toContain(silent);
        // "Is not" finds an unknown yes/no or word, and leaves an unknown count out.
        expect(found.includes('without-values'), `${name} is not`).toBe(!counts);
      }
    }

    // The same three answers in the file.
    const columns = FIELDS.map(({ key }) => ({ header: nameOf(key), projection: 'securityStatus', field: nameOf(key) }));
    const res = await post(actor, '/query/export', { query: listQuery({ include: PROJECTION }), columns: ['hostname'], projectionColumns: columns });
    expect(res.status).toBe(200);
    const [header, ...lines] = (await res.text()).split('\n').map((line) => line.slice(1, -1).split('","'));
    const cell = (host: string, name: string) => lines.find((line) => line[1] === host)![header!.indexOf(name)];
    for (const { key, alwaysKnown } of FIELDS) {
      const name = nameOf(key);
      if (alwaysKnown) continue;
      expect(cell('silent', name), name).toBe('Not reported');
      expect(cell('without-values', name), name).toMatch(name === 'threatsDetected' ? /^None reported$/ : /^unknown$/i);
    }
    expect(['threatsDetected', 'localAccounts', 'adminAccounts'].map((name) => cell('zero', name))).toEqual(['None reported', '0', '0']);
    expect(['reported', 'recoveryKeyEscrowed'].map((name) => cell('silent-with-key', name))).toEqual(['No', 'Yes']);
    expect(reported.map((host) => cell(host, 'reported'))).toEqual(['Yes', 'Yes', 'Yes', 'Yes']);
  }, 60_000);

  runDb('a text with a NUL character is a refusal that names the field', async () => {
    const f = await seedTwoPartners();
    await seedReports(f.p1.orgA, f.p1.siteA1, ['healthy']);
    const actor = await partnerActor(f.p1.id);
    const wrong = one('securityStatus.encryptionMethod', 'equals', 'luks\u0000');
    const res = await post(actor, '/query', listQuery({ ...wrong, include: PROJECTION }));
    expect([res.status, (await res.json() as { error: string }).error]).toEqual([400, 'securityStatus.encryptionMethod takes text without a NUL character']);
  });
});

describe('sorting class all by a security field', () => {
  runDb('class all sorts by each fact, network and manual devices last', async () => {
    const f = await seedTwoPartners();
    await seedReports(f.p1.orgA, f.p1.siteA1);
    await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'a-network' }]);
    await insertManualAssets([{ orgId: f.p1.orgB, siteId: f.p1.siteB1, name: 'a-manual' }]);
    const actor = await partnerActor(f.p1.id);
    // The four that are no facts as well: the server names class all as sortable only when every key is.
    const facts = FACTS.flatMap(({ sortKey }): string[] => (sortKey ? [sortKey] : []));
    expect(DEVICE_LIST_SECURITY_STATUS_SORT_KEYS.filter((key) => !facts.includes(key)))
      .toEqual(expect.arrayContaining(['securityStatus.status', 'securityStatus.riskLevel', 'securityStatus.lastScanAt', 'securityStatus.definitionsUpdatedAt']));
    expect(facts.every((key) => (DEVICE_LIST_SECURITY_STATUS_SORT_KEYS as readonly string[]).includes(key))).toBe(true);

    const agentOrder = (list: Row[]) => list.filter((row) => row.class === 'agent').map((row) => row.hostname);
    for (const key of DEVICE_LIST_SECURITY_STATUS_SORT_KEYS) {
      const name = nameOf(key);
      const hasValue = (row: Row) => row.class === 'agent' && row.projections!.securityStatus[name] !== null;
      const byDir: string[][] = [];
      for (const dir of ['asc', 'desc'] as const) {
        const label = `${key} ${dir}`;
        const sorted = await rows(actor, { class: 'all', include: PROJECTION, sort: { key, dir } });
        expect(sorted, label).toHaveLength(Object.keys(REPORTS).length + 2);
        const known = sorted.filter(hasValue);
        expect(known.length, label).toBeGreaterThan(1);
        // Every device with a value first: neither end of the sort puts a device without one before it.
        expect(sorted.slice(0, known.length), label).toEqual(known);
        expect(sorted.slice(known.length).map((row) => row.hostname), label).toEqual(expect.arrayContaining(['a-network', 'a-manual']));
        // The order of the same request for agent devices alone.
        const agents = await rows(actor, { include: PROJECTION, sort: { key, dir } });
        expect(agentOrder(sorted).slice(0, known.length), label).toEqual(agentOrder(agents).slice(0, known.length));
        byDir.push(known.map((row) => JSON.stringify(row.projections!.securityStatus[name])));
      }
      // Both directions order the values, not only the rows: one is the other turned round.
      expect(byDir[1], key).toEqual([...byDir[0]!].reverse());
      expect(new Set(byDir[0]).size, key).toBeGreaterThan(1);
    }
  }, 60_000);

  runDb('by recovery key, a device without a report stands with those that have its answer, not last', async () => {
    const f = await seedTwoPartners();
    await seedReports(f.p1.orgA, f.p1.siteA1);
    await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'a-network' }]);
    const actor = await partnerActor(f.p1.id);
    const sorted = async (key: string, dir: string) =>
      (await rows(actor, { class: 'all', include: PROJECTION, sort: { key, dir } })).map((row) => row.hostname);
    const withKey = ['healthy', 'silent-with-key'];
    const withoutKey = ['infected', 'silent', 'without-values', 'zero'];

    const desc = await sorted('securityStatus.recoveryKeyEscrowed', 'desc');
    expect([desc.slice(0, 2).sort(), desc.slice(2, 6).sort(), desc.slice(6)]).toEqual([withKey, withoutKey, ['a-network']]);
    const asc = await sorted('securityStatus.recoveryKeyEscrowed', 'asc');
    expect([asc.slice(0, 4).sort(), asc.slice(4, 6).sort(), asc.slice(6)]).toEqual([withoutKey, withKey, ['a-network']]);
    // By a value of the report, both devices without one stand after every report, key or not.
    for (const dir of ['asc', 'desc']) {
      expect((await sorted('securityStatus.threatsDetected', dir)).slice(4).sort(), dir).toEqual(['a-network', 'silent', 'silent-with-key']);
    }
  });

  runDb('class all pages through each sort key both ways: no device twice, none missing', async () => {
    const f = await seedTwoPartners();
    // Every value several times, so pages end between devices that tie; and ends between the classes.
    const groups = 3;
    for (let i = 0; i < groups; i += 1) await seedReports(f.p1.orgA, f.p1.siteA1, Object.keys(REPORTS), `g${i}-`);
    await insertNetworkAssets(['n1', 'n2', 'n3'].map((hostname) => ({ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname })));
    await insertManualAssets(['m1', 'm2'].map((name) => ({ orgId: f.p1.orgB, siteId: f.p1.siteB1, name })));
    const actor = await partnerActor(f.p1.id);
    const total = Object.keys(REPORTS).length * groups + 5;
    // The smallest page the list takes.
    const pageSize = 10;
    const idOf = (row: Row) => `${row.class}:${row.id}`;

    for (const key of DEVICE_LIST_SECURITY_STATUS_SORT_KEYS) {
      for (const dir of ['asc', 'desc'] as const) {
        const query = { class: 'all', include: PROJECTION, sort: { key, dir } };
        const pages: string[][] = [];
        for (let page = 1; page <= Math.ceil(total / pageSize) + 1; page += 1) pages.push((await rows(actor, { ...query, page, pageSize })).map(idOf));
        const label = `${key} ${dir}`;
        expect(pages.map((page) => page.length), label).toEqual([10, 10, 3, 0]);
        expect(new Set(pages.flat()).size, label).toBe(total);
        expect(pages.flat(), label).toEqual((await rows(actor, query)).map(idOf));
      }
    }
  }, 120_000);
});

describe('who sees which devices by a security fact', () => {
  /** Three facts and no projection. */
  const RISKY = { operator: 'AND', conditions: [
    { field: 'securityStatus.firewallEnabled', operator: 'equals', value: false },
    { field: 'securityStatus.antivirusStatus', operator: 'notEquals', value: 'protected' },
    { field: 'securityStatus.threatsDetected', operator: 'greaterThan', value: 1 },
  ] };
  const COLUMN = { header: 'Firewall', projection: 'securityStatus', field: 'firewallEnabled' };

  async function seedCallers(f: TwoPartners) {
    const place = async (orgId: string, siteId: string, prefix: string) => (await seedReports(orgId, siteId, ['infected', 'healthy', 'silent'], prefix))[0]!;
    return {
      a1: await place(f.p1.orgA, f.p1.siteA1, 'a1-'), a2: await place(f.p1.orgA, f.p1.siteA2, 'a2-'),
      b1: await place(f.p1.orgB, f.p1.siteB1, 'b1-'), c1: await place(f.p2.orgC, f.p2.siteC1, 'c1-'),
    };
  }

  const REQUESTS = (scope: Record<string, unknown> = {}) => {
    const query = listQuery({ filter: RISKY, scope });
    return {
      rows: ['/query', query],
      counts: ['/query/counts', { query: listQuery({ scope }), counts: [{ key: 'risky', filter: RISKY }, { key: 'silent', filter: one('securityStatus.reported', 'equals', false).filter }] }],
      export: ['/query/export', { query: { ...query, include: PROJECTION }, columns: ['hostname'], projectionColumns: [COLUMN] }],
      targets: ['/query/targets', { query, action: 'reboot', excluded: [] }],
    } as const;
  };

  /** What each of the four reads gives the caller: the risky devices, by id or by name. */
  async function seen(actor: Actor, scope?: Record<string, unknown>) {
    const requests = REQUESTS(scope);
    const list = await ok<{ data: Row[]; pagination: { total: number } }>(await post(actor, ...requests.rows));
    const { counts } = await ok<{ counts: Record<string, number> }>(await post(actor, ...requests.counts));
    const file = await post(actor, ...requests.export);
    expect(file.status).toBe(200);
    const targets = await ok<{ eligibleIds: string[]; deviceReportedFields: string[] }>(await post(actor, ...requests.targets));
    expect(targets.deviceReportedFields.sort()).toEqual(RISKY.conditions.map(({ field }) => field).sort());
    return {
      rows: list.data.map((row) => row.id).sort(),
      total: list.pagination.total,
      counts,
      export: (await file.text()).split('\n').slice(1).sort(),
      targets: targets.eligibleIds.sort(),
    };
  }
  const expected = (places: Record<string, string>) => {
    const ids = Object.values(places).sort();
    return {
      rows: ids, total: ids.length, counts: { risky: ids.length, silent: ids.length },
      export: Object.keys(places).map((place) => `"${place}-infected","${place}-infected","No"`).sort(), targets: ids,
    };
  };

  runDb('each caller gets the devices of its own organizations and sites, on rows, counts, export and targets', async () => {
    const f = await seedTwoPartners();
    const { a1, a2, b1, c1 } = await seedCallers(f);
    const { id: partnerId, orgA, orgB, siteA2 } = f.p1;

    expect(await seen(await partnerActor(partnerId))).toEqual(expected({ a1, a2, b1 }));
    expect(await seen(await partnerActor(partnerId, { orgIds: [orgB] }))).toEqual(expected({ b1 }));
    expect(await seen(await orgActor(partnerId, orgA))).toEqual(expected({ a1, a2 }));
    expect(await seen(await orgActor(partnerId, orgA, { siteIds: [siteA2] }))).toEqual(expected({ a2 }));
    expect(await seen(await orgActor(partnerId, orgA, { siteIds: [] }))).toEqual(expected({}));
    expect(await seen(await orgActor(f.p2.id, f.p2.orgC))).toEqual(expected({ c1 }));
  }, 60_000);

  runDb('a caller who may not read is refused on each of the four, with no partial answer', async () => {
    const f = await seedTwoPartners();
    await seedCallers(f);
    const { id: partnerId, orgA } = f.p1;
    const statuses = async (actor: Actor, scope?: Record<string, unknown>) => {
      const out: Record<string, number> = {};
      for (const [name, [path, body]] of Object.entries(REQUESTS(scope))) {
        const res = await post(actor, path, body);
        const text = await res.text();
        expect(text, name).not.toMatch(/infected|"data"|"counts"|eligibleIds/);
        out[name] = res.status;
      }
      return out;
    };
    const all = (status: number) => ({ rows: status, counts: status, export: status, targets: status });

    expect(await statuses(await orgActor(f.p2.id, f.p2.orgC), { orgIds: [orgA] })).toEqual(all(403));
    expect(await statuses(await partnerActor(partnerId, { orgIds: [f.p1.orgB] }), { orgIds: [orgA] })).toEqual(all(403));
    expect(await statuses(await partnerActor(partnerId, { perms: [{ resource: 'alerts', action: 'read' }] }))).toEqual(all(403));

    // A live API key is no sign-in for the device list, with a fact as without one.
    const owner = await partnerActor(partnerId);
    const rawKey = `brz_${randomBytes(24).toString('hex')}`;
    await getTestDb().insert(apiKeys).values({
      orgId: orgA, createdBy: owner.userId, name: 'facts', keyHash: createHash('sha256').update(rawKey).digest('hex'),
      keyPrefix: rawKey.slice(0, 12), scopes: ['devices:read'], status: 'active',
    });
    for (const [name, [path, body]] of Object.entries(REQUESTS())) {
      const res = await app.request(`/devices${path}`, { method: 'POST', headers: { 'X-API-Key': rawKey, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      expect(res.status, name).toBe(401);
    }
  }, 60_000);
});
