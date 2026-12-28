# Printer Supplies W03 — Web Page Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A read-only page at `/monitoring/printers` with a Supplies tab and a Usage tab, summary cards
that filter, CSV export, a sidebar entry, and a docs page.

**Architecture:** One React island fetches the two W02 reads and keeps tab and filters in the URL hash.
Filtering, sorting, period maths and CSV building are pure modules with their own tests; the components
only render. Nothing on the page mutates.

**Tech Stack:** Astro, React, react-i18next, Vitest + jsdom + testing-library, Playwright.

**Spec:** `docs/superpowers/specs/monitoring/2026-12-03-printer-supplies-dashboard-design.md` §4, §8.
Index: [2026-12-03-printer-supplies.md](2026-12-03-printer-supplies.md). Depends on W02.

## Global Constraints

- Rigor: normal. Read-only UI: no mutation handlers, nothing for `runAction`.
- The page works with **all orgs** selected. Do not render `OrgRequiredState` (as
  `MonitoringAssetsDashboard` does); show an Organization column instead.
- Tab and filters live in `window.location.hash`, never in query params. Never read the hash inside
  `useState` (`no-hash-in-usestate`); same-page hash links use `HashLink` (`no-bare-hash-anchor`).
- Compare state and filters against machine values, never against `t(...)` output (`no-translated-comparisons`).
- Tables go in `ResponsiveTable` (`no-clipped-tables`). It renders every row twice (desktop and cards),
  so tests and Playwright scope to `responsive-table-desktop`.
- Every string is a translation key present in all eight locales (`en`, `de-DE`, `es-419`, `fr-CA`,
  `fr-FR`, `it-IT`, `pt-BR`, `tr-TR`) with identical keys and `{{variables}}`. Non-English values are
  machine-translated, not copied English (`translationCoverage` caps). No route paths and no wave names
  ("W03") in any value.
- Playwright selectors are `data-testid` only (`e2e-tests/README.md`).
- Types come from `@breeze/shared` (`PrinterFleetResponse`, `PrinterUsageResponse`, `PrinterState`).

## Review Focus

- **No printers at all.** Expect an empty state that points to Network Discovery, not an empty table.
  Pinned in Task 3.
- **A filter that matches nothing.** Expect the cards to stay, a "no printers match" message and a
  control that clears the filter. Pinned in Task 3.
- **The fleet request fails.** Expect an error with a retry button, and no cards showing zeros. Pinned in
  Task 3.
- **A state reason the page does not know** (a new `CollectionStatus` from a later API). Expect a generic
  "Not reporting" label, not a crash or a raw key. Pinned in Task 3.
- **A printer name with a comma, a quote or a leading `=`.** Expect the CSV cell escaped by `toCsv`.
  Pinned in Task 1.

---

### Task 1: Pure modules — filters, hash, periods, CSV

**Files:**
- Create: `apps/web/src/components/monitoring/printers/printerFilters.ts` + `.test.ts`
- Create: `apps/web/src/components/monitoring/printers/printersHash.ts` + `.test.ts`
- Create: `apps/web/src/components/monitoring/printers/usagePeriods.ts` + `.test.ts`
- Create: `apps/web/src/components/monitoring/printers/printersCsv.ts` + `.test.ts`

**Interfaces:**
- Produces:

