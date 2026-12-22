---
title: A VM host and its guests across pages of the device list
status: Draft for review. Open decisions in section 9.
date: 2026-12-22
issues: "#14585 (this spec)"
epics: "#13119"
builds_on: "Pull request #14745 (names the host on a guest row whose host is not drawn). It must merge first."
related: "#2138 and #2308 (link groups), #13852 (list on the server), #14460 (nesting), #14316"
---

# A VM host and its guests across pages of the device list

**Verified** means the author read the code at `origin/main` `da4c4ecc95`. **Measured** means the
author ran it (section 4). **Inferred** means a conclusion from those. A citation marked **[14745]**
is at `266be5a6e1`, the head of that open pull request. Paths under `components/` and `lib/` are in
`apps/web/src/`. Paths under `services/` and `routes/` are in `apps/api/src/`. Bare `run.ts`,
`rows.ts`, `classes.ts`, `candidates.ts`, `scope.ts`, `sort.ts`, `export.ts` and `targets.ts` are in
`services/deviceListQuery/`.

## 1. Problem

The Devices list draws guest VMs under their host only when both are on the same page. When they are
not, a host looks as if it has fewer guests than it has, or none, and nothing says so.

**The answer in short.** Tell the truth on the host row: "+3 not on this page", with the full number
of guests in its tooltip and a link to the full list of them. Do not change the order of the list. A new order costs
little time in the database, but it changes what every sort means, and it still splits some groups.

## 2. What exists

All verified, except where marked.

**Grouping is done in the browser, inside one page.** `groupLinkedDevices` groups the page slice it
is given (`components/devices/linkedDevices.ts:31-33`, `:71-82`).

- A group with one member on the page is a plain row (`:97`). So a host whose guests are all
  elsewhere has no mark at all.
- Guests with no host on the page are plain rows (`:104-106`).
- The guest count on the host is the number of guests on the page (`:149`). Its tooltip says "on
  this page" (`apps/web/src/locales/en/devices.json:5784-5785`). The number on the toggle does not
  (`components/devices/list/linkGroupLayout.tsx:253-255`).

**The API sends the group id and role only.** They are plain columns of the row (`rows.ts:94`,
`:200-201`). Network and manual rows have neither (`rows.ts:268-269`).

**Paging is ORDER BY with LIMIT and OFFSET.** This holds in the agent path (`run.ts:400-412`), the
candidate path (`run.ts:392-399`, over the keys of `candidates.ts:29-34`) and the class-union path
(`classes.ts:420-429`). Each order ends in the row id (`sort.ts:211-213`, `classes.ts:403`), so every
row has one place.

**A group is small.** A link group has at most 10 members (`services/deviceLinkGroups.ts:34`). Create
enforces it (`routes/devices/schemas.ts:510`) and so does adding members
(`services/deviceLinkGroupOps.ts:409-414`). The smallest page is 10 rows
(`packages/shared/src/types/deviceList.ts:10`). **So a group larger than a page is not
expected**, and a host has at most 9 guests. (The check on adding runs before the transaction, so two
adds at once could pass 10. Nothing below depends on the limit.) A group can still be split at a page
boundary.

**A full list of a host's guests already exists.** The device page has a Linked Profiles tab for a
linked device, at `#linked-profiles` (`components/devices/DeviceDetails.tsx:471-483`, `:562-572`). It
puts the host first, then the guests (`components/devices/linkedProfileRows.ts:35-38`). Its members
come from `loadMembers`, which leaves out members in sites the caller cannot access
(`services/deviceLinkGroupOps.ts:102-128`).

**Reads of link groups.** `GET /devices/link-groups` returns every group in the caller's
organizations (`routes/devices/links.ts:55-66`); the list does not call it.
`GET /devices/link-groups/:groupId` returns one group (`:92-109`).

**What #14745 adds [14745].** It reads one group by id when a page has a guest and no host, or an
all-offline multi-boot group (`components/devices/list/linkGroupMembers.ts:40-56`), four at a time
(`:32`). A guest whose host is not drawn then names its host
(`components/devices/list/linkGroupLayout.tsx:127-132`). "Select page" and the "This page" export
include rows folded out of view. It adds nothing to the host row.

