---
tracking_issue: LanternOps/breeze#15677
---

---
title: Open threats in one place, implementation plan
status: ready to build
date: 2026-12-28
spec: docs/superpowers/specs/2026-12-28-open-threats-in-one-place-design.md
issues: "#14971"
---

# Open Threats in One Place: Implementation Plan

> **For the worker of one wave:** read "Rules for every wave", "The contract" and your own wave. Read the spec sections your wave names.
> You need no other wave. Steps use checkboxes (`- [ ]`).

**Goal:** One list, `/security/threats`, shows the open threats of Breeze scans, SentinelOne, Huntress, Bitdefender GravityZone and Emsisoft,
with one set of states and the actions each source really has. The other places that list threats go away or link to it.

**Architecture:** One new read, `GET /security/findings`, joins the four existing tables in SQL. One visibility rule in `services/securityFindings/` serves the list,
one finding, the counts and "create incident". The web builds one `FindingList` on the shared `ObjectList` and mounts it on the new page and on the device record.
No new table, no new column, no data migration.

**Spec:** approved by the owner on 2026-12-28. § numbers below refer to it. The wave table here replaces the part table in spec §6: same work, cut so that more of it runs at the same time.

**Written against:** `origin/main` at `76a09809d9`. File and function names below were read there. Line numbers are left out on purpose: search for the name.
"New" marks a file that does not exist yet.

**Paths:** in wave sections, `web/` is `apps/web/src/`, `api/` is `apps/api/src/`, `threats/` is `apps/web/src/components/security/threats/` (new folder).

## Waves

One wave is one pull request. Sizes are estimates of added and edited lines with tests and locales; files deleted whole are not counted.

| Wave | What | Files it owns (short) | After | Size | Area | Rigor |
|---|---|---|---|---|---|---|
| **W01** | Contract: states, row, answer, request | `packages/shared`: `types/securityFindings.ts`, `validators/securityFindings.ts`, both `index.ts` | none | 400 | shared | normal |
| **W02** | Locale files and their register | 9 new `locales/*/<name>.json`, `translationCoverage.test.ts` | none | 450 | web | normal |
| **W03** | Shared list: switch for "select all matching" | `shared/list/ObjectList.tsx` and its test | none | 100 | web | normal |
| **W04** | Rule: what a caller sees, active connections | `securityFindings/rule.ts`, `connections.ts`, `securityIntegrationDisconnect.ts`, `edrProviders/readScope.ts`, `incidents.helpers.ts` | W01 | 750 | API | **high** |
| **W05a** | The union, its filters and counts | `securityFindings/query.ts` | W04, P0 | 650 | API | **high** |
| **W05b** | Rows, actions, route | `routes/security/{findings,index}.ts`, `securityFindings/{rows,actions}.ts`, `mcpCoverage.ts` | W05a | 700 | API | **high** |
| **W06** | One finding, and what was looked at | `securityFindings/{detail,sources}.ts`, `routes/security/findings.ts` | W05b | 600 | API | **high** |
| **W07** | Incident from a finding | `routes/incidents.ts`, `incidents.validation.ts`, `securityFindings/incidentLink.ts` | W04 | 400 | API | **high** |
| **W08** | Dashboard number and score | `routes/security/{dashboard,scoreAnswers,helpers}.ts`, `aiToolsSecurityCompliance.ts` | W05a | 500 | API | **high** |
| **W09a** | List groundwork and the empty places | `threats/`: filters, labels, links, `offeredActions`, test kit, five placeholders; `threatFilters.json` | W01, W02 | 750 | web | normal |
| **W09b** | Reading the list | `threats/findingsSource.ts` | W09a | 250 | web | normal |
| **W10** | Old addresses | `threats/oldThreatLinks.ts` | W09a | 400 | web | normal |
| **W11** | Sending actions | `threats/sendFindingActions.ts`, `lib/edr.ts`, `no-silent-mutations.test.ts` | W09a | 450 | web | **high** |
| **W12** | Action menu, bulk bar, question, result | `threats/findingActions.tsx`, `ThreatActionDialog.tsx`, `threatActions.json` | W09a | 600 | web | **high** |
| **W13** | Incident action and link back | `threats/incidentAction.tsx`, `usePromotion.tsx`, `lib/incidents.ts`, `incidentRecord.ts`, `IncidentDetailPage.tsx`, `threatIncident.json` | W09a | 550 | web | normal |
| **W14** | Drawer | `threats/FindingDrawer.tsx`, `ThreatDetail.tsx`, `ThreatRulePanel.tsx`, `threatDrawer.json` | W09a | 600 | web | normal |
| **W15a** | Source notes and empty text | `threats/FindingSourceNotes.tsx`, `threatSources.json` | W09a | 400 | web | normal |
| **W15b** | The list and the page component | `threats/{FindingList,ThreatsPage,findingColumns}.tsx`, `threats.json` | W03, W09b, W15a | 700 | web | normal |
| **W16** | Provider numbers on the overview | `EdrSummaryPanel.tsx`, `EdrProviderStrip.tsx`, `edrOverview.json` | W02 | 450 | web | normal |
| **W17** | Switch on: address, navigation | `pages/security/{threats,vulnerabilities}.astro`, `Sidebar.tsx`, palette files, `{common,pages}.json` | W06, W07, W10 to W14, W15b | 300 | web | normal |
| **W18** | Dashboard card | `dashboard/{dashboardLinks,types}.ts`, `SecurityPostureCard.tsx` | W08, W17 | 300 | web | normal |
| **W19** | EDR page becomes a redirect | `pages/security/edr.astro`, `EdrRedirect.tsx`, `EdrSummaryPanel.tsx`, `Sidebar.tsx`, `paletteIndex.ts`, `docsMapping.ts` | W16, W17 | 350 | web | normal |
| **W20** | IOC Scans without the Threats tab | `SecurityScansPage.tsx`, `FleetScans.tsx`, two address suites | W17 | 350 | web | normal |
| **W21** | Security Response: incidents only | `IncidentsPage.tsx`, `incidentsPage.json` | W17 | 350 | web | normal |
| **W22** | Device record: one threat list | `DeviceSecurityTab.tsx`, `DeviceEdrPanel.tsx`, `DeviceEdrGenericSection.tsx`, `threats/DeviceThreats.tsx`, `deviceThreats.json` | W17 | 650 | web | **high** |
| **W23** | Remove what nobody mounts | deletions, `components/security/index.ts`, guards and shared suites, `security.json` | W18 to W22 | 450 | web | normal |
| **W24** | Documentation | `apps/docs`, `docsIndex.json`, `docs/agents/ui-coherence.md` | W17 to W22 | 350 | docs | normal |

**P0** is not a wave of this plan: the separate pull request that corrects `s1_threats.status` in the SentinelOne sync (spec §6, last paragraph). W05a checks its result.

### What can run at the same time

| Step | Waves | Condition |
|---|---|---|
| 1 | W01, W02, W03 | none: **these three start at once** |
| 2 | W04, W09a, W16 | W04 needs W01; W09a needs W01 and W02; W16 needs W02 |
| 3 | W05a, W07 (after W04); W09b, W10, W11, W12, W13, W14, W15a (after W09a) | nine waves side by side |
| 4 | W05b, W08 (after W05a); W15b (after W03, W09b, W15a) | |
| 5 | W06 | W05b |
| 6 | W17 alone | the switch |
| 7 | W18, W19, W20, W21, W22 | W17 |
| 8 | W23, W24 | step 7 |

No two waves of one step own the same file. A file that two waves own (`findings.ts`, `EdrSummaryPanel.tsx`, `Sidebar.tsx`, `paletteIndex.ts`, `no-silent-mutations.test.ts`,
`paletteSearch.test.ts`) is in different steps, or its second owner waits for the first in the table.

### Releases

- W01 to W16 can be in any release: W04 to W08 only add to the API, W09a to W15b are mounted nowhere, W16 stands on its own.
- **W17 to W22 go into one release**, and that release, or an earlier one, contains W04 to W08. Do not merge W17 before W06 and W07 are on `main`.
- W23 and W24 may follow in the same release or the next one.
- The plan can stop after step 5. By then only the provider numbers on the Security overview (W16) and the source line on an incident (W13) are visible.

## Rules for every wave

- [ ] Work on a branch of your own from `origin/main`. Search for every name again before you edit: `main` moves.
- [ ] **Only touch the files your wave owns.** If you need another file, stop and say so in the pull request instead of editing it.
- [ ] **Test first.** Write the named test, see it fail for the right reason, then build.
- [ ] Stay under about 800 changed lines. If you go over, say why.
- [ ] No table, column, policy or data migration (spec §4.1). If a wave seems to need one, stop and report. W05a says what to do about an index.
- [ ] The pull request describes the behaviour you add. This repository is public: no customer names, hosts or timings of real systems.
- [ ] Do not edit `docs/release-notes/next-release-draft.md` or `CHANGELOG.md`. Put the release note draft of your wave into the pull request body.
- [ ] Before the last push: `pnpm pre-pr`.

**API waves** also:

- [ ] Read `docs/agents/tenancy-rls.md`. Run inside the request's database context; never a bare pool. No new partner-axis read beside the one in `securityIntegrationDisconnect.ts`.
- [ ] Run several reads one after the other. `withDbTransaction` never starts beside siblings in a `Promise.all`; a caught query is wrapped in `withDbTransaction` with the catch outside.
- [ ] Integration suites: `pnpm test-stack up`, then `cd apps/api && npx vitest run --config vitest.integration.config.ts <file>`, then `pnpm test-stack down`.
- [ ] Unit suites: `cd apps/api && npx vitest run <path>`. Never `pnpm --filter … test -- --run`.
- [ ] All contract suites: `cd apps/api && npx vitest run contract` and `npx vitest run src/__tests__/mcp-coverage.test.ts`.

**Web waves** also:

