/**
 * The ten OneDrive facts on every device list (#15690), against real Postgres
 * as `breeze_app`, through the real auth middleware and request RLS context:
 *
 *  - a list finds the same devices with a fact whether or not it includes the
 *    `onedrive` projection, for every field and every operator, and so does the
 *    rule of a group; an operator the shared definition does not give a field
 *    is refused on both;
 *  - "not reported", "unknown" and 0 stay three answers, in filters, counts and
 *    the export;
 *  - with every class listed, each value and the share of protected folders
 *    order the rows, network and manual devices last both ways;
 *  - the caller decides the devices as for any other filter: rows, counts,
 *    export, "all matching" and the assistant's group tool.
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts src/__tests__/integration/deviceListOneDriveFacts.integration.test.ts
 */
import './setup';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { DEVICE_FACTS, DEVICE_LIST_PROJECTION_SORT_KEYS, type DeviceListOneDriveProjection, type FilterConditionGroup } from '@breeze/shared';

// The assistant's group tool takes a fact only once groups are open to facts.
const groups = vi.hoisted(() => ({ open: false }));
vi.mock('../../services/deviceFacts/open', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/deviceFacts/open')>()),
  get DEVICE_FACTS_GROUP_USE() { return groups.open; },
}));

import { withDbAccessContext, type DbAccessContext } from '../../db';
import { apiKeys, onedriveDeviceState } from '../../db/schema';
import { evaluateFilterInOrgs } from '../../services/filterEngine';
import { createSite } from './db-utils';
import { orgActor, partnerActor, READ, type Actor } from './deviceGroupReview.fixtures';
import { runTool, setup, toolAuth, unique } from './deviceGroupSaveFixtures';
import {
  app, insertDevices, insertManualAssets, insertNetworkAssets, listQuery, seedTwoPartners, type TwoPartners,
} from './deviceListQuery.fixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const FIELDS = DEVICE_FACTS.onedrive.fields;
const DAY = 24 * 3600_000;

type Value = DeviceListOneDriveProjection;
type Condition = { field: string; operator: string; value?: unknown };
const where = (...conditions: Condition[]) => ({ operator: 'AND', conditions });
const include = [{ name: 'onedrive' }];

interface State {
  signedIn?: boolean; filesOnDemandOn?: boolean; daysAgo?: number; orgId?: string;
  /** `null`: the agent sent more than the heartbeat stores, so the value is unknown. */
  kfm?: Record<string, string> | null; mounted?: string[] | null; entitled?: string[] | null; drift?: object[] | null;
}

async function report(deviceId: string, orgId: string, state: State): Promise<void> {
  const stored = (value: unknown, empty: unknown) => (value === null ? sql`'null'::jsonb` : value ?? empty) as never;
  await getTestDb().insert(onedriveDeviceState).values({
    deviceId, orgId: state.orgId ?? orgId, signedIn: state.signedIn ?? false, filesOnDemandOn: state.filesOnDemandOn ?? false,
    kfmFolderStates: stored(state.kfm, {}), mountedLibraries: stored(state.mounted, []),
    entitledLibraries: stored(state.entitled, []), driftEntries: stored(state.drift, []),
    lastReportedAt: new Date(Date.now() - (state.daysAgo ?? 0) * DAY - 3600_000),
  });
}

const FULL: State = {
  signedIn: true, filesOnDemandOn: true, kfm: { Desktop: 'redirected', Documents: 'redirected', Pictures: 'redirected' },
  mounted: ['a'], entitled: ['a', 'b'], drift: [{ reason: 'x' }], daysAgo: 1,
};
/** Devices of organization A, each named for what it reported. */
const STATES: Record<string, State | null> = {
  full: FULL,
  gap: { signedIn: true, kfm: { Desktop: 'redirected', Documents: 'notRedirected', Pictures: 'notRedirected' }, mounted: ['a', 'b', 'c'], entitled: ['a'], drift: [{}, {}], daysAgo: 10 },
  half: { filesOnDemandOn: true, kfm: { Desktop: 'redirected', Documents: 'notRedirected' }, mounted: ['a'], entitled: ['a', 'b', 'c'], drift: [], daysAgo: 3 },
  // A state with nothing in it: every count 0, nothing protected.
  zero: { daysAgo: 20 },
  // Reported, with every map and list stored as unknown.
  unknown: { signedIn: true, filesOnDemandOn: true, kfm: null, mounted: null, entitled: null, drift: null, daysAgo: 2 },
  silent: null,
  // Moved here since its last report: that state is another organization's.
  moved: FULL,
};

