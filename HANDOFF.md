# Lists and windows after the third walk

Branch `fix/lists-and-windows-after-the-third-walk`, from `origin/fix/shared-parts-joined-59`. No pull request is open. `W/` is `apps/web/src/components/`, `L/` is `apps/web/src/`.

| # | Point | Result |
|---|---|---|
| 1 | Software package on a phone: Close | fixed now (`789277b4a4`) |
| 2 | An alert names another device than its list | fixed now (`d3a14afdff`), in the alert and in the dashboard's list |
| 3 | Export of scripts: 200 of 2,100 | fixed now (`0e879eca12`) |
| 4 | A right that is taken away leaves the dashboard half empty | fixed now for alerts and tickets (`9f3246dcca`, `ef2ff97cdf`); the other tiles need `DashboardPage.tsx`, see "Lines for files of others" |
| 5 | Ticket list without the right to read tickets | fixed now (`e7cdb98040`, `ef2ff97cdf`) |
| 6 | Occurrences: form out of sight, focus lost | fixed now (`653d13aca4`, `ef2ff97cdf`) |
| 7 | "Next due" of each occurrence | fixed now (`9393780a40`) |
| 8 | Ticket list in German at 1024 px | was fixed already: `b0146e62d7`, the line in `W/tickets/TicketFilterBar.tsx` has `flex min-w-0 flex-wrap`. Measured, see below |
| 9 | Choice of a condition field on a phone | fixed now (`55eebc3247`) |
| 10 | "Recent": a script and the history of its runs | fixed now (`8b1bf71566`, `ef2ff97cdf`), in `L/stores/recentsStore.ts` |
| 11 | The tour says "Press Cmd+K" | was fixed already: `fe52bf73ee`, `OnboardingTour.tsx` uses `useShortcutKeys`, with `{{keys}}` in 8 languages and a guard in `L/lib/keyboard/shortcutKeys.test.tsx` |

## Deviations

- **The review has a commit of its own** (`ef2ff97cdf`) with four fixes for points 4, 5, 6 and 10, and two small ones correct test fixtures (`51b58c7d5f`, `a6b2f31c9a`). The commits of the points were pushed already, and their history was not rewritten.
- **Point 1** has no test, only measurements: three class lists changed, nothing else in the file. A name of 49 letters without a space is still 17 px wider than its group at 360 px. It stands on a line under Close and does not touch it.
- **Point 3:** the sentence shows only when there are more than 200 scripts. It replaces the one at the foot of the dialog that said the limit without the count.
- **Point 4:** the account is read again once for each page, as decided. If that one read fails, the empty tile stays until the page is loaded again.
- **Point 5:** the mail queue has a right of its own on the server (`tickets:email_review`). Who holds it is still asked for the mail queue, also without the right to read tickets. A right that is missing may have been given since the sign-in, so the account is read once before the list says "Access denied". A link to one ticket by its number asks for nothing either; a link by its id still opens the ticket's own page, which asks and shows the refusal.
- **Point 5, changed fixtures:** one test in `TicketsPage.filterBar.test.tsx` and the one in `TicketsPage.callerVerification.test.tsx` had an account without the right to read tickets. The server refuses the list to such an account, so both have the right now. Their checks are the same.
- **Point 6:** "Mark delivered", "Waive" and "Reschedule" share one form, so all three put the focus in the first field. "Reopen" opens no form in today's code: after the answer the focus goes to the first action that the row then has, unless the person went elsewhere meanwhile. Something that is in view already is not scrolled. Where the focus goes after Cancel and Save was left as it is.
- **Point 9:** the list is scrolled only when it ends under the foot of the window.
- **Point 10:** the word stands in front ("History: Reboot"), so that a long name does not cut it off. The card "Recently viewed" on the dashboard uses the same entries and says it too.
- **Counts of words equal to English:** "scripts" is the same word in es-419, fr-FR, fr-CA and pt-BR. Those counts have room (56 of 58, 55 of 59, 57 of 62, 57 of 62), so `translationCoverage.test.ts` was not changed.

Seen by the reviewer and left:

- The field list can end about 4 px outside a 360 px window when its condition is inside a nested group (calculated from the classes, not measured). `max-w-[calc(100vw-6rem)]` was decided; `8rem` would cover one nested group.
- In the script run dialog the field list can end behind the dialog's footer without being scrolled. The search field stays reachable.
- "Select all" takes the ticks of the shown scripts away when 200 are chosen and only some of the shown ones are among them. That is the rule of the shared `listRowSelection`.
- A name without spaces under Close (point 1): the reviewer suspected an overlap; the measurement shows none.

