---
tracking_issue: LanternOps/breeze#15690
---

---
spec: docs/superpowers/specs/2026-12-28-device-questions-on-devices-list-design.md
status: ready (2026-12-28), stage 1 only
issues: "#14971, #14969, #14998, #15038"
---

# Device Questions on the Devices List — Implementation Plan (stage 1)

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement one wave of this plan task by task. Read the spec's §4 and §5.1, the global
> sections here, then your wave. In every task the failing test is written and seen red first.

**Problem.** "Which laptops have no disk encryption *and* no firewall?" needs two pages today, and neither answer can be
kept as a device group. The facts are stored; their columns and filters stop at the edge of one page.

**Goal.** The antivirus, firewall, encryption, password policy and OneDrive facts are ordinary columns, sorts and filters on
every full device list, and one release later in device groups. The five pages keep their address, tiles and drawers.

**Spec.** Approved 2026-12-28; its §9 holds the decisions. "§" below means the spec. This plan cuts the stage 1 parts P1
to P6 of §8 into smaller waves, with API and web apart; where the two cuts differ, this one counts.

**Written against.** `main` at `76a09809d9`. API paths are relative to `apps/api/src/`, web paths to `apps/web/src/`, shared
paths to `packages/shared/src/`; each wave says which. "Integration" is `apps/api/src/__tests__/integration/`. Line numbers
drift: find each symbol again before you edit.

**Evidence.** Files, functions and behaviour were read at that commit. Sizes are estimates. Nothing was run in a browser.
"**Confirm**" marks a conclusion that the wave checks first.

## Waves

Size is changed lines with tests; 800 is the ceiling. Release N is the first with any of this, N+1 the next one.

| Wave | What | Side | Rigor | After | Size | Release |
|---|---|---|---|---|---|---|
| **A0** | shared contract and the API's empty places | API | normal | – | 550 | N |
| **A1** | the filter engine, rules and groups know facts | API | **high** | A0 | 750 | N |
| **A2** | which facts are offered; permission per family; limits | API | **high** | A0 | 700 | N |
| **A3** | security fields for every list; the deciding measurement | API | **high** | A1 | 750 | N |
| **A4** | OneDrive fields for every list, and announcing | API | **high** | A1 | 700 | N |
| **A5** | security reports and escrowed keys announce changed facts | API | **high** | A0 | 450 | N |
| **W0** | the words, in eight locales | web | normal | – | 600 | N |
| **W1** | the shared list: column groups, columns for one visit | web | normal | – | 450 | N |
| **W2** | a saved group is never wider than the list | web | normal | – | 600 | N |
| **W3** | device lists offer the facts the server names | web | normal | A0, W0, W1, W2 | 800 | N |
| **W4** | security columns; Antivirus and Firewall pages | web | normal | W3 | 750 | N |
| **W5** | Encryption and Password policy pages | web | normal | W4 | 650 | N |
| **W6** | OneDrive columns and page | web | normal | W3 | 550 | N |
| **W7** | facts in the group rule builder | web | normal | W3 | 300 | N |
| **D1** | docs of the lists and pages | docs | normal | A2 to A5, W4 to W6 | 250 | N |
| **A6** | open groups and the wide limits | API | **high** | all above, and the tag of N | 350 | N+1 |

```text
start at once:   A0 ─┬─► A1 ─┬─► A3 ─────┐
                     │       └─► A4 ─────┤
                     ├─► A2 ─────────────┤
                     ├─► A5 ─────────────┼─► D1 ── tag N ──► A6
                     ▼                   │
                 W0 ─┐                   │
                 W1 ─┼─► W3 ─┬─► W4 ─► W5┤
                 W2 ─┘       ├─► W6 ─────┤
                             └─► W7 ─────┘
```

**Can start at once:** A0, W0, W1, W2. **Next:** A1, A2 and A5 together; W3 when A0, W0, W1 and W2 are on `main`. **Then:**
A3 and A4 together; W4, W6 and W7 together. No web wave waits for A1 to A5: it builds against the contract below.

### Files each wave owns

A wave edits these files, the tests named after them, and nothing else. No two waves that can run together own the same
file. If a wave finds a fault in a file of another wave, that is a small PR of its own on that file.

| Wave | Owns |
|---|---|
| A0 | shared: new `deviceFacts/{types,security,onedrive,time,baseline,cis,index}.ts`, `index.ts`, `constants/deviceListColumns.ts`, `constants/deviceListSecurityStatus.ts`. API: new `services/deviceFacts/{types,index,changes,open,security,onedrive,time,baseline,cis}.ts` and `services/deviceFacts/ready/{index,security,onedrive,time,baseline,cis}.ts` |
| A1 | API: new `services/filterSqlBase.ts`; `services/filterFieldCatalog.ts`, `filterEngine.ts`, `requestRule.ts`, `deviceGroupRuleValues.ts`, `deviceListQuery/filter.ts`, `deviceListQuery/projections/patch.ts` (one re-export) |
| A2 | shared: `validators/deviceList.ts`, new `constants/deviceListLimits.ts`, `constants/index.ts`. API: new `routes/devices/queryFields.ts`, new `services/deviceListQuery/factPermissions.ts`; `routes/devices/index.ts`, `services/deviceListQuery/{scope,run,counts,export,targets}.ts`, `services/mcpCoverage.ts` |
| A3 | API: `services/deviceFacts/security.ts` (and the shared `deviceFacts/security.ts`, only if the measurement says no), `ready/security.ts`, `services/deviceListQuery/projections/{securityStatus,securityStatusValues}.ts` |
| A4 | API: `services/deviceFacts/onedrive.ts`, `ready/onedrive.ts`, `projections/onedrive.ts`, the OneDrive block of `routes/agents/heartbeat.ts`, `routes/agents/heartbeatTestHarness.ts` and the `heartbeat.*.test.ts` files that mock `deviceGroupJobs`, `services/deviceInstallBoundary/handlers/installState.ts` |
| A5 | API: new `services/deviceFacts/securityChanges.ts`, `routes/agents/helpers.ts`, `services/recoveryKeyEscrow.ts`, and the integration test `agentHotPathQueryBudget` |
| W0 | web: new `locales/*/factsSecurity.json`, `locales/*/factsOnedrive.json`, `lib/i18n/translationCoverage.test.ts` |
| W1 | web: `components/shared/list/{types.ts,ColumnChooser.tsx,ObjectList.tsx}`, new `components/shared/list/visitColumns.ts` |
| W2 | web: `components/devices/{DeviceFilterToolbar.tsx,DeviceGroupMenu.tsx,DeviceGroupFormDialog.tsx,listStateNotSaved.ts}`, `components/devices/list/DeviceListView.tsx`, `locales/*/devices.json` |
| W3 | web: new `components/devices/facts/**`; `components/devices/{pageFilterFields.ts,DevicesPage.tsx}`, `components/devices/list/{DeviceListView.tsx,deviceListExport.ts}`, `locales/*/devices.json` |
| W4 | web: `components/devices/facts/security.tsx`, `components/security/{securityDeviceList.tsx,antivirusDeviceList.tsx,AntivirusPage.tsx,FirewallPage.tsx}`, and the three tests that several pages share: `components/security/deviceBulkActions.pages.test.tsx`, `components/devices/list/deviceListExport.pages.test.ts`, `components/devices/pageFilterFieldLabels.test.tsx` |
| W5 | web: `components/security/{EncryptionPage.tsx,PasswordPolicyPage.tsx}`, and after W4 its two tests under `components/devices/` |
| W6 | web: `components/devices/facts/onedrive.tsx`, `components/onedrive/**` |
| W7 | web: `components/filters/useDeviceFilterFields.ts`, `components/devices/{DeviceGroupsPage.tsx,DeviceGroupFormDialog.tsx}` (the call of that hook only), `lib/executionRefusedFields.ts` |
| D1 | `apps/docs/src/content/docs/features/{security,onedrive-helper,devices}.mdx`, `docs/agents/ui-coherence.md`, `apps/api/src/data/docsIndex.json`, `docs/release-notes/next-release-draft.md` |
| A6 | API: `services/deviceFacts/open.ts`; `apps/docs/src/content/docs/features/device-groups.mdx`, `docsIndex.json`, `next-release-draft.md` |