- [ ] Read `docs/agents/ui-coherence.md` (all of it) and `apps/web/DESIGN.md`. The pull request carries the statement of `ui-coherence.md` §6, with zero hand-written tables, overlays, tab strips, search boxes and formatters.
- [ ] A list is `ObjectList` with `FilterBar`; a device in a row is `DeviceCell`. **No hand-drawn device table** (`no-new-device-tables.test.ts`).
- [ ] Every POST goes through `runAction`; a 401 is left to the sign-in redirect; an `ActionError` is not told twice.
- [ ] State of the page lives in `window.location.hash`. The first render must not read the hash (server render).
- [ ] New text is in **all 8 locales** (`de-DE en es-419 fr-CA fr-FR it-IT pt-BR tr-TR`), in the locale file your wave owns. Product names (SentinelOne, Huntress) are constants in code, not text. A dynamic key carries the `/* i18n-dynamic */` marker.
- [ ] Each part shows its five states: loading, empty, no match, no access, failed. "No access" never reads as "nothing found".
- [ ] New interactive elements have a `data-testid`.
- [ ] A link whose target may be on the same page ("Show them", "Show all states", a link to an open finding) is `shared/HashLink.tsx`. `no-bare-hash-anchor.test.ts` checks this; do not add to its allowlist.
- [ ] `oldThreatLinks.ts`, `findingLinks.ts` and `findingFilters.ts` import nothing that reaches `stores/auth`: the redirect of W19 uses them. Import single files, not the `shared/list` barrel.
- [ ] Tests: `cd apps/web && npx vitest run <path>`, then `npx vitest run src/lib/__tests__ src/lib/i18n`.

No setting is added, moved or read, so `docs/agents/settings.md` asks for nothing. A wave that thinks it needs a setting stops.

**The cases of a high wave.** "Cases C1 to C8" below means one test each, on real Postgres for the API:

| Case | Caller | Expected |
|---|---|---|
| **C1** | names another organization | list: 403. One finding or an incident: "not found" |
| **C2** | partner user with some organizations | rows, totals and counts of those only |
| **C3** | organization user limited to some sites | findings of devices in those sites only; none without a device; a detached framework finding by its last site |
| **C4** | limited to sites, with no site assigned | an empty list and zero counts, never everything |
| **C5** | without the permission the route asks for | 403, and nothing is read or written |
| **C6** | a request with only an API key | 401: `/security` and `/incidents` take a signed-in user |
| **C7** | limited to named devices | findings linked to those devices only |
| **C8** | system caller that names no organization and no partner | 400; with one named, that one only |

---

## The contract

W01 puts this into `packages/shared`. API and web waves build against it, so a web wave can be written before its API wave is merged. Names are fixed here.

```ts
// packages/shared/src/types/securityFindings.ts
export const FINDING_KINDS = ['breeze', 's1', 'huntress', 'edr'] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];

/** Worst first. 'unknown' sorts with 'medium'. */
export const FINDING_SEVERITIES = ['critical', 'high', 'medium', 'low', 'info', 'unknown'] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];
export const FINDING_SEVERITY_RANK: Record<FindingSeverity, number>; // critical 1, high 2, medium 3, unknown 3, low 4, info 5

export const FINDING_STATES = ['open', 'in_progress', 'contained', 'closed'] as const;
export type FindingState = (typeof FINDING_STATES)[number];
export const DEFAULT_FINDING_STATES = ['open', 'in_progress'] as const;

/** Every stored word of a kind except the words of 'open'; a word that is not here is open. */
export const FINDING_STATUS_TO_STATE: Record<FindingKind, Readonly<Record<string, Exclude<FindingState, 'open'>>>>;
export function findingStateOf(kind: FindingKind, status: string): FindingState;

/** `<kind>:<id>` with the row's own id. */
export type FindingKey = `${FindingKind}:${string}`;
export function findingKey(kind: FindingKind, id: string): FindingKey;
export function parseFindingKey(value: string): { kind: FindingKind; id: string } | null;

/** incidents.source_type of a kind (spec §4.5). */
export const FINDING_INCIDENT_SOURCE_TYPE = {
  breeze: 'security_threat', s1: 's1_threat', huntress: 'huntress_incident', edr: 'edr_detection',
} as const;

export const FINDING_ACTIONS = ['quarantine', 'remove', 'restore', 'kill', 'rollback', 'create_incident'] as const;
export type FindingActionName = (typeof FINDING_ACTIONS)[number];
/** Why an action the source has cannot run on this row now. */
export const FINDING_ACTION_BLOCKS = ['disconnected', 'already_contained', 'closed', 'no_device', 'agent_too_old', 'file_location_unknown', 'has_incident', 'wrong_state'] as const;
export interface FindingAction { name: FindingActionName; blocked?: (typeof FINDING_ACTION_BLOCKS)[number] }

/** 'breeze' | 'sentinelone' | 'huntress' | an EDR_PROVIDER_KEYS value. */
export type FindingSource = string;

export interface FindingRow {
  key: FindingKey; kind: FindingKind; id: string; source: FindingSource;
  title: string; category: string | null; severity: FindingSeverity;
  state: FindingState; status: string;          // the stored word: a restored Breeze threat has 'allowed'
  orgId: string; orgName: string;
  device: { id: string; hostname: string; displayName: string | null; siteId: string | null; siteName: string | null } | null;
  filePath: string | null; processName: string | null;
  foundAt: string; closedAt: string | null;
  incident: { id: string } | null; hasIncident: boolean; // id only with alerts:read
  incidentRef: string;                          // what incidents.source_ref holds for this finding (spec §4.5)
  vendorLink: string | null;                    // https only
  disconnected: boolean;
  actions: FindingAction[];
}

export interface FindingSourceNote {
  source: FindingSource;
  /** null, here and in the next three: the caller may not see it. */
  connected: boolean | null; lastSyncAt: string | null; stale: boolean | null; partial: boolean | null;
  hiddenDisconnected: number;                   // findings left out because the source is disconnected
}

export interface FindingListAnswer {
  data: FindingRow[];
  pagination: { page: number; limit: number; total: number };
  counts: { state: Record<FindingState, number>; severity: Record<FindingSeverity, number>; withoutIncident: number };
  sources: FindingSourceNote[];                 // [] until W06; an empty list means "not known", never "all fine"
  siteLimited: boolean;                         // true: findings without a device are not shown
}

export interface FindingDetail extends FindingRow {
  description: string | null; recommendation: string | null;
  mitre: string[]; lastActionError: string | null;
}
export interface FindingDetailAnswer { data: FindingDetail }

/** GET /incidents/:id, field `finding`. */
export interface IncidentFindingLink { key: FindingKey; title: string }
```

**Request.** `packages/shared/src/validators/securityFindings.ts` exports `findingListQuerySchema` and `findingScopeQuerySchema`. Lists are comma-separated.

| Parameter | Value | Without it |
|---|---|---|
| `state` | list of states | `open,in_progress`, unless `status` is given |
| `status` | list of stored words (`removed`, `allowed`) | no limit |
| `severity`, `source` | lists | all |
| `orgId`, `siteId`, `deviceId` | id | all the caller sees |
| `partnerId` | id, taken from a system caller only | – |
| `category`, `search` | text, `search` 2 to 200 characters | – |
| `from`, `to` | date and time with offset | – |
| `hasIncident`, `disconnected` | `true` or `false` | both; `false` |
| `sort`, `dir` | `severity` or `detectedAt`; `asc` or `desc` | `severity`, `desc` |
| `page`, `limit` | from 1; 10, 25, 50, 100 or 200 | 1; 50 |

`sort=severity&dir=desc` is worst first. The counts use every filter except the one they count. `total` uses every filter.

**Answers other than 200.** 400 for a request the schema refuses; 403 for an organization out of reach; for one finding 404 with `{ "error": "Finding not found", "notFound": "finding" }`.
A 404 **without** `notFound` means the server does not have the route yet. The web tells the two apart by that field.

**Text for a server without the route:** "This server does not have the combined threat list yet. Try again after the update."

---

## W01. Contract

**Goal:** Give API and web one definition of states, rows, answers and requests. **Rigor:** normal. **After:** none. **Spec:** §4.1, §4.4, §4.5.

**Creates:** `packages/shared/src/types/securityFindings.ts`, `securityFindings.test.ts`; `packages/shared/src/validators/securityFindings.ts`, `securityFindings.test.ts`.
**Changes:** `packages/shared/src/types/index.ts`, `packages/shared/src/validators/index.ts` (one export line each).
**Does not touch:** `apps/`, `types/edr*`, the feed's schema.

**Tests first**
- `every stored word maps to one state`: a table of all words in spec §4.4, one line per word and kind.
- `an unknown word is open`: for each kind, also with other upper and lower case.
- `a key survives the round trip`; `a key with an unknown kind or no id is null`.
- `the severity rank puts unknown beside medium`.
- `the request fills in the defaults`; `a status alone does not add states`; `limit 30 and page 0 are refused`; `a one-letter search is refused`; `lists refuse a word that is not in them`.

**Steps**
- [ ] Write the tests, see them fail.
- [ ] Write the types and constants exactly as in "The contract"; read the stored words from `api/db/schema` and the syncs, and compare them with spec §4.4.
- [ ] Write the schemas; reuse `LIST_PAGE_SIZES` from `validators/listPreferences.ts` for `limit`.
- [ ] Export both files.

**Run:** `cd packages/shared && npx vitest run securityFindings`, then `pnpm --filter @breeze/shared build`.
**Browser:** nothing to see.
**Release note:** none.

## W02. Locale files and their register

**Goal:** Create the nine locale files that later waves fill, so that no two of them edit the same file. **Rigor:** normal. **After:** none.

Why: `web/lib/i18n/translationCoverage.test.ts` lists every locale file by name for every language and fails when one is missing. Without this wave each web wave would edit it.

