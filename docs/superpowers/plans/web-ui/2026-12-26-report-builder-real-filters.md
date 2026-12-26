---
tracking_issue: LanternOps/breeze#14914
---

# The Report Builder's Choices Reach the Report — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement one wave of this plan task by task. Read the spec, the global
> sections here, then your wave. In every task the failing test is written and seen red first.

**Problem.** A technician adds the rule "Severity is critical", sees a short table in the preview and saves. The
customer receives every alert. Most choices of the report builder change only its preview.

**Goal.** What the builder offers is what the report does. The server filters the finished rows and picks the columns,
and the preview shows the first rows of that same result. No stored report changes until a person changes it.

**Spec.** `docs/superpowers/specs/web-ui/2026-12-22-report-builder-real-filters-spec.md`, approved 2026-12-26 with
option A on D1 to D9. The rulings are final. "§" below means that spec.

**Written against.** `main` at `ae4f50eb71`. API paths are relative to `apps/api/src/`, web paths to `apps/web/src/`,
unless they start with `apps/`, `packages/`, `docs/` or `e2e-tests/`. "Builder" is
`components/reports/ReportBuilder.tsx`, "generators" is `services/reportGenerationService.ts`. Lines drift: find each
symbol again before you edit.

**Evidence.** **verified**: the author read the code at that commit. **inferred**: a conclusion that the wave confirms
first. A `path:line` with no label is verified. Nothing was run in a browser.

## What exists

| Part | Today |
|---|---|
| Making a report | `dispatchReportGeneration` (generators `:1101-1166`) is the one path for Generate, the preview, the schedule worker and service deliverables. Order: type and system authority, owner scope, preflight, portal type, device groups, empty site scope, generator |
| The five types | `device_inventory`, `software_inventory`, `alert_summary`, `compliance`, `performance`. They share the loose `legacyReportConfigSchema` (`services/reportConfigSchemas.ts:38`), so an unknown key is stored and ignored |
| Checks on save | `parseStoredReportConfig` (`routes/reports/schemas.ts:144`), with `groupIdsIssue` (`:115`) as the pattern for "this type does not take this key". The assistant's `create` and `update` do not call it (`services/aiToolsFleet.ts:3715-3721`, `:3755-3761`) |
| Naming a scope | Device groups are named in the preview, PDF, email, CSV and Excel (`reportDeviceGroupLine`, `packages/shared/src/reportPdf/reportPdf.ts:246`; `reportDeviceGroupNotes`, `packages/shared/src/utils/reportRunCsv.ts:25`) |
| Filter language | `FilterConditionGroup` (`packages/shared/src/types/filters.ts:123`), size limits (`validators/filterBounds.ts`), and `FilterBar` (`components/shared/filter/FilterBar.tsx`), which takes any field list and state |
| Size limits | Software only (`packages/shared/src/reportLimits.ts`): refused above 300,000 rows, no PDF above 4,000 |
| Done already | The software report reads `software_inventory` (#15011). That was D8 |

## Global constraints

- **Old reports.** A config without `selection` gives the same rows, columns and summary as today, byte for byte. The old
  keys (`filterConditions`, `columns`, `groupBy`, `aggregation`, `chartType`, `dataSource`, `exportFormats`,
  `saveTemplate`, `templateName`, `legacyFilters`) are never read by a generator of the five types, in any release.
- **Nobody's rules are converted or applied for them** (D1). Old rules leave a config only when a person saves with the
  new filter or presses "Remove these rules".
- **Tenant rules** (§4). Organization, site, device group and hidden-device conditions stay in the generators' SQL,
  unchanged. `selection` works on rows that already passed them. It adds no query, no join and no field. The evaluator
  takes rows, never SQL and never an id of an organization or a site.
- **Fail closed.** An unknown field, a wrong operator, an empty value list or a damaged stored `selection` is an error
  with the code `selection_invalid`. It is never "no filter", and no recipient gets a message.
- **Order of refusals.** `selection` is checked after type, owner and authority, so a caller without access learns
  nothing.
- **No migration, table, column, permission, setting, flag or environment variable.** So nothing is registered for cascade
  or export. A wave that finds it needs one stops and amends this plan.
- **A published field key is never renamed or removed.** Stored filters name it.
- **A possible security gap is never described** in a PR, an issue or a file here. Hand it to the maintainers privately.
- Mutations go through `runAction`. The preview is not a mutation and keeps its `runaction-exempt` comment. Every new
  control has a `data-testid`; existing ones stay unless the control goes.
- A new, changed or removed English key changes in all eight locales (`de-DE en es-419 fr-CA fr-FR it-IT pt-BR tr-TR`).
- Public repository: no customer or person names, hosts or environment details.
- **Every PR** targets `main` and closes only its own wave issue. A web PR carries the `docs/agents/ui-coherence.md`
  §6 statement, and fills in the "Fixed" part of each finding that it fixes in
  `docs/testing/ui-coherence/dashboard-reports/`.

## The contract

### The key

```ts
// packages/shared/src/reportSelection/types.ts
export const REPORT_SELECTION_TYPES = [
  'device_inventory', 'software_inventory', 'alert_summary', 'compliance', 'performance',
] as const;
export type ReportSelectionType = (typeof REPORT_SELECTION_TYPES)[number];

/** config.selection. Absent = every row and every column, as today. */
export interface ReportSelection {
  version: 1;
  filter?: FilterConditionGroup;
  columns?: string[];            // in the order of the report; absent = all columns
}

export interface ReportRowField extends Pick<FilterFieldDefinition, 'key' | 'label' | 'type' | 'operators' | 'enumValues'> {
  /** false: can be a column, is not offered as a filter. */
  filterable: boolean;
}
export const REPORT_ROW_FIELDS: Readonly<Record<ReportSelectionType, readonly ReportRowField[]>>;
```

`FilterFieldDefinition` also needs a `category`; the web adds one when it draws the list. `label` is the English label
used in documents; the web translates by key.

### The validator

```ts
// packages/shared/src/reportSelection/parse.ts
export const MAX_REPORT_FILTER_CONDITIONS = 50;
export const MAX_REPORT_FILTER_LIST_VALUES = 100;
export const MAX_REPORT_FILTER_TEXT = 500;       // characters in one text value

export type ReportSelectionIssue = { path: (string | number)[]; message: string };
export function parseReportSelection(
  type: string,
  raw: unknown,
): { ok: true; selection: ReportSelection } | { ok: false; issues: ReportSelectionIssue[] };
```

Checked in this order:

1. `type` is one of the five. Any other type refuses the key.
2. `raw` is an object with only `version`, `filter` and `columns`; `version` is `1`; at least one of the other two is
   there.
3. `checkFilterBounds(raw.filter)` (`validators/filterBounds.ts:55`) **before** any recursive parse, then
   `filterConditionGroupSchema` (`validators/filters.ts`), then at most 50 conditions. The filter is not empty, and nor is
   any nested group: an empty group is true for every row.
4. Every condition: `field` is a filterable field of the type; `operator` is in that field's list; `value` fits:

| Field type or operator | Value |
|---|---|
| text | not blank, at most 500 characters |
| number | a finite number; no numeric text |
| yes/no | `true` or `false`; no text |
| closed set | one of `enumValues` |
| date | a real day, only as `YYYY-MM-DD`; 31 February is refused |
| date and time | a real day as above, or an ISO text; stored as UTC with `Z`. Without a zone it is UTC, as the web reads it. (Postgres ignores an offset in a text compared with a column that has no zone: **inferred**) |
| `in`, `notIn` | 1 to 100 values, each valid for the field |
| `between` | `from` and `to`, both valid, `from` not after `to` |
| `withinLast`, `notWithinLast` | `amount` a whole number from 1 to 3650, `unit` one of the shared units |
| `isNull`, `isNotNull`, `isEmpty`, `isNotEmpty` | ignored, and stored as `''` |

5. `columns`: 1 or more, each a field of the type, none twice.

The web's own test for a complete condition (`lib/filterConditionCompleteness.ts:72`) is looser: it takes "5" and "yes".
The value editor sends real numbers and booleans, so this shows only for a filter written by hand.

### The evaluator

```ts
// apps/api/src/services/reportSelection/evaluate.ts  — server only
export function compileReportFilter(filter: FilterConditionGroup, fields: readonly ReportRowField[], now: Date)
  : (row: Record<string, unknown>) => boolean;

// apps/api/src/services/reportSelection/apply.ts
export async function applyReportSelection(
  result: ReportResult, type: ReportSelectionType, selection: ReportSelection, now: Date,
): Promise<ReportResult & { rowCountBeforeFilter: number }>;
```

- **Same meaning as the Devices list's SQL** (`applyOperator`, `services/filterEngine.ts:967`; `getIntervalSQL`, `:1060`;
  `buildGroupSQL`, `:1082`):

