/**
 * Printer supplies W02 (#13018, spec §6 and §7): the fleet and usage read model on real Postgres. Fixtures are written
 * through the admin connection; every read runs on the breeze_app pool inside an org access context, so RLS is live
 * underneath the explicit org predicates the service carries.
 */
import './setup';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq, inArray, sql } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import {
  detectReplacements,
  estimateRunOut,
  supplyPercent,
  type DailyPercentPoint,
  type PrinterFleetResponse,
  type PrinterUsageResponse,
} from '@breeze/shared';
import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import {
  discoveredAssets,
  networkPrinterDailyReadings,
  networkPrinters,
  networkPrinterSupplies,
  networkPrinterSupplyDailyReadings,
  snmpDevices,
} from '../../db/schema';
import {
  loadPrinterFleet,
  loadPrinterUsage,
  PrinterUsageRangeTooLargeError,
  type PrinterReadScope,
} from '../../services/networkPrinterFleet';
import { clearStatementFaults, failStatementsOn } from './caughtQueryFaults';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';
import { orgContext } from './topology-fixtures';

const DAY_MS = 86_400_000;
const today = new Date().toISOString().slice(0, 10);
const day = (offset: number) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * DAY_MS).toISOString().slice(0, 10);
const ago = (days: number) => new Date(Date.now() - days * DAY_MS);

const USAGE_FROM = day(-29);
const USAGE_TO = day(-3);

function scopeFor(orgIds: string[]): PrinterReadScope {
  return { orgCondition: (column: PgColumn) => inArray(column, orgIds), orgId: null, siteId: null, allowedSiteIds: undefined };
}

let ipSeq = 10;
async function asset(orgId: string, siteId: string, label: string, opts: { type?: 'printer' | 'unknown'; dismissed?: boolean } = {}) {
  const [row] = await getTestDb().insert(discoveredAssets).values({
    orgId, siteId, label, ipAddress: `10.20.0.${ipSeq++}`,
    assetType: opts.type ?? 'printer',
    approvalStatus: opts.dismissed ? 'dismissed' : 'pending',
  }).returning({ id: discoveredAssets.id });
  return row!.id;
}

async function enroll(orgId: string, assetId: string, opts: { active?: boolean; polledAt?: Date; createdAt?: Date } = {}) {
  const [row] = await getTestDb().insert(snmpDevices).values({
    orgId, assetId, name: 'printer', ipAddress: '10.20.0.1', snmpVersion: 'v2c',
    isActive: opts.active ?? true, lastStatus: 'online', lastPolled: opts.polledAt ?? new Date(),
    createdAt: opts.createdAt ?? new Date(),
  }).returning({ id: snmpDevices.id });
  return row!.id;
}

async function printer(orgId: string, snmpDeviceId: string, opts: { serial?: string | null; lifeCount?: number | null; observedAt?: Date } = {}) {
  const observedAt = opts.observedAt ?? new Date();
  await getTestDb().insert(networkPrinters).values({
    snmpDeviceId, orgId, serialNumber: opts.serial ?? null, lifeCount: opts.lifeCount ?? null,
    firstReadingAt: ago(60), observedAt,
  });
}

async function supply(orgId: string, snmpDeviceId: string, instance: string, s: {
  description?: string; colorant?: string; level: number; max?: number; observedAt?: Date;
}) {
  await getTestDb().insert(networkPrinterSupplies).values({
    snmpDeviceId, orgId, supplyInstance: instance, supplyType: 3, description: s.description ?? null,
    colorant: s.colorant ?? null, level: s.level, maxCapacity: s.max ?? 100,
    firstSeenAt: ago(60), observedAt: s.observedAt ?? new Date(),
  });
}

async function counts(orgId: string, snmpDeviceId: string, serial: string | null, points: Array<[number, number]>) {
  await getTestDb().insert(networkPrinterDailyReadings).values(points.map(([offset, lifeCount]) => ({
    snmpDeviceId, orgId, readingDate: day(offset), lifeCount, serialNumber: serial,
  })));
}

async function levels(orgId: string, snmpDeviceId: string, instance: string, points: Array<[number, number]>) {
  await getTestDb().insert(networkPrinterSupplyDailyReadings).values(points.map(([offset, level]) => ({
    snmpDeviceId, orgId, supplyInstance: instance, readingDate: day(offset), level, maxCapacity: 100,
  })));
}