**Creates**, in each of the 8 locale folders of `web/locales/`: `threats.json`, `threatSources.json`, `threatFilters.json`, `threatActions.json`, `threatIncident.json`, `threatDrawer.json`, `edrOverview.json`, `incidentsPage.json`, `deviceThreats.json`.
**Changes:** `web/lib/i18n/translationCoverage.test.ts` (`namespaceDuplicateBaselines`).
**Does not touch:** any other locale file.

**First keys** (each file has at least one, because an empty file does not count as a namespace): `threats.title` "Threats"; `threatSources.lookedAt` "Sources"; `threatFilters.states.{open,in_progress,contained,closed}`; `threatActions.quarantine` "Quarantine";
`threatIncident.create` "Create incident"; `threatDrawer.details` "Details"; `edrOverview.title` "Provider status"; `incidentsPage.openThreats` "Open threats"; `deviceThreats.title` "Threats on this device".

**Tests first**
- The existing test `does not exceed reviewed namespace duplicate baselines` fails for all 7 languages as soon as the English files exist. That is the red test.

**Steps**
- [ ] Add the English files, see the test fail.
- [ ] Add the translations. Take the words the product already uses (`security.json`, `common.json`) for Quarantine, Incident and Threat.
- [ ] Add the nine names to each language's baseline with the number **6** and the comment "first ceiling; W23 lowers it to the real count". Six leaves room for words that are the same in both languages, such as "Source" in French.

**Run:** `cd apps/web && npx vitest run src/lib/i18n`.
**Browser:** nothing to see.
**Release note:** none.

## W03. Shared list: switch for "select all matching"

**Goal:** Let a list say that its actions work on ticked rows only. **Rigor:** normal. **After:** none. **Spec:** §4.5.

**Changes:** `web/components/shared/list/ObjectList.tsx`, `ObjectList.test.tsx`.
**Does not touch:** `types.ts`, `BulkBar.tsx`, `useListSelection.ts`, any list that uses the component.

**Interface:** a new prop of `ObjectList`, `allMatching?: boolean`, with a comment. Absent means true, so every other list stays as it is. `false` makes `offerMatching` false; ticks still stay over pages.

**Tests first**
- `with allMatching={false} a fully ticked page offers no "select all matching"`.
- `without the prop the offer is still there` (guards the other lists).
- `with allMatching={false} ticks stay when the page changes`.

**Steps**
- [ ] Tests, red.
- [ ] Add the prop and the condition in `offerMatching`.

**Run:** `cd apps/web && npx vitest run src/components/shared/list/ObjectList.test.tsx`.
**Browser:** the Devices page with more than one page of rows: tick a full page, "select all matching" is still offered.
**Release note:** none.

## W04. Rule: what a caller sees

**Goal:** Write the one rule that decides which findings a caller sees, and find the active connections. **Rigor: high** (organization and site limits). **After:** W01. **Spec:** §4.2, §4.3.

**Creates:** `api/services/securityFindings/rule.ts`, `connections.ts`; `api/__tests__/integration/securityFindings.fixtures.ts`, `securityFindingsRule.integration.test.ts`; `api/services/securityFindings/rule.test.ts`.
**Changes:** `api/services/securityIntegrationDisconnect.ts` and its unit test (framework connections); only to export a piece the rule reuses: `api/services/edrProviders/readScope.ts`, `api/routes/incidents.helpers.ts`.
**Does not touch:** `api/routes/security/**`, `api/routes/incidents.ts`. The answers of existing routes stay the same.

**Interface for W05a to W08**

```ts
// rule.ts
export type FindingScopeInput = { orgId?: string; partnerId?: string; siteId?: string; deviceId?: string };
export type FindingScope = { auth: AuthContext; input: FindingScopeInput; siteLimited: boolean };
export function resolveFindingScope(auth: AuthContext, input: FindingScopeInput):
  | { ok: true; scope: FindingScope } | { ok: false; status: 400 | 403; error: string };
/** FROM and WHERE of one kind: the table, its device join, and every condition of spec §4.2. */
export function visibleFindings(kind: FindingKind, scope: FindingScope): { from: SQL; where: SQL };
/** The one finding, or null when the rule hides it. `ref` is the row's id or the incident reference of spec §4.5. */
export function findVisibleFinding(scope: FindingScope, kind: FindingKind, ref: { id: string } | { incidentRef: string }):
  Promise<{ id: string; orgId: string; title: string; deviceId: string | null; connectionId: string | null } | null>;
/** The column or expression that incidents.source_ref is compared with. */
export function incidentRefSql(kind: FindingKind): SQL;

// connections.ts
export type ActiveConnections = Record<'s1' | 'huntress' | 'edr', ReadonlySet<string>>;
export function activeConnections(scope: FindingScope): Promise<ActiveConnections>;
```

**Tests first.** The fixture holds two partners, three organizations, two sites each, and per source: a linked finding, one without a device, one on a device out of service, one of a disconnected connection, and for the framework a detached one and an old copy.
- `each cell of the table in spec §4.2`: one case per source and line, for `visibleFindings` and for `findVisibleFinding`.
- **Cases C1, C2, C3, C4, C7, C8.** C5 and C6 belong to a route: W05b.
- `an organization caller gets the same active connections as a partner caller`, for all three kinds of connection.
- `only ids from the caller's own findings are looked up`: the lookup is called with exactly those.
- `a failed lookup rejects`; it is never read as active or as none.
- `a finding is found by its incident reference`, for each kind; our own ids in any letter case.
- Unit: `activeIntegrationIdsByVendor` answers for `edr` too, and keeps one lookup for one request.

**Steps**
- [ ] Fixture and red tests.
- [ ] `resolveFindingScope` with `auth.canAccessOrg` and `auth.orgCondition`; `siteLimited` from `siteAllowlistOf`. A `partnerId` from anyone but a system caller is refused with 400.
- [ ] `visibleFindings` with `siteScopeCondition` and `deviceScopeCondition` from `services/aiToolsSiteScope.ts`. The device join asks for the same `org_id`; otherwise the finding counts as one without a device.
- [ ] Add `edr` to the vendors of `activeIntegrationIdsByVendor`; the read of `edr_connections` goes in the existing partner-axis read. Its memo lives for one request and needs no clearing for framework connections.
- [ ] `activeConnections`: collect the distinct connection ids under the rule, then look them up.

**Run:** the integration file above, `npx vitest run src/services/securityIntegrationDisconnect`, `npx vitest run src/services/edrProviders/readScope.test.ts src/routes/incidents`, the integration suites `incidents-feed` and `securityIntegrationDisconnect`, the contract suites.
**Browser:** nothing to see.
**Release note:** none.

## W05a. The union, its filters and counts

**Goal:** One query gives the keys of a sorted page over all four tables, the total and the counts. **Rigor: high.** **After:** W04 and P0. **Spec:** §4.1, §4.3, §4.4.

**Creates:** `api/services/securityFindings/query.ts`; `api/__tests__/integration/securityFindingsQuery.integration.test.ts`.
**Does not touch:** `rule.ts`, `connections.ts`, the W04 fixture (add rows in your own test file), any route.

**Interface for W05b and W08**

```ts
export type FindingFilter = Omit<FindingListQuery, 'page' | 'limit' | 'sort' | 'dir' | 'orgId' | 'partnerId' | 'siteId' | 'deviceId'>;
export function pageOfFindings(scope: FindingScope, filter: FindingFilter, page: { sort: 'severity' | 'detectedAt'; dir: 'asc' | 'desc'; page: number; limit: number }, active: ActiveConnections):
  Promise<{ keys: FindingKey[]; total: number; counts: FindingListAnswer['counts'] }>;
export function countFindings(scope: FindingScope, filter: FindingFilter, active: ActiveConnections): Promise<number>;
```

**Tests first**
- **Cases C1 to C4, C7, C8**, each for keys, `total` and `counts` (C1 and C8 are refused by `resolveFindingScope` before the query).
- `disconnected findings are gone before paging`: full pages and the right total; with `disconnected=true` they are there.
- `three pages with equal dates show each finding once`, for both sorts and both directions.
- `each filter alone`; `status=removed` does not return `allowed` ones, and the other way round.
- `state and status are taken together with AND when both are given`; `without both, open and in progress`.
- `a stored word nobody knows is open`, for each source.
- `counts leave out their own filter only`; `counts.state.open + in_progress` equals `total` of the default view.
- `a search with % or _ finds that character`.
- `limit 10 and 200`.

**Steps**
- [ ] Check P0: read `api/jobs/s1Sync.ts` on `main`. Not mitigated gives `active`, pending gives `in_progress`, failed gives `active`, only a finished quarantine gives `quarantined`, and old threats are read again once. **If not, stop and report.** Do not change the sync here.
- [ ] Red tests.
- [ ] One narrow `UNION ALL` of key, severity rank and found date, every condition inside each branch, then sort with `kind` and `id` last, `LIMIT`, `OFFSET`. Build the state conditions from `FINDING_STATUS_TO_STATE`.
- [ ] Plain counts per source with the same conditions.
- [ ] **Measure** with 100,000 findings in a local database, as the unprivileged role: open view, both sorts in both directions, page 500, a search. Put the plans into the pull request. If one reads a whole table for the open view, **say so and propose the index**. An index is a pull request of its own under `apps/api/migrations/README.md`: named after the newest file, safe to run twice, no `BEGIN` or `COMMIT`.

**Run:** the integration file, the one of W04, the contract suites.
**Browser:** nothing to see.
**Release note:** none.

## W05b. Rows, actions, route

**Goal:** `GET /security/findings` answers the page with everything a row needs, including what can be done with it. **Rigor: high.** **After:** W05a. **Spec:** §4.1, §4.5.

