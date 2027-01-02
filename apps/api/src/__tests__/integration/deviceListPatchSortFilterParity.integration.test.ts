/**
 * Every patch sort key and filter field of `POST /devices/query` against the
 * projection's own values (feature #13852 W6a3), on real Postgres as
 * `breeze_app`, through the real auth middleware and request RLS context.
 *
 * A sort value and a filter are read without the projection (`patchSort.ts`,
 * `patch.ts`), so this checks they still mean the same: the list's values,
 * read unsorted and unfiltered, give the expected ids and order here, and the
 * request must return exactly those, for a partner, an organization and a
 * site-restricted caller, with and without a ring, across pages and ties.
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts src/__tests__/integration/deviceListPatchSortFilterParity.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { DEVICE_LIST_PROJECTION_SORT_KEYS } from '@breeze/shared';
import {
  deviceCommands,
  devicePatches,
  deviceWorkloads,
  patchApprovals,
  patches,
  patchJobResults,
  patchJobs,
  patchPolicies,
} from '../../db/schema';
import { attentionValue } from '../../services/deviceListQuery/projections/patchSort';
import { getTestDb } from './setup';
import { insertDevices, insertNetworkAssets, listQuery, orgCaller, partnerCaller, seedTwoPartners, type Caller } from './deviceListQuery.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);

type Value = number | string | boolean | null;
type PatchValue = Record<string, Value>;

const SORT_KEYS = DEVICE_LIST_PROJECTION_SORT_KEYS.filter((key) => key.startsWith('patch.'));
const COUNTS = ['pending', 'approved', 'awaitingApproval', 'failed', 'critical', 'important', 'os', 'thirdParty', 'staleImages'];
const TIMES = ['lastInstalledAt', 'lastScannedAt', 'lastActivity'];
const HOUR = 3600_000;
const at = (hoursAgo: number) => new Date(Math.floor(Date.now() / 1000) * 1000 - hoursAgo * HOUR);

/** The value a sort key orders by, from the projection's values. */
function sortValue(key: string, value: PatchValue): number | null {
  if (key === 'patch.attention') {
    // Null, not scanned, is no reason to come first: it ties with compliant.
    return Number(value.critical) * 1_000_000 + Number(value.pending) * 2 + (value.compliant === false ? 1 : 0);
  }
  const raw = value[key.slice('patch.'.length)]!;
  return typeof raw === 'string' ? Date.parse(raw) : raw === null ? null : Number(raw);
}

/**
 * 36 devices over two organizations and three sites, patch rows in every
 * status, few distinct counts (so most sort values tie), and attempts of every
 * kind: failed, superseded, running, timed out, one command for several
 * patches, entries that name no patch, and another organization's.
 */
