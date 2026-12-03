# Printer Supplies W02 — Derivations and API Reads Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Two tenant-scoped reads, `GET /monitoring/printers` and `GET /monitoring/printers/usage`, that
return every printer in the caller's scope with state, supplies, run-out estimates and page totals.

**Architecture:** Pure functions in `packages/shared` turn daily readings into replacements, run-out
estimates, page series and a printer state. An API service loads assets, enrollments, current rows and
history in a handful of scoped queries and applies those functions. A thin Hono route resolves org and
site scope and calls the service.

**Tech Stack:** TypeScript, `packages/shared`, Hono, Drizzle, zod, Vitest (unit + integration).

**Spec:** `docs/superpowers/specs/monitoring/2026-12-03-printer-supplies-dashboard-design.md` §6, §7.
Index: [2026-12-03-printer-supplies.md](2026-12-03-printer-supplies.md). Depends on W01b.

## Global Constraints

- Rigor: high. Tenant-scoped read with a partner-wide mode.
- Gate: `authMiddleware`, `requireScope('organization', 'partner', 'system')`,
  `requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action)`.
- Reads run in the request's `withDbAccessContext`. No system-context escalation.
- **Org scope is an explicit predicate on every table read**, from `resolveAnalyticsOrgScope`
  (`apps/api/src/routes/analyticsQueryScope.ts:47`). Do not use `resolveOrgIdForAuth`: it returns 400 for a
  partner with several orgs and no `orgId`, which is the page's default view.
- System scope with no `orgId` returns 400. Its `orgCondition` is `undefined` and would scan every tenant.
- **Site restriction is always applied** through `discovered_assets.site_id` for a caller with
  `permissions.allowedSiteIds`. An empty list returns an empty response, never everything.
- Thresholds are the constants in `PRINTER_THRESHOLDS`: low 20 %, critical 10 %, soon 14 days, urgent
  7 days, replacement rise 15 points, estimate window 30 days with a 7-day span, 3 points and a 2-point
  fall, estimate cap 180 days, 200,000 pages per day, retired after 24 hours, baseline lookback 35 days.
- Dates are UTC `YYYY-MM-DD` strings. A usage range is inclusive and at most 366 days.
- `stateReason` and every other enum-like field is a machine value. No display strings in the API.
- Fleet cap: 2,000 printers, `truncated: true` beyond it.

## Review Focus

- **A printer that was switched off for a week.** The estimate must use elapsed days, not the number of
  points. Pinned in Task 1 (`uses elapsed days across a gap`).
- **A printer with no page counter.** Expect `pages30d: null`, not `0`. Pinned in Task 3.
- **A usage window that ends before a printer's first reading.** Expect no row for it, not a zero row.
  Pinned in Task 1 and Task 3.
- **A sentinel-only printer whose own low-toner flag is set.** Expect state `low`. Pinned in Task 1.
- **A site-restricted user who sends no `siteId`.** Expect only their sites on both endpoints. Pinned in
  Task 4.

---

### Task 1: Shared derivations and response types

**Files:**
- Create: `packages/shared/src/utils/printerDerivations.ts`
- Create: `packages/shared/src/utils/printerDerivations.test.ts`
- Create: `packages/shared/src/types/networkPrinters.ts`
- Modify: `packages/shared/src/utils/index.ts`, `packages/shared/src/types/index.ts` (barrel exports)

**Interfaces:**
- Consumes: `SupplyKind`, `SupplyLevelState` (W01b).
- Produces:

```ts
// utils/printerDerivations.ts
export const PRINTER_THRESHOLDS = { lowPercent: 20, criticalPercent: 10, soonDays: 14, urgentDays: 7,
  replacementRisePoints: 15, estimateWindowDays: 30, estimateMinSpanDays: 7, estimateMinPoints: 3,
  estimateMinFallPoints: 2, estimateCapDays: 180, maxPagesPerDay: 200_000, retiredAfterHours: 24,
  baselineLookbackDays: 35 } as const;

export type DailyPercentPoint = { date: string; percent: number | null };
export function detectReplacements(points: readonly DailyPercentPoint[]): string[];
export type RunOutEstimate = { days: number; capped: boolean; fromPercent: number; toPercent: number; spanDays: number };
export function estimateRunOut(points: readonly DailyPercentPoint[]): RunOutEstimate | null;

export type DailyCountRow = { date: string; lifeCount: number | null; serialNumber: string | null };
export type PageSeries = { serialNumber: string | null; points: Array<{ date: string; lifeCount: number }> };
export function buildPageSeries(rows: readonly DailyCountRow[]): PageSeries[];
export type PageBreak = { kind: 'reset' | 'implausible_jump'; on: string };
export type PagesResult = { pages: number; startCount: number | null; endCount: number | null;
  daysCovered: number; partial: boolean; firstReadingOn: string | null; breaks: PageBreak[] };
export function pagesInWindow(series: PageSeries, from: string, to: string): PagesResult;

export type PrinterState = 'not_monitored' | 'not_reporting' | 'no_supply_data' | 'critical' | 'low' | 'ok';
export function derivePrinterState(input: { hasEnrollment: boolean; hasPrinterData: boolean;
  collectionStatus: string | null; supplies: ReadonlyArray<{ percent: number | null; runsOutInDays: number | null }>;
  errors: readonly string[] }): { state: PrinterState; reason: string | null };
export function isRetiredSupply(supplyObservedAt: string | Date, printerObservedAt: string | Date): boolean;
```

```ts
// types/networkPrinters.ts
export interface PrinterSupplyView { instance: string; label: string; colorant: string | null; type: string | null;
  kind: SupplyKind; percent: number | null; levelState: SupplyLevelState; runsOutInDays: number | null;
  runsOutCapped: boolean; estimateBasis: { fromPercent: number; toPercent: number; spanDays: number } | null;
  lastReplacedOn: string | null }
export interface PrinterFleetRow { assetId: string; name: string; orgId: string; orgName: string; siteId: string;
  siteName: string | null; ipAddress: string | null; manufacturer: string | null; model: string | null;
  serialNumber: string | null; state: PrinterState; stateReason: string | null; lastPolledAt: string | null;
  lifeCount: number | null; pages30d: number | null; pages30dPartial: boolean; errors: string[];
  supplies: PrinterSupplyView[] }
export interface PrinterFleetSummary { monitored: number; low: number; critical: number; runsOutSoon: number;
  notReporting: number; notMonitored: number }
export interface PrinterFleetResponse { generatedAt: string; truncated: boolean; summary: PrinterFleetSummary;
  printers: PrinterFleetRow[] }
export interface PrinterUsageRow { assetId: string; name: string; siteName: string | null; serialNumber: string | null;
  startCount: number | null; endCount: number | null; pages: number; pagesPerDay: number | null; daysCovered: number;
  partial: boolean; firstReadingOn: string | null; breaks: PageBreak[]; replaced: Array<{ label: string; on: string }> }
export interface PrinterUsageOrg { orgId: string; orgName: string; totalPages: number; printerCount: number;
  replacements: number; printers: PrinterUsageRow[] }
export interface PrinterUsageResponse { range: { from: string; to: string; days: number }; truncated: boolean;
  orgs: PrinterUsageOrg[] }
```

Rules the signatures do not determine:

- **`detectReplacements`**: over numeric points in date order, a date is a replacement when its percent
  is at least 15 above the previous numeric point's.
- **`estimateRunOut`**: numeric points only; keep the points from the last replacement date onward;
  need at least 3 points, at least 7 days between the first and last **dates**, and a fall of at least 2.
  `rate = fall / spanDays`; `days = floor(last / rate)`; above 180 return `days: 180, capped: true`.
- **`buildPageSeries`**: drop rows with a null count. With zero or one distinct non-null serial, one
  series holding every row (serial is that one, or null). With two or more, one series per serial plus
  one for the null-serial rows if any. One point per date, the highest count, sorted by date.
