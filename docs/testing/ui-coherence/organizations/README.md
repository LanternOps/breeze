# Organizations and sites

Marked in code at: `12327764e1c0b3c3c779e61c9a8ff5bd3ea36647`, 2026-12-22. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| [`/organizations/[id]`](organizations-id.md)<br>`pages/organizations/[id].astro` | `OrganizationRecordPage` | Record | done | not run | 30 |
| [`/organizations`](organizations.md)<br>`pages/organizations/index.astro` | `OrganizationsBoardPage` | List | done | not run | 19 |
| [`/settings/sites/[id]`](settings-sites-id.md)<br>`pages/settings/sites/[id].astro` | `SiteDetailPage` | Record | done | not run | 13 |
| [`/settings/sites`](settings-sites.md)<br>`pages/settings/sites/index.astro` | `SitesPage` | List | done | not run | 9 |

## Notes for the reviewer

- The organization *settings* page is in [settings](../settings/README.md).
- `SiteDetailPage` only draws `components/sites/record/SiteRecordPage.tsx`, which is what was marked.
- `AuditLogViewer`, `SiteList` and the billing lists are used on more than one page. Each is marked where it is used, and its finding says so.

## Types

Read from each component at `345ef930c0`. They match the types the plan inferred.

## Findings by order of work

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|
| 1 | [`/organizations/[id]`](organizations-id.md) F3 | 15 | The Overview can say "No open critical alerts." next to a tile that counts one critical alert, because an acknowledged alert is in the tile and not in the list. | A | S | |
| 2 | [`/organizations/[id]`](organizations-id.md) F7 | 15 | A filter on the Contacts tab without a match says "No contacts yet. Add one, or import a CSV", and there is no way to clear it. | A | S | |
| 3 | [`/organizations`](organizations.md) F1 | 15 | When some organizations could not be checked, the figures and the filter counts leave them out without a mark on the numbers, and a filter on them can say that no organization matches. | A | S | |
| 4 | [`/organizations`](organizations.md) F6 | 10 | "No backup configured" says it opens backup for the organization, and "No policy assigned" is meant for it, but both links open the page without the organization. | A | S | |
| 5 | [`/organizations`](organizations.md) F8 | 9 | If the progress of a merge cannot be read, the dialog asks again without end, says nothing, and cannot be closed. | A | S | |
| 6 | [`/settings/sites/[id]`](settings-sites-id.md) F1 | 15 | The choice of policies to assign offers only the first 25 active policies, and is empty without a word when they cannot be read. | A | S | |
| 7 | [`/settings/sites`](settings-sites.md) F1 | 15 | A search without a match says "No sites yet. Add a site to an organization to get started.", and offers no Clear. | A | S | |
| 8 | [`/organizations/[id]`](organizations-id.md) F1 | 13 | The Billing tab shows only the newest 50 contracts, invoices and quotes and does not say so, and the outstanding and overdue figures above the invoices count only those 50. | A | M | |
| 9 | [`/organizations/[id]`](organizations-id.md) F2 | 4 | The Overview counts every device that is not online as "Offline": devices in maintenance, updating, quarantined or pending too. The Devices tab tells them apart, so the two disagree. | B | S | |
| 10 | [`/organizations/[id]`](organizations-id.md) F4 | 13 | The list of critical alerts on the Overview stops at 10 without saying so, and its link opens all alerts of the organization, not the critical ones. | B | S | |
| 11 | [`/organizations/[id]`](organizations-id.md) F8 | 13 | On the Contacts tab the site choice stops at 100 sites, and a contact at a later site reads "Site unavailable". | B | S | |
| 12 | [`/organizations/[id]`](organizations-id.md) F10 | 13 | The contract choice for a new deliverable stops at 100 contracts and does not say so. | B | S | |
| 13 | [`/organizations/[id]`](organizations-id.md) F12 | 15 | Documents, key dates, the Service tab, the summary on the Overview and the controls on the Trust tab show a load error without Retry. | B | S | |
| 14 | [`/organizations/[id]`](organizations-id.md) F13 | 15 | When the check behind a missing record fails, for example on a server error, the page says "Organization not found" and offers no Retry. | B | S | |
| 15 | [`/organizations/[id]`](organizations-id.md) F15 | 9 | One click on a checkbox in the Documents list changes whether the customer sees the document in the portal, without asking and without Undo. | B | S | |
| 16 | [`/organizations/[id]`](organizations-id.md) F16 | 2 | On the record a contact's e-mail, phone and site, the actor and the resource of an activity, and the primary contact are plain text. | B | S | |
| 17 | [`/organizations/[id]`](organizations-id.md) F24 | 9 | After a merge from the record the organization switcher in the header still lists the organization that is gone; after an archive it does not. | B | S | |
| 18 | [`/organizations/[id]`](organizations-id.md) F25 | 9 | When the figures cannot be read again after a change to a contact or a site, the header keeps the old values and nothing says so. | B | S | |
| 19 | [`/organizations/[id]`](organizations-id.md) F26 | 15 | A user whose role cannot read organizations sees "Something went wrong" and "Check your connection" on the record. | B | S | |
| 20 | [`/organizations/[id]`](organizations-id.md) F27 | 15 | Reports of an inactive organization stop at 50 definitions and 25 runs without saying so, and a failed read has no Retry. | B | S | |
| 21 | [`/organizations/[id]`](organizations-id.md) F30 | 12 | Going to another tab and back loses the filter of the Devices tab. | B | S | |
| 22 | [`/organizations`](organizations.md) F2 | 15 | A shared link with a filter first says that no organization matches, while the check is still running. | B | S | |
| 23 | [`/organizations`](organizations.md) F3 | 15 | An organization that the check did not return reads "Unavailable", with no notice above the list and no Retry. | B | S | |
| 24 | [`/organizations`](organizations.md) F4 | 4 | The line under the list says "active accounts" but counts every listed organization, also trial ones and, for system users, suspended and churned ones. | B | S | |
| 25 | [`/organizations`](organizations.md) F7 | 9 | After a merge the organization switcher in the header still lists the organization that is gone, and after an import it lacks the new ones. | B | S | |
| 26 | [`/organizations`](organizations.md) F10 | 15 | If the preview of a merge fails, only a passing message says so: the dialog then holds only the choice of organization, without Retry. | B | S | |
| 27 | [`/organizations`](organizations.md) F12 | 12 | The search is lost on reload, and the search and the sorting are not in a shared link. | B | S | |
| 28 | [`/organizations`](organizations.md) F15 | 5 | The numbers of devices, sites and open tickets in a row are plain text. | B | S | |
| 29 | [`/organizations`](organizations.md) F16 | 2 | An integration in a row is not a link, and why it needs attention is only in a hover title. | B | S | |
| 30 | [`/organizations`](organizations.md) F18 | 9 | The import drops rows that have no organization name and does not say how many. | B | S | |
| 31 | [`/settings/sites/[id]`](settings-sites-id.md) F3 | 12 | Going to another tab and back loses the filter of the Devices tab. | B | S | |
| 32 | [`/settings/sites/[id]`](settings-sites-id.md) F10 | 14 | Leaving the page with unsaved changes in Details loses them without a warning; a tab switch keeps them. | B | S | |
| 33 | [`/settings/sites`](settings-sites.md) F2 | 9 | Delete is offered for a site that still has removed devices, and is then refused. | B | S | |
| 34 | [`/settings/sites`](settings-sites.md) F5 | 2 | The names of the site and the organization in a row are plain text, so neither opens in a new tab. | B | S | |
| 35 | [`/settings/sites`](settings-sites.md) F7 | 12 | The search is lost on reload and is not in a shared link. | B | S | |
| 36 | [`/organizations/[id]`](organizations-id.md) F6 | 4 | Outstanding invoices on the Overview adds up amounts in different currencies and shows the sum in the organization's own currency. | B | M | |
| 37 | [`/organizations/[id]`](organizations-id.md) F9 | 6 | Contacts cannot be searched by name, e-mail or phone; only site and role can be chosen. | B | M | |
| 38 | [`/organizations/[id]`](organizations-id.md) F11 | 13 | Sorting the Activity tab by a column sorts only the 25 rows on screen, so the first row is not the first of the log. | B | M | |
| 39 | [`/organizations/[id]`](organizations-id.md) F14 | 6 | The Tickets tab has three status choices and no search or filter, and tickets beyond the newest 100 cannot be reached from it. | B | M | |
| 40 | [`/organizations/[id]`](organizations-id.md) F17 | 10 | The record has no way to the organization's custom fields, printers or backups. | B | M | |
| 41 | [`/organizations/[id]`](organizations-id.md) F19 | 12 | The status choice on Tickets, the filters on Billing, the filters and page on Contacts, the category on Documents, and the filters, page and sorting on Activity are lost on reload. | B | M | |
| 42 | [`/organizations`](organizations.md) F9 | 4 | The preview of a merge lists the names of database tables. | B | M | |
| 43 | [`/organizations`](organizations.md) F14 | 6 | Search, filters and sorting are controls of this page alone, and two filters cannot be combined. | B | M | |
| 44 | [`/settings/sites`](settings-sites.md) F6 | 6 | The search finds only the name of the site or organization, not the address or the contact, and it is there only from six sites up. | B | M | |
| 45 | [`/settings/sites`](settings-sites.md) F8 | 13 | The table is written by hand: no sorting, no paging and no choice of columns. | B | M | |
| 46 | [`/settings/sites/[id]`](settings-sites-id.md) F6 | 10 | The site's custom fields cannot be reached from its record. | B | L | |
| 47 | [`/organizations/[id]`](organizations-id.md) F5 | 4 | "Customer since" shows the day the record was created in Breeze, also for an internal organization. | C | S | |
| 48 | [`/organizations/[id]`](organizations-id.md) F18 | 5 | The number of sites in the header is plain text. | C | S | |
| 49 | [`/organizations/[id]`](organizations-id.md) F21 | 9 | After Restore the message is only "Restore", not that the organization was restored. | C | S | |
| 50 | [`/organizations/[id]`](organizations-id.md) F22 | 14 | Deleting a contact or a document uses the browser's own confirmation. | C | S | |
| 51 | [`/organizations/[id]`](organizations-id.md) F23 | 13 | The Activity tab shows a second page title inside the record. | C | S | |
| 52 | [`/organizations/[id]`](organizations-id.md) F28 | 4 | The record says "Work in this org" and "org-level" instead of organization. | C | S | |
| 53 | [`/organizations`](organizations.md) F11 | 15 | The archived organizations show a load error without Retry. | C | S | |
| 54 | [`/organizations`](organizations.md) F17 | 4 | The page calls the same thing organization and account: "Accounts", "Account readiness", "active accounts". The row menu says "Work in this org". | C | S | |
| 55 | [`/organizations`](organizations.md) F19 | 13 | The page header is written by hand instead of `PageHeader`. | C | S | |
| 56 | [`/settings/sites/[id]`](settings-sites-id.md) F2 | 2 | In the list of policies that also apply at the site, the name of the device group is plain text. | C | S | |
| 57 | [`/settings/sites/[id]`](settings-sites-id.md) F4 | 3 | The record has no Delete; only the lists of sites have it. | C | S | |
| 58 | [`/settings/sites/[id]`](settings-sites-id.md) F5 | 2 | The contact's e-mail and phone on the Overview are plain text; the list of sites links the phone. | C | S | |
| 59 | [`/settings/sites/[id]`](settings-sites-id.md) F8 | 4 | The time in "Saved at" ignores the language of the user: only the 12 or 24 hour choice is followed. | C | S | |
| 60 | [`/settings/sites/[id]`](settings-sites-id.md) F9 | 9 | Without the right to edit, Details is a form that is switched off and does not say why. | C | S | |
| 61 | [`/settings/sites/[id]`](settings-sites-id.md) F11 | 9 | After assigning or removing a policy the message is only "Saved", and the field "Priority" does not say what a number does. | C | S | |
| 62 | [`/settings/sites/[id]`](settings-sites-id.md) F12 | 15 | The responsible contacts on Details show a load error without Retry. | C | S | |
| 63 | [`/settings/sites/[id]`](settings-sites-id.md) F13 | 13 | The header is written by hand and has a back arrow beside the breadcrumbs. | C | S | |
| 64 | [`/settings/sites`](settings-sites.md) F3 | 15 | With all organizations in view, a failed read says "Couldn't load sites for this organization." | C | S | |
| 65 | [`/settings/sites`](settings-sites.md) F4 | 15 | Before the first read starts, the page says "No sites yet" for a moment. | C | S | |
| 66 | [`/settings/sites`](settings-sites.md) F9 | 13 | The page header is written by hand instead of `PageHeader`. | C | S | |
| 67 | [`/organizations/[id]`](organizations-id.md) F20 | 13 | The contacts and the documents are tables written by hand: no sorting and no choice of columns. | C | M | |
| 68 | [`/organizations/[id]`](organizations-id.md) F29 | 13 | The header is written by hand, Settings is a button instead of a link, and the More menu is not the shared menu. | C | M | |
| 69 | [`/organizations`](organizations.md) F5 | 5 | The number on the Archived filter is the number of loaded rows: during a search it counts only the matches, and it stops at the page limit. | C | M | |
| 70 | [`/organizations`](organizations.md) F13 | 13 | The list is drawn by hand instead of `ObjectList`: only the name and the open tickets can be sorted, each in one direction, and there is no paging and no choice of columns. | C | M | |
| 71 | [`/settings/sites/[id]`](settings-sites-id.md) F7 | 5 | Tickets, network monitoring, printers, network baselines, network changes and software have a link without a number on the Overview; the others, except the network map, have one. | C | M | |