| Operator | Meaning |
|---|---|
| `equals`, `notEquals`, `in`, `notIn` | exact, upper and lower case count |
| `contains`, `notContains`, `startsWith`, `endsWith` | case does not count; `%` and `_` are plain characters |
| `greaterThan` … `lessThanOrEquals` | numbers |
| `before`, `after` | strictly earlier, strictly later |
| `between` | both ends included |
| `withinLast` | at or after `now` minus the time. `notWithinLast`: before it |
| `isNull`, `isNotNull` | the only operators that a missing value can match. A missing value matches no other, **negative ones included** |

- One `now` for a whole run. Calendar arithmetic is in UTC; a month back from the 31st ends on the last day of a shorter
  month, as in Postgres. A date without a time is midnight UTC, as the web reads it (`lib/filterDateTime.ts:16`).
- `issues` (a list of texts): `contains` and `notContains` compare each entry without case; `isEmpty` and `isNotEmpty`
  look at the length. The device SQL has no `notContains` for a list, so these four are defined here and not in the
  SQL half of the shared test.
- The filter is compiled once; lists become a `Set`. Rows are walked in blocks of 5,000 with a pause between blocks
  (`setImmediate`), because one software report can hold 300,000 rows and the API answers others meanwhile.
- Order of work: filter, count, recount the summary, pick columns. So a filter may name a column that is not shown.

### The words

```ts
// packages/shared/src/reportSelection/words.ts
export function reportFilterText(type: ReportSelectionType, filter: FilterConditionGroup): string;
//  "Severity is critical or high, and Triggered is within the last 7 days"
export function reportFilterNotes(filterText: string | undefined): string[];   // [] or ["Filter: …"]

// packages/shared/src/reportSelection/unapplied.ts
export interface UnappliedRule { join: 'and' | 'or' | null; field: string; operator: string; value: string }
export function unappliedReportRules(type: string, config: unknown): UnappliedRule[];     // [] = nothing to decide
```

The words are English, like every other word of these documents, and are stored in the run. The builder's own chips
use the web's translated words. A nested group stands in brackets. `unappliedReportRules` is the rule of §3.6: no
`selection.filter`, and a `filterConditions` entry with a value, or a severity in `legacyFilters` that is not in
`filters`, or a data source platform or alert severity other than "all". It never throws on a damaged config.

### Fields

Operator lists: **T** (text) = `equals notEquals contains notContains startsWith endsWith in notIn`. **N** (number) =
`equals notEquals greaterThan greaterThanOrEquals lessThan lessThanOrEquals`. **B** (yes/no) = `equals notEquals`.
**D** (date) = `before after between withinLast notWithinLast`. **E** (closed set) = `equals notEquals in notIn`.
**+0** adds `isNull isNotNull`, for a value that can be missing. Not offered: `matches` (§3.3); `between` on numbers, for
which the value editor draws dates; `equals` on an instant, which almost never matches.

**`device_inventory`** (type `DeviceInventoryRow`, generators `:400-415`)

| Key | Type | Operators | Value from |
|---|---|---|---|
| `deviceId` | text | none (column only) | `devices.id`; missing for a hand-entered asset |
| `hostname` | text | T | `devices.hostname`; the asset's name |
| `displayName` | text | T+0 | `devices.display_name`; the asset's name |
| `osType` | closed: `windows macos linux` | E+0 | `devices.os_type` |
| `osVersion`, `agentVersion` | text | T+0 | `devices`; missing for an asset |
| `status` | closed: `online offline maintenance decommissioned quarantined updating pending unknown` | E | `devices.status`; code writes `unknown` for an asset (`:542`) |
| `lastSeenAt` | date and time | D+0 | `devices.last_seen_at` |
| `enrolledAt` | date and time | D | `devices.enrolled_at`; the asset's creation |
| `cpuModel` | text | T+0 | `device_hardware` |
| `ramTotalMb`, `diskTotalGb` | number | N+0 | `device_hardware` |
| `serialNumber` | text | T+0 | `device_hardware`; the asset's serial number |
| `productSku` | text | T+0 | `device_hardware` |

A hand-entered asset has no value in the device-only fields, so a condition such as "OS version contains 11" leaves it
out.

**`software_inventory`** (generators `:561-577`)

| Key | Type | Operators | Value from |
|---|---|---|---|
| `softwareName` | text | T | the title, folded by `installedTitleColumns` (`services/installedSoftwareRows.ts`) |
| `version`, `publisher` | text | T+0 | `software_inventory` |
| `installDate` | date | D+0 | `software_inventory.install_date`, a day without a time |
| `deviceHostname` | text | T | `devices.hostname` |

**`alert_summary`** (generators `:668-683`)

| Key | Type | Operators | Value from |
|---|---|---|---|
| `title` | text | T | `alerts.title` |
| `severity` | closed: `critical high medium low info` | E | `alerts.severity` |
| `status` | closed: `active acknowledged resolved suppressed dismissed` | E | `alerts.status` |
| `triggeredAt` | date and time | D | `alerts.triggered_at` |
| `acknowledgedAt`, `resolvedAt` | date and time | D+0 | `alerts` |
| `deviceHostname` | text | T+0 | `devices.hostname`; missing for an alert without a device |
| `ruleName` | text | T+0 | `alert_rules.name` |