let orgId: string;
let fleet: PrinterFleetResponse;
let usage: PrinterUsageResponse;
let partnerId: string;
let epsonAssetId: string;

async function seed() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id, name: 'Acme' });
  const site = await createSite({ orgId: org.id, name: 'HQ' });
  orgId = org.id;
  partnerId = partner.id;
  const s = site.id;

  epsonAssetId = await asset(orgId, s, 'Epson');
  await asset(orgId, s, 'Dismissed', { dismissed: true });

  const paused = await enroll(orgId, await asset(orgId, s, 'Paused HP'), { active: false, polledAt: ago(3) });
  await printer(orgId, paused, { serial: 'P1', lifeCount: 600, observedAt: ago(3) });
  await supply(orgId, paused, '1.1', { description: 'Black Toner', colorant: 'black', level: 50, observedAt: ago(3) });
  await counts(orgId, paused, 'P1', [[-30, 500], [-10, 600]]);

  const canon = await enroll(orgId, await asset(orgId, s, 'Canon MFP', { type: 'unknown' }));
  await printer(orgId, canon, { serial: 'C1', lifeCount: 42 });
  await supply(orgId, canon, '1.1', { description: 'Black Toner', colorant: 'black', level: 80 });

  const hp = await enroll(orgId, await asset(orgId, s, 'HP M479'));
  await printer(orgId, hp, { serial: 'HPM479', lifeCount: 1300 });
  await supply(orgId, hp, '1.1', { description: 'Black Toner', colorant: 'black', level: 80 });
  await supply(orgId, hp, '1.2', { description: 'Cyan Toner', colorant: 'cyan', level: 12 });
  await supply(orgId, hp, '1.3', { description: 'Magenta Toner', colorant: 'magenta', level: 70 });
  await supply(orgId, hp, '1.4', { description: 'Yellow Toner', colorant: 'yellow', level: 75 });
  await supply(orgId, hp, '1.9', { description: 'Old Slot', level: 40, observedAt: ago(2) });
  await levels(orgId, hp, '1.1', [[-21, 80], [0, 80]]);
  // Replaced on day -21 (5 % -> 34 %), then 34 % -> 23 % -> 12 % over 21 days ending today.
  await levels(orgId, hp, '1.2', [[-22, 5], [-21, 34], [-11, 23], [0, 12]]);
  await counts(orgId, hp, 'HPM479', [[-30, 1000], [-10, 1150], [0, 1300]]);

  const noCounter = await enroll(orgId, await asset(orgId, s, 'No Counter'));
  await printer(orgId, noCounter, { serial: 'NC1', lifeCount: null });
  await supply(orgId, noCounter, '1.1', { description: 'Black Toner', level: 60 });

  const mergedAsset = await asset(orgId, s, 'Merged HP');
  for (const createdAt of [ago(40), ago(20)]) {
    const e = await enroll(orgId, mergedAsset, { createdAt });
    await printer(orgId, e, { serial: 'M1', lifeCount: 1300 });
    await supply(orgId, e, '1.1', { description: 'Black Toner', level: 90 });
    await counts(orgId, e, 'M1', [[-30, 1000], [-5, 1300]]);
  }

  const twoSerials = await asset(orgId, s, 'Two Serials');
  const [ea, eb] = [await enroll(orgId, twoSerials, { createdAt: ago(40) }), await enroll(orgId, twoSerials, { createdAt: ago(20) })];
  await printer(orgId, ea, { serial: 'A', lifeCount: 200 });
  await printer(orgId, eb, { serial: 'B', lifeCount: 5100 });
  await counts(orgId, ea, 'A', [[-30, 100], [-5, 200]]);
  await counts(orgId, eb, 'B', [[-30, 5000], [-5, 5100]]);

  const brandNew = await enroll(orgId, await asset(orgId, s, 'Brand New'));
  await printer(orgId, brandNew, { serial: 'BN1', lifeCount: 30 });
  await supply(orgId, brandNew, '1.1', { description: 'Black Toner', level: 90 });
  await counts(orgId, brandNew, 'BN1', [[-2, 10], [-1, 20], [0, 30]]);

  // Another partner's not-monitored printer: it would add one to notMonitored if the scope leaked.
  const foreignPartner = await createPartner();
  const foreignOrg = await createOrganization({ partnerId: foreignPartner.id });
  const foreignSite = await createSite({ orgId: foreignOrg.id });
  await asset(foreignOrg.id, foreignSite.id, 'Foreign Epson');
}

