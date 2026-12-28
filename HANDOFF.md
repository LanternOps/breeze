# Search finds pages and tabs by the words people use

PR: #15560, https://github.com/LanternOps/breeze/pull/15560 (branch `fix/search-finds-every-page`, `Refs #14905`)

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/devices/unassigned` | F1 not found by its own name | fixed | The palette never passed the pre-assignment flag, so the menu entry was always filtered out. Shown while the flag is on; a technician who may triage finds it too. The Deploy keys tab has its own entry. |
| 2 | `/devices/[id]` | F25 record tabs by name | fixed | With a device open, the tab itself. From elsewhere, Devices, with the tab's name under it. "event log" gives Event Logs of all devices first when no device is open. Linked Profiles is left out: the page has that tab only on a linked device. |
| 3 | `/devices/compare` | F11 not found | fixed | It is a hidden feature: offered only where `device_compare` is previewed. |
| 4 | `/devices/groups` | F18 "smart group", "custom view" | fixed | |
| 5 | `/tickets/new` | F8 not in the palette | fixed | Asks for `tickets:write`. |
| 6 | `/tickets/import` | F10 not in the palette | fixed | Partner users with access to all organizations and `organizations:read`. |
| 7 | `/alerts/correlations`, `/alerts/monitors`, `/alerts/monitors/[id]` | F12, F8, F13 not found by name | fixed | Correlations follows the organization's switch. A single monitor has no tabs: its name leads to the list. |
| 8 | `/alerts/delivery` | F7 not by name, "channels" leads elsewhere | fixed | |
| 9 | `/patches` | F24 Held versions, Vendor updates, Jobs, Missing apps | fixed | "jobs" alone still opens Jobs; "patch jobs" opens the tab. Missing apps appears in search when the page itself starts to list the tab (it does not today). |
| 10 | `/software` | F26 Deployments | fixed | |
| 11 | `/configuration-policies/[id]` | F35 a feature such as Wake on LAN | fixed | With a policy open, the feature's tab. From elsewhere, the list of policies. |
| 12 | `/configuration-policies/defaults` | F4 not found | fixed | Search only; the menu was not to change. |
| 13 | `/audit-baselines` | F15 tabs such as Approvals | fixed | "approvals" gives the Approvals page first and this tab second; "baseline approvals" gives the tab. |
| 14 | `/audit-baselines/[id]` | F11 record tabs | fixed | On the open record. Overview and Compliance are offered only there. |
| 15 | `/flows` | F8 "components" | fixed | |
| 16 | security, 9 pages | SF4 in no menu, not in search | fixed | List below. |
| 17 | `/backup` | F45 sql server, hyper-v, vault, sla, verification, bare metal | fixed | "bare metal" opens Recovery Bootstrap and is no longer a word of Disaster Recovery. |
| 18 | `/reports/adhoc` | F6 not found | fixed | Asks for `reports:export`. |
| 19 | `/reports/builder` | F11 not found | fixed | Asks for `reports:write`. |
| 20 | `/reports/templates` | F10 not found | fixed | |
| 21 | `/partner` | F9 not in the navigation, not in search | fixed (search) | Left: the menu entry, which this brief excludes. |
| 22 | several pages | SF8 not found in search | fixed | The brief names no area. I took all pages outside settings that no menu lists; list below. |
| 23 | settings, 18 pages | shared fault 14, usual words | fixed | List below: 28 settings pages can be found, all but `/settings` with usual words. |
| 24 | `/settings` | F1 "webhooks" and "psa" lead elsewhere | fixed | Both open their tab of Integrations, first in the list. |
| 25 | `/settings` | F2 tabs of Integrations, Ticketing, Billing, an organization's settings | fixed | An organization's settings: the open one, or the one in the header. |

"Was fixed already": none. "Needs the API": none.

## The pages behind the counts

**Finding 16 (9):** `/security/` admin-audit, antivirus, encryption, firewall, password-policy, recommendations, score, trends, vulnerabilities.

**Finding 23:** `/settings/` access-reviews, ai, ai-agents, ai-script-authoring, ai-usage, api-keys, billing, catalog, connected-apps, custom-fields, deliverable-templates, enrollment-keys, flow-limits, office-addin-bindings, partner, partner-service-principals, plan, profile, roles, sites, sso, ticketing, tool-sources, users, variables, wisp-memory, and Integrations. The words are in `SETTINGS_KEYWORDS`. Which 18 the finding meant is not stated.

**Finding 22, pages in no menu that search now offers (besides those in the table):** `/remote/sessions`, `/remote/quick-support`, `/remote/terminal`, `/remote/files`, `/configuration-policies/new`, `/scripts/new`, `/jobs/new`, `/flows/new`, `/alerts/monitors/new`, `/reports/new`, `/admin/trust-queue`, `/admin/sending-domains`, `/account/devices`, `/account/connected-apps`, `/account/test-approval`, `/account/delete`.

**Left out on purpose:** record pages without a tab address (their list is offered), sign-in and setup pages, `/quick`, `/admin/trust/act` (opened from a message), `/integrations/psa` and `/integrations/webhooks` (the tabs show the same), `/automations`. Cloud Backup's tabs and the tabs of the Reports list have no address, so nothing can open them. Two Partner Settings sections whose availability only that page reads (sending domains, caller verification).

## Look at in a browser

- Any page, Cmd+K: `held versions`, `webhooks` (Settings stands first), `firewall`, `bare metal`, `components`.
- A device, Cmd+K: `boot performance` changes the tab without leaving the page. The same word on the dashboard: "Devices" with "Boot performance" under it.
- A configuration policy with an unsaved change, Cmd+K: `wake on lan` must raise the page's question about unsaved changes.
- Pre-assignment on: `unassigned`. Pre-assignment off: nothing.
- An organization with alert correlation switched off: `correlations` must not offer the page.
- 390 px: a tab result has two lines, name and page.

## Review

In-session reviewer subagent, one round. Fixed: the gates of tabs whose own read asks for more than their page does (AI Risk, Integrations, Ticketing), of the partner overview and of ticket import; the missing Analytics tab of AI Risk; Linked Profiles; the tests now hold the address form, every tab of a page, and the keyboard. "sla" was changed in round 2.

## Checks

- `pnpm pre-pr`, complete, after the last code change: 61 passed, 0 failed (includes eslint and `astro check` of web and docs)
- `vitest run src/lib src/hooks src/locales src/components/layout` after the last change: 416 files, 6,471 passed, 1 todo
- `vitest run` of the same plus `src/components/shared` and `src/components/configurationPolicies`, before the last change to the entry list and its tests: 629 files, 9,832 passed, 1 todo
- Palette tests alone: 13 files, 294 passed

## Seen red

- `CommandPalette.pages.test.tsx` against the code of `main`: 8 of its first 9 tests failed for the reason each names. The other (nothing is asked before the palette opens) held before too.
- `paletteEntries.test.ts` with three real entries made wrong: "no page at /security/scores", "the page reads no tab", "the page is behind device_compare, the entry is not". Seven wrong entries stay in the test as controls.
- `paletteSearch.test.ts` tests a new function, so it has no red run against `main`. The 16 permission and scope cases added after the review, and the test for every tab of a page, were seen red against the entry list before that commit (17 failed).

## Not verified

- No browser, no Playwright spec. No control was renamed, so no spec was changed.
- The whole web suite, the API suites and the integration suites are left to CI.
- Alternative names in other languages: the usual words are English, as `NAV_KEYWORDS` are; page and tab names are found in all 8 languages.
- "One commit for each page" was not possible: the entries are one data file and one test.

## Refused calls

None.

## Decisions for the owner

1. "sla": settled in round 2, ticket SLAs come first.
2. The name of a record tab with no record open leads to the list. The alternative is to offer nothing.
3. Opening the palette asks for the organization's ML feature flags (one request, for users with `alerts:read`), because only the server knows whether correlation is on.
4. `/partner` and `/configuration-policies/defaults` are still in no menu.
5. `hooks/useMlFeatureFlags.ts` and `configPolicyLabels.ts` are outside the named files: one optional parameter, one exported key function. Neither changes what existing callers get.

## Release note

Search (Cmd+K) now finds pages and tabs by their name and by usual words for them, such as "held versions", "bare metal" or "webhooks", and opens exactly that page or tab. On an open device, policy or baseline, the name of a tab switches to it.

## Round 2

| point | result | seen red first |
|---|---|---|
| 1. "window is not defined" on the server | Fixed: without a query the palette builds nothing and reads nothing of the browser. It was the only read of this kind in the PR. New `CommandPalette.server.test.tsx` renders the palette and the header with `react-dom/server` in the node environment. The shared test setup now skips its `window` line where there is none. | yes, 2 of 2 with "window is not defined" |
| 2. A customer's settings before the partner's | Fixed: settings of the header's organization come behind an equal match, unless its own page is open. The second line names the organization. Partner sections are also found by their English name in other languages, so the order holds there. | yes |
| 3. Alert Correlations after a switch | Fixed in the hook, so for all its users: flags belong to the organization of the render, and a late answer for another one is dropped. | yes, 3 |
| 4. Entries that lead to a refusal | Fixed: `/discovery#topology`, `/audit-baselines#baselines` and `#approvals`, `/backup#hyperv`. The same gate on two record tabs that make the same reads: a device's Topology, and the tabs of one baseline. Domains is left out: the web app knows permissions, not the role. | yes |
| 5. A record's tab without a record | Fixed: "Open a device, then Patches", and the same for a policy, a baseline and an organization's settings, in 8 locales. | yes |
| 6. "sla" | Fixed: "Priorities & SLAs" is first and Backup's tab is `generic`. Between them stands Tickets, which had "sla" as a usual word before this PR; it is what a technician without access to ticketing settings needs. Up to three letters now match only whole words in usual words and descriptions, so "sla" no longer finds "Slack". | yes |
| 7. "policy defaults", "default policies" | Fixed. | yes |
| 8. Tests that do not notice | Fixed: "billing" for the section order, and one case for each gate named. Each gate was taken out in turn, and its test failed. An organization's Domains has no entry any more; a test holds that. | by taking the code out, 7 of 7 |
| 9. One request for each opening | Fixed: a good answer is kept for a minute per organization. A failed read is asked again. Only the palette uses this; the hook's other users read as before. | yes |

Seen red: 26 palette tests and 3 hook tests against the code before the fixes. The two hook tests for the age of an answer timed out on the old code, because it does not know the option; the palette test "asks once" is the real red run for that behaviour.

### Checks

- `pnpm pre-pr`, complete, on the merged branch: 61 passed, 0 failed (includes eslint and `astro check` of web and docs)
- `vitest run src/lib src/hooks src/locales src/components/layout src/components/configurationPolicies src/components/shared`, after the last code change and before the last merge of `main` (dashboard files only): 630 files, 9,892 passed, 1 todo
- `astro dev`, cold start: `/`, `/login`, `/patches`, `/devices` and `/settings` answer 200 with a complete page. Without the early return `/` answers 200 too, but the page ends before the header, so the control is the closing `</html>` and not the status.
- Tests of the other users of the feature-flag hook (alerts, remediation, devices, user risk): 4,536 passed

### Not verified

- No browser and no Playwright run in this round.
- The whole web suite, the API suites and the integration suites are left to CI.

### Refused calls

None.

### Decision for the owner

Three letters or fewer no longer find part of a usual word: "bit" does not find "bitlocker" yet, "bitl" does. Names of pages and tabs are still found from the first letter.