async function seedFleet(f: TwoPartners): Promise<Record<string, string>> {
  const names = Object.keys(STATES);
  const ids = await insertDevices(names.map((hostname) => ({ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname })));
  for (const [i, name] of names.entries()) {
    const state = STATES[name];
    if (state) await report(ids[i]!, f.p1.orgA, name === 'moved' ? { ...state, orgId: f.p1.orgB } : state);
  }
  return Object.fromEntries(names.map((name, i) => [name, ids[i]!]));
}

const send = async (headers: Record<string, string>, body: unknown, path = '/query') => app.request(`/devices${path}`, {
  method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
const post = (actor: Actor, body: unknown, path?: string) => send({ Authorization: `Bearer ${actor.token}` }, body, path);
async function ok<T>(res: Response): Promise<T> {
  const text = await res.text();
  expect(res.status, text).toBe(200);
  return JSON.parse(text) as T;
}
interface Page { data: Array<{ id: string; rowId: string; projections?: { onedrive?: Value } }>; pagination: { total: number } }
const list = async (actor: Actor, body: Record<string, unknown>) => ok<Page>(await post(actor, listQuery(body)));
const counts = async (actor: Actor, filters: Record<string, unknown>, query: Record<string, unknown> = {}) =>
  (await ok<{ counts: Record<string, number> }>(await post(actor, {
    query: listQuery(query), counts: Object.entries(filters).map(([key, filter]) => ({ key, filter })),
  }, '/query/counts'))).counts;
const parseCsv = (text: string) => text.replace(/^\uFEFF/, '').trim().split(/\r?\n/).map((line) =>
  [...line.matchAll(/"((?:[^"]|"")*)"/g)].map((cell) => cell[1]!.replaceAll('""', '"')));

const partnerContext = (f: TwoPartners): DbAccessContext => ({
  scope: 'partner', orgId: null, accessibleOrgIds: [f.p1.orgA, f.p1.orgB], accessiblePartnerIds: [f.p1.id], currentPartnerId: f.p1.id, userId: null,
});

/** What each operator means on a device's shown value: the contract, written without the SQL. */
function matches(value: Value, { field, operator, value: wanted }: Condition): boolean {
  const name = field.slice('onedrive.'.length) as keyof Value;
  const v = value[name];
  const known = v !== null;
  const n = v as number;
  const time = known && name === 'lastReportedAt' ? Date.parse(v as string) : Number.NaN;
  const amount = (wanted as { amount?: number } | undefined)?.amount ?? 0;
  switch (operator) {
    case 'equals': return known && v === wanted;
    // "Is not" on a yes/no holds for a report without the value; on a number it does not.
    case 'notEquals': return value.reported && typeof wanted === 'boolean' ? v !== wanted : known && v !== wanted;
    case 'greaterThan': return known && n > (wanted as number);
    case 'greaterThanOrEquals': return known && n >= (wanted as number);
    case 'lessThan': return known && n < (wanted as number);
    case 'lessThanOrEquals': return known && n <= (wanted as number);
    case 'before': return time < Date.parse(wanted as string);
    case 'after': return time > Date.parse(wanted as string);
    case 'withinLast': return time >= Date.now() - amount * DAY;
    case 'notWithinLast': return time < Date.now() - amount * DAY;
    // "Is unknown" is asked of a report; a time is blank only without one.
    case 'isNull': return name === 'lastReportedAt' ? !value.reported : value.reported && !known;
    case 'isNotNull': return known;
    default: throw new Error(operator);
  }
}

const VALUES: Record<string, unknown[]> = { boolean: [true, false], number: [0, 1, 3] };
function valuesFor(type: string, operator: string): unknown[] {
  if (operator === 'isNull' || operator === 'isNotNull') return [undefined];
  if (operator === 'withinLast' || operator === 'notWithinLast') return [{ amount: 5, unit: 'days' }];
  if (type === 'datetime') return [new Date(Date.now() - 5 * DAY).toISOString()];
  return VALUES[type]!;
}
const EVERY_CONDITION: Condition[] = FIELDS.flatMap((field) => field.operators.flatMap((operator) =>
  valuesFor(field.type, operator).map((value) => ({ field: field.key, operator, ...(value === undefined ? {} : { value }) }))));

describe('the OneDrive facts on every device list', () => {
  runDb('each field finds the same devices with and without the projection', async () => {
    const f = await seedTwoPartners();
    const fleet = await seedFleet(f);
    const actor = await partnerActor(f.p1.id);
    const shown = (await list(actor, { include })).data;
    expect(shown).toHaveLength(Object.keys(STATES).length);
    const nameOf = Object.fromEntries(Object.entries(fleet).map(([name, id]) => [id, name]));
    const names = (rows: Array<{ id: string }> | string[]) => rows.map((row) => nameOf[typeof row === 'string' ? row : row.id]).sort();

    expect(new Set(EVERY_CONDITION.map(({ field }) => field)).size).toBe(10);
    let some = 0;
    for (const condition of EVERY_CONDITION) {
      const label = JSON.stringify(condition);
      const expected = names(shown.filter((row) => matches(row.projections!.onedrive!, condition)));
      if (expected.length > 0 && expected.length < shown.length) some++;
      const filter = where(condition);
      const [bare, withProjection, counted] = [await list(actor, { filter }), await list(actor, { filter, include }), await counts(actor, { n: filter })];
      expect(names(bare.data), label).toEqual(expected);
      expect(names(withProjection.data), `${label} with the projection`).toEqual(expected);
      expect([bare.pagination.total, withProjection.pagination.total, counted.n], label).toEqual([expected.length, expected.length, expected.length]);
      const rule = await withDbAccessContext(partnerContext(f), () => evaluateFilterInOrgs(filter as unknown as FilterConditionGroup, { orgIds: [f.p1.orgA] }));
      expect(names([...rule.deviceIds]), `${label} as a rule`).toEqual(expected);
      expect(bare.data.every((row) => row.projections === undefined || !('onedrive' in row.projections)), label).toBe(true);
    }
    // The comparison bites: most conditions split the fleet.
    expect(some).toBeGreaterThan(EVERY_CONDITION.length * 0.7);
  }, 120_000);

  runDb('takes the operators of the shared definition and refuses every other, with and without the projection', async () => {
    const f = await seedTwoPartners();
    await seedFleet(f);
    const actor = await partnerActor(f.p1.id);
    const all = [
      'equals', 'notEquals', 'greaterThan', 'greaterThanOrEquals', 'lessThan', 'lessThanOrEquals', 'contains', 'notContains', 'startsWith',
      'endsWith', 'matches', 'in', 'notIn', 'hasAny', 'hasAll', 'isEmpty', 'isNotEmpty', 'isNull', 'isNotNull', 'before', 'after', 'between',
      'withinLast', 'notWithinLast',
    ];
    const known = new Set(FIELDS.flatMap(({ operators }) => operators as readonly string[]));
    expect([...known].filter((operator) => !all.includes(operator))).toEqual([]);
    for (const field of FIELDS) {
      const taken: Record<string, string[]> = { bare: [], projection: [] };
      for (const operator of all) {
        const value = field.type === 'datetime' && operator.endsWith('ithinLast') ? { amount: 5, unit: 'days' }
          : field.type === 'datetime' ? '2026-12-01' : VALUES[field.type]![0];
        const filter = where({ field: field.key, operator, value });
        for (const [kind, body] of [['bare', { filter }], ['projection', { filter, include }]] as const) {
          const { status } = await post(actor, listQuery({ ...body, pageSize: 25 }));
          expect([200, 400], `${field.key} ${operator} ${kind}`).toContain(status);
          if (status === 200) taken[kind]!.push(operator);
        }
      }
      const expected = [...field.operators].sort();
      expect({ field: field.key, bare: taken.bare!.sort(), projection: taken.projection!.sort() }).toEqual({ field: field.key, bare: expected, projection: expected });
    }
  }, 120_000);

  runDb('each field tells not reported, unknown and zero apart', async () => {
    const f = await seedTwoPartners();
    const fleet = await seedFleet(f);
    const actor = await partnerActor(f.p1.id);
    const three = ['silent', 'unknown', 'zero'];
    const foundBy = async (condition: Condition) => {
      const { data } = await list(actor, { filter: where(condition) });
      return three.filter((name) => data.some((row) => row.id === fleet[name]));
    };
    for (const name of ['kfmFolders', 'kfmRedirected', 'mountedCount', 'entitledCount', 'driftCount']) {
      const field = `onedrive.${name}`;
      expect(await foundBy({ field, operator: 'isNull' }), name).toEqual(['unknown']);
      expect(await foundBy({ field, operator: 'equals', value: 0 }), name).toEqual(['zero']);
      expect(await foundBy({ field, operator: 'isNotNull' }), name).toEqual(['zero']);
      expect(await foundBy({ field, operator: 'notEquals', value: 7 }), name).toEqual(['zero']);
      expect(await foundBy({ field, operator: 'lessThan', value: 7 }), name).toEqual(['zero']);
    }
    const kfm = 'onedrive.kfmProtected';
    expect(await foundBy({ field: kfm, operator: 'isNull' })).toEqual(['unknown']);
    expect(await foundBy({ field: kfm, operator: 'equals', value: false })).toEqual(['zero']);
    expect(await foundBy({ field: kfm, operator: 'notEquals', value: true })).toEqual(['unknown', 'zero']);
    expect(await foundBy({ field: kfm, operator: 'notEquals', value: false })).toEqual(['unknown']);
    for (const name of ['signedIn', 'filesOnDemandOn']) {
      expect(await foundBy({ field: `onedrive.${name}`, operator: 'equals', value: false }), name).toEqual(['zero']);
      expect(await foundBy({ field: `onedrive.${name}`, operator: 'notEquals', value: true }), name).toEqual(['zero']);
      expect(await foundBy({ field: `onedrive.${name}`, operator: 'notEquals', value: false }), name).toEqual(['unknown']);
    }
    for (const condition of [{ field: 'onedrive.reported', operator: 'equals', value: false }, { field: 'onedrive.reported', operator: 'notEquals', value: true },
      { field: 'onedrive.lastReportedAt', operator: 'isNull' }]) {
      expect(await foundBy(condition), JSON.stringify(condition)).toEqual(['silent']);
    }

    // The export writes the same three, in words.
    const fields = ['reported', 'signedIn', 'filesOnDemandOn', 'kfmProtected', 'kfmFolders', 'kfmRedirected', 'mountedCount', 'entitledCount', 'driftCount', 'lastReportedAt', 'oneDriveVersion'];
    const res = await post(actor, {
      query: listQuery({ include, sort: { key: 'hostname', dir: 'asc' } }), columns: ['hostname'],
      projectionColumns: fields.map((field) => ({ projection: 'onedrive', field, header: field })),
    }, '/query/export');
    expect(res.status).toBe(200);
    const [header, ...rows] = parseCsv(await res.text());
    const cells = Object.fromEntries(rows.map((row) => [row[0]!, Object.fromEntries(header!.map((name, i) => [name, row[i]!]))]));
    for (const name of ['silent', 'moved']) {
      for (const field of fields) {
        expect(cells[name]![field], `${name} ${field}`).toBe({ reported: 'No', oneDriveVersion: '' }[field] ?? 'Not reported');
      }
    }
    for (const field of ['kfmProtected', 'kfmFolders', 'kfmRedirected', 'mountedCount', 'entitledCount', 'driftCount']) {
      expect(cells.unknown![field], field).toBe('Unknown');
      expect(cells.zero![field], field).toBe(field === 'kfmProtected' ? 'No' : '0');
    }
    expect(cells.unknown).toMatchObject({ reported: 'Yes', signedIn: 'Yes', filesOnDemandOn: 'Yes', oneDriveVersion: '' });
    expect(cells.zero).toMatchObject({ reported: 'Yes', signedIn: 'No', filesOnDemandOn: 'No' });
    expect(cells.full).toMatchObject({ reported: 'Yes', kfmProtected: 'Yes', kfmFolders: '3', kfmRedirected: '3', mountedCount: '1', entitledCount: '2', driftCount: '1' });
  });

  runDb('class all sorts by each fact and by the protected share, network and manual devices last', async () => {
    const f = await seedTwoPartners();
    const fleet = await seedFleet(f);
    const { orgA: orgId, siteA1: siteId } = f.p1;
    const [net] = await insertNetworkAssets([{ orgId, siteId, hostname: 'aa-net' }]);
    const [manual] = await insertManualAssets([{ orgId, siteId, name: 'aa-manual' }]);
    const actor = await partnerActor(f.p1.id);
    const page = await list(actor, { include, class: 'all' });
    const values = new Map(page.data.map((row) => [row.rowId, row.projections!.onedrive!]));
    expect(values.size).toBe(Object.keys(STATES).length + 2);
    for (const row of [`network:${net}`, `manual:${manual}`]) expect(values.get(row), row).toMatchObject({ reported: false, signedIn: null, kfmProtected: null, driftCount: null });

    const share = (v: Value) => (v.kfmFolders ? v.kfmRedirected! / v.kfmFolders : null);
    const by: Record<string, (v: Value) => unknown> = Object.fromEntries([
      ...['signedIn', 'filesOnDemandOn', 'kfmRedirected', 'mountedCount', 'entitledCount', 'driftCount', 'lastReportedAt']
        .map((name) => [`onedrive.${name}`, (v: Value) => v[name as keyof Value]] as const),
      ['onedrive.kfmShare', share] as const,
    ]);
    for (const [key, of] of Object.entries(by)) {
      for (const dir of ['asc', 'desc'] as const) {
        const sorted = await list(actor, { include, class: 'all', sort: { key, dir } });
        const order = sorted.data.map((row) => row.rowId);
        const label = `${key} ${dir}`;
        expect([...order].sort(), label).toEqual([...values.keys()].sort());
        const ranked = order.map((row) => of(values.get(row)!));
        const held = ranked.filter((v) => v !== null) as Array<number | string | boolean>;
        // Every value before every blank, both ways: a network or manual row is never among the values.
        expect(ranked.slice(0, held.length), label).toEqual(held);
        expect(held.length, label).toBeGreaterThan(2);
        const ascending = [...held].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        expect(held, label).toEqual(dir === 'asc' ? ascending : ascending.reverse());
        const blanks = order.slice(held.length);
        expect(blanks, label).toEqual(expect.arrayContaining([`network:${net}`, `manual:${manual}`, `agent:${fleet.silent}`]));
      }
    }
    // The share separates what the folder count alone does not: one of three before one of two before three of three.
    const shares = (await list(actor, { include, class: 'all', sort: { key: 'onedrive.kfmShare', dir: 'asc' } })).data.slice(0, 3).map((row) => row.id);
    expect(shares).toEqual([fleet.gap, fleet.half, fleet.full]);
    // A fact as a filter leaves the other classes out: neither can report.
    const filtered = await list(actor, { class: 'all', filter: where({ field: 'onedrive.reported', operator: 'equals', value: true }) });
    expect(filtered.data.map((row) => row.id).sort()).toEqual(['full', 'gap', 'half', 'zero', 'unknown'].map((name) => fleet[name]!).sort());
  });
});

describe('class all on several pages', () => {
  runDb('each sort key lists every device once, in the order of one long page', async () => {
    const f = await seedTwoPartners();
    const { orgA: orgId, siteA1: siteId } = f.p1;
    // Far more devices than values, so that equal values and blanks reach over the end of a page.
    const ids = await insertDevices(Array.from({ length: 70 }, (_, i) => ({ orgId, siteId, hostname: `page-${i % 9}` })));
    const states = [FULL, STATES.gap, STATES.half, STATES.zero, STATES.unknown, null, null] as Array<State | null>;
    for (const [i, id] of ids.entries()) {
      const state = states[i % states.length];
      if (state) await report(id, orgId, state);
    }
    const network = await insertNetworkAssets(Array.from({ length: 6 }, (_, i) => ({ orgId, siteId, hostname: `page-net-${i % 2}` })));
    const manual = await insertManualAssets(Array.from({ length: 6 }, (_, i) => ({ orgId, siteId, name: `page-manual-${i % 2}` })));
    const every = [...ids.map((id) => `agent:${id}`), ...network.map((id) => `network:${id}`), ...manual.map((id) => `manual:${id}`)].sort();
    const actor = await partnerActor(f.p1.id);
    const keys = DEVICE_LIST_PROJECTION_SORT_KEYS.filter((key) => key.startsWith('onedrive.'));
    expect(keys).toHaveLength(8);
    for (const key of keys) {
      for (const dir of ['asc', 'desc'] as const) {
        const label = `${key} ${dir}`;
        const walked: string[] = [];
        for (const [page, length] of [[1, 25], [2, 25], [3, 25], [4, 7]] as const) {
          const rows = (await list(actor, { include, class: 'all', sort: { key, dir }, page, pageSize: 25 })).data.map((row) => row.rowId);
          expect(rows, `${label}, page ${page}`).toHaveLength(length);
          walked.push(...rows);
        }
        expect([...walked].sort(), label).toEqual(every);
        const whole = await list(actor, { include, class: 'all', sort: { key, dir }, pageSize: 100 });
        expect(walked, label).toEqual(whole.data.map((row) => row.rowId));
      }
    }
  }, 60_000);
});

describe('who asks decides the devices a OneDrive fact finds', () => {
  // One fact on its own column, one through the shared read; every reporting device below matches.
  const FILTER = where({ field: 'onedrive.signedIn', operator: 'equals', value: true }, { field: 'onedrive.driftCount', operator: 'greaterThan', value: 0 });

  async function seedReach(f: TwoPartners) {
    const rows = [
      { name: 'a1', orgId: f.p1.orgA, siteId: f.p1.siteA1 }, { name: 'a2', orgId: f.p1.orgA, siteId: f.p1.siteA2 },
      { name: 'b1', orgId: f.p1.orgB, siteId: f.p1.siteB1 }, { name: 'c1', orgId: f.p2.orgC, siteId: f.p2.siteC1 },
    ];
    const ids = await insertDevices(rows.map(({ name, ...row }) => ({ ...row, hostname: `reach-${name}` })));
    for (const [i, { orgId }] of rows.entries()) await report(ids[i]!, orgId, FULL);
    return Object.fromEntries(rows.map(({ name }, i) => [name, ids[i]!])) as Record<'a1' | 'a2' | 'b1' | 'c1', string>;
  }
  type Reach = Awaited<ReturnType<typeof seedReach>>;

  /** The four answers of the list for one caller, which must name the same devices. */
  async function reached(actor: Actor, all: Reach, scope: Record<string, unknown> = {}): Promise<string[]> {
    const nameOf = Object.fromEntries(Object.entries(all).map(([name, id]) => [id, name]));
    const query = { scope, filter: FILTER };
    const rows = await list(actor, query);
    const names = rows.data.map((row) => nameOf[row.id]!).sort();
    expect(rows.pagination.total).toBe(names.length);
    expect((await list(actor, { ...query, include })).data.map((row) => nameOf[row.id]!).sort()).toEqual(names);
    expect(await counts(actor, { found: FILTER, none: where({ field: 'onedrive.reported', operator: 'equals', value: false }) }, { scope }))
      .toEqual({ found: names.length, none: 0 });
    const csv = await post(actor, {
      query: listQuery({ ...query, include }), columns: ['hostname'], projectionColumns: [{ projection: 'onedrive', field: 'driftCount', header: 'Drift' }],
    }, '/query/export');
    expect(csv.status).toBe(200);
    expect(parseCsv(await csv.text()).slice(1).map((row) => [row[0], row.at(-1)]).sort()).toEqual(names.map((name) => [`reach-${name}`, '1']));
    const targets = await ok<{ eligibleIds: string[]; eligibleCount: number; deviceReportedFields: string[] }>(
      await post(actor, { query: listQuery(query), action: 'reboot', excluded: [] }, '/query/targets'));
    expect(targets.eligibleIds.map((id) => nameOf[id]!).sort()).toEqual(names);
    expect([...targets.deviceReportedFields].sort()).toEqual(['onedrive.driftCount', 'onedrive.signedIn']);
    return names;
  }
  const requests = (scope: Record<string, unknown>): Array<[string, unknown]> => {
    const query = listQuery({ scope, filter: FILTER });
    return [['/query', query], ['/query/counts', { query, counts: [{ key: 'n' }] }],
      ['/query/export', { query, columns: ['hostname'] }], ['/query/targets', { query, action: 'reboot', excluded: [] }]];
  };
  /** Every request answers `status` and holds nothing of any device. */
  async function refused(headers: Record<string, string>, all: Reach, status: number, scope: Record<string, unknown> = {}) {
    for (const [path, body] of requests(scope)) {
      const res = await send(headers, body, path);
      const text = await res.text();
      expect(res.status, `${path}: ${text}`).toBe(status);
      for (const id of Object.values(all)) expect(text, path).not.toContain(id);
      expect(text, path).not.toContain('reach-');
    }
  }
  const bearer = (actor: Actor) => ({ Authorization: `Bearer ${actor.token}` });

  runDb('rows, counts, export and all matching', async () => {
    const f = await seedTwoPartners();
    const all = await seedReach(f);
    const { id: partnerId, orgA, orgB, siteA1, siteA2 } = f.p1;

    const partner = await partnerActor(partnerId);
    expect(await reached(partner, all)).toEqual(['a1', 'a2', 'b1']);
    expect(await reached(partner, all, { orgIds: [orgA] })).toEqual(['a1', 'a2']);

    // A partner user limited to one organization.
    const limited = await partnerActor(partnerId, { orgIds: [orgB] });
    expect(await reached(limited, all)).toEqual(['b1']);
    await refused(bearer(limited), all, 403, { orgIds: [orgA] });

    // A user of another organization.
    const other = await orgActor(f.p2.id, f.p2.orgC);
    expect(await reached(other, all)).toEqual(['c1']);
    await refused(bearer(other), all, 403, { orgIds: [orgA] });

    // Users limited to one site, and to none.
    const site = await orgActor(partnerId, orgA, { siteIds: [siteA1] });
    expect(await reached(site, all)).toEqual(['a1']);
    expect(await reached(await orgActor(partnerId, orgA, { siteIds: [siteA2] }), all)).toEqual(['a2']);
    expect(await reached(await orgActor(partnerId, orgA, { siteIds: [] }), all)).toEqual([]);
  });

  runDb('a user without devices:read, and an API key, get no answer', async () => {
    const f = await seedTwoPartners();
    const all = await seedReach(f);
    const blind = await orgActor(f.p1.id, f.p1.orgA, { perms: [{ resource: 'alerts', action: 'read' }] });
    await refused(bearer(blind), all, 403);
    const reader = await orgActor(f.p1.id, f.p1.orgA, { perms: [READ] });
    expect((await list(reader, { filter: FILTER })).data.map((row) => row.id).sort()).toEqual([all.a1, all.a2].sort());

    const rawKey = `brz_${randomBytes(24).toString('hex')}`;
    await getTestDb().insert(apiKeys).values({
      orgId: f.p1.orgA, createdBy: reader.userId, name: unique('key'), keyHash: createHash('sha256').update(rawKey).digest('hex'),
      keyPrefix: rawKey.slice(0, 12), scopes: ['devices:read'], status: 'active',
    });
    await refused({ 'X-API-Key': rawKey }, all, 401);
  });

  runDb("the assistant's group tool keeps to its caller's organization and sites", async () => {
    const f = await setup();
    const { env } = f;
    const far = await createSite({ orgId: env.organization.id });
    const [near, away] = await insertDevices([
      { orgId: env.organization.id, siteId: env.site.id }, { orgId: env.organization.id, siteId: far.id },
    ]) as [string, string];
    for (const id of [near, away]) await report(id, env.organization.id, FULL);
    await seedReach(await seedTwoPartners());
    type Auth = Parameters<typeof runTool>[0];
    const seen = async (auth: Auth) => {
      const out = await runTool(auth, { action: 'preview', filterConditions: FILTER });
      expect(out.error, JSON.stringify(out)).toBeUndefined();
      return (out.preview.devices as Array<{ id: string }>).map((d) => d.id).sort();
    };
    const key = { principal: { kind: 'api_key', apiKeyId: randomUUID() } } as never as Partial<Auth>;
    const sites = (allowed: string[]) => ({
      allowedSiteIds: allowed, canAccessSite: (id: string | null | undefined) => !!id && allowed.includes(id),
    }) as never as Partial<Auth>;
    groups.open = true;
    try {
      expect(await seen(toolAuth(env, key))).toEqual([near, away].sort());
      expect(await seen(toolAuth(env, { ...key, ...sites([env.site.id]) }))).toEqual([near]);
      expect(await seen(toolAuth(env, { ...key, ...sites([]) }))).toEqual([]);
    } finally { groups.open = false; }
  });
});