- **`pagesInWindow`**: the baseline is the last point before `from`; without one it is the first point
  inside the window, and `partial` is true when that point is later than `from`. Walk the in-window
  points after the baseline; with `elapsed` the days since the previous point and
  `cap = 200_000 * elapsed`: a difference in `0..cap` is added; above `cap` adds 0 and records
  `implausible_jump`; a negative difference is a reset, which adds the new count and records `reset`
  when the new count is within `cap`, and otherwise adds 0 and records `implausible_jump`.
  `daysCovered` counts points with `from <= date <= to`. `startCount` is the baseline's count and
  `endCount` the last in-window point's. No in-window points: `pages: 0`, `daysCovered: 0`, `partial: true`.
- **`derivePrinterState`**, first match wins: no enrollment → `not_monitored`. Status `'paused'` →
  `not_reporting` with reason `'paused'` when there is printer data, else `not_monitored`. Any status
  other than `'ok'` → `not_reporting` with that status as the reason. No supplies → `no_supply_data`.
  A percent ≤ 10, an estimate ≤ 7, or error `'noToner'` → `critical`. A percent ≤ 20, an estimate ≤ 14,
  or error `'lowToner'` → `low`. Else `ok`.
- **`isRetiredSupply`**: true when the supply was last observed more than 24 hours before the printer.

- [ ] **Step 1: Write the failing tests**