**`compliance`** (generators `:733-760`)

| Key | Type | Operators | Value from |
|---|---|---|---|
| `hostname` | text | T | `devices` |
| `osType` | closed, as above | E | `devices` |
| `osVersion`, `agentVersion` | text | T | `devices` |
| `status` | closed, as above without `unknown` | E | `devices` |
| `lastSeenAt` | date and time | D+0 | `devices` |
| `isCompliant` | yes/no | B | made in code: seen within 7 days and not decommissioned (`:751-755`) |
| `issues` | list | `contains notContains isEmpty isNotEmpty` | made in code (`:756-759`) |

**`performance`** (generators `:808-816`)

| Key | Type | Operators | Value from |
|---|---|---|---|
| `hostname` | text | T | `devices.hostname` |
| `avgCpu maxCpu avgRam maxRam avgDisk maxDisk` | number, percent | N | `sampleSummaryByDevice` (`services/metricsStore/read/sampleSummary.ts`), rounded to one decimal in code |

A1 re-checks which columns can be null in the schema before it fixes `+0`. Adding `+0` later is allowed, removing it
is not.

### Run options, result and errors

```ts
// generators
export type ReportRunOptions = { origin?; rowLimit?; includeRowCountBeforeFilter?: boolean };   // only the preview sets it
export type ReportResult = { …; filterText?: string; rowCountBeforeFilter?: number };
// services/reportErrors.ts
export class ReportSelectionInvalidError extends Error { readonly code = 'selection_invalid' }
```

`POST /reports/generate` takes `previewRows` (whole number, 1 to 50) beside `type`, `config` and `format`. The answer then
holds at most that many `rows`, `rowCount` after the filter and `rowCountBeforeFilter`. Neither number of a preview is
stored. `previewRows` is **never** passed on as `rowLimit`: that reads the first rows before the filter and skips the
300,000 ceiling, so a preview would show a report whose run is refused.

### Corrections to the spec, found while planning

| # | Spec or old code says | Today | This plan |
|---|---|---|---|
| K1 | The software source is the first wave | Done by #15011 | No wave |
| K2 | No type has a row limit | Software has two | The ceiling counts before the filter (OD-P1); the PDF limit counts the filtered rows |
| K3 | A CSV does not name the scope | CSV and Excel name the device groups | They name the filter too (A5, W3) |
| K4 | The assistant checks a config in the last wave | It stores a config as sent | The check moves to release 1 (A4). Otherwise a `selection` could be stored before it is allowed |
| K5 | The builder mounts `FilterBuilder` | `FilterBar` exists and is the shared bar | W4 mounts `FilterBar` |

## Releases and compatibility

**Rule: the server applies `selection` one release before anyone can store one.** Release N applies a stored `selection`
and refuses to store or preview one. Release N+1 accepts it, and the builder uses it. N+1 is never the same release as N.
The merge of A7 waits until N is tagged.

| Case | What happens |
|---|---|
| Old page (N−1), server N | The old preview sends its own filters and no `previewRows`: whole rows come back, as today. Its save stores the old keys, as today. If they hold a rule, the report gets the notice |
| New page (N), server N−1 | The server drops `previewRows` and sends every row. The page cuts to 5, uses `rowCount` for "of 37 rows", and leaves out "before the filter" |
| Page N, server N+1 | `...baseConfig` keeps a stored `selection` on save (builder `:1662`). The preview sends the config that Save would store, so it is right too. The page has no filter card, so it shows nothing about the filter |
| Page N−1, server N+1 | A save keeps `selection` in the same way. The old preview does not show it. The run is right |
| New page (N+1), server N | A filter or a column choice in the preview or in Save is a 400 with words. Nothing is stored |
| New page (N+1), server N−1 | That server would ignore `selection` without a word. So Save and Generate with a `selection` first need an answer to **this same config** that holds `rowCountBeforeFilter`, which every server from N on sends with a preview. If there is none yet, they ask for one with `previewRows: 1`. Without that number nothing is saved or generated, and the page says "This server cannot apply filters yet." |
| Worker and API of different versions during an update | Both ship in one version. The builder stores no `selection` before N+1, so a worker of N−1 can meet one only after a rollback past N |
| A `selection` that a script or the assistant stored before N | Possible, because the config is loose; it did nothing until then. Release N applies it if it is valid, and fails the run with `selection_invalid` if not. The release notes of N name the key as reserved |
| "Use template" on a saved report, page N or older, server N+1 | The copy brings the period and the fixed filters, not `selection`. The new report holds every row, and its preview shows that. W5 brings the rest, in the same release as W4 |
| Rollback | From N+1 to N at most. There runs stay right, and only editing a report with a `selection` is refused. The release notes of N+1 say so |

**What a stored report with the old keys does**

| Release | Runs | Form | List |
|---|---|---|---|
| N−1 | every row | the old rules, which filter only the preview | nothing |
| N | every row | the rules as text in the notice, with "A filter that works will come in a later version." | nothing |
| N+1 | every row | the rules as text above an empty filter card | "Filter not applied" |
| After a person adds the rules to the new filter and saves (D1) | the filtered rows, from the next run on | the new filter; the old rules are gone | no mark |
| After "Remove these rules" and a save | every row | an empty filter | no mark |
| After a save with neither | every row | the notice stays | the mark stays |

## Waves

| Wave | Release | Content | Needs | Size | Model |
|---|---|---|---|---|---|
| A1 | N | Shared contract: fields, validator, words, unapplied rules | — | M | contract by the orchestrator, code by Codex medium |
| A2 | N | Evaluator, and the shared test against the Devices list's SQL | A1 | M | Codex medium, Opus review |
| A3 | N | `previewRows` and the two counts on the generate route | — | S | Codex medium |
| A4 | N | The common path applies `selection`; every write refuses it | A2, A3 | L | Opus, security review |
| A5 | N | The filter's words in the email, PDF, CSV and Excel | A4 | M | Codex medium, security review |
| A6 | N | Series check and Combine key | A1 | M | Codex medium |
| W1 | N | Honest builder: true names, dead choices gone, server preview, template severity | A3 | L | Claude |
| W2 | N | Period, stored rules and their notice | A1, W1 | M | Claude |
| W3 | N | One config on the ad hoc page, the words in the browser's files, docs | A5, W2 | M | Claude |
| A7 | N+1 | Routes and assistant accept `selection` | N tagged | M | Codex medium, security review |
| W4 | N+1 | Filter card and column card | A7, W2, W3 | L | Claude |
| W5 | N+1 | Mark in the list, series, copies from saved reports, docs, end to end | W4 | M | Claude |

```text
Release N     A1 ──► A2 ──┐
               │          ├─► A4 ──► A5 ──────┐
              A3 ─────────┘                   │
               │                              ▼
               └──► W1 ──────► W2 ──────────► W3
              A1 ──► A6        ▲
              A1 ──────────────┘
── tag N ───────────────────────────────────────────
Release N+1   A7 ──► W4 ──► W5
```