```ts
// printerFilters.ts
export type PrinterStateFilter = 'all' | 'monitored' | 'attention' | 'runs_out_soon' | 'not_reporting' | 'not_monitored';
export type PrinterFilters = { state: PrinterStateFilter; siteId: string | null; query: string };
export function matchesStateFilter(row: PrinterFleetRow, filter: PrinterStateFilter): boolean;
export function filterPrinters(rows: readonly PrinterFleetRow[], filters: PrinterFilters): PrinterFleetRow[];
export function sortPrinters(rows: readonly PrinterFleetRow[]): PrinterFleetRow[];
export function lowestSupply(row: PrinterFleetRow): PrinterSupplyView | null;
export function soonestRunOut(row: PrinterFleetRow): PrinterSupplyView | null;

// printersHash.ts   (built on lib/hashParams.ts parseHashGrammar / writeHashKeys; example alerts/alertsHash.ts)
export type PrintersTab = 'supplies' | 'usage';
export type UsagePeriod = 'last30' | 'thisMonth' | 'lastMonth' | 'last90' | 'custom';
export type PrintersHashState = { tab: PrintersTab; filters: PrinterFilters; period: UsagePeriod; from: string | null; to: string | null };
export function parsePrintersHash(hash: string): PrintersHashState;
export function writePrintersHash(current: string, next: Partial<PrintersHashState>): string;

// usagePeriods.ts
export function resolveUsageRange(period: UsagePeriod, custom: { from: string | null; to: string | null }, now: Date): { from: string; to: string } | null;

// printersCsv.ts   (toCsv from lib/csvExport.ts)
export function suppliesCsv(rows: readonly PrinterFleetRow[], labels: SuppliesCsvLabels): string;
export function usageCsv(orgs: readonly PrinterUsageOrg[], labels: UsageCsvLabels): string;
```

Rules:

- `matchesStateFilter`: `monitored` is every state except `not_monitored`; `attention` is `low` or
  `critical`; `runs_out_soon` is any supply with `runsOutInDays !== null && runsOutInDays <= 14`; the
  other two match their state.
- `filterPrinters`: state, then `siteId`, then a case-insensitive `query` over name, org name, site
  name, model, serial and IP.
- `sortPrinters`: by state in the order `critical`, `low`, `not_reporting`, `no_supply_data`, `ok`,
  `not_monitored`; then lowest supply percent ascending (no percent last); then name.
- `lowestSupply` / `soonestRunOut`: the supply with the smallest non-null `percent` / `runsOutInDays`.
- Hash grammar: `#supplies&state=attention&site=<uuid>&q=hp`, `#usage&period=custom&from=2026-11-01&to=2026-11-30`.
  Anything unrecognised falls back to `supplies`, state `all`, period `last30`.
- `resolveUsageRange`, all UTC: `last30` is `today-29 … today`; `last90` is `today-89 … today`;
  `thisMonth` is the 1st … today; `lastMonth` is the previous calendar month; `custom` needs both dates
  with `from <= to`, else `null`.
- CSV columns. Supplies: organization, site, printer, model, serial, state, lowest supply, lowest
  percent, runs out in days, pages 30 d, lifetime count, last reading. Usage: organization, site,
  printer, serial, start count, end count, pages, pages per day, days covered, partial, replaced, notes.
  Headers come from `labels`; state and note cells are machine values.

- [ ] **Step 1: Write the failing tests**

