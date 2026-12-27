# Handoff: organization and site pages link what they name and say what is cut

PR: #15326, https://github.com/LanternOps/breeze/pull/15326 (branch `fix/organizations-and-sites-small`, base `main`, `Refs #14905`)

One private note for the orchestrator: none.

## Findings

| Page | F | Result | Test |
|---|---|---|---|
| `/organizations/[id]` | F4 | fixed | `AlertsPage.orgIdParam`: "keeps the filter of the link through the switch, so a new tab shows the critical alerts and not all" |
| `/organizations/[id]` | F5 | fixed | `OrgRecordHeader`: "names the day the record was added for a … organization, not since when it is a customer" |
| `/organizations/[id]` | F6 | fixed | `OrgOverviewTab`: "shows one outstanding amount for each currency, never their sum", "says that the amount could not be loaded after …, not the sum and not zero" |
| `/organizations/[id]` | F10 | fixed | `OrgServiceTab`: "tells the form how many contracts there are…"; `DeliverableForm`: "says that the choice is cut, and where to file it under another contract" |
| `/organizations/[id]` | F16 | primary contact and Recent activity fixed; Activity tab outside a search **left** | `OrgRecordHeader`: "the name of the primary contact and the number of sites open their tabs"; `OrgOverviewTab`: "links the person and the resource", "names them without a link when the person may not open them", "gives the customer of … no link…", "links the staff member of …" |
| `/organizations/[id]` | F18 | fixed | same `OrgRecordHeader` test as F16 |
| `/organizations` | F7 | fixed | `OrganizationsBoardPage.rowMenu`: "a merge refreshes the header switcher…", "when the merged organization was selected, the selection goes to the one it was merged into…", "an import refreshes the header switcher along with the list"; `…unchecked`: "moves the selection to the surviving organization once the merged one has left the list" |
| `/organizations` | F15 | fixed | `AccountBoardTable`: "the numbers of devices, sites and open tickets open their tab of the organization, not the row", "a number is plain text for a person whose record has no such tab" |
| `/organizations` | F16 | fixed; the link of Microsoft 365 and DNS filter **left** | `IntegrationBadges`: "says why an integration needs attention in the badge itself, not only on hover", "… opens the page where it is set up", "… is no link for a member who does not manage every organization…" |
| `/organizations` | F18 | fixed | `BulkOrgImport`: "says how many rows without an organization name are left out", "says so also when no row is left to preview" |
| `/settings/sites` | F2 | fixed (the row carries the number) | `SiteList`: "turns Delete off for a site that still has removed devices, and says why"; `SitesPage`: "the number of removed devices opens them in the devices list…"; `OrgSitesTab`: "says that a site still has removed devices…" |
| `/settings/sites` | F5 | fixed | `SiteList`: "the name of the site is a real link…"; `SitesPage`: "the names in a row are links…" |
| `/settings/sites/[id]` | F2 | fixed | `SiteAppliedPoliciesList`: "the name of a device group opens its devices in the organization of the site" |
| `/settings/sites/[id]` | F5 | fixed | `SiteOverviewTab`: "the e-mail and the phone of the contact are links; the name is not" |
| `/settings/sites/[id]` | F8 | fixed | `SiteDetailsTab`: "writes the time of the save in the language of the user" |
| `/settings/sites/[id]` | F10 | fixed | `SiteRecordPage`: "leaving with an unsaved change asks once; a change taken back, or a saved one, does not ask" |
| `/settings/sites/[id]` | F11 | fixed | `SitePoliciesTab`: "says which policy was assigned and which was removed", "says what the number in Priority does" |

None was already fixed or wrong.

## Left

- Organization record F16, Activity tab outside a search: `GET /audit-logs` sends no id of the actor or the resource. Smallest server change: add `user.id` (`log.actorId`) and `resourceId` (`log.resourceId`) to `flattenEntry` in `apps/api/src/routes/auditLogs.ts`; the web reader then has to take the flat `resourceId`.
- Organizations F16, links of Microsoft 365 and DNS filter: `/integrations#m365` and `/dns-security` show the organization of the header and no address can name another one. No server change is needed: those two pages could read `?orgId=` with `useOrgIdParamSwitch`, as `/alerts` does. They were not among the given pages.

## Release notes, one line for each page

- Organization record: outstanding invoices show one amount per currency, and contacts, sites and recent activity are links.
- Organizations: the numbers and integrations in a row are links, the switcher follows a merge or an import, and the import says how many rows have no organization name.
- Sites: the names in a row are links, and a site that still has removed devices says so instead of refusing Delete afterwards.
- Site record: the page asks before unsaved changes are lost, contact and device group are links, and policy messages name the policy.

## Review

Review run: in-session reviewer subagent (one round). No high finding.

