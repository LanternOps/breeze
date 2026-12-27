/**
 * `POST /devices/query/export` (feature #13852 W3a1, contract C7) against real
 * Postgres as `breeze_app`, through the real auth middleware and request RLS
 * context: the CSV holds the rows the list shows the caller, in its order,
 * and more than 10,000 is refused before any CSV.
 */
import './setup';
import { getTestDb } from './setup';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { customFieldDefinitions, deviceCustomFieldValues, softwareInventory } from '../../db/schema';
import {
  insertDevices, insertManualAssets, insertNetworkAssets, listQuery, orgCaller, partnerCaller, seedTwoPartners, systemCaller,
} from './deviceListQuery.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);

function parseCsv(text: string): string[][] {
  // The test rows hold no comma, quote or newline, so a line split is exact.
  return text.split('\n').map((line) => line.split(',').map((cell) => cell.replace(/^"|"$/g, '')));
}

/** A dropdown definition of one owner, with the label it gives the stored value `g1`. */
async function insertDropdown(owner: { partnerId: string } | { orgId: string }, fieldKey: string, name: string, label: string): Promise<string> {
  const [definition] = await getTestDb().insert(customFieldDefinitions).values({
    ...owner, fieldKey, name, type: 'dropdown', options: { choices: [{ label, value: 'g1' }] },
  }).returning();
  return definition!.id;
}

const insertChoice = (orgId: string, deviceId: string, definitionId: string, fieldKey: string) =>
  getTestDb().insert(deviceCustomFieldValues).values({ orgId, deviceId, definitionId, fieldKey, source: 'manual', valueText: 'g1' });

