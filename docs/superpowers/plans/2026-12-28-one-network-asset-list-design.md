---
tracking_issue: LanternOps/breeze#15691
---

# One List of Network Assets, for All Organizations — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement one wave of this plan task by task. Read the spec, the global sections
> here, then your wave. In every task the failing test is written and seen red first.

**Problem.** Discovery, Monitoring and Printers each draw their own table of the same thing. The first two work for one
organization at a time and name neither the site nor the customer of a row.

**Goal.** One network asset list on `ObjectList`, mounted on all three pages, that also works with All organizations.

**Spec.** `docs/superpowers/specs/2026-12-28-one-network-asset-list-design.md`, approved 2026-12-28. "§" means that
spec, "decision N" its section 11. The decisions are final. The spec has ten **parts** and no stages, so this plan
covers all ten in full. The table below says which part a wave belongs to.

**Written against.** `main` at `76a09809d9`. API paths are relative to `apps/api/src/`, web paths to `apps/web/src/`,
unless they start with `apps/`, `packages/`, `docs/`, `scripts/` or `e2e-tests/`. Lines drift: find each symbol again
before you edit.

**Evidence.** The author read the code at that commit, so a statement about existing code is **verified** unless it is
marked **inferred**. The wave confirms an inferred one first. Nothing was run: no browser, no measurement.

## Waves

One wave is one pull request to `main`. Size is new or changed lines with tests. Deleted code and the language files
count extra. "Start after" must be on `main` before the wave begins. "Merge after" may still be open while you build.

| Wave | Part | Kind | Rigor | Size | Start after | Merge after | Owns |
|---|---|---|---|---|---|---|---|
| **1** Shared contract | 1 | shared | normal | 450 | – | – | `packages/shared/src`: `types/networkAssetList.ts`, `validators/networkAssetList.ts`, `utils/snmpCollection.ts`, their tests, the three `index.ts` |
| **2** Texts and types | 4 | web | normal | 300 | – | – | `locales/*/networkAssets.json`, `lib/i18n/translationCoverage.test.ts`, `components/networkAssets/assetTypes*`, `components/discovery/DiscoveredAssetList.tsx` (exports only), `components/monitoring/printers/printerFilters.ts` (exports only) |
| **3** One rule for scope | 1 | API | **high** | 300 | – | – | `services/networkAssetScope.ts`, `routes/monitoringPrinters.ts` |
| **4** Approve for several customers | 3 | API | **high** | 350 | – | – | `bulk-approve` in `routes/discovery.ts`, `routes/discovery.test.ts`, `networkAssetBulkApprove.integration.test.ts` |
| **5** Six additions to the shared list | 4 | web | normal | 700 | – | – | `components/shared/list/**`, `components/shared/filter/useListFilterHash*`, `legacyFilterKeys*` |
| **6** The read | 1 | API | **high** | 750 | 1, 3 | – | `services/networkAssetList/**` (new; waves 6b, 8 and 9 take over the files named there), `routes/networkAssets*`, `index.ts`, `services/mcpCoverage.ts` |
| **6b** Order and search | 1 | API | **high** | 450 | 6 | – | `services/networkAssetList/sort*`, `services/networkAssetList/search*` |
| **7** Measuring | 1 | API | normal | 450 | 6b | – | `apps/api/scripts/network-asset-list-benchmark*`, `apps/api/package.json` |
| **8** The filter | 2 | API | **high** | 700 | 6 | – | `services/networkAssetList/filter*`, `services/networkAssetList/scannedNetworks*`, one call in `run.ts` |
| **9** The summary | 2 | API | **high** | 600 | 7, 8 | – | `services/networkAssetList/summary*`, `routes/networkAssets*`, the measuring script, `.github/ci-timings/integration.json` |
| **10** Columns | 4 | web | normal | 650 | 1, 2 | – | `components/networkAssets/networkAssetColumns*` |
| **11** Filters and old addresses | 5 | web | normal | 700 | 1, 2 | – | `components/networkAssets/networkAssetFilters*`, `legacyAssetKeys*`, `NetworkAssetFilterBar*` |
| **12** Requests | 5 | web | normal | 450 | 1, 2 | – | `components/networkAssets/networkAssetSource*`, `networkAssetBulkActions*`, `lib/__tests__/no-silent-mutations.test.ts` |
| **13** Printer rows and filter | 8 | web | normal | 550 | 1, 2 | – | `components/networkAssets/printerRows*`, `printerFilters*`, `legacyPrinterKeys*` |
| **14** The list | 5 | web | normal | 600 | 5, 10, 11, 12 | – | `components/networkAssets/NetworkAssetListView*`, `NetworkAssetTiles*`, `ApproveSeveralDialog*` |
| **15** Discovery | 6 | web | normal | 750 | 14 | 9 | `components/discovery/DiscoveredAssetList*`, `DiscoveryPage*`, `discoveryDenied.test.tsx`, `locales/*/discovery.json`, see the wave |
| **16** Monitoring | 7 | web | normal | 750 | 14 | 9 | `components/monitoring/MonitoringAssetsDashboard*`, `MonitoringPage*`, `monitoringHash*`, `locales/*/monitoring.json`, see the wave |
| **17** Printers: the filter bar | 8 | web | normal | 550 | 5, 13 | – | `components/monitoring/printers/**`, `locales/*/networkAssets.json` |
| **17b** Printers: the list | 8 | web | normal | 700 | 14, 17 | – | `components/monitoring/printers/**`, `locales/*/networkAssets.json`, see the wave |
| **18** Discovery, all organizations | 9 | web | normal | 450 | 15 | 4 | `components/discovery/DiscoveryPage*`, `lib/routeScope*` |
| **19** Monitoring, all organizations | 9 | web | normal | 600 | 16, 18 | – | `MonitoringPage*`, `components/monitors/NetworkMonitorList*`, `components/snmp/SNMPTemplateList*`, `lib/routeScope*` |
| **20** Links | 10 | web | normal | 250 | 15, 16, 17b | – | `lib/siteLinks*`, `lib/orgLinks*`, `components/discovery/DiscoveryJobList*` |
| **21** Clean-up | 10 | web | normal | 600 | 19, 20 | – | importers of the old types, the unused texts, the guard, `docs/agents/ui-coherence.md` |

**At the same time, with no file in common:**

1. Waves **1, 2, 3, 4, 5** can start at once.
2. When 1, 2 and 3 are on `main`: **6, 10, 11, 12, 13** (and 4, 5 if still open).
3. When 6 is on `main`: **6b, 8**; then **7**; when 7 and 8 are: **9**. Beside them, when 5 and 13 are: **17**; when 5
   and 10 to 12 are: **14**.
4. When 14 is on `main`: **15, 16**, and **17b** after 17. Then **18** and **20**. Then **19**. Then **21**.

**Wave 7b, only if needed:** one small migration with one index, if wave 7 or 9 misses a limit (see wave 7). It is
merged before 15 and 16.

**Release order.** The API of waves 6, 6b, 8 and 9 ships before or together with waves 15 and 16. Waves 15 and 16 go
into one release, so the two pages never show the same asset by two rules. Wave 4 ships before or together with wave 18.

**Taking back** goes against the order: 20 and 21 first; then 19; 18; 15, 16 and 17b (each alone); 14; 17; 10 to 13; 9;
8 and 7; 6b; 6. Wave 4 after 18. Wave 3 after 6. Wave 5 after 14 and 17. Waves 1 and 2 last. Until something mounts it,
new code is inert, so taking a page back is enough to undo what people see.

## Global constraints

- **Names used here are fixed.** Waves are built in parallel against the contract below. A wave that must change a name
  in the contract stops and amends this plan first.
- **No agent change, table, column, permission, setting, flag or environment variable.** So nothing is registered for
  cascade, merge or export, and rule 9 of `docs/agents/settings.md` is answered with "adds no setting". A wave that
  finds it needs one stops and amends this plan.
- **Organization and site limits** (`docs/agents/tenancy-rls.md`). Reads run on the request path under
  `withDbAccessContext`; no bare pool. `resolveNetworkAssetScope` gives the one condition, and every statement of both
  reads uses it. The caller's filter is added with AND. A catch around a query wraps the query in `withDbTransaction`
  with the catch outside it, and never beside siblings in a `Promise.all`. `boundedRead` already does this.
- **`filter`, `search` and `sortBy` are never put into SQL as text.** Values are parameters, `sortBy` picks from a fixed
  map, and search text goes through `escapeLikePattern`.
- **UI rules** (`docs/agents/ui-coherence.md`). Use the shared parts: `ObjectList`, `FilterBar`, `StatCard`,
  `EntityLink`, `MissingValue`, the states in `components/shared/states`. Never draw device rows by hand and add no
  table of assets. A UI pull request carries the statement of section 6 of that file: page type, shared parts used,
  count of hand-written tables, search boxes and formatters before and after, new nouns.
- **Every change goes through `runAction`**, with the catch pattern of `CLAUDE.md`. Every new control has a
  `data-testid`; end-to-end tests select by nothing else.
- **Texts.** Wave 2 adds every new text to `networkAssets.json` in all eight locales (`de-DE en es-419 fr-CA fr-FR it-IT
  pt-BR tr-TR`), with the keys of "Texts" below. If a page wave still lacks one: wave 15 adds it to `discovery.json`,
  wave 16 to `monitoring.json`, waves 17 and 17b to `networkAssets.json`; each in eight locales. Any other wave names
  the missing text in its pull request and asks for this plan to be amended. A translation that equals the English text
  counts against a limit for its file in `lib/i18n/translationCoverage.test.ts`: word it differently where the language
  allows, else raise only the line of your own file there. That is the one file two open waves may both touch, on lines
  far apart. Follow `locales/TERMINOLOGY.md`. No text is built from parts; names go in as variables. A helper that gets
  `t` as an argument writes the prefix in the key (`networkAssets:columns.name`), or `keyUsage.test.ts` looks in
  `common`.
- **Old web, new API** always works: the two reads are new and no old answer changes.
- **A public pull request describes what it builds.** If you notice something in existing code that looks like a missing
  permission, organization or site check, write it nowhere public and tell the maintainers privately.
- **Refs.** The body says `Refs #15038`, never `Closes`, until wave 21.
- **Release notes.** Each wave gives its line in the pull request body. Nobody edits
  `docs/release-notes/next-release-draft.md` or `CHANGELOG.md` here.

### Commands