W2, then W3 own `DeviceListView.tsx` and `devices.json`; W3, then W4 or W6 own a file under `facts/`; A0, then A3 or A4
own a family's API files; W2, then W7 own the group form; W4, then W5 the two shared tests. Each pair is in one chain, never side by side.

## What exists

| Part | Today |
|---|---|
| Catalog | `FILTER_FIELDS` and `getFieldDefinition` in `services/filterFieldCatalog.ts`, free of database imports; mirrored by hand in `components/filters/filterFields.ts`, which a parity test compares by reading the API file as text |
| Engine | `buildConditionSQL` and `buildGroupSQL` in `services/filterEngine.ts`. Six users: the engine's own evaluations, `deviceStats.ts`, `flows/fleetFilterGroupGate.ts`, `contractEstimateSql.ts`, `deviceListQuery/filter.ts`, `projections/admission.ts` |
| Rule check | `checkRequestRule` in `services/requestRule.ts` checks every rule that a person or the assistant sends; the device list uses `checkRequestCondition`; a stored rule is read with `validateFilter(…, { storedRule: true })` |
| List | `compileDeviceListFilter` joins a shared read once per device around all conditions that test it, and leaves the others outside, where an index serves them |
| Page fields | `projections/securityStatus.ts` and `projections/onedrive.ts` hold values, typed sort keys, filter compilers and the shared reads |
| Web list | `DeviceListView` takes `include`, `extraColumns`, `filterFields`, `quickFilters` and `preset`; a page's fields reach its toolbar through `PageFilterFieldsContext` |
| Groups | `requestDeviceGroupReevaluationAfterCommit` names the changed fields; `services/hardwareGroupFilterFields.ts` is the pattern; the time sweep already reads every rule that says "within the last" |

## Global constraints

- **No migration, table, column, permission, setting, flag or environment variable.** So `docs/agents/tenancy-rls.md`,
  `apps/api/migrations/README.md` and `docs/agents/settings.md` ask for no registration. A wave that finds it needs one stops
  and reports; see "If the measurement says no" in A3.
- **Organization and site scope come from the list and the group evaluation, unchanged.** A fact is read by joining its
  table on `device_id` **and** `org_id` of the listed device, inside the caller's database context. No fact brings a scope,
  an organization or a site of its own.
- **One meaning.** A fact has one compile function. Rows, tile counts, export, "select all matching" and groups call it.
- **A field key, a sort key and a column id never change**: stored rules, links and saved column choices name them.
- **Three answers stay three** (§4.2): "Not reported", "Unknown", and 0 or None, in the cell, filter, sort, tile and export.
- **A refused or unknown filter is kept and said.** It is never dropped, because the list would then show more devices.
- **A caught database error** wraps its query in `withDbTransaction`, with the catch outside it.
- **Web.** Every device list mounts `DeviceListView`; no new hand-drawn device table. This plan adds no request that changes
  data; if a wave adds one, it goes through `runAction`. Every new control has a `data-testid`; existing ones stay.
- **Words.** A new or changed English key changes in all eight locales (`de-DE en es-419 fr-CA fr-FR it-IT pt-BR tr-TR`).
- **Every PR** targets `main` and says `Refs`, never `Closes`, on the four issues. Its body carries its release note draft;
  no wave but D1 and A6 edits `next-release-draft.md`. A web PR carries the statement of `docs/agents/ui-coherence.md` §6:
  page type; shared parts used; count of hand-written tables, overlays, tab strips, search boxes and formatters added (0 in
  every wave here); new nouns.
- **Public repository.** No customer or person names, hosts or timings. A possible security gap is handed to the
  maintainers privately and never described in a PR, commit or file.

## The contract

### Shared types (A0)

```ts
// packages/shared/src/deviceFacts/types.ts
export const DEVICE_FACT_FAMILIES = ['security', 'onedrive', 'time', 'baseline', 'cis'] as const;
export type DeviceFactFamily = (typeof DEVICE_FACT_FAMILIES)[number];

export interface DeviceFactField {
  key: string;                          // 'securityStatus.firewallEnabled'
  label: string;                        // English, for API messages and the assistant's rule text
  type: 'boolean' | 'enum' | 'number' | 'string' | 'datetime';
  operators: readonly FilterOperator[]; // on a list
  groupOperators?: readonly FilterOperator[]; // in a group's rule; absent: the same
  values?: readonly string[];           // enum only
  sortKey?: string;                     // absent: not sortable
  alwaysKnown?: boolean;                // has a value without a report
  newOperators?: readonly FilterOperator[]; // servers before this release refuse them
}

export interface DeviceFactFamilyDefinition {
  family: DeviceFactFamily;
  projection: string;                   // the `include` name: 'securityStatus', 'onedrive'
  fields: readonly DeviceFactField[];
  groupUse: boolean;                    // false: list fields only, in every release
  permission?: { resource: string; action: string }; // beside devices:read
}

/** 200 of `GET /devices/query/fields`. */
export interface DeviceFactsAnswer {
  families: Partial<Record<DeviceFactFamily, { list: boolean; group: boolean }>>;
  searchAlso: string[];                 // [] in stage 1
  limits: { projections: number; exportProjectionColumns: number; classAllSort: boolean };
}
```

`deviceFacts/index.ts` exports `DEVICE_FACTS: Record<DeviceFactFamily, DeviceFactFamilyDefinition>`,
`deviceFactField(key)`, `deviceFactFamilyOf(key)` and `DEVICE_FACT_KEYS`. Time, baseline and CIS have `fields: []`.

### The fields

Operator sets: **B** `equals notEquals`; **U** `isNull isNotNull` ("is unknown", "is known"); **E** `equals notEquals in
notIn`; **N** `equals notEquals greaterThan greaterThanOrEquals lessThan lessThanOrEquals`. **New** operators are bold, and stand in `newOperators`. Each
field but `reported`, `kfmProtected` and `kfmFolders` has a sort key, equal to its own key.

| Security (`securityStatus.`) | Type | Operators | Unknown when |
|---|---|---|---|
| `reported` | boolean | B | never |
| `provider` | enum: the ids of `providerCatalog` | E | value `unknown` |
| `antivirusStatus` | enum `protected unprotected unknown` | E | value `unknown` |
| `realTimeProtection`, `firewallEnabled`, `passwordPolicyCompliant` | boolean | B, U | null |
| `threatsDetected` | number | N | never: stored as 0, shown as "None reported" |
| `encryptionStatus` | enum `encrypted partial unencrypted unknown` | E | value `unknown` |
| `encryptionMethod` | string | E | value `unknown` |
| `recoveryKeyEscrowed` | boolean, always known | B | never |
| `localAccounts`, `adminAccounts` | number | N, **U** | null |

| OneDrive (`onedrive.`) | Type | Operators | Unknown when |
|---|---|---|---|
| `reported`, `signedIn`, `filesOnDemandOn` | boolean | B | never |
| `kfmProtected` | boolean | B, **U** | a folder count is null |
| `kfmFolders`, `kfmRedirected`, `mountedCount`, `entitledCount`, `driftCount` | number | N, **U** | null |
| `lastReportedAt` | datetime | `withinLast notWithinLast before after isNull isNotNull`; in a group only the first two | never |

U on a device without a report matches neither operator. "Is not" on a yes/no, enum or text fact also finds a device that
reported without the value, as today. **Numbers are the exception:** "is not 3" leaves out Unknown, as today; changing that
would change old links. A3 and A4 pin both with a test. `securityStatus.status`, `riskLevel` and the sort keys
`lastScanAt` and `definitionsUpdatedAt` stay with the projection and are no facts. The exception is
`onedrive.lastReportedAt isNull`, which keeps its meaning "no state reported".

### `GET /devices/query/fields` (A2)