```ts
// printerFilters.test.ts — row(overrides) builds a PrinterFleetRow with state 'ok' and one 60 % supply
it('attention matches low and critical only', () => {
  expect(['ok', 'low', 'critical', 'not_reporting'].map((state) => matchesStateFilter(row({ state }), 'attention')))
    .toEqual([false, true, true, false]);
});
it('monitored excludes only not_monitored', () => {
  expect(matchesStateFilter(row({ state: 'not_monitored' }), 'monitored')).toBe(false);
  expect(matchesStateFilter(row({ state: 'no_supply_data' }), 'monitored')).toBe(true);
});
it('runs_out_soon looks at estimates, not state', () => {
  expect(matchesStateFilter(row({ state: 'ok', supplies: [supply({ runsOutInDays: 14 })] }), 'runs_out_soon')).toBe(true);
  expect(matchesStateFilter(row({ supplies: [supply({ runsOutInDays: 15 })] }), 'runs_out_soon')).toBe(false);
});
it('searches name, org, site, model, serial and IP without case', () => {
  const rows = [row({ name: 'Front Desk', serialNumber: 'VNB3K12345' }), row({ name: 'Warehouse', orgName: 'Birch' })];
  expect(filterPrinters(rows, { state: 'all', siteId: null, query: 'vnb3' })).toHaveLength(1);
  expect(filterPrinters(rows, { state: 'all', siteId: null, query: 'BIRCH' })).toHaveLength(1);
});
it('sorts critical first, not_monitored last, then by lowest percent', () => {
  const sorted = sortPrinters([row({ name: 'c', state: 'not_monitored', supplies: [] }), row({ name: 'b', state: 'low', supplies: [supply({ percent: 18 })] }),
    row({ name: 'a', state: 'low', supplies: [supply({ percent: 12 })] }), row({ name: 'd', state: 'critical', supplies: [supply({ percent: 4 })] })]);
  expect(sorted.map((r) => r.name)).toEqual(['d', 'a', 'b', 'c']);
});

// printersHash.test.ts
it('round-trips tab, filters and period', () => {
  const hash = writePrintersHash('', { tab: 'supplies', filters: { state: 'attention', siteId: SITE, query: 'hp' } });
  expect(parsePrintersHash(hash)).toMatchObject({ tab: 'supplies', filters: { state: 'attention', siteId: SITE, query: 'hp' } });
});
it('falls back to defaults for an unknown hash', () => {
  expect(parsePrintersHash('#nonsense&state=wat')).toMatchObject({ tab: 'supplies', filters: { state: 'all', siteId: null, query: '' }, period: 'last30' });
});

// usagePeriods.test.ts — now = 2026-12-03T15:00:00Z
it.each([['last30', '2026-11-04', '2026-12-03'], ['last90', '2026-09-05', '2026-12-03'],
  ['thisMonth', '2026-12-01', '2026-12-03'], ['lastMonth', '2026-11-01', '2026-11-30']])(
  '%s is %s to %s', (period, from, to) => {
    expect(resolveUsageRange(period as UsagePeriod, { from: null, to: null }, NOW)).toEqual({ from, to });
  });
it('lastMonth in January is the previous December', () => {
  expect(resolveUsageRange('lastMonth', { from: null, to: null }, new Date('2027-01-15T00:00:00Z')))
    .toEqual({ from: '2026-12-01', to: '2026-12-31' });
});
it('custom needs both dates in order', () => {
  expect(resolveUsageRange('custom', { from: '2026-11-10', to: null }, NOW)).toBeNull();
  expect(resolveUsageRange('custom', { from: '2026-11-10', to: '2026-11-01' }, NOW)).toBeNull();
});

// printersCsv.test.ts
it('escapes a name with a comma, a quote and a leading equals sign', () => {
  const csv = suppliesCsv([row({ name: '=HP "Front", 2nd floor' })], LABELS);
  const [, line] = csv.split('\n');
  expect(line).toContain('""Front""');
  expect(line!.startsWith('=')).toBe(false);
  expect(csv.split('\n')).toHaveLength(2);
});
it('usage csv has one line per usage row with machine notes', () => {
  const csv = usageCsv([{ orgId: 'o', orgName: 'Acme', totalPages: 448, printerCount: 1, replacements: 0,
    printers: [usageRow({ partial: true, breaks: [{ kind: 'reset', on: '2026-11-20' }] })] }], USAGE_LABELS);
  expect(csv.split('\n')[1]).toContain('reset:2026-11-20');
});
```

- [ ] **Step 2: Run and watch them fail**

Run: `cd apps/web && npx vitest run src/components/monitoring/printers`
Expected: FAIL, modules not found.

- [ ] **Step 3: Implement the four modules** to the Interfaces block and rules.

- [ ] **Step 4: Run the tests**

