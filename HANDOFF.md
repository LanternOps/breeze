# Handoff: names, lists and refused buttons on the settings and integration pages

Work branch: `fix/settings-faults-rest`, made from `origin/fix/shared-parts-joined-7`. A second round is in the section "Round 2" at the end; the table, the decisions and the pull request text are corrected for it. **No pull request was opened** (as asked); its title and text are under "Pull request text". `origin/main` was not merged.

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
| 26 | Integrations: webhooks, SentinelOne sites, Huntress organizations, stale Microsoft 365 permissions, UniFi mapping and telemetry | 2 | fixed | round 2: the stale permissions are cut at 500 and then say so; UniFi hosts that could not all be read get no order |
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
| 39 | SSO providers, known guests | 3 | fixed | round 2: Test goes by the SSO permission alone |
| 40 | Partner settings: cards that save by themselves, page Save, payments, customer domains, script reviewer | 3 | fixed | round 2: asking a client again for an authorization goes by `billing:manage` alone |
| 41 | Ticketing, catalog defaults, time tracking | 3 | fixed | statuses and priorities: administrators only, as the route asks |
| 42 | AI agents, script authoring, Wisp memory | 3 | fixed | an agent can still be opened to read it |
| 43 | Integrations: SentinelOne, Huntress, backup, EDR, UniFi, Google Workspace, Microsoft 365, PSA alert tickets, TD SYNNEX, Pax8 link, tool sources | 3 | fixed | |
| 44 | Integrations: webhooks, PSA connections and import, EDR mapping and endpoints, backup mapping, Stripe | 3 | was fixed already | `webhooks/WebhooksPage.tsx:71`, `psa/PsaConnectionsPage.tsx:228`, `integrations/EdrTenantMapping.tsx:70`, `integrations/EdrUnlinkedEndpoints.tsx:23`, `integrations/BackupProviderCustomerMapping.tsx:76` |
| 45 | Users, Roles, Access reviews, API keys, Service principals, Custom fields, Catalog, Deliverable templates, Billing rates | 3 | was fixed already | `settings/UsersPage.tsx:69`, `settings/RolesPage.tsx:40`, `settings/AccessReviewPage.tsx` (`canWrite`), `settings/ApiKeysPage.tsx:35`, `settings/PartnerServicePrincipalsPage.tsx:121`, `settings/CustomFieldsPage.tsx:102`, `settings/CatalogItemsTab.tsx:660`, `settings/DeliverableTemplatesPage.tsx:176`, `billing/BillingRatesTab.tsx:62` |
| 46 | Script authoring | 3: wider limits for a lane that is already on | left | whether a change is refused depends on the values; the server's answer is shown |
| 47 | Partner settings, AI models | 3: Save of the options of a model that the script reviewer uses | left | needs one more right in that one case; the server's answer is shown |
| 48 | Partner settings | 3: Save of an edit without its right | fixed (round 2) | each tab is locked by the right of the route that saves it |
| 49 | Persons limited to some sites (webhooks, PSA connections, Microsoft 365 cards, circuit reset) | 3 | left | a shared way to know this limit was made on another branch; a later package uses it |
| 50 | Wisp memory | 3: "From conversation" on shared memory | left | the page cannot know whose conversation it was |
| 51 | Variables, enrollment keys, connected apps, the lists of users and API keys, portal users, contacts, work types, accounting, Pax8 integration | 1, 2, 3 | left | somebody else's files |

Pages that only redirect have nothing to fix: organization list, sites, security, filters, alert templates, webhooks, deprecations and the old `settings/integrations/*` addresses.

**Point 1: open.** What is left needs the API (rows 8, 12, 13, 14), the names in row 16, and the files of somebody else in row 51.
**Point 2: open.** What is left needs the API (rows 30, 31, 32), the unnamed cut of the TD SYNNEX search in row 33, and the files in row 51.
**Point 3: open.** What is left are rows 46, 47 and 49 to 51.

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
5. AI agents as a person without `ai_agents:write`: "View" in place of "Edit", no "Run now", no "New agent". In the opened agent, capabilities open and the search works, and nothing can be ticked.
6. AI usage, Quality, with two or more models: the sort choice. With 200 rows or more: the sentence about the cut.
7. Access reviews, a review of more than 50 people: "Select all" counts only the page shown; the next page starts with none selected.
8. Ticketing, Templates: more than 25 checklist templates, intake forms and canned responses have pages, and Back stays on the tab.
9. Partner settings, Payments, with more than 25 clients without an authorization: pages and sorting, also for a reader.
10. Integrations, Microsoft 365: the organization in the heading and in the consent question is a link, and the sentence reads well in German and Turkish.
11. Integrations with an open and a resolved connection problem of one organization: both rows name it.
12. Integrations as a person without `organizations:write`: no Add, Sync or Save on SentinelOne, Huntress, backup and EDR.
13. Organization settings, Remote access, with 100 or more open tunnels: the notice at every site, no sort headers.
14. Partner settings as a person with `ai_agents:write` but not `organizations:write`: Company is locked and says so once, the counts and help on Security still open, and the data policy on AI Features can be changed and saved.