Same sign-in, scope and `devices:read` check as `POST /devices/query`; no parameters. In release N:

```json
{ "families": { "security": { "list": true, "group": false }, "onedrive": { "list": true, "group": false } },
  "searchAlso": [],
  "limits": { "projections": 3, "exportProjectionColumns": 24, "classAllSort": false } }
```

A family is in the answer only when it is ready (its API wave is merged) and the caller holds its permission. A6 changes
`group` to true and the limits to 8, 64 and true. A0 writes both states in one file, `services/deviceFacts/open.ts`:

```ts
/** Release N: closed. Release N+1 (wave A6): open. */
export const DEVICE_FACTS_GROUP_USE = false;
export const DEVICE_FACTS_WIDE_LIMITS = false;
```

### API registry (A0)

```ts
// services/deviceFacts/types.ts
export interface DeviceFactCompiler {
  compile(operator: string, value: unknown): SQL; // stands on `devices`
  sharedRead?: boolean;                           // tests the family's read
}
export interface DeviceFactFamilyApi {
  compilers: Readonly<Record<string, DeviceFactCompiler>>;
  read?(): SQL; // `LEFT JOIN LATERAL (…) <alias> ON true`, one row per device, with OFFSET 0
}
// services/deviceFacts/index.ts
export function deviceFactCompiler(key: string): (DeviceFactCompiler & { family: DeviceFactFamily }) | undefined;
// Always the same object per family, built on first use: the tile counts and the list remove a read named twice by
// identity, and a projection's own `filterReads` holds this object too.
export function deviceFactRead(family: DeviceFactFamily): SQL | undefined;
// services/deviceFacts/ready/index.ts — no database import, so the catalog may read it
export function readyDeviceFactField(key: string): DeviceFactField | undefined;
```

Each `ready/<family>.ts` holds one constant, `false` until the family's API wave turns it on. So the catalog stays free of
database imports, and A3 and A4 each edit their own file.

### Web contract (W1, W2, W3)

```ts
interface ListColumn<Row> { /* … */ chooserGroup?: { id: string; label: string } }       // W1
interface ObjectListProps { /* … */ visitColumns?: readonly string[] }                    // W1
interface DeviceFilterToolbarProps { /* … */ pageRule?: PageRule | null }                 // W2
type PageRule = { label: string; filter: FilterConditionGroup } | { label: string; filter: null }; // null: cannot be a rule
interface DeviceListViewProps { /* … */ ownFacts?: DeviceFactFamily }                     // W3: the page's own family
interface DeviceFactColumns {                                                             // W3, facts/<family>.tsx
  columns(t: TFunction): ListColumn<DeviceRow>[];
  defaultColumns: readonly string[]; // what `show=<family>` switches on
  filterLabels(t: TFunction): Record<string, { label: string; values?: Record<string, string> }>;
}
```

## Upgrade: what each web wave does against an older API

Old and new servers run side by side during an update, so an answer may come from a new server and the next request go to an
old one. The rule: **a request that shows, sorts or filters by a fact also names its projection**, which old servers know,
and stays within `limits` from the answer.

| Wave | Old API (no `/devices/query/fields`, or an answer without the family) |
|---|---|
| W0, W1, W2 | no difference: they send nothing new |
| W3 | 404, a failed read or a family that is not named: the family's columns and filters are not offered. Saved column choices are kept. A link that filters by such a fact holds the list, with the filter shown and the existing message; it is not dropped |
| W4, W5, W6 | the page still shows its own columns, filters, tiles and quick filters, because it always names its projection and uses keys that old servers know. A field's `newOperators` ("is unknown" on numbers and on "All folders protected") and "Open in Devices" are offered only when the answer names the family. If an old server refuses a filter, the list says so and keeps it |
| W7 | group use is offered only when the answer says `group: true`, which no release before N+1 does |

An old web page against a new API sees no change: every key it uses stays. **Rollback:** from N+1 to N a saved rule with a
fact still works, because N evaluates it; N only refuses to save a new one.

## Rigor

High waves test these callers, each through the real router on real Postgres. Fixtures: `deviceListQuery.fixtures.ts`.

| Caller | Expected |
|---|---|
| a user of another organization | none of the devices, facts or counts; a named organization gives 403 |
| a partner user limited to some organizations | exactly the devices of those organizations |
| a user limited to some sites | exactly the devices of those sites |
| a user limited to no site | an empty list, counts of 0, an export without rows |
| a user without `devices:read`, and for A2 without the family's permission | 403, and no partial answer |
| an API key | the same answer as today on `/devices/query*`; through the assistant's tools, the key's own organizations and sites |

The table is the minimum; each high wave adds its own cases.

## Commands

```bash
cd packages/shared && npx vitest run src/deviceFacts src/constants/deviceListColumns
cd apps/api && npx vitest run src/services/deviceFacts            # a path is a substring, not a glob
cd apps/web && npx vitest run src/components/devices/facts
pnpm test-stack up                                                # real Postgres and Redis
cd apps/api && npx vitest run -c vitest.integration.config.ts src/__tests__/integration/<name>
pnpm test-stack down                                              # before a typecheck or pre-pr
pnpm pre-pr                                                       # directly, last, before every PR
```

Never `pnpm --filter <pkg> test -- --run <path>`: it runs the whole suite. Check the file count that Vitest prints. The
integration suites run in CI only under **Integration Tests**.

---

## A0 — Shared contract and empty places

**Goal.** Every later wave finds its types, its field list and its own empty file on `main`. **API, normal. After:** nothing.

**Must not touch.** `filterEngine.ts`, `filterFieldCatalog.ts`, any projection, route or web file. Nothing reads the new
API files yet, so no answer changes.

**Tests first.**

| File | Test | Proves |
|---|---|---|
| shared `deviceFacts/deviceFacts.test.ts` | `lists the published keys of each family` | a snapshot; a key may be added, never renamed |
| | `every enum has values and no other type does`; `every group operator is one of the field's operators`; `no key is in two families` | the table above, as data |
| | `every sort key is registered` | each `sortKey` is in `DEVICE_LIST_PROJECTION_SORT_KEYS` |
| shared `constants/deviceListColumns.test.ts` | `class all takes a fact's sort key only when asked` | the new third argument; without it the answer is as before |
| API `services/deviceFacts/index.test.ts` | `a family is ready exactly when every one of its fields has a compiler` | no half-open family |
| API `services/deviceFacts/changes.test.ts` | `names only the changed facts`; `an unchanged report names none`; `a first report names every fact it brings` | the diff |
| API `services/deviceFacts/index.test.ts` | `the read of a family is one object` | what the tile counts rely on |

**Steps.**

1. Write the shared files from "The contract". Provider ids are data here; A3 pins them to `providerCatalog`.
2. `DEVICE_LIST_PROJECTION_SORT_KEYS` keeps its order and content. Move the seven OneDrive keys into
   `deviceFacts/onedrive.ts` and spread them in the same place; security keeps `deviceListSecurityStatus.ts`. Add the empty
   lists of time, baseline and CIS, so stages 2 and 3 never edit this constant.
3. `deviceListSortKeyAllowed(cls, key, opts?: { factSorts?: boolean })`: for class `all`, a fact's sort key is allowed when
   `factSorts` is true. Default false: every caller keeps today's answer.
4. Write the API registry, the `ready` files (all `false`) and `open.ts`.
5. `services/deviceFacts/changes.ts`: `readFactValues(projection, names, deviceId)` selects `names` of a projection's `select`
   through its `lateral` for one device, and `changedFactFields(before, after)` returns the keys that differ. A5 and A4 use
   it, so "changed" means what the list shows.
6. Export `deviceFacts` from the shared root. Run `src/browserSafeBarrel` too.

**Commands.** The three unit paths above; `npx vitest run src/browserSafeBarrel` in shared; `pnpm pre-pr`.
**Browser.** Nothing to see. **Release note.** None.

## A1 — The filter engine, rules and groups know facts

**Goal.** A ready fact is a normal catalog field for the engine, and no new rule may hold one until groups open.
**API, high. After:** A0.