## Checks

| Check | Result |
|---|---|
| Web tests: every test of the folders alerts, dashboard, scripts, deliverables, filters, software, tickets, layout, `L/stores` and `L/lib/i18n`, and every web test that reads the source from disk | 808 of 3,787 files ran: 806 passed, 2 failed (15,368 tests passed, 2 failed). The 2 were the fixtures without the right to read tickets, see "Deviations" |
| After those two fixtures were corrected: every test that mounts the ticket page | 10 of 10 files passed, 470 tests |
| `npx astro check` in `apps/web` | 0 errors, 0 warnings in 7,308 files |
| `pnpm pre-pr` | 81 of 82 passed. `golangci-lint` stopped because the machine had no `pcap.h`; with `libpcap-dev` installed the same command reports 0 issues. This branch changes nothing in `agent/` |
| API, contract and integration tests | none ran: no file of the API changed |
| Review | one reviewer, one round: 8 findings, 4 fixed in `ef2ff97cdf`, the others are under "Deviations" |

The 808 files were not run again as a whole after the two fixtures; only test files changed since. The other 2,979 web test files did not run. Points 3 and 6 were not looked at in a browser.

## Seen red

Before the change, 19 tests failed, each because the text, field, focus, class or missing request that it asks for was not there:

| Point | Tests | What they saw |
|---|---|---|
| 2 | 2 | the host name instead of the display name |
| 3 | 3 | no search box, no sentence with the count |
| 4 | 2 | the account was read 0 times |
| 5 | 4 | requests that should not be made |
| 6 | 5 | the focus not in the field, nothing scrolled |
| 7 | 1 | "Next due" |
| 9 | 1 | the list was neither limited nor scrolled |
| 10 | 1 | the name without "History" |

Before the fixes of the review, 4 more failed: one each for 4, 5, 6 and 10.

Measured in Chromium with made-up data, a computer name of 49 letters and an organization name of 69 (left..right or top..bottom, in px):

| What | Width | Before | After |
|---|---|---|---|
| 1, Close (dialog 16..344 after) | 360 | 342..360, dialog pushed to −177..151 | 283..319 |
| 1, Close | 768 | 697..727 (30 wide) | 691..727 (36 wide) |
| 1, Close | 1024 | 899..935 | the same |
| 1, Close | 1280 | 1027..1063 | the same |
| 9, field list | 360 × 740 | 42..330, 562..901 (161 under the foot) | 42..306, 401..740 |
| 9, field list | 768, 1024, 1280 × 800 | 386..725, in view | the same |
| 8, "Zusammengeführte anzeigen" | 360 | 17..249, in the drawer of the filters | not changed |
| 8 | 768 | 471..703, bar 88..744 | not changed |
| 8 | 1024 | 663..895, bar 280..1000 | not changed |
| 8 | 1280 | 877..1108, bar 280..1256 | not changed |

## To look at in a browser

1. Export of scripts, at 360 and 1280 px. Data: more than 200 scripts. Scripts → Export: the sentence stands beside "Select all" and wraps on a phone. Search for a word, press "Select all", empty the search: what was chosen before is still chosen.
2. Occurrences of a deliverable, at 360 and 1280 px. Data: a deliverable with so many occurrences that the drawer scrolls, the last one open. Press "Mark delivered" on the last row: the form is in view and the cursor is in the note. Press "Reopen" on a delivered row in the middle: nothing jumps.
3. The dashboard with a right taken away. Data: two browsers; in one a person with the right to read alerts is signed in, in the other an administrator takes that right from the person's role. Refresh the dashboard in the first: the tiles of the alerts go without a new sign-in.
4. Tickets without the right to read them. Data: a role without `tickets:read`. Open `/tickets`: "Access denied", and the network list shows no request for tickets, categories, users or ticket settings.
5. "Recent" in the side bar, in German. Data: open a script and then the history of its runs. Load the page again: the second entry says "Verlauf: …", also after the load.
6. An alert of a device that has a display name different from its host name: the list, the alert and the dashboard show the same name.

## Decisions for the owner

