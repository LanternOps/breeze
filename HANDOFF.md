# Handoff: repairs after the fourth walk, settings, integrations and the frame

Branch `fix/fourth-walk-settings-and-frame`, from `origin/fix/shared-parts-joined-63`. Eleven points, one commit for each, and six small ones after the review and the checks. No pull request is open.

| Point | State | Where |
|---|---|---|
| 1 message over the bar for selected rows | fixed now; the ticket list needs one line in a file of others (below) | `shared/list/BulkBar.tsx`, `shared/useToastPhonePlace.ts` |
| 2 customer domain under "Manage" | fixed now | `settings/CustomerDomainsCard.tsx` |
| 3 number beside Approvals | fixed now | `lib/approvalsChanged.ts` (new), `Sidebar.tsx` (only the hook), `ApprovalsInbox.tsx`, `intentApprovals.ts`, `chatToolApproval.ts`, `PamRespondModal.tsx` |
| 4 panels over Help | fixed now; one place left in `Sidebar.tsx` (below) | `hooks/useClickOutside.ts` and the seven panels that use it |
| 5 heading of Microsoft 365 | fixed now | `M365TenantSection.tsx`, `M365Integration.tsx`, `IntegrationsPage.tsx` |
| 6 two squeezed boxes | `FleetDesignPage.tsx` fixed now; `PolicyEditor.tsx` was fixed already | see "Deviations" |
| 7 name on a ticket | fixed now | `shared/record/RecordHeader.tsx` |
| 8 English pieces in the audit log | fixed now: 455 of the 1289 actions found first kept one, 50 more after the review; now none | `admin.json` in 8 languages, `auditActionRule.ts`, `auditFormat.ts`, new `apps/api/src/services/auditActionWords.contract.test.ts` |
| 9 result of the last scan | fixed now | `devices/DevicePatchStatusTab.tsx` |
| 10 sentence about drafts | fixed now | `tickets/TicketMoveOrgDialog.tsx` |
| 11 small ones | fixed now, all four | `RecentActivity.tsx`, `DashboardPage.tsx`, `boardColumns.tsx`, `OrgsTab.tsx` |

## Deviations

1. **Point 1.** The place of the message now also takes a bar that ends up to 40 px above the edge, for the row of an iPhone's own bar. The bar of the ticket list has no `role="toolbar"` and is not in the files of this work, so the message still covers it until the line below is in.
2. **Point 3.** The event carries the new number when the page knows it. After a decision on one card of the approvals page the menu waits for the number that the page reads, and reads for itself only when that read fails. After a decision on several the page counts down by itself, as before, and the menu reads once. It is sent once for a batch, and also when the server refused a decision (the request can be gone). It is not sent when the server did not answer. Not connected, because they are not in this number: a decision on a ticket on behalf of a customer, the CIS repairs, the portal access requests, the approval of agents.
3. **Point 4.** One shared hook (`useClickOutside`, which was there) instead of the handler of each panel: notifications, the account menu, the theme menu, the switch of the organization, the fly-out of the narrow menu, the timer, the panel of Wisp. The fly-out closed already in most browsers, by its own rule for the focus.
4. **Point 5.** The line above every integration of an organization (Google Workspace too) ran out of its box at 1024 px with the long name; it wraps now. The headings of Google Workspace itself name no organization.
5. **Point 6.** `PolicyEditor.tsx` stacks its header on a phone already (`flex-col`): the title is 328 px wide at 360 px. The repair of the brief changed nothing there, so the file is untouched.
6. **Point 8.** Every part got a word in `audit.actionWords.parts`; 20 whole actions that the rule cannot read (`file_mkdir`, `kill_process`, `mcp.prompts.get`) got a text of their own in `audit.actions`. Names such as SentinelOne and SCIM stand in the list of names in the rule. In English some actions read better now ("Converted to monitor" for "Convert to monitor"). The test reads the actions that stand in the source of the API and of `ee/` as text. It cannot see one that is put together while the API runs: 189 places, for example `ticket.bulk_${action}`, and the catch-all `api.<method>.<path>`.
   The test stands in `apps/api`, the only file changed there: the web tests do not run for a change of the API alone, the API tests run for both. With the new words a search for "d" in the activities of a device named 258 codes in Spanish, and the server takes 250. So `devices/activitySearchCodes.ts` leaves out codes that never stand in the record of a device (connections, budgets, plugins, advisories). Spanish is at 248 now; the next words can need the same.
7. **Point 11, recent activity.** On a phone the list is drawn as cards today, so the fault does not show there. It was in the table from 768 px up, and is repaired there.
8. **Point 11, both lists of organizations.** At 768 and 1024 px these tables are still wider than the page and scroll sideways, as before. With words of 50 letters a rest stays under the column at 1280 px (116 to 20 px in English, 208 to 112 in German).

## Measured

Built page with a made-up API, before → after. Organization with a name of 69 letters. The light and the dark theme gave the same numbers in every row. Lengths in px; "under" is what lies under the fixed column, "right" is the right edge of the name.