- Fixed: five integrations were links for a member whose access is limited to some organizations and whom the target refuses; a customer of the portal in Recent activity was linked to the users page; an e-mail or phone link asked about unsaved changes although the page stays.
- Fixed in another way: Microsoft 365 and DNS filter lost the organization in a new tab, so they are text (see Left).
- Not changed: the edit form and the move dialog of deliverables also stop at 100 contracts without saying so (F10 is about a new deliverable); the merge from the organization record (changed in round 2).

## Checks (round 1; the ones of the present head are under Round 2)

| Check | Result |
|---|---|
| `npx vitest run` in `apps/web` on `components/shared`, `lib` (with `__tests__` and `i18n`), `locales`, `components/organizations`, `components/sites`, the site and merge files in `components/settings`, `components/deliverables`, `AlertsPage`, `deviceCoverageLinks` | 511 files, 8172 passed, 1 todo |
| `npx vitest run contract` in `apps/api` | 287 files, 9511 passed, 3 skipped |
| `pnpm pre-pr` (ESLint on the changed files, node contracts, `astro check`), after the last code change | 57 passed, 0 failed, 0 skipped |
| `tsc` in `e2e-tests` | no error in the adapted spec; 3 errors in files this PR does not touch |

Seen red before the change, each for its own reason: 17 tests for the organization record, 21 for the list of organizations, 13 for the two site pages, 11 for the review findings.
A shared guard (`no-bare-hash-anchor`) also went red once on two new anchors and was satisfied by fixing them.

Left to CI: the full web suite, the full API unit suite, the integration suites, E2E.

Refused calls: none

## Not verified

- Nothing was looked at in a browser: neither the width of the badges with a reason, nor the phone cards, nor a real new tab.
- `organization-record.spec.ts` was adapted (it opens a row by its name). It was type checked, not run.
- Translations were not read by a native speaker.

## Decisions for the owner

1. **Merge from the organization record:** decided in round 2, it selects the surviving organization.
2. **"Customer since" is now "Added on"** for every type of organization. Breeze has no other date to show.
3. **Outstanding invoices** use the same totals as the Invoices tab (issued, not void, balance above zero).
4. **`?orgId=` links of `/alerts`** keep their hash through the switch. This needed a change in the shared hook; `/alerts` is its only user.
5. **`mailto:` and `tel:` links never ask about unsaved changes**, on every page with the shared guard. Since round 2 the browser does not ask either.
6. **A site with removed devices:** Delete is off in the menu. When only other devices are left, the dialog explains it as before.
7. The new-deliverable form also offers cancelled and expired contracts, which the server refuses. It was so before and is not in the findings.

# Round 2

All eight points hold in the code and are done.

| # | What changed | Red first |
|---|---|---|
| 1 | `useUnsavedGuard.test.ts`: the `mailto:` case is out of `cases`. The rule is next to the clicks that never arm the flag: "a mail or phone link never arms the flag either: only the beforeunload of its own click passes". | yes, for the browser's question |
| 2 | `unsavedWork.ts`: a click on a `mailto:` or `tel:` link lets exactly the next `beforeunload` pass, for 500 ms at most. `leaving` is not touched. Another click or a navigation of the router ends it at once. `unsavedWork.test.ts` checks both questions: none after the click, asked at the next `beforeunload`, asked after the short time, and a link or another navigation right after the click is asked about. | "neither the page nor the browser asks…": yes, for both schemes. The others were green, they hold the limits |
| 3 | `OrgOverviewTab.tsx`: a person whose entry names `portal_user` in its details gets no link. The server writes that under two keys, `principal` (portal) and `principalType` (AI for Office); both are read. The rule for `portal.` actions stays. Staff who download a contract document have their link back. | yes, both directions |
| 4 | `SitesPage.tsx`: the link to the organization also needs `organizations:read`. | yes |
| 5 | `OrganizationRecordPage.tsx`: a merge selects the surviving organization, with the message "Switched to …" of the list; all organizations when the survivor is not known. Comment and test corrected. The same when the dialog is closed without a result. | yes; "survivor not known" was green, it was the old behaviour |
| 6 | List of organizations: the selection still moves as soon as the merged organization leaves the list. When the merge then failed, or the server has no record of it any more, and the organization is back, the notice adds "<name> is in the organization list again. Your selection moved to <survivor> while the merge ran." The second sentence only if the page moved it. The selection is not moved back. Two new strings in all 8 locales. | yes (3 tests) |
| 7 | Every "Try again" on the overview (critical alerts, their mismatch, recent activity) reads the outstanding amount again too. An amount that is there stays until the new one arrives. | yes (4 tests) |
| 8 | `SitesPage.test.tsx`: without `devices:read` the number of removed devices is there without a link. New `OrganizationsBoardPage.merge.test.tsx`: all organizations when the survivor is not known, after a finished merge and after one without a result. | no, the behaviour was there. With the code taken out all three go red |

## What Chromium does with a mail or phone link

Tried in headless Chromium 159 with a page of a few lines: a click on a `mailto:` or `tel:` link raises `beforeunload` at once, inside the click (0 to 1 ms), and no `pagehide`; the page stays. When a listener stops the event, the browser shows its dialog, at every click.