### What may run together, and why it does not meet in a file

| Together | Why |
|---|---|
| A1, A3 | `packages/shared/src/reportSelection/` against `routes/reports/generate.ts` and `schemas.ts` |
| A2, A6, W1 | `services/reportSelection/`; `services/reportSeries/`; the builder |
| A4, A6 | A4 does not edit `services/reportSeries/`. Both add a line to different tests of `routes/reports/series` (`series.test.ts` for A4, `seriesCombine.test.ts` for A6) |
| A4 or A5, W1 or W2 | API and `packages/shared/src/reportPdf` against the web's builder and edit page |

| Must not run together | They meet in |
|---|---|
| A3, A4, A7 | `routes/reports/schemas.ts`, `routes/reports/generate.ts` and its tests |
| A4, A5 | `routes/reports/runs.ts`, `jobs/reportScheduleWorker.ts` |
| A4, A7 | `services/aiToolsFleet.ts` |
| W1, W2, W4 | the builder, `ReportEditPage.tsx` |
| W1, W2, W5 | `ReportTemplates.tsx` |
| W2, W4, W5 | `components/reports/series/seriesConfig.ts` (W2 the period, W4 its form, W5 the check list) |
| W3, W4 | `ReportBuilderPage.tsx` |
| W3, W5 | `ReportsList.tsx`, `apps/docs/src/content/docs/features/reports.mdx`, `apps/api/src/data/docsIndex.json` |

**Locale files.** Each web wave adds its keys to `reports.json` as one block under its own prefix, so a rebase is a plain
text merge: W1 `reports.reportBuilder.livePreview.*` and `reportTypes`; W2 `reports.reportBuilder.period.*` and
`.unapplied.*`; W3 `reports.reportPreview.filter*` and `reports.reportExport.filter`; W4
`reports.reportBuilder.selection.*`; W5 `reports.reportsList.unapplied*`.

### Registrations and reviews

| Wave | Migration | Export or tenancy registration | Security review |
|---|---|---|---|
| A1, A2 | none | none | no: pure functions, no caller yet |
| A3 | none | none | short: the answer of an export route changes; permission, authority and audit stay |
| A4 | none | none | **yes**: the common path of every report, scheduled ones too |
| A5 | none | none | **yes**: text typed by a user goes into customer documents and the email's HTML |
| A6 | none | none | no: a stricter check and a comparison key |
| A7 | none | none | **yes**: a new input on routes and on the assistant |
| W1 to W5 | none | none | no: the page sends the parameters it sends today |

No wave adds a table or a column, so `apps/api/migrations/README.md` and `docs/agents/tenancy-rls.md` ask for nothing.
A4 re-checks this: `selection` lives in the existing `reports.config`, `filterText` in the existing `report_runs.result`.

### How each wave proves that the rows stay inside the report's organization, site and device group

| Wave | Proof |
|---|---|
| A1, A2 | The functions take rows and return a part of them. `returns only objects it was given, in the same order` runs over the whole case table. No import of `db` in `packages/shared/src/reportSelection` or in `evaluate.ts` (a source test) |
| A3 | `reportPreview.integration.test.ts`: two organizations and two sites; the preview's rows and both counts for a site-limited user hold nothing of the other site; the preview's rows are the first rows of the whole report |
| A4 | `reportSelectionScope.integration.test.ts`, on real Postgres: two partners, two organizations, two sites, a device group, and an OR filter that matches every row. For each of the five types, an on-demand run and a scheduled run hold exactly the rows of the same report without a filter. Then the same for a site-limited owner, and for a group on the three types that take one |
| A5 | The same fixture through the email probe of `reportDeviceGroupScope.integration.test.ts`: attachment and staff download hold the run's rows and no others |
| A6 | A nested condition on `siteId`, `deviceId` or `groupId` is refused in a series; children of two organizations each hold only their own rows |
| A7 | The A4 suite again, now with `selection` sent through `POST /reports`, `PUT /reports/:id`, `POST /reports/generate`, the series routes, and the assistant's create and update followed by a scheduled run, in place of rows written by the test |
| W1 to W5 | The page sends the same organization, site and group parameters as before: each wave keeps the request tests (`ReportBuilder.test.tsx`, `ReportBuilderPage.adhoc.test.tsx`), and adds one that compares the preview's body with the saved body |

## Test commands

```bash
cd packages/shared && npx vitest run src/reportSelection src/browserSafeBarrel
cd apps/api && npx vitest run src/services/reportSelection src/routes/reports        # paths are substrings, not globs
cd apps/api && npx vitest run contract                                               # every contract test
cd apps/web && npx vitest run src/components/reports src/lib/__tests__ src/locales src/lib/i18n
pnpm test-stack up                                                                   # real Postgres and Redis
cd apps/api && npx vitest run -c vitest.integration.config.ts src/__tests__/integration/reportSelection
pnpm test-stack down
pnpm pre-pr                                                                          # directly, last, before every PR
```

- Never `pnpm --filter <pkg> test -- --run <path>`: it runs the whole suite. Check the file count that Vitest prints
  (`docs/agents/testing.md`).
- CI: `packages/shared` runs in **Test Shared**, API unit tests in **Test API**, web in **Test Web**, and the integration
  suites only in **Integration Tests**. All block the PR.
- Playwright finds elements by `data-testid` only.

---

## A1 — The shared contract

**Files.** Create `packages/shared/src/reportSelection/`: `types.ts`, `fields.ts`, `parse.ts`, `words.ts`, `unapplied.ts`,
`index.ts` and tests. Create `packages/shared/src/testing/reportFilterCases.ts`. Change `packages/shared/src/index.ts`
(barrel) and `packages/shared/package.json` (the export `./testing/reportFilterCases`).

1. **Fields.** Red, `fields.test.ts`: `lists the published keys of each type` (a snapshot; a key may be added, never
   removed or renamed); `offers no matches, no between on a number and no equals on an instant`; `deviceId is a column
   only`; `every closed set has values`.
2. **Validator.** Red, `parse.test.ts`: one test per row of the value table and per rule of the order above, among
   them `refuses the key on every other report type` (over `REPORT_TYPES`); `refuses an unknown key inside selection`;
   `checks the size before it walks the filter` (10,000 levels deep); `refuses an empty value list`; `refuses an empty
   nested group`; `refuses 31 February`; `refuses a time on a date field`; `stores a date-time with an offset as UTC`;
   `refuses a column twice`; `returns the path of the wrong condition`.
3. **Words.** Red, `words.test.ts`: `joins with and, and with or`; `puts a nested group in brackets`; `writes a date,
   a range and "within the last 7 days"`; `writes yes and no`; `every operator of every field has words`.
4. **Unapplied rules.** Red, `unapplied.test.ts`: one test per clause of §3.6; `a rule without a value does not
   count`; `alert status, time window and columns do not count`; `a severity that filters already holds does not
   count`; `a selection.filter means nothing is unapplied`; `selection with only columns leaves the rules unapplied`;
   `a damaged config gives none`; `keeps the and/or of each rule`.