1. **Should the dashboard's other tiles go as well when a right is taken away?** They ask for `devices:read` and `audit:read`, and do not use `useReadRights`. Recommendation: yes, with the lines below; it is the same rule in the same place.
2. **Should "Select all" stop taking ticks away while the bundle is full?** Recommendation: leave it. It is one rule for every list, and changing it belongs in `W/shared/list/rowSelection.ts`.

## Lines for files of others

**`W/dashboard/DashboardPage.tsx`** (point 4 for the other tiles). Not tried. The server asks for `devices:read` for the devices, the offline devices, the patches, the security overview and the vulnerabilities, and for `audit:read` for the activity.

```ts
const GATED_READS = ['alerts', 'tickets', 'devices', 'audit'] as const;

const devices = rights.settled('devices', useDashboardQuery<DeviceStats>('/devices/stats', tick, (j: any) => j.data, { enabled: rights.enabled('devices') }));
const offline = rights.settled('devices', useDashboardQuery<OfflineDevice[]>('/devices/query', tick, (j: any) => j.data ?? [], { enabled: rights.enabled('devices'), init: { method: 'POST', body: offlineBody, skipOrgIdInjection: true } }));
const activity = rights.settled('audit', useDashboardQuery<AuditLogEntry[]>(AUDIT_PATH, tick, (j: any) => j.logs ?? j.auditLogs ?? j.data ?? [], { enabled: rights.enabled('audit') }));
const patch = rights.settled('devices', useDashboardQuery<PatchCompliance>('/patches/compliance', heavyTick, (j: any) => j.data, { enabled: rights.enabled('devices') }));
const security = rights.settled('devices', useDashboardQuery<SecurityOverview>('/security/dashboard', heavyTick, (j: any) => j.data, { enabled: rights.enabled('devices') }));
const vulns = rights.settled('devices', useDashboardQuery<VulnerabilityStats>('/vulnerabilities/stats', heavyTick, (j: any) => j, { enabled: rights.enabled('devices') }));
```

`rights` has to stand above `devices`. With more rights in the list, more people have the account read once when the page opens (everyone who lacks one of the four).

**`apps/docs/src/content/docs/features/scripts.mdx`**, "Importing and exporting script bundles", the paragraph **Export**:

```md
**Export:** on the Scripts page, click **Export**, select the scripts to include (at most 200 in one bundle), and download the bundle as a `.json` file. To fill a bundle from a long list, search for a name and press **Select all**: it takes the scripts that the search shows, and what you selected before stays selected. Bundles are portable by design: they contain no organization, partner, or user identifiers, and system-library scripts export as ordinary scripts.
```

## Release note

- Export of scripts: search the list, and see how many of your scripts are chosen and that a bundle holds 200 at most.
- An alert shows the same device name on its own page and on the dashboard as in the list of alerts.
- When a right to read alerts or tickets is taken away, their dashboard tiles go without a new sign-in.
- The ticket page says at once that there is no access when a person may not read tickets.
- Deliverables: "Mark delivered", "Waive" and "Reschedule" put the cursor in the form and show it, and an occurrence says "Due".
- On a phone, a software package can be closed and the list of condition fields fits the window.
- "Recent" in the side bar tells a script from the history of its runs.

## Pull request text

fix(web): lists and windows after the third walk

Small faults found in a walk through the finished lists and windows, one commit for each.

- **Software package:** Close stays inside the window on a phone.
- **Alerts:** the alert and the dashboard name the device as the list of alerts does.
- **Export of scripts:** a search over the list, and "200 of 2,100 chosen. A bundle holds 200 scripts at most." beside "Select all". "Select all" takes what the search shows; what was chosen before stays.
- **Dashboard:** a tile for alerts or tickets that is refused with 403 has the account read again, once for a page, and goes.
- **Tickets:** without the right to read tickets, the list, its settings, the categories and the users are not asked for. The mail queue keeps its own right. While a right is not known, the server decides, as before.
- **Occurrences of a deliverable:** the form that opens takes the focus and is scrolled into view; each occurrence says "Due" instead of "Next due".
- **Condition field:** the list fits a phone's window and is scrolled into view when it opens under its foot.
- **Recent:** the history of a script's runs says that it is one.

New texts are in all 8 languages. No change to the API, to rights or to the database.

Tests: 808 web test files ran (the changed folders and every test that reads the source from disk); `astro check` has no errors; the look-only changes were measured at 360, 768, 1024 and 1280 px.

Refs #14905