Then with the real guard module, before and after this round:

| Steps on a page with unsaved work | Head of round 1 | Now |
|---|---|---|
| mail link; phone link | browser's dialog | none |
| mail link twice | two dialogs | none |
| mail or phone link, then a link to another page | browser's dialog, then our question | our question |
| mail link, then a reload | two dialogs | one, for the reload |
| link to another page | our question | our question |

## Tests that use the guard

A search for `unsavedWork` and `useUnsavedGuard` in the tests finds seven files: `useUnsavedGuard`, `unsavedWork`, `navigation`, `orgSwitch`, `aiConversationHandoff.flows`, `ScriptForm`, `Header`. All were run and are green.

## Checks of round 2

`origin/main` had not moved.

| Check | Result |
|---|---|
| `npx vitest run` in `apps/web` on the folders of round 1, `components/settings` complete, and the seven files above | 772 files, 12500 passed, 1 todo |
| `npx vitest run contract` in `apps/api` | 287 files, 9511 passed, 3 skipped |
| `pnpm pre-pr`, after the last code change | 57 passed, 0 failed, 0 skipped |

Left to CI: the full web suite, the full API unit suite, the integration suites, E2E. Refused calls in round 2: none.

## Not verified in round 2

- Firefox and Safari with a mail or phone link. If one raises the event later than 500 ms after the click, its question appears.
- Headless Chromium has no program for such links. Whether a system dialog that asks which program to open changes anything was not seen.
- The pages themselves were not opened in a browser, only the guard module.
- The new translations were not read by a native speaker.

## Notes

- (Done in round 3: "Try again" stands at the amount.)
- The notice about a merge that goes on exists on the list of organizations only. Whoever closes the dialog on the organization record gets the selection moved with its message, and no later word about a merge that fails. It was so before.

# Round 3

Commit: `df42c914e7` on `fix/organizations-and-sites-small`. All three points hold in the code and are done. No new text was needed: the button uses the "Try again" that is there in all 8 locales.

| # | What changed | Red first |
|---|---|---|
| 1 | `OrgOverviewTab.tsx`: when the amount could not be loaded, "Try again" stands under it, beside the link of the figure and not in it. It reads only the amount. When that fails again, the button stays. The "Try again" of the lists still reads the amount too. | yes |
| 2 | `auditResourceLink.ts`: an entry that says that an organization was merged away or erased gives no link. In the record of the surviving organization that is `org.merge.requested`. No request was added. A failed merge (`org.merge.failed`, `org.merge.unfenced_by_sweeper`) and an archive keep the link, the organization is still there. | yes (8 tests); the 7 cases that keep a link or already had none were green |
| 3 | `IntegrationBadges.tsx`: the reason wraps under the name in the badge, at any place if a word is too long, and is always there in full. A badge with a reason has less round corners, one without is unchanged. | yes, in Chromium and as a unit test |

## Widths, measured in Chromium

The real table with sample rows, five data columns and manual order, on a page of its own. "Smallest" is the width below which the table does not go.

| Language | `main`, smallest | Round 2 | Now | Now in a room of 718 px |
|---|---|---|---|---|
| en | 657 | 725 | 657 | 718 |
| de-DE | 761 | 859 | 761 | 761 |
| es-419 | 691 | 771 | 691 | 718 |
| fr-CA, fr-FR | 674 | 776 | 674 | 718 |
| it-IT | 681 | 777 | 681 | 718 |
| pt-BR | 693 | 798 | 693 | 718 |
| tr-TR | 642 | 719 | 642 | 718 |

The numbers differ from the 886 and 819 of the report because the sample rows differ; the growth (68 px in English) is the same within a pixel. German still scrolls at 1024 px with these rows, as on `main`.

## Decisions for the owner

1. The merged organization is a name, not a link to the surviving one. The entry carries the survivor, but it is shown in the survivor's own record, so the link would lead to the page one is on, under another name.
2. The server writes `org.merge.requested` when a merge starts. If that merge fails, the organization is still there and its name in this one entry has no link either.
3. The rule is in the shared helper, so the audit log page follows it too.

## Checks of round 3

`origin/main` had not moved.

| Check | Result |
|---|---|
| `npx vitest run` in `apps/web` on `components/audit`, `components/organizations`, `lib/__tests__`, `lib/i18n`, `locales`, the guards in `components/shared` | 167 files, 2833 passed, 1 todo |
| ESLint on the changed files | no finding |
| `pnpm pre-pr` (with the type check of the web app), after the last code change | 57 passed, 0 failed, 0 skipped |

Left to CI: the full web suite, the full API unit suite, the contract and integration suites, E2E. No review round was run. Refused calls: none.

## Not verified in round 3

- The whole page was not opened with a server. The table and the overview tab were rendered in Chromium with sample data only.
- In German, long words of a reason break without a hyphen in a narrow column ("fehlgeschla|gen"). The full text is also in the title and the accessible name.
- Firefox and Safari.