async function seed() {
  const f = await seedTwoPartners();
  const admin = getTestDb();
  const sources = ['microsoft', 'third_party', 'apple', 'custom', 'linux'] as const;
  const severities = ['critical', 'important', 'unknown', 'low'] as const;
  const catalog = (await admin.insert(patches).values(Array.from({ length: 12 }, (_, i) => ({
    source: sources[i % 5]!, severity: severities[i % 4]!, externalId: `parity:${randomUUID()}`, title: `Parity ${i}`, osTypes: ['windows'],
  }))).returning({ id: patches.id })).map((row) => row.id);
  const [ring] = await admin.insert(patchPolicies).values({ partnerId: f.p1.id, kind: 'ring', name: 'Parity ring' }).returning({ id: patchPolicies.id });
  await admin.insert(patchApprovals).values([
    ...[0, 1, 2, 3].map((i) => ({ partnerId: f.p1.id, patchId: catalog[i]!, ringId: ring!.id, status: 'approved' as const })),
    ...[2, 3, 4, 5].map((i) => ({ partnerId: f.p1.id, patchId: catalog[i]!, ringId: null, status: 'approved' as const })),
    { partnerId: f.p1.id, patchId: catalog[6]!, ringId: null, status: 'rejected' as const },
    { partnerId: f.p2.id, patchId: catalog[7]!, ringId: null, status: 'approved' as const },
  ]);
  const places = [
    { orgId: f.p1.orgA, siteId: f.p1.siteA1 }, { orgId: f.p1.orgA, siteId: f.p1.siteA2 }, { orgId: f.p1.orgB, siteId: f.p1.siteB1 },
  ];
  // Names tie too: the default order of a filtered page falls to the id.
  const rows = Array.from({ length: 36 }, (_, i) => ({ id: randomUUID(), ...places[i % 3]!, hostname: `parity-${i % 10}`,
    // A full scan's own time: on devices without a row, and older and newer than the rows of others.
    lastPatchScanAt: i % 5 === 0 ? at([0.5, 36, 400][(i / 5) % 3]!) : null }));
  await insertDevices(rows);
  const jobOf: Record<string, string> = {};
  for (const orgId of [f.p1.orgA, f.p1.orgB]) {
    const [job] = await admin.insert(patchJobs).values({ orgId, name: 'Parity job', status: 'completed' }).returning({ id: patchJobs.id });
    jobOf[orgId] = job!.id;
  }
  for (const [i, device] of rows.entries()) {
    const other = device.orgId === f.p1.orgA ? f.p1.orgB : f.p1.orgA;
    // Every sixth device has no patch rows at all: not scanned. Every other of these has one installed: compliant.
    for (let k = 0; i % 6 !== 5 && k < 4 + (i % 7); k++) {
      const status = (['pending', 'pending', 'installed', 'pending', 'skipped', 'missing', 'pending'] as const)[(i + k) % 7]!;
      await admin.insert(devicePatches).values({
        deviceId: device.id, orgId: i === 9 && k === 0 ? other : device.orgId, patchId: catalog[k]!, status,
        reportedSeverity: (['critical', 'important', null] as const)[(i + 2 * k) % 3]!,
        installedAt: status === 'installed' || k === 4 ? at(24 * (1 + (i % 5))) : null,
        lastCheckedAt: i % 4 === 3 ? null : at(1 + (i % 5) * 12 + (k % 3)),
      });
    }
    if (i % 12 === 11) {
      await admin.insert(devicePatches).values({
        deviceId: device.id, orgId: device.orgId, patchId: catalog[0]!, status: 'installed', installedAt: at(48), lastCheckedAt: at(1),
      });
    }
    const job = (patchId: string, status: 'failed' | 'completed' | 'running', hoursAgo: number, orgId = device.orgId) =>
      admin.insert(patchJobResults).values({
        jobId: jobOf[orgId]!, deviceId: device.id, patchId, status, createdAt: at(hoursAgo), completedAt: status === 'running' ? null : at(hoursAgo),
      });
    const command = (patchIds: unknown, status: string, hoursAgo: number, stdout?: unknown, submittedOrgId: string | null = device.orgId) =>
      admin.insert(deviceCommands).values({
        deviceId: device.id, type: 'install_patches', payload: { patchIds }, status: status as 'failed', submittedOrgId,
        createdAt: at(hoursAgo), completedAt: ['pending', 'sent'].includes(status) ? null : at(hoursAgo),
        ...(stdout === undefined ? {} : { result: { status, stdout } }),
      });
    switch (i % 9) {
      case 0: await job(catalog[0]!, 'failed', 30); break;
      case 1: await job(catalog[0]!, 'failed', 30); await job(catalog[0]!, 'running', 20); break;
      case 2: await command([catalog[0], catalog[1], catalog[3]], 'completed', 10, JSON.stringify({ results: [
        { id: catalog[0], status: 'failed' }, { patchId: catalog[1], success: false }, { id: catalog[3], status: 'completed' }] })); break;
      case 3: await command([catalog[0], catalog[0], 'not-a-patch', 7, null, catalog[1]], 'timeout', 10); break;
      case 4: await job(catalog[1]!, 'failed', 30); await command([catalog[1]], 'completed', 5, { results: [{ id: catalog[1], status: 'completed' }] }); break;
      case 5: await command(catalog[0], 'failed', 5); await command([catalog[2]!.toUpperCase()], 'failed', 4); break;
      case 6: await job(catalog[0]!, 'failed', 30, other); await command([catalog[1]], 'failed', 5, undefined, other); break;
      case 7: await command([catalog[0]], 'failed', 24 * 91); await command([catalog[1]], 'failed', 5, undefined, null); break;
      default: await job(catalog[3]!, 'failed', 8); await command([catalog[3]], 'sent', 2); await job(catalog[2]!, 'failed', 8);
    }
    for (let k = 0; k < i % 4; k++) {
      await admin.insert(deviceWorkloads).values({
        deviceId: device.id, orgId: device.orgId, runtime: 'docker', kind: 'container', workloadId: randomUUID(), name: `c${k}`, state: 'running',
        imageRepository: k === 2 ? 'nginx' : `image-${k}`, imageTag: '1', upstreamStatus: i % 8 === 1 ? 'current' : 'behind',
      } as typeof deviceWorkloads.$inferInsert);
    }
  }
  return { f, ringId: ring!.id, devices: rows };
}

interface Page { ids: string[]; total: number | null; patch: Map<string, PatchValue> }

