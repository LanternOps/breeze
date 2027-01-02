---
title: Multi-select and bulk actions on lists that are not devices
status: Approved; decisions ruled 2026-12-19 (OD-1 to OD-10, section 7). One owner question on existing approvals is open in the plan.
date: 2026-12-19
plan: "docs/superpowers/plans/web-ui/2026-12-19-multi-select-non-device-lists.md"
issues: "#7947 (this spec)"
epics: "#13119 (act on objects where you find them)"
builds_on: "2026-12-11-shared-list-component-spec.md (ObjectList core, rulings OD-3 and OD-4)"
related: "#8959 (remove software), #13115, #13124, #13852, #12433 (Jobs retired into Flows)"
---

# Multi-select and bulk actions on lists that are not devices

Evidence labels: **verified** means the author read the code at `origin/main` `0f2244aa67`
(2026-12-19), cited as `path:line`. **Inferred** means a conclusion drawn from verified facts, not
observed running. Web paths are relative to `apps/web/src/`, API paths to `apps/api/src/`.

## 1. Problem

The reporter opened Software > Inventory, saw 3,616 titles, and found that each one has to be
approved by hand. They asked for a filter and multi-select, as on Patches. Verified:

- The inventory is a hand-written table (`components/software/SoftwareInventory.tsx:413`). Approve,
  Block and Clear sit in a per-row menu (`:585`, `:599`, `:611-623`), and each sends one request
  (`:257`, `:305`). There are no row checkboxes. Clear does not go through `runAction` (`:303-327`).
- The API has only single-title writes: `POST /software-inventory/approve`, `/deny`, `/clear`
  (`routes/softwareInventory.ts:123`, `:148`, `:173`). The list query has no policy-status parameter
  (`:36-44`), although every row carries one.
- The status is worked out after the page is read: SQL selects the page
  (`services/softwareInventoryReads.ts:214-229`), then each row is looked up in a map built from every
  active policy's JSON rules (`:45-92`, `:256-257`). A status filter needs the status in SQL before
  paging.
- **Approve means "required", not "permitted".** Approve adds the title to the organization's Default
  Allowlist (`services/softwareInventoryPolicy.ts:411-538`). In allowlist mode every rule that a
  device does not have installed is a high-severity `missing` violation
  (`services/softwarePolicyService.ts:458-476`), and the compliance worker marks the device as in
  violation (`jobs/softwareComplianceWorker.ts:1022`, `:1070`). Approving one title today makes
  every governed device without it non-compliant (inferred from the evaluator; not run). Approving
  thousands at once would make nearly every device non-compliant. Ruled (OD-1 A): approved means
  permitted, not required, and the change lands in the first API wave, before bulk Approve ships.

The same gap exists on other hand-written lists (section 3). The shared list spec left this to "a
later feature on the same core, with bulk endpoints"
(`docs/superpowers/specs/web-ui/2026-12-11-shared-list-component-spec.md:631`).

## 2. What is already delivered

This is what can be told to the reporter today.

- **Every device list is one shared list with selection and a bulk bar.** The new device list is the
  default (`components/devices/list/useDeviceListPreview.ts:1-10`, commit `defe5723d0`, in
  v0.133.0). Feature #13852 has 21 sub-issues, all closed (checked with `gh api`, 2026-12-19).
  Selection survives paging, "select all N matching" resolves on the server, and an action above its
  cap is disabled with a reason (shared list spec §3.3-3.4, rulings OD-3 and OD-4).
