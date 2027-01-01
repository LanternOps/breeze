# Handoff: names, lists and refused buttons on the settings and integration pages

Work branch: `fix/settings-faults-rest`, made from `origin/fix/shared-parts-joined-7`. **No pull request was opened** (as asked); its title and text are under "Pull request text". `origin/main` was not merged.

Point 1 = names are plain text, 2 = lists have no sorting and no pages, 3 = buttons the server always refuses. Paths are under `apps/web/src/components/`.

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | AI agents (`settings/ai-agents`) | 1: owning organization, open circuits, spend today, graduation groups | fixed | `settings/OrgName.tsx` is the part for it |
| 2 | AI usage | 1: selected organization | fixed | users and organizations in the breakdown were links already: `settings/aiModels/AiUsageBreakdown.tsx:148` |
| 3 | Script authoring | 1: selected organization | fixed | |
| 4 | Ticketing (routing, test panel, forms, checklist templates, Gmail mailbox, business hours) | 1: organizations, the technician a rule assigns | fixed | |
| 5 | Deliverable templates | 1: owning organization | fixed | |
| 6 | Partner settings (customer portal, drill-down, billing profile use) | 1: organizations, notification channels | fixed | a channel is a link only under its own organization, because the target page shows no other |
| 7 | API keys | 1: creator | fixed | a creator without a readable name stays text. `ApiKeyList.tsx` is somebody else's file |
| 8 | Organization settings, remote access | 1: site and device of a tunnel | fixed | the asset of a rule is left: the answer has only its name (needs the API) |
| 9 | Integrations | 1: scope bar, connection health (open and recent), Microsoft 365 headings and consent | fixed | the recent rows now also name the organization |
| 10 | Integrations, old Microsoft 365 permissions; catalog, organization prices of an item | 1: organization | fixed | a link for a person who may open the organization |
| 11 | Integrations, EDR and backup mapping | 1: organization, device | was fixed already | `integrations/EdrTenantMapping.tsx:339`, `integrations/BackupProviderCustomerMapping.tsx:351`. An endpoint without a device has no record to open |
| 12 | Organization import preview (`organizations/OrgImportPreviewTable.tsx`) | 1: matched organization | needs the API | the answer has no id of the matched organization |
| 13 | Integrations, PSA tickets, UniFi telemetry | 1: ticket, device | needs the API | the answer has no id that opens a record here |
| 14 | Partner settings, Pax8 order | 1: quote | needs the API | no quote number or name in the answer |
| 15 | Access reviews, Roles, Wisp memory, AI models | 1: users, organizations | was fixed already | `settings/AccessReviewPage.tsx:1055`, `settings/RoleManager.tsx:1103`, `settings/WispMemoryPage.tsx:314`, `settings/aiModels/FeatureDefaultsCard.tsx` |
| 16 | Users, move to another organization; AI agents, summary of an agent that is being edited; EDR endpoints, webhooks, PSA connections, tool sources and UniFi consoles whose organization shows only as an id | 1 | left | the key in the dialog has no organization id; the summary sits in an unsaved form; an id is shown only where the name is not known |
| 17 | AI agents | 2: active and disabled agents, circuits, spend, both graduation tables | fixed | a graduation list that the server cut gets no order and says so |
| 18 | AI usage | 2: quality table; both tables when the server cut them at 200 rows | fixed | the cut is now named |
| 19 | Partner settings: AI models, customer portal, payment authorizations | 2 | fixed | models: one list for each connection |
| 20 | Ticketing: forms, canned responses, checklist templates, business hours | 2 | fixed | |
| 21 | Deliverable templates | 2 | fixed | |
| 22 | Roles, people with a role | 2 | fixed | the list of roles was right already: `settings/RoleManager.tsx:201` |
| 23 | Access reviews, people in a review | 2 | fixed | "Select all" and the bulk buttons act on the page that is shown |
| 24 | SSO providers, known guests | 2 | SSO: fixed; known guests: was fixed already | `settings/KnownGuestsSettings.tsx:8` |
| 25 | Organization settings, remote access | 2: sites, rules, tunnels | fixed | tunnels are cut by the server at 100: no order, and a notice |
| 26 | Integrations: webhooks, SentinelOne sites, Huntress organizations, stale Microsoft 365 permissions, UniFi mapping and telemetry | 2 | fixed | |
| 27 | Tool sources and discovered tools | 2 | fixed | the page now reads every page of sources |
| 28 | Integrations: EDR mapping and endpoints, backup customers | 2 | was fixed already | `integrations/EdrTenantMapping.tsx:10`, `integrations/EdrUnlinkedEndpoints.tsx:58`, `integrations/BackupProviderCustomerMapping.tsx:307` |
| 29 | Service principals; catalog, organization prices of an item | 2 | fixed | service principals had pages (they can now be sorted too); their keys were right already: `settings/PrincipalKeys.tsx:7` |
| 30 | PSA connections, connection health | 2 | left | the server cuts at 50 and 500. PSA connections and open health rows say so; recent health rows do not (needs the API) |
| 31 | Integrations: PSA alert ticket activity, Pax8 subscriptions of an organization, catalog items by type, SKU or cost | 2 | needs the API | pages come from the server without a sort |
| 32 | Partner settings, drill-down of a setting | 2 | needs the API | more rows are loaded on demand, without a total or a sort |
| 33 | TD SYNNEX price file and catalog search | 2 | left | search results, 50 and 20 rows; the 20 are not named as a cut |
| 34 | UniFi collectors, billing rates | 2 | left | one form for each console; a matrix of few profiles by work types |
| 35 | Ticket categories, statuses, routing rules, checklist steps, form fields, AI fallback models | 2 | left | the order is set by hand and is the meaning of the list |
| 36 | Fixed short lists: connection cards, UniFi keys, sync history, Microsoft 365 permissions, holidays, week editor, priorities, sending domains and their DNS records, mailbox cards, e-mail templates, notification choices, flow limits, plan, settings catalog, SLA table, passkeys | 2 | left | a few fixed rows each |
| 37 | Organization settings: general, branding, notifications, security, approval security, AI, portal, ticketing, billing, remote access, event logs | 3 | fixed | fields can be read and not changed, with one sentence that says so |
| 38 | Organization settings: audit retention, domains, AI models | 3 | was fixed already | `settings/OrgAuditRetentionSettings.tsx:31`, `settings/orgDomains/OrgDomainsTab.tsx` |
| 39 | SSO providers, known guests | 3 | fixed | |
| 40 | Partner settings: cards that save by themselves, page Save, payments, customer domains, script reviewer | 3 | fixed | |
| 41 | Ticketing, catalog defaults, time tracking | 3 | fixed | statuses and priorities: administrators only, as the route asks |
| 42 | AI agents, script authoring, Wisp memory | 3 | fixed | an agent can still be opened to read it |
| 43 | Integrations: SentinelOne, Huntress, backup, EDR, UniFi, Google Workspace, Microsoft 365, PSA alert tickets, TD SYNNEX, Pax8 link, tool sources | 3 | fixed | |
| 44 | Integrations: webhooks, PSA connections and import, EDR mapping and endpoints, backup mapping, Stripe | 3 | was fixed already | `webhooks/WebhooksPage.tsx:71`, `psa/PsaConnectionsPage.tsx:228`, `integrations/EdrTenantMapping.tsx:70`, `integrations/EdrUnlinkedEndpoints.tsx:23`, `integrations/BackupProviderCustomerMapping.tsx:76` |
| 45 | Users, Roles, Access reviews, API keys, Service principals, Custom fields, Catalog, Deliverable templates, Billing rates | 3 | was fixed already | `settings/UsersPage.tsx:69`, `settings/RolesPage.tsx:40`, `settings/AccessReviewPage.tsx` (`canWrite`), `settings/ApiKeysPage.tsx:35`, `settings/PartnerServicePrincipalsPage.tsx:121`, `settings/CustomFieldsPage.tsx:102`, `settings/CatalogItemsTab.tsx:660`, `settings/DeliverableTemplatesPage.tsx:176`, `billing/BillingRatesTab.tsx:62` |
| 46 | Script authoring | 3: wider limits for a lane that is already on | left | whether a change is refused depends on the values; the server's answer is shown |
| 47 | Partner settings, AI models | 3: Save of the options of a model that the script reviewer uses | left | needs one more right in that one case; the server's answer is shown |
| 48 | Partner settings | 3: Save of an edit without its right | left | the fields can be typed in; Save is then off and the status line says "read only". See the decisions |
| 49 | Persons limited to some sites (webhooks, PSA connections, Microsoft 365 cards, circuit reset) | 3 | left | the page cannot know this limit |
| 50 | Wisp memory | 3: "From conversation" on shared memory | left | the page cannot know whose conversation it was |
| 51 | Variables, enrollment keys, connected apps, the lists of users and API keys, portal users, contacts, work types, accounting, Pax8 integration | 1, 2, 3 | left | somebody else's files |