5. **Case table.** `reportFilterCases.ts`: fields, rows, one `now`, and for each case a filter and the keys of the
   rows that match. At least one case for each operator on each type that has it, a missing value for each negative
   operator, `%`, `_` and `\` in a text, letters of other scripts, 31 March minus one month, a leap day, both edges of
   `withinLast`, and AND inside OR inside AND. A case on `withinLast` gives its row as a distance from `now`; the
   calendar cases are pairs of an instant and an interval, because the SQL reads its own clock. Red,
   `reportFilterCases.test.ts`: `covers every pair of field type and operator that a field list offers`; `every case
   passes the validator`.

**May not touch.** `types/filters.ts`, `validators/filters.ts`, `filterBounds.ts`; anything under `apps/`.

**Run.** The `packages/shared` command. **Done when** the barrel is still browser-safe, nothing calls the new code,
and the snapshot of keys equals the tables above. **Release note:** none.

## A2 — The evaluator

**Files.** Create `services/reportSelection/evaluate.ts`, `apply.ts` and tests, and
`__tests__/integration/reportFilterParity.integration.test.ts`. Create
`apps/web/src/components/shared/filter/reportFilterCases.test.ts` (a test only).

1. **Evaluator.** Red, `evaluate.test.ts`: `gives the expected rows for every case of the shared table`; `returns only
   objects it was given, in the same order`; `reads a Date and its ISO text alike`; `uses the now it is given`;
   `throws for a field or operator the list does not have`; the four `issues` operators.
2. **The same table against the SQL.** Red, `reportFilterParity.integration.test.ts`: `the Devices list's SQL and the
   report evaluator give the same rows for every case`. It writes the rows of the table into a temporary table and
   builds each condition with `applyOperator` (exported, `services/filterEngine.ts:967`) on those columns. Four things
   to know:
   - The SQL uses `NOW()` (`:1046`, `:1052`). The test runs in one transaction, reads `now()` first, gives that to the
     evaluator and places the rows around it. Rows stand one second beside the edge; the exact edge is tested in task 1.
   - `a month before the 31st, a leap day` compares the evaluator with `SELECT timestamp '…' - interval '…'`.
   - `buildGroupSQL` is bound to the device catalog, so the test joins groups with `and()` and `or()` itself. AND and
     OR are thus proven by the evaluator's own tests, not against the SQL.
   - The session's time zone is UTC. The cases on `issues` are marked in the table and left out.

   If one case differs, the SQL is right: fix the evaluator or the case.
3. **The same table in the web.** Green from the start, and it stays as a guard: `every case is a complete condition`
   (`conditionIsReady`), `every offered operator has a label and a value editor`, `a date text gives the same instant`
   (`heldDateTimeInstant`). The web never evaluates a report filter; this holds its reading of values to the server's.
4. **Apply.** Red, `apply.test.ts`: `filters, then picks columns in the chosen order`; `a filter may name a column
   that is not shown`; `counts severities again from the filtered rows`; `counts compliance totals again and leaves
   the rate out`; `with columns only, the generator's summary is unchanged`; `no match gives no rows and zero counts`;
   `gives other work a turn between blocks`; `throws when a row lacks a published key`.

**May not touch.** `services/filterEngine.ts`, `services/filterFieldCatalog.ts`, generators, routes.

**Run.** `cd apps/api && npx vitest run src/services/reportSelection`, the integration command with
`reportFilterParity`, and `cd apps/web && npx vitest run src/components/shared/filter`.

**Done when** the one table is green in all three places and no route uses it yet. **Release note:** none.

## A3 — A preview with true counts

**Files.** Change `routes/reports/schemas.ts` (`generateReportFields`), `routes/reports/generate.ts`. Create
`routes/reports/generate.preview.test.ts` and `__tests__/integration/reportPreview.integration.test.ts`.

1. **Schema.** Red, `schemas.config.test.ts`: `takes previewRows from 1 to 50`; `refuses 0, 51, 2.5 and "5"`.
2. **Route.** Red, `generate.preview.test.ts`: `returns the first rows, rowCount and rowCountBeforeFilter`; `without
   previewRows the answer is unchanged`; `never passes a rowLimit`; `a report with too many rows is refused in the
   preview with the same words`; `needs the export permission`; `the audit record says preview: true`. The route makes
   the report in full, then cuts. Until A4 the two counts are equal.
3. **Scope.** Red, `reportPreview.integration.test.ts`, as in the proof table.

**May not touch.** Generators, `rowLimit`, the order of the checks in the route.

**Run.** `npx vitest run src/routes/reports`, and the integration command with `reportPreview`.

**Done when** a call without `previewRows` answers byte for byte as before. **Release note:** in W1.

## A4 — The common path applies the selection

**Files.** Change generators (`assertReportExecutionPreflight`, `dispatchReportGeneration`, the two types),
`services/reportErrors.ts`, `routes/reports/generate.ts`, `routes/reports/runs.ts`, `routes/reports/schemas.ts`,
`jobs/reportScheduleWorker.ts`, `services/deliverableAutoEvidence.ts`, `services/aiToolsFleet.ts`. Create
`services/reportConfigParse.ts`, `services/reportSelection/rowFields.contract.test.ts`,
`__tests__/integration/reportSelectionScope.integration.test.ts` and
`__tests__/integration/reportSelectionUnchanged.integration.test.ts`.

1. **Unchanged first.** Before any code change, write `reportSelectionUnchanged`: for each of the five types, a stored
   config with every old key set gives the result recorded in the test. It is green now and must stay green to the
   last wave.
2. **Fields equal the rows.** Red, `rowFields.contract.test.ts`: `the keys of each list are the keys of the
   generator's rows`, with the generators run over mocked rows, hand-entered assets included; plus a type-level check
   against the row type.
3. **Preflight.** Red, `reportGenerationService.test.ts`: `a damaged selection throws ReportSelectionInvalidError`;
   `any other type refuses the key`; `an authority problem is reported before a selection problem`. The check stands
   at the end of the preflight on **both** owner paths; the partner path returns early today (`:320-347`). A call
   without a type leaves the check to the dispatcher, which always passes one.
4. **Dispatcher.** Red: `applies the selection after the generator`; `sets filterText from the filter as applied`;
   `sets it also for an authority with no sites, where zeroSafeReport returns early, with rowCountBeforeFilter 0 when
   asked` (without it the page would take the server for an old one); `keeps deviceGroups`; `returns
   rowCountBeforeFilter only when asked`; `throws when rowLimit meets a filter`. Generators export the new error class
   again, as the header of `reportErrors.ts` asks: several suites mock that module whole.
5. **Callers.** Each maps the new class, and none may report it as missing access:

| Caller | Answer | Red |
|---|---|---|
| `routes/reports/generate.ts` | 400 `selection_invalid` with the message | `generate.selection.test.ts` |
| `routes/reports/runs.ts:206`, and the catch of the run | 409 `selection_invalid`, before a run row exists | `runs.selection.test.ts` |
| `jobs/reportScheduleWorker.ts:981` | a failed run `selection_invalid`; nothing generated; no recipient written to | `reportScheduleWorker.test.ts` |
| `services/deliverableAutoEvidence.ts:347` | its own refusal, added to `AutoEvidenceRefusal` | `deliverableAutoEvidence` tests |
| `services/aiToolsFleet.ts:3541` | passes the type; the tool's error has the message | `aiToolsFleet` tests |

6. **Refuse every write.** Red, `schemas.config.test.ts`, `series.test.ts`, `aiToolsFleet` tests: `create, update,
   series create, series update and generate refuse selection on every type`, with "This version cannot store report
   filters yet." Move `parseStoredReportConfig` and `groupIdsIssue` to `services/reportConfigParse.ts`; `schemas.ts`
   exports the first again, so that a service does not import a route. The assistant's `create` and `update` call it.
   Also red: `a config the assistant sends is checked like the route's`; `an update that leaves the config out changes
   none`.
7. **Scope.** Red, `reportSelectionScope.integration.test.ts`, as in the proof table. The test writes the config into the
   table itself, because the routes refuse it. It also holds `a damaged stored selection fails the scheduled run and sends
   nothing`, and `the preview's rows are the first rows of the run`.

**May not touch.** Any generator's SQL or its authority checks; the order of the existing gates; `reportSeries/`;
delivery.

**Run.** `npx vitest run src/services/report src/routes/reports src/jobs/reportScheduleWorker
src/services/deliverableAuto src/services/aiToolsFleet contract`, then the integration command with `reportSelection`,
`report-site-scope`, `reportDeviceGroupScope` and `reportSoftwareLimits`.

**Done when** the unchanged suite is green, no path stores a `selection`, and every caller has its own test.
**Release note:** "For scripts: the key `selection` in a report's config is now reserved. A report that already holds
one that Breeze cannot read fails with `selection_invalid`."

## A5 — The filter's words in every file

**Files.** Change `packages/shared/src/reportPdf/reportPdf.ts` (`BuildOpts`, the lines at the group lines),
`packages/shared/src/reportSelection/words.ts` only if a word is missing, `services/reportDelivery.ts` and its email
renderer, `jobs/reportScheduleWorker.ts` (passes `filterText`), `routes/reports/runs.ts` (`:623`). The customer portal
shows only its own fixed definitions, none of the five types, so nothing changes there.

1. **PDF.** Red, a new `reportPdf.filterText.test.ts`: `prints "Filter: …" under the device groups`; `a long filter
   wraps and does not cover the table`; `without a filter the page is unchanged`.
2. **CSV and Excel.** Red, `runs.selection.test.ts`: `the note stands after the device group note`; `a filter text
   that starts with = is not a formula`. `reportFilterNotes` returns "Filter: …", so a cell never starts with the
   user's text; keep the test anyway.
3. **Email.** Red, `reportDelivery.filterText.test.ts`: `names the filter below the device groups`; `escapes HTML in a
   value`; `with no rows says "No rows matched the filter of this report"`; `with no rows and no filter the email is
   unchanged`. Only scheduled runs send an email.
4. **An empty download** keeps its refusal; with a filter it uses the same words as the email.
5. **Scope.** Red: the A5 row of the proof table, added to `reportSelectionScope.integration.test.ts`.

**May not touch.** Who receives a report, recipient checks, the attachment rules and size limits.

**Run.** `cd packages/shared && npx vitest run src/reportPdf src/utils/reportRunCsv`;
`cd apps/api && npx vitest run src/services/reportDelivery src/routes/reports src/jobs/reportScheduleWorker`.

**Done when** the email, PDF, CSV and Excel of one run carry the same sentence. **Release note:** none; no report has
a filter yet.

## A6 — Series and Combine

**Files.** Change `services/reportSeries/validation.ts`, `combineKey.ts`, `combinePlan.ts` and their tests.

1. **Series check.** Red, `validation.test.ts`: `refuses a condition on a site, device or group at any depth of
   selection.filter`; `accepts a hostname and a title`. No report field holds such an id today; this guards a later one.
2. **Key.** Red, `combineKey.test.ts`: `two reports with the same selection share a key`; `another filter or another
   column order splits the group`; `the dead builder keys do not split a group of the five types`; `they still count
   for every other type`; `a severity only in legacyFilters is not lost` (task 3). `selection.columns` joins
   `ORDERED_ARRAY_PATHS` (`:45`). The dead keys are ignored per type inside `normalizeCombineConfig`, not in
   `COMBINE_IGNORED_CONFIG_KEYS`, which also strips keys from the series' config. `COMBINE_KEY_VERSION` becomes 2
   (`:24`), so a dialog opened before the update is asked to reload.
3. **Not offered.** Red, `combinePlan.test.ts`: `a report whose selection cannot be read is excluded as
   config_invalid`, so that a report that fails every run is not adopted; `a report with an unapplied rule is not
   offered`, with the new reason `filter_not_applied` from `unappliedReportRules`; `it is offered once the rules are
   applied or removed`. The web shows no text per reason today (**verified** by search), so no locale changes.

**May not touch.** `combine.ts` (the transaction), reconciliation, the routes.

**Run.** `npx vitest run src/services/reportSeries src/routes/reports/series`, and the integration command with
`reportSeries`.

**Done when** a group that was combinable before is still combinable, unless a member holds an unapplied rule.
**Release note:** "Reports that hold a filter that was never applied are not offered for Combine until you decide
about it."

## W1 — A builder that offers only what works

**Files.** Change the builder, `ReportEditPage.tsx`, `ReportTemplates.tsx`, `reports.json` in eight locales and the
tests. Create `components/reports/builder/`: `BuilderPreview.tsx`, `useReportPreview.ts`, `builderConfig.ts` (the one
function that makes the config) and tests. New code goes there; the builder has 2,747 lines and gets shorter.

1. **One config.** Red, `builderConfig.test.ts`: `the preview sends exactly the config that Save would store, less the
   recipients`; `a new report stores none of the old keys`; `an edited report keeps every key it does not own, the old
   ones included, legacyFilters too` (today the edit page overwrites it: `ReportEditPage.tsx:376`, builder `:1675`);
   `the business and curated types are unchanged`. (Recipients say nothing about the rows and are not sent.)
2. **True names** (§3.7, D6, D7). Red, `ReportBuilder.test.tsx`: `the tiles read Devices, Alerts, Software,
   Compliance, Performance`; `each tile says what one row is`; `the Compliance tile says that no policy is checked`.
   The stored `type` and `builderType` do not change; `reportTypeSurvivesBuilder.test.ts` stays green.
3. **Dead choices go** (D4, D5). Red: `draws no data source, grouping, aggregation, chart or save as template`;
   `offers one format`; `Excel says "sent by email as CSV" when the report is scheduled`; `a stored report with
   several formats opens on its real one`. The old filter rules and column list go here too, and come back in W4.
   `normalizePreviewRow` (`:654`) and `evaluateSimpleCondition` (`:716`) are deleted.
