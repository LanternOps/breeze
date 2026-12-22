---
title: What applies to a site and what runs on it
status: Draft, open decisions in §8
date: 2026-12-22
issues: "#14513 (this spec)"
epics: "#13118 (usability priority 1: working across customers with fewer clicks)"
related: "2026-12-19-site-record-starting-point-spec.md (D8 and D12 asked for this follow-up)"
---

# What applies to a site and what runs on it

**Evidence.** Facts are from reading `origin/main` at `da4c4ecc95`. Every cited `path:line` is **verified** (the
author read it) unless marked **inferred**. API paths are relative to `apps/api/src/`, web paths to `apps/web/src/`,
unless they start with `apps/`, `packages/` or `docs/`. Nothing was checked in a browser. Query times are from a
scratch database (§3.4).

**Binding rules** (`docs/agents/ui-coherence.md`): 10, 13 and scenario S2 are the contract; 1, 2, 3, 5, 7, 9, 11, 12
and 15 also bind. The site page lives under `pages/settings/`, so `docs/agents/settings.md` rule 9 applies to its PRs.

## 1. Problem

A technician opens a site and asks: what governs the devices here, and where does it come from? The Policies tab
answers only part of that. It lists the configuration policies assigned **at** the site, and says so
(`components/sites/record/SitePoliciesTab.tsx:39-44`, `:257`). It leaves out:

- configuration policies inherited from the partner and the organization, and those assigned to a device group that
  has devices at the site;
- flows, scheduled scripts and software deployments that reach the site's devices.

So an empty tab can sit on a site that ten policies govern. The only read of what is in effect is per device
(`routes/configurationPolicies/resolution.ts:103-130`).

## 2. What exists

### 2.1 How a configuration policy reaches a device

- An assignment has a level (partner, organization, site, device group, device), a target, a priority and optional
  role and OS filters. It is indexed on `(level, target_id)` (`db/schema/configurationPolicies.ts:213-227`).
- **The closest level wins, per feature.** Order: device, device group, site, organization, partner; then lower
  priority number; then older assignment (`services/configurationPolicy.ts:260-266`, `:4411-4418`). The first match
  for each feature type wins (`:4516-4531`). A policy can lose Patch and still win Backup.
- **Some features have rules of their own.** Monitors add up across levels by default (`services/monitors/monitorResolver.ts:20-33`,
  `:153-186`). Backup combines legal hold and immutability over every matching policy (`services/featureConfigResolver.ts:3114-3136`).
  Warranty prefers the higher priority number (`services/warrantyPolicyResolution.ts:42-55`). Device lifecycle reads only partner and
  organization assignments (`services/deviceLifecyclePolicy.ts:85-92`). An automation link with nothing live in it is passed over
  (`services/configPolicyAutomationRows.ts:22-37`).
- Warranty, Helper, Privileged Access and OneDrive take no account of role and OS filters
  (`warrantyPolicyResolution.ts:40`, `services/helperSettings.ts:165`, `routes/agents/helpers.ts:3825`, `:4092`).
- Only `active` policies count. The owner must be the device's organization or its partner (`configurationPolicy.ts:4356-4364`).
  A policy carries its parent's features where it has none of its own (`:4365-4370`).
- A device in the partner's holding organization gets nothing from the partner (`:4221-4225`).
- **A device group does not always deliver everything.** Features that run something or grant access apply only where
  the device may execute through the group; restricting features apply to stored members, peripheral control with a limit of its own
  (`:4258-4263`, `:4439-4506`).

### 2.2 Reads that come close

| Read | Why it does not answer the question |
|---|---|
| `listVisibleAssignmentsForTarget` (`services/configPolicyTargetAssignments.ts:27-73`), behind the tab and the Overview count | One target at a time. Refuses partner and organization targets to a site-limited caller (`services/configurationPolicy.ts:3933-3939`) |
| `GET /effective/:deviceId` | One device. Forty reads for a site of forty |
| Policy precedence (`services/configPolicyPrecedence.ts:1-116`) | One policy to many devices, the other direction. Gives up past 5,000 devices |

### 2.3 The other kinds

- **Flows.** Owned by an organization or a partner. Fleet steps choose devices by `target`, legacy `conditions`,
  `deviceIds`, `fromStep` or `fleetFilter` (`packages/shared/src/flows/builtins.ts:161-213`), resolved once per run and
  inside one organization (`services/flows/builtins/fleetTargets.ts:1-33`). A flow may have several such steps, up to 50
  steps in all (`packages/shared/src/validators/flows.ts:33-45`). So "runs here" can be read only from selectors we recognise.
- **Software deployments.** One-time. The device list is fixed when the deployment is created
  (`services/softwareDeployment.ts:1425-1459`), one result row per device (`db/schema/software.ts:163-185`).