Pages that only redirect have nothing to fix: organization list, sites, security, filters, alert templates, webhooks, deprecations and the old `settings/integrations/*` addresses.

**Point 1: open.** What is left needs the API (rows 8, 12, 13, 14), the names in row 16, and the files of somebody else in row 51.
**Point 2: open.** What is left needs the API (rows 30, 31, 32), the unnamed cut of the TD SYNNEX search in row 33, and the files in row 51.
**Point 3: open.** What is left are rows 46 to 51.

## What was asked for, and where it stands

- Names, lists, buttons on the pages named: done as in the table.
- Web only: nothing under `apps/api`, `packages/` or `components/shared` was changed, and none of the files named as somebody else's.
- Pull request: not opened; text below.

## Deviations

- Sorting of card lists uses the sort choice (`ListSortSelect`), since they have no column headers.
- The AI quality table uses the same choice and not its headers: each header shows on hover what its number means, and `shared/SortableTh.tsx` cannot carry a `title`. The line to add there: `title?: string;` in `SortableThProps`, and `title={title}` on the `<th>`.
- Short lists inside a row (circuits, spend) and the models of one connection offer an order from ten rows on.
- Tests were not first for every control: see "Seen red".
- The notice about tunnels says that they can belong to other organizations, because the list is read for all of them.