**Must not touch.** `deviceFacts/**`, projections, `run.ts`, `counts.ts`, `export.ts`, `targets.ts`, routes, web.

**Tests first.** The unit tests mock `services/deviceFacts/index.ts` and `ready/index.ts` with a small test family of one plain
field and two fields that share a read, because A1 merges before any real family is ready.

| File | Test | Proves |
|---|---|---|
| `services/filterFieldCatalog.test.ts` | `a ready fact has a definition, an unready one is unknown` | the catalog follows `ready` |
| `services/filterEngine.facts.test.ts` (new) | `a rule without a shared read gives the same SQL as before` | today's rules are untouched, over a table of existing rules |
| | `two conditions share one read, inside OR and nested groups too`; `a plain condition stays outside the read` | one read per device, index still usable |
| | `every fact is refused for execution targets` | all keys of the ready families are in the denylist |
| `services/requestRule.test.ts` | `refuses a fact in a new rule while groups are closed`; `refuses a list-only family always`; `keeps an unchanged stored rule`; `takes only a fact's group operators` | the one gate for rules |
| | `refuses a value the fact cannot take`: `"yes"` for a yes/no, an unknown word for an enum, 1.5 for a count, an odd date | a rule that is stored can always be evaluated |
| | `a list condition on a fact passes` | `checkRequestCondition` is not closed |
| `services/deviceGroupRuleValues.test.ts` | `every fact and operator reads as words` | the assistant's rule text comes from the shared definition |
| `services/deviceListQuery/counts.test.ts` (new) | `two tiles that test facts of one read join it once`, without the projection | the read is one object |
| `services/deviceListQuery/filter.test.ts` | `a fact without its projection compiles to the same condition as with it` | one meaning |
| Integration `deviceFactGroupSql.integration.test.ts` (new) | `each user of buildGroupSQL reads the same devices` | the six users in "What exists", with an AND, an OR and a nested rule |
| | the caller table of "Rigor", for preview, group save and evaluation | scope is unchanged |

**Steps.**

1. **Break the import circle first.** `projections/securityStatusValues.ts` imports `jsTrimSql` from the engine, and the engine
   will import the facts. Move `FilterValueError` and `jsTrimSql` to `services/filterSqlBase.ts`; the engine re-exports both.
   `countValue` in `projections/patch.ts` moves there too, because the security facts use it; `patch.ts` re-exports it.
2. **Catalog.** `getFieldDefinition` looks in `FILTER_FIELDS`, then `readyDeviceFactField`. `getAllFilterableFields` and
   `getFieldsByCategory` return both. The
   definition is mapped once: `category: 'computed'`, copied `operators`, and `enumValues` from `values`. The literal `FILTER_FIELDS` stays as it is: the web's parity test parses it as text.
3. **Engine.** `buildConditionSQL` asks `deviceFactCompiler` before its own column lookup. `buildGroupSQL` keeps its result for a
   rule without a shared read. With one, it wraps as `compileDeviceListFilter` does: `(SELECT <condition> FROM (SELECT 1)
   filter_row <reads>)`, with plain AND conditions left outside. Put that wrapping in one function that both use.
   `buildConditionSQL` alone (`fleetFilterGroupGate.ts`) wraps its single condition the same way.
4. **Execution.** Add `...DEVICE_FACT_KEYS` to `EXECUTION_REFUSED_AGENT_FIELDS`, with a row in the table above it. The web's
   parity test reads only the quoted names of that block, so it stays green.
5. **Rules.** `checkRequestRule` refuses a fact when `DEVICE_FACTS_GROUP_USE` is false or its family has `groupUse: false`, at any
   depth, with "Groups cannot use '<label>' yet. Remove it to save this filter." The branch for an unchanged stored rule stays
   first. These callers go through this function or its
   inline-target form: group save, saved filters and their preview (`routes/filters.ts`), inline targets of deployments,
   software deployments and automations, the assistant's `manage_groups`, and the alert list's `deviceFilter` parameter. The
   alert list is no device list and refuses facts with the others until A6. One test per caller.
   **Values:** for a new rule, `validateFilter` also runs the fact's compiler and turns its `FilterValueError` into the
   refusal's text, so no rule is stored that throws at each evaluation. A stored rule skips this.
6. **Assistant's words.** `ruleFieldKind` and the "no value" note fall back to the shared definition: type `string` reads as
   `text`, the others by their name; every fact but an always-known one has a note of
   its own: "a device that sent no report does not match", also for "is unknown". The existing "no value" note would be wrong
   for "is not". Count facts join `INTEGER_FIELDS`.
7. **List.** `compileDeviceListFilterParts` takes facts from the registry when the request's projections do not have the key.

**Commands.** `npx vitest run src/services/filterEngine src/services/filterFieldCatalog src/services/requestRule
src/services/deviceGroupRule src/services/deviceListQuery src/routes/filters`; integration `deviceFactGroupSql`, `groupMembership.parity`,
`deviceGroupSavePath`, `partnerDeviceGroupEvaluation`, `dynamicGroupMembershipMaterialization`; `pnpm pre-pr`.
**Browser.** Nothing to see. **Release note.** None.

## A2 — Which facts are offered, permission per family, limits

**Goal.** The server says which facts a person may use on lists and in groups, enforces a family's own permission on every
list read, and accepts the wider limits. **API, high. After:** A0.

**Must not touch.** The engine, rule checks, `deviceListQuery/filter.ts`, projections, `ready/**`, web.

**Tests first.**

| File | Test | Proves |
|---|---|---|
| `routes/devices/queryFields.test.ts` (new) | `answers the ready families only`; `leaves out a family whose permission the caller lacks`; `answers the narrow limits while they are closed`; `401 without sign-in, 403 without devices:read` | the contract's answer |
| `routes/devices/bulkLifecycle.mountorder.test.ts` | `GET /devices/query/fields is not read as a device id` | mount order |
| `services/deviceListQuery/factPermissions.test.ts` (new) | `finds a family in include, filter at any depth, sort, a count's filter and an export column` | no way to name a fact is missed |
| | `403 ACCESS_DENIED without the family's permission`; `no family permission means devices:read is enough` | with a test family that needs a permission, given as a parameter |
| shared `validators/deviceList.test.ts` | `takes 8 projections, not 9` | the limit |
| `services/deviceListQuery/export.projection.test.ts` | `takes 64 projection columns, not 65`; `64 holds every fact plus the largest page` | counted from the registry, so a later family breaks the test and not a user |
| Integration `deviceListFactPermissions.integration.test.ts` (new) | the caller table of "Rigor" on rows, counts, export and targets, with a family that needs `audit:read` | one refusal, nothing partial |

**Steps.**

1. `constants/deviceListLimits.ts`: `MAX_PROJECTIONS = 8` (moved from the validator, which re-exports it) and
   `DEVICE_LIST_EXPORT_MAX_PROJECTION_COLUMNS = 64` (moved from `export.ts`), and the narrow pair 3 and 24.
2. `routes/devices/queryFields.ts`: `authMiddleware`, `requireScope('organization', 'partner', 'system')`,
   `requirePermission(devices:read)`, as in `query.ts`. Mount it beside the four `query` routes, before the core routes.
   Register the file in `services/mcpCoverage.ts` as `internal_plumbing`: the assistant has
   `query_devices`.
3. `factPermissions.ts`: `assertFactPermissions(names, permissions, families = DEVICE_FACTS)`, decided with `hasPermission`.
   `DeviceListPermissions` gains `permissions`; a caller without a permissions object is refused a family that needs one.
   Rows, counts, export and targets call it before their first read. In stage 1 no family has a permission of its own, so
   no answer changes; stage 3 turns it on with one field.
4. `targets.ts`: **confirm** that a fact in the filter is named as reported by the device also when the request does not
   include its projection; `isExecutionRefusedFilterField` decides that after A1. Test it with the projection in A2.

