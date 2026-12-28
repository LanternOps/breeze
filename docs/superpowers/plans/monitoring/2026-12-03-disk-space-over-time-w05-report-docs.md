# Disk Space Over Time W05: Hardware Lifecycle storage section, product docs, release notes

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Hardware Lifecycle report gains a Storage section built from the stored forecasts, the
product docs explain the whole feature, the next release's notes tell self-hosters what changes, and the
feature closes.

**Architecture:** A pure builder in `@breeze/shared` turns stored forecast rows (index C4) into a
`storage` block on the existing `HardwareLifecycleSummary` snapshot. The API generator loads those rows
for the report's org and scope and stores the block with the run. The shared PDF renderer and the web
preview draw it; a snapshot without the block (every run stored before this wave) draws nothing. No new
report type, no migration. Docs get one new page and pointers from the pages that already cover each
surface.

**Tech stack:** TypeScript, Drizzle (reads only), jsPDF + jspdf-autotable (shared renderer), React
(web preview), Astro Starlight (MDX).

**Spec:** `docs/superpowers/specs/monitoring/2026-12-03-disk-space-over-time-design.md` (§3 non-goals,
§8.2, §9 "Report", §12).

**Index:** `docs/superpowers/plans/monitoring/2026-12-03-disk-space-over-time.md`. Contracts C3, C4, C5, C6
and C7 are binding; this wave changes none of them. GitHub wave key `W08`.

## Global Constraints

- Starts after W03a and W04 are merged (index row). **The docs task also describes W02b's Storage card
  and W03b's runway list, so in practice W05 starts when all of W01a to W04 are on `main`.** Read the
  merged code for every UI label before writing it into the docs; never copy a label from the spec.
- Reads only the C4 columns of `device_volumes`. A volume is listed only when `forecast_state` says so;
  this wave never recomputes a forecast.
- Space in use is `forecast_total_bytes − forecast_free_bytes` (§8.1: free is what runs out). Need in
  one year: `total − free + pace × 365`; three years: `× 1095`. Pace per month: `pace × 30.4375`.
- Dates: to the day when 90 days out or less, to the month beyond (§8.2). A projected date on or before
  the report day reads "now".
- A forecast with `forecast_uses_estimated = true` carries a `*` and the footnote
  "Estimated: based partly on system-drive measurements from before daily disk history began."
- The report is customer-facing and English-only (`hardwareLifecyclePdf.ts:13-15`). Plain words: "drive",
  not "volume"; no state names, no internal identifiers. ASCII in PDF strings (WinAnsi font).
- Customer portal surfaces are a spec non-goal (§3). See Task 5 and Open question 1 (resolved: the portal
  does not show the Storage section).
- Web: new strings in all eight locales (`en`, `de-DE`, `es-419`, `fr-CA`, `fr-FR`, `it-IT`, `pt-BR`,
  `tr-TR` under `apps/web/src/locales/`); `data-testid` on what a test touches.
- Docs: no em dashes in new prose, no internal hostnames or customer names; example device names are
  generic (`SRV-FILE01`).
- `docs/release-notes/next-release-draft.md` is a merge-queue conflict hot spot: one small block, rebased
  on `origin/main` immediately before enqueueing, re-read after the rebase.

## Open questions (owner), resolved 2026-12-04

Both are closed. The owner's answers: (1) the customer portal does **not** show the Storage section, so
Task 5 stays and `features/portal.mdx` is not changed; (2) virtual machines **are** included in the
Storage section, so Task 2 has no `is_virtual` filter.

1. **Portal.** The Hardware Lifecycle report reaches the customer portal: the portal generates it with
   the same generator (`services/portal/reportsSelfService.ts:657`, type in `PORTAL_REPORT_TYPES` at
   `:241-245`), returns its stored summary to the portal Lifecycle page (`:788`), and renders the portal
   PDF with the same renderer (`:835`). MSP-generated runs of the portal definition are listed there too
   (`portalRunListPredicate`, `:458`). **Default in this plan: keep the section out of every portal read
   (Task 5).** If the owner wants it in, drop Task 5 and add one sentence to `features/portal.mdx`
   instead. Either way, an MSP who emails the report to a customer (`services/reportDelivery.ts`) sends
   the section; that is the MSP's choice.
2. **Virtual machines.** The report leaves virtual devices out of the replacement plan
   (`hardwareLifecycleReport.ts:173`). A VM's drive fills like any other, so the Storage section includes
   VMs by default. One condition to flip if the owner disagrees.

## Review Focus