Run: `cd apps/web && npx vitest run src/components/monitoring/printers`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/components/monitoring/printers/
git commit -m "feat(web): printer page filters, hash state, usage periods and CSV builders (#13018 W03)"
```

---

### Task 2: Navigation, route scope and strings

**Files:**
- Create: `apps/web/src/pages/monitoring/printers.astro` (copy `pages/monitoring/index.astro`; `titleKey="titles.printers"`, island `PrintersPage`)
- Create: `apps/web/src/components/monitoring/printers/PrintersPage.tsx` (a stub that renders the page heading; Task 3 fills it)
- Modify: `apps/web/src/components/layout/Sidebar.tsx` (item after the Network item at line 383; add `Printer` to the lucide import)
- Modify: `apps/web/src/components/layout/Sidebar.nav.test.tsx` (lines 117–131, add `'/monitoring/printers'` after `'/monitoring'`)
- Modify: `apps/web/src/lib/routeScope.ts` (above line 79) and `apps/web/src/lib/routeScope.test.ts`
- Modify: `apps/web/src/lib/paletteIndex.ts` (move the `'printers'` keyword from `NAV_KEYWORDS['/monitoring']` to the new href)
- Modify, all eight locales: `common.json` (`nav.printers`), `pages.json` (`titles.printers`), `monitoring.json` (a `printers` block)

**Interfaces:**
- Produces: nav item `{ name: 'Printers', labelKey: 'nav.printers', href: '/monitoring/printers', icon: Printer, requiredPermission: { resource: 'devices', action: 'read' } }`;
  route scope `{ pattern: /^\/monitoring\/printers$/, kind: 'org-or-all' }`; translation namespace
  `monitoring`, keys under `printers.*`.

Keys in `monitoring.json` → `printers` (English values; Task 3 uses exactly these):

| Key | English |
|---|---|
| `title` | Printers |
| `cards.monitored` / `cards.low` / `cards.runsOutSoon` / `cards.notReporting` / `cards.notMonitored` | Monitored / Low supplies / Runs out in 14 days / Not reporting / Not monitored |
| `tabs.supplies` / `tabs.usage` | Supplies / Usage |
| `filters.allSites` / `filters.allStates` / `filters.search` / `filters.clear` | All sites / All printers / Search printers / Clear filters |
| `columns.printer` / `organization` / `site` / `supplies` / `lowest` / `runsOut` / `pages30d` / `lastReading` | Printer / Organization / Site / Supplies / Lowest / Runs out / Pages, 30 days / Last reading |
| `state.notMonitored` / `state.noSupplyData` / `state.notReporting` / `state.paused` | Not monitored / No supply data / Not reporting / Monitoring paused |
| `state.notReportingSince` | Not reporting since {{date}} |
| `reason.failing` / `noAgent` / `noTemplate` / `assetMoved` / `neverPolled` | Polling is failing / No agent can reach it / No SNMP template / The device moved / Not polled yet |
| `supply.ok` / `supply.unknown` / `supply.spaceLeft` | Some remaining / Level unknown / {{percent}} % space left |
| `flags.lowToner` / `flags.noToner` | Low toner / Out of toner |
| `runsOut.days` / `runsOut.capped` / `runsOut.basis` / `runsOut.learning` | ~{{count}} days / 180+ days / {{from}} % to {{to}} % over {{days}} days / Needs at least 7 days of readings |
| `actions.setUp` / `actions.exportCsv` / `actions.retry` | Set up monitoring / Export CSV / Try again |
| `empty.noPrinters` / `empty.noPrintersHint` / `empty.noMatch` | No printers found yet / Run a network discovery to find printers / No printers match these filters |
| `truncated` | Showing the first {{count}} printers. Pick an organization to see the rest. |
| `error` | Could not load printers |
| `usage.period.last30` / `thisMonth` / `lastMonth` / `last90` / `custom` | Last 30 days / This month / Last month / Last 90 days / Custom |
| `usage.columns.serial` / `startCount` / `endCount` / `pages` / `perDay` / `replaced` / `coverage` | Serial / Start count / End count / Pages / Per day / Replaced / Coverage |
| `usage.orgTotal` | {{pages}} pages, {{printers}} printers, {{replaced}} supplies replaced |
| `usage.coverage` | {{covered}} of {{days}} days |
| `usage.partial` | Readings begin {{date}} |
| `usage.break.reset` / `usage.break.implausibleJump` | Counter reset on {{date}} / Counter jumped on {{date}}, not counted |
| `usage.empty` | No readings in this period |

- [ ] **Step 1: Update the two guard tests first**

In `Sidebar.nav.test.tsx` add `'/monitoring/printers'` after `'/monitoring'` in the fleet-management
list. In `routeScope.test.ts` add:

```ts
it('the printers page works with all orgs selected', () => {
  expect(classifyRoute('/monitoring/printers').kind).toBe('org-or-all');
  expect(classifyRoute('/monitoring').kind).toBe('org-required');
});
```

Use the file's own lookup function name if it is not `classifyRoute`.

- [ ] **Step 2: Run and watch them fail**

Run: `cd apps/web && npx vitest run src/components/layout/Sidebar.nav.test.tsx src/lib/routeScope.test.ts`
Expected: FAIL on the missing href and on `org-required` for the printers path.

- [ ] **Step 3: Add the page, the stub component, the nav item, the route-scope entry, the palette keyword and the strings in all eight locales**

- [ ] **Step 4: Run the guards**

Run:
```bash
cd apps/web && npx vitest run src/components/layout/Sidebar.nav.test.tsx src/lib/routeScope.test.ts \
  src/lib/paletteIndex.test.ts src/lib/i18n src/locales