| What | How |
|---|---|
| API or web unit tests | `cd apps/api && npx vitest run <part of the path>`; the same in `apps/web` and `packages/shared`. Never `pnpm --filter <pkg> test -- --run <path>` |
| Integration tests | `pnpm test-stack up`, then `cd apps/api && npx vitest run --config vitest.integration.config.ts <part of the path>`, then `pnpm test-stack down` |
| Contract suites after an API wave | The same config with `site-scope-coverage`, `integration-suite-coverage`; and `DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage` |
| API guards | `npx vitest run mcp-coverage` in `apps/api`; `node --test .github/scripts/integration-suites.test.mjs` from the root |
| Web guards | `cd apps/web && npx vitest run src/lib/__tests__ src/lib/i18n src/locales` |
| End to end | `cd e2e-tests && pnpm test <file> --trace off`, against a stack of `pnpm wt-stack up`; then `pnpm wt-stack down` |
| Before the pull request | `pnpm pre-pr` |

Integration files named `network*.integration.test.ts` belong to the suite `network`
(`.github/scripts/integration-suites.txt`), which also owns `services/network*` and `routes/network*`. If its check
names an import that no suite owns, follow the text at the top of that file. Wave 9 adds the entries of all new files to
`.github/ci-timings/integration.json`; the waves before it leave that file alone.

### Callers to test in a wave of high rigor

Fixture: partners P and Q. P has organizations A and B with two sites each (A1, A2, B1, B2). Q has organization C.
Every site has assets, and every number below is asserted for rows **and** totals.

| Case | Caller |
|---|---|
| **R1** another organization | A partner user of P who names C; an organization user of A who names B |
| **R2** some organizations | A partner user of P whose access is A only, with no organization named and with B named |
| **R3** some sites | A user of A limited to A1: no site named, A1 named, A2 named |
| **R4** no site | A user of A whose site list is empty |
| **R5** without the permission | A role without `devices:read` (reads) or `devices:write` (approve) |
| **R6** API key | A request with only an API key and no session |
| **R7** system | System scope with no organization, and with A |

Use `createIntegrationTestClient` and the `organizationUsers` site limits as
`__tests__/integration/networkPrinterRoutes.integration.test.ts` does. Call `clearPermissionCache` after changing them.

## The contract

### Rows and answers (`packages/shared/src/types/networkAssetList.ts`, wave 1)

```ts
export const NETWORK_ASSET_APPROVALS = ['pending', 'approved', 'dismissed'] as const;
export const NETWORK_ASSET_MONITORING = ['active', 'paused', 'none'] as const;
/** What needs a look comes first. This is also the sort order of Collection. */
export const SNMP_COLLECTION_STATES = [
  'failing', 'no_agent', 'no_template', 'partial', 'never_polled', 'paused', 'collecting', 'not_configured',
] as const;
export const NETWORK_ASSET_TYPES = [ /* the 14 values of the enum discovered_asset_type, in its order */ ] as const;

export interface NetworkAssetReachability {
  state: 'responding' | 'not_responding' | 'unverified';
  source: 'network_check' | 'probe' | 'scan' | 'unifi' | 'snmp' | null;
  observedAt: string | null;
  lastKnown?: { state: 'responding' | 'not_responding'; source: string; observedAt: string } | null;
}

/** What only the asset read knows. The printers answer does not carry it. */
export interface NetworkAssetFacts {
  label: string | null;
  hostname: string | null;
  macAddress: string | null;
  nicVendor: string | null;
  type: NetworkAssetType;
  approvalStatus: NetworkAssetApproval;
  linkedDevice: { id: string; name: string } | null;
  profile: { id: string; name: string } | null;
  tags: string[];
  webPages: WebPages;               // findWebPages(open_ports)
  firstSeenAt: string;
  lastSeenAt: string | null;
  reachability: NetworkAssetReachability | null;
  monitoring: NetworkAssetMonitoring;
  collection: SnmpCollectionState;
  snmp: { version: string | null; intervalSeconds: number | null; lastPolledAt: string | null; isActive: boolean } | null;
  checks: { total: number; active: number };
}

export type NetworkAssetPrinterFacts = Pick<PrinterFleetRow,
  'serialNumber' | 'state' | 'stateReason' | 'lastPolledAt' | 'lifeCount' | 'pages30d' | 'pages30dPartial'
  | 'errors' | 'supplies'>;

export interface NetworkAssetListRow {
  id: string;
  name: string;                     // label, else host name, else address, else the id
  orgId: string;
  orgName: string;
  siteId: string;
  siteName: string | null;
  ipAddress: string | null;
  manufacturer: string | null;
  model: string | null;             // through maskOidShapedModel
  facts: NetworkAssetFacts | null;  // null on Printers
  printer?: NetworkAssetPrinterFacts;
}

export interface NetworkAssetListAnswer {
  data: NetworkAssetListRow[];
  page: number;
  limit: number;
  total: number | null;             // null when includeTotal=false
}

export interface NetworkAssetSummary {
  total: number;
  approval: Record<NetworkAssetApproval, number>;
  pendingByType: Array<{ type: NetworkAssetType; count: number }>;
  monitoring: { configured: number; active: number; paused: number; attention: number };
  sites: Array<{ id: string; orgId: string; name: string; orgName: string }>;  // that hold assets the caller sees
  profiles: Array<{ id: string; orgId: string; name: string; count: number }>;
  networks: Array<{ cidr: string; orgId: string; orgName: string }>;
}
export interface NetworkAssetSummaryAnswer { data: NetworkAssetSummary }
```

`configured` is active plus paused. `attention` is a collection state of partial, no template, no agent or failing.

### Request

`GET /network/assets`

| Parameter | Meaning |
|---|---|
| `orgId`, `siteId` | Optional ids. Without `orgId`: every organization the caller can open |
| `monitored` | `true`: only assets that are active or paused. Absent: all |
| `search` | At most 200 characters. Contains, any case, in label, host name, IP, MAC, manufacturer, model |
| `filter` | A `FilterConditionGroup` as JSON, at most 8,000 characters, within `checkListFilterBounds` |
| `sortBy`, `sortDir` | A key of the next table; `asc` or `desc`. Default `lastSeen`, `desc` |
| `page`, `limit` | From 1; a value of `DEVICE_LIST_PAGE_SIZES`. Default 1 and 50 |
| `includeTotal` | `false` leaves the count out. Default true |

`GET /network/assets/summary` takes `orgId`, `siteId`, `profileId`. `profileId` narrows `networks` only, never a count.
`siteId` narrows everything but `sites`: the site field must offer the others too.

Refusals of both: `{ error, code? }` with 400 `INVALID_LIST_QUERY` (it names the field, value or sort), 401, 403, and
503 `LIST_QUERY_TIMEOUT`.

### Sort keys

| Key | Orders by |
|---|---|
| `name`, `organization`, `site`, `manufacturer`, `model`, `linkedDevice`, `profile` | Natural order of the shown name |
| `type`, `mac` | The stored value |
| `ip` | The address, as an address |
| `approval` | Pending, approved, dismissed |
| `monitoring` | Active, paused, none |
| `collection` | The order of `SNMP_COLLECTION_STATES` |
| `snmp` | Last poll |
| `checks` | Active checks, then total |
| `lastSeen` | Last seen, else first seen |
| `supplies`, `lowest`, `runsOut`, `pages`, `lastReading` | Printers only, sorted in the browser. The API refuses them |

Empty values come last in both directions. The asset id settles ties.

### Filter fields

| Field | Operators | Values |
|---|---|---|
| `organization`, `site`, `profile` | `equals`, `notEquals`, `in`, `notIn` | ids |
| `type`, `approval`, `monitoring`, `collection` | the same four | the constants above |
| `network` | `equals`, `in` | an IPv4 or IPv6 range or address, `none` (no address), `outside` (outside the scanned networks) |
| `lastSeen` | `withinLast`, `notWithinLast`, `before`, `after` | as `filterEngine` takes them; on last seen, else first seen |
| `linked` | `equals` | `true`, `false` |
| `manufacturer`, `tags` | `contains`, `notContains`, `isEmpty`, `isNotEmpty` | text |
| `printerState` | the four of `type` | `PrinterState`. Printers only; the API refuses it |
| `runsOutWithinDays` | `lessThanOrEquals` | days. Printers only; the API refuses it |
| `model` | as `manufacturer` | text. Printers only; the API refuses it |

A negative operator keeps the rows without a value. The constant `NETWORK_ASSET_FILTER_RULES` holds this table (field →
operators, allowed values, `where: 'api' | 'printers' | 'both'`), and the API and the web both read it.

### Shared functions (wave 1)

```ts
export function snmpCollectionState(snmp: {
  isActive: boolean; lastPolledAt: string | Date | null; lastStatus: string | null;
} | null): SnmpCollectionState;
export const SNMP_ATTENTION_STATES: readonly SnmpCollectionState[];
export function networkAssetMonitoring(i: { snmpActive: boolean | null; checksTotal: number; checksActive: number }): NetworkAssetMonitoring;
/** The first thing the rules refuse, with its field, or null. `side` is who asks. */
export function checkNetworkAssetFilter(group: FilterConditionGroup, side: 'api' | 'printers'): { field: string; reason: string } | null;
export const networkAssetListQuerySchema: z.ZodType;      // the request above
export const networkAssetSummaryQuerySchema: z.ZodType;
```

### Web parts (`components/networkAssets/`)