```ts
const p = (date: string, percent: number | null): DailyPercentPoint => ({ date, percent });
const c = (date: string, lifeCount: number | null, serialNumber: string | null = 'A'): DailyCountRow => ({ date, lifeCount, serialNumber });

describe('detectReplacements', () => {
  it('flags a rise of 15 or more and ignores noise and sentinels', () => {
    expect(detectReplacements([p('2026-11-01', 10), p('2026-11-02', 13), p('2026-11-03', null),
      p('2026-11-04', 28), p('2026-11-05', 100)])).toEqual(['2026-11-04', '2026-11-05']);
  });
});

describe('estimateRunOut', () => {
  it('fits a line through level history', () => {
    expect(estimateRunOut([p('2026-11-01', 34), p('2026-11-11', 23), p('2026-11-22', 12)]))
      .toEqual({ days: 11, capped: false, fromPercent: 34, toPercent: 12, spanDays: 21 });
  });
  it('uses elapsed days across a gap', () => {
    expect(estimateRunOut([p('2026-11-01', 50), p('2026-11-02', 49), p('2026-11-21', 30)])?.days).toBe(30);
  });
  it.each([
    ['fewer than 3 points', [p('2026-11-01', 50), p('2026-11-20', 30)]],
    ['a span under 7 days', [p('2026-11-01', 50), p('2026-11-03', 45), p('2026-11-06', 40)]],
    ['a fall under 2 points', [p('2026-11-01', 50), p('2026-11-10', 50), p('2026-11-20', 49)]],
    ['a rising level', [p('2026-11-01', 40), p('2026-11-10', 45), p('2026-11-20', 50)]],
    ['only sentinels', [p('2026-11-01', null), p('2026-11-10', null), p('2026-11-20', null)]],
  ])('returns null for %s', (_name, points) => expect(estimateRunOut(points)).toBeNull());
  it('restarts after a replacement', () => {
    expect(estimateRunOut([p('2026-11-01', 20), p('2026-11-05', 5), p('2026-11-06', 100),
      p('2026-11-10', 96), p('2026-11-20', 86)])).toMatchObject({ fromPercent: 100, toPercent: 86, spanDays: 14, days: 86 });
  });
  it('caps at 180 days', () => {
    expect(estimateRunOut([p('2026-11-01', 100), p('2026-11-10', 99), p('2026-11-21', 98)]))
      .toMatchObject({ days: 180, capped: true });
  });
});

describe('buildPageSeries', () => {
  it('pools one serial across enrollments and keeps the highest count per day', () => {
    expect(buildPageSeries([c('2026-11-01', 100), c('2026-11-01', 98), c('2026-11-02', 150)]))
      .toEqual([{ serialNumber: 'A', points: [{ date: '2026-11-01', lifeCount: 100 }, { date: '2026-11-02', lifeCount: 150 }] }]);
  });
  it('folds rows with no serial into the only serial', () => {
    expect(buildPageSeries([c('2026-11-01', 100, null), c('2026-11-02', 150, 'A')])).toHaveLength(1);
  });
  it('keeps different serials apart', () => {
    expect(buildPageSeries([c('2026-11-01', 100, 'A'), c('2026-11-01', 9000, 'B')]).map((s) => s.serialNumber).sort())
      .toEqual(['A', 'B']);
  });
  it('drops rows with no count', () => {
    expect(buildPageSeries([c('2026-11-01', null)])).toEqual([]);
  });
});

describe('pagesInWindow', () => {
  const series = (pts: Array<[string, number]>): PageSeries => ({ serialNumber: 'A', points: pts.map(([date, lifeCount]) => ({ date, lifeCount })) });
  it('differences from the last reading before the window', () => {
    expect(pagesInWindow(series([['2026-10-31', 1000], ['2026-11-01', 1100], ['2026-11-30', 1300]]), '2026-11-01', '2026-11-30'))
      .toEqual({ pages: 300, startCount: 1000, endCount: 1300, daysCovered: 2, partial: false, firstReadingOn: '2026-10-31', breaks: [] });
  });
  it('is partial when readings begin inside the window', () => {
    expect(pagesInWindow(series([['2026-11-22', 9112], ['2026-11-30', 9560]]), '2026-11-01', '2026-11-30'))
      .toMatchObject({ pages: 448, startCount: 9112, partial: true, daysCovered: 2, firstReadingOn: '2026-11-22' });
  });
  it('counts the new value after a reset and reports it', () => {
    expect(pagesInWindow(series([['2026-11-01', 5000], ['2026-11-02', 120]]), '2026-11-02', '2026-11-02'))
      .toMatchObject({ pages: 120, breaks: [{ kind: 'reset', on: '2026-11-02' }] });
  });
  it('counts nothing for a jump over 200,000 pages a day, up or down', () => {
    expect(pagesInWindow(series([['2026-11-01', 5000], ['2026-11-02', 4_000_000]]), '2026-11-02', '2026-11-02'))
      .toMatchObject({ pages: 0, breaks: [{ kind: 'implausible_jump', on: '2026-11-02' }] });
    expect(pagesInWindow(series([['2026-11-01', 9_000_000], ['2026-11-02', 8_999_995]]), '2026-11-02', '2026-11-02'))
      .toMatchObject({ pages: 0, breaks: [{ kind: 'implausible_jump', on: '2026-11-02' }] });
  });
  it('allows a large jump spread over many days', () => {
    expect(pagesInWindow(series([['2026-11-01', 0], ['2026-11-11', 500_000]]), '2026-11-02', '2026-11-30').pages).toBe(500_000);
  });
  it('has nothing to report for a window before the first reading', () => {
    expect(pagesInWindow(series([['2026-12-01', 10]]), '2026-11-01', '2026-11-30'))
      .toMatchObject({ pages: 0, daysCovered: 0, partial: true, endCount: null });
  });
});

describe('derivePrinterState', () => {
  const base = { hasEnrollment: true, hasPrinterData: true, collectionStatus: 'ok', supplies: [{ percent: 60, runsOutInDays: null }], errors: [] };
  it.each([
    [{ ...base, hasEnrollment: false }, 'not_monitored', null],
    [{ ...base, collectionStatus: 'paused' }, 'not_reporting', 'paused'],
    [{ ...base, collectionStatus: 'paused', hasPrinterData: false }, 'not_monitored', null],
    [{ ...base, collectionStatus: 'failing' }, 'not_reporting', 'failing'],
    [{ ...base, supplies: [] }, 'no_supply_data', null],
    [{ ...base, supplies: [{ percent: 10, runsOutInDays: null }] }, 'critical', null],
    [{ ...base, supplies: [{ percent: 60, runsOutInDays: 7 }] }, 'critical', null],
    [{ ...base, errors: ['noToner'] }, 'critical', null],
    [{ ...base, supplies: [{ percent: 20, runsOutInDays: null }] }, 'low', null],
    [{ ...base, supplies: [{ percent: 60, runsOutInDays: 14 }] }, 'low', null],
    [{ ...base, supplies: [{ percent: null, runsOutInDays: null }], errors: ['lowToner'] }, 'low', null],
    [base, 'ok', null],
  ])('%#', (input, state, reason) => expect(derivePrinterState(input)).toEqual({ state, reason }));
});

describe('isRetiredSupply', () => {
  it('retires a supply last seen more than 24 hours before its printer', () => {
    expect(isRetiredSupply('2026-12-01T09:59:00Z', '2026-12-02T10:00:00Z')).toBe(true);
    expect(isRetiredSupply('2026-12-01T10:00:00Z', '2026-12-02T10:00:00Z')).toBe(false);
    expect(isRetiredSupply('2026-12-02T10:00:00Z', '2026-12-02T10:00:00Z')).toBe(false);
  });
});
```