**Creates:** `api/routes/security/findings.ts`, `findings.test.ts`; `api/services/securityFindings/rows.ts`, `actions.ts`, `actions.test.ts`; `api/__tests__/integration/securityFindingsList.integration.test.ts`.
**Changes:** `api/routes/security/index.ts` (mount), `api/services/mcpCoverage.ts` (one entry `'security/findings.ts'`: `tool_in_later_wave`, with a note that names #14971).
**Does not touch:** `query.ts`, `rule.ts`, `connections.ts`, the existing threat routes.

**Interface for W06:** `loadFindingRows(scope: FindingScope, keys: FindingKey[], opts: { active: ActiveConnections; canReadIncidents: boolean }): Promise<FindingRow[]>`.

**Gates of the route:** `requireScope('organization', 'partner', 'system')`, `requirePermission('devices', 'read')`, `zValidator('query', findingListQuerySchema)`, like its neighbours. `incident.id` is filled only for a caller with `alerts:read`; `hasIncident` always.

**Tests first**
- **Cases C1 to C8** through the route.
- `the rows are in the order of the keys`; `a row has its device, organization, site and incident`.
- `incidentRef holds the id of spec §4.5`, for each kind; `an incident of another type or organization with the same reference does not count`.
- `actions of each source and state`: a table with every cell of spec §4.5, with the reason when it is blocked.
- `each refusal of planThreatAction has a block reason`: `THREAT_NOT_ACTIVE` is `already_contained`, `closed` or `wrong_state` by its state; `THREAT_NOT_QUARANTINED` is `wrong_state`; `RESTORE_AGENT_UPDATE_REQUIRED` is `agent_too_old`; `QUARANTINED_FILE_LOCATION_UNKNOWN` is `file_location_unknown`.
- `without alerts:read there is hasIncident and no id`.
- `a failed connection lookup answers an error, not a list`.

**Steps**
- [ ] Red tests.
- [ ] `rows.ts`: read titles, devices, organizations and incidents for the keys, restore the order. Fill `incidentRef` from `incidentRefSql`. The incident join uses organization, type and reference together.
- [ ] `actions.ts`: Breeze from `planThreatAction` (`services/threatActions.ts`), SentinelOne from state and connection, Huntress none, framework from its adapter's `capabilities`. `create_incident` for all; blocked with `has_incident` when there is one.
- [ ] The route: scope, active connections, `pageOfFindings`, `loadFindingRows`. Answer `sources: []`; W06 fills it.

**Run:** the new files, `npx vitest run src/routes/security`, the integration files of W04 to W05b, `npx vitest run src/__tests__/mcp-coverage.test.ts`, the contract suites.
**Browser:** no page yet. The reviewer calls the route signed in as a partner user and compares the totals with the four old lists.
**Release note:** none; the list is announced with W17.

## W06. One finding, and what was looked at

**Goal:** `GET /security/findings/:kind/:id` answers one finding, and the list says which sources it looked at. **Rigor: high.** **After:** W05b. **Spec:** §4.1, §4.3, §4.6 ("Empty list").

**Creates:** `api/services/securityFindings/detail.ts`, `sources.ts`, `sources.test.ts`; `api/__tests__/integration/securityFindingDetail.integration.test.ts`.
**Changes:** `api/routes/security/findings.ts`, `findings.test.ts`.
**Does not touch:** `query.ts`, `rows.ts`, `rule.ts`, `services/edrProviders/read.ts`, `routes/sentinelOne.ts`, `routes/huntress.ts`.

**Tests first**
- **Cases C1 to C8** for one finding. What the rule hides answers 404 with `notFound: 'finding'`, the same answer as for an id that does not exist.
- `a disconnected finding opens by its key` and is marked.
- `a kind that does not exist answers 400`.
- `description, recommendation, techniques and the last failed action` for a source that has them, null or an empty list for one that has not.
- `only an https link is passed on`.
- `sources for each kind of caller`: a caller who may manage partner-wide state (`canManagePartnerWidePolicies`), and a system caller, gets connection, sync time, stale and partial; everybody else gets connected or not and the number of hidden findings, the rest null.
- `a source without a finding of this caller, for a caller who may not see connections`: `connected` is null.
- `a source that is behind is stale`; `a source with an unmapped customer is partial`.

**Steps**
- [ ] Red tests.
- [ ] `detail.ts`: `findVisibleFinding`, then `loadFindingRows` for that key, then the extra fields.
- [ ] `sources.ts`: Breeze is always a source. For the framework use `getEdrStatus` with a scope of `resolveEdrReadScope`. SentinelOne and Huntress have no such function, only their status routes: write one narrow read each in `sources.ts` (active, last sync, unmapped customers). For callers who may not read connections, use the answer of `activeConnections`. `hiddenDisconnected` is a count under the rule.
- [ ] Fill `sources` in the list answer.

**Run:** the new files, `npx vitest run src/routes/security/findings.test.ts`, the integration files of W05b and W06, the contract suites.
**Browser:** no page yet.
**Release note:** none.

## W07. Incident from a finding

**Goal:** An incident can start from any finding, and names the finding it came from. **Rigor: high** (writes an incident). **After:** W04. **Spec:** §4.5, last part.

**Creates:** `api/services/securityFindings/incidentLink.ts`; `api/__tests__/integration/securityFindingIncident.integration.test.ts`.
**Changes:** `api/routes/incidents.ts`, `api/routes/incidents.validation.ts`, and the route's unit test.
**Does not touch:** `api/routes/incidents.helpers.ts` (W04), the feed, `services/incidentAccess.ts`.

**Behaviour**
- `sourceType` also takes `security_threat`; use the values of `FINDING_INCIDENT_SOURCE_TYPE`.
- With a source type, `POST /incidents` looks the finding up with `findVisibleFinding` in the organization of the incident before it writes. Not found: 404 with `{ "error": "Finding not found", "notFound": "finding" }`. One answer for all sources. A caller without `devices:read` gets it too, because findings need that permission.
- A source type without a reference, or a reference without a type, answers 400. An own id is stored in lower case.
- A second incident for one finding: 409, with the text it has now.
- `GET /incidents/:id` also answers `finding: { key, title }`, or null.

**Tests first**
- `each line of the id table in spec §4.5`: create from a finding of that kind; `source_ref` holds the id of the table.
- `an incident stored before this change is found again` for the three old types.
- **Cases C1 to C8** for creating; C1 and C3 for `finding` in the answer of one incident (null, and the incident itself still opens when the caller may see it).
- `a user with alerts:read and without devices:read gets finding null`.
- `the second try answers 409 and writes nothing`.
- `finding is null after the finding is deleted`.
- `an incident without a source works as before`, also without `devices:read`.
- `a type without a reference, and the other way round, answers 400`.
- Look through `incidents*.test.ts` for the answers about `edr_detection`: they change to the one answer above. List them in the pull request.

**Steps**
- [ ] Red tests.
- [ ] `incidentLink.ts`: from source type and reference to a finding, and back, with `findVisibleFinding`.
- [ ] Use it in the two routes. The permission and second-factor gates stay as they are.

**Run:** the new file, `npx vitest run src/routes/incidents`, the integration suites `incidents-feed`, `incidentSiteAccess`, `incidentDeviceBoundAccess`, `incidentWorkflow`, the contract suites.
**Browser:** Security Response: open an incident, create one from the EDR page. Both work as before.
**Release note:** none.

## W08. Dashboard number and score

**Goal:** The dashboard counts open findings of all sources, and the score reads a count instead of rows. **Rigor: high** (a count under organization and site limits). **After:** W05a. **Spec:** §4.6 "Dashboard".

**Changes:** `api/routes/security/dashboard.ts`, `scoreAnswers.ts`, `helpers.ts`, `api/services/aiToolsSecurityCompliance.ts` (the score and its five threat numbers come from the counts), and the tests `dashboard*.test.ts`, `helpers.unmeasured.test.ts`, `helpers*.test.ts` where they feed `listThreatRows`, `api/services/aiToolsSecurityPolicy.handlers.test.ts`.
**Creates:** `api/__tests__/integration/securityDashboardFindings.integration.test.ts`.
**Does not touch:** `query.ts`, `findings.ts`, `routes/security/threats.ts`. No field of today's answer is removed or renamed.

**Behaviour**
- New field `openFindings: number | null`: `countFindings` with the default states. Null for a system caller that names no organization.
- `computeSecurityScore` and `overallSecurityScore` take the number of active Breeze threats. Penalty and cap stay.
- `activeThreats`, `quarantinedThreats`, `removedThreats`, `restoredThreats` and `totalThreatsDetected` stay, from one grouped count with the conditions `listThreatRows` has. The AI tool gives the same five.
- `buildBe9Recommendations` in `helpers.ts` reads all threat rows too, and the dashboard calls it. It needs only device, organization and date of the active ones: give it a narrow read of those. Its answer stays the same.

**Tests first**
- `openFindings equals total of the default list`, for each caller.
- **Cases C1 to C5, C7, C8** (C8: null, and the rest of the dashboard still answers).
- `the score is the same as before for the same data`: write this test on the old code first, keep its numbers.
- `the old five numbers are the same as before`: same way.
- `the AI tool answers the same score and the same five numbers`; `the recommendations are the same as before`: same way.

**Steps**
- [ ] Write the "same as before" tests and see them pass on the old code. Write the others, red.
- [ ] Replace the row read by the grouped count. Run `countFindings` after the `Promise.all`, not in it.

**Run:** `npx vitest run src/routes/security src/services/aiToolsSecurity`, the integration file, the contract suites.
**Browser:** the dashboard and `/security` show the same numbers as before.
**Release note:** none; the number is announced with W18.

## W09a. List groundwork and the empty places

**Goal:** Everything the list needs that draws nothing, plus one small placeholder file for each wave that follows. **Rigor:** normal. **After:** W01, W02. **Spec:** §4.1, §4.6, §4.7.

**Creates in `threats/`:** `findingFilters.ts`, `findingLabels.ts`, `findingLinks.ts`, `offeredActions.ts`, a test file for each, `threatsTestKit.ts` (example rows of each kind), `linkImports.test.ts`, and the five placeholders below.
**Changes:** `web/locales/*/threatFilters.json`; `web/components/devices/pageFilterFieldLabels.test.tsx` (one line in `FACTORIES` for `findingFilterFields`, namespace `threatFilters`: the suite asks for every such function).
**Does not touch:** any mounted page.
**Builds against:** `FindingListAnswer` of the contract. Tests answer from `threatsTestKit.ts`.

```ts
// findingLinks.ts
export const THREATS_PATH = '/security/threats';
export const FINDINGS_PREFIX = 'findings';
export function findingsHref(filter?: FilterConditionGroup | null, opts?: { sort?: string; page?: number; size?: ListPageSize }): string;
export function openFindingHref(key: FindingKey): string;           // …#open=<key>

// findingFilters.ts
export function findingFilterFields(t): FilterFieldDefinition[];     // category only offered with source Breeze
export function findingFilterSupports(t): FilterSupports;
export function findingRequest(state: ListQueryState, fixed: { orgId?: string; deviceId?: string }): URLSearchParams;
export function filterOf(parts: { source?: string[]; state?: FindingState[]; status?: string[]; severity?: string[]; category?: string; deviceId?: string; hasIncident?: boolean; disconnected?: boolean }): FilterConditionGroup;
export const ALL_STATES: FindingState[];

// offeredActions.ts: the row's actions, none for a row of another source than Breeze while ENABLE_EDR_INTEGRATIONS is off
export function offeredActions(row: FindingRow, edrOn?: boolean): FindingAction[];
```

**The placeholders** have the final signature and do nothing. Each is then owned by one wave:

| File | First version | Owner |
|---|---|---|
| `oldThreatLinks.ts` | `threatsHrefFromOld(path: string, hash: string): string \| null` answers null | W10 |
| `sendFindingActions.ts` | `sendFindingAction(action, rows: FindingRow[]): Promise<SendResult>` answers all rows as not sent. `SendResult = { sent: FindingKey[]; refused: Array<{ key: FindingKey; reason: string }>; notSent: Array<{ key: FindingKey; reason: string }> }` | W11 |
| `findingActions.tsx` | `useFindingActions({ rowOf, onChanged }): { actions: ObjectAction<FindingRow, string>[]; dialog: ReactNode; pendingOf(key): FindingActionName \| null }` answers no action | W12 |
| `incidentAction.tsx` | `useIncidentAction({ rowOf, onChanged }): { actions: ObjectAction<FindingRow, string>[]; dialog: ReactNode; incidentOf(row): { id: string } \| null }` answers no action and `row.incident` | W13 |
| `FindingDrawer.tsx` | `FindingDrawer({ findingKey, onClose, onChanged }): JSX.Element \| null` draws nothing | W14 |

**Tests first**
- `a filter becomes the request, and each unknown or doubled condition is refused with a reason`.
- `no state and no status in the filter asks for open and in progress`.
- `an address made by findingsHref is read back by parseListHash with the prefix`, for each field.
- `every state, severity and block reason has a text in all 8 languages`; the stored word `allowed` reads "Restored".
- `the three link modules never reach stores/auth`: `linkImports.test.ts`, like `AutomationsRedirect.imports.test.ts`.
- `with the EDR switch off only Breeze rows keep actions`.

**Steps**
- [ ] Red tests, then the four modules, then the placeholders.

**Run:** `cd apps/web && npx vitest run src/components/security/threats src/lib/i18n src/lib/__tests__`.
**Browser:** nothing to see.
**Old API:** nothing is asked yet.
**Release note:** none.

## W09b. Reading the list

**Goal:** Read a page of findings for the shared list, and remember the rows. **Rigor:** normal. **After:** W09a. **Spec:** §4.1, §4.8.

**Creates:** `threats/findingsSource.ts`, `findingsSource.test.ts`.
**Does not touch:** every other file of `threats/`.
**Builds against:** `GET /security/findings` of the contract (W05b).

```ts
export interface FindingsSource {
  list: ListSource<FindingRow, string>;
  /** Every row read since the page opened: a ticked row of another page is still known. */
  rowOf(key: string): FindingRow | undefined;
}
export function createFindingsSource(opts: { t: TFunction; orgId?: string; deviceId?: string; onAnswer(answer: FindingListAnswer): void }): FindingsSource;
```

**Tests first**
- `the state of the list becomes the request`: filter, search, sort, page, size.
- `a row of an earlier page is still known, and a newer read replaces it`.
- `404 rejects with the text for a server without the route`, kind `network`, so that the list offers Retry. 403 rejects as `forbidden`, a failure as `network`.
- `an answer without a list is an error`, not an empty list.
- `an aborted read gives no answer`.

**Steps**
- [ ] Red tests.
- [ ] Read with `fetchWithAuth` or `fetchForOrg`, and the shared `loadError` helpers; pass on the abort signal.

**Run:** `cd apps/web && npx vitest run src/components/security/threats/findingsSource.test.ts`.
**Browser:** nothing to see.
**Old API:** the 404 test above.
**Release note:** none.

## W10. Old addresses

**Goal:** Turn every old address into the new one that shows the same rows. **Rigor:** normal. **After:** W09a. **Spec:** §4.7.

**Creates:** `threats/oldThreatLinks.test.ts`. **Changes:** `threats/oldThreatLinks.ts`.
**Does not touch:** `threatsHash.ts`, `scansHash.ts`, `threatFilterQuery.ts`. Do not import them either: W23 deletes most of them. Copy what is needed.
**Builds against:** `filterOf`, `findingsHref`, `openFindingHref` of W09a. No request.

**Interface:** `threatsHrefFromOld(path, hash)` takes the old path (`/security/vulnerabilities`, `/security/scans`, `/security/edr`, `/incidents`) and hash. `/security/threats` counts as `/security/vulnerabilities`: after the redirect of W17 the browser is there, with the old hash. It answers the full new address, or null when the address is not an old one for threats (`/security/scans#sweeps`, `/incidents#kind=tracked`, a hash with the `findings.` prefix or with `open=`, or no hash on `/security/threats`).

**Tests first**
- One case for each line of the table in spec §4.7, and for each value of `status`, `severity` and `category`.
- `/security/threats#status=active` gives the same as the old path.
- `removed and restored stay apart`: `restored` in an old link becomes the stored word, `status=allowed`; `active becomes open, quarantined becomes contained`, both with source Breeze.
- `an old link without a state shows all states`, newest first.
- `page and size survive`: 100 for the scans tab, 25 for incidents.
- `threat with from opens the drawer over that list`.
- `a value nobody can read is kept, and the new list holds on it`: it does not turn into "everything".
- `a new address is never read as an old one`.
- `links that the app writes today`: take them from `threatsHash.test.ts` and `scansHash.test.ts`.

**Run:** `npx vitest run src/components/security/threats/oldThreatLinks.test.ts`.
**Browser:** nothing to see until W17.
**Old API:** not affected, it sends nothing.
**Release note:** none.

## W11. Sending actions

**Goal:** Send one action for many findings to the right routes, and give back one result. **Rigor: high** (sends commands to devices). **After:** W09a. **Spec:** §4.5 "Sending".

**Creates:** `threats/sendFindingActions.test.ts`.
**Changes:** `threats/sendFindingActions.ts`; `web/lib/edr.ts` (a new `sendS1ThreatActions(orgId, threatIds, action)` beside `runS1ThreatAction`); `web/lib/edr.test.ts`; `web/lib/__tests__/no-silent-mutations.test.ts` (add the new file).
**Does not touch:** `findingActions.tsx`, `s1ThreatRequest.ts`, `ThreatActionDialog.tsx`, `threatRequests.ts` (use it).
**Builds against routes that exist:** `POST /security/threats/:id/{quarantine,remove,restore}`; `POST /s1/threat-action` with `{ orgId, action, threatIds }`, at most 200 ids, answer `data.unmatchedThreatIds` and `warnings`.

**Behaviour**
- Breeze rows one after the other. SentinelOne rows per organization, in groups of at most 200 ids, one group after the other. Findings of one device stay in one group.
- Every request through `runAction` with its own toast switched off; the caller tells the result once.
- A refused group counts all its rows as refused. An id that comes back as not matched is not sent, also when the answer is a success.
- A row whose `offeredActions` does not have the action, or has it blocked, is not sent. A row with a request under way (`claimThreatRequests`) is not sent twice.
- After a 401 nothing more is sent.

**Tests first**
- `450 rows of one organization go in three groups`; `two organizations never share a group`; `two threats of one device share a group at the border of 200`.
- `one refused group, two sent ones`: counts and reasons.
- `an id that was not matched is not sent`.
- `a Huntress row, a blocked row and a closed row cause no request`.
- `with the EDR switch off a SentinelOne row causes no request`.
- `each request names the row's own organization`, whatever the switcher shows.
- `a second click while the first runs sends nothing`; the claim ends also after an error.
- `a 403 for one row does not stop the others`; `a 401 stops`.

**Run:** `npx vitest run src/components/security/threats/sendFindingActions.test.ts src/lib/edr src/lib/__tests__/no-silent-mutations.test.ts`.
**Browser:** nothing to see until W17.
**Old API:** both routes exist today, nothing to handle.
**Release note:** none.

## W12. Action menu, bulk bar, question and result

**Goal:** Each row and the bulk bar offer what the server says is possible, ask first, and tell the result once. **Rigor: high** (starts commands on devices). **After:** W09a. **Spec:** §4.5.

**Creates:** `threats/findingActions.test.tsx`.
**Changes:** `threats/findingActions.tsx`, `web/components/security/ThreatActionDialog.tsx`, `ThreatActionDialog.test.tsx`, `web/locales/*/threatActions.json`.
**Does not touch:** `sendFindingActions.ts` (W11; mock it), `incidentAction.tsx`.
**Builds against:** `actions[]` of the contract, `SendResult` of W09a.

**Behaviour**
- One `ObjectAction` per action name, with `permission: 'devices:execute'`. **One** Quarantine for Breeze and SentinelOne rows, not two.
- `visibleFor`: the row's `offeredActions` has the name. `appliesTo`: it has the name **and** it is not blocked, else the reason text ("Breeze cannot do this for Huntress findings"). The bulk bar looks at `appliesTo` only.
- "Open in vendor" is a row entry for a row with a `vendorLink`.
- Quarantine, Remove, Restore, Kill and Roll back on row and bulk bar. The bar shows "Quarantine 3 of 5" with the shared `BulkBar`.
- `run` finds the rows with `rowOf`, keeps those that can take the action, and asks with `ThreatActionDialog`. New texts of the dialog, for several rows of Kill, Roll back and Restore, and for a Quarantine of Breeze and SentinelOne rows together (what each product does, how many of each), are in `threatActions.json`.
- After sending: one toast (`success`, or `warning` with the reasons), `onChanged`, and `pendingOf` answers the action until the row's state changes.

**Tests first**
- `a menu for each kind and state`, from the example rows.
- `without devices:execute no action is there`, on row and bar.
- `five rows of three sources: Quarantine 3 of 5`, and the question names three and both products.
- `a Huntress row is never counted as able to quarantine`.
- `Open in vendor only with a link`.
- `Cancel sends nothing`; `Confirm sends exactly the rows of the question`, also when the list was read again meanwhile.
- `a blocked action shows its reason`, for each reason.
- `one toast for sent, refused and not sent together`.
- `with the EDR switch off a SentinelOne row has no action`.

**Run:** `npx vitest run src/components/security/threats/findingActions.test.tsx src/components/security/ThreatActionDialog.test.tsx src/lib/i18n`.
**Browser:** nothing new. The question on the old EDR page and Threats page looks as before.
**Old API:** without `actions[]` there are no rows, so nothing is offered.
**Release note:** none.

## W13. Incident action and link back

**Goal:** "Create incident" on every finding, and a link from the incident back to it. **Rigor:** normal. **After:** W09a. **Spec:** §4.5.

**Creates:** `threats/incidentAction.test.tsx`.
**Changes:** `threats/incidentAction.tsx`, `web/components/security/usePromotion.tsx`, `web/lib/incidents.ts` and its test, `web/components/incidents/incidentRecord.ts`, `IncidentDetailPage.tsx`, `IncidentDetailPage.record.test.tsx`, `web/locales/*/threatIncident.json`.
**Does not touch:** `IncidentsPage.tsx`, `ThreatDetail.tsx`, the old lists. Their "Promote to incident" keeps working.
**Builds against:** `POST /incidents` with `sourceType: 'security_threat'` (W07), and `finding` in `GET /incidents/:id` (W07).

**Behaviour**
- `findingToIncident(row)` in `lib/incidents.ts` fills title, classification, summary, severity, device, date, source type and reference. The reference is the row's `incidentRef`, never its `id`. Classification: the words the three old functions use, and `breeze-threat` for Breeze.
- The summary holds description or recommendation, as for Huntress today. A row has neither, so read `GET /security/findings/:kind/:id` after the person confirms. If that read fails, create the incident without them.
- `usePromotion` also gives `ask(request)`, so that a menu entry can open its question. `renderAction` stays.
- Row action only, `permission: 'alerts:write'`, shown when `offeredActions` has `create_incident`.
- A 409 is no error: the row says that it has an incident and the list is read again.
- The incident page shows "Found by SentinelOne: <title>" with `openFindingHref`; with `finding` null it names the source without a link; without a source nothing.

**Tests first**
- `each kind sends its line of the id table, a classification and a summary`; `a failed detail read still creates it`.
- `without alerts:write the action is not there`; `with the EDR switch off only for Breeze rows`.
- `409 shows that there is one`; any other error is told once.
- `the incident page with a link, without a link, without a source`, and with the field missing.
- `the old lists still promote`: the existing tests stay green unchanged.

**Steps**
- [ ] Red tests.
- [ ] `findingToIncident`, `ask`, then the action, then the line on the incident page.

**Run:** `npx vitest run src/components/security/threats/incidentAction.test.tsx src/components/incidents src/lib/incidents src/components/security/S1ThreatList.test.tsx src/components/security/HuntressIncidentList.test.tsx src/lib/i18n`.
**Browser:** an existing incident opens as before. After W17: create an incident from a row, follow the link both ways.
**Old API:** the action comes from `actions[]`, so an old server is never asked. An incident answer without `finding` names the source without a link.
**Release note:** "An incident can be created from any threat, and links back to it."

## W14. Drawer

**Goal:** A click on a finding shows all that is known about it, and the list stays. **Rigor:** normal. **After:** W09a. **Spec:** §4.6.

**Creates:** `threats/FindingDrawer.test.tsx`.
**Changes:** `threats/FindingDrawer.tsx`, `web/components/security/ThreatDetail.tsx`, `ThreatDetail.test.tsx`, `ThreatRulePanel.tsx`, `ThreatRulePanel.test.tsx`, `web/locales/*/threatDrawer.json`.
**Does not touch:** `SecurityScansPage.tsx`, which still shows `ThreatDetail` as a page until W20. It must look and work as before.
**Builds against:** `FindingDetailAnswer` (W06); for a Breeze finding also `GET /security/threats/:id/details`, which exists.

**Behaviour**
- `shared/Drawer.tsx`. Title, state, severity, source, device (`DeviceCell`), found and closed, path, process; then description, recommendation, techniques, last failed action, vendor link.
- A Breeze finding also shows rule, timeline and other threats of the device: the parts of `ThreatDetail`, exported or with a property that leaves out its page frame.
- The drawer has the actions of the row (`useFindingActions`, `useIncidentAction`) and shows "Quarantine sent" from `pendingOf`. A source without actions says once: "Breeze cannot act on Huntress findings. Work on it in Huntress.", with the link when there is one.
- The focus goes back to the row on closing.

**Tests first**
- `each kind shows its fields, and an empty field leaves no empty line`.
- `404 with notFound says that the threat is gone or not visible`; `404 without it shows the text for a server without the route, with Retry`; 403; failed with Retry.
- `a link opens in a new tab and only when it is there`.
- `an action under way is shown and not offered again`.
- `another key loads the other finding`; an answer for the earlier key is dropped.
- `ThreatDetail on the scans page is unchanged`: the existing tests stay green.

**Run:** `npx vitest run src/components/security/threats/FindingDrawer.test.tsx src/components/security/ThreatDetail.test.tsx src/components/security/ThreatRulePanel.test.tsx src/lib/i18n`.
**Browser:** IOC Scans, tab Threats: open a threat, all is as before.
**Old API:** see the second test.
**Release note:** none.

## W15a. Source notes and empty text

**Goal:** Say which sources the list looked at, and what is not in it. **Rigor:** normal. **After:** W09a. **Spec:** §4.2, §4.3, §4.6 "Empty list".

**Creates:** `threats/FindingSourceNotes.tsx`, `FindingSourceNotes.test.tsx`.
**Changes:** `web/locales/*/threatSources.json`.
**Does not touch:** every other file of `threats/`.
**Builds against:** `sources` and `siteLimited` of `FindingListAnswer` (W06).

**Interface for W15b:** `FindingSourceNotes({ sources, siteLimited, onShowDisconnected })` above the list; `FindingsEmpty({ sources, filtered })` in place of the rows.

**Behaviour**
- Notes: a stale source; a disconnected one with "12 older findings are not shown. Show them."; with `siteLimited`, that findings without a device are not shown.
- Empty: "No open threats. Sources: Breeze scans, SentinelOne." With no source connected but Breeze, a link to Integrations.
- It never says that all is well when a source is partial, disconnected, unknown to the viewer (`connected: null`) or when `sources` is empty.

**Tests first**
- `all sources fine`; `one stale`; `one disconnected, with and without older findings`; `one partial`; `one the viewer may not see`; `sources empty`; `only Breeze`: the exact text of each.
- `Show them calls back once`; `Integrations is linked only for a viewer who can open it`.

**Run:** `npx vitest run src/components/security/threats/FindingSourceNotes.test.tsx src/lib/i18n src/lib/__tests__/no-bare-hash-anchor.test.ts`.
**Browser:** nothing to see until W17.
**Old API:** draws nothing without an answer.
**Release note:** none.

## W15b. The list and the page component

**Goal:** Build the threat list and its page, not yet mounted. **Rigor:** normal. **After:** W03, W09b, W15a. **Spec:** §4.6 "Threats".

**Creates in `threats/`:** `FindingList.tsx`, `findingColumns.tsx`, `ThreatsPage.tsx`, and tests for the list and the page.
**Changes:** `web/locales/*/threats.json`.
**Does not touch:** the files of W09a to W15a (use their signatures), `web/pages/**`, `Sidebar.tsx`.
**Builds against:** `FindingListAnswer` (W05b, `sources` from W06).

**Interface for W17 and W22:** `ThreatsPage()` without properties; `FindingList({ deviceId?, orgId?, presetChip?, listId, testId })`.

**Behaviour**
- `ObjectList` with `hashPrefix="findings"`, `allMatching={false}`, `defaultSort` severity, the source of W09b, `FilterBar` as toolbar, actions of W12 and W13.
- Columns: Threat (name, path below; opens the drawer), Severity, State (the source's word below when it differs), Source, Device, Organization (only with all organizations), Incident, Found. Optional: Category, Process, Site, Closed. Sort only on Severity and Found; the pull request names the other columns as exceptions to rule 6.
- Quick filters with their counts: Open, Contained, Critical, No incident. With no condition on the state **Open is drawn as on**, and the toolbar has the link "Show all states". While an action is under way, the State column says so ("Quarantine sent", from `pendingOf`).
- `FindingSourceNotes` above the list and `FindingsEmpty` as its empty text (W15a). "Show them" sets the filter for disconnected sources.
- `#open=<key>` opens the drawer. On load, and on a hash change, `ThreatsPage` asks `threatsHrefFromOld('/security/threats', hash)` first and replaces the address before the first request.
- The list follows the organization switcher, and drops the organization condition when it changes (as `FindingsFeed.tsx` does).

**Tests first**
- `columns with one organization and with all`.
- `the five states`, and `a server without the route: its text and Retry, no empty text`.
- `the first visit: Open is on, and nothing is written into the filter`; `Show all states` asks for all four.
- `an action under way is shown until the state changes`.
- `ticks stay over pages, and no "select all matching"`.
- `reload with page, sort, filter and drawer in the address`; `Back closes the drawer`.
- `an old address on the page is rewritten once and causes one request`.
- `the switcher changes the request`; no request before it has settled.
- `without alerts:read the Incident column says that there is one, without a link`.

**Run:** `npx vitest run src/components/security/threats src/lib/__tests__ src/lib/i18n`.
**Browser:** not mounted; the walk is in W17. The reviewer reads the tests of the states.
**Old API:** see the second test.
**Release note:** none.

## W16. Provider numbers on the overview

**Goal:** Show the numbers of the EDR page's strip on the Security overview. **Rigor:** normal. **After:** W02. **Spec:** §4.6 "EDR".

**Creates:** `web/components/security/EdrProviderStrip.tsx`, `EdrProviderStrip.test.tsx`.
**Changes:** `web/components/security/EdrSummaryPanel.tsx`, `EdrSummaryPanel.test.tsx`, `EdrSummaryPanel.dashboard.test.tsx`, `security403Sweep.test.tsx` (it mounts the panel; answer the new read there), `web/locales/*/edrOverview.json`.
**Does not touch:** `OtherEdrDetectionList.tsx`, `EdrPage.tsx`, `SecurityDashboard.tsx`. Links to the EDR page stay until W19.
**Builds against:** `GET /edr/status`, which exists: find the read in `OtherEdrDetectionList.tsx`.

**Behaviour:** one card per framework provider with endpoints, unhealthy, last sync and customers without a mapping, plus the note on partial coverage. Only with `ENABLE_EDR_INTEGRATIONS`.

**Tests first**
- `healthy, stale, failed sync, customers without a mapping`.
- `no provider: no card and no gap`.
- `403 shows "no access", an error shows Retry`, and the SentinelOne and Huntress cards still show.
- `with the EDR switch off nothing is asked`.

**Run:** `npx vitest run src/components/security/EdrProviderStrip src/components/security/EdrSummaryPanel src/components/security/overviewReadStates.test.tsx src/components/security/security403Sweep.test.tsx src/lib/i18n`.
**Browser:** `/security` beside `/security/edr#other-edr`: the same numbers. Narrow window: no sideways scroll.
**Old API:** the route exists today, nothing to handle.
**Release note:** "The Security overview shows the state of every connected EDR provider."

## W17. Switch on

**Goal:** Open the new page at `/security/threats`, put it in the navigation and send the old address there. **Rigor:** normal. **After:** W06, W07, W10 to W14 and W15b on `main`. **Spec:** §4.6, §4.7.

**Creates:** `web/pages/security/threats.astro` (layout of today's `vulnerabilities.astro`, with `ThreatsPage`).
**Changes:** `web/pages/security/vulnerabilities.astro` (`return Astro.redirect('/security/threats', 301)`, like `incidents.astro` beside it); `web/components/layout/Sidebar.tsx` (first entry under Respond, `devices:read`), `Sidebar.sectionOverview.test.tsx`; `web/lib/palettePages.ts` (its entry goes, the page is in the navigation now), `web/lib/paletteIndex.ts` (search words), `web/lib/paletteSearch.test.ts`; `web/lib/__tests__/baselines/no-orphan-pages.txt` (one line less); `web/locales/*/common.json` (`nav.threats`), `web/locales/*/pages.json` (`titles.securityThreats`; the old title key stays until W23).
**Does not touch:** `threats/**` (a mistake found here is fixed by a pull request of its own), `EdrPage.tsx`, `VulnerabilitiesPage.tsx` (it stays, unmounted, until W23), the dashboard.

**Tests first**
- `/security/threats lights its entry, and /security/vulnerabilities is off the list of pages without one`.
- `the palette finds the page with "threats", "virus" and "malware"`.
- `no-orphan-pages` with the shorter baseline.
- `the entry is hidden without devices:read`.

**Run:** `npx vitest run src/components/layout src/lib/palette src/lib/__tests__ src/lib/i18n`.
**Browser**, with findings of two sources in two organizations:
- [ ] Navigation, then the list: open threats of all sources, worst first. Organization column with all organizations, not with one.
- [ ] Sort, page 2, 200 rows, search, filter; reload keeps it; Back works.
- [ ] Tick five rows of three sources over two pages, Quarantine, read the question and the one message.
- [ ] Open a Breeze and a Huntress finding; reload with the drawer open; close it.
- [ ] Create an incident from a row, follow the link both ways.
- [ ] `/security/vulnerabilities` with nothing, with `#status=active`, with `#filters=…`, by hand and from a bookmark.
- [ ] As a user limited to one site, and as one without `devices:execute`.
- [ ] A phone-wide window: cards, bulk bar, drawer.

**Old API:** the page shows the text for a server without the route, with Retry. It never shows an empty list.
**Release note:** "**Threats** is a new entry under Security. It lists the open threats of Breeze scans, SentinelOne, Huntress, Bitdefender GravityZone and Emsisoft in one place, at every customer, with the actions each product supports. Old links to the Threats page keep working."

## W18. Dashboard card

**Goal:** The dashboard's threat number counts all sources and opens the same rows. **Rigor:** normal. **After:** W08, W17. **Spec:** §4.6 "Dashboard".

**Changes:** `web/components/dashboard/dashboardLinks.ts`, `dashboardLinks.test.ts`, `types.ts` (`openFindings?: number | null`), `SecurityPostureCard.tsx`, `AlertsVulnsSecurity.links.test.tsx`, `__tests__/countParity.alertsVulns.test.tsx`, `__tests__/parityFixtures.alertsVulns.ts`, `e2e-tests/tests/dashboard-clickthrough.spec.ts`.
**Does not touch:** `threatsHash.ts` (only stop importing it), `threats/**`.
**Builds against:** `openFindings` in `GET /security/dashboard` (W08).

**Tests first**
- `the number is openFindings and the link is /security/threats`.
- `without openFindings, or with null: activeThreats, and the link filters on source Breeze`.
- `0 is shown as 0`, not as missing.
- `the request behind the link counts what the card counts`: the parity test now mounts `ThreatsPage`.

**Run:** `npx vitest run src/components/dashboard src/lib/__tests__`.
**Browser:** the dashboard's number, click, the list has the same total. Same with one organization picked.
**Old API:** see the second test: number and link agree.
**Release note:** "The dashboard's threat number now counts the open threats of all sources, so it can be higher after the update. The security score is calculated as before."

## W19. EDR page becomes a redirect

**Goal:** `/security/edr` leads to the threat list, each old tab to its rows. **Rigor:** normal. **After:** W16, W17. **Spec:** §4.7.

**Creates:** `web/components/security/EdrRedirect.tsx`, `EdrRedirect.test.tsx`.
**Changes:** `web/pages/security/edr.astro`; `EdrSummaryPanel.tsx` and `EdrSummaryPanel.test.tsx` (links to the list with the source as filter); `Sidebar.tsx` (the EDR entry goes), `Sidebar.maturity.test.tsx`; `web/lib/paletteIndex.ts` (its words move to `/security/threats`), `web/lib/paletteSearch.test.ts`; `web/lib/__tests__/featureMaturity.contract.test.ts`; `packages/shared/src/utils/docsMapping.ts`, `docsMapping.test.ts` (`/security/threats` leads to the security page of the documentation).
**Also changes:** `web/lib/__tests__/no-orphan-pages.test.ts` and `baselines/no-orphan-pages.txt`. The guard knows only `Astro.redirect(` as a redirect. Teach it that a page on `RedirectLayout.astro` is one too, with a case of its own; then the line of `pages/automations/index.astro` goes out of the baseline.
**Does not touch:** `threats/**`, `EdrPage.tsx` and its lists (W23), `components/security/index.ts`.

**Behaviour:** like `components/automations/AutomationsRedirect.tsx`: `RedirectLayout.astro`, no import of `stores/auth` or anything built on it, one `location.replace`, a plain link without JavaScript. The target comes from `threatsHrefFromOld`, whose imports W09a keeps free of `stores/auth`. The beta mark of the EDR feature stays on the Integrations page.

**Tests first**
- `no tab, #sentinelone, #huntress, #other-edr`: one navigation each, to the address of spec §4.7.
- `the redirect imports no sign-in store`: like `AutomationsRedirect.imports.test.ts`.
- `the palette finds the list with "edr", "sentinelone" and "huntress"`.
- `the navigation has no EDR entry`, with the EDR switch on and off.
- `the links on the overview`.

**Run:** `npx vitest run src/components/security/Edr src/components/layout src/lib`, `cd packages/shared && npx vitest run docsMapping`.
**Browser:** each old address by hand and from a bookmark, then Back: no loop. The links on `/security`.
**Old API:** the list behind it says so (W17); the redirect asks nothing.
**Release note:** "The EDR page is now part of **Threats**. Provider status is on the Security overview. Old links keep working."

## W20. IOC Scans without the Threats tab

**Goal:** IOC Scans shows scans and sweeps only; old links to its Threats tab open the list. **Rigor:** normal. **After:** W17. **Spec:** §4.6, §4.7.

**Changes:** `web/components/security/SecurityScansPage.tsx`, `SecurityScansPage.test.tsx`, `FleetScans.tsx`, `SecurityScanManager.fleet.test.tsx`; `threatAddress.test.tsx` and `threatFilterBar.test.tsx` (their cases that mount `SecurityScansPage` move to the new address or go).
**Does not touch:** `scansHash.ts`, `ThreatList.tsx`, `ThreatDetail.tsx` (all W23 or later), `sweeps/**`.

**Behaviour:** two tabs. A hash that `threatsHrefFromOld('/security/scans', hash)` knows is moved with `location.replace`, on load and on a hash change, before the page draws. A finished scan with hits links to the list with its device as filter.

**Tests first**
- `two tabs`; `Scans and Sweeps keep their addresses`.
- `#threats, #threats with filter and page, and with an open threat` each move once.
- `Back after the move does not come back to the tab`.
- `a scan with hits links to its device`; a scan without hits has no link.

**Run:** `npx vitest run src/components/security/SecurityScansPage.test.tsx src/components/security/threatAddress.test.tsx src/components/security/threatFilterBar.test.tsx src/components/security/securitySmoke.test.tsx src/components/security/SecurityScanManager src/components/security/sweeps src/lib/__tests__`.
**Browser:** an old link to one threat opens its drawer; run a scan, follow its link.
**Old API:** the list behind it says so (W17).
**Release note:** "Threats found by IOC scans are listed under **Threats**. The tab on IOC Scans is gone; old links keep working."

## W21. Security Response: incidents only

**Goal:** Security Response lists the incidents somebody works on, and links to the open threats. **Rigor:** normal. **After:** W17. **Spec:** §4.6, §4.7.

**Changes:** `web/components/incidents/IncidentsPage.tsx`, `IncidentsPage.test.tsx`, `IncidentsPage.readStates.test.tsx`, `web/locales/*/incidentsPage.json`; `web/components/security/pagedLists.test.tsx` and `answersWithoutList.test.tsx`, only their `IncidentsPage` cases.
**Does not touch:** `IncidentDetailPage.tsx`, the feed route.
**Builds against:** `GET /incidents/feed?kind=tracked`, which exists.

**Behaviour:** always `kind=tracked`; the kind filter goes; a link "Open threats" to `/security/threats`, only with `devices:read`. `#kind=finding` moves with `location.replace` through `threatsHrefFromOld`; `#kind=tracked` stays.

**Tests first**
- `the request asks for tracked only`.
- `#kind=finding&page=2` opens all sources except Breeze, all states, no incident, disconnected ones too, page 2 of 25.
- `the link is hidden without devices:read`.
- `the empty text speaks of incidents, not of threats`.

**Run:** `npx vitest run src/components/incidents src/components/security/pagedLists.test.tsx src/components/security/answersWithoutList.test.tsx src/lib/i18n src/lib/__tests__`.
**Browser:** the page with and without incidents; the link; the old address by hand; Back.
**Old API:** the feed takes `kind=tracked` today. The list behind the link says when it is missing.
**Release note:** "Security Response shows tracked incidents only. Findings nobody has taken on are under **Threats**."

## W22. Device record: one threat list

**Goal:** The Security tab of a device has one threat list for all sources. **Rigor: high** (starts commands on a device). **After:** W17. **Spec:** §4.6 "Device record".

**Creates:** `threats/DeviceThreats.tsx`, `DeviceThreats.test.tsx`.
**Changes:** `web/components/devices/DeviceSecurityTab.tsx`, `DeviceEdrPanel.tsx`, `DeviceEdrGenericSection.tsx` and their three tests, `web/locales/*/deviceThreats.json`.
**Does not touch:** `FindingList.tsx`, `findingActions.tsx`, `DeviceDetails.tsx`, `devices.json`.
**Builds against:** the list read with `deviceId` (W05b).

**Behaviour:** `DeviceThreats` is `FindingList` with `deviceId`, the device's `orgId` and a fixed chip with the device's name. It replaces the Breeze threat list of the tab, the SentinelOne and Huntress lists of the panel and the detections of the framework section. Isolate, release, scan, endpoint cards, scan history and action history stay, each behind the switch it has today. The list shows with either switch on or off.

**Tests first**
- `the request names the device`, and no filter in the address can change that.
- `the four combinations of the two switches`: which blocks show, and that SentinelOne rows have no action with the EDR switch off.
- `without devices:execute`: no action, no isolate.
- `isolate, release and scan still send what they sent`: the existing tests stay, unchanged.
- `an action reads the list again, and the action history too`.
- `a device in another organization than the switcher shows`: the action names the device's organization.
- `the device's tab in the hash and the list's keys do not disturb each other`.

**Run:** `npx vitest run src/components/devices/DeviceSecurityTab src/components/devices/DeviceEdr src/components/security/threats/DeviceThreats.test.tsx src/lib/i18n src/lib/__tests__`.
**Browser:** a device with findings of two sources: one list; quarantine one; isolate and release; switch tabs and come back.
**Old API:** the list block shows the text for a server without the route, with Retry; the rest of the tab works.
**Release note:** "The Security tab of a device shows the threats of all sources in one list."

## W23. Remove what nobody mounts

**Goal:** Delete the old lists, and tighten the guards that named them. **Rigor:** normal. **After:** W18 to W22. **Spec:** §5.

**Deletes from `web/components/security/`** (look once more that nothing imports it): `VulnerabilitiesPage.tsx`, `EdrPage.tsx`, `S1ThreatList.tsx`, `HuntressIncidentList.tsx`, `OtherEdrDetectionList.tsx`, `EdrListEmpty.tsx`, `ThreatList.tsx`, `ThreatsPager.tsx`, `ThreatFilterBar.tsx`, `useThreatFilter.ts`, `useThreatsTabLinks.ts`, `threatsHash.ts`, `threatFilterCatalog.ts`, `threatFilterQuery.ts`, `threatFilterTestKit.ts`, the tests of these files, and `edrListConnection.test.tsx`, `edrListPages.test.tsx`, `threatFilterBar.test.tsx`, `threatListReadStates.test.tsx`, `threatAddress.test.tsx`.
**Changes:** `components/security/index.ts`, `scansHash.ts`, `scansHash.test.ts` (the threats part goes); `s1ThreatRequest.ts` and the reads in `lib/edr.ts` and `lib/incidents.ts` that have no caller left; the shared suites `security403Sweep`, `pagedLists`, `pageReadStates`, `refreshKeepsRows`, `securitySmoke`, `answersWithoutList` (all `.test.tsx`), `lib/usePageHistory.test.tsx`; `components/devices/pageFilterFieldLabels.test.tsx` (the entry `threatFilterFields`); `locales/navigationNames.test.ts` (it pins two keys that go: pin `common:nav.threats` and `pages:titles.securityThreats` in their place); `lib/__tests__/no-silent-mutations.test.ts`, `no-bare-hash-anchor.test.ts`, `baselines/no-handwritten-list-search.txt`, `baselines/no-new-handwritten-selection.txt`; unused keys in `locales/*/{security,pages,common}.json`; `lib/i18n/translationCoverage.test.ts` (the nine ceilings of W02 down to the real counts).
**Does not touch:** `threats/**`, `ThreatDetail.tsx`, `ThreatRulePanel.tsx`, `threatRequests.ts`, `usePromotion.tsx`: the new list uses them.

**Tests first**
- Baselines only shrink. Take the lines out first and see the guards fail, then delete the files.
- Before a shared suite loses an old list, check that `threats/` has the same case (no access, failed read, refresh keeps the rows). Add to the suite `ThreatsPage` in its place.

**Run:** `npx vitest run src/components/security`, `src/lib`, `src/components/dashboard`, `src/components/devices/Device`, in turn; then `pnpm pre-pr`.
**Browser:** `/security`, `/security/scans`, `/security/threats`, `/incidents` and a device's Security tab open without an error in the console.
**Old API:** nothing new.
**Release note:** none.

## W24. Documentation

**Goal:** The documentation describes the pages as they are now. **Rigor:** normal. **After:** W17 to W22. **Spec:** §6 part 13.

**Changes:** `apps/docs/src/content/docs/features/{security,edr-integrations,incident-response}.mdx`, `deploy/environment.mdx` (what the EDR switch does now); `apps/api/src/data/docsIndex.json` (made by `scripts/build-docs-index.ts`, never by hand); `docs/agents/ui-coherence.md` (glossary line **Threats** and other places that name an old address).
**Does not touch:** anything under `apps/*/src` except `docsIndex.json`.

**Content:** the five sources, the four states with the table of spec §4.4, what each source can do, what a site limit and a disconnected source mean for the list, old addresses.

**Tests first:** none to write. `npx vitest run src/services/aiToolsDocs.test.ts` in `apps/api`; the docs build; a search for `/security/edr` and `/security/vulnerabilities` finds only redirects, their tests and history.
**Browser:** follow every changed link in the built documentation.
**Old API:** not affected.
**Release note:** none.

---

## Later

The spec has no numbered stages. This plan takes all of its §6 as stage 1. What spec §8 leaves for later gets plans of its own after version 1.0:

- **Microsoft Defender detections.** The agent reports them, the API stores them, and the list gets one more kind. Files: the agent's security collector, a table with its policies and registrations, `packages/shared/src/types/securityFindings.ts`, `api/services/securityFindings/`. Waits for a spec of its own and for W17.
- **"Select all matching" for actions.** The server takes the filter in place of ids, counts before the question and sends in the background. Files: `api/routes/security/findings.ts`, a job, `threats/findingActions.tsx`, `FindingList.tsx`. Waits for W17 and for a decision on the highest number of devices for one action.
- **The same file found several times as one line.** Files: `api/services/securityFindings/query.ts`, `threats/findingColumns.tsx`. Waits for experience with the list; it may need way C of the spec (a findings table).
- **An AI tool over the combined read.** Files: `api/services/aiTools*.ts`, `mcpCoverage.ts`. Waits for W06.