```ts
// wave 10
export type NetworkAssetPage = 'discovery' | 'monitoring' | 'printers';
export function networkAssetColumns(t: TFunction, page: NetworkAssetPage, o?: {
  supplyHistoryMissing?: boolean;              // PrinterFleetResponse.supplyHistoryTruncated: Runs out says why it is empty
}): ListColumn<NetworkAssetListRow>[];
export const DEFAULT_ASSET_COLUMNS: Record<NetworkAssetPage, string[]>;
export function assetRowLabel(row: NetworkAssetListRow, allOrgs: boolean): string;   // with the organization

// wave 11
export interface NetworkAssetFilterChoices {
  organizations: Array<{ id: string; name: string }> | null;   // null with one organization
  sites: Array<{ id: string; name: string; orgName?: string }>;
  profiles: Array<{ id: string; name: string; count?: number }> | null; // null with All organizations
  networks: Array<{ cidr: string; orgName?: string }>;
}
export function networkAssetFields(t: TFunction, choices: NetworkAssetFilterChoices): FilterFieldDefinition[];
export const DISCOVERY_LEGACY_KEYS: LegacyFilterKeys;     // 'assets.status', 'assets.type', 'assets.profile', 'assets.subnet'
export const MONITORING_LEGACY_KEYS: LegacyFilterKeys;    // 'state', 'type'
export const DISCOVERY_LEGACY_SORTS: Readonly<Record<string, string>>;   // { host: 'name', type: 'type', … }
export const MONITORING_LEGACY_SORTS: Readonly<Record<string, string>>;  // { asset: 'name', overall: 'monitoring', … }

// wave 12
export type NetworkAssetQuery = { url: string };
export const networkAssetSupports: FilterSupports;       // checkNetworkAssetFilter(group, 'api'); the source carries it
export function networkAssetSource(o: { orgId: string | null; siteId: string | null; monitored?: true }):
  Extract<ListSource<NetworkAssetListRow, NetworkAssetQuery>, { kind: 'server' }>;
export function useNetworkAssetSummary(o: { orgId: string | null; siteId: string | null; profileId?: string; refreshToken: number }):
  Read<NetworkAssetSummary>;
export function networkAssetBulkActions(o: { t: TFunction; onChanged(): void; orgNameOf(id: string): string; confirm(counts: OrgCount[]): Promise<boolean> }):
  ObjectAction<NetworkAssetListRow, NetworkAssetQuery>[];   // `orgNameOf`: the page's organizations, from the org store
export type OrgCount = { orgId: string; orgName: string; count: number };

// wave 13
export function toPrinterRows(printers: PrinterFleetRow[]): NetworkAssetListRow[];   // ordered by name
export function matchesPrinterRow(row: NetworkAssetListRow, filter: FilterConditionGroup | null, search: string): boolean;
export function printerFields(t: TFunction, choices: PrinterFilterChoices): FilterFieldDefinition[];
export const printerSupports: FilterSupports;
export const PRINTER_LEGACY_KEYS: LegacyFilterKeys;       // 'state'
export const PRINTER_LEGACY_SORTS: Readonly<Record<string, string>>;     // { printer: 'name', org: 'organization', … }

// wave 14
export interface NetworkAssetListViewProps {
  page: NetworkAssetPage;
  listId: string;                              // 'network-assets.discovery', '.monitoring', '.printers'
  hashPrefix?: string;
  source: ListSource<NetworkAssetListRow, NetworkAssetQuery>;
  sourceKey?: string;
  defaultSort: ListSort;
  legacySortKeys: LegacySortKeys;
  filterState: ListFilterHashState;            // the page holds filter and search, see wave 5
  tiles?: AssetTile[];
  filterBar: ReactNode;
  bulkActions?: ObjectAction<NetworkAssetListRow, NetworkAssetQuery>[];
  onViewDetails?(row: NetworkAssetListRow): void;
  onChanged(): void;
  refreshToken?: number;
  onSortedRows?(rows: NetworkAssetListRow[]): void;
  states?: ListStateOverrides;
}
export interface AssetTile {
  id: string; label: string; count: number | null; tone?: 'default' | 'destructive';
  filter: FilterConditionGroup | null;         // what a press sets; null shows everything
  disabledReason?: string;
}
```

### Additions to the shared list (wave 5)

```ts
export type LegacySortKeys = Readonly<Record<string, string>>;   // old name → column sort key
// ObjectListProps
legacySortKeys?: LegacySortKeys;                 // 1. `sort=-host` and `sort=host` become `sort=name.desc` and `.asc`
// 2. no prop: "select all matching" shows only when a visible bulk action has `matching !== false`
renderRowActions?(row: Row): ReactNode;          // 5. at the end of the row and of the card, in place of the menu
filterState?: ListFilterHashState;               // 6. the page holds filter and search
onSortedRows?(rows: Row[]): void;                // 4. static source: every filtered row, in the order shown
// ListSource, kind 'static'
whole?: true;                                    // 3. whole on purpose: no warning for a long source
// ListFilterHashState, which `useListFilterHash` returns today, gets one method:
replace(next: { filter: FilterConditionGroup | null; search: string }): void;   // one write to the address, page dropped
```

### Texts (wave 2)

English values of `networkAssets.json`. A later wave uses these keys and no others. Asset types keep their existing
texts through `typeConfig`; printer states, supplies and page counts keep theirs in `monitoring.json` under
`printers.*`.

```json
{
  "object": "network assets",
  "tableLabel": "Network assets",
  "columns": {
    "name": "Name", "organization": "Organization", "site": "Site", "type": "Type", "ip": "IP address",
    "mac": "MAC address", "manufacturer": "Manufacturer", "model": "Model", "approval": "Approval",
    "monitoring": "Monitoring", "collection": "Collection", "reachability": "Reachability", "snmp": "SNMP",
    "checks": "Network checks", "lastSeen": "Last seen", "linkedDevice": "Linked device", "profile": "Profile",
    "tags": "Tags", "supplies": "Supplies", "lowest": "Lowest supply", "runsOut": "Runs out",
    "pages": "Pages in 30 days", "lastReading": "Last reading"
  },
  "cells": {
    "orgAndSite": "{{organization}} · {{site}}", "nameInOrg": "{{name}}, {{organization}}",
    "neverSeen": "Never seen. Added {{when}}", "never": "Never",
    "checksOf": "{{active}} of {{total}} active", "snmpLine": "SNMP {{version}}, every {{interval}}",
    "lastPoll": "Last poll {{when}}",
    "historyMissing": "The supply history is too long to read, so no run-out date is known",
    "reachabilityLine": "{{state}} · {{source}} · {{when}}",
    "reachabilityNoSort": "Reachability is worked out when the list is read, so it cannot be sorted or filtered"
  },
  "reachability": {
    "responding": "Responding", "not_responding": "Not responding", "unverified": "Unverified",
    "sources": { "network_check": "network check", "probe": "check now", "scan": "scan", "unifi": "UniFi", "snmp": "SNMP" }
  },
  "approval": { "pending": "Pending", "approved": "Approved", "dismissed": "Dismissed" },
  "monitoring": { "active": "Active", "paused": "Paused", "none": "Not monitored" },
  "collection": {
    "failing": "Failing", "no_agent": "No agent at the site", "no_template": "No template", "partial": "Partial",
    "never_polled": "Not polled yet", "paused": "Paused", "collecting": "Collecting", "not_configured": "Not configured"
  },
  "filters": {
    "category": "Network assets", "network": "Network", "noAddress": "No address",
    "outside": "Outside the scanned networks", "linked": "Linked to a device", "unknownProfile": "Unknown profile",
    "networkOfOrg": "{{range}}, {{organization}}", "printerState": "Printer state", "runsOutWithin": "Runs out within (days)",
    "searchPlaceholder": "Search name, host name, IP, MAC, manufacturer or model",
    "searchPrintersPlaceholder": "Search name, organization, site, model, serial number or IP"
  },
  "tiles": {
    "pending": "Pending", "approved": "Approved", "dismissed": "Dismissed", "pendingOfType": "Pending: {{type}}",
    "configured": "Monitored", "active": "Active", "paused": "Paused", "attention": "Collection needs attention",
    "unknownCount": "The number could not be loaded"
  },
  "actions": {
    "approve": "Approve", "dismiss": "Dismiss", "overCap": "Choose at most {{count}} assets",
    "oneCustomer": "Dismiss the assets of one organization at a time",
    "confirmTitle": "Approve the assets of several organizations?", "confirmLine": "{{organization}}: {{count}}",
    "confirmNote": "All of them are approved, or none.",
    "approved_one": "{{count}} asset approved", "approved_other": "{{count}} assets approved",
    "dismissed_one": "{{count}} asset dismissed", "dismissed_other": "{{count}} assets dismissed",
    "approvedSome": "{{changed}} of {{total}} assets approved. The others were not changed.",
    "dismissedSome": "{{changed}} of {{total}} assets dismissed. The others were not changed.",
    "approvedUncounted": "The selected assets were approved",
    "dismissedUncounted": "The selected assets were dismissed",
    "approveFailed": "The selected assets could not be approved",
    "dismissFailed": "The selected assets could not be dismissed",
    "approveUnknown": "Breeze got no clear answer, so it is not known whether the selected assets were approved. The list is being read again: check it before you try again.",
    "dismissUnknown": "Breeze got no clear answer, so it is not known whether the selected assets were dismissed. The list is being read again: check it before you try again."
  },
  "pages": {
    "chooseOrgForTab": "Choose an organization to see this tab",
    "chooseOrgToAdd": "Choose an organization to add a network asset",
    "chooseOrgToScan": "Choose an organization to start a scan",
    "chooseOrgForUse": "Choose an organization to see it",
    "useUnknown": "Choose an organization to see who uses this template before you delete it",
    "monitored": "Monitored", "allDiscovered": "All discovered",
    "emptyDiscovery": "No network assets yet", "emptyMonitoring": "No monitored network assets"
  }
}
```

---

## Wave 1: Shared contract

**Goal.** The API and the web waves can be built at the same time against one set of types and rules.

- **Creates** in `packages/shared/src`: `types/networkAssetList.ts`, `validators/networkAssetList.ts`,
  `validators/networkAssetList.test.ts`, `utils/snmpCollection.ts`, `utils/snmpCollection.test.ts`.
- **Changes:** one export line each in `types/index.ts`, `validators/index.ts`, `utils/index.ts`.
- **Must not touch:** `apps/**`, `validators/deviceList.ts`, `services/snmpCollectionState.ts` (the record page and
  Printers keep that rule, §8.2).

**Tests first**

| Test | Proves |
|---|---|
| `snmpCollectionState`: one case per state | The rule is the one of `collectionStateOf` in `components/monitoring/MonitoringAssetsDashboard.tsx`: no SNMP, inactive, `no_template`, `no_agent_in_site`, never polled, polled with `online`, `warning` with and without an earlier poll, each failed status |
| `networkAssetMonitoring` | SNMP active or one active check gives active; only inactive ones give paused; none gives none |
| `NETWORK_ASSET_TYPES` | 14 values, none twice, in the order of the enum. Wave 6 compares it with the enum itself |
| `checkNetworkAssetFilter` accepts every row of the filter table | Each operator with a good value, on its own side |
| … refuses an unknown field, operator or value, an empty list, a bad range, and a printer field asked by the API | The answer names the field |
| Query schema | Defaults; `limit=30` refused; `filter` that is not JSON, too long, or beyond the bounds refused; `includeTotal=false` |

**Steps**
1. Write the types and constants. Copy the enum values from `db/schema/discovery.ts`; do not import from the API.
2. Write `snmpCollection.ts` from the tests, then `NETWORK_ASSET_FILTER_RULES` and `checkNetworkAssetFilter`.
3. Write the schemas. Read `filter` as `routes/alerts/schemas.ts` reads `deviceFilter` (length, then parse, then
   `checkListFilterBounds`, then `filterConditionGroupSchema`).