## What to look at in a browser

Look at each at 390, 1024 and 1280 px. Nothing was looked at in a browser here.

1. Settings, Organizations, one organization, as a person with only `organizations:read`: every tab can be read, one sentence says that nothing can be changed, no field takes text.
2. The same with the portal settings request failing (Branding): Retry works.
3. Organization settings, Billing, as a person with `billing:manage` but not `invoices:write`: tax and address are locked, reminders can be changed, Save is on after such a change and asks for the second factor.
4. AI agents with more than 50 agents: sort choice, pages, and a link `#agent=<id of a disabled agent>` opens the section and the page it is on.
5. AI agents as a person without `ai_agents:write`: "View" in place of "Edit", no "Run now", no "New agent".
6. AI usage, Quality, with two or more models: the sort choice. With 200 rows or more: the sentence about the cut.
7. Access reviews, a review of more than 50 people: "Select all" counts only the page shown; the next page starts with none selected.
8. Ticketing, Templates: more than 25 checklist templates, intake forms and canned responses have pages, and Back stays on the tab.
9. Partner settings, Payments, with more than 25 clients without an authorization: pages and sorting, also for a reader.
10. Integrations, Microsoft 365: the organization in the heading and in the consent question is a link, and the sentence reads well in German and Turkish.
11. Integrations with an open and a resolved connection problem of one organization: both rows name it.
12. Integrations as a person without `organizations:write`: no Add, Sync or Save on SentinelOne, Huntress, backup and EDR.
13. Organization settings, Remote access, with 100 or more open tunnels: the notice at every site, no sort headers.

## Seen red

- Before the code: `WebhookList` and `SsoProviderList` (4 tests), the other integration and tool lists (16), `OrgSettingsPage.permissions` (14 and the scope case), ticketing and catalog in `readOnlySettings` (9), `refusedButtons` (14), `aiPages.permissions` (8 of 9), `recordLinks` (15), `orgLinks` (6), `sortedLists` (18 before the code; the payment list after its fixture was repaired, against the old file; the focus case before its fix), and every test for a review point, the old Microsoft 365 permissions, the catalog prices and the service principals.
- Written after the code, then proven with a change that makes the check say "allowed", or the list say "every row": 63 tests and 4 tests went red, among them the first half and the partner group of `readOnlySettings`, `OrgRemoteAccessSettings.lists`, the PSA card, TD SYNNEX, payments, the script reviewer and one of the two Partner settings layout tests.
- **Not proven red:** the `CustomerDomainsCard` test for a refused list, the new Wisp memory test, the second Partner settings layout test, the links of sites in the remote access test. The test that a link to a disabled agent shows its page passed before the change too (the list had no pages); it guards against a loss.

## Review

Review run: in-session reviewer subagent. It reported 8 points. Fixed, each with a test: Retry for readers on two cards; payment settings of an organization by their own right; the tunnel notice; the focus target in the disabled agents; the scope of platform administrators; the right behind the channel link. Left: rows 46 and 48.

## Checks