**Which lists fold.** VM guests are nested on every device list. Multi-boot profiles are folded only
where `multibootGroups` is on: the Devices page and the Devices lists of an organization and a site
(`components/devices/DevicesPage.tsx:2088-2091`).

## 3. Two ways to go

| | A. Say it on the host row | B. New order: guests right after their host |
|---|---|---|
| Host's true guest count | Yes | No, still needs A |
| Host and guests drawn together | Only on the same page, as now | Yes, except groups split at a page boundary |
| Host removed by the filter | Guest names its host (#14745) | Same as A |
| Sort meaning | Unchanged | Changed: a guest sits at its host's value |
| Paging and CSV order | Unchanged | Both change |
| Code | One counted column, passed through `run.ts` and `classes.ts`; one mark in the web layout | The SQL of all three ordering paths, and their tests |
| Database cost (section 4) | 1 to 4 ms more a page | 2 to 11 ms more a page, class `agent`, in the safe form |

**The case against B is meaning, not speed.** Someone who sorts by Last seen to find dead machines,
or by CPU to find busy ones, reads the top of page 1. Under B, the busiest guest moves to wherever its
quiet host sorts, perhaps page 40. Nesting today moves rows only inside a page, so the page still
holds the right rows.

**B does not remove the need for A.** A run of `g` rows is split by a page boundary with chance about
`(g - 1) / page size`. For a host with 4 guests that is 8% at 50 rows. The measured result was 77 of
950 groups at 50 rows, 155 at 25 and 19 at 200.

**Recommendation: build A, not B** (OD-1). B needs A anyway, so nothing is lost if B is wanted later.

## 4. Measurements

Setup: Postgres 16 from `pnpm test-stack`, 10,000 devices in 300 organizations, 950 hosts with 4
guests each. Statements were built from the list's own SQL helpers and run as `breeze_app`, JIT off,
10 runs or more. The copy of today's statement returned the same first page as `runDeviceListQuery`.
**This is a local test database, not production class. Use the differences, not the totals.** There
were no metric samples, so the CPU and RAM sorts are not measured.

Median milliseconds, first page of 50, class `agent`. "10,000" runs in system scope, where row
security passes at once. "3,000" is an organization user in the largest organization.

| Sort | 10,000: now | 10,000: B | 3,000: now | 3,000: B |
|---|---|---|---|---|
| Name | 18 | 27 | 26 | 28 |
| Last seen | 12 | 23 | 23 | 27 |
| Status | 15 | 23 | 25 | 30 |
| LAN IP | 52 | 63 | 66 | 71 |

- **The form of B matters.** B was first written as a self-join of the matching rows. For the
  3,000-device organization, Postgres chose a nested loop. The name sort then had medians between 415
  and 587 ms, against a 500 ms statement limit (`run.ts:83-84`). The table shows a second form with a
  window function (`first_value` over the group). Both forms gave the same rows in the same order.
- **Other paths, self-join form only.** Class `all`, name sort: 22 ms now, 26 ms with B, at 10,000
  devices. Candidate path (`securityStatus.status`): 42 ms now, 48 ms with B, at 10,000 devices; but
  61 ms now, 789 ms with B, for the 3,000-device organization (the same bad plan, inferred). The
  window form is **not measured** on these two paths.
- **The guest count (A).** Measured with the status, Quick Support, parked and organization rules, and
  no site limit. Page of 50: 20.5 ms now, 24.0 ms with the count, at 10,000 devices; 25.4 and 26.1 ms
  at 3,000. Page of 200: 21.2 and 24.2 ms, then 32.6 and 34.8 ms. It reads `devices_link_group_id_idx`
  (`apps/api/migrations/2026-07-09-device-link-groups.sql:60`) once per host on the page.
- **A partner user with all 300 organizations.** Today's statement alone took about 1,570 ms here,
  over its own limit, because row security is checked per device. The guest count did not change that
  (1,540 ms, 3 runs). B took 1,660 ms. Repeat on a production-class database before release. The
  list benchmark (`apps/api/scripts/device-list-query-benchmark.ts`) seeds no link groups today, so
  the pull request must add them (section 7).

## 5. Design

### 5.1 API

Agent rows get one new optional field, `vmGuestTotal?: number | null`, in `DeviceSummary`
(`packages/shared/src/types/deviceList.ts`, beside `linkGroupRole`, `:287`).

- For a row with role `host`: how many of its guests the caller may read, 0 included. For any other
  agent row: null. Network, manual and static rows leave it out, as they do the row badges (`:303-306`).
- It is a correlated count in the select list of `agentRowColumns` (`rows.ts:73`), inside
  `CASE WHEN link_group_role = 'host'`. It runs only for the hosts of the page, in the same statement.
- It reads `devices` under a second name (`FROM devices AS vm_guest`): same `link_group_id`, role
  `guest`, and the rules of `deviceListScopeConditions` (`scope.ts:38-50`): not Quick Support, not
  parked, not decommissioned unless `includeDecommissioned` is set, and the caller's organizations and
  sites. That function is tied to `devices` today; give it the table as an argument, so the page and
  the count share one rule. `orgAndSiteConditions` and `notParkedDeviceCondition` already take columns
  (`scope.ts:58-63`, `services/unassignedPool/selectorPredicate.ts:36`).
- **It is called with an empty `scope`**, and only `includeDecommissioned` from the request. So it
  ignores the request's filter, search, groups, and chosen organizations and sites. It answers "how
  many guests does this host have", not "how many match". The caller's own site allowlist still applies.
- `compileDeviceListQuery` has the caller, so it builds the condition (`run.ts:110-144`) and keeps it
  as a field of the compiled query. Both callers of `agentRowColumns` pass it on (`run.ts:415`,
  `classes.ts:375`).
- The export reads rows through the same function as the page (`run.ts:306`, `export.ts:458`), so it
  must drop that field first, as `withoutProjectionValues` drops projections (`run.ts:356-358`).

The number is as of the last read of the page. Live events change only a row's status, last seen and
agent version [14745] (`components/devices/list/DeviceListView.tsx:803-831`). If someone else links a
guest, the number is right again at the next read, like every other column.

No migration, no new route, no new permission, no new request field.

### 5.2 Web

In `planLinkGroups` (`components/devices/list/linkGroupLayout.tsx:65`; `:74` [14745]):

- `missing = vmGuestTotal - guests of the group in the page's rows`, never below 0. Folded guests are
  on the page, so they are not missing.
- When `missing` is above 0, the host shows a small link in its `lead`, after the toggle, before its
  name: **"+3 not on this page"**. The words are never "on other pages", because a filter may have
  removed the guest.
- Tooltip and accessible label: "VM host NAME: 5 guest VMs. Open the full list." The plural follows
  the total.
- The link goes to `/devices/<host id>#linked-profiles`.
- **Not in the `after` line.** That line takes the next table row index, so it may only stand in for
  rows that are left out of the page (`components/shared/list/types.ts:57-63`,
  `components/shared/list/ListTable.tsx:213-214`). These guests were never in it, and the row numbers
  of the next page would overlap.
- The table and the phone cards draw `lead`. The grid gets the same link in `GridParts.above`.
- A host with no guest on the page gets the link and no toggle: there is nothing to collapse. It must
  also ignore a collapsed state kept from an earlier page, or it would say "0 guest VMs hidden".
- A collapsed host keeps the link. The toggle keeps the number of guests it hides.
- It is shown only on the Devices page and the Devices lists of an organization and a site (OD-6).
- When the field is absent, or 0, nothing new is drawn. This covers static lists and an API older than
  the page.

New texts go in `en` and the seven other locales. No new request leaves the browser.

### 5.3 What does not change

- **Paging.** Same order, same OFFSET. A row that changes its sort value between two page reads can
  still be seen twice or missed, as today. Keyset paging is not needed.
- **Multi-boot groups.** No new mark and no count (OD-3).
- **CSV export.** The file stays in the list's sort order (`export.ts:3-6`), with no new column. In
  the file a guest is not placed under its host, on any page. That is already so today (OD-4).
- **Selection.** "Select page" covers the rows of this page, folded guests included [14745].
  "Select all matching" is the filter's set (`targets.ts:6-8`). Ticking a host never ticks its guests,
  and the new link selects nothing (OD-5). A reboot of a host must not grow to include guests the user
  did not tick.

## 6. Tenant and permission rules it must keep

1. **The count never includes a device the caller cannot read.** Organization isolation is row
   security, which applies inside the count. **Site limits are not part of row security, so the count
   must carry the site condition itself.** This is the one rule in this change that would leak if
   forgotten. Measured with a one-site allowlist: hosts with 4 guests, 1 of them in that site, gave 1.
2. **The page never mentions hidden guests.** There is no "and some you cannot see", and both numbers
   use readable guests only. The role `host` is already on the row and already says that the device has
   guests; a total of 0 adds nothing to that.
3. **A guest whose host the caller cannot read** shows no host name. #14745 names the host only from
   the members the server returned [14745] (`linkGroupLayout.tsx:127-132`).
4. **The link opens nothing new.** The tab has its own organization and site checks and lists only
   readable members (`routes/devices/links.ts:157-172`).
5. **If B is ever built,** a guest may follow only a host that is in the caller's matching set. If a
   hidden host set the place, the guest's position would reveal the host's name or value.

A group is always inside one organization, by a composite foreign key
(`apps/api/migrations/2026-07-09-device-link-groups.sql:71-76`), so the count never crosses customers.

## 7. Tests

**API, real Postgres** (`apps/api/src/__tests__/integration/deviceListQuery.rls.integration.test.ts`):

- Host on page 1, guests on page 2: `vmGuestTotal` is the full number.
- A site-limited caller gets only the guests in their sites, and 0 when there are none. This test
  must fail when the site condition is removed.
- A filter, a search or a chosen site that removes the guests does not change the number.
- Quick Support and decommissioned guests are not counted. Decommissioned guests are counted with
  `includeDecommissioned`. (A parked guest shares its host's organization, so its host is never
  listed. Check that rule on the condition alone.)
- Guests, multi-boot members and unlinked devices have null. Network and manual rows have no field.
- Class `agent` and class `all` return the same number, and so does a candidate-path sort.
- The page has the same rows in the same order as before, and the request makes no extra statement.

**API, unit:** the export's statement does not contain the count.

**Benchmark:** add link groups and a page of 200 with many hosts to the list benchmark, under its
existing 300 ms first-page target.

**Web** (`DeviceListView.vmHost.test.tsx`):

- Some guests missing, all missing (no toggle), none missing (no link), a total of 0, one guest in all.
- Collapse a host, then filter its guests out: no "0 hidden". Clear the filter: collapsed again.
- Collapsed host with missing guests: both numbers right.
- Table, phone cards and grid. The link's address and label. Field absent: same as today.
- Table row numbers do not change. A live status event keeps the link.
- "Select page" and the "This page" export hold the same rows as before.

## 8. Rollout, release notes, and what is out of scope

One pull request, after #14745 merges. No flag: the field is additive and the page ignores it when
absent. To undo, revert it. Run the extended list benchmark once before release (section 7).

**Release note:** "The Devices list now shows when some of a VM host's guests are not on the page, and
links to the host's Linked Profiles tab." Add it to `docs/release-notes/next-release-draft.md`. Add one
sentence to `apps/docs/src/content/docs/features/devices.mdx`: guests are drawn under their host when
both are on the same page, and the host says how many are not.

**Out of scope:** a filter such as "guests of this host", finding guests automatically from a
hypervisor, more than 10 members in a group, a "VM host" column in the list or the CSV, and faster
lists for callers with many organizations.

## 9. Open decisions

**OD-1. Is the mark on the host enough, or should the order change too?**
The list is sorted device by device, so guests can be many pages away from their host. The server
could instead place each guest right after its host.

- *A: the mark only.* Pros: true in every case, small, no sort changes. Cons: guests are one click away.
- *B: also change the order, for every sort.* Pros: groups are together. Cons: sorts by status, CPU
  or last seen no longer put the right device first; three SQL paths; some groups still split.
- *C: also change the order, but only for the default name sort.* Pros: together where people browse,
  other sorts honest. Cons: a guest is no longer at its own name; turning on a sort moves guests.
- **Recommend A**, because it is correct everywhere and is needed under B and C anyway. If users still
  ask, C is the next step, written with a window function, not a self-join (section 4).

**OD-2. Where does the link go?**
The user wants to see the missing guests.

- *A: the host's Linked Profiles tab.* Pros: exists, right permissions, shows all guests. Cons: leaves
  the list, no bulk actions there. It also lists decommissioned guests, so it can show more guests
  than the count, which follows the list's own rule.
- *B: the Devices list, filtered to the group.* Pros: stays in the list, with bulk actions. Cons:
  there is no link-group filter field. A new one in the shared catalog could also be used in device
  group rules (inferred); a list-only field needs a new projection.
- **Recommend A**, because it needs no new filter field.

**OD-3. Do multi-boot groups follow the same rule?**
A multi-boot machine has several profiles and normally one is online.

- *A: no.* Pros: these groups have no fixed leading row. Their one false claim, "all boot profiles are
  offline" judged from one page, is fixed by #14745. Cons: a profile on another page is not mentioned.
- *B: yes, "1 of 3 boot profiles is not on this page".* Pros: one rule. Cons: the mark would have to
  sit on every profile, or on the online one, which changes.
- **Recommend A**, because nothing shown for multi-boot is wrong after #14745.

**OD-4. Should the CSV put guests under their host?**
The file covers up to 10,000 rows, so page boundaries do not matter there.

- *A: no, keep the sort order.* Pros: the documented promise ("Rows are in the sort order shown")
  holds, and existing spreadsheets keep working. Cons: the file does not show which host a guest has.
- *B: yes.* Pros: matches nesting on screen. Cons: the order looks wrong to a reader, because a CSV
  has no nesting mark.
- **Recommend A**, because a file without nesting marks must follow the sort. If OD-1 ever changes the
  list order, the file follows, since both use one read (`run.ts:306`, `export.ts:458`).

**OD-5. Should selecting a host offer its guests on other pages?**

- *A: no.* Pros: a bulk action runs only on what was ticked or matched. Cons: more clicks to act on a
  whole host.
- *B: a "Select its 5 guests" action.* Pros: quick. Cons: ticks rows that are not on screen, and may
  tick rows the filter removed.
- **Recommend A**, because ticking unseen devices before a reboot is the worse mistake.

**OD-6. Should the mark show on every device list, or only on the Devices lists?**
Pages such as patch compliance use the same list with a fixed filter, so most guests there are
filtered out and most hosts would carry the mark.

- *A: everywhere the list nests guests.* Pros: one behavior. Cons: the mark appears often on filtered
  lists and says little there.
- *B: only the Devices page and the Devices lists of an organization and a site.* Pros: quieter; it is
  where multi-boot folding is already limited to. Cons: the same host looks different on two pages.
- **Recommend B**, because those are the lists where people look for a whole host.

**OD-7. Where does the number come from?**
The page must know how many guests a host has in all.

- *A: a count in the list query.* Pros: one request, arrives with the rows. Cons: a new field, and a
  site rule that must be right in new SQL.
- *B: the browser reads each host's group* from `GET /devices/link-groups/:groupId`, as #14745 does
  for guests without a host. Pros: no API change; the route already limits members by site. Cons: one
  more request for every host on the page, up to 200, repeated at each refresh; the mark appears late.
- *C: no number, only a link "Guests" on every host.* Pros: no count at all. Cons: does not say that
  something is missing, which is the problem.
- **Recommend A**, because hosts are common on a page of an MSP's servers, and each would cost a request.