| Point | Language | 360 | 768 | 1024 | 1280 |
|---|---|---|---|---|---|
| 2 status | en | card, 327/360 (same) | 201 under → free | 137 under → free | 89 under → free |
| 5 heading | en | CUT, 28 high → whole, 168 high | CUT, 28 high → whole, 140 high | CUT, 28 high → whole, 84 high | CUT, 28 high → whole, 56 high |
| 6 policy title | en | 328 wide, 84 high (same) | 513 wide, 56 high (same) | 577 wide, 56 high (same) | 704 wide, 28 high (same) |
| 6 fleet design text | en | 99 wide, 134 high → 302 wide, 54 high | 427 wide, 54 high (same) | 491 wide, 54 high (same) | 747 wide, 38 high (same) |
| 7 ticket | en | 493/360 OUT → 328/360 with … | 728/768 (same) | 984/1024 (same) | 1240/1280 (same) |
| 7 device | en | 327/360 (same) | 658/768 (same) | 850/1024 (same) | 850/1280 (same) |
| 7 organization | en | 327/360 (same) | 719/768 (same) | 983/1024 with … (same) | 1130/1280 (same) |
| 7 invoice | en | 344/360 with … (same) | 744/768 (same) | 936/1024 (same) | 655/1280 with … (same) |
| 7 contract | en | 327/360 with … (same) | 574/768 (same) | 928/1024 (same) | 766/1280 (same) |
| 11 activity | en | cards (same) | gap 0 → gap 12 | gap 0 → gap 12 | gap 0 → gap 12 |
| 11 fleet status | en | card 328 of 328 (same) | card 656 of 656 (same) | card 224 of 720 → card 720 of 720 | card 309 of 976 → card 976 of 976 |
| 11 organizations, 50-letter words | en | cards (same) | 260 under (same) | 196 under (same) | 116 under → 20 under |
| 11 organizations, ordinary | en | cards (same) | 90 under (same) | 26 under (same) | free (same) |
| 11 AI for Office | en | cards (same) | 458 under → 101 under | 394 under → 37 under | 138 under → free |
| 2 status | de | card, 327/360 (same) | 222 under → free | 158 under → free | 110 under → free |
| 5 heading | de | CUT, 28 high → whole, 196 high | CUT, 28 high → whole, 140 high | CUT, 28 high → whole, 112 high | CUT, 28 high → whole, 84 high |
| 6 policy title | de | 328 wide, 112 high (same) | 503 wide, 56 high (same) | 567 wide, 56 high (same) | 728 wide, 28 high (same) |
| 6 fleet design text | de | 79 wide, 166 high → 302 wide, 54 high | 407 wide, 54 high (same) | 471 wide, 54 high (same) | 727 wide, 38 high (same) |
| 7 ticket | de | 493/360 OUT → 328/360 with … | 728/768 (same) | 984/1024 (same) | 1240/1280 (same) |
| 7 device | de | 327/360 (same) | 658/768 (same) | 850/1024 (same) | 850/1280 (same) |
| 7 organization | de | 327/360 (same) | 719/768 (same) | 983/1024 with … (same) | 1130/1280 (same) |
| 7 invoice | de | 344/360 with … (same) | 744/768 (same) | 936/1024 (same) | 936/1280 (same) |
| 7 contract | de | 327/360 with … (same) | 574/768 (same) | 920/1024 (same) | 766/1280 (same) |
| 11 activity | de | cards (same) | gap 0 → gap 12 | gap 0 → gap 12 | gap 0 → gap 12 |
| 11 fleet status | de | card 328 of 328 (same) | card 656 of 656 (same) | card 224 of 720 → card 720 of 720 | card 309 of 976 → card 976 of 976 |
| 11 organizations, 50-letter words | de | cards (same) | 352 under (same) | 288 under (same) | 208 under → 112 under |
| 11 organizations, ordinary | de | cards (same) | 194 under (same) | 130 under (same) | 50 under → free |
| 11 AI for Office | de | cards (same) | 483 under → 126 under | 419 under → 62 under | 163 under → free |

Point 1, 360 by 740, the server refuses, px of the message over the bar, before | after: devices 93 | 0; devices over the 34 px row of an iPhone 127 | 0; tickets 73 | 73, and 0 with the line below; tickets over that row 107 | 107, and 0 with the line.
Point 4, at 360, 768 and 1280: notifications, account and organization stay open after a press into Help | close.

## Checks

| Check | Result |
|---|---|
| Web tests of every changed folder, of `lib`, and every one that reads the source from disk: 1885 of 3839 files | 1882 files passed at once (33,877 tests). Three failed because of this work: the limit of the activity search in Spanish, the width in the list of organizations, two English texts. All three are repaired and pass |
| Web tests of the changed parts once more on the final state | 153 of 153 files, 2,927 tests |
| `npx astro check` in `apps/web` | 7,377 files, 0 errors (before the last four small commits; `pnpm pre-pr` checked the types on the final state) |
| API tests that read the web source, the new one among them | 33 of 34 files; 1,700 of 1,702 tests |
| `pnpm pre-pr` (`HEAVY_POOL=4 PRE_PR_JOBS=2`) | exit 0: 81 passed, 0 failed, 0 skipped |