```
Expected: PASS (`localeParity`, `keyUsage`, `titleKeyUsage`, `translationCoverage`,
`humanizedKeyRegression`, `monitoringNoInternalWaveNames`).

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/pages/monitoring/printers.astro apps/web/src/components/monitoring/printers/PrintersPage.tsx \
  apps/web/src/components/layout/ apps/web/src/lib/routeScope.ts apps/web/src/lib/routeScope.test.ts \
  apps/web/src/lib/paletteIndex.ts apps/web/src/locales/
git commit -m "feat(web): Printers nav entry, all-orgs route scope and strings (#13018 W03)"
```

---

### Task 3: The page

**Files:**
- Modify: `apps/web/src/components/monitoring/printers/PrintersPage.tsx`
- Create: `PrinterSummaryCards.tsx`, `PrinterSuppliesTable.tsx`, `PrinterUsageTable.tsx`, `MiniSupplyBar.tsx` (same folder)
- Test: `apps/web/src/components/monitoring/printers/PrintersPage.test.tsx`

**Interfaces:**
- Consumes: Task 1 modules, Task 2 keys, `fetchWithAuth` (`stores/auth`), `useOrgStore` (`stores/orgStore`),
  `useOrgScope` (`@/hooks/useOrgScope`), `StatCard` (`components/billing/shared/StatCard.tsx`, imported
  across folders, not moved), `ResponsiveTable` + `DataCard` + `CardField` (`components/shared/ResponsiveTable.tsx`),
  `EmptyState` (`components/shared/EmptyState.tsx`), `downloadBlob` (`lib/downloadBlob`),
  `buildDetailHash('overview', 'monitoring')` (`devices/networkDevice/settings/settingsHash.ts:37`).
- Produces `data-testid`s: `printers-card-{monitored|low|runsOutSoon|notReporting|notMonitored}`,
  `printers-tab-{supplies|usage}`, `printers-filter-state`, `printers-filter-site`, `printers-search`,
  `printers-export-csv`, `printer-row-<assetId>`, `printer-setup-<assetId>`, `printers-truncated`,
  `printers-empty`, `printers-no-match`, `printers-error`, `printers-usage-period`,
  `printer-usage-row-<assetId>-<serial or "none">`.

Behaviour:

- Fetch `/monitoring/printers` on mount and when the org scope changes; fetch
  `/monitoring/printers/usage?from=&to=` when the Usage tab is open and the range resolves. Guard both
  with a request sequence number so an older response cannot replace a newer one
  (`FleetPostureReport.tsx:271-305`).