## Seen red

- Before the code: `WebhookList` and `SsoProviderList` (4 tests), the other integration and tool lists (16), `OrgSettingsPage.permissions` (14 and the scope case), ticketing and catalog in `readOnlySettings` (9), `refusedButtons` (14), `aiPages.permissions` (8 of 9), `recordLinks` (15), `orgLinks` (6), `sortedLists` (18 before the code; the payment list after its fixture was repaired, against the old file; the focus case before its fix), and every test for a review point, the old Microsoft 365 permissions, the catalog prices and the service principals.
- Written after the code, then proven with a change that makes the check say "allowed", or the list say "every row": 63 tests and 4 tests went red, among them the first half and the partner group of `readOnlySettings`, `OrgRemoteAccessSettings.lists`, the PSA card, TD SYNNEX, payments, the script reviewer and one of the two Partner settings layout tests.
- **Not proven red:** the `CustomerDomainsCard` test for a refused list, the new Wisp memory test, the second Partner settings layout test, the links of sites in the remote access test. The test that a link to a disabled agent shows its page passed before the change too (the list had no pages); it guards against a loss.

## Review

Review run: in-session reviewer subagent. It reported 8 points. Fixed, each with a test: Retry for readers on two cards; payment settings of an organization by their own right; the tunnel notice; the focus target in the disabled agents; the scope of platform administrators; the right behind the channel link. Left: row 46; row 48 was fixed in round 2.

## Checks (round 1; for round 2 see the end)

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

1. **Should Partner settings lock each tab for a person without its right, instead of only Save?** Decided: yes, done in round 2.
2. **Should the script authoring page ask for the approver's right for every wider limit?** Decided: no, it stays; the server's answer says which right is missing, and smaller limits stay possible.
3. **Should the API send ids and a sort for the lists in rows 12 to 14 and 30 to 32?** Decided: yes, ids first, in a later change.

## For the next waves

- `settings/OrgName.tsx`: `OrgName`, `OwnerOrgName` (looks the name up) and `OrgInText` (a link inside a translated sentence).
- `settings/SortedList.tsx`: sort choice and pages around a list without headers. `useSortedPages` is for tables. Use `inAddress={false}` on tabs that keep their name in the address.
- `settings/PermissionFieldset.tsx`: keep outside it Retry, pagers, and every button that only opens, explains or searches.
- `settings/partnerSettings/formLock.ts`: a new field on a Partner settings tab takes `disabled={useFormLocked()}`; `PartnerSettingsPage.locks.test.tsx` fails without it.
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
- **Controls follow the permission of their route.** Without it, fields can be read and not changed, and buttons are not offered. Retry, copy, search, help and pages stay usable. Each tab of the partner settings goes by the right of the route that saves it.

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

- Web tests of the folders changed, the shared parts, the locales and every test that reads the source: 977 files, 16,434 tests passed, 1 todo.
- `pnpm pre-pr`: 66 passed, 0 failed, 0 skipped.
- New tests were seen red before the change. Tests written after the code were checked against a changed version of it, except a few that are named in the handoff.

Review run: in-session reviewer subagent. 8 points reported: 7 fixed with tests, 1 left by decision. An independent review after it reported 9 points: all fixed with tests.

**Not verified**

- Not looked at in a browser; the layout at 390, 1024 and 1280 px is still to check.
- Playwright specs were not run.
- The full web suite and the API suites are left to CI.

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Settings: no setting is added or moved. Home, level and resolver stay as they are; places configured before and after: the same.
- [x] UI coherence: page types are unchanged. Shared parts used: `EntityLink`, `UserLink`, `SortableTh`, `ListSortSelect`, `ListPager`, `ErrorState`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. New parts in `components/settings`: `OrgName`, `SortedList`, `PermissionFieldset`, `formLock`.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5Mm9RvFX9yXXJy2T9Vi
````

## Round 2

Nine review points, each with a test first. Nothing was merged and no pull request was opened.

