---
title: Device groups on the device record
status: Approved 2026-12-22. All seven open decisions are settled as recommended (A in each)
date: 2026-12-22
issues: "#14588 (this spec)"
epics: "#13119 (act on devices where you find them)"
related: "#13824 (reviewed group membership), #13117 (device groups absorb saved filters)"
---

# Device groups on the device record

**Evidence.** Code was read at `origin/main` `da4c4ecc95`. **Verified** means the author read the cited lines.
**Reported** means a search pass found it and the author did not re-read every hit. **Inferred** means
reasoned from code. Nothing was run or opened in a browser. A `path:line` with no mark is verified.
Paths under `routes/`, `services/`, `db/` and `middleware/` are in `apps/api/src/`; `devices/` and `shared/` are in
`apps/web/src/components/`; other paths start at the repository root. "Layout spec" is the approved
`docs/superpowers/specs/web-ui/2026-12-19-shared-filter-bar-record-layout-states-spec.md`, read on branch
`docs/ui-shared-parts-spec` at `0d320e8025`.

## 1. Problem

A technician looks at a device and asks: which groups is it in, and do jobs on those groups run on it?
The device record cannot answer. They must open Device groups and check each group.

The second half of the question matters because of **reviewed groups**. When a value the device reports itself
decides who is in a group, the rule only proposes devices. A person admits them, and jobs run on admitted
devices only (`services/groupAdmissions.ts:6-9`). So "in the group" and "jobs run on it" are different facts.

`docs/agents/ui-coherence.md` rule 13 (`:183`) also asks for this: a record is the complete home for its object.

## 2. What exists

**The device read.** `GET /devices/:id` returns `groups[]` with `groupId`, `groupName`, `groupType`, `addedAt` and
`addedBy`, read from stored memberships (`routes/devices/core.ts:1522-1533`, `:1696`). `addedBy` is how the row was
added (`manual`, `dynamic_rule` or `policy`, `routes/groups.ts:126`), not a person.

**Why `groups[]` cannot feed the card.** Membership and admission are two tables
(`db/schema/devices.ts:839`, `:872`).

| Admission state | In `groups[]` today | Jobs on the group run on it |
|---|---|---|
| Admitted | yes while the rule matches; **no** when a person kept it after the rule dropped it | yes |
| Proposal (`proposed`) | yes, with nothing to say it waits | no |
| Proposed for removal (`removal_proposed`) | normally **no**: the rule dropped the membership (yes if it is pinned) | **yes**, until a person removes it |
| Dismissed | yes while the rule matches or it is pinned | no |
| Pinned, not matched (`pinned_unmatched`) | yes | no |

States: `packages/shared/src/types/deviceGroupExecution.ts:77-91`; the function that decides them is
`admissionStateOf` (`services/groupAdmissions.ts:336-341`).

**Who reads `groups[]`.**

| Reader | Uses it? | Evidence |
|---|---|---|
| Device record | no: the page copies named fields and `groups` is not one | `devices/DeviceDetailPage.tsx:193-299` |
| Other web callers of the route | no | reported |
| Mobile app | no: it calls the route and maps its own record type | `apps/mobile/src/services/api.ts:1199-1202`; the mapping is reported |
| Assistant, `get_device_details` | no: it does not call the route and returns no groups | `services/aiToolsDevice.ts:329-345`; the full result is reported |
| MCP device resource | no: its field list has no groups | reported, `routes/mcpServer.ts:4071` |
| Partner API | no: it has its own `groupIds` and `groupMembership`, from stored memberships | `routes/partnerApi/devices.ts:82-98`, `:128-129` |
| OpenAPI document | yes, with the wrong item shape (`id`, `orgId`, `name`, ...) | `apps/api/src/openapi.ts:548-560`, `:2631` |
| One API unit test | yes, its length only | `routes/devices.test.ts:1366` |

Readers outside the repository are unknown.

**Parts to reuse.**

- Access: `canListGroupMembers`, `canReadGroup` (`services/deviceGroupReadAccess.ts:33-59`) and `groupSiteAllowed`
  (`services/groupSiteAccess.ts:13-19`).
- Do jobs run: `executionGroupsForDevice` (`services/executionGroupMembers.ts:357-359`, result at `:84-97`). It
  returns the device's groups that run, the ones it is not admitted to, and the refused ones. Policies and
  features already use it, so the card would say what the platform does.
- The state: `isReviewableGroup` (`services/groupAdmissions.ts:118-129`) says whether people review the group, and
  `admissionStateOf` gives the word. The Devices list, which the card links to, has the same table in SQL
  (`services/deviceListQuery/projections/admission.ts:82-107`).
