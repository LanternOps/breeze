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
| `/organizations/[id]` | F16 | primary contact and Recent activity fixed; Activity tab outside a search **left** | `OrgRecordHeader`: "the name of the primary contact and the number of sites open their tabs"; `OrgOverviewTab`: "links the person and the resource", "names them without a link when the person may not open them", "gives the person of … no link: it can be a customer of the portal…" |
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
- Not changed: the edit form and the move dialog of deliverables also stop at 100 contracts without saying so (F10 is about a new deliverable); the merge from the organization record (see decisions).

## Checks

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

1. **Merge from the organization record.** It still selects "All organizations" when the merged organization was selected; a test and a comment in the code say that this is on purpose. The list now selects the surviving organization, as the brief asks. Should the record do the same?
2. **"Customer since" is now "Added on"** for every type of organization. Breeze has no other date to show.
3. **Outstanding invoices** use the same totals as the Invoices tab (issued, not void, balance above zero).
4. **`?orgId=` links of `/alerts`** keep their hash through the switch. This needed a change in the shared hook; `/alerts` is its only user.
5. **`mailto:` and `tel:` links never ask about unsaved changes**, on every page with the shared guard.
6. **A site with removed devices:** Delete is off in the menu. When only other devices are left, the dialog explains it as before.
7. The new-deliverable form also offers cancelled and expired contracts, which the server refuses. It was so before and is not in the findings.