**Fails already on the base branch, not repaired:** `apps/api/src/services/laborAmount.routing.test.ts`, two tests. They expect `laborHours(` in `tickets/TicketTimeBilling.tsx` and `time/timesheetShared.tsx`, which use `shownHours` from `laborBreakdown.ts` there. None of the three files is changed here. Somebody has to bring the test and the two files together before the base can go to `main`.


No route or service of the API changed, so no integration test applies.

**Seen red on the old code:** the tests of points 1, 2, 3, 4, 5, 8, 9, 10 and 11 (recent activity, fleet status). The test of point 8 named 419 actions with the old words. After the review: the two tests of the approvals page, and 50 actions in the test of the audit log.
**Measured only:** points 6 and 7, and the two lists of organizations in point 11; a test without a layout cannot see them.
**Review:** one reviewer read the whole difference. Taken: the second read after a decision, a late number from before a decision in another panel, 50 more actions, the wrong word for the termination of a circuit, two broken French texts, clearer words for "on behalf". Not taken: a stopped answer in a chat does not announce (it is no decision; the menu follows within 30 seconds).

## To look at in a browser

The pages above were drawn with a made-up API. With a real server:

1. `/devices` on a phone (360 by 740), two devices ticked, one of them in an organization where the action is refused: the message stands above the bar. The same on a real iPhone, for the row at the lower edge.
2. `/approvals` with three waiting requests: approve one, deny one, decide two together. The number in the menu follows at once. Then approve one from a chat with the AI while another page is open.
3. Help open on a phone, then the notifications, the account menu and the switch of the organization: a press into Help closes each. Once in Safari, which was not available here.
4. Settings, Ticketing, Email, with a customer domain of an organization with a long name, at 1024 px: the status can be read.
5. Integrations, Microsoft 365, with a long name and a connected tenant.
6. The audit log in German and French: a portal preview, a restart of a device, an installed plugin.
7. Moving a ticket with a draft to another organization, with a screen reader: the sentence about drafts is read when the organization is chosen.

## Decisions for the owner

1. **Should the small menus inside a page (the "…" menu, the choice of columns, the tooltip, the choice of an organization) also close on a press into Help?** They have handlers of their own in shared files that are not part of this work, and do not lie over Help on a phone. Recommendation: yes, later, with `useClickOutside`, one shared part at a time.
2. **Should the cards on the dashboard about the state of the devices also fill their row when one is missing?** The row is a different one from that in point 11 (`xl:grid-cols-3`). Recommendation: leave it until somebody misses it.

## Lines for files of others

`apps/web/src/components/tickets/TicketBulkBar.tsx`, on the outer box (measured: the message then stands free):

```diff
     <div
       ref={bar}
+      data-selection-bar=""
       className="absolute inset-x-0 bottom-0 z-10 …"
```

`apps/web/src/components/layout/Sidebar.tsx`, the sidebar that opens over the page on a tablet has the fault of point 4. Import `useClickOutside` from `@/hooks/useClickOutside`, and in the effect under "The peek closes on Escape":

```diff
+  useClickOutside(tabletPeek, asideRef, () => setPeek(false));
   useEffect(() => {
     if (!tabletPeek) return;
@@
-    const onMouseDown = (event: MouseEvent) => {
-      if (!asideRef.current?.contains(event.target as Node)) setPeek(false);
-    };
@@
-    document.addEventListener('mousedown', onMouseDown);
@@
-      document.removeEventListener('mousedown', onMouseDown);
```

Documentation: nothing to change was found.

## Release note

- On a phone, an error message no longer covers the actions for selected devices.
- The number beside Approvals changes as soon as a request is decided.
- Notifications and the menus at the top close when you press into Help.
- The audit log names every action in your language.
- Long organization names no longer hide the status of a customer domain, run off a ticket on a phone, or get cut in the Microsoft 365 heading.
- The dashboard, the list of organizations and AI for Office use the width of the page better.

## Pull request text

fix(web): repairs to settings, integrations and the frame

Repairs from a walk through the app in a real browser.

- A message on a phone stands above the bar for selected rows.
- The status of a customer domain is no longer under the column "Manage".
- The number beside Approvals changes with the decision. The approvals page hands its number to the menu, so it is read once.
- Panels close on a press into Help, through the shared `useClickOutside`.
- The Microsoft 365 heading shows the whole name of the organization.
- The setup notice of the fleet design and the name on a ticket fit on a phone.
- Every action that stands in the source of the API has words in the audit log, in all eight languages. `auditActionWords.contract.test.ts` reads the source and fails for a new one without a word.
- The result of the last patch scan is in the language of the page, and the sentence about drafts is announced when a ticket moves to another organization.
- Dashboard, organizations and AI for Office use their width.

Tested with the web tests of every changed folder and those that read the source, and measured at 360, 768, 1024 and 1280 px, in English and German, light and dark.

Refs #14905