**Commands.** `npx vitest run src/routes/devices/query src/routes/devices/bulkLifecycle src/services/deviceListQuery
src/__tests__/mcp-coverage`; shared `src/validators/deviceList`; integration `deviceListFactPermissions`,
`deviceListQuery.rls`, `deviceListQueryCounts`, `deviceListExport`, `deviceListTargets`; `pnpm pre-pr`.
**Browser.** Nothing to see. **Release note.** None.

## A3 — Security fields for every list

**Goal.** The twelve security facts filter, sort and export on every device list, with three clear answers.
**API, high. After:** A1.

**Must not touch.** The engine and rule files, `routes/agents/**`, `onedrive` files, web.

**Tests first.**

| File | Test | Proves |
|---|---|---|
| `services/deviceFacts/security.test.ts` (new) | `takes exactly the operators of the shared definition`; `provider values equal providerCatalog`; `account counts take is unknown` | code and contract agree |
| `projections/securityStatus.test.ts` | `the projection uses the fact's own compile function` | one meaning (same object) |
| `services/deviceListQuery/export.parity.test.ts` | `each fact exports Not reported, Unknown or its value`; `0 threats export as None reported` | §4.2 in the file |
| Integration `deviceListSecurityFacts.integration.test.ts` (new) | `each field finds the same devices with and without the projection`; `each field tells not reported, unknown and zero apart`, over all twelve | the meaning, on real rows |
| | `class all sorts by each fact, network and manual devices last`, both directions | §4.3 |
| | the caller table of "Rigor" on rows, counts, export, targets | scope |
| Integration `deviceListSecurityStatusQueryWork.integration.test.ts` | `a fact without its projection reads each report once`; `a group's rule reads each report once` | the plan's work, with that file's own counters |

**Steps.**

1. Move the compile functions, their comparisons and the shared read (`listValuesRead`) from `projections/securityStatus.ts` to
   `services/deviceFacts/security.ts`. The projection imports them and marks them `deviceReported`. `status` and
   `riskLevel` stay in the projection. Import `FilterValueError` and `jsTrimSql` from `filterSqlBase.ts`, and use nothing of
   the engine while a module loads.
2. Account counts take U: null on a reported device.
3. `exportEmpty` for each fact: "Not reported" without a report, else "Unknown"; a threat count of 0 is "None reported". The
   recovery key keeps its yes or no.
4. Turn on `ready/security.ts`.
5. **The measurement that decides** (§6). On a test database with 10,000 devices and reports of realistic size, through the
   list's own code and `evaluateFilterInOrgs`: rows, tile counts, export, targets and one group evaluation, for (a) each
   JSON fact alone and (b) every JSON fact with any two others and a sort by one. The JSON facts are encryption status and
   method, password policy, and both account counts. The PR says "answered" or "over the limit" per row of that table, in
   three runs, and no times.

**If the measurement says no.** A fact that was over the limit leaves the shared definition in this wave and stays a page field of
the `securityStatus` projection, as it is today; the family is then ready with the facts that remain. The PR and the handoff
name it, and W4 and W5 keep its column and filter on their pages. A stored value then gets a wave of its own, with a
migration: a column on `security_status`, named to sort after the newest committed migration, idempotent, no inner `BEGIN`; its
class in `CORE_TENANT_EXPORT_POLICY`; written at ingest; and one last pass in the next release (§4.6).

**Commands.** `npx vitest run src/services/deviceFacts src/services/deviceListQuery`; integration `deviceListSecurity`,
`deviceListExport`, `deviceListTargets`, `deviceListQuery.rls`; `pnpm pre-pr`.
**Browser.** Nothing until W4. **Release note.** "The device list API (`POST /devices/query`) can filter by antivirus, firewall,
encryption and password policy facts without naming a projection."

## A4 — OneDrive fields for every list, and announcing

**Goal.** The ten OneDrive facts filter, sort and export on every device list, and a report that changes one tells the groups.
**API, high. After:** A1.

**Must not touch.** Security files, `routes/agents/helpers.ts`, the rest of `heartbeat.ts`, web.

**Tests first.**

| File | Test | Proves |
|---|---|---|
| `services/deviceFacts/onedrive.test.ts` (new) | `takes exactly the operators of the shared definition`; `counts and folder protection take is unknown` | code and contract agree |
| `projections/onedrive.test.ts` | `the projection uses the fact's own compile function`; `exports Not reported and Unknown` | one meaning |
| `routes/agents/heartbeat.test.ts` | `an unchanged OneDrive state announces nothing`; `a changed one announces only that fact`; `a first state announces every fact`; `a failed write announces nothing and the heartbeat still answers` | announcing |
| `services/deviceInstallBoundary/deviceInstallBoundary.test.ts` | `a reinstall that removes the state announces every OneDrive fact`; `without a state it announces none` | the third writer |
| Integration `deviceListOneDriveFacts.integration.test.ts` (new) | the same four groups of cases as A3's fact suite, over the ten fields | meaning, class All, scope |
| Integration `deviceListOneDriveQueryWork.integration.test.ts` | `a group's rule reads each state once` | the plan's work |

**Steps.**

1. Move compile functions and read to `services/deviceFacts/onedrive.ts`, as in A3. `kfmProtected` and the five counts take U.
2. Heartbeat: inside the existing `withDbTransaction`, lock the device's state row (`SELECT … FOR UPDATE`), read the facts, write,
   read again. After it succeeded, announce the changed keys with `requestDeviceGroupReevaluationAfterCommit`: this inner
   transaction is a savepoint of the request's own, so its end is not yet the commit. The lock makes two reports of one
   device follow each other. The test harness and the heartbeat tests that mock `deviceGroupJobs` get this function.
   `installState.ts` deletes the state when a device is reinstalled: announce every OneDrive fact there, also after commit.
3. `lastReportedAt` changes with every report. Announce it only with a first report: a group's rule on it is always "within the
   last" or "not within the last", which the time sweep reads.
4. `exportEmpty` as in A3. Turn on `ready/onedrive.ts`.
5. Measure as in A3, step 5: each field alone, and all counts together. OneDrive uses plain columns.

**Commands.** `npx vitest run src/services/deviceFacts src/services/deviceListQuery/projections/onedrive
src/routes/agents/heartbeat src/services/deviceInstallBoundary`; integration `deviceListOneDrive`, `agentHotPathQueryBudget`, `deviceListQuery.rls`; `pnpm pre-pr`.
**Browser.** Nothing until W6. **Release note.** "The device list API can filter by OneDrive facts without naming a projection."

## A5 — Security reports announce changed facts

**Goal.** When a report or an escrowed key changes a security fact, the groups that use it are worked out again, and an
unchanged report costs nothing. **API, high. After:** A0.

**Must not touch.** Projections, `deviceFacts/security.ts`, `heartbeat.ts`, the engine, the answer of either route, web.

**Tests first.**

| File | Test | Proves |
|---|---|---|
| `services/deviceFacts/securityChanges.test.ts` (new) | `the announced names are the shared security keys` | no fact is forgotten |
| `routes/agents/helpers.securityStatus.test.ts` | `an unchanged report announces nothing`; `a changed volume announces encryption only`; `a first report announces every fact`; `returns the provider and threat count as before` | the writer |
| `services/recoveryKeyEscrow.test.ts` | `the first active key and the loss of the last announce recoveryKeyEscrowed`; `a replaced key announces nothing` | the second writer |
| Integration `securityFactReevaluation.integration.test.ts` (new) | `a report moves a device into and out of a group`, with a stored rule written by the test | the whole chain, on real rows; runs once A3 is merged, else it uses the fact family mock of A1 |
| | `two reports of one device at once end in the last state`; `a rolled back report announces nothing` | order |
| | an agent's report changes groups of its own organization, and partner-wide groups of its own partner only | scope |

**Steps.**

1. `securityChanges.ts`: `withSecurityFactChanges(deviceId, orgId, write)` locks the device's `security_status` row, reads the
   facts (`readFactValues` with the `securityStatus` projection), runs `write`, reads again and calls
   `requestDeviceGroupReevaluationAfterCommit({ deviceId, orgId, eventType: 'device.updated', changedFields, reason })` when
   the list is not empty.