1. **An old run re-rendered.** A run stored before this release has no `storage` key. Its PDF and
   preview must show no Storage section at all, never "No drives are projected to fill", which would be
   a claim the run never checked. (Task 3 step 1, Task 4 step 1)
2. **Nothing computed yet.** In the first weeks after upgrade, or for an org whose nightly job has not
   run, every `forecast_state` is null or `insufficient_history`. The section must say forecasts are not
   available yet or how many drives are still gathering history, not that nothing will fill.
   (Task 1 step 1, Task 3 step 1)
3. **A site-restricted reader, or a report limited to some sites.** Drives on devices at other sites, on
   decommissioned devices or in another org must not appear in any list or count. (Task 2 step 4)
4. **Large drives and long names.** An 8 TB NAS volume reads "7.3 TB", not "7450.6 GB"; a 255-character
   Linux mount point or device name stays inside the page at US Letter. (Task 1 step 1, Task 3 step 1)
5. **A stale forecast.** If the nightly job stopped days ago, a projected date can be in the past. It
   reads "now", never a negative day count, and the section states the day the projections were made.
   (Task 1 step 1, Task 3 step 1)

## File structure

| File | Change |
|---|---|
| `packages/shared/src/types/hardwareLifecycleReport.ts` | Add `HardwareLifecycleStorageRow`, `HardwareLifecycleStorageSection`, optional `storage` on the summary. |
| `packages/shared/src/utils/hardwareLifecycleStorage.ts` (+ `.test.ts`) | Create. Pure builder and formatters. Export from `utils/index.ts`. |
| `apps/api/src/services/hardwareLifecycleStorage.ts` | Create. The one database read. |
| `apps/api/src/services/hardwareLifecycleReport.ts` (+ `.test.ts`) | Wire the section into the summary and `emptySummary`. |
| `apps/api/src/__tests__/integration/hardwareLifecycleStorage.integration.test.ts` | Create. Scope proof on real Postgres. |
| `packages/shared/src/reportPdf/hardwareLifecycleStoragePdf.ts` | Create. The PDF section (the parent renderer is already 660 lines). |
| `packages/shared/src/reportPdf/hardwareLifecyclePdf.ts` | Call it between "Other equipment" (`:593`) and "What we recommend" (`:608`). |
| `packages/shared/src/reportPdf/reportPdf.hardwareLifecycle.test.ts`, `reportPdf.letterOverflow.test.ts` | New cases; storage in the fixture at `:77`. |
| `apps/web/src/components/reports/HardwareLifecycleStoragePreview.tsx` (+ `ReportPreview.hardwareLifecycle.test.tsx`) | Create; mounted in the lifecycle block of `ReportPreview.tsx:266-300`. |
| `apps/web/src/locales/*/reports.json` (8) | Keys under `reports.reportPreview.lifecycle.storage`. |
| `apps/api/src/services/portal/reportsSelfService.ts` (+ `.test.ts`) | Task 5 (question 1 resolved 2026-12-04: keep the section out of the portal). |
| `apps/docs/src/content/docs/…`, `apps/docs/astro.config.mjs`, `apps/api/src/data/docsIndex.json` | Task 6. |
| `docs/release-notes/next-release-draft.md` | Task 7. |

---

### Task 1: Shared storage section builder

**Files:** modify `packages/shared/src/types/hardwareLifecycleReport.ts`; create
`packages/shared/src/utils/hardwareLifecycleStorage.ts` and `.test.ts`; export from
`packages/shared/src/utils/index.ts`.

**Interfaces:**
- Consumes: C4 column meanings; `monthYear` from `utils/hardwareLifecycle.ts:391`.
- Produces:

```ts
// types/hardwareLifecycleReport.ts
export type HardwareLifecycleStorageRow = {
  volumeId: string; deviceId: string; deviceName: string; site: string | null;
  mountPoint: string; totalBytes: number; inUseBytes: number;
  paceBytesPerDay: number; projectedFullOn: string | null;   // null: beyond three years
  needBytes1y: number; needBytes3y: number; estimated: boolean;
};
export type HardwareLifecycleStorageSection = {
  forecastsComputedFor: string | null;   // newest forecast_computed_for in scope; null = none yet
  within90: HardwareLifecycleStorageRow[];       // growing, full on or before today + 90
  within180: HardwareLifecycleStorageRow[];      // growing, today + 91 .. today + 180
  fastestGrowers: HardwareLifecycleStorageRow[]; // growing or stable, pace > 0, in neither list
  totals: { within90: number; within180: number; fastestGrowers: number };
  gatheringCount: number;                        // forecast_state = 'insufficient_history'
};
// HardwareLifecycleSummary gains:  storage?: HardwareLifecycleStorageSection;

// utils/hardwareLifecycleStorage.ts
export const STORAGE_LIST_CAP = 25;
export const FASTEST_GROWERS_CAP = 10;
export const DAYS_PER_MONTH = 30.4375;
export type StoredVolumeForecast = {
  volumeId: string; deviceId: string; deviceName: string; site: string | null; mountPoint: string;
  forecastState: string | null; paceBytesPerDay: number | null; projectedFullOn: string | null;
  forecastUsesEstimated: boolean | null; forecastComputedFor: string | null;
  forecastTotalBytes: number | null; forecastFreeBytes: number | null;
};
export function buildStorageSection(rows: readonly StoredVolumeForecast[], today: string): HardwareLifecycleStorageSection;
export function formatStorageBytes(bytes: number): string;          // "238 GB", "1.8 TB"
export function formatPacePerMonth(paceBytesPerDay: number): string; // "+4.2 GB/month"
export function storageFullDateLabel(projectedFullOn: string | null, today: string): string;
```