4. **The server's preview.** Red, `BuilderPreview.test.tsx`, `useReportPreview.test.ts`: `sends previewRows 5`; `draws
   the report's own columns`; `says "First 5 of 37 rows."`; `an older server that returns every row is cut to 5`;
   `shows the server's refusal in words, with Retry`; `an older answer never replaces a newer one`; `sends the
   organization, and waits until it is known`. The Executive Summary, which draws this builder and previews a
   performance report, gets no preview.
5. **Templates.** The severity of the Alert Summary template lives only in `legacyFilters` today, which this wave
   stops writing, so its fix belongs here. Red, `ReportTemplates` tests: `the Alert Summary template saves critical
   and high under filters.severity`, and the body of the request holds it; `the Device Health and Alert Summary cards
   promise only what the report holds`; `the button reads New report`.
6. **Guard.** Red, `ReportBuilder.choices.test.tsx`: `every control of the builder changes the body of the save`. It
   clicks each control and compares the bodies, so a new dead control fails.

**May not touch.** Schedule, recipients, device group card, series form, the period (W2), the API.

**Run.** The web command, and on a running stack `e2e-tests/tests/report-series.spec.ts` and
`business-reports.spec.ts`: they fill in this form, so a step that uses a removed control changes here.

**Done when** the guard is green and a stored report opened and saved without an edit has the same
config, except the period (W2). **Browser:** each tile, light and dark, at 1280 and 375 px.
**Release note:** "The report builder shows only choices that change the report. 'Patches' is now called Software and
'Activity' is called Performance; the reports are the same. The preview says how many rows the report has. New reports
made from the Alert Summary template contain only critical and high alerts, as the template says."

## W2 — Period and stored rules

**Files.** Change the builder, `ReportEditPage.tsx` (`:327-376`), `ReportTemplates.tsx` (`:584-606`),
`series/seriesConfig.ts` (`:177`), `builder/builderConfig.ts`. Create `builder/PeriodField.tsx`,
`builder/UnappliedRulesNotice.tsx`, `builder/FixedFiltersLine.tsx` and tests.

1. **Period** (§3.5), for alerts and performance only. Red, `PeriodField.test.tsx`: `a new report starts at 30 days`;
   `a report without a period shows All time, and saving keeps it without one`; `keeps a stored custom range`;
   `refuses an end before the start`; the same for a series, and for a report made from a saved one. A device,
   software or compliance report keeps a stored `dateRange` untouched and shows none. `ReportPeriodField` is for
   another key (`period`) and is not reused.
2. **Fixed filters line.** Red, `FixedFiltersLine.test.tsx`: `names each fixed filter that the type reads`; `names
   none that it does not read`.
3. **Stored rules.** Red, `UnappliedRulesNotice.test.tsx`: `shows the rules as text, with and/or`; `says "A filter
   that works will come in a later version."`; `Remove these rules drops them on the next save, and says that the
   report stays as it is`; `a save without a decision keeps them`; `a series says that it applies to every
   organization`.
4. **Executive Summary.** Red: `a save on its edit page writes no builder key`.

**May not touch.** The API, the reports list, the ad hoc page.

**Run.** The web command. **Done when** opening and saving any stored report without an edit leaves its config equal,
for all five types and a series. **Browser:** the notice in both themes. **Release note:** "Alert and performance
reports show their period."

## W3 — The ad hoc page, the browser's files and the docs

**Files.** Change `ReportBuilderPage.tsx`, `ReportPreview.tsx`, `reportExport.ts`, `ReportsList.tsx` (`:527-537`, passes
`filterText`), `apps/docs/src/content/docs/features/reports.mdx`, `apps/api/src/data/docsIndex.json` (made by
`scripts/build-docs-index.ts`).

1. **One config.** Red, `ReportBuilderPage.adhoc.test.tsx`: `Preview, Refresh and Generate send the same body`;
   `Preview sends the chosen organization`; `the form draws no second, empty live preview`.
2. **No empty chart.** Red, `ReportPreview` tests: `offers Chart only when the result has something to draw`.
3. **The words.** Red, `ReportPreview.filterText.test.tsx`, `reportExport.filterText.test.ts`: `names the filter under the
   device groups`; `the PDF, CSV and Excel made in the browser carry the stored sentence`; `an older run without it is
   unchanged`; `an empty result with a filter says that no rows match`.
4. **Docs** (D9). `config.columns`, `sortBy`, `sortOrder` and `filters.status` are accepted and do nothing: remove the
   promises (`reports.mdx:55`, `:79`). Say what Compliance checks. Name the tiles as they are now. Do not announce
   `selection` yet.

**May not touch.** The builder's config function, the API.

**Run.** The web command, and the docs build of the PR (`docs-check` in CI). **Done when** an ad hoc report for a
partner with several organizations previews and generates the same rows. **Release note:** "Preview on the one-time
report page works for partners with several organizations."

---

## A7 — Open the key (release N+1)

**Starts** when release N is tagged. The PR names that tag.

**Files.** Change `services/reportConfigParse.ts`, `routes/reports/schemas.ts`, `services/aiToolsFleet.ts`,
`services/aiToolSchemasFleet.ts`, `services/aiAgentSdkTools.ts` and tests.

1. **Routes.** Red, `schemas.config.test.ts`, `core` and `series` tests: `create, update, series and generate accept a
   valid selection for the five types`; `refuse it on every other type`; `a bad field, operator, value or matches is a
   400 that names the condition`; `a PUT without it removes it`, as for every other key. `updateReportSchema` has no
   type and does not judge the key; the route checks it against the stored row's type, as it does today.
2. **Assistant.** Red, `aiToolsFleet` tests: `create and update refuse a bad selection with the same words`; `an
   update that names no selection keeps the stored one`; `null removes it`; `list says whether a report has a filter`;
   `data refuses a selection`. `aiToolSchemasFleet.test.ts`: `the tool text lists the field keys of each type`, made
   from `REPORT_ROW_FIELDS`, not written by hand.
3. **Scope.** The A7 row of the proof table.

**May not touch.** The preflight, the dispatcher and the evaluator. If one needs a change, release N was not ready.

**Run.** As in A4. **Done when** the A4 suites are green with the key sent through every write path. **Release note:**
in W4.

## W4 — Filter and column cards

**Files.** Create `builder/ReportFilterCard.tsx`, `builder/ReportColumnsCard.tsx`, `builder/reportFilterFields.ts` and
tests. Change the builder, `builder/builderConfig.ts`, `builder/useReportPreview.ts`,
`builder/UnappliedRulesNotice.tsx`, `ReportEditPage.tsx`, `ReportBuilderPage.tsx`, `series/seriesConfig.ts`,
`components/shared/filter/FilterBar.tsx`, `types.ts`, `AdvancedFilter.tsx`.