- State words: `admissionStateLabel` (`devices/admissions/AdmissionCell.tsx:8-16`).
- Links: `devicesListHref` with the group reference and an `admission=<state>` key. The policy "applies to" rows
  already build this link (`apps/web/src/components/configurationPolicies/appliesTo/useAssignmentPreview.ts:102`).
  The state key is required for Proposed for removal, because that device has left the group's members
  (`devices/list/reviewStateQuery.ts:12-14`).
- A group has no page of its own yet. The layout spec plans one later (OD-6).

## 3. Design

### 3.1 In one paragraph

Add a read-only **Device groups** card to the Details tab. It reads a new endpoint, `GET /devices/:id/groups`,
which returns each group the viewer may see, with its type, its owner, whether jobs run on this device, and its admission state. The group's name links to
the Devices list filtered to that group, and to the device's admission state when it has one. That list is
where Admit and Dismiss already live. No table, column or migration.

### 3.2 The card

One row per group:

- **Name**, a link (rule 2).
- **Static** or **Dynamic**.
- The **All orgs** badge for a partner-wide group (`devices/AllOrgsBadge.tsx:7-10`), as on the Device groups page.
- For a reviewed group, the **admission state**.
- One line that says whether jobs run on this device.

The state and the line come from two fields of the answer (3.4). The state says what people decided. The line says what
the platform does.

| Group | State shown | Line |
|---|---|---|
| Runs | none | Jobs on this group run on this device. |
| Reviewed | Admitted | Jobs on this group run on this device. |
| Reviewed | Proposal | Waiting for a person to review. Jobs on this group do not run on this device. |
| Reviewed | Proposed for removal | The rule no longer matches. Jobs on this group still run on this device until a person removes it. |
| Reviewed | Dismissed | A person dismissed it. Jobs on this group do not run on this device. |
| Reviewed | Pinned, not matched | Pinned to the group, but the rule does not match. Jobs on this group do not run on this device until a person admits it. |
| Refused as a job target (`deviceGroupExecution.ts:17-29`) | none | Jobs do not run on this group because of how it is set up. |
| Partner-wide, for an organization user | none | Managed by your service provider, who decides whether its jobs run on this device. |

If the group left review and its evaluation is not finished, the device can be "not admitted" with no state.
The line is then "Jobs on this group do not run on this device."

**Order:** Proposed for removal, Proposal, Pinned not matched, Refused, then all others; by name inside each part.

**Place:** the Details tab's Asset record, after contacts and before placement (`devices/DeviceAssetRecord.tsx:31-40`). A
guard test fixes the list of Overview blocks and sends new records to this section
(`devices/DeviceDetails.overviewOrder.test.tsx:65-88`). See OD-2.

**Link target.** `devicesListHref({ orgId, filter: groupReference(id), extra })`:

- `extra` is `admission=<state>` when the row has a state.
- `orgId` is the device's organization, only for an organization's group and only when the viewer is working in another
  organization (`devices/DeviceDetails.tsx:379-380` already works this out). Otherwise the link leaves the
  switcher alone.
- The review list of a partner-wide group needs **All organizations** selected
  (`devices/admissions/AdmissionReviewBar.tsx:20-30`). With one organization selected the list ignores the state
  key (`devices/list/useDeviceListReview.tsx:222-227`), so a device proposed for removal would be missing from it.
  The row then says "Select All organizations to review this group", next to the link.
- When the device group record exists, the link moves to it.

### 3.3 States of the card

| State | What it shows |
|---|---|
| Loading | a skeleton in the card's shape |
| Empty | "No device groups to show", and a link to Device groups. The words are the same for every viewer, so they never claim the device is in no group when the viewer cannot see one. |
| Viewer limited to sites | also: "Only groups for your sites are shown." |
| Many | the first 10 rows, then "Show all N". Rows that need a decision come first. |
| Error | "The device groups could not be loaded" and Retry. Never the empty text. |
| No permission | the whole record needs `devices:read`, and so does the card. If the card's own read answers 403, it says the viewer has no access and offers no Retry. |
| Removed device | the card is not drawn, and the route returns an empty list. Its admissions have ended (`services/deviceDecommission.ts:31-34`), but some memberships can remain. |

The card loads when the Details tab opens. It does not delay the header or the Overview.

### 3.4 The API