- [ ] **Step 2: Run and watch it fail**

Run: `cd packages/shared && npx vitest run src/utils/printerDerivations.test.ts`
Expected: FAIL, cannot resolve `./printerDerivations`.

- [ ] **Step 3: Implement both files to the Interfaces block and the rules, and export them from the barrels**

- [ ] **Step 4: Run the tests**

Run: `cd packages/shared && npx vitest run src/utils/printerDerivations.test.ts src/browserSafeBarrel.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/shared/src/utils/printerDerivations.ts packages/shared/src/utils/printerDerivations.test.ts \
  packages/shared/src/types/networkPrinters.ts packages/shared/src/utils/index.ts packages/shared/src/types/index.ts
git commit -m "feat(monitoring): printer run-out, page and state derivations (#13018 W02)"
```

---

### Task 2: Device-level collection status as a function

**Files:**
- Modify: `apps/api/src/services/snmpCollectionState.ts` (lines 116–122)
- Modify: `apps/api/src/services/snmpCollectionState.test.ts`

**Interfaces:**
- Produces: `export function deriveDeviceCollectionStatus(device: { isActive: boolean; lastStatus: string | null; lastPolled: Date | string | null } | null): CollectionStatus`.
  `deriveCollection` calls it; its own output is unchanged.

- [ ] **Step 1: Write the failing test**

```ts
it.each([
  [null, 'never_polled'],
  [{ isActive: false, lastStatus: 'online', lastPolled: new Date() }, 'paused'],
  [{ isActive: true, lastStatus: 'online', lastPolled: new Date() }, 'ok'],
  [{ isActive: true, lastStatus: 'offline', lastPolled: new Date() }, 'failing'],
  [{ isActive: true, lastStatus: 'no_template', lastPolled: null }, 'no_template'],
  [{ isActive: true, lastStatus: 'asset_missing', lastPolled: null }, 'asset_moved'],
  [{ isActive: true, lastStatus: null, lastPolled: null }, 'never_polled'],
  [{ isActive: true, lastStatus: null, lastPolled: new Date() }, 'ok'],
])('deriveDeviceCollectionStatus(%j) is %s', (device, status) => {
  expect(deriveDeviceCollectionStatus(device)).toBe(status);
});
```

- [ ] **Step 2: Run and watch it fail**

Run: `cd apps/api && npx vitest run src/services/snmpCollectionState.test.ts`
Expected: FAIL, `deriveDeviceCollectionStatus` is not exported.

- [ ] **Step 3: Extract the expression at lines 116–122 into the exported function and call it from `deriveCollection`**

- [ ] **Step 4: Run the file**

Run: `cd apps/api && npx vitest run src/services/snmpCollectionState.test.ts`
Expected: PASS, including every existing `deriveCollection` test unchanged.

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/services/snmpCollectionState.ts apps/api/src/services/snmpCollectionState.test.ts
git commit -m "refactor(monitoring): export device-level SNMP collection status (#13018 W02)"
```

---

### Task 3: Fleet and usage service

**Files:**
- Create: `apps/api/src/services/networkPrinterFleet.ts`
- Test: `apps/api/src/__tests__/integration/networkPrinterFleetService.integration.test.ts`

**Interfaces:**
- Consumes: Task 1, Task 2, W01b decode helpers, the four tables.
- Produces:

```ts
export const PRINTER_FLEET_MAX_ROWS = 2000;
export type PrinterReadScope = { orgCondition: (column: PgColumn) => SQL | undefined; orgId: string | null;
  siteId: string | null; allowedSiteIds: string[] | undefined };