const asAcme = <T>(work: () => Promise<T>) => withDbAccessContext(orgContext(orgId), work);
const row = (name: string) => {
  const found = fleet.printers.find((p) => p.name === name);
  if (!found) throw new Error(`no fleet row named ${name}`);
  return found;
};
const names = () => fleet.printers.map((p) => p.name);
const usageRows = (name: string) => usage.orgs.flatMap((o) => o.printers).filter((r) => r.name === name);
const usageRow = (name: string) => {
  const rows = usageRows(name);
  if (rows.length === 0) throw new Error(`no usage row named ${name}`);
  return rows[0]!;
};
const usageNames = () => usage.orgs.flatMap((o) => o.printers).map((r) => r.name);

describe('networkPrinterFleet service', () => {
  beforeEach(async () => {
    await seed();
    const scope = scopeFor([orgId]);
    fleet = await asAcme(() => loadPrinterFleet(scope));
    usage = await asAcme(() => loadPrinterUsage(scope, { from: USAGE_FROM, to: USAGE_TO }));
  });

  it('lists a discovered printer with no enrollment as not_monitored', async () => {
    expect(row('Epson')).toMatchObject({ state: 'not_monitored', supplies: [], pages30d: null });
  });

  it('gives the web pages that the scan of the ports left', async () => {
    const pagesOf = async (openPorts: unknown) => {
      await getTestDb().update(discoveredAssets).set({ openPorts }).where(eq(discoveredAssets.id, epsonAssetId));
      const again = await asAcme(() => loadPrinterFleet(scopeFor([orgId])));
      return again.printers.find((p) => p.assetId === epsonAssetId)!.webPages;
    };
    expect(row('Epson').webPages).toEqual({ state: 'unchecked', pages: [] });
    expect(await pagesOf([{ port: 9100, service: 'jetdirect' }, { port: 443, service: 'https', web: { scheme: 'https', tls: 'untrusted' } }]))
      .toEqual({ state: 'found', pages: [{ port: 443, scheme: 'https', tls: 'untrusted', confirmed: true }] });
    expect(await pagesOf([{ port: 9100, service: 'jetdirect' }])).toEqual({ state: 'none', pages: [] });
  });

  it('shows a paused enrollment with data as not_reporting with its last supplies', async () => {
    expect(row('Paused HP')).toMatchObject({ state: 'not_reporting', stateReason: 'paused' });
    expect(row('Paused HP').supplies).toHaveLength(1);
  });

  it('says paused of an enrollment that was paused before any data came, and counts it as not monitored', async () => {
    const site = await createSite({ orgId, name: 'Annex' });
    await enroll(orgId, await asset(orgId, site.id, 'Silent HP'), { active: false });
    const now = await asAcme(() => loadPrinterFleet(scopeFor([orgId])));
    expect(now.printers.find((p) => p.name === 'Silent HP')).toMatchObject({ state: 'not_monitored', stateReason: 'paused', supplies: [] });
    expect(now.printers.find((p) => p.name === 'Epson')).toMatchObject({ state: 'not_monitored', stateReason: null });
    expect(now.summary.notMonitored).toBe(fleet.summary.notMonitored + 1);
  });

  it('includes a device typed unknown once it has printer data, and omits a dismissed printer', async () => {
    expect(names()).toContain('Canon MFP');
    expect(names()).not.toContain('Dismissed');
  });

  it('does not multiply pages by the number of supplies', async () => {
    // 4 supplies, counts 1000 on today-30 and 1300 today
    expect(row('HP M479')).toMatchObject({ pages30d: 300, pages30dPartial: false });
  });

  it('reports no pages for a printer with no counter', async () => {
    expect(row('No Counter').pages30d).toBeNull();
  });

  it('hides a supply not seen for a day while the printer still reports', async () => {
    expect(row('HP M479').supplies.map((s) => s.instance)).not.toContain('1.9');
  });

  it('computes low state, estimate and summary', async () => {
    // cyan 34 % -> 23 % -> 12 % over 21 days ending today
    expect(row('HP M479').state).toBe('low');
    expect(row('HP M479').supplies.find((s) => s.colorant === 'cyan'))
      .toMatchObject({ percent: 12, levelState: 'numeric', runsOutInDays: 11, estimateBasis: { fromPercent: 34, toPercent: 12, spanDays: 21 } });
    expect(fleet.summary).toMatchObject({ low: 1, runsOutSoon: 1, notMonitored: 1 });
  });

  it('sets truncated at the cap', async () => {
    const scope = scopeFor([orgId]);
    expect((await asAcme(() => loadPrinterFleet(scope, { maxRows: 2 })))).toMatchObject({ truncated: true, supplyHistoryTruncated: false });
  });

  it('usage counts a printer polled by two enrollments once', async () => {
    // two enrollments on one asset, same serial, same daily counts 1000 -> 1300
    expect(usageRow('Merged HP')).toMatchObject({ pages: 300 });
    expect(usageRows('Merged HP')).toHaveLength(1);
  });

  it('usage pages per day divide by the elapsed days, not the days that have a reading', async () => {
    // Baseline on day -30, one reading in the window on day -5: 300 pages over 25 days, 1 day covered.
    expect(usageRow('Merged HP')).toMatchObject({ pages: 300, daysCovered: 1, partial: false, pagesPerDay: 12 });
  });

  it('usage keeps two serials on one asset apart', async () => {
    expect(usageRows('Two Serials').map((r) => r.serialNumber).sort()).toEqual(['A', 'B']);
  });

  it('usage includes a paused printer and omits one whose readings start after the window', async () => {
    expect(usageNames()).toContain('Paused HP');
    expect(usageNames()).not.toContain('Brand New');
  });

  it('usage reports a replacement inside the window with its label', async () => {
    expect(usageRow('HP M479').replaced).toEqual([{ label: 'Cyan Toner', on: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) }]);
  });
});