4. Export. Build the package once, so that a wrong `index.ts` shows.

**Commands.** `cd packages/shared && npx vitest run networkAssetList snmpCollection`; `pnpm pre-pr`.
**Browser.** Nothing to see. **Release note.** None (internal). **Upgrade.** Nothing uses it yet.

## Wave 2: Texts and types

**Goal.** Every web wave finds its texts and the asset types in place.

- **Creates:** `locales/<8 locales>/networkAssets.json`; `components/networkAssets/assetTypes.ts` and its test.
- **Changes:** `components/discovery/DiscoveredAssetList.tsx`: the types, `typeConfig`, `approvalStatusConfig`,
  `mapAsset` and `toDetail` move out, and the file exports them again, so no importer changes.
  `lib/i18n/translationCoverage.test.ts`: a line for `networkAssets.json` in each translated locale (the test wants one
  for every file). `components/monitoring/printers/printerFilters.ts`: `lowestSupply` and `soonestRunOut` take
  `Pick<PrinterFleetRow, 'supplies'>`, and `STATE_ORDER` is exported, so that waves 10 and 13 can use them.
- **Must not touch:** any importer of `DiscoveredAssetList`, the old language files, the list itself, other printer
  files.

**Tests first:** `assetTypes.test.ts` — each old export of `DiscoveredAssetList` is the same object as the new one
(`toBe`); `mapAsset` keeps its present result for one full and one sparse answer (write this against the old import
first, see it green, then move). `locales` tests turn red until all eight files hold the same keys.

**Steps**
1. Pin `mapAsset` and `toDetail`, move the code, export it again.
2. Write `en/networkAssets.json` exactly as above, then the seven translations. Check nouns in `locales/TERMINOLOGY.md`
   and reuse the words that `monitoring.json` and `discovery.json` already use for the same state.
3. Run the i18n guards. A new file is registered by itself (`lib/i18n/index.ts` uses `import.meta.glob`).

`AssetDetailModal.tsx` imports types from the old file and is imported by it: import types only into `assetTypes.ts`, so
no cycle at run time appears.

**Commands.** `cd apps/web && npx vitest run src/components/networkAssets src/components/discovery
src/components/monitoring/printers src/lib/i18n src/locales`; `pnpm pre-pr`.
**Browser.** `/discovery` Assets looks as before. **Release note.** None. **Upgrade.** Same requests as before.

## Wave 3: One rule for scope (high)

**Goal.** One function says which assets a caller sees, and Printers already uses it.

- **Creates:** `services/networkAssetScope.ts`, `services/networkAssetScope.test.ts`.
- **Changes:** `routes/monitoringPrinters.ts` (uses it), `routes/monitoringPrinters.test.ts` only where a mock names
  the old place.
- **Must not touch:** `services/networkPrinterFleet.ts`, `routes/analyticsQueryScope.ts`, `services/siteAllowlist.ts`.

```ts
export type NetworkAssetScope = PrinterReadScope;   // orgCondition, orgId, siteId, allowedSiteIds
export function resolveNetworkAssetScope(
  auth: AuthContext, permissions: UserPermissions | undefined, query: { orgId?: string; siteId?: string },
): { ok: true; scope: NetworkAssetScope; restrictedToNothing: boolean } | { ok: false; status: 400 | 403; error: string };
/** The one condition both reads put into every statement: organization, site, the caller's sites. */
export function networkAssetScopeCondition(scope: NetworkAssetScope): SQL;
```

**Tests first**

| Test | Proves |
|---|---|
| `networkAssetScope.test.ts`, R1 to R4 and R7 on the function | R1 403. R2: only A in the condition; B named 403. R3: no site gives A1 only; A2 named 403. R4: `restrictedToNothing`. R7: 400 without an organization |
| A site list that is not an array | Treated as no sites |
| A malformed `orgId` | 400 |
| `networkPrinterRoutes.integration.test.ts`, **unchanged** | Printers gives the same answers after the move |

R5 and R6 are answered by the route, which does not change: 403 without `devices:read`, 401 with only an API key. Add
both to `networkPrinterRoutes.integration.test.ts` if it has no such case.

**Steps:** move `resolvePrinterScope` with its comments; write the condition once from what the fleet query builds
today; switch the two printer routes. The site scan (`__tests__/helpers/routeScan.ts`) looks for known names in the
handler or in functions of the same file, so run `site-scope-coverage`. `CANONICAL_GATE_NAMES` leaves out functions that
only resolve a scope. So if the scan asks for a name, list `networkAssetScopeCondition`, which applies it, and call it
where the scan can see it.

**Commands.** `npx vitest run networkAssetScope monitoringPrinters`; integration `networkPrinterRoutes`,
`site-scope-coverage`; `pnpm pre-pr`.
**Browser.** `/monitoring/printers` with one organization, with All organizations and from a site's record: same list.
**Release note.** None. **Upgrade.** No answer changes.

## Wave 4: Approve for several customers (high)

**Goal.** One bulk approval can cover assets of several organizations, all or nothing (decision 2).

- **Creates:** `__tests__/integration/networkAssetBulkApprove.integration.test.ts`.
- **Changes:** the `bulk-approve` route in `routes/discovery.ts` and its cases in `routes/discovery.test.ts`.
- **Must not touch:** `bulk-dismiss` (decision 3), `resolveOrgId`, `authorizeAssetSet` for its other callers, the body
  schema (1 to 200 ids), the permission and MFA steps.

**Behaviour.** With `orgId`: as today. Without it, for a partner user: the organizations are those of the assets. Read
the assets by id with `FOR UPDATE`, in id order; every id must be found, every organization must pass
`auth.canAccessOrg` and every site `canAccessRecordSite`; then change all in the same transaction. System scope still
names an organization. The answer stays `{ approvedCount }`, counting each asset once.

**Tests first** (integration, on rows read back from the database)

| Test | Proves |
|---|---|
| Two assets of A and one of B, no `orgId` | 200, `approvedCount: 3`, approver and time set on all |
| The same with one id that does not exist | 404 and all others still pending |
| 201 ids | 400 |
| One id twice | Counted once |
| With `orgId=A` and an asset of B | 404, nothing changes |
| `bulk-dismiss` with assets of A and B and no `orgId` | 400 as before |

| Case | Expected |
|---|---|
| R1 | One asset of C among those of A: 404, nothing changes |
| R2 | One asset of B: 404 or 403, nothing changes; only A's assets: 200 |
| R3 | An asset of A2 among those of A1: 403, nothing changes |
| R4 | 403, nothing changes |
| R5 | 403. A session without MFA is refused as today |
| R6 | 401 |
| R7 | 400 without an organization |

**Commands.** `npx vitest run src/routes/discovery.test.ts`; integration `networkAssetBulkApprove`; `pnpm pre-pr`.
**Browser.** `/discovery` with one organization: tick two, approve. Wave 18 walks several customers.
**Release note.** None yet; wave 18 carries it. **Upgrade.** The present web always sends one organization, so nothing
changes for it.

## Wave 5: Six additions to the shared list

**Goal.** `ObjectList` can carry the three asset pages (§3.4). Other lists behave as before.

- **Creates:** `components/shared/list/ObjectList.additions.test.tsx`, `components/shared/list/legacySortKeys.ts` and
  its test.
- **Changes:** `ObjectList.tsx`, `types.ts`, `useListData.ts`, `useListHashState.ts`, `ListTable.tsx` and
  `ListCards.tsx` where they need it, in `components/shared/list/`; `components/shared/filter/useListFilterHash.ts` and
  its test (`replace`); `legacyFilterKeys.ts` only if the sort rewrite needs the same pass over the hash.
- **Must not touch:** pages, `components/devices/list/**`, `ObjectList.test.tsx` (it stays green as it is).

**Tests first** (`ObjectList.additions.test.tsx`)

| Test | Proves |
|---|---|
| `sort=-host` with `{ host: 'name' }` | The first request asks for `name desc`; the address says `sort=name.desc`; no new history entry; with a hash prefix and a tab with a site in front, both survive |
| An old sort name that is not in the map | The starting order, one request |
| All bulk actions with `matching: false` | No "select all matching" link; with one that accepts it, the link is there |
| Static source of 1,500 rows, `whole: true` | No warning in the console; without it, the warning of today |
| `onSortedRows` | Gets all filtered rows in the shown order, not the page; again after a change of filter, search or sort; not on a change of page |
| `renderRowActions` | Stands at the end of the row and of the phone card; no menu from `actions` beside it; bulk actions still work |
| `filterState` given | Filter and search come from it. A change from the page changes the rows, goes to page 1 and clears the selection. "Clear filters" in the empty state calls the page's setter. The list writes no `filters` and no `q` of its own. A held filter (`held`) gives the unreadable state, no rows, no checkboxes |
| `filterState` given, not yet `ready` | No request before it is |
| `useListFilterHash().replace` | Filter and search change in one write to the address; the page leaves it; other keys and the first segment stay |

**Steps:** one addition at a time, each with its tests, in the order 2, 3, 4, 5, 1, 6. For 6, put the choice of the
owner in one place, so the rest of the file reads one state. Check `coreImports.test.ts`: the core imports nothing from
`components/networkAssets` or the device list.

**Commands.** `cd apps/web && npx vitest run src/components/shared/list src/components/shared/filter
src/components/devices/list`; `pnpm pre-pr`.
**Browser.** Scripts, Monitors and Devices: filter, sort, tick all, go Back. No difference.
**Release note.** None. **Upgrade.** No request changes.

## Wave 6: The read (high)

**Goal.** `GET /network/assets` answers one page of assets with its total, for one organization or all.

- **Creates** in `services/networkAssetList/`: `assetBase.ts` (one narrow row per asset, §8.2), `rows.ts`, `run.ts`, and
  three small files that later waves fill: `sort.ts` (knows `lastSeen` and `name`), `search.ts` (refuses a search) and
  `filter.ts` (refuses every condition). Unit tests where a file holds logic. The cases that refuse a search and a
  filter stand in `search.test.ts` and `filter.test.ts`, which waves 6b and 8 then own; `routes/networkAssets.ts`,
  `routes/networkAssets.test.ts`; `__tests__/integration/networkAssetList.integration.test.ts`.
- **Changes:** `index.ts` (mount `/network/assets` beside `/network/changes`), `services/mcpCoverage.ts` (one line for
  `networkAssets.ts`, in the form of `monitoringPrinters.ts`).