- [ ] **Step 1: Write the failing tests** in `hardwareLifecycleStorage.test.ts`, `today = '2026-12-03'`:
  - `buildStorageSection([], today)` → `forecastsComputedFor: null`, all lists empty, all totals 0,
    `gatheringCount: 0`.
  - Rows only in `insufficient_history` → `gatheringCount` equals their count, lists empty,
    `forecastsComputedFor` set (review focus 2).
  - Banding: growing rows full on `2026-12-20`, `2027-03-03` (day 90), `2027-03-04` (day 91),
    `2027-06-01` (day 180), `2027-06-02` → the first two in `within90`, the next two in `within180`, the
    last in `fastestGrowers`; no `volumeId` in two lists.
  - A `variable` or `stale` row is in no list; a `stable` row with pace `0` or negative is in no list; a
    `stable` row with positive pace and `projectedFullOn: null` is in `fastestGrowers`.
  - Ordering: lists by `projectedFullOn` ascending then `deviceName`; growers by pace descending.
  - Caps: 30 rows due within 90 days → `within90.length === 25`, `totals.within90 === 30`.
  - Arithmetic: total `256e9`, free `56e9`, pace `1e9` → `inUseBytes 200e9`, `needBytes1y 565e9`,
    `needBytes3y 1295e9`. `forecastUsesEstimated: true` → `estimated: true`; `null` → `false`.
  - A growing row with any of total, free, pace or projected date null is skipped, not thrown on.
  - `forecastsComputedFor` is the newest `forecastComputedFor` across rows.
  - `formatStorageBytes(238 * 2**30) === '238 GB'`, `formatStorageBytes(8e12) === '7.3 TB'`
    (TiB above 1024 GiB, one decimal, trailing `.0` dropped) (review focus 4).
  - `formatPacePerMonth(4.2 * 2 ** 30 / DAYS_PER_MONTH) === '+4.2 GB/month'`.
  - `storageFullDateLabel('2027-01-14', today) === '14 Jan 2027 (in 42 days)'`;
    `storageFullDateLabel('2027-09-01', today) === 'Sep 2027'`; `storageFullDateLabel('2026-11-30', today)`
    and `('2026-12-03', today)` both `=== 'now'` (review focus 5); `storageFullDateLabel(null, today) ===
    'beyond 3 years'`.
- [ ] **Step 2: Run and see it fail.** `cd packages/shared && npx vitest run src/utils/hardwareLifecycleStorage.test.ts`
  Expected: FAIL, cannot resolve `./hardwareLifecycleStorage`.
- [ ] **Step 3: Implement** the types and the module. Day arithmetic in UTC on `YYYY-MM-DD` strings.
  If `main` already has a shared byte or pace formatter from W02b or W03b that prints TB, use it and
  delete the local one.
- [ ] **Step 4: Run and see it pass** (same command), then `pnpm --filter @breeze/shared typecheck`.
- [ ] **Step 5: Commit** `feat(shared): hardware lifecycle storage section builder (#<W08>)`.

### Task 2: Load the stored forecasts into the report

**Files:** create `apps/api/src/services/hardwareLifecycleStorage.ts`; modify
`apps/api/src/services/hardwareLifecycleReport.ts` and `.test.ts`; create
`apps/api/src/__tests__/integration/hardwareLifecycleStorage.integration.test.ts`.

**Interfaces:**
- Consumes: `deviceVolumes` (C1 + C4 properties), `devices`, `sites`; `managedDeviceConditions`
  (`services/managedDeviceScope.ts`); Task 1's `buildStorageSection`, `StoredVolumeForecast`.
- Produces:

```ts
export async function loadStoredVolumeForecasts(args: {
  orgId: string;
  configSiteIds: string[];            // cfg.sites; [] = whole org
  restrictedSiteIds: string[] | null; // authority.scope.siteIds when restricted, else null
}): Promise<StoredVolumeForecast[]>;
```

  One select: `device_volumes` inner join `devices` (left join `sites` for the name), where
  `device_volumes.org_id = orgId`, `managedDeviceConditions(orgId)`, `devices.decommissioned_at IS NULL`,
  the two site filters as in the generator (`:176-177`), and `forecast_state IS NOT NULL`. No
  `is_virtual` filter (open question 2, resolved 2026-12-04: VMs are included). Bigint columns go through `Number()`. Device name is
  `displayName?.trim() || hostname`, as at `:208`. No try/catch: on the portal path the generator runs
  inside a savepoint (`reportsSelfService.ts:653`), and a caught query error would still poison it.

- [ ] **Step 1: Write the failing unit tests** in `hardwareLifecycleReport.test.ts`. Mock
  `./hardwareLifecycleStorage` with `vi.mock` so the existing `queueSelects` order (org, devices,
  manual assets) is untouched:
  - `summary.storage` deep-equals `buildStorageSection(<mocked rows>, today)`.
  - The loader is called with `{ orgId, configSiteIds: [SITE_A], restrictedSiteIds: null }` for
    `cfg.sites = [SITE_A]`, and with `restrictedSiteIds: [SITE_A]` for `authority('restricted', [SITE_A])`.
  - The zero-site restricted short-circuit (existing test at `:282`) also asserts
    `summary.storage.forecastsComputedFor === null` and that the loader was not called.
- [ ] **Step 2: Run and see it fail.** `cd apps/api && npx vitest run src/services/hardwareLifecycleReport.test.ts`
  Expected: FAIL, `summary.storage` undefined.
- [ ] **Step 3: Implement** the loader and the wiring: after `rows` are built, `storage:
  buildStorageSection(await loadStoredVolumeForecasts(...), today)` in the summary; `emptySummary`
  gains `storage: buildStorageSection([], today)` (pass `today` in).
- [ ] **Step 4: Write the integration test** (review focus 3). In system context: partner, org A with
  sites S1 and S2, org B; devices D1 (S1), D2 (S2), D3 (S1, decommissioned: `status
  'decommissioned'`, `decommissioned_at now()`), D4 (S1, virtual), DB1 (org B); one `device_volumes`
  row each, all `forecast_state 'growing'` and due within 90 days, plus D1 a second volume with
  `forecast_state NULL`. Then in `withDbAccessContext(orgContext(orgA))`:
  - unrestricted authority → `within90` holds D1 and D4 and D2, not D3, not DB1, not the null-state volume;
  - restricted authority `[S1]` → D1 and D4 only, `totals.within90 === 2`;
  - unrestricted with `cfg.sites = [S2]` → D2 only.
- [ ] **Step 5: Run it alone on a fresh stack** (a fresh stack with parallel runs can deadlock on
  migrations): `pnpm test-stack up`, then
  `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/hardwareLifecycleStorage.integration.test.ts`.
  Expected: 3 passed (and not "skipped", which means `DATABASE_URL` was not read from `.env.test`).
- [ ] **Step 6: Run the unit test again** (Step 2 command). Expected: PASS.
- [ ] **Step 7: Commit** `feat(api): Storage section in the Hardware Lifecycle report (#<W08>)`.

### Task 3: The Storage section in the PDF

**Files:** create `packages/shared/src/reportPdf/hardwareLifecycleStoragePdf.ts`; modify
`hardwareLifecyclePdf.ts`, `reportPdf.hardwareLifecycle.test.ts`, `reportPdf.letterOverflow.test.ts`.

**Interfaces:**
- Consumes: Task 1 types and formatters; `PdfChrome` (`hardwareLifecyclePdf.ts:44`, type-only import).
- Produces:

```ts
export function drawStorageSection(
  doc: jsPDF, chrome: PdfChrome, storage: HardwareLifecycleStorageSection, today: string, y: number,
  helpers: { ensureSpace: (doc: jsPDF, chrome: PdfChrome, y: number, needed: number) => number;
             drawProse: (doc: jsPDF, chrome: PdfChrome, text: string, y: number, size?: number) => number },
): number;
```

  `helpers` passes the parent's local `ensureSpace` (`:398`) and `drawProse` (`:186`) so the new file
  never imports the parent back.

Section content, in order, under the heading "Storage":
1. "Projections as of <D Mon YYYY>." When `forecastsComputedFor` is null: only "Storage forecasts are
   not available yet. Each drive needs about three weeks of daily history." and stop.
