---
title: Assign configuration policies by dynamic device group
status: Draft for the owner's review. Code claims checked against main 0f2244aa67 (2026-12-19)
date: 2026-12-19
issues: "#8957 (this spec)"
related: "#13119 (parent epic), #10498 / #10521 (partner-wide groups), #7414 (tag filter, held on precedence), #9179 / #9215 (group exclusion), #9900 / #13824 (reviewed membership), #13117 / #13184 (groups absorb saved filters), #13453 (save as group in target pickers), #13852 (one device list), #13870 (group evaluation cost)"
---

# Assign configuration policies by dynamic device group

## 1. Problem

#8957 asks that a configuration policy reach "the Windows workstations that are POS PCs" or "the
devices with this software", not only an organization, site, group or device narrowed by role and OS.
Most of that already works through dynamic device groups, but the policy editor does not show it:
the **Applies to** picker can only choose an existing group, it cannot build a rule or save one in
place, and nothing tells the user how many devices one assignment reaches or how a group assignment
ranks against site and organization assignments.

## 2. Ruling this spec records

**The owner ruled (2026-12-19): #8957 is met by assigning a configuration policy to a dynamic device
group.** There is one saved set of devices, the device group. No second filter object is added to an
assignment, and `config_assignments_unique (config_policy_id, level, target_id)`
(`apps/api/src/db/schema/configurationPolicies.ts:226`) stays as it is. Configuration tables follow
the partner-wide-first rule (`docs/agents/tenancy-rls.md:94-106`).

This ruling supersedes the following text. Those docs and issues are not edited here; readers should
treat these passages as replaced by this section.

- #10498, owner ruling on OD1: "(C′) stays with #8957 as the complementary per-assignment mechanism".
- #8957 body, "Proposed Solution" (a device filter on the assignment, relaxing the unique index) and
  its comments: "Accepted, needs a spec: assignment-level filters, relaxing `config_assignments_unique`",
  "this issue owns the assignment filter and the resolvers", and "it remains the per-assignment filter,
  complementary to a reusable group, as ruled in #10498".
- #7414 body: a tag column on the assignment. A tag rule on a partner-wide group replaces it (§3);
  whether #7414 closes depends on Decision 1.