- **Must not touch:** `services/deviceListQuery/**` (import only), `routes/monitoring.ts`, `routes/discovery.ts`,
  `packages/shared`, the language files.

```ts
// filter.ts; wave 8 fills the body, the signature stays
export function compileNetworkAssetFilter(
  filter: FilterConditionGroup | null, ctx: { scope: NetworkAssetScope; siteId: string | null; ranges: ScannedRanges | null },
): { where: SQL; needs: ReadonlySet<AssetJoin> };
export type ScannedRanges = SQL;   // a set of (org_id, range), see wave 8
// sort.ts and search.ts; wave 6b fills them, the signatures stay
export function networkAssetOrder(sortBy: string, dir: 'asc' | 'desc'): { orderBy: SQL; needs: ReadonlySet<AssetJoin> };
export function networkAssetSearch(search: string): SQL;
export type AssetJoin = 'snmp' | 'checks' | 'profile' | 'organization' | 'site' | 'linkedDevice';
// run.ts
export function runNetworkAssetList(i: { scope: NetworkAssetScope; query: NetworkAssetListQuery; now?: Date }): Promise<NetworkAssetListAnswer>;
```

**How it reads** (§8.3), one after another under one deadline with `boundedRead` of `services/deviceListQuery/run.ts`:
page ids from narrow rows, joining only what filter, search and order need; the other fields for those ids;
`loadReachability` for those ids, with the same transaction as reader; the count, unless `includeTotal` is false. Put
the rows back in the order of the ids. `restrictedToNothing` answers an empty page with total 0 and reads nothing.

**SQL for the collection state** is written once, in `assetBase.ts`, beside `snmpCollectionState`, and tested against
it.

**Tests first**

| Test (integration unless named) | Proves |
|---|---|
| All organizations, one organization, one site: rows and total | The scope of `resolveNetworkAssetScope`; organization and site names are right |
| `lastSeen` and `name`, both ways, with ties across a page break | Each row once over all pages; id settles ties; an asset never seen sorts by its first sighting |
| Unit: `NETWORK_ASSET_TYPES` and the enum | The same values in the same order |
| Two SNMP enrollments: active before newer; newer before older; same age | One row, and the named one wins |
| Three checks, one retired | One row, `checks` 2 of the total, retired ones never counted. Only retired and no SNMP: `monitoring` is `none` |
| `monitored=true` | Active and paused only, in rows and total |
| The collection rule | For a table of all inputs, the SQL and `snmpCollectionState` agree |
| Unit: fields and reachability are asked for the page's ids only | Page first |
| Unit: `includeTotal=false` | No count statement, `total: null` |
| Unit: route turns `DeviceListQueryError` into its status | 400 and 503 with `code` |
| An unknown sort; unit, in their own files: any `filter` condition, any `search` | 400 that names it |

| Case | Expected |
|---|---|
| R1 | 403 for a named organization that is not the caller's; without a name, no row of C in rows or total |
| R2 | Without a name: A only, total of A. B named: 403 |
| R3 | A1 only, in rows and total. A1 named: same. A2 named: 403 |
| R4 | 200, empty, total 0 |
| R5 | 403 |
| R6 | 401 |
| R7 | 400 without an organization; A named: A |

**Steps**
1. Route with schema, middleware as in `routes/monitoringPrinters.ts` (`authMiddleware`, `requireScope`,
   `requirePermission` for `devices:read`, `zValidator` from `lib/validation`), scope, empty answer. R1 to R7 green on
   an empty body of rows first.
2. `assetBase.ts` with the enrollment and check rules, then the two orders, then `run.ts`.
3. `rows.ts`: `maskOidShapedModel`, `nicVendorFromMac`, `findWebPages`; linked device and profile joined as the present
   `GET /discovery/assets` joins them (same organization and site).
4. Mount and register. Run the contract suites.

**Commands.** `npx vitest run networkAssets networkAssetList mcp-coverage`; integration `networkAssetList`,
`site-scope-coverage`, `integration-suite-coverage`; the RLS suite; `pnpm pre-pr`.
**Browser.** No page yet. Call the route once on a seeded stack.
**Release note.** None. **Upgrade.** New route, nobody calls it.

## Wave 6b: Order and search (high)

**Goal.** The read takes every sort key of the contract, and a search.

- **Creates:** `services/networkAssetList/sort.test.ts`,
  `__tests__/integration/networkAssetOrder.integration.test.ts`.
- **Changes:** `sort.ts`, `search.ts` and `search.test.ts` in `services/networkAssetList/`.
- **Must not touch:** `run.ts`, `assetBase.ts`, `filter.ts` (wave 8 runs at the same time), the route.

**Rules.** `natural`, `naturalName` and `sortDirection` of `services/deviceListQuery/sort.ts`. Empty values last in both
directions, the asset id last of all. Each key names the joins it needs, so the page of ids joins nothing else. Search
is one OR over the six columns, through `escapeLikePattern`.

**Tests first**