2. When all three lists are empty: "No drives are projected to fill within 180 days." plus, when
   `gatheringCount > 0`, "<N> drive(s) are still gathering history."
3. Up to three tables, each skipped when empty: "Projected to fill within 90 days", "Projected to fill
   in 91 to 180 days", "Fastest-growing drives". Columns: Device (site on a second line), Drive, In use
   / size, Growth, Full, Needed in 1 year, Needed in 3 years. Estimated rows end the Full cell with
   ` *`. A table cut by the cap is followed by "and <N> more."
4. The estimated footnote (Global Constraints) when any listed row is estimated.

- [ ] **Step 1: Write the failing tests** in `reportPdf.hardwareLifecycle.test.ts` (use `pdfText`):
  - The existing `summary` fixture (no `storage`) → text contains none of `Projections as of`,
    `No drives are projected`, `Storage forecasts are not available` (review focus 1).
  - `storage` with `forecastsComputedFor: null` → contains `Storage forecasts are not available yet`.
  - All lists empty, `gatheringCount: 3` → contains `No drives are projected to fill within 180 days`
    and `3 drives are still gathering history`.
  - One within-90 row (`SRV-FILE01`, `D:`, full `2027-01-14`, estimated) → contains
    `Projected to fill within 90 days`, `SRV-FILE01`, `14 Jan 2027 (in 42 days) *` and the estimated
    footnote; a within-180 row full `2027-05-20` shows `May 2027`.
  - A row full `2026-11-30` with `generatedAt` `2026-12-03` → `now` (review focus 5).
  - `totals.within90: 30` with 25 rows → `and 5 more.`
  - In `reportPdf.letterOverflow.test.ts`, add a `storage` block to the hardware lifecycle fixture
    (`:77`) with a 255-character mount point and a 63-character device name (review focus 4); the
    existing per-case assertion covers both the fixture and the `stretch` variant.
- [ ] **Step 2: Run and see it fail.**
  `cd packages/shared && npx vitest run src/reportPdf/reportPdf.hardwareLifecycle.test.ts src/reportPdf/reportPdf.letterOverflow.test.ts`
  Expected: the new storage cases FAIL (text absent); the legacy-snapshot case passes already and must
  keep passing.
- [ ] **Step 3: Implement** `drawStorageSection` and call it from `renderHardwareLifecycleReport` only
  when `summary.storage` is an object. Continuation pages restate the table heading, as the plan table
  does (`:537-543`).
- [ ] **Step 4: Run and see it pass** (same command), then the whole renderer folder:
  `cd packages/shared && npx vitest run src/reportPdf`.
- [ ] **Step 5: Commit** `feat(shared): Storage section in the Hardware Lifecycle PDF (#<W08>)`.

### Task 4: The Storage block in the web preview

**Files:** create `apps/web/src/components/reports/HardwareLifecycleStoragePreview.tsx` and
`ReportPreview.hardwareLifecycle.test.tsx`; modify `ReportPreview.tsx` (inside the lifecycle block,
after the recommendations card, `:288-297`); modify the eight `reports.json` files.

**Interfaces:**
- Consumes: Task 1 types and formatters.
- Produces: `export default function HardwareLifecycleStoragePreview(props: { storage: HardwareLifecycleStorageSection; today: string }): JSX.Element`.
  Root `data-testid="lifecycle-storage"`; three count tiles (`within90`, `within180`, `gathering`);
  the within-90 rows as a list, each `data-testid="lifecycle-storage-row"`, linking to
  `/devices/<deviceId>#performance/storage` (C6). Keys `reports.reportPreview.lifecycle.storage.
  {title, within90, within180, gathering, notAvailable, nothingProjected, estimated, asOf}`.

- [ ] **Step 1: Write the failing test** (pattern: `ReportPreview.ticketSlaPerformance.test.tsx`):
  a hardware_lifecycle summary without `storage` renders no `lifecycle-storage` (review focus 1); one
  with a within-90 row renders `lifecycle-storage` and one `lifecycle-storage-row` whose link `href` is
  `/devices/<deviceId>#performance/storage`; `forecastsComputedFor: null` renders the `notAvailable`
  text and no tiles.
- [ ] **Step 2: Run and see it fail.** `cd apps/web && npx vitest run src/components/reports/ReportPreview.hardwareLifecycle.test.tsx`
- [ ] **Step 3: Implement** the component and the eight locale entries.
- [ ] **Step 4: Run and see it pass** (same command), then the locale suites:
  `cd apps/web && npx vitest run src/locales`.
- [ ] **Step 5: Commit** `feat(web): Storage block in the Hardware Lifecycle preview (#<W08>)`.

