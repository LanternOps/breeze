/**
 * Natural name order of `POST /devices/query` (feature #13852 W1c, #13890)
 * against real Postgres as `breeze_app`.
 *
 * The old browser list compares every text column with
 * `new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })`
 * (`apps/web/src/components/devices/DeviceList.tsx` nameCollator and
 * `mergedListFilter.ts` sortByDisplayName): digit runs by value, case and
 * accents folded, blanks last, then the id. The server orders text keys under
 * the `public.natural_sort` ICU collation. Where a test sorts names, it
 * compares the server's order with that comparator on one fixture; the others
 * pin small hand-written orders, run every sort key once, check the
 * collation's definition, and check that search is unaffected.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { DEVICE_LIST_SORT_KEYS } from '@breeze/shared';
import { getTestDb } from './setup';
import { customFieldDefinitions, deviceCustomFieldValues } from '../../db/schema';
import { createOrganization, createPartner, createSite } from './db-utils';
import {
  idsOf, insertDevices, insertManualAssets, insertNetworkAssets, listQuery, partnerCaller, rowsOf, type Caller,
} from './deviceListQuery.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);

/**
 * The old list's comparator with its options exactly as `DeviceList.tsx` and
 * `mergedListFilter.ts` construct it. The browser passes `undefined`, the
 * user's locale; the test pins `en` (no collation tailoring, so the Unicode
 * root order the server uses) so it does not depend on the machine's locale.
 * A browser in a locale with its own tailoring (Swedish `ä` after `z`) ordered
 * a few letters differently; the server has one order for everyone.
 */
const browserCollator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

/** The old list's default order: `(displayName || hostname || '').trim()`, blanks last, then id. */
function browserNaturalOrder<T extends { id: string; name: string }>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => {
    const an = a.name.trim();
    const bn = b.name.trim();
    const aBlank = an === '';
    const bBlank = bn === '';
    const cmp = aBlank || bBlank ? (aBlank === bBlank ? 0 : aBlank ? 1 : -1) : browserCollator.compare(an, bn);
    return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
  });
}

/**
 * At least 200 names: digit runs (one, two and many digits, several runs per
 * name, a 20-digit run), leading zeros, mixed case, accents, names that differ
 * only in case, accent or leading zeros, punctuation, other scripts, padding,
 * and blank names.
 */
function fixtureNames(): string[] {
  const names: string[] = [];
  for (let n = 1; n <= 70; n += 1) names.push(`host-${n}`);
  for (const n of [1, 2, 9, 10, 11, 99, 100, 101]) names.push(`HOST-${n}`, `Host-0${n}`, `host-00${n}`);
  for (const n of [1, 2, 3, 10, 20, 100]) names.push(`srv${n}`, `SRV${n}a`, `srv-${n}-b`);
  for (const [a, b] of [[1, 1], [1, 2], [1, 10], [2, 1], [10, 1], [10, 10], [9, 100]]) {
    names.push(`rack${a}-unit${b}`, `Rack ${a} Unit ${b}`);
  }
  names.push(
    'pc12345678901234567890', 'pc12345678901234567889', 'pc9', 'build-000123', 'build-123', 'build-0124',
    'alpha', 'Alpha', 'ALPHA', 'alpha2', 'Alpha10', 'alpha-beta', 'alphabet',
    'café', 'cafe', 'Café-2', 'CAFE-10', 'résumé', 'resume', 'Zoë', 'zoe', 'Ångström', 'angstrom', 'naïve', 'naive-3',
    'São Paulo-1', 'Sao Paulo-10', 'Łódź', 'lodz-2', 'Ørsted', 'Straße', 'strasse-1', 'Éclair', 'eclair-01',
    'host_1', 'host.1', 'host 1', 'host1', 'host-1a', 'host-1b', 'host-1-1', 'host-1-10', 'host-1-2',
    'web01', 'web1', 'web001', 'Web2', 'web10', 'WEB20',
    'dc-east-2', 'dc-east-10', 'dc-West-1', 'DC-west-01', 'printer', 'Printer', 'PRINTER-3',
    'сервер-2', 'сервер-10', 'Сервер-1', 'σέρβερ-1', 'サーバー2', '服务器-10', '服务器-2',
    '1', '2', '10', '01', '0', '007', 'a', 'B', 'z', 'Z',
    'x-9.9', 'x-9.10', 'x-10.1', 'v1.2.10', 'v1.2.9', 'v1.10.0',
    ' padded-2', 'padded-10 ', '  padded-1  ',
  );
  return names;
}