| Test | Proves |
|---|---|
| Every sort key, both ways, with ties across a page break | Each row once over all pages; empty values last; id settles ties. The rows do not change during the test |
| `collection`, `approval`, `monitoring` | The order of the contract, not of the alphabet |
| `ip` | `10.0.0.9` before `10.0.0.10` |
| Search by label, host name, IP, MAC, manufacturer, model; with `%`, `_` and `\` | Finds the text as typed, in rows and total |
| Unit: `supplies` and an unknown key | 400 that names it |

| Case | Expected, once with a search that would match every asset and once with `sortBy=organization` |
|---|---|
| R1, R2, R3, R4 | The same rows and totals as in wave 6 |
| R5, R6, R7 | 403, 401, 400 |

**Commands.** `npx vitest run networkAssetList`; integration `networkAssetOrder`, `networkAssetList`; `pnpm pre-pr`.
**Browser.** None. Call the route once per sort key.
**Release note.** None. **Upgrade.** Nobody calls the route yet.

## Wave 7: Measuring

**Goal.** It is known, before the pages use it, whether the read stays within its limits on 100,000 assets (§8.4).

- **Creates:** `apps/api/scripts/network-asset-list-benchmark.ts`, `….lib.ts`, `….lib.test.ts`.
- **Changes:** `apps/api/package.json` (`network-asset-list:benchmark`).
- **Must not touch:** `services/**`. A slow plan is reported, not fixed here.

**Form.** As `apps/api/scripts/device-list-query-benchmark.ts`: an explicit confirmation variable, its own marked
data, `--keep-data`, `--cleanup`, warm-up runs, the request role with `withDbAccessContext`. The limits stand in the
`.lib.ts` **before** the first run: those of the device list for the same kind of read (first and last page, search,
filtered page, total alone).

**Cases.** As three callers (all organizations, one organization, a user with some sites): first and last page by last
seen; first page by name, address, monitoring and collection; `monitored=true`; search that finds much, little and
nothing; the total alone.

**Tests first:** `.lib.test.ts` — a case over its limit fails the report; a missing case fails it; the exit code
follows.

**Result.** The pull request lists each case with "met" or "missed", the kept plans say which index each used. No
machine details and no times in the pull request.

**If a case misses: wave 7b.** One migration with one index, in a pull request of its own, before 15 and 16. Rules of
`apps/api/migrations/README.md`: name `YYYY-MM-DD-HHMMSS-<slug>.sql` that sorts after the newest committed file (check,
do not assume today's date), `CREATE INDEX IF NOT EXISTS`, no inner `BEGIN` or `COMMIT`, never edit a shipped file, the
same index in `db/schema/`, then `pnpm db:check-drift`. An index writes no rows, so it elects no system scope. Rigor
high: run R1 to R7 of wave 6 again. No column is added, so no export policy changes.

**Commands.** `npx vitest run network-asset-list-benchmark`; the script against a throwaway database; `pnpm pre-pr`.
**Browser.** None. **Release note.** None. **Upgrade.** A script only.

## Wave 8: The filter (high)

**Goal.** The read takes every filter field of the contract, and refuses what it does not know.

- **Creates:** `services/networkAssetList/scannedNetworks.ts`,
  `__tests__/integration/networkAssetFilter.integration.test.ts`.
- **Changes:** `filter.ts` and `filter.test.ts` in `services/networkAssetList/`; in `run.ts` only the call that hands
  over the scanned ranges.
- **Must not touch:** `routes/networkAssets.ts`, `sort.ts`, `search.ts` (wave 6b), the script of wave 7,
  `services/filterEngine.ts`.

**Rules.** `checkNetworkAssetFilter(group, 'api')` runs first. Then each condition becomes SQL; use `applyOperator`,
`tagsContainsSQL` and `escapeLikePattern` where they fit. Groups nest as in the device list. The result goes beside the
scope condition with AND. A negative operator keeps rows without a value.

**Outside the scanned networks** (§5.3). `scannedNetworks.ts` gives the set of (organization, range) once: the valid
IPv4 ranges of the profiles that found the assets in view, under the scope condition and the site. If the filter holds
`profile` with `equals` or `in` at its top level under AND, only those profiles count. An invalid range is skipped with
the same reading as `parseCidr` in `components/discovery/topologySubnets.ts`: a bare address is `/32`, host bits are cut
off. An asset is outside when it has an address, its **own** organization has at least one range, and none holds it. An
IPv6 address is held by no IPv4 range, as today.

**Tests first**

| Test | Proves |
|---|---|
| Unit: one case per field and operator of the contract | The condition and which joins it needs |
| Unit: unknown field, operator, value, empty list; `printerState` | 400 with the field's name |
| Every field, on rows and total | Finds the expected assets; the total equals the rows |
| `lastSeen` on an asset never seen | Uses the first sighting, like the column |
| `network`: a range, an address, `none`, two in one `in`, IPv6 | As named |
| `outside`: A and B with the same range and different assets | Each asset is held against its own organization's ranges |
| `outside`: an invalid range; no valid range; with a profile; with a site | Skipped; nothing is outside; that profile's ranges only; that site's profiles only |
| AND of an OR group with `organization` | Narrows, never widens |

| Case | Expected |
|---|---|
| R1 | `organization equals C`, `site equals <site of C>`: 200, empty, total 0 |
| R2 | `organization in [A, B]`: A only |
| R3 | `site in [A1, A2]`: A1 only. `outside` uses the profiles of A1 only |
| R4 | Any filter: empty, total 0 |
| R5, R6, R7 | As in wave 6, once each with a filter |

**Commands.** `npx vitest run networkAssetList`; integration `networkAssetFilter`, `networkAssetList`; `pnpm pre-pr`.
**Browser.** None. Call the route once per field.
**Release note.** None. **Upgrade.** Nobody sends a filter before wave 15.

## Wave 9: The summary (high)

**Goal.** `GET /network/assets/summary` gives the numbers of the tiles, the profiles and the scanned networks.

- **Creates:** `services/networkAssetList/summary.ts`, `summary.test.ts`,
  `__tests__/integration/networkAssetSummary.integration.test.ts`.
- **Changes:** `routes/networkAssets.ts` (the second route) and its test; two groups of cases in the measuring script
  (`outside`, and the summary for the three callers); `.github/ci-timings/integration.json` (the new files of waves 4,
  6, 6b, 8 and 9).
- **Must not touch:** `filter.ts`, `sort.ts`, `rows.ts`.

**Rules.** One statement for the counts over `assetBase.ts`, one for sites, one for profiles, one for networks, one
after another under one deadline. All use `networkAssetScopeCondition`. Profiles are those that found an asset in view,
with its number. Networks come from `scannedNetworks.ts`, narrowed by `profileId`.

**Tests first**

| Test | Proves |
|---|---|
| **Each number equals the total of its list** | For every tile, call the list with the tile's filter and compare: the three approvals, every pending type, the four of Monitoring, every profile |
| With `siteId`; with `profileId` | All numbers follow the site, `sites` still lists the others; the profile narrows `networks` only |
| Two profiles of the same name in A and B | Two entries with their organization |
| The same range twice in A | One entry; in A and B: one each |
| Unit: 503 when a read runs too long | Never a part of the numbers |

| Case | Expected |
|---|---|
| R1 | C named: 403. Without a name: no number, site, profile or network of C |
| R2 | Numbers, sites, profiles and networks of A only. B named: 403 |
| R3 | Those of A1 only, and `sites` is A1. A2 named: 403. A `profileId` of A2: no networks |
| R4 | 200 with zeros and empty lists |
| R5 / R6 / R7 | 403 / 401 / 400 without an organization |

**Commands.** `npx vitest run networkAssets networkAssetList`; integration `networkAssetSummary`, `site-scope-coverage`;
the RLS suite; the script; `pnpm pre-pr`.
**Browser.** None. **Release note.** None. **Upgrade.** New route, nobody calls it.

## Wave 10: Columns

**Goal.** Every column of §5.2 exists once, for all three pages.

- **Creates:** `components/networkAssets/networkAssetColumns.tsx` and `networkAssetColumns.test.tsx`; if it grows past
  about 500 lines, `networkAssetPrinterColumns.tsx`.
- **Must not touch:** `components/monitoring/printers/**` (import `MiniSupplyBar`, `lowestSupply`, `soonestRunOut`),
  `components/shared/**`, the language files, any page.
- **Builds against:** `NetworkAssetListRow` of wave 1. No request.

**Rules**
- Name is locked. It links to `/devices/network/<id>` with `EntityLink`, the address below it. Organization follows it
  and is `available` only with All organizations. Site follows. Both are `EntityLink`s. On a card they form one line,
  "Organization · Site".
- Which columns a page offers and starts with: the table of §5.2, as `DEFAULT_ASSET_COLUMNS` and `available`.
- `sortKey` is the key of the contract. Reachability has none; its header gives `cells.reachabilityNoSort` as
  `sortDisabledReason`.
- Printers sorts in the browser by `exportValue`: give every printer column one. `supplies` gives one number: the place
  of the state in `STATE_ORDER`, then the lowest level. Blanks last.
- Reachability says state, source and age, as today. Runs out shows `cells.historyMissing` with `supplyHistoryMissing`.
- A coloured chip only for a state that needs attention. Empty values use `MissingValue`, never a dash of your own.

**Tests first:** each cell with full and with missing values; one test per page for the offered and the starting
columns; Organization absent with one organization; "never seen" shows the first sighting; a paused enrollment, no
enrollment; checks "2 of 3"; Runs out with and without history; reachability with each source and with a last known
state; `assetRowLabel` with and without the organization; ordering rows by `exportValue` of `supplies` gives the order
of `sortPrinters`; the card line.

**Commands.** `cd apps/web && npx vitest run src/components/networkAssets`, the web guards; `pnpm pre-pr`.
**Browser.** Not mounted yet. **Release note.** None. **Upgrade.** Not mounted.

## Wave 11: Filters and old addresses

**Goal.** The filter bar of the asset pages, and every old address in the new form (§7).

- **Creates** in `components/networkAssets/`: `networkAssetFilters.ts`, `legacyAssetKeys.ts`,
  `NetworkAssetFilterBar.tsx`, and a test for each.
- **Must not touch:** `components/shared/filter/**`, the pages, `monitoringHash.ts`, `discoveryHash.ts`.
- **Builds against:** the filter table of the contract. No request.

**Rules.** The form is that of `components/monitoring/monitorFilterCatalog.ts` and `MonitorFilterBar.tsx`: fields,
one-click filters. Operators and values come from `NETWORK_ASSET_FILTER_RULES`, so a filter the bar can build is one the
API takes. `network` offers the ranges of the summary, "No address" and "Outside the scanned networks", and takes a
typed range. With All organizations the org store holds no sites, so the site choices come from `sites` of the summary,
with the customer beside each name; with one organization too, so there is one source. A profile id that no choice names
is shown as "Unknown profile" and can be removed.

**Old keys.** Discovery's are literally `assets.status` and so on, because the map is read without the prefix. Each key
is translated alone and joined with AND, so `assets.subnet=other&assets.profile=X` gives two conditions, and the API
uses the ranges of X. `all` or an empty value answers `undefined`. A value the page cannot read answers `null` and holds
the list. A profile id is always readable.

**Tests first**

| Test | Proves |
|---|---|
| A table with **every old key and value** of §7 | The exact new condition; each result passes `checkNetworkAssetFilter(…, 'api')` |
| For each, a set of sample assets | The old rule and the new condition pick the same ones. The old rules are copied into the test, since waves 15 and 16 delete them |
| `state=bogus`, `assets.type=bogus`, `assets.subnet=bogus` | `null` |
| `#assets/site/<id>&assets.status=pending` through `translateLegacyFilterKeys` | The first segment survives |
| Old sorts of both pages | The map; an unknown one is absent |
| Bar with one organization and with several | Organization field only with several; profile only with one |
| Every field and operator of the bar | Passes `checkNetworkAssetFilter` |

**Commands.** As wave 10. **Browser.** Not mounted yet. **Release note.** None. **Upgrade.** Not mounted.

## Wave 12: Requests

**Goal.** The list can read its page, its numbers, and approve or dismiss what is ticked.

- **Creates** in `components/networkAssets/`: `networkAssetSource.ts`, `networkAssetBulkActions.ts`, and tests.
- **Changes:** `lib/__tests__/no-silent-mutations.test.ts` (adds `networkAssetBulkActions.ts`).
- **Must not touch:** `runActionAllowlist.ts`, `useNetworkAssetMutations.ts`, the pages.
- **Builds against:** `NetworkAssetListAnswer`, `NetworkAssetSummaryAnswer` and `{ approvedCount }` of the contract.
  Test with these answers as fixtures; the API waves may still be open.

**Rules**
- `toServerQuery` writes only what differs from the defaults. With one organization the URL carries its `orgId`; with
  All organizations it carries none (`skipOrgIdInjection`, so a switch in between never changes the question).
- The source carries `supports: networkAssetSupports`. Without it `ObjectList` holds every filter.
- Errors become `ListLoadError`: 403 `forbidden`; 503 with `LIST_QUERY_TIMEOUT` `timeout`; 400 `invalid`; anything else
  `network`. 404, an API that does not know the route, is `network` with Retry.
- Read the answer defensively: a body without `data` as a list is an error, never an empty list.
- **Approve:** `devices:write`, surface `bulk`, `matching: false`, `maxTargets: 200`. With one customer it runs at once.
  With several, `confirm` gets the count for each, sorted by name. It sends the `orgId` when there is one, and none when
  there are several.
- **Dismiss:** the same, with `sameOrg: true`, and always the `orgId` of the rows. Its request goes to `bulk-dismiss`.
- Both through `runAction`, then `onChanged`. Keep what `bulkDecide` in `DiscoveredAssetList.tsx` does today: the number
  the server changed goes into the message, also when it is smaller or missing; with no clear answer (`mayHaveHappened`)
  a warning says so and the list is read again, never "failed". After a refusal the ticks stay. `appliesToFacts` answers
  for ticked rows of other pages.

**Tests first:** URLs for one organization, all, site, `monitored`, filter, search, sort, page; each error kind; a wrong
body; approve for one and for several customers, refused in the question (no request), 404 from the server (toast, ticks
stay); no answer and a 500 (warning, list read again); fewer changed than sent; a filter in the state reaches the URL
and an unsupported one is refused by `supports`; dismiss for two customers is blocked with a reason; the summary is read
again on a new `refreshToken` and keeps the old numbers when that read fails.

**Commands.** `npx vitest run src/components/networkAssets src/lib/__tests__`; `pnpm pre-pr`.
**Browser.** Not mounted yet. **Release note.** None.
**Upgrade.** Not mounted. Against an old API the source gives the error state, never an empty list.

## Wave 13: Printer rows and filter

**Goal.** Printers can use the shared list with the answer it already gets.

- **Creates** in `components/networkAssets/`: `printerRows.ts`, `printerFilters.ts`, `legacyPrinterKeys.ts`, and tests.
- **Must not touch:** `components/monitoring/printers/**`. Import from it; wave 17 changes it.
- **Builds against:** `PrinterFleetResponse`, which exists.

**Rules**
- `toPrinterRows` sets `facts: null` and `printer`, and orders by name, so that equal values stay in that order.
- `matchesPrinterRow` works on every condition of the printer fields and the search of today (name, organization, site,
  model, serial number, IP). Usage uses it too (§6.3).
- `runsOutWithinDays` looks at the soonest run-out date, as the card does.
- Old `state`: `monitored` is `printerState notEquals not_monitored`; `attention` is `in [critical, low]`;
  `runs_out_soon` is `runsOutWithinDays lessThanOrEquals PRINTER_THRESHOLDS.soonDays`; `not_reporting` and
  `not_monitored` are equal to themselves; `all` is nothing; anything else is `null`.

**Tests first:** each old state picks the same printers as `matchesStateFilter` (import it for the comparison); each
field and operator; AND, OR and nested groups; the search fields; an unknown field is refused by `printerSupports`; the
old sorts; the order of `toPrinterRows`. Use `printerTestFixtures.ts`.

**Commands.** As wave 10. **Browser.** Not mounted yet. **Release note.** None. **Upgrade.** No request.

## Wave 14: The list

**Goal.** `NetworkAssetListView` puts the parts together; a page only gives it a source and a starting state.

- **Creates** in `components/networkAssets/`: `NetworkAssetListView.tsx`, `NetworkAssetTiles.tsx`,
  `ApproveSeveralDialog.tsx`, and tests.
- **Must not touch:** the files of waves 10 to 13 except to fix a defect a test here shows (say so in the pull request);
  the pages; the language files.
- **Builds against:** the source of wave 12, with fixtures.

**Rules**
- `ObjectList` with `renderRowActions` that places `NetworkAssetRowActions` as it is, with `webPages.pages` (or
  `undefined` when the ports were not checked), SNMP state and approval. After a change the list reads again in place.
- The row label holds the organization with All organizations: in the checkbox, the menu and the question before SNMP is
  disabled.
- `sortAllowed` is true for the keys of the page's columns, so an unknown sort falls back to the starting order.
- Pressing a tile **replaces** filter and search with `filterState.replace` and goes to page 1. Pressing the active one
  clears both. Active means: the filter is exactly the tile's and the search is empty. A number that could not be read
  shows a missing value, and the tile still filters. Tiles are `StatCard`s.
- The dialog names each customer with its number, uses the shared dialog part and closes on Escape without a request.

**Tests first:** the three pages with fixtures: columns, order, no Organization column with one organization; a held
filter shows no rows and no checkboxes until Clear; the first segment of the hash (tab and site) stays after a change of
page, sort and filter; a tile with a type and a search set replaces both in one write; a tile's `aria-pressed`; ticks
over two pages and one approve; the dialog's counts; a row action refreshes without losing page or ticks; phone width
shows cards with the organization line and the row menu.

**Commands.** As wave 10. **Browser.** Not mounted yet. **Release note.** None. **Upgrade.** Not mounted.

## Wave 15: Discovery

**Goal.** The Assets tab of Discovery is the shared list, for the chosen organization.

- **Changes:** `components/discovery/DiscoveredAssetList.tsx` (now a thin mount that still exports the types), its four
  test files, the Assets tab and the quick view in `DiscoveryPage.tsx` and the `DiscoveryPage*.test.tsx` that name the
  old table, `discoveryDenied.test.tsx` (its assets case expects the shared list's denial),
  `lib/__tests__/baselines/no-new-handwritten-selection.txt` (line removed),
  `e2e-tests/tests/sites-reachability.spec.ts` (waits for `/network/assets` in two places),
  `docs/testing/ui-coherence/monitoring-discovery/discovery.md`.
- **Must not touch:** `useDiscoveryFilters.ts` (the list stops calling it; the other tabs still do),
  `components/networkAssets/**`, `components/monitoring/**`, `lib/siteLinks.ts`, `lib/routeScope.ts`,
  `networkAssets.json`.
- **Builds against:** `GET /network/assets` and `/summary` of the contract, `GET /discovery/assets/:id`, the two bulk
  routes with one organization.

**Behaviour.** §6.1 without the all-organizations part: list id `network-assets.discovery`, hash prefix `assets`,
starting order `lastSeen desc`. Tiles: Pending, one per pending type, Approved, Dismissed. The quick view and
`?asset=<id>` read the asset by id, whatever the page shows, and open over the Assets tab.

**Tests first**

| Test | Proves |
|---|---|
| Ticks on two pages, one approve | One request with all ids |
| `?asset=` of an asset on another page | The quick view opens; the list stays |
| `#assets/site/<unknown>` | No list is read, on the old or the new route |
| Old links with status, type, profile, subnet, search and sort | The first request already carries them; one request |
| The summary fails | The list works; tiles without numbers |
| 404 from `/network/assets` | "Could not be loaded" with Retry; the other tabs work |
| Without `devices:write` | No checkboxes, no change in the menu |

If the wave passes 800 lines, send the quick view by id (`?asset=`, over the Assets tab) first, as a pull request of its
own on the old table.

Remove old tests only where the table they test is gone, and name each in the pull request with what replaces it.

**Commands.** `npx vitest run src/components/discovery src/components/networkAssets src/lib/__tests__`; end to end
`sites-reachability`; `pnpm pre-pr`.
**Reviewer in a browser.** Open a site's assets from its record. Filter Pending, approve two, reload, go Back. Press
each tile and compare the number with the list. Open the quick view from page 2. The same at phone width, and as a
person who may only read.
**Release note.** "Discovery: the asset list now has pages, columns you can choose, a site column and the shared filter
bar. Old links keep working. The numbers beside each subnet are gone; subnets are choices of the Network filter."
**Upgrade.** Against an API without the new routes: the list shows "could not be loaded" with Retry, tiles have no
numbers, everything else on the page works. So the API ships first.

## Wave 16: Monitoring

**Goal.** The Assets tab of Monitoring is the shared list, for the chosen organization.

- **Changes:** `components/monitoring/MonitoringAssetsDashboard.tsx` (thin mount) and its tests, the Assets tab in
  `MonitoringPage.tsx` and its tests, `monitoringHash.ts` and its tests (`state`, `type`, `sort` are old keys now;
  `all`, `site`, `q` and the keys of Results stay), the `networkMonitoring` number in
  `components/sites/record/useSiteNumbers.ts` and its test,
  `docs/testing/ui-coherence/monitoring-discovery/monitoring.md`.
- **Must not touch:** `components/networkAssets/**`, `components/monitoring/printers/**`, `components/discovery/**`,
  `components/monitors/**`, `lib/siteLinks.ts`, `networkAssets.json`.
- **Builds against:** the two reads of the contract. The site record's number is `monitoring.configured` of the summary
  with that site.

**Behaviour.** §6.2 without the all-organizations part: list id `network-assets.monitoring`, no prefix, starting order
`lastSeen desc`, `monitored` unless `all=1`. Four tiles of today. After adding an asset: All discovered, no filter, no
search, page 1, `lastSeen desc`.

**Tests first**

| Test | Proves |
|---|---|
| `?assetId=X` | Goes to the asset's settings; with `#checks`: its checks, and New check is prefilled |
| `all=1` and the switch | `monitored` is sent or not; page 1; the filter stays |
| A tile pressed with a type and a search set | Its number equals the list |
| An asset added on page 3 with another order | It is the first row |
| The site record's number | Equals the list its link opens; a failed read shows no number, never 0 |
| Old links with `state`, `type`, `q`, `sort` | As in wave 15 |
| Results tab after a visit to Assets, and back | Neither reads the other's keys |
| 404 from the new route | List error with Retry; Results and Templates work; the site record shows a missing number |

**Commands.** `npx vitest run src/components/monitoring src/components/sites src/components/monitors
src/lib/__tests__`; `pnpm pre-pr`.
**Reviewer in a browser.** Press each tile, sort by Collection, pause SNMP on a row, open its settings. Add an asset.
Open the list from a site's record and compare the number. Phone width; a person who may only read.
**Release note.** "Monitoring: the asset list now has pages, columns you can choose, a site column and the shared filter
bar. An asset whose network checks are all retired no longer counts as monitored."
**Upgrade.** As wave 15; the monitoring number on a site's record is missing until the API is updated.

## Wave 17: Printers, the filter bar

**Goal.** Both tabs of Printers share the filter bar and one filter in the address. The supplies table stays for now.

- **Changes** in `components/monitoring/printers/`: `PrintersPage.tsx`, `PrinterSummaryCards.tsx`, `printersHash.ts`,
  `printerFilters.ts` and their tests. `DEFAULT_PRINTER_FILTERS` and `writePrintersHash` keep their names and what they
  write for a site, for `lib/siteLinks.ts`.
- **Must not touch:** `components/networkAssets/**`, `PrinterSuppliesTable.tsx`, `PrinterUsageTable.tsx`,
  `printersCsv.ts`, `components/monitoring/*.tsx` outside `printers/`, `monitoring.json`, the API.
- **Builds against:** `GET /monitoring/printers` and `/usage`, unchanged.

**Behaviour.** The page holds the filter with `useListFilterHash` (old key `state` through `PRINTER_LEGACY_KEYS`;
`site`, `period`, `from`, `to`, `sort` and the tab stay the page's own). `FilterBar` with `printerFields` replaces the
state select and the search box; site choices come from the printers in the answer. `matchesPrinterRow` replaces
`filterPrinters` for the table, both exports and the crossing of Usage. A card sets its condition with `replace`. A held
filter shows `UnreadableFilterState` on both tabs, and no export.

**Tests first**

| Test | Proves |
|---|---|
| Each card | Its number equals its list; "Runs out soon" without history has no number and is disabled |
| Usage with a state and a search | Crossed as before; still says how many printers had no readings |
| Both exports with a filter | The printers that match, same columns and file names |
| Old links with `state`, `q`, `site`, `period`, `from`, `to` on both tabs | Unchanged meaning; the address is rewritten once |
| `state=bogus` | No rows and "This filter cannot be read" on both tabs, exports disabled, until Clear |
| A filter set on Supplies, then Usage, then Back | The same filter |
| All organizations | The organization field is offered |

**Commands.** `npx vitest run src/components/monitoring/printers src/lib/siteLinks src/lib/orgLinks src/lib/__tests__`;
`pnpm pre-pr`.
**Reviewer in a browser.** Press each card, add a site and a "Runs out within" filter, open Usage, export both. Open the
printers of a site from its record. Phone width.
**Release note.** "Printers: the shared filter bar, with filters for site, model, printer state and days until a supply
runs out."
**Upgrade.** Same reads as before, so it works with an older API.

## Wave 17b: Printers, the list

**Goal.** The Supplies tab is the shared list.

- **Changes** in `components/monitoring/printers/`: `PrintersPage.tsx`, `printersHash.ts`, `printersCsv.ts`,
  `PrinterUsageTable.tsx` and their tests. `PrinterSuppliesTable.tsx` is deleted; `printerHref` and `LoadingLine` move
  to where `PrinterUsageTable.tsx` can use them. Also `lib/__tests__/baselines/no-local-missing-value.txt` (line
  removed), `e2e-tests/pages/PrintersPage.ts`, `e2e-tests/tests/printer-supplies.spec.ts`,
  `docs/testing/ui-coherence/monitoring-discovery/monitoring-printers.md`.
- **Must not touch:** as wave 17.
- **Builds against:** the same two reads.

**Behaviour.** §6.3. List id `network-assets.printers`, no prefix. The source is `static` with `whole: true`,
`toPrinterRows` and `matchesPrinterRow`. The starting order is `supplies asc`. The supplies export takes `onSortedRows`;
Usage and its export keep the rows the page computes, since the list is not mounted there. `supplyHistoryTruncated` goes
into `networkAssetColumns` as `supplyHistoryMissing`. The old `sort` goes through `PRINTER_LEGACY_SORTS`.

**Tests first**

| Test | Proves |
|---|---|
| No sort in the address | What needs attention first; the Supplies header brings it back |
| Supplies export after a filter, a sort and a turn to page 2 | All filtered rows, in the shown order, same columns and file name |
| Both exports, only one answer cut | `-truncated` and the notice on that one alone |
| History too long to read | The Runs out cells say so, and the supplies export still warns |
| Old links with each `sort`, both directions | The column of that name |
| All organizations | The Organization column |

**Commands.** As wave 17, and end to end `printer-supplies`.
**Reviewer in a browser.** Sort by Runs out, turn to page 2, open Usage, go Back, export both. All organizations and
one. Phone width.
**Release note.** "Printers: the supplies list now has pages and columns you can choose. Both exports still hold every
printer that matches."
**Upgrade.** Same reads as before, so it works with an older API.

## Wave 18: Discovery, all organizations

**Goal.** Discovery works with All organizations: the Assets tab lists every customer, the other tabs ask for one.

- **Changes:** `components/discovery/DiscoveryPage.tsx`, its tests (new file `DiscoveryPage.allOrgs.test.tsx`),
  `lib/routeScope.ts` and `routeScope.test.ts` (`/discovery` becomes `org-or-all`), `discovery.md` in the checklists.
- **Must not touch:** `DiscoveredAssetList.tsx` unless the page must hand it the scope; `components/monitoring/**`;
  `components/networkAssets/**`.
- **Builds against:** the two reads without `orgId`; `bulk-approve` without `orgId` (wave 4).

**Behaviour.** §6.1. The tabs are always shown. Profiles, Jobs, Network map, Network changes and Baselines each show
`OrgRequiredState` inside their tab, with "Choose an organization to see this tab", and read nothing. The page keeps
"Choose an organization" as a whole only when the person has none. New scan and New profile are disabled with the
reason. A link with a site still switches the header first (`hooks/useSiteFromHash.ts`). The organization filter is
offered.

**Tests first:** each tab with All organizations: list or message, and **no request that needs an organization** (assert
on the request list); a switch from All to one and back on each tab; `?asset=` with All organizations opens the quick
view; approve with assets of two customers: the question, one request without `orgId`; dismiss with two is disabled with
its reason; the header line for `/discovery`; a site link.

**Commands.** `npx vitest run src/components/discovery src/lib/routeScope src/components/layout`; end to end
`sites-reachability`; `pnpm pre-pr`.
**Reviewer in a browser.** Choose All organizations, search a MAC address, open the organization from the row, go Back.
Tick assets of two customers, approve, read the question. Open each tab. Phone width; a person who may only read; a
person with some sites.
**Release note.** "Discovery works with All organizations: search and filter the network assets of every customer in one
list, and approve assets of several customers at once. The other tabs ask for an organization."
**Upgrade.** Against an API without wave 4, approving for several customers is refused with its message and nothing
changes. One customer works.

## Wave 19: Monitoring, all organizations

**Goal.** Monitoring works with All organizations.

- **Changes:** `components/monitoring/MonitoringPage.tsx` and tests (new file `MonitoringPage.allOrgs.test.tsx`),
  `components/monitors/NetworkMonitorList.tsx`, `components/snmp/SNMPTemplateList.tsx` and their tests,
  `lib/routeScope.ts` and its test (`/monitoring`; `/monitoring/printers` stays), `monitoring.md` in the checklists.
- **Must not touch:** `components/discovery/**`, `components/networkAssets/**`, the API.
- **Builds against:** the two reads without `orgId`; `GET /monitors?assetId=` and `GET /snmp/templates` as they are.

**Behaviour.** §6.2.
- **Add network asset** is disabled with its reason; `#add-network-asset` opens the Assets tab with the same words.
- **Results** asks for an organization inside its tab, except with one asset. Clearing the asset asks again.
- **Templates** lists templates. The tab does not ask `/snmp/dashboard`; "Used by" shows a missing value with "Choose an
  organization to see it"; Delete stays disabled with its reason. That the template editor works without an organization
  is **inferred**: confirm it first. If it does not, opening one shows `OrgRequiredState`.

**Tests first:** each tab with All organizations and no request that needs an organization; `?assetId=X#checks` lists
that asset's checks; clearing it; `#add-network-asset`; Templates: use unknown, Delete disabled; with one organization,
a refused delete (`TEMPLATE_IN_USE`) says why; the header line for the three paths.

**Commands.** `npx vitest run src/components/monitoring src/components/monitors src/lib/routeScope SNMPTemplateList`;
`pnpm pre-pr`.
**Reviewer in a browser.** All organizations: press each tile, sort by Collection, open the settings of a row, open each
tab, open a template. Phone width; a person who may only read.
**Release note.** "Monitoring works with All organizations: see where SNMP collection needs attention at every customer.
Results and adding an asset ask for an organization."
**Upgrade.** Same requests as wave 16, without `orgId`.

## Wave 20: Links

**Goal.** Links inside the product write the new addresses, and a test keeps producers and pages together.

- **Changes:** `components/discovery/DiscoveryJobList.tsx` and its test (its link writes `assets.profile=`; now
  `assets.filters=` with the profile condition); `lib/siteLinks.ts` (`discoveredAssets`, `sitePrinters`,
  `siteNetworkMonitoring`) and `lib/orgLinks.ts` (`orgNetworkAssets`, `orgPrinters`) with their tests. These five write
  a tab and a site, which stay valid, so they change only where they still go through a helper of an old filter.
- **Must not touch:** the pages, `components/monitoring/printers/**`, `components/networkAssets/**`.

**Tests first:** each producer's address, read by the page's own hash reader and filter codec, gives the intended site,
filter and tab. The tests of the two link files do so today for the old form; keep that form of test and add the job
link. A search over the producers finds no old key (`assets.status`, `assets.type`, `assets.profile`, `assets.subnet`,
`state=`).

**Commands.** `npx vitest run src/lib/siteLinks src/lib/orgLinks src/components/sites src/components/organizations
src/components/discovery`; `pnpm pre-pr`.
**Reviewer in a browser.** Follow every network link of a site and of an organization record, and the assets link of a
job.
**Release note.** None. **Upgrade.** No request. Old bookmarks keep working (wave 11).

## Wave 21: Clean-up

**Goal.** Nothing of the old lists is left, and a new hand-drawn one fails a test.

- **Creates:** `lib/__tests__/no-new-network-asset-tables.test.ts`, in the form of `no-new-device-tables.test.ts`: a
  file that draws table rows and imports the asset types or reads one of the asset routes. Its baseline holds only files
  that draw something else with those types, each with its reason (`NetworkChangeStates.tsx` draws the states of one
  change).
- **Changes:** every file that imports types from `DiscoveredAssetList` now imports from
  `components/networkAssets/assetTypes.ts` (find them with a search for `DiscoveredAssetList'`; about 30 with tests, in
  `components/devices/**`, `components/discovery/**`, `components/monitoring/**`). `DiscoveryPage.tsx` mounts the list
  from a file named for what it is, `components/discovery/DiscoveryAssetsTab.tsx`, and `DiscoveredAssetList.tsx` is
  deleted with its line in `no-silent-mutations.test.ts`. Unused texts leave `discovery.json`, `monitoring.json` and
  `common.json` (`longTail.monitoring.MonitoringAssetsDashboard.*`, where the Monitoring list has its texts today) in
  all eight locales, with `locales/humanizedKeyBaseline.json` and the caps in `translationCoverage.test.ts`.
  `docs/agents/ui-coherence.md`: one line that names the shared asset list and the guard.
- **Must not touch:** behaviour. `GET /discovery/assets` and `GET /monitoring/assets` stay for their other users (§3.2).

**Tests first:** the guard: red on a sample file with a hand-drawn table of assets, green on the tree. Then move the
imports with no change in any other test.

**Steps:** guard; imports; delete; texts last. Before removing a key, search for it and for keys built at run time
(`/* i18n-dynamic */`) with its prefix.

**Commands.** `npx vitest run src/lib/__tests__ src/lib/i18n src/locales src/components/devices/networkDevice
src/components/discovery`; `pnpm pre-pr`.
**Reviewer in a browser.** The three pages, one asset's record and its settings, in English and one other language: no
raw key.
**Release note.** None. **Upgrade.** No request changes.

---

## Later, with plans of their own (after version 1.0)

- **Network changes with All organizations** (decision 5, first). The Network changes tab lists the changes of every
  customer, with Organization and Site in each row. Its read already answers for several. Files:
  `components/discovery/NetworkChangesPanel.tsx`, `DiscoveryPage.tsx`. Waits for wave 18.
- **Profiles, Jobs, Baselines and Results with All organizations** (decision 5). Each needs a read for several
  organizations or already has one (baselines): `routes/discovery.ts`, `routes/monitors.ts` and the panels of the tabs.
  Waits for waves 18 and 19, and for a look at how people use the message in the tab.
- **A "Not responding" filter** (decision 6). Needs a stored reachability state that is kept true as time passes, so it
  starts with a design: `services/assetReachability.ts`, the workers that write scans, polls and checks, and a
  migration. Waits for that design.
- **One page in place of Discovery and Monitoring** (decision 1). A product decision after people have used both on the
  shared list. Files: the two pages, the navigation, redirects for the old addresses. Waits for wave 21.

## What the plan decided beyond the spec

- The ten parts became 23 waves (6b and 17b are waves of their own), so that more of them run at once. Texts and shared
  types come first, in waves 1 and 2.
- Printers takes the filter bar first (17) and the list second (17b). Its rules (13) are apart from both, and links (20)
  apart from the clean-up (21).
- `lib/routeScope.ts` changes once for each page, so wave 19 follows wave 18.
- `NetworkAssetListRow` keeps what only the asset read knows in `facts`, which is null on Printers, because the printers
  answer does not carry it.
- On all three pages the page holds the filter (addition 6), so that a tile replaces filter and search in one write.
- The summary also answers the sites that hold assets, because with All organizations the page has no list of sites.
- `lastSeen` filters on the same value as its column shows: last seen, else first seen.