- **Scheduled scripts.** Not a kind of their own (**inferred** from a text search: no schedule table, and nothing
  writes the `scheduled` trigger type). A script on a schedule is a flow, a Job, or the automation feature of a configuration policy.
- **Jobs** are being retired into Flows (`docs/agents/ui-coherence.md:232`). They get no design here.

## 3. Design

### 3.1 First version: configuration policies

Configuration policies, at partner, organization, site and device group level. They are the largest gap, and all their
targets are plain rows that a query can match exactly. Flows follow as wave 3 (§3.6).

### 3.2 The Policies tab

"Assigned at this site" stays as it is, with Remove and the assign form. Below it comes a second, read-only list:
**"Also applies here"**.

| Column | Content |
|---|---|
| Configuration policy | Link to its record (`EntityLink kind="policy"`) |
| Level | All organizations, Organization, or Device group with the group's name |
| Devices here | "All 40", or "3 of 40" for a group or a filtered assignment. A filter is named under it: "Windows only" |
| Features | The features the policy carries |

- "3 of 40" links to the site's Devices tab with the site filter plus the group, OS and role conditions. The shared list
  already filters on all four (`components/filters/filterFields.ts:35`, `:66`, `:108-109`), and `lib/siteLinks.ts:35-46` writes that
  hash. The count equals the list it opens (rule D6 of the site record spec). The link names the class `agent`, because the tab opens on
  every class (`components/sites/record/SiteDevicesTab.tsx:55-57`) and only devices with an agent are counted. That list has its own time
  limits (`services/deviceListQuery/run.ts:81-84`), so on a very large site the count can load when the list does not.
- Device groups have a list page and no record page (`pages/devices/groups.astro`), so the count is the way into a group.
- The list uses the shared `ObjectList`, as the tab does today (`SitePoliciesTab.tsx:269-284`). No actions.
- States: loading; empty ("No other configuration policies apply here"); error with its own retry, which leaves the first list
  usable; no permission (the tab is absent, `components/sites/record/siteRecordTabs.ts:25-30`).
- Help text: "For most features the closest level wins. Open a device to see what is in effect on it, including policies assigned to that
  device alone."
- The Overview count keeps counting the first list only.

### 3.3 The read

`GET /orgs/sites/:id/applied-policies`, beside the site summary route. Access checks are those of
`routes/siteSummary.ts:41-72`, in that order, plus `devices:read`. Response type in `@breeze/shared`:

```ts
type SiteAppliedPolicies = {
  siteId: string;
  deviceCount: number;              // the 40
  rows: Array<{
    assignmentId: string;           // the list's row key only
    policy: { id: string; name: string };
    level: 'partner' | 'organization' | 'device_group';
    group: { id: string; name: string } | null;  // null when not a group, or withheld (§4)
    roleFilter: string[] | null;
    osFilter: string[] | null;
    matchingDevices: number;        // the 3
    features: string[];             // feature types only, never settings
  }>;
};
```

Which rows are returned:

- Active policies with at least one feature link, owned by the site's organization or its partner, as in the resolver.
- Partner and organization rows: always, with 0 when a filter matches no device here. Hiding them would be wrong for the features that ignore
  filters (§2.1), and for a site with no devices yet.
- Group rows: only when the group has at least one member device here that passes the assignment's filter.
- A site of a hidden organization (holding or Quick Support, `services/unassignedPool/visibility.ts:20-26`): 404. Those organizations are not in
  the site lists, and policies reach them by different rules.

### 3.4 Counting cheaply

Devices counted are those of the site's device list: not ephemeral, not parked, not decommissioned
(`services/deviceListQuery/scope.ts:43-48`). Statements, in order:

1. The site's devices grouped by role and OS. This gives the 40 and every filtered partner or organization count.
2. The candidate assignments: the partner and organization targets, and the groups owned by the site's organization or partner.
3. The effective feature links of those policies, and which policies and groups the caller may read.
4. Memberships of **only the groups that carry an assignment**, joined to the site's devices, grouped by group, role and OS.

The role and OS filters are then applied in code with the existing `matchesRoleOsFilter`
(`services/featureConfigResolver.ts:220-235`). The number of statements is fixed. No device id leaves the database.

**Why assignments come first.** Most of the time goes into the row security check on each membership row, so fewer rows matter more
than a better join. Measured on a scratch Postgres 16 with the repository's schema and policies, as `breeze_app`, a partner
caller with about 50 organizations, 10 groups per device (one run each, warm cache):

| Devices at the site | Step 1 | Step 4, five assigned groups | Rejected: step 4 over every group |
|---|---|---|---|
| 40 | 2 ms | 7 ms | 19 ms |
| 2,000 | 76 ms | 202 ms | 1,082 ms |
| 10,000 | 385 ms | 1,479 ms | not run |