### Task 5: Keep the section out of the customer portal (open question 1, resolved 2026-12-04: out)

**Files:** modify `apps/api/src/services/portal/reportsSelfService.ts` and `.test.ts`.

**Interfaces:**
- Produces: `function withoutStorage(summary: HardwareLifecycleSummary | null): HardwareLifecycleSummary | null`
  (module-local), applied in `latestPortalHardwareLifecycleRun` (`:788`) and in `renderRunPdf` when
  `row.type === 'hardware_lifecycle'` (`:839`). Read-side, so it covers portal-generated runs and
  MSP-generated runs of the portal definition alike, and old runs need nothing.

- [ ] **Step 1: Write the failing tests** next to the existing `latestPortalHardwareLifecycleRun` suite
  (`reportsSelfService.test.ts:1006`): a stored result whose summary has `storage` returns a summary
  with no `storage` key and every other key intact; `renderRunPdf` for that run passes
  `buildReportPdf` a summary without `storage` (spy on the mocked `buildReportPdf`), while a
  `security_compliance_posture` run's summary is passed unchanged.
- [ ] **Step 2: Run and see it fail.** `cd apps/api && npx vitest run src/services/portal/reportsSelfService.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run and see it pass** (same command).
- [ ] **Step 5: Commit** `fix(api): portal Hardware Lifecycle reads leave out the Storage section (#<W08>)`.

The owner answered "keep it out" (2026-12-04), so this task stands and `features/portal.mdx` is not
changed.

### Task 6: Product docs

**Files:** see the table. Read the merged W02b, W03b and W04 components for every label first.

| Page | Change |
|---|---|
| `features/disk-space-over-time.mdx` | **Create** (outline below). Frontmatter `title: Disk Space Over Time`, `description: Daily history for every fixed drive, how fast each is filling, when it will be full, and how much space it will need.` |
| `astro.config.mjs` | Register it after `features/performance-metrics` (`:136`), Monitoring & Alerting. |
| `features/performance-metrics.mdx` | Frontmatter description and "What the graphs show" (`:18-28`): a Storage card below the charts, one paragraph and a link to the new page. Related (`:89`): add the link. |
| `features/ml-insights.mdx` | "Capacity Forecasting" (`:192-196`): replace the chart paragraph. The capacity tab now lists drives projected to fill (window 30, 90, 180 days or all growing), one row per drive, linking to the device's Storage card; the fleet-average chart is gone. Link the new page. |
| `features/monitors.mdx` | Conditions (`:51-70`): a "Disk runway" bullet: "projected to fill within N days" (1 to 365, default 30); fires only for a steady trend built from recorded days, never for an estimated forecast; resolves when the projection moves more than N + 7 days out or the trend stops; one alert per drive; evaluated once a day, not on the heartbeat; not a built-in monitor, so nothing fires until you attach one. Skip any line W04 already wrote. |
| `features/configuration-policies.mdx` | No change: monitors attach generically (`:122-131`); the kind is documented on `monitors.mdx`. |
| `features/reports.mdx` | Report Types table (`:21-40`): add the missing `hardware_lifecycle` row. New `## Hardware Lifecycle Report` after Executive Summary (`:290`), with `### Storage`: the three lists, columns, "estimated", the "not available yet" and "still gathering" states, that old runs have no Storage section, and the portal sentence per question 1. Capacity Planning (`:651-653`): the Analytics tab no longer uses `GET /analytics/capacity`; the endpoint remains. Analytics API table (`:750`): add `GET /analytics/storage-runway` (C5 query). |
| `features/filesystem-analysis.mdx` | Overview (`:16-24`): one sentence that the history of how a drive filled is on the device's Storage card (link the new page); this tab answers what filled it. Volumes (`:74`): the chip's link to the Storage card, if W02b shipped it. |
| `features/ai.mdx:603` | `query_analytics`: "SLA compliance and per-drive storage projections". |
| `features/mcp-server.mdx:374` | `get_device_details`: add "each disk's growth forecast". |
| `deploy/environment.mdx` | Background retention sweeps table (`:313+`): `DEVICE_VOLUME_USAGE_RETENTION_DAYS` row, default `1095`, floor `365`, ceiling `3650`, what happens to a value outside the range (read it from `apps/api/src/jobs/deviceVolumeUsageRetention.ts`), and that the forecast reads the last 90 days. W01b adds the row (its Task 4); here, check it is accurate and add the forecast sentence. |
| `features/portal.mdx` | Only under the "allow" answer to question 1 (see Task 5). |

New page outline, each heading and the facts it must state:

| Heading | Content |
|---|---|
| What is recorded | Once a day per fixed local drive, from the first disk report the server receives that UTC day; network shares, container mounts and read-only media are not recorded; drives sharing one physical device count once; at most 24 per device; kept three years by default. No agent update needed. |
| Where you see it | Performance tab Storage card (deep link `#performance/storage`); Analytics capacity tab; the Hardware Lifecycle report's Storage section; the Disk runway monitor. |
| Reading a forecast | Pace is the typical week-over-week change in space in use over the last 90 days, so a one-off cleanup or large copy does not swing it. Projected full date from current free space; the range from the slower and faster weeks; space needed in one and three years (`in use + pace × 365 / 1095`). The five states with what each shows (spec §8.2, in user words). Dates to the day within 90 days, to the month beyond. |
| What "estimated" means | For the system drive only, days before daily recording began are estimated from the system-drive metrics Breeze already kept. They assume today's drive size. They feed a forecast only until about three weeks of daily history exist; such a forecast is marked estimated everywhere and never raises an alert. |
| Alerts before a drive fills | The Disk runway monitor (link `monitors.mdx`), the alert title form as shipped ("D: on SRV-FILE01 is projected to fill within 30 days"; the message is dated "as of <computed day>"). |
| Known limits | Spec §12 in plain words: drives other than the system drive have no history before the upgrade; estimated history assumes today's size, and some Linux systems that wrongly reported 100% on the root before that fix carry it in their estimate; a changed drive letter or mount point starts a new series and the old one stays until retention; removable drives are kept out of forecasts by how rarely they are seen, not by type, and a network drive mapped to a letter in the agent's own session cannot be told apart (the agent runs as a service and does not normally see user mappings); a device reporting more than 100 drives has no disk inventory and no history; a drive that fills in a single burst gives no warning, so keep the Disk almost full monitor; Mac volumes in one APFS container show one forecast, ZFS datasets in one pool are not grouped; the daily value is the first report of the day, so a spike that recovers the same day is not seen. |
| What filled it | Link to Filesystem Analysis & Disk Cleanup. |
| For self-hosters | `DEVICE_VOLUME_USAGE_RETENTION_DAYS` (default 1095, floor 365, ceiling 3650); about 23 to 31 MB of history per 100 agents per year (estimate, including the two extra history indexes); the nightly forecast job at 00:33 UTC (`'33 0 * * *'`) and retention at 01:53 UTC (`'53 1 * * *'`). |
| API reference | `GET /devices/:id/disks/history` (C3 query, `devices.read`), `GET /analytics/storage-runway` (C5 query). |

- [ ] **Step 1: Write the checks and see them fail.**

```bash
D=apps/docs/src/content/docs
test -f $D/features/disk-space-over-time.mdx \
  && grep -q "features/disk-space-over-time" apps/docs/astro.config.mjs \
  && grep -q "disk-space-over-time" $D/features/performance-metrics.mdx $D/features/ml-insights.mdx $D/features/filesystem-analysis.mdx $D/features/reports.mdx \
  && grep -qi "disk runway" $D/features/monitors.mdx \
  && grep -q "DEVICE_VOLUME_USAGE_RETENTION_DAYS" $D/deploy/environment.mdx \
  && grep -q "disk-space-over-time" apps/api/src/data/docsIndex.json \
  && echo PRESENT || echo MISSING
```

  Expected now: `MISSING`.
- [ ] **Step 2: Write the page and the pointers.**
- [ ] **Step 3: Regenerate the in-app docs search index** (generated from the `.mdx` files by
  `scripts/build-docs-index.ts`, run by hand; nothing in CI regenerates it):
  `npx tsx scripts/build-docs-index.ts` from the repo root, then
  `cd apps/api && npx vitest run src/services/aiToolsDocs.test.ts`.
- [ ] **Step 4: Run the checks.** Step 1 prints `PRESENT`;
  `grep -n "$(printf '\342\200\224')" apps/docs/src/content/docs/features/disk-space-over-time.mdx` prints
  nothing; `pnpm --filter @breeze/docs build` exits 0.
- [ ] **Step 5: Commit** `docs: disk space over time page and pointers (#<W08>)`.

### Task 7: Release notes

**Files:** `docs/release-notes/next-release-draft.md` only. One block per section; if an earlier wave
already added an entry for this feature, extend nothing and add only what is missing. Never two
entries for one thing.

- **Self-Hosting / Upgrade Notes** (`:27`): `**Disk space over time (new)** (#<parent>, for #10489).`
  Two new tables (`device_volumes`, `device_volume_usage_daily`); history grows by one row per fixed
  local drive per day from this release. No new required environment variable; one optional,
  `DEVICE_VOLUME_USAGE_RETENTION_DAYS` (default 1095, at least 365). No agent update needed. The
  Analytics capacity tab changes from a fleet-average chart to a list of drives projected to fill. No
  new alerts fire unless a Disk runway monitor is attached. Drives other than the system drive have no
  history from before the upgrade.
- **Features / API** (`:43`): one entry naming the Storage card, the Analytics list, the Disk runway
  monitor, the Hardware Lifecycle Storage section (and the portal answer), `GET
  /devices/:id/disks/history`, `GET /analytics/storage-runway`, and the AI tool changes.
- **Migrations** (`:147`): one line per disk-space migration on `main` (W01a's, W03a's, W04's if it has
  one), by its final name, each "DDL only, writes no rows", if the owning wave did not add it.

- [ ] **Step 1: Check and see it fail:**
  `grep -c "Disk space over time (new)\|storage-runway" docs/release-notes/next-release-draft.md` prints `0`.
- [ ] **Step 2: Add the entries** with real issue numbers and migration names.
- [ ] **Step 3: Check:** the same grep prints `2`; `grep -n "999.0.0" docs/release-notes/next-release-draft.md` prints nothing.
- [ ] **Step 4: Commit** `docs(release-notes): disk space over time (#<W08>)`.

### Task 8: Pre-PR checks and closing the feature

- [ ] **Step 1: Whole API unit suite** (registry contract tests go red only in a full run):
  `pnpm --filter @breeze/api test --run`. Expected: all pass.
- [ ] **Step 2: Shared and web suites touched:** `cd packages/shared && npx vitest run`;
  `cd apps/web && npx vitest run src/components/reports src/locales`.
- [ ] **Step 3: Typecheck, exit codes read directly** (a pipe to `tail` hides an out-of-memory failure):
  `NODE_OPTIONS=--max-old-space-size=12288 pnpm exec tsc --build apps/api/tsconfig.tests.json; echo "exit=$?"`;
  `pnpm --filter @breeze/shared typecheck; echo "exit=$?"`;
  `cd apps/web && NODE_OPTIONS=--max-old-space-size=12288 pnpm exec astro check; echo "exit=$?"`. Each `exit=0`.
- [ ] **Step 4: Integration run** from Task 2 Step 5 green; then `pnpm test-stack down`. This wave adds
  no table or column, so the RLS coverage contract is not required; run it anyway if Task 2 grew a
  write.
- [ ] **Step 5: Rebase on `origin/main`** immediately before enqueueing; re-read
  `next-release-draft.md` after the rebase and regenerate `docsIndex.json` if any `.mdx` changed on
  `main` meanwhile (Task 6 Step 3).
- [ ] **Step 6: PR body:** `Closes #<W08 sub-issue>`; the portal answer and VM default; the docs page
  decision; that old runs carry no Storage section; that the release-note file was rebased just before
  enqueueing. Mention #10489 only as `Refs #10489`: no closing keyword near it in any form, negated or not.
- [ ] **Step 7: After merge**, `complete_wave` for `W08`, then `get_feature_status` for the parent:
  every wave issue W01 to W08 closed and every PR merged. If so, `close_feature`.
- [ ] **Step 8: Ask the owner before posting** on #10489 (commenting on or closing an issue is the
  owner's call). Draft for approval: what was delivered (daily history per fixed drive kept three years,
  the Storage card with pace, projected full date and the space needed in one and three years, the
  Analytics list across clients, the Disk runway monitor, the Hardware Lifecycle Storage section, AI
  tool answers) with the release it ships in; what remains on #10489 (longer or custom ranges for the
  CPU, memory and network charts, a downtime graph, data export). Whether #10489 stays open is the
  owner's decision.

## Done when

- [ ] Tasks 1 to 4 (and 5 unless the owner chose "allow") green by their own commands; Task 6 Step 1
  prints `PRESENT`; Task 7 grep prints `2`.
- [ ] Task 8 Steps 1 to 4 green, stack torn down, `docker compose ls -a` shows no stack from this run.
- [ ] W08 completed in feature-lifecycle; the #10489 comment posted only with the owner's approval.

## Not verified when this plan was written

W01a to W04 were not on `main` on 2026-12-03. Not verified: the Drizzle property names and the bigint
mode of the C4 columns, the clamp behavior of `jobs/deviceVolumeUsageRetention.ts`, every W02b/W03b/W04
UI label, whether earlier waves already wrote the environment row, the monitor docs line or
release-note entries, and that `pnpm --filter @breeze/docs build` passes today. Each task above says to
read the merged code first.