- Cards: Low supplies shows `summary.low + summary.critical`. Each card sets its filter (`monitored`,
  `attention`, `runs_out_soon`, `not_reporting`, `not_monitored`); clicking the active card clears it.
- Organization column only when the scope is all orgs.
- The site filter lists the sites present in the loaded rows. Rows keep the fixed order from
  `sortPrinters`; there are no sortable headers in this step.
- Supplies cell: one `MiniSupplyBar` per supply (`levelState 'numeric'`: a bar at `percent`, warning
  colour at ≤ 20; `'ok'`: the `supply.ok` text, no bar; `'unknown'`: the `supply.unknown` text).
  Receptacles use `supply.spaceLeft`.
- Lowest cell: `lowestSupply` label and percent, or the `flags.*` text when there is no numeric supply
  and `errors` has `lowToner` / `noToner`.
- Runs out cell: `soonestRunOut` as `runsOut.days` or `runsOut.capped`, with `runsOut.basis` as the
  tooltip; `–` with `runsOut.learning` when there is no estimate.
- State rows: `not_monitored` shows `actions.setUp` linking to
  `/devices/network/<assetId>` plus the monitoring settings hash; `not_reporting` shows
  `state.paused` for reason `paused`, otherwise `state.notReportingSince` and the matching `reason.*`,
  falling back to `state.notReporting` for a reason with no key; `no_supply_data` shows its text.
- A row links to `/devices/network/<assetId>`.
- Usage tab: one section per org with `usage.orgTotal`; partial rows show `usage.partial`; each break
  shows its `usage.break.*`.
- Export CSV exports the visible tab: supplies rows as filtered, or the loaded usage.

- [ ] **Step 1: Write the failing component test**

Mocks as in `components/monitoring/MonitoringAssetsDashboard.test.tsx:1-55`. `FLEET` is a
`PrinterFleetResponse` with one printer per state; `desktop()` is `within(screen.getByTestId('responsive-table-desktop'))`.