For an organization caller, step 4 at 10,000 devices took 332 ms. The 40 and 2,000 rows were measured in a partner with
20,000 devices: cost follows the site, not the fleet. Existing indexes serve every step (`devices_site_id_idx`, `config_assignments_level_target_idx`,
`device_group_memberships_group_device_idx`), so there is no migration.

**Time limit.** The device list's helper stops a query after 500 ms (`services/filterEngine.ts:1174`, `:1221`). That is enough for
2,000 devices here and too little for 10,000, and its timeout option is for tests only (`:1215`). Steps 1 and 4 therefore run in
`withDbTransaction` with their own local `statement_timeout` of 3 seconds, caught outside it. A timeout answers 503 and the list offers a retry,
as the site summary does (`routes/siteSummary.ts:75-82`).

### 3.5 Overridden policies

An overridden policy **is shown, with no mark**. The help text states the rule.

- Hiding it would be wrong in most cases: overriding is per feature, and can differ from device to device.
- A mark such as "Overridden at this site: Patch" looks cheap, but would be false for the features with rules of their own (§2.1). A backup policy
  marked as overridden could still hold a device's backups. A correct mark must follow each feature's own resolver.
- The device's effective configuration already names the winning policy for each feature, and its level.

### 3.6 Wave 3: flows that run here

A separate section, "Flows that run here", with its own read, `GET /orgs/sites/:id/flows`. It is outlined here and needs a
short design of its own before it is built:

- Enabled flows of the site's organization and its partner, read from the **published** version, not the draft
  (`db/schema/flows.ts:35-95`, `db/schema/flowRuns.ts:55-100`).
- Listed when a recognised selector covers the site: all devices, a group with devices here, or a site named in a filter or condition.
  Any other selector is reported as "Devices are chosen when the flow runs", never as "does not run here".
- Permission `automations:read`; absent when Flows are switched off (`routes/flows.ts:47-53`).

## 4. Tenant and permission rules it must keep

1. **RLS stays the boundary.** Every statement runs in the caller's request context. No system context and no partner widening. The partner-wide
   SELECT policies already cover an organization user's own partner (`2026-10-05-110000-config-policy-partner-wide-select.sql:76-127`).
2. **Site access is app-layer only**, so the route checks it before any other read. An empty allowlist admits no site. A credential
   pinned to devices is refused, as the Policies tab refuses it today (`services/configurationPolicy.ts:3941-3947`).
3. **Policies pass `policyReadCondition`** (`services/configPolicyReadScope.ts:159-166`). An organization user therefore sees a partner-owned
   policy only when it applies to their organization.
4. **Name, level and feature types only.** Never settings, never the policy's other targets, never counts from another site or organization.
5. **Group names pass the device list's own rule**, `readableGroupIds` (`services/deviceListQuery/groups.ts:59-75`). Where it refuses, `group` is
   null, the row reads "Device group" and the count is not a link.
6. **No permission, no trace.** Without `devices:read` the route answers 403 and the tab is absent. Nothing says "some rows are hidden".
7. **One route per kind**, each with that kind's read permission, so a missing permission for flows can never leak through the policies read.

What each caller sees (system scope sees everything; a credential pinned to devices is refused):

| Caller | Partner rows | Organization rows | Group rows |
|---|---|---|---|
| Partner user | yes | yes | yes, with names |
| Partner user with selected organizations | those that apply to an organization they have | yes | yes, with names |
| Organization user | those that apply to their organization; the policy opens read-only | yes | yes; a partner group by name and count, never its rule |
| Organization user limited to sites | as the row above | yes | yes; name only when the group belongs to one of their sites |

The last row follows what such a user can already read for each device at their site through `GET /effective/:deviceId`. It is an exception to
the shared assignment filter, which would drop these rows; D6 asks for it.

No table, column or migration is added, so no cascade, merge or export registration is needed.

## 5. Tests

- **Route** (Test API): malformed id, unknown site, other organization, other site, empty allowlist, missing `sites:read`, missing `devices:read`,
  device-pinned credential, timeout to 503.
- **Service** (Test API): filters in counts, a filter that matches nothing, an empty site, rows left out in §3.3, a withheld group name.
- **Integration** (Integration Tests, real Postgres as `breeze_app`):
  - two partners and two organizations: no row, name or count crosses;
  - each caller in the §4 table;
  - parity: for a seeded site with ordinary groups, every partner, organization and group policy that wins a feature on a device in
    `resolveEffectiveConfig` is in the list;
  - the group count equals the total of the device list its link opens;
  - a fixed number of statements for 1 group and for 50.
- **Contract lists that need an entry:** `mcpCoverage.ts` (route), `executionMemberReads.contract.test.ts` (a reader that only shows),
  `parkedFanout.contract.test.ts`. Three more must stay green: `featureLinkReaders` (read the effective view), `caughtQuerySavepoint` (the timeout),
  `unassignedPoolVisibility` (the hidden organizations).