/**
 * Partner-wide reads, where RLS admits two orgs of one partner and only the service's own org predicates decide what
 * is returned: these fail if a predicate is dropped, which the single-org context above cannot show.
 */
describe('networkPrinterFleet service, partner-wide', () => {
  let siblingOrgId: string;
  let partnerCtx: DbAccessContext;

  beforeEach(async () => {
    await seed();
    const sibling = await createOrganization({ partnerId, name: 'Birch' });
    siblingOrgId = sibling.id;
    const site = await createSite({ orgId: siblingOrgId, name: 'Birch HQ' });
    const e = await enroll(siblingOrgId, await asset(siblingOrgId, site.id, 'Birch Laser'));
    await printer(siblingOrgId, e, { serial: 'BL1', lifeCount: 9000 });
    await supply(siblingOrgId, e, '1.1', { description: 'Black Toner', colorant: 'black', level: 5 });
    await levels(siblingOrgId, e, '1.1', [[-22, 5], [-21, 90], [-11, 50], [0, 5]]);
    await counts(siblingOrgId, e, 'BL1', [[-30, 5000], [-10, 7000], [0, 9000]]);
    // A sibling-org enrollment pointing at Acme's unenrolled Epson asset: it must never attach to that asset.
    const stray = await enroll(siblingOrgId, epsonAssetId);
    await printer(siblingOrgId, stray, { serial: 'STRAY', lifeCount: 1 });
    await supply(siblingOrgId, stray, '1.1', { description: 'Black Toner', level: 1 });
    partnerCtx = {
      scope: 'partner', orgId: null, accessibleOrgIds: [orgId, siblingOrgId], accessiblePartnerIds: [partnerId], userId: null,
    };
  });

  const asPartner = <T>(work: () => Promise<T>) => withDbAccessContext(partnerCtx, work);

  it('narrowed to one org with orgId, returns exactly the org-only answer although RLS admits both', async () => {
    const both = scopeFor([orgId, siblingOrgId]);
    const narrowed: PrinterReadScope = { ...both, orgId };
    const fleetNarrowed = await asPartner(() => loadPrinterFleet(narrowed));
    const usageNarrowed = await asPartner(() => loadPrinterUsage(narrowed, { from: USAGE_FROM, to: USAGE_TO }));
    const orgOnly = scopeFor([orgId]);
    const fleetOrgOnly = await asAcme(() => loadPrinterFleet(orgOnly));
    const usageOrgOnly = await asAcme(() => loadPrinterUsage(orgOnly, { from: USAGE_FROM, to: USAGE_TO }));

    expect(fleetNarrowed.printers.every((p) => p.orgId === orgId)).toBe(true);
    expect({ ...fleetNarrowed, generatedAt: '' }).toEqual({ ...fleetOrgOnly, generatedAt: '' });
    expect(usageNarrowed).toEqual(usageOrgOnly);
    expect(usageNarrowed.orgs.map((o) => o.orgId)).toEqual([orgId]);
  });

  it('with an org condition naming only one org, returns no row of the other org RLS admits', async () => {
    const fleetA = await asPartner(() => loadPrinterFleet(scopeFor([orgId])));
    const usageA = await asPartner(() => loadPrinterUsage(scopeFor([orgId]), { from: USAGE_FROM, to: USAGE_TO }));
    expect(fleetA.printers.map((p) => p.name)).not.toContain('Birch Laser');
    expect(usageA.orgs.map((o) => o.orgId)).toEqual([orgId]);
  });

  it('across both orgs, lists the sibling printer and never attaches a cross-org enrollment to an asset', async () => {
    // Control: the sibling data is real and readable in this context.
    const fleetBoth = await asPartner(() => loadPrinterFleet(scopeFor([orgId, siblingOrgId])));
    const birch = fleetBoth.printers.find((p) => p.name === 'Birch Laser');
    expect(birch).toMatchObject({ orgId: siblingOrgId, orgName: 'Birch', state: 'critical' });
    const epson = fleetBoth.printers.find((p) => p.name === 'Epson');
    expect(epson).toMatchObject({ orgId, state: 'not_monitored', serialNumber: null, supplies: [] });
    const usageBoth = await asPartner(() => loadPrinterUsage(scopeFor([orgId, siblingOrgId]), { from: USAGE_FROM, to: USAGE_TO }));
    expect(usageBoth.orgs.map((o) => o.orgName)).toEqual(['Acme', 'Birch']);
  });
});