```ts
it('shows the five cards, with low and critical added together', async () => {
  renderPage({ fleet: { ...FLEET, summary: { monitored: 5, low: 2, critical: 1, runsOutSoon: 3, notReporting: 1, notMonitored: 4 } } });
  expect(await screen.findByTestId('printers-card-low')).toHaveTextContent('3');
  expect(screen.getByTestId('printers-card-notMonitored')).toHaveTextContent('4');
});
it('a card filters the table and writes the hash; clicking it again clears it', async () => {
  renderPage({ fleet: FLEET });
  await userEvent.click(await screen.findByTestId('printers-card-notMonitored'));
  expect(desktop().getAllByTestId(/^printer-row-/)).toHaveLength(1);
  expect(window.location.hash).toContain('state=not_monitored');
  expect(screen.getByTestId('printers-card-notMonitored')).toHaveAttribute('aria-pressed', 'true');
  await userEvent.click(screen.getByTestId('printers-card-notMonitored'));
  expect(desktop().getAllByTestId(/^printer-row-/)).toHaveLength(FLEET.printers.length);
});
it('works with all orgs selected and shows the Organization column only then', async () => {
  renderPage({ fleet: FLEET, scope: 'all' });
  expect(await desktop().findByText('Acme')).toBeInTheDocument();
  expect(screen.queryByTestId('org-required-state')).not.toBeInTheDocument();
  cleanup();
  renderPage({ fleet: FLEET, scope: 'org' });
  await screen.findByTestId('printers-card-monitored');
  expect(desktop().queryByText('Acme')).not.toBeInTheDocument();
});
it('a not_monitored row links to the device monitoring settings', async () => {
  renderPage({ fleet: FLEET });
  expect(await desktop().findByTestId(`printer-setup-${NOT_MONITORED_ID}`))
    .toHaveAttribute('href', expect.stringContaining(`/devices/network/${NOT_MONITORED_ID}#overview/settings/monitoring`));
});
it('draws a bar for a numeric supply and text for a sentinel', async () => { /* bar style width 12%; "Some remaining" with no bar */ });
it('falls back to a generic label for an unknown reason', async () => {
  renderPage({ fleet: withRow({ state: 'not_reporting', stateReason: 'quantum_flux' }) });
  expect(await desktop().findByText(/Not reporting/)).toBeInTheDocument();
  expect(desktop().queryByText(/quantum_flux|reason\./)).not.toBeInTheDocument();
});
it('shows the discovery empty state when there are no printers', async () => {
  renderPage({ fleet: { ...FLEET, printers: [], summary: ZERO } });
  expect(await screen.findByTestId('printers-empty')).toBeInTheDocument();
  expect(screen.queryByTestId('responsive-table-desktop')).not.toBeInTheDocument();
});
it('keeps the cards and offers to clear when a filter matches nothing', async () => {
  window.location.hash = '#supplies&q=zzzz';
  renderPage({ fleet: FLEET });
  expect(await screen.findByTestId('printers-no-match')).toBeInTheDocument();
  expect(screen.getByTestId('printers-card-monitored')).toBeInTheDocument();
});
it('shows an error with retry and no zero cards when the request fails', async () => {
  renderPage({ fleetStatus: 500 });
  expect(await screen.findByTestId('printers-error')).toBeInTheDocument();
  expect(screen.queryByTestId('printers-card-monitored')).not.toBeInTheDocument();
});
it('shows the truncated notice', async () => { /* truncated: true -> printers-truncated */ });
it('an older response cannot replace a newer one', async () => { /* resolve request 1 after request 2; rows are request 2's */ });
it('the usage tab marks partial rows and counter breaks and keeps two serials apart', async () => {
  window.location.hash = '#usage';
  renderPage({ fleet: FLEET, usage: USAGE });
  expect(await desktop().findByText(/Readings begin/)).toBeInTheDocument();
  expect(desktop().getByText(/Counter reset on/)).toBeInTheDocument();
  expect(desktop().getAllByTestId(new RegExp(`^printer-usage-row-${TWO_SERIALS_ID}-`))).toHaveLength(2);
});
```

- [ ] **Step 2: Run and watch it fail**

Run: `cd apps/web && npx vitest run src/components/monitoring/printers/PrintersPage.test.tsx`
Expected: FAIL, the stub renders none of the test ids.

- [ ] **Step 3: Implement the five components** to the Behaviour list.

- [ ] **Step 4: Run the page tests and the web lint-style guards**

Run: `cd apps/web && npx vitest run src/components/monitoring/printers src/lib/__tests__`
Expected: PASS (`no-hash-in-usestate`, `no-bare-hash-anchor`, `no-clipped-tables`,
`no-translated-comparisons`, `no-silent-mutations`).
Run: `pnpm --filter @breeze/web exec astro check`
Expected: 0 errors.

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/components/monitoring/printers/
git commit -m "feat(web): printer supplies and usage page (#13018 W03)"
```

---

### Task 4: The device card adopts "some remaining"