describe('POST /devices/query/export', () => {
  runDb('writes the header and every row the list shows, in its order, for all classes', async () => {
    const f = await seedTwoPartners();
    await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'b-agent' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'd-agent' },
    ]);
    await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'a-net' }]);
    await insertManualAssets([{ orgId: f.p1.orgB, siteId: f.p1.siteB1, name: 'c-manual' }]);
    await insertDevices([{ orgId: f.p2.orgC, siteId: f.p2.siteC1, hostname: 'other-partner' }]);
    const partner = await partnerCaller(f.p1.id);

    const res = await partner.post({
      query: listQuery({ class: 'all', sort: { key: 'hostname', dir: 'asc' } }),
      columns: ['hostname', 'class', 'lastSeen'],
    }, '/query/export');

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/csv/);
    const [header, ...rows] = parseCsv(await res.text());
    expect(header).toEqual(['Device', 'Hostname', 'Class', 'Last Seen']);
    expect(rows.map((row) => `${row[0]}:${row[2]}`)).toEqual(['a-net:Network', 'b-agent:Agent', 'c-manual:Manual', 'd-agent:Agent']);
  });

  runDb("writes today's Devices export values from stored rows: labels, Yes/No, VPN names, blanks for an offline device", async () => {
    const f = await seedTwoPartners();
    await insertDevices([
      {
        orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'a-online', status: 'online', osType: 'macos', osVersion: '14.4.1',
        deviceRole: 'server', isHeadless: true, pendingReboot: true,
        activeVpns: [
          { provider: 'zerotier', active: false, interfaceName: '', detectionSource: 'service', reportedAt: '2026-12-01T10:00:00.000Z' },
          { provider: 'tailscale', active: true, interfaceName: 'utun3', detectionSource: 'interface', reportedAt: '2026-12-01T10:00:00.000Z' },
        ],
      },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'b-offline', status: 'offline', isHeadless: false, pendingReboot: false, activeVpns: [] },
    ]);
    const partner = await partnerCaller(f.p1.id);
    const res = await partner.post({
      query: listQuery({ sort: { key: 'hostname', dir: 'asc' } }),
      columns: ['status', 'os', 'osVersion', 'role', 'isHeadless', 'pendingReboot', 'cpu', 'ram', 'vpn'],
    }, '/query/export');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="devices-\d{4}-\d{2}-\d{2}\.csv"$/);
    expect((await res.text()).split('\n')).toEqual([
      '"Device","Hostname","Status","OS","OS Version","Role","Headless","Pending Reboot","CPU %","RAM %","VPN"',
      // An online agent with no metric sample is blank, as the list shows it (#14306); connected VPNs first.
      '"a-online","a-online","Online","macOS","macOS 14.4.1","Server","Yes","Yes","","","Tailscale, ZeroTier"',
      '"b-offline","b-offline","Offline","Linux","Test","Unknown","No","","","",""',
    ]);
  });

  runDb('writes custom-field columns from stored values, and the list returns them when asked (#14305)', async () => {
    const f = await seedTwoPartners();
    const [a, b] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'a-valued' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'b-blank' },
    ]);
    const fields = [
      { fieldKey: 'qa_text', name: 'QA Text', type: 'text' as const, value: { valueText: 'TAG-001' } },
      { fieldKey: 'qa_num', name: 'QA Number', type: 'number' as const, value: { valueNumber: 4.5 } },
      { fieldKey: 'qa_bool', name: 'QA Bool', type: 'boolean' as const, value: { valueBool: false } },
      { fieldKey: 'qa_date', name: 'QA Date', type: 'date' as const, value: { valueDate: '2026-12-01' } },
      { fieldKey: 'qa_pick', name: 'QA Pick', type: 'dropdown' as const, value: { valueText: 'g1' } },
    ];
    for (const field of fields) {
      // Partner-wide definitions, as the sweep used (#14305).
      const [definition] = await getTestDb().insert(customFieldDefinitions).values({
        partnerId: f.p1.id, fieldKey: field.fieldKey, name: field.name, type: field.type,
        options: field.type === 'dropdown' ? { choices: [{ label: 'Gold', value: 'g1' }] } : null,
      }).returning();
      await getTestDb().insert(deviceCustomFieldValues).values({
        orgId: f.p1.orgA, deviceId: a!, definitionId: definition!.id, fieldKey: field.fieldKey, source: 'manual', ...field.value,
      });
    }
    const columns = fields.map((field) => `custom.${field.fieldKey}`);
    const expected = [
      '"Device","Hostname","QA Text","QA Number","QA Bool","QA Date","QA Pick"',
      '"a-valued","a-valued","TAG-001","4.5","No","2026-12-01","Gold"',
      '"b-blank","b-blank","","","","",""',
    ];
    const orgUser = await orgCaller(f.p1.id, f.p1.orgA);
    for (const caller of [await partnerCaller(f.p1.id), orgUser]) {
      const res = await caller.post({ query: listQuery({ sort: { key: 'hostname', dir: 'asc' } }), columns }, '/query/export');
      expect(res.status).toBe(200);
      expect((await res.text()).split('\n')).toEqual(expected);
    }
    for (const cls of ['agent', 'all'] as const) {
      const res = await orgUser.post(listQuery({ class: cls, fields: ['customFields'], sort: { key: 'hostname', dir: 'asc' } }));
      expect(res.status).toBe(200);
      const { data } = (await res.json()) as { data: Array<{ id: string; customFields?: Record<string, unknown> }> };
      expect(data.map((row) => [row.id, row.customFields])).toEqual([
        [a, { qa_text: 'TAG-001', qa_num: 4.5, qa_bool: false, qa_date: '2026-12-01', qa_pick: 'g1' }],
        [b, {}],
      ]);
    }
  });

  runDb("names and labels a custom column from the row's own partner when two partners define the same key (#14305)", async () => {
    const f = await seedTwoPartners();
    const [p1Device] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'a-first' }]);
    const [p2Device] = await insertDevices([{ orgId: f.p2.orgC, siteId: f.p2.siteC1, hostname: 'b-second' }]);
    // The second partner's name sorts first, so "the first definition by name" is the wrong one for partner 1.
    const p1Tier = await insertDropdown({ partnerId: f.p1.id }, 'tier', 'Support Tier', 'Bronze');
    const p2Tier = await insertDropdown({ partnerId: f.p2.id }, 'tier', 'Account Level', 'Gold');
    await insertChoice(f.p1.orgA, p1Device!, p1Tier, 'tier');
    await insertChoice(f.p2.orgC, p2Device!, p2Tier, 'tier');
    const exportTier = async (caller: Awaited<ReturnType<typeof partnerCaller>>, scope: Record<string, unknown> = {}, rowIds?: string[]) => {
      const res = await caller.post({ query: listQuery({ scope, sort: { key: 'hostname', dir: 'asc' } }), columns: ['custom.tier'], rowIds }, '/query/export');
      expect(res.status).toBe(200);
      return parseCsv(await res.text());
    };

    for (const caller of [await partnerCaller(f.p1.id), await orgCaller(f.p1.id, f.p1.orgA)]) {
      expect(await exportTier(caller)).toEqual([['Device', 'Hostname', 'Support Tier'], ['a-first', 'a-first', 'Bronze']]);
      // With no row, the header is the name every definition the caller can read agrees on. The read has no
      // tenant condition of its own, so only RLS keeps the other partner's name from making this the key.
      expect(await exportTier(caller, {}, [])).toEqual([['Device', 'Hostname', 'Support Tier']]);
    }

    const system = await systemCaller(f.p1.id);
    expect(await exportTier(system, {}, [])).toEqual([['Device', 'Hostname', 'tier']]);
    // Each row has its own partner's label; the partners name the field differently, so the header is the key.
    expect(await exportTier(system)).toEqual([['Device', 'Hostname', 'tier'], ['a-first', 'a-first', 'Bronze'], ['b-second', 'b-second', 'Gold']]);
    // One partner's rows only: that partner's name and label.
    expect(await exportTier(system, { orgIds: [f.p1.orgA] })).toEqual([['Device', 'Hostname', 'Support Tier'], ['a-first', 'a-first', 'Bronze']]);
    expect(await exportTier(system, { orgIds: [f.p2.orgC] })).toEqual([['Device', 'Hostname', 'Account Level'], ['b-second', 'b-second', 'Gold']]);
  });

  runDb("labels a custom column from the row's own organization's definition (#14305)", async () => {
    const f = await seedTwoPartners();
    const [a] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'a-org' }]);
    const [b] = await insertDevices([{ orgId: f.p1.orgB, siteId: f.p1.siteB1, hostname: 'b-org' }]);
    await insertChoice(f.p1.orgA, a!, await insertDropdown({ orgId: f.p1.orgA }, 'rack', 'Rack A', 'Top'), 'rack');
    await insertChoice(f.p1.orgB, b!, await insertDropdown({ orgId: f.p1.orgB }, 'rack', 'Rack B', 'Bottom'), 'rack');
    const body = { query: listQuery({ sort: { key: 'hostname', dir: 'asc' } }), columns: ['custom.rack'] };

    const asPartner = await (await partnerCaller(f.p1.id)).post(body, '/query/export');
    expect(asPartner.status).toBe(200);
    expect(parseCsv(await asPartner.text())).toEqual([['Device', 'Hostname', 'rack'], ['a-org', 'a-org', 'Top'], ['b-org', 'b-org', 'Bottom']]);
    const asOrg = await (await orgCaller(f.p1.id, f.p1.orgB)).post(body, '/query/export');
    expect(asOrg.status).toBe(200);
    expect(parseCsv(await asOrg.text())).toEqual([['Device', 'Hostname', 'Rack B'], ['b-org', 'b-org', 'Bottom']]);
  });

  runDb('rowIds outside the query scope are dropped, and a site-restricted user exports only the allowlist', async () => {
    const f = await seedTwoPartners();
    const [a1] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'in-site' }]);
    const [a2] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA2, hostname: 'other-site' }]);
    const [c1] = await insertDevices([{ orgId: f.p2.orgC, siteId: f.p2.siteC1, hostname: 'other-partner' }]);
    const siteUser = await orgCaller(f.p1.id, f.p1.orgA, [f.p1.siteA1]);

    const res = await siteUser.post({
      query: listQuery(),
      columns: ['hostname'],
      rowIds: [`agent:${a1}`, `agent:${a2}`, `agent:${c1}`, `agent:${randomUUID()}`],
    }, '/query/export');
    expect(res.status).toBe(200);
    expect(parseCsv(await res.text())).toEqual([['Device', 'Hostname'], ['in-site', 'in-site']]);

    const all = await siteUser.post({ query: listQuery(), columns: ['hostname'] }, '/query/export');
    expect(parseCsv(await all.text())).toEqual([['Device', 'Hostname'], ['in-site', 'in-site']]);
  });

  runDb("network and manual rows of another partner or outside the site allowlist are not exported", async () => {
    const f = await seedTwoPartners();
    await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'net-in' }]);
    await insertManualAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, name: 'manual-in' }]);
    await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA2, hostname: 'net-other-site' }]);
    await insertManualAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA2, name: 'manual-other-site' }]);
    await insertNetworkAssets([{ orgId: f.p2.orgC, siteId: f.p2.siteC1, hostname: 'net-other-partner' }]);
    await insertManualAssets([{ orgId: f.p2.orgC, siteId: f.p2.siteC1, name: 'manual-other-partner' }]);
    const body = { query: listQuery({ class: 'all', sort: { key: 'hostname', dir: 'asc' } }), columns: ['hostname'] };

    const siteUser = await orgCaller(f.p1.id, f.p1.orgA, [f.p1.siteA1]);
    expect(parseCsv(await (await siteUser.post(body, '/query/export')).text())).toEqual([['Device', 'Hostname'], ['manual-in', 'manual-in'], ['net-in', 'net-in']]);
    const partner = await partnerCaller(f.p1.id);
    expect(parseCsv(await (await partner.post(body, '/query/export')).text()).slice(1).map((row) => row[0]))
      .toEqual(['manual-in', 'manual-other-site', 'net-in', 'net-other-site']);
  });

  runDb('an organization outside the caller is 403 and a column that cannot be exported is 400', async () => {
    const f = await seedTwoPartners();
    const partner = await partnerCaller(f.p1.id);
    const denied = await partner.post({ query: listQuery({ scope: { orgIds: [f.p2.orgC] } }), columns: ['hostname'] }, '/query/export');
    expect(denied.status).toBe(403);
    const refused = await partner.post({ query: listQuery(), columns: ['hostname', 'diskUsage'] }, '/query/export');
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ code: 'INVALID_LIST_QUERY', details: { path: ['columns', 1] } });
  });

  runDb('10,001 matching rows is 422 EXPORT_TOO_LARGE with no CSV, and 10,000 exports', async () => {
    const f = await seedTwoPartners();
    const rows = Array.from({ length: 10_000 }, () => ({ orgId: f.p1.orgA, siteId: f.p1.siteA1 }));
    for (let i = 0; i < rows.length; i += 2000) await insertDevices(rows.slice(i, i + 2000));
    // Freshly bulk-inserted rows have no planner statistics until autovacuum
    // runs (it does in production). Without this the export's read is planned
    // against an "empty" devices table, and its time varies from 0.8 s to 9.4 s
    // locally: inside the 10 s statement budget on a fast machine, a 503 on a
    // slow CI runner.
    await getTestDb().execute(sql`ANALYZE devices`);
    const partner = await partnerCaller(f.p1.id);
    const body = { query: listQuery(), columns: ['hostname', 'organization', 'lastSeen'] };

    const ok = await partner.post(body, '/query/export');
    expect(ok.status).toBe(200);
    expect((await ok.text()).split('\n')).toHaveLength(10_001);

    await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const tooLarge = await partner.post(body, '/query/export');
    expect(tooLarge.status).toBe(422);
    expect(tooLarge.headers.get('content-type')).toMatch(/json/);
    expect(await tooLarge.json()).toMatchObject({ code: 'EXPORT_TOO_LARGE' });
  }, 120_000);
});