`GET /devices/:id/groups`, in a new file `routes/devices/deviceGroupStanding.ts`. The existing
`routes/devices/groups.ts` serves `/devices/groups` and stays as it is.

```ts
// packages/shared/src/types/deviceGroupExecution.ts
export interface DeviceGroupStanding {
  id: string;
  name: string;
  type: 'static' | 'dynamic';
  ownerScope: 'organization' | 'partner';
  /** Whether jobs aimed at the group run on this device. Null: not told to this viewer. */
  jobs: 'run' | 'not_admitted' | 'refused' | null;
  /** Null: the group is not reviewed, or not told to this viewer. */
  admissionState: GroupAdmissionState | null;
}
// 200: { data: DeviceGroupStanding[]; siteLimited: boolean }
```

`siteLimited` is true when the viewer has a site restriction. It describes the viewer, not the groups, so it does
not reveal that a hidden group exists.

The service (`services/deviceGroupStanding.ts`) runs in the request's database context:

1. A removed device: return an empty list.
2. Read the ids of the groups the device has a membership or an admission in, then those groups. Both tables
   have an index for a read by device (`db/schema/devices.ts:847`, `:890`).
3. Keep the groups that pass **both** `canListGroupMembers` and `groupSiteAllowed`.
4. Where `canReadGroup` is false, the viewer is an organization user and the group is partner-wide. Return it only if
   the device has a membership, with `jobs` and `admissionState` null.
5. Pass the ids of the other groups to `executionGroupsForDevice` as `candidateGroupIds`, with `scope: 'group'`: the
   check a job aimed at the group gets. The result gives `jobs`. A group in none of its lists is not returned.
6. For a group that is `not_admitted`, or that has a decision row for this device, ask `isReviewableGroup`. If it is
   reviewed, get the state for this one device from `admissionStateOf`.

**One answer everywhere.** The service adds no rule of its own. `jobs` comes from the reader that jobs use. The state comes
from the function behind the review list. That function needs to know whether the rule matches: a row the rule added
does, and a row added by hand or pinned is evaluated for this device (`ruleMatchingDevices`,
`services/groupAdmissions.ts:356-380`, to be exported in a one-device form).

**One difference from the review list.** A dismissed device that the rule no longer matches has no membership. The review
list still shows it. The card does not, because the group has no effect on the device (OD-6).

**Cost.** A few reads by device, one check of all the groups together, and one more check for each reviewed group, usually
none or one. A device can be in many reviewed groups; if that is slow, a list form of `isReviewableGroup` is the next
step. The reviewed membership spec reports about 265 ms for a group-wide check at 20,000 members (reported, not
measured here). This is a reason to keep the work out of `GET /devices/:id`, which the page also polls after a
wake (`apps/web/src/services/deviceActions.ts:223-250`).

**Two limits, accepted.** After a partner-wide group's rule changes, the members come from the old rule until the queued
evaluation ends; the Device groups page shows that status, the card does not. The Devices list leaves out Quick
Support devices (`services/deviceListQuery/scope.ts:44`), so a link from one opens a list without it.

`groups[]` on `GET /devices/:id` does not change. The same pull request corrects its item shape in the OpenAPI
document, says there that it lists stored memberships only, and points to the new route.

## 4. Tenant and permission rules it must keep

1. **Device first.** `getDeviceWithOrgAndSiteCheck` runs before any group read, behind `requireScope` and
   `requirePermission(devices:read)`, as `routes/devices/placement.ts:38-46` does. Another tenant's device answers
   404. A device outside the viewer's sites answers 403.
2. **Then each group.** The new route returns a group only if the viewer may see it by the same checks as the group
   routes: owner (`canListGroupMembers`) and site (`groupSiteAllowed`, `services/groupSiteAccess.ts:3-19`). A viewer
   limited to sites gets the groups bound to one of those sites.
3. **Organization user, partner-wide group.** They get the name, type and owner if the device has a membership.
   `jobs` and `admissionState` are null. The review belongs to the partner: the review route answers them 403
   (`services/groupAdmissionAccess.ts:36-44`), and the group read hides the rule and the execution summary
   (`services/deviceGroupReadAccess.ts:61-69`). Two details follow:
   - The row is the same for **every** partner-wide group, reviewed or not, and sorts with "all others".
   - A partner-wide group that holds the device only through an admission is left out for them.
4. **How an organization session reads partner-wide groups.** Use `resolveOrgSessionPartnerId` and
   `readPartnerGroupsForOrgSession` (`services/deviceGroupOwnership.ts:272-295`), as the group list does
   (`routes/groups.ts:445-450`), then keep the groups this device is a member of. They return no rule or
   description. Do not open a new system-scope read.