- `docs/superpowers/specs/devices/2026-12-04-device-groups-absorb-saved-filters-spec.md:6` (frontmatter
  "#8957 (per-assignment filters)") and `:383` ("Per-assignment filters (#8957), complementary as ruled
  in #10498").
- `docs/superpowers/specs/devices/2026-12-06-reviewed-group-membership-and-multiple-triggers-spec.md:570`.
- `docs/superpowers/specs/config-policy/2026-11-21-config-policy-ux-reshape-spec.md:143` and `:261`, and
  `docs/superpowers/plans/config-policy/2026-11-21-config-policy-ux-reshape.md:1526` ("the filter row
  leaves room for tag and dynamic filters").
- `docs/superpowers/plans/web-ui/2026-12-11-shared-list-component.md:150` ("the assignment's filter"):
  the preview it describes now reads the assignment's group (§5.2).
- `docs/superpowers/plans/monitoring/2026-10-24-monitor-deploy-device-targets.md:25`: "dynamic assignment
  filters beyond role/OS" now means group targets.

## 3. What is already delivered

Each original ask, what answers it today, and where. "Verified" means read at 0f2244aa67.

| Ask in #8957 | Delivered by | Evidence (verified) |
|---|---|---|
| Target by tags, custom fields, hostname, site, device function, installed software | A dynamic device group rule on any of those fields | `apps/api/src/services/filterFieldCatalog.ts:49-124` (custom fields `:133-143`); web `apps/web/src/components/filters/filterFields.ts:26-109` |
| Assign a policy to that set | Device group is an assignment level, below device and above site | enum `configurationPolicies.ts:77-83`; ranking `apps/api/src/services/configurationPolicy.ts:260-266` |
| Same for partner-wide policies across organizations | Partner-wide groups (#10521); a partner-wide policy may target its partner's groups and any of its organizations' groups, an org policy only its own org's groups, enforced in the database | `apps/api/migrations/2027-01-12-200200-config-assignment-partner-device-group-targets.sql:93-118` |
| "Windows workstations not in POS" | `groupId` does not equal / is not one of, compiled as `NOT EXISTS`; self-reference and cycles refused on save (#9179, #9215) | `apps/api/src/services/filterEngine.ts:546-570`; `apps/api/src/services/groupFilterRefs.ts:20-46, 96-106` |
| Tag-based groups refused as policy targets | No longer a blanket refusal. Protective features (patch, monitors) apply through the group's stored members; execution features apply on devices a person admitted (#13824) | `configurationPolicy.ts:4466-4505`; `apps/api/src/services/executionGroupMembers.ts:264-293` |
| Warn before saving when a feature will not apply | The policy picker shows which features skip a picked group | `apps/web/src/components/configurationPolicies/appliesTo/TargetPicker.tsx:116, 229-232`; `POST /groups/execution-verdicts` (`apps/api/src/routes/groupsExecution.ts:47-72`) |
| A device picks the policy up or drops it when its attributes change | Group membership re-evaluates on device changes (§4.3), with evaluation state and Refresh (#13420) | `apps/api/src/jobs/orgGroupEvaluationJobs.ts:1-24` |
| Role and OS shortcuts keep working | `role_filter` / `os_filter` narrow any assignment row, group rows included | `configurationPolicies.ts:219-220`; `apps/api/src/services/featureConfigResolver.ts:220-247` |
| Every resolver honours it | A group assignment is an existing level, so every resolver that reads assignments already resolves it; no new predicate to land in about 20 call sites | `grep "device_group: 4"` lists the level-ranking copies (verified, 12 files) |
| Several slices of one organization | One group per slice, each its own assignment; the unique index is not in the way | `configurationPolicies.ts:226` |

**Steps a user follows today** (verified in code, not walked in a browser for this spec): build the
filter on the Devices list, **Save as group** (or create it under Devices > Groups); open the policy,
**Applies to**, level **Device group**, pick the group, set priority if two groups overlap, Apply.

## 4. Users and scope

### 4.1 Who

- **Partner (MSP) users with full organization access** edit partner-wide policies and create
  partner-wide groups (`canManagePartnerWidePolicies`, `apps/api/src/services/partnerWideAccess.ts:26-29`).
- **Organization users and partner users with selected access** edit org-owned policies and create
  org groups. Both need `devices:write` and MFA, which is the gate for policy writes too
  (`apps/api/src/routes/configurationPolicies/assignmentsApply.ts:72, 97-102`;
  `apps/api/src/routes/groups.ts:669-685`).

### 4.2 What partner-wide groups cannot do

A partner-wide group's rule cannot reference a group or an organization
(`groupFilterRefs.ts:148-164`), so "not in POS" exclusion works only in an org group. A partner-wide
policy can still target that org group, inside that organization.

### 4.3 Freshness the user gets today

Not changed by this spec, and #13870's work is not re-planned here. An org group re-evaluates when a
device change names a field its rule uses (heartbeat fields, tags, site moves, role changes, status
transitions), when the software sweep runs for software rules, within 15 minutes for time-relative
rules, and on **Refresh** (`POST /groups/:id/evaluate`, once per minute per group)
(`orgGroupEvaluationJobs.ts:1-7`; device-groups spec §4.8). Org groups have **no periodic full sweep**:
#13186 was cancelled after its benchmark. Partner-wide groups also have a 6-hourly sweep
(`apps/api/src/jobs/partnerGroupEvaluationJobs.ts:262-264`). Inferred, not checked: a device reads the
new membership at its next configuration fetch.

## 5. Proposed design

### 5.1 Create a group from the policy picker

`TargetPicker` gains **New group from a filter** on the Device group level. It opens the existing
`DeviceGroupFormDialog` (`apps/web/src/components/devices/DeviceGroupFormDialog.tsx:118-131, 208-236`),
which already has the filter builder, the live match preview and the owner choice. On save the new
group is picked as a target in the draft, as if the user had chosen it from the list, and its execution
notice appears (`TargetPicker.tsx:197-201, 229-232`). Pattern and gating are copied from #13453 in
`apps/web/src/components/filters/DeviceTargetSelector.tsx:313-345, 525-560`, including
`PartnerGroupCreateGate`. No new endpoint: the dialog calls `POST /groups`.

- Shown only with `devices:write` (Decision 2). The server stays authoritative.
- Owner follows the picker's context (Decision 3), and the button says which: **New partner-wide
  group** (`partnerOnly`) on a partner-wide policy with no organization chosen; **New group in
  <organization>** (`ownerOrgId`) inside a chosen organization or on an org policy. The owner comes
  from the picker's chosen organization, never the global organization switcher.
- The dialog opens in dynamic mode with an empty rule.
- A group created and then not applied stays a group. The dialog says it is saved under Devices >
  Groups; the policy draft only holds the assignment.
- A new partner-wide group starts with 0 members and is evaluated after commit
  (`apps/api/src/services/deviceGroupSave.ts:1092-1093`); its row shows "Evaluating" from the group's
  evaluation state until the first result.
- Site-restricted users: an org group create needs a permitted `siteId` (`groups.ts:750-752`). The plan
  checks whether the dialog supplies one for such a user; if not, W2 hides the button for them rather
  than offering a save that answers 403.

### 5.2 Per-assignment preview

Each row in **Applies to** shows how many devices it reaches, as a link that opens the Devices list on
that set (`docs/agents/ui-coherence.md` rule 5). No new API (Decision 5): the web composes
`POST /devices/query` (`apps/api/src/routes/devices/query.ts`; schema
`packages/shared/src/validators/deviceList.ts:74-106`) with `includeTotal` and the smallest page:

- scope from the row: organization `orgIds`, site `siteIds`, device group `groupIds`, partner none
  (every organization the user can see); a device row needs no query;
- the row's role and OS as `deviceRole in` / `osType in` conditions;
- the link is `openInDevicesHref` with the same filter
  (`apps/web/src/components/devices/list/DeviceListView.tsx:351-359`).

For a device group the count is the group's stored members, which is what the Devices list shows for
it. When the group is reviewed and the policy has features that run on the device, the row adds the
admitted count from the verdict read it already makes
(`packages/shared/src/types/deviceGroupExecution.ts:31-51`): "42 devices in this group; features that
run on the device apply to the 30 admitted". That number is group-wide; on a stored row that also has
role or OS, the plan checks whether the list's admission projection
(`apps/api/src/services/deviceListQuery/projections/admission.ts`) can narrow it, else the line says
"in this group". Counts say "devices you can see", like `ReachCount.tsx`.

Known differences from whole-policy reach, stated in the row's tooltip rather than hidden: reach counts
a reviewed group's admitted devices that no longer match the rule (they have no membership row,
`executionGroupMembers.ts:253-258`), and monitors that act on the device follow admission while
detect-only monitors use stored members (`apps/api/src/services/monitors/monitorResolver.ts:36-44`).
Inferred, the plan checks: the list scope and `resolveAssignmentDevices`
(`apps/api/src/services/configPolicyAssignmentDevices.ts:120-130, 256-266`) apply the same exclusions
(ephemeral devices verified in both; the partner holding organization not checked in the list).

### 5.3 Copy that explains precedence

The panel's legend already says "Most specific wins, per feature: Device › Device group › Site ›
Organization › All organizations" (`AppliesToPanel.tsx:380-382`). Add, on the Device group level of
the picker and on group rows: "A device group assignment outranks site and organization assignments,
including other policies' assignments, for the features this policy sets. Between two groups, the lower
priority number wins." The existing "Outranked on N devices" read (`GET /:id/precedence`,
`apps/api/src/routes/configurationPolicies/precedence.ts:20-40`) is unchanged.

### 5.4 Role and OS on group rows

Per Decision 4: on a device group row the role and OS editor is not offered for a new row; a stored row
that has values keeps showing them, editable and removable, with "Add role or OS to the group's rule
instead". Other levels keep the editor. The columns stay. Today, role or OS on a group row narrows the
group's members (both must match: `configPolicyAssignmentDevices.ts:256-266`).

### 5.5 Site exclusion

Per Decision 7: `siteId` gains `notEquals` and `notIn` (today `equals` and `in` only:
`filterFieldCatalog.ts:124`, `filterFields.ts:108`). `site_id` is NOT NULL
(`apps/api/src/db/schema/devices.ts:19`), so the generic operator (`filterEngine.ts:965-1012`) is
correct, and `siteId` is server-controlled, so the execution tier does not change. `notIn` with an
empty list compiles to TRUE (`filterEngine.ts:1003-1009`), so the save refuses an empty site exclusion
instead of matching every device.

## 6. Tenancy and data model impact

- **No table and no column is added, changed or removed.** No migration.
- `config_policy_assignments` has no owner columns. It is a child of `configuration_policies`, which is
  `org_id` XOR `partner_id` (`configurationPolicies.ts:95-99`); the target-owner rules are the database
  function in §3. `device_groups` is also XOR (`apps/api/src/db/schema/devices.ts:798-805`).
- Partner-wide first: both tables this feature reads and writes are already dual-owner. No org-only
  table is introduced, and none of the cascade, merge or export registrations change.
- Every read runs in the caller's request context under RLS: the device query, the verdict read and
  group create already do.
- Settings rule 9: no setting is added. Places a saved device set for a policy is configured: 1 before
  (Devices > Groups), 1 after (the same group, also created from the picker).

## 7. Out of scope

- A filter on the assignment, or relaxing `config_assignments_unique` (ruled out, §2).
- A periodic sweep for org groups and group evaluation cost: #13186 (cancelled), #13870 and its
  follow-ups.
- Dropping `saved_filters` (#13195) and legacy trigger columns (#13842): not re-planned.
- Reviewed membership, the execution judge and its picker notice (#13824); the shared device list
  (#13852); groups absorbing saved filters (#13184): this spec only uses what they shipped.
- Removing `role_filter` / `os_filter`, and the AI tool `apply_configuration_policy` arguments.
- Partner-wide groups for org-owned policies (#10498 OD2 stands).
- Software version or vendor remediation flows (#10498 thread).

## 8. Open Decisions

Advisor quorum: Claude formed the positions below first; Codex (`gpt-6.3-astra`, high, read-only) then
gave an independent read from the same code pointers, without Claude's recommendations. It agreed on
1, 2 and 3 and disagreed on 4, 5 and 7; both positions are recorded there. Its risk notes (initial
evaluation, site-restricted create, admitted devices outside membership, monitor kinds, empty site
exclusion) were checked and folded into §5.

1. **Precedence of a group assignment used as a slice of an organization.** A group assignment ranks at
   device group level: above every site and organization assignment, including those of other policies,
   for each feature the policy sets. A filtered organization assignment, had it existed, would have ranked
   at organization level. #7414 is held open on this. Options: (a) accept device group rank; priority
   orders assignments within the level; the copy in §5.3 explains it; close #7414 as delivered by a
   partner-wide group with a tags rule; (b) add a per-assignment "rank as" level, a new column on
   `config_policy_assignments` read by all 12 files that copy the level ranking; (c) keep (a) and add a "ranks
   above" line to each row showing which other policies it outranks. **Recommend (a)**: a slice of an
   organization is usually meant to override the organization default (the POS case), the ranking is
   one documented rule, and (b) makes where a row lives and how it ranks disagree in twelve files.
2. **Who may create a group from the policy picker.** Options: (a) the Device Groups page gate:
   `devices:write` with MFA, plus `canManagePartnerWidePolicies` for a partner-wide group; (b) narrower,
   for example only users who can also edit every policy the group could be assigned to. **Recommend
   (a)**: the same people can already create the group one page away and assign it here, and policy
   writes use the same permission.
3. **What a partner-wide policy's picker creates.** Options: (a) follow the picker: a partner-wide group
   when no organization is chosen, an org group inside a chosen organization; (b) always partner-wide;
   (c) always ask in the dialog. **Recommend (a)**: it matches the list the user is looking at, and
   exclusion of another group works only in an org group (§4.2).
4. **`role_filter` and `os_filter` on assignments.** Today they narrow any row, group rows included.
   Options: (a) keep as they are on every row; (b) keep the columns, stop offering them on new group
   rows, keep existing values visible and editable (§5.4); (c) also plan their removal. **Recommend
   (b)**: two places to narrow one group is the second filter object the ruling excludes, and a group
   row then reaches exactly the group's Devices list set. Organization, site and partner rows still need
   role and OS, so (c) is not proposed. **Codex: (a)**, because one shared group can serve several
   policies that each want a different role or OS restriction; present them as optional extra
   restrictions with explicit "and" wording. The trade-off is one group per restriction under (b)
   against two places to narrow a set under (a).
5. **Per-assignment preview.** Options: (a) count plus link, composed on the web from
   `POST /devices/query`; for a reviewed group, stored members plus the admitted count when the policy
   has features that run on the device; (b) the same with up to three device names before the link;
   (c) a new API route built on `resolveAssignmentDevices`, matching whole-policy reach exactly.
   **Recommend (a)**: the count and the list it opens are one query, so they cannot disagree, and the
   group dialog already shows sample devices while the rule is built. **Codex: (c)**, with a few sample
   names, reusing the reach visibility check (`apps/api/src/services/configPolicyReach.ts:194-198`), so
   ownership, exclusions and reviewed-group semantics live in one place on the server; it would show
   three numbers for a reviewed group (targeted, admitted, stored). The cost of (c) is a count that can
   differ from the Devices list the link opens.
6. **What to tell the reporter.** Options: (a) post the comment drafted with this spec now (each ask and
   its steps), and close #8957 when Waves 2 and 3 are in a release; (b) close #8957 now as delivered by
   groups and track Waves 1 to 4 under a new issue; (c) leave it until everything ships. **Recommend
   (a)**: the reporter gets the working steps today, and the issue closes with the piece they asked for
   (preview and in-place rules).
7. **Site exclusion.** Options: (a) add `siteId` does not equal / is not one of in this feature (Waves
   1 and 4); (b) leave it; a user can list the other sites with "is one of". **Recommend (a)**: it is
   small, server-controlled, and lists of sites go stale when a site is added. **Codex: (b), defer**:
   group exclusion already covers the exclusion the reporter asked for, and site negation should come
   with a named site selector and a refusal of an empty list (folded into §5.5 if (a) is chosen).

## 9. Wave plan

Each wave is one PR, independently shippable, API before web. Every web wave adds its strings to all 8
locales (`en`, `de-DE`, `es-419`, `fr-CA`, `fr-FR`, `it-IT`, `pt-BR`, `tr-TR`) at distinct keys, and runs
`pnpm pre-pr`, `apps/web/src/lib/i18n/localeParity.test.ts`, `translationCoverage.test.ts`,
`apps/web/src/lib/__tests__/no-silent-mutations.test.ts` and `no-new-device-tables.test.ts`.

| Wave | Content | Files owned | Tests |
|---|---|---|---|
| W1 (API) | `siteId` notEquals / notIn (Decision 7) in the catalog and the device list compiler | `apps/api/src/services/filterFieldCatalog.ts`; `apps/api/src/services/deviceListQuery/filter.ts` and `classes.ts` only if they gate operators | `filterEngine.test.ts` (both operators, empty list); `deviceListQuery/run.test.ts`; `routes/groups_get_create.test.ts` (a group saved with the rule) |
| W2 (web) | Picker create-in-place (§5.1) and precedence copy (§5.3) | `appliesTo/TargetPicker.tsx`, new `appliesTo/CreateGroupTarget.tsx`; `locales/*/policies.json` keys under `targetPicker.createGroup*`, `targetPicker.groupPrecedence` | `TargetPicker.test.tsx`: hidden without `devices:write`; partner-wide dialog with no org, `ownerOrgId` inside an org; created group is picked and its notice shows; `TargetPicker.verdict.test.tsx` |
| W3 (web) | Per-assignment preview (§5.2) and role/OS on group rows (§5.4) | `appliesTo/TargetRow.tsx`, `appliesTo/AppliesToPanel.tsx`, new `appliesTo/useAssignmentPreview.ts` and `AssignmentPreview.tsx`; `locales/*/policies.json` keys under `appliesToPanel.preview*`, `appliesToPanel.roleOsOnGroup*` | `useAssignmentPreview.test.ts` (scope per level, role/OS to conditions, empty role list counts 0, partner row); `TargetRow.test.tsx` (link href, admitted line, role/OS hidden on new group row, kept on stored row); `AppliesToPanel.test.tsx` |
| W4 (web + docs) | `siteId` operators in the web catalog; docs | `apps/web/src/components/filters/filterFields.ts`; `apps/docs/src/content/docs/features/configuration-policies.mdx`, `device-groups.mdx`; release note draft | a FilterBuilder test that site offers the two operators; docs build |

Order: W1, then W4 (needs W1); W2 and W3 in either order (distinct files; distinct locale keys).

## 10. Test and rollout notes

- **Rigor:** no migration, no tenancy change, no auth change: red test first, typecheck, targeted
  tests, one review round. W1 touches the filter compiler, so it also runs the group integration
  suites listed for `filterEngine` in `.github/scripts/integration-suites.txt`.
- **No behaviour change on upgrade:** stored assignments, including group rows with role or OS, resolve
  exactly as before. W3 only changes what the editor offers.
- **Browser check before close:** create a group from the picker on an org policy and on a partner-wide
  policy, Apply, open the row's count and compare with the Devices list; a reviewed group shows both
  counts.
- **If Decision 5 goes to (c),** W3 gains an API half first: `POST /configuration-policies/:id/assignments/preview`
  in `apps/api/src/routes/configurationPolicies/` on `resolveAssignmentDevices` with reach options,
  `devices:read`, caller context; its route test proves a site-restricted caller counts only its sites.
- **If Decision 7 goes to (b),** W1 and the W4 catalog line drop out.