**Files:**
- Modify: `apps/web/src/components/devices/networkDevice/health/printerMib.ts` (`SupplyReading` gains `levelState: SupplyLevelState`)
- Modify: `apps/web/src/components/devices/networkDevice/health/PrinterHealth.tsx` (`SupplyMeter`, line 41)
- Modify: `apps/web/src/components/devices/networkDevice/health/PrinterHealth.test.tsx`
- Modify, all eight locales: `devices.json` (one key beside the card's existing "unknown" supply text)

**Interfaces:**
- Consumes: `supplyLevelState` (`@breeze/shared`).

- [ ] **Step 1: Write the failing test**

```ts
it('shows "some remaining" for a level of -3 and "unknown" for -2', () => {
  render(<PrinterHealth collection={collectionWithLevels({ '1.1': '-3', '1.2': '-2' })} />);
  expect(screen.getByText(/Some remaining/)).toBeInTheDocument();
  expect(screen.getAllByText(/unknown/i)).toHaveLength(1);
});
```

- [ ] **Step 2: Run and watch it fail**

Run: `cd apps/web && npx vitest run src/components/devices/networkDevice/health/PrinterHealth.test.tsx`
Expected: FAIL, both supplies read unknown.

- [ ] **Step 3: Add `levelState` to `SupplyReading`, render the new text when it is `'ok'`, add the key to all eight locales**

- [ ] **Step 4: Run the card and locale tests**

Run: `cd apps/web && npx vitest run src/components/devices/networkDevice src/lib/i18n src/locales`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/components/devices/networkDevice/health/ apps/web/src/locales/
git commit -m "feat(web): printer card shows 'some remaining' for supplies that report no level (#13018 W03)"
```

---

### Task 5: Docs and the Playwright spec

**Files:**
- Create: `apps/docs/src/content/docs/features/printer-supplies.mdx`
- Modify: `apps/docs/astro.config.mjs` (add the slug to "Monitoring & Alerting", lines 128–142)
- Modify: `apps/docs/src/content/docs/features/snmp.mdx` (link to the new page; line 16 says "Network Monitor", the page is named "Network")
- Create: `e2e-tests/pages/PrintersPage.ts`, `e2e-tests/tests/printer-supplies.spec.ts`

The docs page covers, in this order: what the page answers; how a printer gets onto it (discovery, then
SNMP monitoring with a printer template on the device's settings); what each state means; how the
run-out estimate is made and when it is withheld; the usage report, coverage and counter breaks; limits
(days are UTC, printers that report no level, one counter per printer, readings start when the feature
is deployed). Frontmatter `title` and `description`. Example addresses use `example.com` only.

The Playwright spec is not part of CI. It seeds through `psql` in the Postgres container, the way
`e2e-tests/tests/monitor-clears-when.spec.ts:17-38` does: one `discovered_assets` row typed `printer`,
one `snmp_devices` row with `last_status = 'online'`, one `network_printers` row, two
`network_printer_supplies` rows (one at 8 % of capacity), and daily readings for today.

- [ ] **Step 1: Write the spec**

```ts
test('the printers page lists a seeded printer and filters by the low card', async ({ authedPage }) => {
  const printers = new PrintersPage(authedPage);
  await printers.goto();
  await expect(printers.card('monitored')).toContainText('1');
  await printers.card('low').click();
  await expect(printers.desktopRow(assetId)).toBeVisible();
  await printers.tab('usage').click();
  await expect(printers.usagePeriod()).toBeVisible();
});
```

`PrintersPage` exposes `goto()`, `card(key)`, `tab(key)`, `desktopRow(assetId)` and `usagePeriod()`,
each a `getByTestId` locator; `desktopRow` is scoped inside `responsive-table-desktop`.

- [ ] **Step 2: Run it against a worktree stack**

Run: `pnpm wt-stack up` (see `.claude/skills/worktree-stack/SKILL.md`), then
`cd e2e-tests && pnpm test tests/printer-supplies.spec.ts`
Expected: PASS. Then `pnpm wt-stack down`.

- [ ] **Step 3: Write the docs page and add its slug; build the docs**

Run: `pnpm --filter @breeze/docs exec astro check && pnpm --filter @breeze/docs build`
Expected: 0 errors; the page appears under "Monitoring & Alerting".

- [ ] **Step 4: Run the whole web unit suite, then commit**

Run: `cd apps/web && npx vitest run`
Expected: PASS.

```bash
git add apps/docs/ e2e-tests/pages/PrintersPage.ts e2e-tests/tests/printer-supplies.spec.ts
git commit -m "docs: printer supplies page; e2e spec for the printers page (#13018 W03)"
```

PR body: `Closes #<W04 sub-issue>`, a screenshot of both tabs, "non-English strings are machine-drafted
pending native review", and a note that the device card now shows "some remaining" for a level of `-3`.