5. **Partner user with selected organizations.** They may read the state, as they may read the review list. They
   may not decide (`services/groupAdmissionAccess.ts:48-54`). The card offers no decision, so nothing changes.
6. **Read only.** No write and no new audit event. Decisions keep their own route, with its interactive session,
   MFA, `devices:write` and `devices:execute` checks (`routes/groupsAdmissions.ts:109-117`).
7. **No tenancy registration.** No table or column is added.

## 5. Tests

**API unit** (`routes/devices/deviceGroupStanding.test.ts`): permission and scope gates; 404 and 403 for the device; the
response shape.

**API integration, real database as `breeze_app`** (extend the `deviceGroupAdmissions*` suites and their fixtures):

- Each of the five states is the same on the new route, on `GET /groups/:id/admissions`, and in the Devices list's
  `admission` projection (`deviceListAdmissionProjection.integration.test.ts` has the cases). This is the main test.
  Include an admitted device with no membership, both kept and not kept, and a pinned device that does and does
  not match.
- `jobs` agrees with `executionGroupsForDevice` for each state, and for a group refused for another reason.
- A dismissed device with no membership: not listed.
- A removed device that still has a pinned or static membership: empty list.
- Static group, ordinary dynamic group, and a group that is reviewed only because it references a reviewed group.
- A leftover decision in a group that is no longer reviewed: not listed without a membership; listed with
  no state with one.
- A partner-wide group that left review and whose evaluation has not finished: `not_admitted`, no state.
- Organization user: another organization's group never appears. A partner-wide group appears with null
  `jobs` and state, the same for a reviewed and an ordinary group. An admission without a membership does not appear.
- Site-limited user: only groups bound to their sites, and `siteLimited` is true with and without hidden groups.
- Partner user with selected organizations: a state for a device in reach, 404 for one out of reach.

**Web unit** (`devices/DeviceGroupsCard.test.tsx`): every state in 3.3; each admission line; order; "Show all"; the link's
hash for each case in 3.2, checked by parsing it with the list's own reader. The Asset record case in
`DeviceDetails.overviewOrder.test.tsx` gains the card.

**End to end** (`data-testid` only): open a device with a proposal, follow the link, and see that device in the review list.

## 6. Rollout and release notes

One pull request, API and web together. No flag, migration, setting or agent change. During a deploy, a new web
page on an old API gets 404 from the new route and shows the error text with Retry. That is acceptable for one
read-only card.

- **Strings** in all eight locales under `apps/web/src/locales/`. State words come from `admissionStateLabel`.
- **User docs:** `apps/docs/src/content/docs/features/device-groups.mdx`, a short "On the device record" part and the new
  route. Its review table and the text below it say "Removal proposed" (`:326`, `:332`); change both to "Proposed for removal", the glossary's term.
- **Release note** in `docs/release-notes/next-release-draft.md`: "The device record's Details tab lists the device
  groups the device is in. It says whether jobs on each group run on the device and, for a group that
  needs review, the device's admission state. API: `GET /devices/:id/groups`. `groups` on `GET /devices/:id` is unchanged."
- **UI statement** for that pull request (`ui-coherence.md` section 6): page type Record; one card; no table, search
  box, tab strip, overlay or date formatter added.

## 7. Out of scope

- Admit, Dismiss, Remove, Keep, pin, or adding the device to a group from the record (OD-1).
- The device group record page (layout spec, OD-6).
- Which policies and flows reach the device through a group. The Effective config tab covers policies.
- The reason a group is refused as a job target. The card says only that jobs do not run.
- Groups in the mobile app, the assistant's device tool, the MCP resource or the Partner API. None reads the new
  route. Each can adopt it later.
- Membership history.

## 8. Open decisions

**OD-1. What can a person do on the card?**
Context: Admit and Dismiss exist in the Devices list. Admit changes which jobs run on the device. The decision
needs an interactive session, MFA, two permissions and the group's current revision.

| Option | Effort | Risk | Use |
|---|---|---|---|
| A. Read-only card; the link opens the review list at this state | small | low: no write path | answers the question; one click to decide |
| B. Card with Admit and Dismiss | medium: the decision hook and dialog can be reused, but the API must add the revision and whether the viewer may decide, and Remove, Keep and Undo dismissal need a place too | higher: a second place that changes what runs, and an easy click on one device without seeing the group's other proposals | saves one click for a single device |
| C. A link to the Device groups page only | very small | low, but the user still checks each group by hand | does not solve the problem |