| check | result |
|---|---|
| Web tests: `components/{settings,integrations,billing,psa,toolSources,trustCenter,webhooks,callerVerification,shared}`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, every web test that reads the source from disk, and the tests elsewhere that import these components | 924 files of 924 chosen passed (the web app has 3433); 15,979 tests passed, 1 todo |
| The service principals got their sort choice while that run was going. After it: the files of that page | 94 tests passed |
| After the last code change: every test that reads the source, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` | 240 files of 240 passed; 5,056 tests passed, 1 todo |
| `pnpm pre-pr`, complete, after the last code change (includes `astro check`, eslint and the API typecheck) | 66 passed, 0 failed, 0 skipped |
| API contract tests | not run: nothing that they read was changed |
| Refused calls | none |

## Not verified

- No browser, no API and no database were used. Layout and focus were not looked at.
- Playwright specs were not run. None uses a control that changed for an administrator, so none was adapted.
- The documentation was searched for the controls that changed; no text there is now wrong.
- The translations were written here and not read by native speakers.
- The full web suite and everything of the API are left to CI.

## Decisions for the owner

1. **Should Partner settings lock each tab for a person without its right, instead of only Save?** Recommendation: yes, in a change of its own; the page mixes four rights in one Save, and each tab must know its own.
2. **Should the script authoring page ask for the approver's right for every wider limit?** Recommendation: leave it; the server's answer says which right is missing, and smaller limits stay possible.
3. **Should the API send ids and a sort for the lists in rows 12 to 14 and 30 to 32?** Recommendation: yes, ids first; they are small additions.

## For the next waves

- `settings/OrgName.tsx`: `OrgName`, `OwnerOrgName` (looks the name up) and `OrgInText` (a link inside a translated sentence).
- `settings/SortedList.tsx`: sort choice and pages around a list without headers. `useSortedPages` is for tables. Use `inAddress={false}` on tabs that keep their name in the address.
- `settings/PermissionFieldset.tsx`: keep Retry and pagers outside it.
- A web test that mocks `stores/auth` now also needs `useAuthStore` for these components, and a mock of `lib/authScope` needs `useJwtClaims`.

## Private notes

One private note for the orchestrator for each of these files: `apps/api/src/routes/ai/scriptPolicy.ts`, `apps/api/src/routes/aiAgents.ts`, `apps/api/src/routes/agents/mtls.ts`, `apps/api/src/routes/sso.ts`, `apps/api/src/routes/tunnels.ts`, `apps/api/src/routes/officeAddin/bindingsAdmin.ts`, `apps/api/src/routes/accessReviews.ts`, `apps/api/src/routes/sentinelOne.ts`, `apps/api/src/routes/huntress.ts`, `apps/api/src/routes/stripeConnect/index.ts`, `apps/api/src/routes/toolSources.ts`, `apps/api/src/routes/psaAlertTicketing.ts`, `apps/api/src/routes/catalog/enrich.ts`, `apps/api/src/routes/partnerSendingDomains.ts`, `apps/api/src/routes/partnerLoginBranding.ts`.

## Release note

On the settings and integration pages, organization, site, device and user names now open their record, and long lists can be sorted and have pages. Settings that your role may not change are shown read-only, and buttons you cannot use are no longer offered.

## Pull request text

Title: `fix(web): names, lists and permissions on the settings and integration pages`

````markdown
## Summary

- **Names open their record.** Organizations, sites, devices, users and notification channels on the settings and integration pages are links for a person who may open them, and text for others.
- **Growing lists can be sorted and have pages.** AI agents, models, ticket forms, canned responses, templates, the people with a role or in an access review, webhooks, tool sources, and the mappings of SentinelOne, Huntress and UniFi. A list that the server cut says so and offers no order of a part.
- **Controls follow the permission of their route.** Without it, fields can be read and not changed, and buttons are not offered. Retry, copy, search and pages stay usable.

## Linked Issues

Refs #15009, #14905

Still open on these points: what needs an id or a sort from the API, and the files that other packages change at the same time.

## Merge Danger

**Door:** two-way

**Blast radius:** the settings and integration pages of the web app

## Type of Change

- [x] Bug fix

## Testing

- [ ] Existing tests pass (the web suites named below; the rest is left to CI)
- [x] Added new tests
- [ ] Manual testing

- Web tests of the folders changed, the shared parts, the locales and every test that reads the source: 924 files, 15,979 tests passed, 1 todo.
- After the last change, every test that reads the source, and the locales: 240 files, 5,056 tests passed, 1 todo.
- `pnpm pre-pr`: 66 passed, 0 failed, 0 skipped.
- New tests were seen red before the change. Tests written after the code were checked against a changed version of it, except a few that are named in the handoff.

Review run: in-session reviewer subagent. 8 points reported: 6 fixed with tests, 2 left as decisions.

**Not verified**

- Not looked at in a browser; the layout at 390, 1024 and 1280 px is still to check.
- Playwright specs were not run.
- The full web suite and the API suites are left to CI.

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Settings: no setting is added or moved. Home, level and resolver stay as they are; places configured before and after: the same.
- [x] UI coherence: page types are unchanged. Shared parts used: `EntityLink`, `UserLink`, `SortableTh`, `ListSortSelect`, `ListPager`, `ErrorState`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. New parts in `components/settings`: `OrgName`, `SortedList`, `PermissionFieldset`.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5Mm9RvFX9yXXJy2T9Vi
````