/**
 * Bounded reads (security review on #13109): a responder that invents supply instances must not make one fleet or
 * usage request load an unbounded number of rows into the API process.
 */
describe('networkPrinterFleet service, bounded reads', () => {
  let siteId: string;

  beforeEach(async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id, name: 'Bounded' });
    orgId = org.id;
    siteId = (await createSite({ orgId, name: 'HQ' })).id;
  });

  it('returns at most 64 supplies per printer, the most recently observed, although the table holds 80', async () => {
    const e = await enroll(orgId, await asset(orgId, siteId, 'Churner'));
    await printer(orgId, e, { serial: 'CH1', lifeCount: 10 });
    // Instance 1.<n> observed n minutes ago: the 64 newest are 1.1 .. 1.64.
    for (let n = 1; n <= 80; n++) {
      await supply(orgId, e, `1.${n}`, { level: 50, observedAt: new Date(Date.now() - n * 60_000) });
    }
    const result = await asAcme(() => loadPrinterFleet(scopeFor([orgId])));
    const supplies = result.printers.find((p) => p.name === 'Churner')!.supplies;
    expect(supplies).toHaveLength(64);
    expect(supplies.map((s) => s.instance).sort()).toEqual(Array.from({ length: 64 }, (_, i) => `1.${i + 1}`).sort());
  });

  it('estimates from the whole history up to its cap, and from none of it past the cap', async () => {
    const e = await enroll(orgId, await asset(orgId, siteId, 'Long History'));
    await printer(orgId, e, { serial: 'LH1', lifeCount: 10 });
    await supply(orgId, e, '1.1', { level: 31 });
    // 31 daily rows, 61 % falling one point a day to 31 %.
    await levels(orgId, e, '1.1', Array.from({ length: 31 }, (_, i) => [i - 30, 61 - i] as [number, number]));
    const result = await asAcme(() => loadPrinterFleet(scopeFor([orgId]), { maxHistoryRows: 31 }));
    expect(result.supplyHistoryTruncated).toBe(false);
    expect(result.printers[0]!.supplies[0]).toMatchObject({
      runsOutInDays: 31, estimateBasis: { fromPercent: 61, toPercent: 31, spanDays: 30 },
    });

    const past = await asAcme(() => loadPrinterFleet(scopeFor([orgId]), { maxHistoryRows: 30 }));
    expect(past.supplyHistoryTruncated).toBe(true);
    expect(past.printers[0]!.supplies[0]).toMatchObject({ percent: 31, runsOutInDays: null, lastReplacedOn: null });
  });

  it('gives every supply the estimate and the replacement date the shared rules give for its daily readings', async () => {
    const e = await enroll(orgId, await asset(orgId, siteId, 'Many Shapes'));
    await printer(orgId, e, { serial: 'MS1', lifeCount: 10 });
    // A fixed pseudo-random walk: falls, small rises, refills, gaps, sentinels and odd capacities.
    let state = 7;
    const next = (n: number) => { state = (state * 1103515245 + 12345) % 2147483648; return Math.floor((state / 2147483648) * n); };
    const rows: Array<typeof networkPrinterSupplyDailyReadings.$inferInsert> = [];
    const expected = new Map<string, { days: number | null; replaced: string | null }>();
    for (let n = 1; n <= 60; n++) {
      const instance = `1.${n}`;
      const maxCapacity = [100, 100, 700, 3000, 13][n % 5]!;
      let share = 40 + next(60);
      const points: DailyPercentPoint[] = [];
      for (let offset = -32; offset <= 0; offset++) {
        if (next(10) < 3) continue;
        const roll = next(40);
        share = roll === 0 ? 95 : roll < 4 ? Math.min(100, share + next(16)) : Math.max(0, share - next(4));
        const level = roll === 5 ? -3 : roll === 6 ? null : Math.round((share / 100) * maxCapacity);
        rows.push({ snmpDeviceId: e, orgId, supplyInstance: instance, readingDate: day(offset), level, maxCapacity });
        if (offset >= -30) points.push({ date: day(offset), percent: supplyPercent(level, maxCapacity) });
      }
      await supply(orgId, e, instance, { level: Math.round((share / 100) * maxCapacity), max: maxCapacity });
      expected.set(instance, { days: estimateRunOut(points)?.days ?? null, replaced: detectReplacements(points).at(-1) ?? null });
    }
    await getTestDb().insert(networkPrinterSupplyDailyReadings).values(rows);

    const result = await asAcme(() => loadPrinterFleet(scopeFor([orgId])));
    const got = new Map(result.printers[0]!.supplies.map((s) => [s.instance, { days: s.runsOutInDays, replaced: s.lastReplacedOn }]));
    expect(got.size).toBe(60);
    expect(Object.fromEntries(got)).toEqual(Object.fromEntries(expected));
    // The walk has to reach both outcomes to prove anything.
    const all = [...expected.values()];
    expect(all.filter((x) => x.days !== null).length).toBeGreaterThan(10);
    expect(all.filter((x) => x.days === null).length).toBeGreaterThan(5);
    expect(all.filter((x) => x.replaced !== null).length).toBeGreaterThan(10);
  });

  it('with the history cap exceeded, says so apart from the list of printers and gives no supply an estimate', async () => {
    const e = await enroll(orgId, await asset(orgId, siteId, 'Fast Burner'));
    await printer(orgId, e, { serial: 'FB1', lifeCount: 10 });
    await supply(orgId, e, '1.1', { description: 'Black Toner', colorant: 'black', level: 30 });
    // 5 % -> 90 % (a replacement), then 90 % -> 60 % -> 30 % over 14 days: runs out in 7 days.
    await levels(orgId, e, '1.1', [[-15, 5], [-14, 90], [-7, 60], [0, 30]]);

    // Control: under the cap the estimate is there and drives the state.
    const full = await asAcme(() => loadPrinterFleet(scopeFor([orgId])));
    expect(full).toMatchObject({ truncated: false, supplyHistoryTruncated: false });
    expect(full.printers.find((p) => p.name === 'Fast Burner')).toMatchObject({ state: 'critical' });
    expect(full.printers.find((p) => p.name === 'Fast Burner')!.supplies[0]).toMatchObject({ runsOutInDays: 7 });
    expect(full.printers.find((p) => p.name === 'Fast Burner')!.supplies[0]!.lastReplacedOn).not.toBeNull();

    const capped = await asAcme(() => loadPrinterFleet(scopeFor([orgId]), { maxHistoryRows: 2 }));
    expect(capped).toMatchObject({ truncated: false, supplyHistoryTruncated: true });
    const row = capped.printers.find((p) => p.name === 'Fast Burner')!;
    expect(row.supplies[0]).toMatchObject({ percent: 30, runsOutInDays: null, estimateBasis: null, lastReplacedOn: null });
    // State without estimates: 30 % alone is ok.
    expect(row.state).toBe('ok');
    expect(capped.summary.runsOutSoon).toBe(0);
  });

  describe('with the supply history not read', () => {
    beforeEach(async () => {
      const e = await enroll(orgId, await asset(orgId, siteId, 'Fast Burner'));
      await printer(orgId, e, { serial: 'FB1', lifeCount: 1300 });
      await supply(orgId, e, '1.1', { description: 'Black Toner', colorant: 'black', level: 30 });
      await levels(orgId, e, '1.1', [[-14, 90], [-7, 60], [0, 30]]);
      await counts(orgId, e, 'FB1', [[-30, 1000], [0, 1300]]);
    });
    afterEach(clearStatementFaults);

    it('cancelled by the statement timeout: the printers stand without estimates, and the transaction goes on', async () => {
      // Another session holds the history table, so only the statement that reads it runs into the limit.
      const result = await getTestDb().transaction(async (other) => {
        await other.execute(sql`LOCK TABLE network_printer_supply_daily_readings IN ACCESS EXCLUSIVE MODE`);
        return asAcme(async () => {
          await db.execute(sql`SELECT set_config('statement_timeout', '500', true)`);
          const loaded = await loadPrinterFleet(scopeFor([orgId]));
          await db.execute(sql`SELECT 1`);
          return loaded;
        });
      });
      expect(result).toMatchObject({ truncated: false, supplyHistoryTruncated: true });
      expect(result.printers[0]).toMatchObject({ name: 'Fast Burner', pages30d: 300 });
      expect(result.printers[0]!.supplies[0]).toMatchObject({ percent: 30, runsOutInDays: null, lastReplacedOn: null });
    });

    it('any other failure still fails the read', async () => {
      await failStatementsOn('network_printer_supply_daily_readings');
      await expect(asAcme(() => loadPrinterFleet(scopeFor([orgId])))).rejects.toThrow();
    });
  });

  it('usage refuses a range whose daily counts exceed the history cap, and drops replacements past it', async () => {
    const e = await enroll(orgId, await asset(orgId, siteId, 'Busy'));
    await printer(orgId, e, { serial: 'B1', lifeCount: 1300 });
    await supply(orgId, e, '1.1', { description: 'Black Toner', level: 30 });
    await counts(orgId, e, 'B1', [[-30, 1000], [-10, 1150], [-5, 1300]]);
    await levels(orgId, e, '1.1', [[-20, 5], [-19, 90], [-12, 60], [-6, 30], [-4, 20]]);
    const range = { from: USAGE_FROM, to: USAGE_TO };

    // Control: under the cap the replacement is reported.
    const full = await asAcme(() => loadPrinterUsage(scopeFor([orgId]), range));
    expect(full.truncated).toBe(false);
    expect(full.orgs[0]!.printers[0]!.replaced).toHaveLength(1);

    await expect(asAcme(() => loadPrinterUsage(scopeFor([orgId]), range, { maxHistoryRows: 2 })))
      .rejects.toBeInstanceOf(PrinterUsageRangeTooLargeError);

    // 3 count rows fit under 4; the 5 level rows do not: pages stand, replacements are dropped.
    const partial = await asAcme(() => loadPrinterUsage(scopeFor([orgId]), range, { maxHistoryRows: 4 }));
    expect(partial.truncated).toBe(true);
    expect(partial.orgs[0]!.printers[0]).toMatchObject({ pages: 300, replaced: [] });
  });
});