**Recommend A**, because it answers the question without a second place that changes what jobs run.
B can follow if technicians ask for it; the row already has room for it.

**OD-2. Where does it sit?**
Context: the layout spec gives a device a main column and a side facts column on Overview, where side facts are
label and value pairs (3.5). Those shared parts are not built. Today the side column is the activity rail, which
can be collapsed (`devices/DeviceDetails.tsx:1104-1121`). The record already has about 30 tabs (layout spec 3.1).

- A: a card in the Details tab's Asset record. Pro: the place the guard test names; room for several rows and
  their state lines. Con: one click away from Overview.
- B: side facts on Overview. Pro: seen at once. Con: a list with states does not fit a label and value pair, the
  rail can be collapsed, and the shared part does not exist.
- C: its own tab. Pro: room to grow. Con: another tab for what is usually a few rows.

**Recommend A**, because it fits the record as it is built today. When the shared side facts exist, add one line
there ("Device groups: 4") that opens this card.

**OD-3. New route, or more fields on `GET /devices/:id`?**
Context: `groups[]` on the device read lists stored memberships. The card needs groups that are not in it (a device proposed
for removal has lost its membership), and a check of whether jobs run, which costs more than a simple read.

- A: new route `GET /devices/:id/groups`; `groups[]` unchanged. Pro: additive; the device read gets no slower; a
  failure stays inside the card. Con: one more request, and two lists of groups with different meanings.
- B: add a state to `groups[]` and add the missing rows. Pro: one list. Con: an outside reader that treats
  `groups[]` as memberships would silently get devices that are not members, and every device read pays.
- C: a second field on `GET /devices/:id`. Pro: no new request. Con: every device read pays, and one failure
  can fail the page.

**Recommend A**, because it cannot change what an existing reader gets.

**OD-4. What does an organization user see of a partner-wide group?**
Context: they may see the group's name, but its review belongs to the partner.

- A: name, type, badge and a line that says the service provider decides whether jobs run, with no state. Pro: matches
  the Device groups page. Con: they cannot tell whether the partner's jobs run on the device, and a group that
  holds the device only through an admission is not shown to them at all.
- B: leave partner-wide groups out. Pro: simplest. Con: the card then disagrees with the Device groups page.
- C: show the state. Pro: complete. Con: reverses the ruling that the partner reviews these groups.

**Recommend A**, because it shows what they can already see and reveals nothing new.

**OD-5. Does the card say why the device is in the group?**
Context: a dynamic group has a rule that picks its devices. Breeze stores the rule and the result, not which condition matched. The rule
can have changed since the last evaluation, and organization users may not see a partner-wide group's rule.

- A: no. Show Static or Dynamic, and link to the group. Pro: nothing can mislead. Con: one more step to read the rule.
- B: show the rule as text. Pro: the usual answer. Con: long rules in a small card, and it must be hidden from some
  viewers.
- C: show each condition and whether it matches now. Pro: the real answer. Con: a new evaluation feature.

**Recommend A**, because the rule's home is the group, and the planned group record has a Rule tab.

**OD-6. Are dismissed devices listed?**
Context: in a reviewed group, a person can dismiss a device the rule proposed. Jobs do not run on it. While the rule still
matches, the device keeps its membership, and policies that restrict or protect still apply through the group
(`services/executionGroupMembers.ts:23-27`). When the rule stops matching, the membership ends and only the decision
is left.

- A: list it while it has a membership. Pro: explains a restriction that comes from the group. Con: the card and the
  review list differ for a dismissed device the rule no longer matches.
- B: always list it. Pro: the same as the review list. Con: shows a group that has no effect on the device.
- C: never list it. Pro: shortest. Con: hides a group that can still restrict the device.

**Recommend A**, because it lists a group exactly when the group can affect the device.

**OD-7. "Proposal" or "Proposed"?**
Context: the glossary's term is **Proposal** (`docs/agents/ui-coherence.md:245`). The console's shared label says
"Proposed" (`apps/web/src/locales/en/devices.json`, `admissions.review.state.proposed`), also on the review list's counts.

- A: change the shared English label to "Proposal". Pro: one word everywhere, as rule 4 asks. Con: also changes the
  review list, its tests, and the user docs' table.
- B: a separate label for the card. Pro: touches nothing else. Con: two words for one state, one click apart.
- C: keep "Proposed" everywhere. Pro: no change. Con: departs from the glossary.

**Recommend A**, because the card and the list it opens must use the same word.
