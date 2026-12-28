# Disk Space Over Time W02b: Storage Card on the Device Performance Tab

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A technician opens a device's Performance tab, or follows a link from the Hardware tab or Disk Cleanup, and sees each volume's space in use over 30 days to all time, its capacity, the pace, a projected full date with its range, the space needed in one and three years, and an honest sentence when there is no date to give.

**Architecture:** One card under the existing charts. `storageCardModel.ts` is pure (response parser, date and size formatting, chart rows, the projection segment, which sentence a forecast gets); `DeviceStorageCard.tsx` owns the fetch, the range and the focus scroll; `StorageVolumeBlock.tsx` renders one volume. `DeviceDetails.tsx` reads `#performance/storage` with a second hash parser beside `anomalyIdFromHash`, and passes `focused` to the card. The Hardware tab's disk card and the Disk Cleanup volume picker each gain one `HashLink` to it.

**Tech Stack:** Astro + React islands, recharts 3, react-i18next, Vitest + jsdom + Testing Library.

**Spec:** `docs/superpowers/specs/monitoring/2026-12-03-disk-space-over-time-design.md` (§10.1; §8.2 for the per-state copy, §8.3 for the fields).

**Index:** `docs/superpowers/plans/monitoring/2026-12-03-disk-space-over-time.md`. C3 (response shape) and C6 (deep link and test ids) are used verbatim.

## Global Constraints