- **Web:** the four states, one failed read beside one good one, the link round trip in `siteLinks.test.ts`, no actions on the second list.

## 6. Rollout and release notes

| Wave | Content |
|---|---|
| 1 | The read, its shared type and tests |
| 2 | The second list, all locales, and the site section of `apps/docs/src/content/docs/reference/organizations-and-sites.mdx` |
| 3 | Flows (§3.6), after its own design |

No flag, migration or new environment variable. A web client that meets an older API gets a 404 and shows the list's error state; the first list still
works. Settings rule 9: no setting is added; the places where a policy is assigned stay the same.

Release note: "A site's Policies tab now also lists the configuration policies that reach the site from the partner, the organization and device
groups, with the number of devices each one covers there."

## 7. Out of scope

- Which policy wins on which device, for a whole site.
- Changing how any feature treats role and OS filters (§2.1). This spec only reports it.
- Configuration policies assigned to a single device. The tab says where they are.
- Software deployments and scheduled scripts (D1). Jobs.
- Assigning, removing or changing anything from the new list.
- A record page for device groups.

## 8. Open decisions

**D1. Which kinds are in the first version?** Policies can be matched exactly from rows. Flow targets sit in a document and are resolved at run
time. Deployments are one-time with a frozen device list.
- A: configuration policies; flows later; no deployments or scheduled scripts. Small, exact, soon. "What runs here" waits.
- B: policies and flows together. Answers both questions at once, but holds policies back until the harder read is right.
- C: all kinds. Complete, but mixes standing rules with finished one-time work.
- **Recommend A**: it closes the largest gap with the only targets that can be stated exactly.

**D2. What does "3 of 40" count for a reviewed or refused group?** Such a group has stored members (devices its rule matches). Some features run
only on the devices a person admitted, or on none (§2.1).
- A: stored members. Equals the device list the count opens; one cheap statement. Can overstate a feature that needs admission. A group whose
  only devices here were admitted and no longer match its rule is not listed.
- B: devices where every feature is in force. Closer to the truth, but differs by feature, needs the group judged, and matches no list.
- **Recommend A**: the number means "in this group at this site", which is true for every group and can be opened.

**D3. Is an overridden policy shown, and how?** The closest level wins per feature, but monitors, backup, warranty, device lifecycle and automations
have rules of their own.
- A: always shown, no mark, with the rule in the help text. Never false and nothing extra to compute. The reader opens a device to see the winner.
- B: hidden when overridden. Shorter list, but wrong whenever one feature still applies.
- C: shown, with features marked when a closer level overrides them for the whole site. More useful at a glance, but needs an exception per feature, and
  a new feature can make it false without anyone noticing.
- D: shown with "overridden on N devices". Most exact; needs every device resolved, and the existing read of that kind stops at 5,000.
- **Recommend A**: the list never says something false. C can be added later without changing anything else.

**D4. Replace the tab's list, or sit beside it?** The present list can be edited, includes inactive policies and backs the Overview count.
- A: a second, read-only list in the same tab. Nothing existing changes, and one can fail without the other. Two lists to scan.
- B: one merged list with a Level column. One place to look, but Remove works on some rows only, and the Overview count needs a new meaning.
- C: a new tab. Splits one question over two tabs.
- **Recommend A**: it keeps "assigned here, editable" apart from "comes from above, read-only".

**D5. One read for everything, or one per kind?** Kinds differ in permission, failure and cost.
- A: one route per kind. Permission is the route's own; a slow kind delays only itself. One more request per kind.
- B: one route with a section per kind. One request, but one failure hides all, or the client must handle partial answers.
- **Recommend A**: a caller without a kind's permission then gets nothing at all about it.

**D6. What does a site-limited user see from above the site?** Such policies govern their devices, and
the per-device read already names them. But the pages that list a policy's assignments drop partner and organization rows for such a user
(`services/configPolicyLegibleAssignments.ts:22-54`), and that file asks every such reader to use its filter.
- A: show partner, organization and group rows, read-only, with the name of a group outside their sites withheld. Complete, and reveals
  nothing new. Needs a stated exception in that file's header.
- B: show only site rows and groups of their sites. Strictest, but the list then claims less than really applies.
- C: as B, with "other policies also apply". Honest, but hints at rows the user cannot open.
- **Recommend A**: it matches what the same user can read today, device by device.

**D7. What does an organization user see of partner-wide rows?** The policy page already opens partner-owned policies that apply to their organization, read-only.
- A: name, level, features and count here, with a link to that page. Consistent with the policy page.
- B: an unnamed row, "Managed by your provider". Hides the name, though the same user can read it one click away.
- **Recommend A**: one read rule for the same policy on every page.