interface Seeded { caller: Caller; orgId: string; siteId: string }

async function seedOrg(name?: string): Promise<Seeded & { partnerId: string }> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id, ...(name ? { name } : {}) });
  const site = await createSite({ orgId: org.id });
  return { partnerId: partner.id, orgId: org.id, siteId: site!.id, caller: await partnerCaller(partner.id) };
}

/** Every page of one query, in order. */
async function allIds(caller: Caller, query: Record<string, unknown>, pageSize: number): Promise<string[]> {
  const ids: string[] = [];
  for (let page = 1; ; page += 1) {
    const { ids: pageIds, total } = await idsOf(await caller.post(listQuery({ ...query, page, pageSize })));
    ids.push(...pageIds);
    if (ids.length >= (total ?? 0) || pageIds.length === 0) break;
  }
  return ids;
}

describe('POST /devices/query: natural name order', () => {
  runDb('the default order equals the old browser comparator on 200+ names, blanks last', async () => {
    const { caller, orgId, siteId } = await seedOrg();
    const names = fixtureNames();
    expect(names.length).toBeGreaterThanOrEqual(200);

    // Each name appears as a hostname with no display name, as a display name
    // over an unrelated hostname, or as a hostname under an empty display name.
    const rows = names.map((name, i) => {
      const id = randomUUID();
      const shape = i % 3;
      return shape === 0
        ? { id, name, row: { id, orgId, siteId, hostname: name, displayName: null } }
        : shape === 1
          ? { id, name, row: { id, orgId, siteId, hostname: `zz-other-${i}`, displayName: name } }
          : { id, name, row: { id, orgId, siteId, hostname: name, displayName: '' } };
    });
    // Blank names: an empty or whitespace hostname with no display name, and a
    // display name of spaces only (the browser does not fall back to the
    // hostname for it: `'   ' || hostname` is `'   '`, trimmed to blank).
    for (const hostname of ['', ' ', '\t', '\u00a0']) {
      const id = randomUUID();
      rows.push({ id, name: hostname, row: { id, orgId, siteId, hostname, displayName: null } });
    }
    {
      const id = randomUUID();
      rows.push({ id, name: '   ', row: { id, orgId, siteId, hostname: 'host-1', displayName: '   ' } });
    }
    // Padding the browser trims: tab and no-break space.
    for (const name of ['\thost-7', 'host-8\u00a0']) {
      const id = randomUUID();
      rows.push({ id, name, row: { id, orgId, siteId, hostname: name, displayName: null } });
    }
    await insertDevices(rows.map((r) => r.row));

    const expected = browserNaturalOrder(rows).map((r) => r.id);
    const actual = await allIds(caller, {}, 200);
    // Compare names, not ids, first: a mismatch reads as the names out of place.
    const nameOf = new Map<string, string>(rows.map((r) => [r.id, r.name]));
    expect(actual.map((id) => nameOf.get(id))).toEqual(expected.map((id) => nameOf.get(id)));
    expect(actual).toEqual(expected);
    // The sorted hostname key is the same order.
    expect(await allIds(caller, { sort: { key: 'hostname', dir: 'asc' } }, 200)).toEqual(expected);
  });

  runDb('descending reverses the natural order, keeps blanks last and breaks ties by id descending', async () => {
    const { caller, orgId, siteId } = await seedOrg();
    const named = ['host-2', 'Host-2', 'host-02', 'host-10', 'café-1', 'cafe-1', 'host-1'];
    const rows = [...named, ''].map((name) => ({ id: randomUUID(), name }));
    await insertDevices(rows.map((r) => ({ id: r.id, orgId, siteId, hostname: r.name })));

    const actual = await allIds(caller, { sort: { key: 'hostname', dir: 'desc' } }, 200);
    const expected = [...rows].sort((a, b) => {
      if ((a.name === '') !== (b.name === '')) return a.name === '' ? 1 : -1;
      return browserCollator.compare(b.name, a.name) || b.id.localeCompare(a.id);
    }).map((r) => r.id);
    expect(actual).toEqual(expected);
    const nameOf = new Map<string, string>(rows.map((r) => [r.id, r.name]));
    expect(actual.map((id) => nameOf.get(id)).slice(0, 1)).toEqual(['host-10']);
    expect(nameOf.get(actual.at(-1)!)).toBe('');
  });

  runDb('a page boundary inside a digit run keeps every device exactly once, in order', async () => {
    const { caller, orgId, siteId } = await seedOrg();
    // 60 devices in one run (host-1 … host-60) with case and leading-zero twins,
    // so pages of 25 cut through runs and through groups of equal names.
    const rows = Array.from({ length: 60 }, (_, i) => ({ id: randomUUID(), name: `host-${i + 1}` }));
    for (const n of [24, 25, 26, 50]) {
      rows.push({ id: randomUUID(), name: `HOST-${n}` }, { id: randomUUID(), name: `host-0${n}` });
    }
    await insertDevices(rows.map((r) => ({ id: r.id, orgId, siteId, hostname: r.name })));

    const expected = browserNaturalOrder(rows).map((r) => r.id);
    const paged = await allIds(caller, {}, 25);
    expect(new Set(paged).size).toBe(rows.length);
    expect(paged).toEqual(expected);
    // Descending pages are the exact reverse: equal names fall to id descending.
    expect(await allIds(caller, { sort: { key: 'hostname', dir: 'desc' } }, 25)).toEqual([...expected].reverse());

    // Page 1 ends inside the host-24 group and page 2 starts in it.
    const nameOf = new Map<string, string>(rows.map((r) => [r.id, r.name.toLowerCase().replace(/-0+/, '-')]));
    expect(nameOf.get(paged[24]!)).toBe(nameOf.get(paged[25]!));
  });

  runDb("class 'all' orders agent, network and manual names in one natural order, then class and id", async () => {
    const { caller, orgId, siteId } = await seedOrg();
    const agent = await insertDevices([
      { orgId, siteId, hostname: 'asset-2' },
      { orgId, siteId, hostname: 'asset-10' },
      { orgId, siteId, hostname: 'x', displayName: 'Asset-3' },
    ]);
    // A network row's name is its label, else hostname, URL, IP.
    const network = await insertNetworkAssets([
      { orgId, siteId, hostname: 'asset-1' },
      { orgId, siteId, hostname: 'zz', label: 'ASSET-20' },
      { orgId, siteId, hostname: 'Asset-2' },
    ]);
    const manual = await insertManualAssets([
      { orgId, siteId, name: 'asset-9' },
      { orgId, siteId, name: 'asset-02' },
      { orgId, siteId, name: 'Àsset-100' },
    ]);
    // A manual asset whose name is only whitespace is blank: last in both directions.
    const [blankManual] = await insertManualAssets([{ orgId, siteId, name: ' \t ' }]);
    const rows = [
      ...['asset-2', 'asset-10', 'Asset-3'].map((name, i) => ({ id: `agent:${agent[i]}`, cls: 'agent', name })),
      ...['asset-1', 'ASSET-20', 'Asset-2'].map((name, i) => ({ id: `network:${network[i]}`, cls: 'network', name })),
      ...['asset-9', 'asset-02', 'Àsset-100'].map((name, i) => ({ id: `manual:${manual[i]}`, cls: 'manual', name })),
    ];
    const blank = `manual:${blankManual}`;
    // The union's tie-break: class (agent, manual, network), then id.
    const expected = [...[...rows].sort((a, b) => browserCollator.compare(a.name, b.name)
      || a.cls.localeCompare(b.cls) || a.id.localeCompare(b.id)).map((r) => r.id), blank];

    const { rowIds } = await rowsOf(await caller.post(listQuery({ class: 'all' })));
    expect(rowIds).toEqual(expected);
    const nameOf = new Map<string, string>(rows.map((r) => [r.id, r.name]));
    // Equal names (asset-2, asset-02, Asset-2) sit together; digit runs order by value.
    const lowered = rowIds.slice(0, -1).map((id) => nameOf.get(id)!.toLowerCase().replace('à', 'a').replace(/-0+/, '-'));
    expect(lowered).toEqual(['asset-1', 'asset-2', 'asset-2', 'asset-2', 'asset-3', 'asset-9', 'asset-10', 'asset-20', 'asset-100']);

    // Paging the union through the equal names keeps each row once.
    const paged: string[] = [];
    for (const page of [1, 2]) {
      const { rowIds: pageIds } = await rowsOf(await caller.post(listQuery({ class: 'all', page, pageSize: 10 })));
      paged.push(...pageIds);
    }
    expect(paged).toEqual(expected);

    // Descending: names reversed, ties by class then id descending.
    const { rowIds: desc } = await rowsOf(await caller.post(listQuery({ class: 'all', sort: { key: 'hostname', dir: 'desc' } })));
    expect(desc).toEqual([...[...rows].sort((a, b) => browserCollator.compare(b.name, a.name)
      || b.cls.localeCompare(a.cls) || b.id.localeCompare(a.id)).map((r) => r.id), blank]);

    // The manual list alone: same natural order, the blank name last.
    const { rowIds: manualOnly } = await rowsOf(await caller.post(listQuery({ class: 'manual', sort: { key: 'hostname', dir: 'asc' } })));
    expect(manualOnly).toEqual([`manual:${manual[1]}`, `manual:${manual[0]}`, `manual:${manual[2]}`, blank]);
  });

  runDb('network and manual text keys order naturally', async () => {
    const { caller, orgId, siteId } = await seedOrg();
    const network = await insertNetworkAssets([
      { orgId, siteId, tags: ['Floor 10'] },
      { orgId, siteId, tags: ['floor 9'] },
      { orgId, siteId, tags: ['FLOOR 1'] },
    ]);
    const manual = await insertManualAssets([
      { orgId, siteId, serialNumber: 'SN-100', location: 'Room 2' },
      { orgId, siteId, serialNumber: 'sn-20', location: 'room 10' },
      { orgId, siteId, serialNumber: 'Sn-3', location: 'ROOM 1' },
    ]);
    const net = (i: number) => `network:${network[i]}`;
    const man = (i: number) => `manual:${manual[i]}`;
    expect((await rowsOf(await caller.post(listQuery({ class: 'network', sort: { key: 'tags', dir: 'asc' } })))).rowIds)
      .toEqual([net(2), net(1), net(0)]);
    expect((await rowsOf(await caller.post(listQuery({ class: 'manual', sort: { key: 'serial', dir: 'asc' } })))).rowIds)
      .toEqual([man(2), man(1), man(0)]);
    expect((await rowsOf(await caller.post(listQuery({ class: 'manual', sort: { key: 'location', dir: 'desc' } })))).rowIds)
      .toEqual([man(1), man(0), man(2)]);
  });

  runDb('every sort key of every class runs on Postgres in both directions', async () => {
    // Collations fail at run time (a non-text value, a clash between union
    // branches), which rendered SQL cannot show: run each key once.
    const { caller, orgId, siteId } = await seedOrg();
    await insertDevices([{ orgId, siteId, hostname: 'host-2', tags: ['a'] }, { orgId, siteId, hostname: 'host-10' }]);
    await insertNetworkAssets([{ orgId, siteId, hostname: 'net-2', tags: ['b'] }]);
    await insertManualAssets([{ orgId, siteId, name: 'manual-2', serialNumber: 'S-1', assetTag: 'T-1', location: 'L-1' }]);
    let accepted = 0;
    for (const cls of ['agent', 'network', 'manual', 'all'] as const) {
      for (const key of DEVICE_LIST_SORT_KEYS) {
        for (const dir of ['asc', 'desc'] as const) {
          const res = await caller.post(listQuery({ class: cls, sort: { key, dir } }));
          // 400 is a key the class does not have (INVALID_LIST_QUERY); anything else is a failure.
          if (res.status === 400) {
            expect((await res.json() as { code?: string }).code, `${cls} ${key} ${dir}`).toBe('INVALID_LIST_QUERY');
            continue;
          }
          expect(res.status, `${cls} ${key} ${dir}: ${res.status === 200 ? '' : await res.text()}`).toBe(200);
          accepted += 1;
        }
      }
    }
    // Every agent key, the network and manual keys, and the union's common keys.
    expect(accepted).toBeGreaterThan(DEVICE_LIST_SORT_KEYS.length * 2);
  });

  runDb('the natural_sort collation is ICU und-u-kn-ks-level1 and nondeterministic', async () => {
    const [row] = await getTestDb().execute(sql`
      SELECT c.collprovider::text AS provider, c.collisdeterministic AS deterministic,
             coalesce(to_jsonb(c)->>'colllocale', to_jsonb(c)->>'colliculocale') AS locale
        FROM pg_collation c JOIN pg_namespace n ON n.oid = c.collnamespace
       WHERE n.nspname = 'public' AND c.collname = 'natural_sort'`) as unknown as Array<Record<string, unknown>>;
    expect(row).toEqual({ provider: 'i', deterministic: false, locale: 'und-u-kn-ks-level1' });
  });

  runDb('organization, site and other text keys order naturally too', async () => {
    const partner = await createPartner();
    const orgs = await Promise.all(['Org 10', 'org 2', 'ORG 1'].map((name) => createOrganization({ partnerId: partner.id, name })));
    const sitesByOrg = await Promise.all(orgs.map((org, i) => createSite({ orgId: org.id, name: ['Site 2', 'site 10', 'Site 1'][i] })));
    const caller = await partnerCaller(partner.id);
    const ids = await insertDevices(orgs.map((org, i) => ({
      orgId: org.id,
      siteId: sitesByOrg[i]!.id,
      hostname: `h-${i}`,
      lastSeenIp: ['10.0.0.10', '10.0.0.9', '9.1.1.1'][i],
      lastUser: ['User10', 'user9', 'USER100'][i],
    })));
    const [org10, org2, org1] = ids;

    expect(await allIds(caller, { sort: { key: 'organization', dir: 'asc' } }, 200)).toEqual([org1, org2, org10]);
    expect(await allIds(caller, { sort: { key: 'site', dir: 'asc' } }, 200)).toEqual([org1, org10, org2]);
    expect(await allIds(caller, { sort: { key: 'wanIp', dir: 'asc' } }, 200)).toEqual([org1, org2, org10]);
    expect(await allIds(caller, { sort: { key: 'lastUser', dir: 'asc' } }, 200)).toEqual([org2, org10, org1]);
  });

  runDb("a custom field's text value orders naturally", async () => {
    const { caller, orgId, siteId } = await seedOrg();
    const fieldKey = `rack_${randomUUID().slice(0, 6).replace(/-/g, '')}`;
    const [definition] = await getTestDb().insert(customFieldDefinitions)
      .values({ orgId, fieldKey, name: `Field ${fieldKey}`, type: 'text' }).returning();
    const values = ['Rack 10', 'rack 2', 'RACK 1', 'Rack 02'];
    const ids = await insertDevices(values.map(() => ({ orgId, siteId })));
    const noValue = (await insertDevices([{ orgId, siteId }]))[0]!;
    await getTestDb().insert(deviceCustomFieldValues).values(values.map((valueText, i) => ({
      orgId, deviceId: ids[i]!, definitionId: definition!.id, fieldKey, valueText, source: 'manual' as const,
    })));
    const [rack10, rack2, rack1, rack02] = ids;
    const twos = [rack2!, rack02!].sort();
    expect(await allIds(caller, { sort: { key: `custom.${fieldKey}`, dir: 'asc' } }, 200)).toEqual([rack1, ...twos, rack10, noValue]);
    expect(await allIds(caller, { sort: { key: `custom.${fieldKey}`, dir: 'desc' } }, 200))
      .toEqual([rack10, ...[...twos].reverse(), rack1, noValue]);
  });

  runDb('the CSV export writes rows in the same natural order', async () => {
    const { caller, orgId, siteId } = await seedOrg();
    await insertDevices(['host-10', 'Host-9', 'host-1', 'HOST-100'].map((hostname) => ({ orgId, siteId, hostname })));
    const res = await caller.post({ query: listQuery(), columns: ['hostname'] }, '/query/export');
    expect(res.status).toBe(200);
    const [, ...lines] = (await res.text()).trim().split('\n');
    expect(lines.map((line) => line.split(',')[0]!.replace(/^"|"$/g, ''))).toEqual(['host-1', 'Host-9', 'host-10', 'HOST-100']);
  });

  runDb('search on a name still matches case-insensitively (the collation is never applied to the search)', async () => {
    const { caller, orgId, siteId } = await seedOrg();
    const [hit] = await insertDevices([
      { orgId, siteId, hostname: 'Web-Server-10' },
      { orgId, siteId, hostname: 'db-1' },
    ]);
    expect((await idsOf(await caller.post(listQuery({ search: 'server-1' })))).ids).toEqual([hit]);
    expect((await idsOf(await caller.post(listQuery({
      filter: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'SERVER' }] },
    })))).ids).toEqual([hit]);
  });
});