describe('POST /devices/query/export: a projection in the query (W4a)', () => {
  runDb('the projection filters and orders the file; only the declared columns are written', async () => {
    const f = await seedTwoPartners();
    const [ten, two] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'ex-ten' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'ex-two' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'ex-none' },
    ]);
    await getTestDb().insert(softwareInventory).values([
      { deviceId: ten!, orgId: f.p1.orgA, name: 'App', version: '10.0' },
      { deviceId: two!, orgId: f.p1.orgA, name: 'App', version: '2.0' },
    ]);
    await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'ex-net' }]);
    const partner = await partnerCaller(f.p1.id);
    const include = [{ name: 'software', args: { name: 'App' } }];

    const filtered = await partner.post({
      query: listQuery({
        class: 'all', include,
        filter: { operator: 'AND', conditions: [{ field: 'software.app.installed', operator: 'equals', value: true }] },
        sort: { key: 'software.app.version', dir: 'asc' },
      }),
      columns: ['hostname', 'class'],
    }, '/query/export');
    expect(filtered.status).toBe(200);
    expect(parseCsv(await filtered.text())).toEqual([['Device', 'Hostname', 'Class'], ['ex-two', 'ex-two', 'Agent'], ['ex-ten', 'ex-ten', 'Agent']]);

    // Unfiltered, sorted by the projection: the asset and the agent without the app are last.
    const sorted = await partner.post({
      query: listQuery({ class: 'all', include, sort: { key: 'software.app.version', dir: 'desc' } }),
      columns: ['hostname'],
    }, '/query/export');
    const [header, ...rows] = parseCsv(await sorted.text());
    expect(header).toEqual(['Device', 'Hostname']);
    expect(rows.slice(0, 2)).toEqual([['ex-ten', 'ex-ten'], ['ex-two', 'ex-two']]);
    expect(new Set(rows.slice(2).map((row) => row[0]))).toEqual(new Set(['ex-none', 'ex-net']));
  });
});