- **Depends on W09 merged to build (the shared types) and on W03 merged to land (the endpoint).** Before Task 1, `grep -n "volumeHistory" packages/shared/src/types/index.ts` must show the barrel line; the web imports `DeviceVolumeHistoryResponse`, `DeviceVolumeHistory`, `VolumeForecast`, `VolumeUsagePoint` from `@breeze/shared` (resolved by `apps/web/tsconfig.json:10` and `apps/web/vitest.config.ts`). The request is `GET /devices/<id>/disks/history?range=<30d|90d|1y|all>`.
- **The parser never rebuilds items field by field.** It checks the shape and returns the payload's own objects, so a field the API adds later cannot be dropped. (A web parser that copied fields one by one silently lost a new API field while component tests with mocked fetches passed.)
- **UTC days.** Every `YYYY-MM-DD` is formatted with `timeZone: 'UTC'` through `formatDate` (`apps/web/src/lib/dateTimeFormat.ts:134`). "Today" is `new Date().toISOString().slice(0, 10)`.
- **Dates:** forecast dates more than 90 days after today to the month (`{ month: 'short', year: 'numeric' }`), otherwise to the day (`{ day: 'numeric', month: 'short', year: 'numeric' }`) (§8.2). "Recording since", "no usage since" and the estimated-note date are always to the day.
- **Sizes:** `formatBytes(bytes, 1)` (`apps/web/src/lib/utils.ts:23`, 1024-based, labelled GB), which matches the agent's GiB and the existing disk views. Pace a month is `paceBytesPerDay × 30`.
- **Range is component state** (§10.1), default `90d`. Labels `30d`, `90d`, `1y` are literals as in `DevicePerformanceGraphs.tsx:70-74`; "All" is translated.
- **Copy:** exact English in the table at the end; every key in all eight locales under `apps/web/src/locales/` (`de-DE`, `en`, `es-419`, `fr-CA`, `fr-FR`, `it-IT`, `pt-BR`, `tr-TR`). Non-English values must be translations: `src/lib/i18n/translationCoverage.test.ts` caps values identical to English. Plurals use `_one` / `_other`. Write `cond ? t('a') : t('b')`, never `t(cond ? 'a' : 'b')` (`src/lib/i18n/keyUsage.test.ts` rejects a dynamic key).
- **Test ids** are fixed by the table at the end (C6 plus this plan's own).
- **No mutation**, so no `runAction`. Chart colours, ticks and how the estimated segment is styled are the implementer's call (§14), provided estimated points are visibly different and labelled. As shipped (#13090): spans up to 120 days get day ticks ("Sep 5"); longer spans get ticks on month starts with a four-digit year ("Sep 2026"); at most 8 ticks.
- **The existing disk-percent line in the performance chart stays** (§10.1).

## Review Focus

1. **A browser west of UTC.** `2027-03-01` must read March 2027, not 28 Feb (date-only strings parse as UTC midnight). Pinned in Task 1 (`process.env.TZ = 'America/Denver'`, precedent `OrgKeyDatesCard.test.tsx:3`).
2. **An APFS volume that does not carry the forecast** (`forecast: null`, `sharesCapacityWith` set): history renders, no forecast, need or projection line, and the block names the carrying volume; if that id is not in the response, a generic sentence. Pinned in Task 3.
3. **A device with no recorded volumes** (`data: []`, e.g. before W01b reached it): the card shows its empty sentence, not a blank box. Pinned in Task 3.
4. **The history request fails** (500, or 403 for a site-restricted user): an error line with Retry inside the card; the rest of the Performance tab is unaffected. Pinned in Tasks 3 and 4.
5. **The range changes before the previous response arrives**: the late response is discarded. Pinned in Task 3 (`createCancellableRequest`, as `DevicePerformanceGraphs.tsx:121-176` and `DevicePerformanceGraphs.abort.test.tsx`).

## File structure

| File | Change |
|---|---|
| `apps/web/src/components/devices/storage/storageCardModel.ts` (+ `.test.ts`, `.tz.test.ts`) | Create. Pure model. |
| `apps/web/src/components/devices/storage/storageFixtures.ts` | Create. Fixtures typed `DeviceVolumeHistoryResponse`. |
| `apps/web/src/components/devices/storage/DeviceStorageCard.tsx` (+ `.test.tsx`) | Create. Fetch, range, states, focus. |
| `apps/web/src/components/devices/storage/StorageVolumeBlock.tsx` | Create. One volume block and its chart. |
| `apps/web/src/locales/<8 locales>/devices.json` | Modify. `deviceStorageCard.*` plus two link keys. |
| `apps/web/src/components/devices/DeviceDetails.tsx` | Modify. Parser beside `:308-311`, state beside `:394-406`, `switchTab` `:438-444`, mount in `:1246-1254`. |
| `apps/web/src/components/devices/DeviceDetails.storageDeepLink.test.tsx` | Create. |
| `apps/web/src/components/devices/DeviceHardwareInventory.tsx` | Modify. Link in the Disk Drives card header (`:578-582`). |
| `apps/web/src/components/devices/DeviceHardwareInventory.storageLink.test.tsx` | Create. |
| `apps/web/src/components/devices/filesystem/VolumePicker.tsx` (+ `VolumePicker.test.tsx`) | Modify. Link beside the "Volumes" label (`:84-87`). |

---

### Task 1: The model, its fixtures and the response parser

**Files:**
- Create: `storage/storageCardModel.ts`, `storage/storageFixtures.ts`
- Test: `storage/storageCardModel.test.ts`, `storage/storageCardModel.tz.test.ts`

**Interfaces:**
- Consumes: C3 types from `@breeze/shared`; `formatDate`; `formatBytes`.
- Produces:

```ts
export type StorageRange = '30d' | '90d' | '1y' | 'all';
export const STORAGE_RANGES: readonly StorageRange[];                       // ['30d', '90d', '1y', 'all']
export function parseDeviceVolumeHistoryResponse(json: unknown): DeviceVolumeHistoryResponse; // throws on a bad shape
export function utcToday(now?: Date): string;
export function formatForecastDay(day: string, today: string): string;      // month if > 90 days ahead, else day
export function formatDay(day: string): string;                             // always to the day, UTC
export function formatPaceMonthly(paceBytesPerDay: number, signed: boolean): string; // formatBytes(|pace × 30|, 1), '+'/'-' when signed
export type ChartRow = { x: number; usedGb?: number; capacityGb?: number; estimatedGb?: number; projectionGb?: number };
export function buildChartRows(volume: DeviceVolumeHistory, today: string): ChartRow[];
export function projectionSegment(volume: DeviceVolumeHistory, today: string):
  { start: { day: string; bytes: number }; end: { day: string; bytes: number } } | null;
export type ForecastSentence =
  | { kind: 'growing' | 'growingRange' | 'growingEarliest' | 'fullNow' | 'variable' | 'variableEarliest'
      | 'stable' | 'stableNoChange' | 'stale' | 'insufficientDays' | 'insufficientWeeks' | 'sharesCapacity' | 'sharesCapacityUnknown';
      values: Record<string, string | number> };
export function forecastSentence(volume: DeviceVolumeHistory, all: readonly DeviceVolumeHistory[], today: string): ForecastSentence;
```

Rules:
- **Day arithmetic:** module-local `addDays` and `daysBetween` over `Date.UTC`, as W02a's `volumeForecast.ts` does (the web does not import API code).
- **Parser:** the payload must be an object with `data` an array of objects each having a string `volumeId` and an array `series`, and string `startDate` / `endDate`; otherwise throw. Return the payload as `DeviceVolumeHistoryResponse` without copying fields.
- **In use and capacity of a volume now:** `current` when present, else the latest point with `estimated: false` (`totalBytes − freeBytes`, `totalBytes`), else unknown. As shipped (#13090): when the figures come from a recorded point (no `current`), the block shows them with "as of <date>" (`usedFreeAsOf`) and a muted (grey) usage bar instead of the accent colour.
- **`buildChartRows`:** one row per series point, `x = Date.UTC(day)`. Recorded: `usedGb = (totalBytes − freeBytes) / 2³⁰` and `capacityGb = totalBytes / 2³⁰` (capacity starts at the first recorded day, so a resize shows). Estimated: `estimatedGb = (capacityNow − freeBytes) / 2³⁰` with today's capacity (§10.1 "they assume today's capacity"), omitted when capacity is unknown; no `capacityGb`. Then the two projection rows (`projectionGb`) when `projectionSegment` is not null. Values rounded to 2 decimals.
- **`projectionSegment`:** null unless `forecast?.state === 'growing'`, pace > 0, capacity known and `projectedFullOn > today`. Start: `{ day: today, bytes: in use now }`. End: `projectedFullOn <= addDays(today, 365)` → `{ day: projectedFullOn, bytes: capacityNow }`; else `{ day: addDays(today, 365), bytes: inUseNow + pace × 365 }` (§10.1 "stops at the capacity line or one year out").
- **`forecastSentence`** (values are display strings):
  - `forecast === null` → `sharesCapacity { mountPoint }` of the volume whose `volumeId === sharesCapacityWith`, else `sharesCapacityUnknown`.
  - `growing`: `fullNow { pace }` when `projectedFullOn <= today`; `growingRange { pace, date, earliest, latest }` when `latestFullOn` is set and `daysBetween(earliestFullOn, latestFullOn) >= 30`; `growingEarliest { pace, date, earliest }` when `latestFullOn` is null and `earliestFullOn !== projectedFullOn`; else `growing { pace, date }`. Dates via `formatForecastDay`, pace via `formatPaceMonthly(…, false)`.
  - `variable`: `variableEarliest { earliest }` when `earliestFullOn` is set, else `variable`.
  - `stable`: `stableNoChange` when `|pace × 30| < 0.05 × 2³⁰`, else `stable { pace }` signed.
  - `stale { date: formatDay(lastRecordedOn) }`.
  - `insufficient_history`: `N = daysUntilTrend ?? 19`; `N <= 13` → `insufficientDays { since, count: N }`, else `insufficientWeeks { since, count: Math.round(N / 7) }`, `since = formatDay(firstRecordedOn)`.

**Fixtures** (`storageFixtures.ts`, every object typed so a C3 change breaks compilation). Today `2026-12-03`.

- `WINDOWS_FIXTURE`: `C:\` (`isSystemVolume`, NTFS, current total 238 GiB, used 187 GiB, free 51 GiB, `firstRecordedOn 2026-11-20`, series: estimated `2026-11-17`..`2026-11-19` with `totalBytes`/`usedBytes` null, recorded `2026-11-20`..`2026-11-22`; forecast `growing`, `paceBytesPerDay = 0.14 × 2³⁰`, `projectedFullOn 2027-12-02`, `earliestFullOn 2027-09-20`, `latestFullOn 2028-04-10`, `needBytes1y 237 GiB`, `needBytes3y 338 GiB`, `basisDays 90`, `usesEstimatedHistory true`, `daysUntilTrend null`) and `D:\` (NTFS, current total 1843 GiB, used 410, free 1433, `firstRecordedOn 2026-12-03`, one recorded point; forecast `insufficient_history`, `daysUntilTrend 19`, other numbers null). Mirrors the §10.1 sketch.
- `MAC_FIXTURE`: `/System/Volumes/Data` (system, APFS, forecast `stable`) and `/` (APFS, `forecast: null`, `sharesCapacityWith` = Data's id).
- `withForecast(volume, patch)` helper for state variants.

- [ ] **Step 1: Write the failing tests** (`storageCardModel.test.ts`, with `today = '2026-12-03'`):

```ts
it('the parser returns the exact C3 payload, every field kept', () => {
  for (const f of [WINDOWS_FIXTURE, MAC_FIXTURE]) expect(parseDeviceVolumeHistoryResponse(JSON.parse(JSON.stringify(f)))).toEqual(f);
  const extra = { ...WINDOWS_FIXTURE, data: [{ ...WINDOWS_FIXTURE.data[0], futureField: 1 }] };
  expect(parseDeviceVolumeHistoryResponse(extra).data[0]).toHaveProperty('futureField', 1);
});
it.each([[{}], [{ data: 'x' }], [{ data: [{}], startDate: 'a', endDate: 'b' }], [null]])('rejects %j', (bad) => {
  expect(() => parseDeviceVolumeHistoryResponse(bad)).toThrow();
});
it('dates: month beyond 90 days, day within', () => {
  expect(formatForecastDay('2027-12-02', T)).toMatch(/^Dec 2027$/);      // 364 days out: month only
  expect(formatForecastDay('2027-03-04', T)).toMatch(/^Mar 2027$/);      // 91 days out: month only
  expect(formatForecastDay('2027-03-03', T)).toMatch(/^Mar 3, 2027$/);   // exactly 90 days out: to the day
  expect(formatForecastDay('2027-01-15', T)).toMatch(/^Jan 15, 2027$/);  // 43 days out: to the day
});
it('chart rows: estimated points use today\'s capacity and carry no capacity value', () => {
  // C:\\ estimated 2026-11-17 with free 60 GiB -> estimatedGb 178 (238 − 60), no capacityGb; recorded rows carry capacityGb 238
});
it('chart rows: a volume with no current row takes capacity from its latest recorded point', () => {});
it('projection ends at the full date within a year, else one year out, and only when growing', () => {
  expect(projectionSegment(C, T)!.end).toEqual({ day: '2027-12-02', bytes: 238 * GiB });
  const far = withForecast(C, { projectedFullOn: '2028-06-01' });
  expect(projectionSegment(far, T)!.end.day).toBe('2027-12-03');
  expect(projectionSegment(far, T)!.end.bytes).toBeCloseTo((187 + 0.14 * 365) * GiB, -6);
  expect(projectionSegment(withForecast(C, { state: 'stable' }), T)).toBeNull();
  expect(projectionSegment(withForecast(C, { projectedFullOn: T }), T)).toBeNull();
  expect(projectionSegment(MAC_FIXTURE.data[1], T)).toBeNull();
});
it.each(SENTENCE_CASES)('sentence for $name', ({ volume, expected }) => {
  expect(forecastSentence(volume, ALL, T)).toEqual(expected);
});
```

`SENTENCE_CASES` covers every kind in the rule list once, including `growingRange` for `C:\` (`{ pace: '4.2 GB', date: 'Dec 2027', earliest: 'Sep 2027', latest: 'Apr 2028' }`, dates matched by the formatter rather than hard-coded if the default locale differs), `insufficientWeeks` for `D:\` (`count: 3`), `insufficientDays` for `daysUntilTrend 9`, `stable` at −0.5 GiB/day (`'-15 GB'`), `stableNoChange` at 0, `fullNow`, and both `sharesCapacity` forms.

`storageCardModel.tz.test.ts` sets `process.env.TZ = 'America/Denver'` on its first line, before any import:

```ts
it('formats UTC days as calendar days west of UTC', () => {
  expect(new Date('2027-03-01T00:00:00Z').getDate()).toBe(28);   // control: the zone took effect
  expect(formatDay('2027-03-01')).toMatch(/Mar 1, 2027/);
  expect(formatForecastDay('2027-03-01', '2026-12-03')).toMatch(/Mar 1, 2027/);
  expect(formatForecastDay('2027-06-01', '2026-12-03')).toMatch(/Jun.*2027/);
});
```

- [ ] **Step 2: Run to verify they fail.** `cd apps/web && npx vitest run src/components/devices/storage/storageCardModel`. Expected: FAIL (module missing), 2 files.
- [ ] **Step 3: Implement `storageFixtures.ts` and `storageCardModel.ts`.**
- [ ] **Step 4: Run to verify they pass.** Same command. Expected: PASS, 2 files.
- [ ] **Step 5: Commit.** `git commit -m "feat(web): storage card model and C3 response parser"`

---

### Task 2: Strings in all eight locales

**Files:**
- Modify: `apps/web/src/locales/{de-DE,en,es-419,fr-CA,fr-FR,it-IT,pt-BR,tr-TR}/devices.json`

**Interfaces:**
- Produces: the keys in the copy table at the end, under `deviceStorageCard`, plus `deviceHardwareInventory.storageHistoryLink` and `deviceFilesystemTab.storageHistoryLink`.

- [ ] **Step 1: Add the English keys** to `en/devices.json` only.
- [ ] **Step 2: Run to verify parity fails.** `cd apps/web && npx vitest run src/lib/i18n/localeParity.test.ts`. Expected: FAIL in the seven other locales, naming the new keys.
- [ ] **Step 3: Add translated values** to the seven other locales; keep `{{…}}` variables and `_one` / `_other` pairs.
- [ ] **Step 4: Run to verify they pass.** `cd apps/web && npx vitest run src/lib/i18n src/locales`. Expected: PASS (parity, interpolation variables, translation coverage).
- [ ] **Step 5: Commit.** `git commit -m "feat(web): storage card strings in all locales"`

---

### Task 3: The Storage card

**Files:**
- Create: `storage/DeviceStorageCard.tsx`, `storage/StorageVolumeBlock.tsx`
- Test: `storage/DeviceStorageCard.test.tsx`

**Interfaces:**
- Consumes: Task 1; Task 2 keys; `fetchWithAuth` (`stores/auth`); `createCancellableRequest` (`lib/cancellableRequest.ts:28`).
- Produces: `export default function DeviceStorageCard(props: { deviceId: string; focused?: boolean }): JSX.Element;` (Task 4 mounts it).

Behavior:
- Root `<section data-testid="device-storage-card">` with the title and the four range buttons (`aria-pressed` on the selected one; buttons stay mounted while loading, as `DevicePerformanceGraphs.rangeButtons.test.tsx` pins for the other charts).
- On mount and on range change: cancel the previous request, `fetchWithAuth(\`/devices/${deviceId}/disks/history?range=${range}\`, { signal })`, `!response.ok` → error, else `parseDeviceVolumeHistoryResponse(await response.json())` (a throw is also an error). A cancelled request never sets state.
- States: loading; error (`device-storage-error`, `loadError` + Retry from `common:actions.retry`, which refetches); `data: []` → `device-storage-empty` with `empty`; otherwise one `StorageVolumeBlock` per volume in response order (the API puts the system volume first).
- `focused` true → `rootRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' })` once per transition to true.
- `StorageVolumeBlock` (`data-testid="device-storage-volume"`, `data-volume-key={volumeKey}`): header with mount point, file system, capacity and `usedFree` (from "in use now"; omitted when unknown) and a usage bar; the forecast line (`device-storage-forecast`) from `forecastSentence` with one literal `t()` per kind; `estimatedForecast` appended when `usesEstimatedHistory`; the need line (`device-storage-need`) when both need values are set; the chart (`device-storage-chart`, a recharts `LineChart` over `buildChartRows`, numeric UTC x-axis, lines for used, capacity (step), estimated and projection (dashed), `connectNulls={false}`); `estimatedNote { date: formatDay(firstRecordedOn) }` (`device-storage-estimated-note`) when any point is estimated; `noDataInRange` when the series is empty.

- [ ] **Step 1: Write the failing tests.** Stub `ResizeObserver` as `DevicePerformanceGraphs.rangeButtons.test.tsx:4-10` does; mock `../../../stores/auth`; `vi.useFakeTimers({ toFake: ['Date'] })` with `2026-12-03T12:00:00Z`.

```ts
it('requests 90 days by default and renders one block per volume in response order', async () => {
  expect(fetchWithAuth).toHaveBeenCalledWith('/devices/dev-1/disks/history?range=90d', expect.anything());
  expect(blocks().map((b) => b.getAttribute('data-volume-key'))).toEqual(['C:\\', 'D:\\']);
  expect(screen.getByTestId('device-storage-range-90d')).toHaveAttribute('aria-pressed', 'true');
});
it('shows the system drive\'s pace, date range, need and the estimated marks', async () => {
  const c = within(blocks()[0]);
  expect(c.getByTestId('device-storage-forecast')).toHaveTextContent(/Filling at 4\.2 GB a month · full around Dec 2027 \(Sep 2027 to Apr 2028\)/);
  expect(c.getByTestId('device-storage-forecast')).toHaveTextContent('Estimate: uses system-drive metrics from before recording began');
  expect(c.getByTestId('device-storage-need')).toHaveTextContent('At this pace: 237 GB needed in 1 year, 338 GB in 3 years');
  expect(c.getByTestId('device-storage-estimated-note')).toHaveTextContent(/Estimated from system-drive metrics before Nov 20, 2026/);
  expect(c.getByText('187 GB used · 51 GB free')).toBeInTheDocument();
});
it('a new volume says when its trend arrives and shows no need line', async () => {
  const d = within(blocks()[1]);
  expect(d.getByTestId('device-storage-forecast')).toHaveTextContent(/Recording since Dec 3, 2026 · trend available in about 3 weeks/);
  expect(d.queryByTestId('device-storage-need')).toBeNull();
});
it('an APFS volume that shares a container names the volume that carries the forecast', async () => {
  // MAC_FIXTURE: '/' block -> "Shares space with /System/Volumes/Data, whose forecast covers both"; no need line
  // and with sharesCapacityWith pointing at an id not in the response -> "Shares space with another volume on this disk"
});
it('an empty response shows the empty sentence', async () => { /* data [] -> device-storage-empty */ });
it('a failed request shows an error with Retry, and Retry refetches', async () => { /* 500, then 200 */ });
it('switching range cancels the earlier request; its late response is ignored', async () => {
  // first fetch deferred; click device-storage-range-1y; resolve the second with WINDOWS_FIXTURE, then the first with MAC_FIXTURE
  // -> blocks show C:\\ and D:\\; second call URL ends with range=1y
});
it('scrolls itself into view when focused', async () => {
  // stub Element.prototype.scrollIntoView as DeviceDetailPage.editDetails.test.tsx:112-137 does; render focused -> called once
});
```

- [ ] **Step 2: Run to verify it fails.** `cd apps/web && npx vitest run src/components/devices/storage/DeviceStorageCard.test.tsx`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement both components.** Keep each under about 300 lines.
- [ ] **Step 4: Run to verify it passes.** `cd apps/web && npx vitest run src/components/devices/storage src/lib/i18n/keyUsage.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(web): Storage card with per-volume history and forecast"`

---

### Task 4: Mount on the Performance tab and the `#performance/storage` deep link

**Files:**
- Modify: `apps/web/src/components/devices/DeviceDetails.tsx`
- Test: `apps/web/src/components/devices/DeviceDetails.storageDeepLink.test.tsx`

**Interfaces:**
- Consumes: Task 3 `DeviceStorageCard`; `useHashState` (`lib/useHashState.ts:86`).
- Produces: `export function performanceSectionFromHash(hash: string): 'storage' | undefined;` and the C6 link target `#performance/storage`, which W03b's runway rows also use.

What exists: `tabFromHash` (`DeviceDetails.tsx:300-306`) already reads only the first `/` segment, so `#performance/storage` selects the Performance tab today. What is missing is the second segment. Add `performanceSectionFromHash` beside `anomalyIdFromHash` (`:308-311`): `[tab, section] = hash.split('/')`, `tab === 'performance' && section === 'storage'` → `'storage'`. Add `const [performanceSection, setPerformanceSection] = useHashState<'storage' | undefined>(undefined, performanceSectionFromHash)` beside the other hash states (`:394-406`); `switchTab` (`:438-444`) also calls `setPerformanceSection(undefined)`. In the Performance panel (`:1246-1254`) render `<DeviceStorageCard deviceId={device.id} focused={performanceSection === 'storage'} />` between `DevicePerformanceGraphs` and `DeviceAnomaliesPanel`. Not on Overview.

- [ ] **Step 1: Write the failing tests.** Copy the device fixture, `fetchWithAuth` mock, extension-slot mock and `installAstroClientRouterStandIn` setup from `DeviceDetails.hashNavigation.test.tsx:1-80`. Mock `./storage/DeviceStorageCard` with a stub rendering `<div data-testid="device-storage-card" data-focused={String(!!focused)} />`, and stub `./DevicePerformanceGraphs` and `./DeviceAnomaliesPanel` with their own test ids.

```ts
it.each([['performance/storage', 'storage'], ['performance', undefined], ['hardware/storage', undefined], ['performance/other', undefined]])(
  'performanceSectionFromHash(%s) = %s', (hash, out) => expect(performanceSectionFromHash(hash)).toBe(out));
it('#performance/storage opens Performance with the Storage card focused, below the charts', async () => {
  window.location.hash = '#performance/storage';
  // render -> stub card data-focused="true"; DOM order: performance-graphs stub, card, anomalies stub
});
it('#performance shows the card unfocused', async () => {});
it('switching tabs and back clears the focus', async () => {});
it('the card is not on Overview', async () => {});
```

- [ ] **Step 2: Run to verify it fails.** `cd apps/web && npx vitest run src/components/devices/DeviceDetails.storageDeepLink.test.tsx`. Expected: FAIL (`performanceSectionFromHash` not exported; no card on the tab).
- [ ] **Step 3: Implement the parser, the state and the mount.**
- [ ] **Step 4: Run to verify it passes,** together with the existing hash suites: `cd apps/web && npx vitest run src/components/devices/DeviceDetails.storageDeepLink.test.tsx src/components/devices/DeviceDetails.hashNavigation.test.tsx src/components/devices/DeviceDetails.tabLayout.test.tsx src/components/devices/DeviceDetails.overviewOrder.test.tsx`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(web): Storage card on the Performance tab with #performance/storage"`

---

### Task 5: Links from the Hardware tab and Disk Cleanup, then pre-PR checks

**Files:**
- Modify: `apps/web/src/components/devices/DeviceHardwareInventory.tsx`, `apps/web/src/components/devices/filesystem/VolumePicker.tsx`
- Test: `apps/web/src/components/devices/DeviceHardwareInventory.storageLink.test.tsx` (new), `apps/web/src/components/devices/filesystem/VolumePicker.test.tsx`

**Interfaces:**
- Consumes: `HashLink` (`components/shared/HashLink.tsx`, which fires a real `hashchange` under Astro's router); Task 2 link keys; the C6 target.

One link per surface (the spec's "each get a link" read as the two surfaces): `HashLink hash="performance/storage"` with `storageHistoryLink` text.
- **Hardware tab:** in the Disk Drives card header beside the heading (`DeviceHardwareInventory.tsx:578-582`), `data-testid="hardware-disks-storage-link"`.
- **Disk Cleanup:** beside the "Volumes" label (`VolumePicker.tsx:84-87`), `data-testid="volume-picker-storage-link"`, rendered only with the chip list. Not inside a chip: each chip is a `<button>` (`:94-108`), and an anchor inside a button is invalid HTML.

- [ ] **Step 1: Write the failing tests.**

```ts
// DeviceHardwareInventory.storageLink.test.tsx (fetch mock as DeviceHardwareInventory.diskUsedPercent.test.tsx:5-21)
it('the Disk Drives card links to the Storage card', async () => {
  const link = await screen.findByTestId('hardware-disks-storage-link');
  expect(link).toHaveAttribute('href', '#performance/storage');
  expect(link).toHaveTextContent('Storage history');
  await userEvent.click(link);
  expect(window.location.hash).toBe('#performance/storage');
});
// VolumePicker.test.tsx
it('links to the Storage card next to the volume list, outside every chip', () => {
  const link = screen.getByTestId('volume-picker-storage-link');
  expect(link).toHaveAttribute('href', '#performance/storage');
  for (const chip of screen.getAllByTestId('volume-chip')) expect(chip.contains(link)).toBe(false);
});
it('shows no storage link while loading, on error or with no volumes', () => {});
```

- [ ] **Step 2: Run to verify they fail.** `cd apps/web && npx vitest run src/components/devices/DeviceHardwareInventory.storageLink.test.tsx src/components/devices/filesystem/VolumePicker.test.tsx`. Expected: FAIL (no element with those test ids).
- [ ] **Step 3: Add the two links.**
- [ ] **Step 4: Run to verify they pass.** Same command, plus the other `DeviceHardwareInventory.*.test.tsx` files. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(web): link the Hardware disk list and Disk Cleanup volumes to the Storage card"`
- [ ] **Step 6: Pre-PR checks** (index, "What every wave plan assumes").
  - Scoped first: `cd apps/web && npx vitest run src/components/devices src/locales src/lib/i18n src/lib/__tests__`. Then the whole web suite, `pnpm --filter @breeze/web test --run` (about ten minutes; `keyUsage.test.ts` and the i18n suites fail only there or in `src/lib/i18n`). Expected: PASS.
  - `cd apps/web && NODE_OPTIONS=--max-old-space-size=12288 pnpm exec astro check; echo "exit=$?"` (the CI typecheck; read the exit code, do not pipe). Expected: `exit=0`. `pnpm --filter @breeze/web lint`. Expected: exit 0.
  - No file outside `apps/web` changes in this wave, so the API suite and test stack are not needed. If one does, run the API suite too.
  - PR body: `Closes #<W04 sub-issue>`; `pt-BR strings are machine-drafted pending native review`; `es-419, fr-FR, fr-CA, de-DE, and it-IT strings are machine-drafted pending native review` (wording from `apps/web/src/locales/README.md`; say the same of `tr-TR`); a screenshot of the card on a stack is welcome but not required.

---

## Copy (en)

Under `deviceStorageCard` in `devices.json` unless noted. `·` is a middle dot (U+00B7).

| Key | English |
|---|---|
| `title` | Storage |
| `rangeAll` | All |
| `rangeAria` | Storage history range |
| `usedFree` | {{used}} used · {{free}} free |
| `usedFreeAsOf` (as shipped) | {{used}} used · {{free}} free · as of {{date}} |
| `growing` | Filling at {{pace}} a month · full around {{date}} |
| `growingRange` | Filling at {{pace}} a month · full around {{date}} ({{earliest}} to {{latest}}) |
| `growingEarliest` | Filling at {{pace}} a month · full around {{date}} (as early as {{earliest}}) |
| `fullNow` | Full now · filling at {{pace}} a month |
| `variable` | No steady trend |
| `variableEarliest` | No steady trend · could fill as early as {{earliest}} |
| `stable` | Stable · {{pace}} a month |
| `stableNoChange` | Stable · no measurable change |
| `stale` | No usage recorded since {{date}} |
| `insufficientDays_one` / `_other` | Recording since {{since}} · trend available in about {{count}} day / days |
| `insufficientWeeks_one` / `_other` | Recording since {{since}} · trend available in about {{count}} week / weeks |
| `sharesCapacity` | Shares space with {{mountPoint}}, whose forecast covers both |
| `sharesCapacityUnknown` | Shares space with another volume on this disk |
| `estimatedForecast` | Estimate: uses system-drive metrics from before recording began |
| `need` | At this pace: {{need1y}} needed in 1 year, {{need3y}} in 3 years |
| `estimatedNote` | Estimated from system-drive metrics before {{date}} |
| `legendUsed` / `legendCapacity` / `legendEstimated` / `legendProjection` | Used / Capacity / Estimated / Projection |
| `empty` | No volume history yet. It starts with the device's next disk report. |
| `noDataInRange` | No history in this range. |
| `loadError` | Could not load storage history. |
| `deviceHardwareInventory.storageHistoryLink` | Storage history |
| `deviceFilesystemTab.storageHistoryLink` | Storage history |

The forecast line joins the state sentence and, when flagged, ` · ` plus `estimatedForecast`.

## Test ids

| Test id | Element |
|---|---|
| `device-storage-card` | Card root (C6) |
| `device-storage-volume` (+ `data-volume-key`) | One volume block (C6) |
| `device-storage-range-30d`, `-90d`, `-1y`, `-all` | Range buttons |
| `device-storage-forecast` | Forecast line |
| `device-storage-need` | 1-year / 3-year need line |
| `device-storage-chart` | Chart container |
| `device-storage-estimated-note` | Estimated-points note |
| `device-storage-empty`, `device-storage-error` | Empty and error states |
| `hardware-disks-storage-link`, `volume-picker-storage-link` | The two links |