2. `upsertSecurityStatusForDevice` runs its upsert through it. It is the only writer of the table, so both callers (the report
   route and the command result) are covered.
3. `escrowRecoveryKeys` compares "has an active key" before and after, and announces `securityStatus.recoveryKeyEscrowed`.
4. `agentHotPathQueryBudget.integration.test.ts` pins the statements of `PUT /agents/:id/security/status` exactly. The lock and the
   two reads raise it: set the new number with its reason in the comment, as the entries beside it do. Read the lock and
   the first values in one statement if that is simple.
5. A first report has no row to lock. Two first reports at once may both announce; the end state is the same.
6. Without a changed fact nothing is queued. The log names fields only, never a value.

If A5 merges before A1 and A3, no group can use these keys yet and no group overlaps them: harmless.

**Commands.** `npx vitest run src/routes/agents/helpers src/routes/agents/security src/services/recoveryKeyEscrow
src/services/deviceFacts`; integration `securityFactReevaluation`, `deviceGroupReevaluationMerge`,
`agentHotPathQueryBudget`; `pnpm pre-pr`.
**Browser.** Nothing to see. **Release note.** None.

## W0 — The words

**Goal.** Every label the facts need exists in eight languages, so no later page wave edits a locale file.
**Web, normal. After:** nothing. **Against an old API:** no difference.

**Must not touch.** Any other locale file, any component.

New `factsSecurity.json` and `factsOnedrive.json` per locale; the loader finds them by name, there is no list to register
them in. Take existing translations from `security.json` and `common.json` (`longTail.onedrive`) where the English is the same.

| Block | Keys |
|---|---|
| `family` | the group's name: "Security", "OneDrive" |
| `columns.<field>` | names that stand alone on a general list: "Antivirus", "Antivirus status", "Real-time protection", "Threats", "Firewall", "Encryption", "Encryption method", "Recovery key", "Password policy", "Local accounts", "Admin accounts"; for OneDrive "OneDrive sign-in", "Files On-Demand", "Folder backup", "Mounted libraries", "Entitled libraries", "Library drift", "OneDrive last report" |
| `fields.<field>` | the filter's name; the column's name, plus "Security report", "OneDrive report", "Folders found", "Folders redirected", "All folders protected" |
| `values` | each enum value, On, Off, Yes, No, "Not reported", "Unknown", "None reported" |

**Tests first.** `lib/i18n/localeParity.test.ts` and `translationCoverage.test.ts` go red when only the English files exist:
the second wants a baseline for every new file in every locale. Add the baselines with a reason for each word that is the
same in both languages (product names). New `locales/factsLabels.test.ts`: `every fact has a column, field and value label`,
over a list of keys in the test (W3 replaces the list with the shared definitions).

**Commands.** `cd apps/web && npx vitest run src/lib/i18n src/locales`; `pnpm pre-pr`. **Browser.** Nothing to see.
**Reviewer.** Reads the German and one other file for terms that differ from `security.json`. **Release note.** None.

## W1 — The shared list: column groups, columns for one visit

**Goal.** The column chooser can show hidden columns under named groups, and a page can switch columns on for one visit
without changing what a person saved. **Web, normal. After:** nothing. **Against an old API:** no difference.

**Must not touch.** `components/devices/**`, `useListHashState.ts`, `useListPreferences.ts`, locale files.

**Tests first.**

| File | Test | Proves |
|---|---|---|
| `ColumnChooser.test.tsx` | `lists grouped columns under their heading, after the ungrouped ones`; `a search shows only groups with a match`; `without groups the panel is as before`; `Tab, Escape and focus after a tick work across groups` | layout and keyboard |
| `visitColumns.test.ts` (new) | `adds the visit's columns after the saved ones`; `unticking one hides it for this visit only`; `it has no move buttons`; `ticking another column saves that one alone`; `an unknown id is ignored` | the overlay |
| `ObjectList.test.tsx` | `columns of the visit are drawn, asked for and exported, and nothing is saved`; `Reset clears the visit's choice too` | the whole list |

**Steps.**

1. `ListColumn.chooserGroup` and `ColumnChooserItem.group`. "Shown" stays one group in the person's order; only the hidden rest
   is grouped, each group with its heading and `role="group"`. An unavailable column keeps its reason.
2. `visitColumns.ts`: a pure function and a small hook that lay the visit's ids over `useListPreferences`. A tick on a visit
   column changes the overlay; any other tick goes to the preferences. A visit column cannot be moved: it has no move buttons,
   and stands after the saved ones.
3. `ObjectList` takes `visitColumns` and passes the effective visible set to the table, the chooser and `state.columns`.

**Commands.** `npx vitest run src/components/shared/list`; `pnpm pre-pr`.
**Browser.** Open the chooser on `/devices` and `/organizations`: it looks and works as before, with mouse and keyboard, at
phone width too. **Release note.** None.

## W2 — A saved group is never wider than the list

**Goal.** "Save as group" on a page with its own locked filter saves that filter too, or says why it cannot.
**Web, normal. After:** nothing. **Against an old API:** the same request as today, with one rule more in it.

**Must not touch.** `pageFilterFields.ts`, `facts/**`, `DevicesPage.tsx`, the pages that mount the list.

**Tests first.** In `DeviceFilterToolbar.saveAsGroup.test.tsx`, `DeviceGroupMenu.test.tsx` and
`DeviceListView.filterBar.test.tsx`:

| Test | Proves |
|---|---|
| `the rule is the page's filter and the person's` | `combinePresetFilter`, page first |
| `the dialog shows both parts` | nothing hidden is saved |
| `saving is off when the page's filter cannot be a rule, and names it` | `/onedrive` ("has reported"), a fleet finding's members (`fleetFinding.member`), a software title's devices, and a list fixed to a group by scope |
| `saving is off while the address names a group (group=)` | the list is narrower than its filter |
| `saving is off while a search is typed`, `… while the class is Network or Manual`, each naming what to remove | no wider group |
| `class All and Agent do not block`: a group holds agent devices only | no needless block |
| `sort, columns and page size are still listed as not saved` | unchanged |
| `a list without a page filter behaves as before` | the Devices page |

**Steps.**