| point | what changed | seen red before the change |
|---|---|---|
| 1. Payments, ask a client again | the button goes by `billing:manage` alone, on both pages; the form above keeps the stricter rule | the button was off for a person with only `billing:manage` |
| 2. SSO, Test | shown by the SSO permission alone; Edit, the switch and Delete as before | no Test for a person without the right over the whole partner |
| 3. AI agent form | a reader opens capabilities, searches them and the scripts, and changes nothing | the search was off for a reader |
| 4. Partner settings | the fields of each tab are locked by the right of its own save unit. What explains a setting stays usable: counts of organizations, help, Retry, showing a password, the list of requests | in 14 of the 15 tabs a person who may not save could change a field (caller verification had its own lock) |
| 5. Pax8, link a subscription | a new line is offered only with `contracts:write`; linking asks for the whole partner too | the new line was offered with `billing:manage` alone |
| 6. Old Microsoft 365 permissions | at 500 rows: a sentence that there can be more, and no order | no sentence, sort headers were there |
| 7. UniFi mapping | the page knows when hosts are missing and says so already; the list now gets no order then | sort headers were there |
| 8. `listToolSources` | stops when a page brings no new source | the loop did not end |
| 9. Business hours | an open form stays, locked, with its text when the permissions arrive late; Cancel works | the form was gone |

Point 4 in detail:

- The test opens 15 tabs as a person with the right and the whole partner, as one with the two other rights, as one with none, and as one with the right but not the whole partner. It also saves the allowed part as two different persons.
- The tab AI models has no reader: its own read asks for the same right as its save. Its lock follows the same rule and has no test of its own.
- If the permissions arrive only after something was typed, the text stays and its tab is locked; Save is then off until the page is loaded again.
- Each field is locked by itself. A disabled `fieldset` around a tab would also turn off the counts, help and Retry.

### The wrapped forms (point 3)

Only the AI agent form had a button turned off that changes nothing. "Edits" means that everything inside writes, tests or syncs with the right that the lock asks for.

| form | found |
|---|---|
| `settings/AiAgentForm.tsx` | fault, fixed: capabilities and scripts; the other parts are fields only |
| `settings/BusinessHoursForm.tsx` | new in this round; Cancel is outside |
| `settings/TicketPrioritiesTab.tsx`, `CatalogDefaultsCard.tsx`, `TimeTrackingSettingsCard.tsx`, `ScriptAuthoringPage.tsx` | edits; Retry is outside, links work |
| `settings/aiModels/FeatureDefaultsCard.tsx` | edits; the list of organizations and Discard are outside |
| `settings/PartnerAiDataPolicyCard.tsx`, `callerVerification/CallerVerificationPolicyForm.tsx` | fields only |
| `settings/OrgSettingsPage.tsx` (notifications, AI, approvals, machine learning, data policy, defaults) | edits; links work |
| `settings/OrgEventLogSettings.tsx`, `OrgSecuritySettings.tsx`, `OrgBrandingEditor.tsx` | edits; links work |
| `settings/OrgTicketSettingsEditor.tsx`, `OrgPortalSettingsEditor.tsx` | edits; Retry is outside |
| `billing/OrgBillingSettings.tsx`, `billing/PaymentsSettingsTab.tsx` | fields; lists, sorting and pages are outside |
| `settings/TdSynnexSftpPanel.tsx`, `TdSynnexEcExpressPanel.tsx`, `TdSynnexCatalogPanel.tsx` | edits; Test and Sync ask for the same right |
| `integrations/BackupProviderConnectionCard.tsx`, `SecurityIntegration.tsx` | edits; Test and Sync ask for the same right |
| `integrations/HuntressIntegration.tsx` | edits; Copy exists only for a secret that the same person just generated |
| `integrations/M365Integration.tsx`, `GoogleWorkspaceIntegration.tsx`, `unifi/ConnectionChooser.tsx` | edits; "show" concerns only what the person just typed |

Decided, no change: the selection of discovered tools that is kept over pages, and the mapping form that saves the choices of all its pages.

### Checks of round 2

| check | result |
|---|---|
| Web tests: `components/{settings,integrations,billing,psa,toolSources,trustCenter,webhooks,callerVerification,shared,contracts}`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, every web test that reads the source from disk, and the tests elsewhere that import these components | 977 files of 977 chosen passed (the web app has 3434); 16,434 tests passed, 1 todo |
| `astro check` | 0 errors, 0 warnings |
| eslint on the changed files | no findings |
| `pnpm pre-pr`, complete, after the last code change | 66 passed, 0 failed, 0 skipped |
| Refused calls | none |

Not verified in round 2: nothing was looked at in a browser, and no Playwright spec was run.