1. **The bar tells about a half-built row.** Red, a new `AdvancedFilter.test.tsx`, `FilterBar.test.tsx`: `calls
   onUnfinishedChange when a row is started and when it is whole or gone`; `a list that passes nothing is unchanged`.
   One optional property; lists do not use it.
2. **Filter card.** Red, `ReportFilterCard.test.tsx`: `offers the fields of the chosen type, with translated names`;
   `a new condition starts on a field of that type`, not on the device list's hostname; `a field named like a device
   field (status, osType) uses the report's own values`; `offers no Groups and no search`; `says that a customer can
   read the filter's text`; `for a condition on a device, links to the Device group card`, on the three types that
   have one; `changing the type asks before it drops the filter`.
3. **Column card.** Red, `ReportColumnsCard.test.tsx`: `starts on all columns and then stores no list`; `orders columns by
   keyboard`; `at least one stays`; `keeps the order of a stored list`.
4. **Preview and Save.** Red: `an unfinished condition blocks Save, with the reason beside the button`; `it sends no
   preview`; `says "First 5 of 37 rows. 214 before the filter."`; `no match says that the report would be empty, and
   Save is allowed`; `Save and Generate with a filter or with only columns wait for an answer to the same config`,
   `ask for one when there is none` (Save pressed at once, the ad hoc page, a series), and `do nothing but say so when
   it lacks rowCountBeforeFilter` (compatibility table); `shows the server's words at the filter`.
5. **Old rules.** Red: `the notice stands above the empty filter card, with the text of §3.6`; `saving with a filter
   drops the old rules`; `saving with only columns keeps them`.
6. **Series form.** Red, `seriesConfig.test.ts`, `SeriesEditPage.test.tsx`: `loads and saves the stored filter and
   columns`.

**May not touch.** The API; device lists (their tests stay green unchanged); `components/filters/FilterBuilder.tsx`.

**Run.** The web command with `src/components/shared/filter` and `src/components/devices/list`. **Done when** the
guard of W1 passes with both cards. **Browser:** build, filter, save, run and download, at 1280 and 375 px, by
keyboard only.
**Release note:** "Report filters and columns now apply to the report itself. **Your existing reports do not change.**
The text of a filter is printed in the report, so your customer can read it."

## W5 — The mark, copies, docs and end to end

**Files.** Change `ReportsList.tsx` and the series rows, `ReportTemplates.tsx` (`normalizeTemplate`, `:584`; the five
types open through `handleOpenBuilder`, `:1082`), `series/seriesConfig.ts` (its copy of the A6 check), `reports.mdx`,
`docsIndex.json`. Create `e2e-tests/tests/report-builder-filter.spec.ts`.

1. **Mark.** Red, `ReportsList` tests: `a report with an unapplied rule reads "Filter not applied" and links to its
   edit page`; `a series is marked once`; `a report with a filter, or without rules, has no mark`. The list already
   gets `config`, so the API does not change.
2. **Copies.** Red, `ReportTemplates` tests: `a saved report used as a template brings its filter, columns and period`; `a
   missing period stays missing`; `each type opens on what was saved, not on defaults`; `old rules are not copied`.
3. **Series check in the web.** Red, `seriesConfig.test.ts`: `strips a condition on a site, device or group at any
   depth`, with the same cases as A6.
4. **Docs.** `selection` with its fields and operators, one example for a script, "a PUT without it removes it", what the
   customer can read, the row ceiling with a filter (OD-P1), and what to do with a marked report.
5. **End to end.** Red, `report-builder-filter.spec.ts`: `the downloaded file has the number of rows that the preview
   named`; `a report with old rules is marked, and the mark goes after a decision`.

**May not touch.** The API.

**Run.** The web command, and `cd e2e-tests && pnpm test tests/report-builder-filter.spec.ts
tests/report-series.spec.ts` on a running stack. **Done when** the end-to-end run is green on a stack with a report
stored by release N−1.
**Release note:** "Reports with a filter that was never applied are marked in the list. Open one to add its rules to
the new filter or remove them. If you made a report from the Alert Summary template, check its severity: the report
contains every severity. Do not go back further than <release N> once a report has a filter."

---

## The page review's findings about `/reports`

From `docs/testing/ui-coherence/dashboard-reports/`. "Stays" means that this plan does not fix it.

| Page | Finding | Here |
|---|---|---|
| all | SF7 Most builder choices change only the preview | W1 removes them, **W4** makes filter and columns work |
| all | SF8 "Patches" and "Activity" make other reports, with invented values | **W1** |
| all | SF1 No access reads like a fault; no Retry | W1 for the live preview only; the rest stays |
| all | SF2 Whose a row is, SF3 state lost on reload, SF4 names as plain text, SF5 header by hand, SF6 fixed English words, SF9 unsaved edits lost | stay |
| `/reports/builder` | F1 "Compliance" checks only the last contact | **W1** (text on the tile, D7), **W3** (docs) |
| | F2 "Save as template" does nothing | **W1** |
| | F3 Several formats, one is made | **W1** |
| | F4 Five rows of how many | **W1** |
| | F8 Filter rules written by hand | **W4** |
| | F5 Time zone of the run time, F6 no Cancel, F7 contacts while creating, F9 last day of the month, F10 two addresses, F11 search | stay |
| `/reports/adhoc` | F1 The live preview never loads | **W3** |
| | F2 Preview fails for several organizations | **W3** |
| | F3 The Chart view is empty | **W3** |
| | F4 "Save as template" on a page that saves nothing | **W1** |
| | F5 The result has no search or sort; F6 search; F7 names for screen readers | stay |
| `/reports/:id/edit` | F1 Two ways of saving, F3 no runs, Generate or Delete | stay |
| | F2 Save disabled without a reason | W4 for an unfinished filter; the options above the form stay |
| `/reports/series/:id` | F1 "Saved" too early, F2 no Run now | stay |
| `/reports/templates` | F1 The Alert Summary template loses its severity | **W1** for new reports; W5 marks old ones that still hold it |
| | F2 "Use template" on a saved report opens on defaults | **W5** for the five types; the curated types stay |
| | F3 "Create custom template" makes a report | **W1** |
| | F4 Two cards promise what the report lacks | **W1** |
| | F5 to F12 | stay |
| `/reports` | F1 to F5, F7, F9 | fixed on main by #15005, F7 partly ("Load more"; no runs per report) |
| | F6 No reason for a missing action, F8 no search or sort, F10 browser window on Delete, F11 row of icons, F12 whole-page spinner, F13 tabs by hand | stay |

## Open decisions

**OD-P1. The software report's ceiling of 300,000 rows when it has a filter.** The rows are counted before one is
read, so a filter that leaves 200 rows does not help a report that has 400,000.
- A: refuse as today, before the filter. The message already says to narrow the report with a device group. No new code.
- B: count after the filter. The rows must then be read in parts and filtered on the way, with its own limits and tests.
- Now: A. **Recommend A**: the ceiling protects the API's memory, and the filter runs on rows that are already in memory.