export async function loadPrinterFleet(scope: PrinterReadScope, opts?: { now?: Date; maxRows?: number }): Promise<PrinterFleetResponse>;
export async function loadPrinterUsage(scope: PrinterReadScope, range: { from: string; to: string }, opts?: { maxRows?: number }): Promise<PrinterUsageResponse>;
```

Every query below carries `scope.orgCondition(<that table's org column>)` and, when `scope.orgId` is
set, equality on it. The site predicate is `siteId` equality when sent, else
`inArray(discoveredAssets.siteId, allowedSiteIds)` when the caller is restricted.

**`loadPrinterFleet`**

1. Assets: `discovered_assets` joined to `organizations` and `sites` (join shape:
   `routes/oemUpdates/fleet.ts:156-178`), where the asset is typed `printer` and not dismissed, **or**
   one of its enrollments has a `network_printers` row. Order by org name then asset name. Limit
   `maxRows + 1`; more than `maxRows` sets `truncated` (precedent `routes/connectionHealth.ts:70-80`).
   `name` is the asset's label, else hostname, else IP address.
2. Enrollments: every `snmp_devices` row for those assets. The canonical one per asset is active before
   switched-off, then newest `created_at` (`routes/monitoring.ts:309-318`).
3. Current rows: `network_printers` and `network_printer_supplies` for the canonical enrollments. Drop
   supplies for which `isRetiredSupply` is true.
4. Supply history: `network_printer_supply_daily_readings` for the canonical enrollments from
   `today - 30`. Per supply: `supplyPercent` per day → `estimateRunOut`, `detectReplacements` (last one
   is `lastReplacedOn`).
5. Count history: `network_printer_daily_readings` for **all** of those assets' enrollments from
   `today - 65`. Per asset: `buildPageSeries`, then `pagesInWindow(series, today - 29, today)` summed
   over its series. `pages30d` is `null` when the asset has no series; `pages30dPartial` is true when
   any series is partial. **Compute this per asset before attaching supplies.**
6. Per printer: `deriveDeviceCollectionStatus` on the canonical enrollment, `decodeErrorState` on
   `detected_error_state`, then `derivePrinterState`. `runsOutInDays` and friends come from step 4.
7. Summary: `monitored` = every state except `not_monitored`; `low`, `critical`, `notReporting`,
   `notMonitored` count their states; `runsOutSoon` counts printers with any estimate ≤ 14.

**`loadPrinterUsage`**

1. Daily count rows from `from - 35` to `to`, joined `snmp_devices → discovered_assets → organizations,
   sites`, same scope. Enrollments with no asset are skipped. Switched-off enrollments are included.
2. Per asset: `buildPageSeries`, then `pagesInWindow(series, from, to)`. A series with `daysCovered === 0`
   produces no row. One row per remaining series. `pagesPerDay` is `round(pages / daysCovered)`, or
   `null` when the row is partial.
3. Replacements: supply daily readings from `from - 1` to `to` for the enrollments in play, labelled with
   `supplyLabel` from `network_printer_supplies`; keep dates inside the window.
4. Group by org, ordered by org name then printer name. `totalPages` sums rows, `printerCount` counts
   distinct assets, `replacements` counts replaced entries. Cap rows at `maxRows` with `truncated`.

- [ ] **Step 1: Write the failing integration test**

Seed with direct inserts as admin (`getTestDb()`), not by running polls. `scopeFor(orgIds)` builds a
`PrinterReadScope` whose `orgCondition` is `inArray(column, orgIds)`. Run each call inside
`withDbAccessContext` for the matching org or partner context.

```ts
it('lists a discovered printer with no enrollment as not_monitored', async () => {
  expect(row('Epson')).toMatchObject({ state: 'not_monitored', supplies: [], pages30d: null });
});
it('shows a paused enrollment with data as not_reporting with its last supplies', async () => {
  expect(row('Paused HP')).toMatchObject({ state: 'not_reporting', stateReason: 'paused' });
  expect(row('Paused HP').supplies).toHaveLength(1);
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
  expect((await loadPrinterFleet(scope, { maxRows: 2 })).truncated).toBe(true);
});
it('usage counts a printer polled by two enrollments once', async () => {
  // two enrollments on one asset, same serial, same daily counts 1000 -> 1300
  expect(usageRow('Merged HP')).toMatchObject({ pages: 300 });
  expect(usageRows('Merged HP')).toHaveLength(1);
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
```

- [ ] **Step 2: Run and watch it fail**

Run: `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/networkPrinterFleetService.integration.test.ts`
Expected: FAIL, cannot resolve `../../services/networkPrinterFleet`.

- [ ] **Step 3: Implement the service** to the two numbered lists. No `withDbTransaction` or other
savepoint helper inside a `Promise.all` (`dbTransactionPromiseAll.contract.test.ts`).

- [ ] **Step 4: Run the test**

Run: the command from step 2. Expected: PASS, 12 tests.

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/services/networkPrinterFleet.ts apps/api/src/__tests__/integration/networkPrinterFleetService.integration.test.ts
git commit -m "feat(monitoring): printer fleet and usage read model (#13018 W02)"
```

---

### Task 4: Routes

**Files:**
- Create: `apps/api/src/routes/monitoringPrinters.ts`
- Create: `apps/api/src/routes/monitoringPrinters.test.ts`
- Modify: `apps/api/src/index.ts` (add `api.route('/monitoring', monitoringPrintersRoutes);` after line 1116)
- Modify: `apps/api/src/services/mcpCoverage.ts` (one exemption entry, format of the entry at line 459)
- Test: `apps/api/src/__tests__/integration/networkPrinterRoutes.integration.test.ts`

**Interfaces:**
- Consumes: `loadPrinterFleet`, `loadPrinterUsage`, `PrinterReadScope` (Task 3).
- Produces: `export const monitoringPrintersRoutes` with
  `GET /printers?orgId=&siteId=` → `PrinterFleetResponse` and
  `GET /printers/usage?from=&to=&orgId=&siteId=` → `PrinterUsageResponse`.

Handler order, both routes (template `routes/monitoringAssetMetrics.ts:30-49`):

1. `resolveAnalyticsOrgScope(auth, query.orgId)`; not ok → its status and error.
2. `auth.scope === 'system'` and no resolved org → 400 `{ error: 'orgId is required for system scope' }`.
3. `query.siteId` sent, caller restricted, `!canAccessSite(permissions, query.siteId)` → 403
   `{ error: 'Access to this site denied' }`.
4. Caller restricted with an empty `allowedSiteIds` → 200 with an empty response.
5. Usage only: `from` and `to` must be real `YYYY-MM-DD` dates, `from <= to`, and at most 366 days
   inclusive; otherwise 400.
6. Call the service and return its result.

`mcpCoverage` entry: `'monitoringPrinters.ts': { exempt: 'tool_in_later_wave', note: 'Printer supplies fleet and usage reads (#13018); no AI tool in this step (spec §3).' }`.
Use the exemption kind the neighbouring read-only route uses if that name differs. Add a parked-fanout
entry only if `parkedFanout.contract.test.ts` names the new service file; an entry it did not ask for
fails as stale.

- [ ] **Step 1: Write the failing unit test** (service mocked; auth mocked as in `monitoringAssetMetrics.test.ts:13-77`, with `orgCondition` on the mock auth)

```ts
it('returns 400 for system scope with no orgId', async () => { /* status 400 */ });
it('returns 403 when a restricted user asks for another site', async () => {
  const res = await app.request('/printers?siteId=' + OTHER_SITE, { headers: { 'x-restrict-site': MY_SITE } });
  expect(res.status).toBe(403);
  expect(loadPrinterFleet).not.toHaveBeenCalled();
});
it('returns an empty fleet for a restricted user with no sites', async () => {
  const res = await app.request('/printers', { headers: { 'x-restrict-site': '' } });
  expect(await res.json()).toMatchObject({ truncated: false, printers: [], summary: { monitored: 0, notMonitored: 0 } });
});
it('passes the caller site restriction to the service when no siteId is sent', async () => {
  await app.request('/printers', { headers: { 'x-restrict-site': MY_SITE } });
  expect(vi.mocked(loadPrinterFleet).mock.calls[0]![0]).toMatchObject({ siteId: null, allowedSiteIds: [MY_SITE] });
});
it.each([['2026-11-30', '2026-11-01'], ['2026-02-30', '2026-03-01'], ['2025-01-01', '2026-12-31'], ['11/01/2026', '2026-11-30']])(
  'rejects the usage range %s to %s', async (from, to) => {
    expect((await app.request(`/printers/usage?from=${from}&to=${to}`)).status).toBe(400);
  });
it('accepts a single-day usage range', async () => {
  expect((await app.request('/printers/usage?from=2026-11-30&to=2026-11-30')).status).toBe(200);
});
```

- [ ] **Step 2: Run and watch it fail**

Run: `cd apps/api && npx vitest run src/routes/monitoringPrinters.test.ts`
Expected: FAIL, cannot resolve `./monitoringPrinters`.

- [ ] **Step 3: Implement the route file, mount it, add the `mcpCoverage` entry**

- [ ] **Step 4: Write the integration test** (real auth; harness `alertsListServerFilters.integration.test.ts:58-73, 277-286`)

```ts
it('an org user sees only their org', async () => { /* names contain only org A printers */ });
it('a partner user with no org selected sees both orgs with org names', async () => {
  expect(new Set(body.printers.map((p) => p.orgName))).toEqual(new Set(['Acme', 'Birch']));
});
it('a foreign partner sees nothing', async () => { expect(body.printers).toEqual([]); });
it('a site-restricted user sees only their sites on both endpoints without sending siteId', async () => {
  expect(new Set(fleet.printers.map((p) => p.siteId))).toEqual(new Set([mySiteId]));
  expect(usage.orgs.flatMap((o) => o.printers).every((r) => r.siteName === 'HQ')).toBe(true);
});
it('returns 401 without a token', async () => { /* routerAuthGate contract */ });
```

- [ ] **Step 5: Run unit, integration and the route contract tests**

Run:
```bash
cd apps/api && npx vitest run src/routes/monitoringPrinters.test.ts src/__tests__/mcp-coverage.test.ts \
  src/__tests__/parkedFanout.contract.test.ts src/__tests__/routerAuthGate.contract.test.ts
npx vitest run --config vitest.integration.config.ts src/__tests__/integration/networkPrinterRoutes.integration.test.ts
```
Expected: PASS. Then the site-scope coverage step CI runs (`.github/workflows/ci.yml:754`); run the same
command locally. Expected: PASS (the handlers mention `canAccessSite`).

- [ ] **Step 6: Check the partner-wide plan at size**

In the test stack, seed 3,000 printers with 30 days of readings using `generate_series`, then run the
fleet read's history queries through `explainAsBreezeApp` (`src/__tests__/integration/explainAsBreezeApp.ts:124`)
for a partner context.
Expected: no sequential scan over the two daily tables for another tenant's rows, and the whole read
under 500 ms. Paste the plan into the PR. If it is not met, stop and report; the fallback is in spec §14.

- [ ] **Step 7: Run the whole API unit suite, then commit**

Run: `cd apps/api && npx vitest run`
Expected: PASS.

```bash
git add apps/api/src/routes/monitoringPrinters.ts apps/api/src/routes/monitoringPrinters.test.ts apps/api/src/index.ts \
  apps/api/src/services/mcpCoverage.ts apps/api/src/__tests__/integration/networkPrinterRoutes.integration.test.ts
git commit -m "feat(monitoring): GET /monitoring/printers and /monitoring/printers/usage (#13018 W02)"
```

PR body: `Closes #<W03 sub-issue>` and the plan from step 6. Then `pnpm test-stack down`.