async function page(caller: Caller, body: Record<string, unknown>): Promise<Page> {
  const res = await caller.post(listQuery(body));
  if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
  const json = await res.json() as { data: Array<{ id: string; projections: { patch: PatchValue } }>; pagination: { total: number | null } };
  return {
    ids: json.data.map((row) => row.id),
    total: json.pagination.total,
    patch: new Map(json.data.map((row) => [row.id, row.projections.patch])),
  };
}

describe('POST /devices/query: patch sorts and filters equal the projection\'s values', () => {
  runDb('for a partner, an organization and a site-restricted caller, with and without a ring', async () => {
    const { f, ringId, devices: rows } = await seed();
    const callers: Array<[string, Caller, number]> = [
      ['partner', await partnerCaller(f.p1.id), 36],
      ['organization', await orgCaller(f.p1.id, f.p1.orgA), 24],
      ['site-restricted', await orgCaller(f.p1.id, f.p1.orgA, [f.p1.siteA2]), 12],
    ];
    const seen = new Map<string, Set<Value>>();
    for (const [who, caller, size] of callers) {
      for (const args of [{}, { ringId }]) {
        const include = [{ name: 'patch', args }];
        const all = await page(caller, { include });
        expect(all.ids, who).toHaveLength(size);
        expect(all.ids.every((id) => rows.some((row) => row.id === id))).toBe(true);
        for (const value of all.patch.values()) {
          for (const [field, v] of Object.entries(value)) seen.set(field, (seen.get(field) ?? new Set<Value>()).add(v));
        }

        for (const key of SORT_KEYS) {
          for (const dir of ['asc', 'desc'] as const) {
            const sign = dir === 'asc' ? 1 : -1;
            const expected = [...all.ids].sort((a, b) => {
              const va = sortValue(key, all.patch.get(a)!);
              const vb = sortValue(key, all.patch.get(b)!);
              if ((va === null) !== (vb === null)) return va === null ? 1 : -1;
              if (va !== vb) return sign * (va! - vb!);
              return sign * (a < b ? -1 : 1);
            });
            const got: string[] = [];
            for (let n = 1; n <= Math.ceil(size / 10); n++) {
              const result = await page(caller, { include, sort: { key, dir }, page: n, pageSize: 10 });
              expect(result.total).toBe(size);
              // The page still carries the projection's values.
              for (const [id, value] of result.patch) expect(value, `${key} ${id}`).toEqual(all.patch.get(id));
              got.push(...result.ids);
            }
            expect(got, `${who} ${JSON.stringify(args)} ${key} ${dir}`).toEqual(expected);
          }
        }

        const cases: Array<[string, string, unknown, (value: Value) => boolean]> = [];
        for (const field of COUNTS) {
          for (const n of [0, 1, 3]) {
            cases.push([field, 'equals', n, (v) => v === n], [field, 'notEquals', n, (v) => v !== n],
              [field, 'greaterThan', n, (v) => Number(v) > n], [field, 'greaterThanOrEquals', n, (v) => Number(v) >= n],
              [field, 'lessThan', n, (v) => Number(v) < n], [field, 'lessThanOrEquals', n, (v) => Number(v) <= n]);
          }
        }
        for (const value of [true, false]) {
          cases.push(['compliant', 'equals', value, (v) => v === value], ['compliant', 'notEquals', value, (v) => v === !value]);
        }
        // A device that was not scanned is on neither side; only these find it.
        cases.push(['compliant', 'isNull', undefined, (v) => v === null], ['compliant', 'isNotNull', undefined, (v) => v !== null]);
        for (const field of TIMES) {
          // A bound equal to a stored instant separates "before" from "at".
          const instants = [...new Set([...all.patch.values()].map((value) => value[field]))].filter((v): v is string => v !== null).sort();
          for (const bound of [instants[0], instants[Math.floor(instants.length / 2)], '2001-01-01T00:00:00.000Z', '2201-01-01T00:00:00.000Z']) {
            if (bound === undefined) continue;
            cases.push([field, 'before', bound, (v) => v !== null && Date.parse(String(v)) < Date.parse(bound)],
              [field, 'after', bound, (v) => v !== null && Date.parse(String(v)) > Date.parse(bound)]);
          }
          const cutoff = Date.now() - 30.5 * HOUR;
          cases.push([field, 'withinLast', { amount: 30.5, unit: 'hours' }, (v) => v !== null && Date.parse(String(v)) >= cutoff],
            [field, 'notWithinLast', { amount: 30.5, unit: 'hours' }, (v) => v !== null && Date.parse(String(v)) < cutoff],
            [field, 'isNull', undefined, (v) => v === null], [field, 'isNotNull', undefined, (v) => v !== null]);
        }
        for (const [field, operator, value, match] of cases) {
          const expected = all.ids.filter((id) => match(all.patch.get(id)![field]!));
          const result = await page(caller, {
            include, filter: { operator: 'AND', conditions: [{ field: `patch.${field}`, operator, ...(value === undefined ? {} : { value }) }] },
          });
          const name = `${who} ${JSON.stringify(args)} ${field} ${operator} ${JSON.stringify(value)}`;
          // `all` is in the same default order, ties included.
          expect(result.ids, name).toEqual(expected);
          expect(result.total, name).toBe(expected.length);
        }
      }
    }
    // The fixture reaches the cases it is for: every count is 0, 1 and more than 1 somewhere, every date is blank somewhere.
    for (const field of COUNTS) {
      const values = [...seen.get(field)!].map(Number);
      expect([values.includes(0), values.includes(1), values.some((n) => n > 1)], field).toEqual([true, true, true]);
    }
    expect(seen.get('compliant')).toEqual(new Set([false, true, null]));
    for (const field of TIMES) expect(seen.get(field)!.has(null) && seen.get(field)!.size > 2, field).toBe(true);
  }, 300_000);

  runDb('attention orders by critical, then pending, then non-compliant first, and counts above a bound tie on that part', async () => {
    const value = async (critical: number, pending: number, compliant: boolean) => {
      const [row] = await getTestDb().execute<{ v: string }>(sql`SELECT ${attentionValue(
        sql`${critical}::int`, sql`${pending}::int`, sql`${compliant}::boolean`)}::text AS v`);
      return BigInt(row!.v);
    };
    const ascending = [
      await value(0, 0, true), await value(0, 0, false), await value(0, 1, false), await value(0, 999_999_999, false),
      await value(1, 1, false), await value(1, 2, false), await value(999_999, 999_999_998, false), await value(999_999, 999_999_999, false),
    ];
    expect([...ascending].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual(ascending);
    expect(new Set(ascending).size).toBe(ascending.length);
    expect(await value(1_000_000, 5, false)).toBe(await value(999_999, 5, false));
    expect(await value(3, 1_000_000_000, false)).toBe(await value(3, 999_999_999, false));
  });

  runDb('combined under OR, with a search and other conditions, and for class all with blank asset rows last', async () => {
    const { f } = await seed();
    const partner = await partnerCaller(f.p1.id);
    const include = [{ name: 'patch', args: {} }];
    const all = await page(partner, { include });
    const or = { operator: 'OR', conditions: [
      { field: 'patch.failed', operator: 'greaterThanOrEquals', value: 2 },
      { operator: 'AND', conditions: [
        { field: 'patch.awaitingApproval', operator: 'equals', value: 0 }, { field: 'patch.lastScannedAt', operator: 'isNotNull' }] },
    ] };
    const matches = (v: PatchValue) => Number(v.failed) >= 2 || (v.awaitingApproval === 0 && v.lastScannedAt !== null);
    const filtered = await page(partner, { include, filter: or, sort: { key: 'patch.attention', dir: 'desc' } });
    expect(filtered.ids.length).toBeGreaterThan(0);
    expect(filtered.ids.slice().sort()).toEqual(all.ids.filter((id) => matches(all.patch.get(id)!)).sort());
    expect(filtered.total).toBe(filtered.ids.length);

    const searched = await page(partner, { include, search: 'parity-3', sort: { key: 'patch.failed', dir: 'asc' } });
    expect(searched.ids).toHaveLength(4);
    const none = await page(partner, { include, search: 'no-such-device', sort: { key: 'patch.attention', dir: 'desc' } });
    expect(none).toMatchObject({ ids: [], total: 0 });

    const assets = await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }, { orgId: f.p1.orgB, siteId: f.p1.siteB1 }]);
    for (const key of SORT_KEYS) {
      for (const dir of ['asc', 'desc'] as const) {
        const agents = (await page(partner, { include, sort: { key, dir } })).ids;
        // A device with a value comes before every asset; a device without one
        // ties with them, by class ("agent" before "network") then id, in the sort's direction.
        const blank = (id: string) => sortValue(key, all.patch.get(id)!) === null;
        const assetOrder = [...assets].sort((a, b) => (a < b ? -1 : 1));
        const tied = dir === 'asc' ? [...agents.filter(blank), ...assetOrder] : [...assetOrder.reverse(), ...agents.filter(blank)];
        const expected = [...agents.filter((id) => !blank(id)), ...tied];
        const got: string[] = [];
        for (let n = 1; n <= 2; n++) {
          const union = await page(partner, { include, class: 'all', sort: { key, dir }, page: n, pageSize: 25 });
          expect(union.total).toBe(expected.length);
          got.push(...union.ids);
        }
        expect(got, `${key} ${dir}`).toEqual(expected);
      }
    }
  }, 120_000);
});