## Shared faults

Each is described once here. The page files name it in one line. In a "Belongs to" line, S1, F1 to F4 and C1 to C4 are the waves of the [shared parts plan](../../../superpowers/plans/web-ui/2026-12-22-shared-ui-parts.md), not findings. `ErrorState`, `NoMatchState` and `LoadingState` are in `components/shared/states/`; `RecordFacts`, the record shell and the shared filter bar are not on `main` at the marked commit.

- **The page header is written by hand instead of `PageHeader` or the record shell:** [`/organizations/[id]`](organizations-id.md) F29, [`/organizations`](organizations.md) F19, [`/settings/sites/[id]`](settings-sites-id.md) F13, [`/settings/sites`](settings-sites.md) F9. The two records are part of waves C1 and C2.
- **A load error has no Retry:** [`/organizations/[id]`](organizations-id.md) F12 and F27, [`/organizations`](organizations.md) F10 and F11, [`/settings/sites/[id]`](settings-sites-id.md) F12. The fix is `ErrorState` (wave S1).
- **"No match" is drawn as "none yet":** [`/organizations/[id]`](organizations-id.md) F7, [`/settings/sites`](settings-sites.md) F1, which the organization's Sites tab shares. The fix is `NoMatchState` (wave S1).
- **Search, filters or sorting are not in the address:** [`/organizations/[id]`](organizations-id.md) F19 and F30, [`/organizations`](organizations.md) F12, [`/settings/sites/[id]`](settings-sites-id.md) F3, [`/settings/sites`](settings-sites.md) F7. They go with the filter bar (wave F1).
- **A list or a choice is cut without saying so:** [`/organizations/[id]`](organizations-id.md) F1, F4, F8, F10 and F27, [`/settings/sites/[id]`](settings-sites-id.md) F1.
- **A list is a table written by hand:** [`/organizations/[id]`](organizations-id.md) F20, [`/organizations`](organizations.md) F13, [`/settings/sites`](settings-sites.md) F8. `ObjectList` exists; no wave moves these lists yet.

## Scenarios

From `docs/agents/ui-coherence.md` §4. Read in code only; none was run in the app.

- S2, from a site, open its policies, networks, software, alerts and custom fields without using the sidebar: partly, in code. The Overview of the site links its policies, network assets and map, software and alerts (`components/sites/record/SiteOverviewTab.tsx:110-212`); custom fields are missing ([site](settings-sites-id.md) F6)
- S11, set up DNS security for some organizations and see on its page which organizations and sites it covers: fails in code. The page has four tabs and no statement of coverage (`components/dnsSecurity/DnsSecurityPage.tsx:51-54`), and its list of integrations has no column for the organization or site (`components/dnsSecurity/DnsSecurityIntegrationsTab.tsx:302-306`). The page belongs to [security](../security/README.md), where it is [DNS Security](../security/dns-security.md) F3