1. `DeviceFilterToolbar` takes `pageRule` and `deviceClass`. The rule is `combinePresetFilter(pageRule.filter, value)`. New
   reasons for `ruleBlockedReason`, first match wins: page fields in the person's filter; the page's own filter cannot be a
   rule ("This page's own filter '<name>' cannot be saved in a group."); search ("Remove the search text to save this filter as
   a group."); class; the list is still loading.
2. `DeviceListView` builds `pageRule` from `preset`: `filter` only when **every** field in it, at any depth, is in the device
   catalog or is `custom.*`; else null. Do not ask `usesPageFields`: it knows only the fields a page offers, and several pages
   lock a field they do not offer. It is null too when `scopeGroupIds` or the address's `group=` limits the list outside its
   filter. A removable preset counts like any other while it is on.
3. "Save as group" is offered on a page with only its own filter. "New group" keeps starting empty when there is no rule.
4. Remove the search and class entries from `listStateNotSaved.ts`, and the page filter's name from `openGroupDialog` in the
   toolbar; they now block or are saved.
5. The three new sentences in `devices.json`, in eight locales.

**Commands.** `npx vitest run src/components/devices/DeviceFilterToolbar src/components/devices/DeviceGroup
src/components/devices/list src/lib/i18n`; `pnpm pre-pr`.
**Browser.** A site's Devices tab: save as group and read the site in the dialog's rule; open the group and compare the number.
Type a search: the button is off and says why. A partner-wide group's page: the reason names the group.
**Release note.** "Saving a filter as a device group now includes the page's own filter, so the group holds the same devices as
the list. While a search or a device class outside agents is active, saving is off and says what to remove."

## W3 — Device lists offer the facts the server names

**Goal.** Every full device list offers the facts of `GET /devices/query/fields` as columns, filters and sorts, and asks for a
family's data only while it is used. **Web, normal. After:** A0, W0, W1, W2. **Builds against** the answer in "The
contract" (A2); tests mock it. **Against an old API:** see "Upgrade".

**Must not touch.** `components/security/**`, `components/onedrive/**`, `DeviceFilterToolbar.tsx`, `components/shared/list/**`,
`components/filters/**`.

**New files** in `components/devices/facts/`: `index.ts` (the five families), `types.ts`, `useDeviceFacts.ts`,
`factRequest.ts`, `cells.tsx`, and `security.tsx`, `onedrive.tsx`, `time.tsx`, `baseline.tsx`, `cis.tsx`, each with no column yet.

**Tests first.** A test family with two columns stands in for the real ones.

| File | Test | Proves |
|---|---|---|
| `facts/useDeviceFacts.test.ts` | `404, 500, a network error and an odd body all mean no facts`; `one request per signed-in user and page load, shared by lists` | the answer |
| `facts/factRequest.test.ts` | `no projection until a fact is shown, sorted by or filtered by`; `never more projections than the limit, with a reason on the column`; `the page's own include is never duplicated or dropped`; `fields left out of the answer are not offered` | the request |
| `list/DeviceListView.facts.test.tsx` | `show=<family> switches the default columns on and saves nothing`; `a link with a fact the server does not know holds the list and keeps the filter`; `a saved column of an unknown family is kept`; `the list waits for the answer only when the address or the saved columns name a fact`; `class All: fact sorts follow limits.classAllSort` | the list |
| | `a page that passes the same column or field itself wins, and nothing is listed twice` | W5's pages between W4 and W5 |
| | `"Open in Devices" is hidden while the page's filter names a fact the server did not offer` | W6 on an old server |
| | `newOperators are offered only when the server names the family` | an old server refuses them |
| | `a list of static rows, quarantined devices and review lists offer no facts` | only full device lists |
| `list/deviceListExport.test.ts` | `columns above the limit are left out and named` | the existing notice |

**Steps.**

1. `useDeviceFacts()` reads the answer once with `fetchWithAuth` and keeps it in memory for the signed-in user. It is a read, so
   no `runAction`.
2. `factRequest.ts` is pure: visible columns, sort, filter, the page's `include` and `limits` give the `include` to send. A
   family that does not fit under `limits.projections` is offered with the reason "This list already loads the most extra data
   it can."
3. `DeviceListView`: fact columns carry `chooserGroup` and are off by default. They are registered also when the server does not
   name the family, but not available, so a saved choice survives. Fact fields go into `PageFilterFieldsContext` with their
   label from the family's locale file. `sortDisabledReason` stays for class All until `classAllSort` is true. Rows, "all
   matching" and export use the same built query.
4. `pageFilterFields.ts`: an entry can say `inRules: true`. `usesPageFields` skips those, so in N+1 a fact is saved in a group and
   counted by the preview, and in N it is not. W2's test of the page's own filter takes such a fact as a rule field too.
5. `ownFacts` (add it to the `Pick` of `HostedDeviceListProps`): the page's own family is offered without an answer, its projection
   is always included, and the page's columns are the family's. "Open in Devices" also shows for such a page when the
   server names the family; its link carries the filters, `class=agent` and `show=<family>`. On any page the link is hidden while
   the page's own filter names a fact the server did not offer. `newOperators` are left out of the fields until the server
   names the family. If a page passes a column or field that the family has as well, the page's one is used.
6. `cells.tsx`: `Pill`, `NotReported`, `Unknown`, `CountValue`, moved from `security/securityDeviceList.tsx` in W4. Until then
   both exist.
7. `show=` is read with `parseHashGrammar` under the list's hash prefix and stays in the address, so a copied link works.

**Commands.** `npx vitest run src/components/devices/facts src/components/devices/list src/components/devices/DevicesPage
src/components/devices/pageFilter src/lib/i18n src/lib/__tests__/no-`; `pnpm pre-pr`.
**Browser.** With no family filled in, `/devices`, an organization's and a site's Devices tab and a group's page look and load as
before; the network tab shows one read of `/devices/query/fields` and no `include`. **Release note.** None until W4.

## W4 — Security columns; Antivirus and Firewall pages

**Goal.** The security facts are on every device list, and the Antivirus and Firewall pages are prepared openings of it.
**Web, normal. After:** W3. **Builds against** the field table and the answer (A2, A3). **Against an old API:** see "Upgrade".

**Must not touch.** `EncryptionPage.tsx`, `PasswordPolicyPage.tsx`, `components/onedrive/**`, `DeviceListView.tsx`, locale files.

**Tests first.**

| File | Test | Proves |
|---|---|---|
| `facts/security.test.tsx` (new) | `each column shows Not reported, Unknown, its value, and None reported for 0 threats` | §4.2, over all eleven columns |
| | `column ids are the ones people saved`: `antivirusProvider antivirusStatus antivirusRealTime firewallEnabled encryptionMethod encryptionStatus recoveryKeyEscrowed passwordPolicyCompliant localAccounts adminAccounts`, and new `threatsDetected`; `no id is used by another list's column` | saved choices survive |
| | `filter fields equal the shared definitions` | no second list of operators |
| `AntivirusPage.test.tsx`, `FirewallPage.test.tsx` | `an old link gives the same request`, over the links in today's tests; `each Firewall tile opens the list it counts`; `Open in Devices carries filters and show=security`; `without the answer the page still works` | §5.1, upgrade |
| `securityPages.prefs.test.tsx`, `deviceBulkActions.pages.test.tsx` | unchanged and green | actions and saved columns |

**Steps.**

1. Fill `facts/security.tsx`: eleven columns, `defaultColumns` antivirus status, firewall, encryption, password policy.
2. `securityDeviceList.tsx` passes `ownFacts: 'security'`; its cells and `securityFilterField` come from `facts/`, and it keeps
   exporting the names that `EncryptionPage` and `PasswordPolicyPage` import.
3. `antivirusDeviceList.tsx` keeps its quick filters, default columns and default sort; its columns and fields go.
   `FirewallPage` the same.
4. Firewall's tiles Total, Enabled, Disabled, Unknown and Not reported become links with `securityListHref`, as on Antivirus.
   Coverage is a share, not a set of devices, and stays plain.

**Commands.** `npx vitest run src/components/security src/components/devices/facts src/components/devices/list/deviceListExport
src/components/devices/pageFilterFieldLabels`; `pnpm pre-pr`.
**Browser.** `/devices`: choose Firewall and Encryption, filter "Encryption is Unencrypted" and "Firewall is Off", sort, export, tick
two rows, reload, Back. `/security/firewall`: click each tile and compare its number with the list's; "Open in Devices" gives the
same number. Open an old saved link of each page. Repeat at phone width.
**Release note.** "Antivirus, firewall, encryption and password policy facts are now columns and filters on every device list, so
you can combine them. The Firewall tiles open the devices they count."

## W5 — Encryption and Password policy pages

**Goal.** Both pages use the shared security columns and keep their tiles, drawers and recovery keys. **Web, normal.
After:** W4. **Builds against** the field table (A3). **Against an old API:** see "Upgrade".

**Must not touch.** `facts/**`, `securityDeviceList.tsx`, the drawers, the other pages.

**Tests first.** In `EncryptionPage.test.tsx` and `PasswordPolicyPage.test.tsx`: `an old link gives the same request`; `saved columns,
order and sort survive`; `the drawer opens from the same action and recovery keys need their own permission, as before`; `an
account count of 0, Unknown and Not reported look different`; `"is unknown" on an account count is offered only when the server
names the family`; `Open in Devices carries filters and show=security`.

**Steps.** Replace `encryptionColumns`, the password policy columns and both field lists by `ownFacts`. `deviceListExport.pages.test.ts` and
`pageFilterFieldLabels.test.tsx` import what goes: point them at the family, with the same expectations. Keep list ids, default
columns, quick filters, tiles and page actions. Remove what `securityDeviceList.tsx` only exported for these two pages in a
follow-up, not here: W4 owns that file.

**Commands.** `npx vitest run src/components/security src/components/devices/list/deviceListExport
src/components/devices/pageFilterFieldLabels`; `pnpm pre-pr`.
**Browser.** On each page: an old link, each tile, the drawer, a bulk action on two ticked devices, "Open in Devices" with the same
number, reload, Back. **Release note.** "The Encryption and Password policy pages say Unknown and Not reported apart."

## W6 — OneDrive columns and page

**Goal.** The OneDrive facts are on every device list, and `/onedrive` is a prepared opening of it. **Web, normal.
After:** W3. **Builds against** the field table (A4). **Against an old API:** see "Upgrade".

**Must not touch.** `components/security/**`, also its shared page tests; `DeviceListView.tsx`; locale files.

**Tests first.** New `facts/onedrive.test.tsx`: the first three tests of `facts/security.test.tsx`, over the seven columns with
today's ids (`ONEDRIVE_COLUMN_IDS`). In `OneDriveFleetPage.test.tsx`: `an old link gives the same request`; `each tile's number is
the list's total`; `Open in Devices keeps "has reported" and gives the same number`; `a group saved here says that OneDrive has
reported` (with the answer `group: true`); `without the answer the page still works`.

**Steps.**

1. Fill `facts/onedrive.tsx`; all seven columns are the defaults. Cells come from `facts/cells.tsx`, no longer from
   `security/securityDeviceList`.
2. The page passes `ownFacts: 'onedrive'`. Its device column, which opens the OneDrive tab, stays the page's own.
3. Remove `openInDevicesFilter: null`: "has reported" is now a filter that `/devices` can take.
4. `onedriveColumns` and `onedriveFilterFields` stay exported as thin readers of the family, because tests that W4 owns call
   them. They stay green without an edit.

**Commands.** `npx vitest run src/components/onedrive src/components/devices/facts src/components/security/deviceBulkActions
src/components/devices/list/deviceListExport`; `pnpm pre-pr`.
**Browser.** `/onedrive`: tiles, an old link, "Open in Devices"; then on `/devices` "Library drift is more than 0" and "Firewall is
Off" together. **Release note.** "OneDrive sign-in, folder backup and library facts are now columns and filters on every device
list."

## W7 — Facts in the group rule builder

**Goal.** From the release that opens groups, the group form offers the facts and shows their names in a rule. Until then
nothing changes. **Web, normal. After:** W3. **Builds against** `group` in the answer (A2, turned on by A6).
**Against an old API:** no fact is offered.

**Must not touch.** `FilterBuilder.tsx`, `facts/**`, `filterFields.ts`. The pickers for scripts and
deployments keep the plain catalog: these facts cannot decide where something runs.

**Tests first.** `filters/useDeviceFilterFields.test.ts`: `offers a family only when the server says group`; `offers only the group
operators`; `a stored rule keeps its field's name while groups are closed, and a new
group is not offered that field`. `lib/executionRefusedFields.test.ts`: `every fact is
refused for execution`; the parity test compares the quoted names plus `DEVICE_FACT_KEYS` on both sides.

**Steps.** `useDeviceFilterFields` adds the facts of families with `group: true`, with labels from the family's locale file. It takes
`alsoName`, a rule: the facts that this rule already holds are added too, whatever the server says, so a stored rule keeps its
names. The groups page passes the rules of its cards, the form the rule it edits; a new group's form passes none.
`EXECUTION_REFUSED_FIELDS` adds `DEVICE_FACT_KEYS`, so a picker disables such a group and says why; a reviewed group still works.

**Commands.** `npx vitest run src/components/filters src/lib/executionRefusedFields src/components/devices/DeviceGroup`; `pnpm
pre-pr`. **Browser.** New group and Edit group show the same fields as before. With a mocked answer `group: true`: build situation 1
as a rule and read it on the group's card. **Release note.** None until A6.

## D1 — Docs of the lists and pages

**Goal.** The docs say where to find the facts and what the three answers mean. **Docs, normal. After:** A2 to A5, W4 to W6.

**Steps.** `devices.mdx`: a section "Security and OneDrive columns" with the column groups, the three answers and the example of
situation 1. `security.mdx` and `onedrive-helper.mdx`: the pages open the same list; "Open in Devices". `docs/agents/ui-coherence.md`
§7: the row of rule 7 names the facts and this plan. Write the release notes of W2, W4, W5, W6, A3 and A4 into
`next-release-draft.md`, under Upgrade: "Facts in device groups open in the next release." Rebuild `docsIndex.json` with
`scripts/build-docs-index.ts`.

**Tests.** The docs build and the docs index check in `pnpm pre-pr`. **Browser.** Follow the page's own steps once.
**Must not touch.** `device-groups.mdx` (A6) and any code.

## A6 — Open groups and the wide limits (release N+1)

**Goal.** A person can save these facts in a device group, load more families at once and sort them under class All.
**API, high. After:** every wave above and the tag of release N. Not earlier: a server of release N-1 cannot evaluate such a
rule and does not announce changes.

**Must not touch.** Any other source file. If more than `open.ts` must change, stop and report.

**Tests first.**

| File | Test | Proves |
|---|---|---|
| `services/requestRule.test.ts` | the "while groups are closed" cases now expect acceptance; `refuses a list-only family always` stays | opening opens nothing else |
| `routes/devices/queryFields.test.ts` | `answers group and the wide limits` | the web opens |
| Integration `deviceFactGroups.integration.test.ts` (new) | `situation 1 saved as a group holds the list's devices`; `a changed report moves a device in and out`; `"no report within the last 7 days" follows the clock`; `an organization's and a partner-wide group hold only their own devices` | the promise |
| | `a script, deployment, automation or patch run on such a group is refused; a reviewed group is taken` | these facts never decide where something runs |
| | saving and reading such a group for each caller of the "Rigor" table, and through the assistant's `manage_groups` with a key | scope |

**Steps.** Turn both constants to `true`. Update `device-groups.mdx`: which facts, "within the last", and why such a group must be
reviewed before something runs on it. Release note and docs index.

**Commands.** `npx vitest run src/services/requestRule src/routes/devices/query src/services/deviceGroup`; integration `deviceFact`,
`securityFactReevaluation`, `deviceGroupSavePath`, `groupMembership.parity`, `partnerDeviceGroupEvaluation`; `pnpm pre-pr`.
**Browser.** On `/devices` with class All: show Firewall, sort by it. Filter situation 1, save it as a group, open it: the same
number. Change one device's report, wait for the evaluation, reload. Try to run a script on the group and read the reason.
**Release note.** "Device groups can use antivirus, firewall, encryption, password policy and OneDrive facts. Such a group can be
used for scripts and deployments only after a review. Do not skip the previous release while servers of both versions run."

---

## Later stages

Each gets a plan of its own after version 1.0. The spec's §5.2, §5.3 and §8 hold the details.

**Stage 2: Admin audit and Device time.** *What:* both pages move to the shared list; admin issues, account names and the time
facts become columns and filters; `searchAlso` starts to work; every view of device time reads the stored state. *Files:* one
migration on `security_status` (four columns) with its export policy entries, `services/securityFacts/`, the security and time
fact files, `services/timeSync/**`, `routes/timeStatus.ts`, `AdminAuditPage.tsx`, `components/devices/time/**`. *Waits for:* all of
stage 1. Its API parts ship one release before its pages, with the one last pass between them.

**Stage 3: baseline drift and CIS score.** *What:* "Drifting", "Could not be verified" and the lowest CIS score per device as
columns and filters, tiles that open their list, and a drawer with the evidence. *Files:* two migrations (one index per result
table; three columns on `audit_baseline_results`) with their export policy entries, `auditBaselineService.ts`,
`services/cisScore.ts`, both routes, the AI tools and the posture report, the baseline and CIS fact files,
`components/auditBaselines/**`, `components/cisHardening/**`. *Waits for:* stage 1, above all the permission per family of A2;
baseline facts need `audit:read` and stay out of saved groups. The CIS parts also wait for stage 2's change to
`routes/agents/helpers.ts`.