- **Software Inventory's application drawer is that device list.** Opening a title shows its devices
  with selection, the bulk bar and the row menu (`components/software/DeviceDrawer.tsx:42` mounts
  `ApplicationDevicesDrawer.tsx`, commit `f7e74bbfd1`, in v0.133.0). Run script and uninstall from
  the drawer are not there yet (#13115, #8959).
- **Lists with selection and a bulk bar of their own** (hand-written): Alerts
  (`components/alerts/AlertList.tsx:221`), Patches (`components/patches/PatchList.tsx:268`, bulk
  approve and decline `:307-325`), Tickets (`components/tickets/TicketBulkBar.tsx`), Threats,
  Vulnerabilities and the CVE drawers, Sensitive-data findings, Security scans, Device groups,
  Contracts, Invoices, Quotes and Deliverables (text search for a selection set plus row checkboxes;
  the triage also lists Discovered assets, Network changes, Access reviews, Portal access requests,
  Trash and Action approvals, not re-checked).
- **Not delivered:** selecting software titles and approving, blocking or clearing them together.

## 3. Users and scope

Technicians and MSP admins who curate a list of objects. The value order follows the triage, with
two changes after reading the code: Automations (Jobs) get no bulk actions, because Jobs are being
retired into Flows (#12433; `docs/agents/ui-coherence.md:232`). Legacy alert rules are a table on the
Monitors page that lists only rules waiting to be converted (`components/monitoring/LegacyRulesTable.tsx:44`,
`MonitorsListPage.tsx:198`); converting one rule converts its whole template group, including rules
the user did not pick (`services/monitors/ruleConversionService.ts:76-83`), so a bulk convert needs
its own grouped preview and is a follow-up.

### 3.1 In scope

Wave numbers follow the plan. Software Inventory takes three waves so that the port (W2) needs no API
change and can merge early: #8959's web wave adds its actions to the registry W2 creates.

| Wave | Page | File | Port | Bulk actions | API |
|---|---|---|---|---|---|
| W1 (API), W2 (port), W3 (bulk) | Software Inventory | `components/software/SoftwareInventory.tsx:413` | Yes, server source | Approve, Block, Clear | status filter, `/query/targets`, `/bulk` |
| W4 (owner-gated) | Existing approvals | migration on `software_policies.rules` | n/a | n/a | none |
| W5 | Scripts | `components/scripts/ScriptList.tsx:285` (filters and sorts in the browser, `:162-183`) | Yes, static source | Delete, Change category | `POST /scripts/bulk` |
| W6 | Flows | `components/flows/FlowsPage.tsx:132` | Yes | Enable, Disable, Delete draft | `POST /flows/bulk` |
| W7 | Monitors | `components/monitoring/MonitorsListPage.tsx:222` | Yes | Enable, Disable, Delete | `POST /monitor-definitions/bulk` |
| W8 | Backup jobs | `components/backup/BackupJobList.tsx:556` | Yes | Cancel | `POST /backup/jobs/bulk` |

Per-item rules each bulk action keeps (verified), each refusal a per-item `skipped` with its code:

- Scripts: a system script is read-only outside system scope (`routes/scripts.ts:1217-1218`); a
  script with active executions is not deleted (`:1233-1238`).
- Flows: delete takes only a draft that was never published, converted or run, and needs
  `automations.delete` and MFA (`routes/flows.ts:146-158`). Enable publishes a version and runs
  per-flow validation (`:279-281`); the bulk request carries each flow's version as listed, and a
  changed flow is `skipped` with `VERSION_CONFLICT` (Codex cites `services/flows/versions.ts:257-291`,
  not re-read).
- Backup jobs: a cancel whose stop signal did not reach the agent still succeeds, with a warning
  (`routes/backup/jobs.ts:771-773`); the bulk result keeps it as a per-item code.

Left out: "Retry" on backup jobs (no per-job retry route, only run-for-device and run-all,
`routes/backup/jobs.ts:224`, `:467`), and "Run" on scripts (Run picks devices for one script; several
scripts at once has no dialog to own it, rule 8).

### 3.2 Named follow-ups (not this feature)

- **Users** (disable, change role, resend invite). Every user write needs MFA and a users permission
  (`routes/users.ts:1804-1807`, `:1898-1901`, `:2447-2450`), and role grants have their own rules.
  Its own spec at full rigor (OD-8).
- **Legacy alert rules: Convert selected**, with a preview of each template group.
- **Hand-written bulk bars** (section 2) onto the shared `BulkBar` (OD-9).
- Configuration policies, Software catalog, Security Response incidents, Security recommendations:
  lower value; one issue each when asked for.

## 4. Proposed design

### 4.1 Port, do not patch

Each page in scope moves onto `ObjectList` (`components/shared/list/ObjectList.tsx:53-142`) before
it gets selection: rule 1, and rule 5's test "is the bulk bar the home list's bar?"
(`docs/agents/ui-coherence.md:71-79`). OD-7. What the core needs for objects that are not devices:

- `RowFacts` is device-shaped (`components/shared/list/types.ts:120-128`) but optional
  (`ObjectList.tsx:66`). A ticked row keeps the row itself (`useListSelection.ts:140`), so
  `gateBulkAction` falls back to `appliesTo(row)` (`BulkBar.tsx:57`). Presets pass no `getRowFacts`
  and must not set `sameOrg`, which blocks more than one row without facts (`BulkBar.tsx:66-70`).
  Scope limits use `blockedReason` (`types.ts:159`).
- The ticked targets include rows the action does not apply to (`useListSelection.ts:240-245`).
  Each preset sends only eligible ids, so the cap counts what is written.
- `MatchingSkipReason` lists device reasons only (`types.ts:177-180`). It becomes a type parameter of
  `MatchingResolution`.
- The only non-device `ObjectList` today has no selection (`components/sites/record/SitePoliciesTab.tsx:277`).

### 4.2 The bulk-endpoint contract

Every later object copies this. Shared types and per-action cap constants live in `packages/shared`
(W1), so the zod `.max()` and the web `maxTargets` read one number. `BULK_ID_LIMIT`
(`packages/shared/src/constants/index.ts:188`) is the billing cap and stays theirs.

**Request.** `POST /<resource>/bulk` with `{ action, ids, ...params }`, a zod schema discriminated by
`action`, the shape of `/alerts/bulk` and `/tickets/bulk` (`routes/alerts/alerts.ts:747`,
`routes/tickets/bulk.ts:32`). `ids` are unique, 1 to the action's cap. Software titles have no id;
their key is `{ name, vendor }`, matched case-insensitively as the status map does
(`softwareInventoryReads.ts:256`).

**"All matching".** As ruled for devices (OD-3): `POST /<resource>/query/targets { query, excluded,
action }` resolves the filter under the caller's scope with a capped read (cap + 1 rows) and returns
the eligible keys, the eligible count and skipped counts, and no keys above the cap. The bulk endpoint
then receives explicit keys. Above the cap the action is disabled with its reason; no browser
chunking (OD-4 A). Count, page and targets share one filter predicate and a stable order with a name
and vendor tie-breaker (today the order has none, `softwareInventoryReads.ts:206-228`).

**Request-level checks** (4xx, nothing written), in order:

1. The permission and scope of the per-row action, checked once.
2. `requireMfa()` where the per-row route has it. It reads a session claim
   (`middleware/auth.ts:1159-1193`), so a batch asks for MFA at most once, as one row does. No action
   in scope uses a step-up grant per row, so none uses one in bulk.
3. The per-row route's page-level gates. For software: the site-ceiling gate
   (`routes/softwareInventory.ts:125-127`), one resolved organization (`resolveOrgId`,
   `services/softwareInventoryPolicy.ts:56-77`) and the managed-org refusal
   (`routes/softwareInventory.ts:78-90`). The web pins the organization the user confirmed with
   `orgIdOverride` (`stores/auth.ts:1654`), so switching customers mid-dialog cannot move the write.
4. Schema, cap, and the body limit: 1 MiB by default (`middleware/bodyLimit.ts:326`). A cap times the
   schema's longest key must fit, or the route gets its own body rule.

**Per item.** Every id is read again under RLS, plus the per-row route's app-layer org and site
checks. An id the caller cannot see is `skipped` with `NOT_FOUND`, the same whether it is missing or
out of scope (as tickets, `routes/tickets/bulk.ts:101-105`). Items that are separate rows run through
`runBulkIsolated` (`lib/bulkOps.ts:49-84`): one short RLS transaction per item, sequential, so one
failure neither aborts nor silently rolls back the others. Software titles are the exception: one
transaction for the batch, because the write is one row per list (4.3).

**Response.** 200 once the request-level checks pass. It extends `BulkResult` (`lib/bulkOps.ts:3-9`)
with per-item results:

```ts
interface BulkActionResult<Id, Code extends string> {
  total: number; succeeded: number; unchanged: number; skipped: number; failed: number;
  skippedReasons: Partial<Record<Code, number>>;
  results: Array<{ id: Id; outcome: 'succeeded' | 'unchanged' | 'skipped' | 'failed'; code?: Code }>;
}
```

Running the same request twice gives `unchanged` for what the first run did. The web shows one
`runAction` toast with the counts and a details list of skipped and failed items.

**Audit.** The domain audit each per-row action writes today stays, one per changed item, with a
shared `batchId` in `details` (OD-6). Today patches write one summary row
(`routes/patches/approvals.ts:146-158`); tickets write each ticket's audit in the service plus one
summary per organization (`routes/tickets/bulk.ts:28`, `:154-169`).

**Caps.** Existing caps: 50 invoices, 100 alerts and tickets (`routes/alerts/schemas.ts:31`,
`packages/shared/src/validators/tickets.ts:224`), 200 vulnerabilities and network changes
(`routes/vulnerabilities.ts:102`, `routes/networkChanges.ts:46`), 500 device commands, none on patch
bulk approve (`routes/patches/schemas.ts:113`). 200 where each item is its own row; 1,000 for
software titles (OD-4 A), confirmed by the W1 body-size test.

### 4.3 Software Inventory specifics

- **Status filter.** `GET /software-inventory?policyStatus=no_policy|allowed|blocked|audit`
  (repeatable). A CTE expands `software_policies.rules->'software'` for the policies the map reads
  today (`softwareInventoryReads.ts:49-61`, partner-wide ones included for partner scope), collapsed
  to one row per lowered name and vendor. Where two policies name a title, today's map keeps whichever
  it read last (`:76-89`), even within one organization. The CTE states one order (proposed: blocked,
  then allowed, then audit) and the badge uses the same, so filter and badge agree. The badge shows
  list membership, not what a device enforces.
- **What Approve writes (OD-1 A).** Approve writes the rule with `permittedOnly: true`. The evaluator
  skips the `missing` check, the service-running check and the install path for such a rule, so an
  approved title is allowed where it is installed and asked for nowhere. Approve on a title already in
  the Default Allowlist without the flag sets the flag. The policy editor shows the flag on allowlist
  rules as "Permitted, not required"; a rule a person adds there stays required unless they tick it.
  Rules written before W1 keep today's meaning until the owner question in the plan is answered (W4).
- **Each list takes the title off the other (OD-2 C).** Approve removes the title from the Default
  Blocklist and Block removes it from the Default Allowlist, in the same transaction, for the row and
  the bulk action alike. A bulk "Add to policy..." action is a later addition, not built here.
- **Bulk write.** `POST /software-inventory/bulk { action: 'approve' | 'deny' | 'clear', titles }`
  writes where the row action writes (OD-2). The placement check is per list, not per title
  (`services/softwarePolicyCoverage.ts:134-140`), so a 409 "would not apply" refuses the whole
  request, nothing written, with the row's message (`SoftwareInventory.tsx:269-270`). Then one
  locked read-modify-write of the list for all titles (the row's lock: `softwareInventoryPolicy.ts:428-442`),
  one re-link (`:510`), one row per title in `software_policy_audit` and in the audit log. The
  response keeps the row action's `overrides` and `defaultConfigPolicyLink` fields
  (`SoftwareInventory.tsx:272-292`).
- **First creation race.** Two first-time Approve and Block calls in one organization can both pass
  the placement check (`softwarePolicyCoverage.ts:128-132`, a known gap). Bulk makes that likelier, so
  W1 serializes the first creation of either default list per organization (a transaction-scoped
  advisory lock keyed by organization; inferred to need no schema change).
- **Clear** removes titles from the two default lists only (`softwareInventoryPolicy.ts:670-682`). A
  title another policy still names keeps that status, reported per item as `GOVERNED_BY_OTHER_POLICY`.
- **Organization.** In "All organizations" the bulk actions are disabled: "Choose an organization to
  change its software lists" (OD-5).
- **Remove (#8959) seam.** This feature ports the titles table to `ObjectList` in W2 and owns its
  action registry. The #8959 spec (`docs/superpowers/specs/vuln-patch/2026-12-19-software-inventory-remove-spec.md`
  on branch `spec/8959-software-inventory-remove`) adds "Remove from devices", "Keep removing" and
  "Stop removing" to that registry, a status line under the badge, and a per-rule `autoRemove` flag on
  blocklist rules. Two extension points keep the features apart:
  - **Actions and status lines:** `components/software/titles/registry.ts` exports
    `SOFTWARE_TITLE_ACTION_PROVIDERS` and `SOFTWARE_TITLE_STATUS_LINES`. #8959 adds one entry to each,
    from files of its own; it does not edit the port (`SoftwareInventory.tsx`) or this feature's
    providers.
  - **Rule keys:** `packages/shared/src/validators/softwarePolicyRules.ts` (created in W1) holds the
    one rule schema the API route, the AI tool schema and the normalizer read. Mode-only keys sit in two
    marked blocks: allowlist keys (`permittedOnly`, this feature) and blocklist keys (`autoRemove`,
    #8959), each listed once in `MODE_ONLY_RULE_KEYS`.
  If #8959's web wave is ready before W2 merges, it waits for W2; W2 needs no API change, so it can
  run first.

## 5. Tenancy and data model impact

**No new table, no new column, no RLS policy change, no cascade or export registration.** Checked
against the design: writes go to tables that exist and are scoped today (`software_policies`,
`software_policy_audit`, the audit log, scripts, flows, monitor definitions, backup jobs) through the
services the per-row routes use. `batchId` goes in the audit row's existing `details`. The status
filter is a read under the request's RLS context with today's org, site and partner-wide conditions
(`softwareInventoryReads.ts:55-60`, `:169-178`). OD-1 A adds a key inside the existing `rules` JSON,
not a column; `rules` is already `excludedOpen` in the export policy
(`services/tenantExportPolicyRegistry.ts:1028`). The only migration is W4's, which is gated on the
owner question about existing approvals and changes values inside `rules`, not the schema. If a wave
finds it needs a table, it rewrites this section under
`docs/agents/tenancy-rls.md` first. Per-item tenancy is part of the contract (4.2).

## 6. Out of scope

| Gap | Owner |
|---|---|
| Run script and uninstall from the Software Inventory drawer | #13115, #8959 |
| Remove software from devices in bulk | #8959 |
| Fleet posture bulk actions and sorting | #10758 |
| Bulk edit tags and custom fields on devices | #8833 |
| Device groups as the saved set; group targets | #13117 |
| Old device list behaviour still to carry over | #14448 |
| Bulk Lock offered but refused | #14375 |
| Bulk Send message gating | #14587 |
| Users bulk actions; legacy rule bulk convert; hand-written bars to the shared bar | follow-ups, 3.2 |
| Server-held selection snapshot and server batching | shared list OD-3/OD-4 later target |

## 7. Open Decisions

### Rulings (owner, 2026-12-19)

| | Outcome | How decided |
|---|---|---|
| OD-1 | **A.** Approved means permitted, not required. Approved titles get a flag in the allowlist rule (`permittedOnly`) that the compliance check skips for "missing". It lands in the first API wave (W1), before bulk Approve ships. What happens to approvals made before W1 is an open owner question in the plan (W4). | ruled by the owner |
| OD-2 | **C.** Bulk writes go to the organization's Default Allowlist and Default Blocklist, as the row buttons do. Approve and Block each remove the title from the other list. A bulk "Add to policy" action is a later addition, not built here. | ruled by the owner |
| OD-3 | **B.** Ticked rows plus "all N matching", resolved on the server. | author and independent read agreed |
| OD-4 | **A.** 1,000 titles per request, pending a body-size test in W1. | author and independent read agreed |
| OD-5 | **A.** In the all-organizations view, bulk actions are disabled until one organization is chosen. | taken as recommended |
| OD-6 | **A.** One audit row per item, with a shared batch id. | author and independent read agreed |
| OD-7 | **A.** Each page moves onto the shared list first. Already decided by ui-coherence rule 5 and decision D8. | already decided |
| OD-8 | **A.** Users are out of this feature and get their own spec at full rigor. | ruled by the owner |
| OD-9 | **A.** The existing hand-written bulk bars (Alerts, Patches, Tickets and others) move later, in the page review; this feature adds the shrink-only guard now. | taken as recommended |
| OD-10 | **A.** #7947 is done after the last wave of this feature (W8). Moving Alerts onto the shared list is tracked by the page review. W1 changes the closing condition in the shared list plan to say so. | ruled by the owner |

The decision text below is kept as the record of the options.

Codex (`gpt-6.3-astra`, read-only, `xhigh`) read the author's positions independently; section 9
records agreements and disagreements.

**OD-1. What "Approve" means for a software title.** Approve adds the title to the organization's
Default Allowlist, and an allowlist treats every listed title as required: each device without it gets
a high-severity "missing" violation (`softwarePolicyService.ts:458-476`). So approving many titles
marks nearly every device non-compliant. **A.** Approved titles are permitted, not required: Approve
writes the rule with a "permitted only" flag inside the existing rules JSON, and the evaluator skips
the missing check for it. Entries written before stay as they are unless a backfill is chosen. **B.**
Keep today's meaning. **C.** Ship bulk Block and Clear only; bulk Approve waits for A. **Recommend A,
in W1 before bulk Approve:** it is what the reporter means by "approve", and without it bulk Approve
does harm. A backfill of existing inventory approvals is a separate call.

**OD-2. Where bulk Approve and Block write.** **A.** The organization's Default Allowlist and Default
Blocklist, as the row action. **B.** A software policy picked in the dialog. **C.** A now, "Add to
policy..." later. **Recommend C:** the bar and the row then cannot disagree. Part of it: today Approve
does not take a title off the Default Blocklist (`softwareInventoryPolicy.ts:428-442`), so a title can
sit in both. Recommend that Approve and Block each remove the title from the other default list in
the same transaction, for the row and the bulk action alike.

**OD-3. How far a selection reaches.** **A.** Ticked rows only, kept across pages. **B.** A plus "all
N matching" resolved on the server into keys, as devices do. **C.** Write "all matching" by filter in
one server transaction, with no cap. **Recommend B:** it is the ruled device pattern, and the
confirmation can show what will change before it does.

**OD-4. The cap on software titles per request.** One request is one write per list, so the cap is
bounded by the 1 MiB request limit and by review, not by the database. **A.** 1,000: the reporter's
3,616 titles take at least four filtered batches, and a filter that splits them neatly is not
guaranteed. **B.** 500, the device command cap. **C.** No cap, "all matching" resolved and written on
the server. **Recommend A,** confirmed by a body-size test in W1.

**OD-5. Bulk writes with "All organizations" selected.** Default lists belong to one organization.
**A.** Disabled with a reason until one organization is chosen; the row action already needs one
(`softwareInventoryPolicy.ts:76`). **B.** Fan out to the Default list of every organization where
the title is installed. **Recommend A:** B changes many customers' policies in one click with no
per-row equivalent; it can be its own action later.

**OD-6. Audit granularity.** **A.** Each per-row audit kept, one per changed item, with a shared
`batchId`. **B.** A plus one summary per organization (tickets). **C.** One summary row only
(patches). **Recommend A:** "who blocked this title" must not depend on whether it was done alone.

**OD-7. Port each page to the shared list, or add checkboxes to the existing tables.** **A.** Port
first. **B.** Checkboxes and a page-local bar now, port later. **Recommend A:** rules 1 and 5; B adds a
selection model that has to be removed again.

**OD-8. Users bulk actions in this feature.** Disable, change role and resend invite touch sign-in and
permissions. **A.** A separate spec at full rigor. **B.** A last wave here. **Recommend A:** the review
is different, and user lists are short enough that row actions are not a burden.

**OD-9. When the existing hand-written bulk bars move to the shared bar.** **A.** Later, a wave per
page group in the page review feature (ui-coherence D8), with a guard here so no new hand-written
selection appears. **B.** In this feature. **Recommend A:** they work today; this feature is for lists
with no selection.

**OD-10. When #7947 closes.** The shared list plan keeps #7947 open "until alerts, scripts and
software rows have presets" (`docs/superpowers/plans/web-ui/2026-12-11-shared-list-component.md:151`).
Alerts already have selection, on a hand-written bar. **A.** Close when W6 ships; change the plan
line to drop Alerts, which move with OD-9. **B.** Keep the plan's condition and add an Alerts port
wave here. **C.** Close when W2 ships, the reporter's case, and track the rest under #13119.
**Recommend A:** the reporter asked for lists with no selection, and Alerts has one.

## 8. Test and rollout notes

Each wave ships alone. In a wave the API PR merges before the web PR.

- **W1, API: Software Inventory.** Shared `BulkActionResult` type and caps in `packages/shared`.
  OD-1 flag and evaluator change, with compliance worker tests. `policyStatus` filter, `/query/targets`,
  `/bulk`, the first-creation lock. Route tests for every check in 4.2 and every outcome; a placement
  409 writes nothing; a re-run is all `unchanged`; a body at the cap fits the limit. RLS integration
  test: two partners and two organizations; titles keyed from another organization are `NOT_FOUND`; a
  partner-wide policy shows in the filter for partner scope only.
  W1 also adds the shared rule schema (4.3, Remove seam), the cross-list removal for the row actions
  (OD-2 C), and the one-line change to the shared list plan's closing condition for #7947 (OD-10).
- **W2, web: Software Inventory port.** `ObjectList` with a server source over today's
  `GET /software-inventory`, the title action registry with today's row actions, Clear through
  `runAction`, no row selection yet. Needs no API change, so it can merge before W1. Generic skip
  reason in `MatchingResolution`.
- **W3, web: Software Inventory bulk.** Status filter, ticks, "all matching", bulk bar, results toast,
  organization pinned, "Permitted, not required" in the policy editor.
- **W4 (owner-gated): existing approvals.** A migration that marks existing approvals as permitted, if
  the owner chooses one of the conversion options in the plan.
- **Guard (W2).** New guard `no-new-handwritten-selection` (a file outside
  `components/shared/list/` that draws row checkboxes over a selection set), sharing
  `uiCoherenceGuard.ts`, with today's files as a shrink-only baseline in `lib/__tests__/baselines/`
  that also fails on stale entries. Playwright (`data-testid`, W3): filter "No policy", select all
  matching, approve, see the counts.
- **W5 Scripts, W6 Flows, W7 Monitors, W8 Backup jobs.** Each: the bulk endpoint on the contract, then
  the port. A port that removes a page's local date formatting removes the file from
  `no-locale-date-time.txt` (ScriptList is line 35); W7 removes MonitorsListPage from
  `no-handwritten-tablist.txt` (line 13) if its tabs move to the shared strip.
- **Guard ratchet.** No guard covers hand-written tables of other objects today; the device guard
  (`no-new-device-tables.txt`, 6 entries) has none in scope. Software Inventory has no selection, so it
  is not in the new baseline; the baseline shrinks with OD-9.
- **Scenarios.** After W3, rerun ui-coherence S3 for the titles list and record it.
- **Release notes.** W3: "Software Inventory: filter by policy status; select titles and approve,
  block or clear them together." W1: "A title approved from Software Inventory is allowed, no longer
  required on every device. Approving a title takes it off the Default Blocklist, and blocking takes
  it off the Default Allowlist." W4 states what happened to approvals made before.

## 9. Advisor quorum (codex)

Codex read the code itself; its citations were re-read where this spec relies on them, and the rest
are marked "Codex cites".

**Agreed:** default lists with one placement check and one locked write (OD-2); one organization and
the existing gates (OD-5); the OD-3 targets pattern (OD-3); status in SQL; the envelope of the
contract; port first (OD-7); Users as a follow-up (OD-8); the guard.

**Changed because of the review** (each checked): OD-1 added (allowlist `missing` violations,
`softwarePolicyService.ts:458-476`); per-item work through `runBulkIsolated`, not a shared request
transaction; the first-creation race; the organization pinned with `orgIdOverride`; the 1 MiB body
limit; a stable tie-breaker; deterministic status order even within one organization; `sameOrg` and
eligible-only targets; flow enable versions and draft-only delete; legacy rule convert moved out (it
converts template siblings); the backup stop warning kept; `BULK_ID_LIMIT` left to billing.

**Disagreed:** Codex holds that the shared list plan's condition (an Alerts preset before #7947
closes) should stand or be changed explicitly. The author recommended changing it (OD-10 A); the owner
ruled A on 2026-12-19, and W1 changes the plan line explicitly. Codex called the 1,000 cap
provisional; it stands pending the W1 body-size test (OD-4).
