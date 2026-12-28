# Handoff: configuration policies and compliance baselines, second part

PR: #15585, https://github.com/LanternOps/breeze/pull/15585 (branch `fix/policy-and-baseline-pages-say-who`, `Refs #14969, #14905`). About 910 added and 180 removed lines without locale files. Not merged.

## Round 2

All nine points hold. `origin/main` had nothing new.

| point | result | test |
|---|---|---|
| 1 group link names no organization | fixed. An organization's policy applies to groups of that organization only, so list, strip and precedence line use the policy's organization; the drawer uses the one it read for the count link. A group of an MSP policy is a plain name in the list, strip and precedence line when the person sees several organizations | `TargetLink.test.tsx` (new), `AppliesToStrip`, `ConfigPolicyList`, `OutrankedLine`, `TargetRow`, `AppliesToPanel`, `useAssignmentPreview` |
| 2 test that cannot fail | fixed: a user with `devices:write`, and a valid approved row shows Execute | `BaselineApplyTab.test.tsx`, "calls a request that ran out Expired…" |
| 3 wake status read at every opening | fixed: `DeviceMenuOnDemand` tells the row whether its answer follows an action (new optional argument in `devices/DeviceMenu.tsx`; its other users are unchanged) | `WakeStatusPanel.menu.test.tsx`, now with the real menu |
| 4 page left open past the expiry | fixed: drawn again when the next request runs out | "on a page left open, a request turns Expired…" |
| 5 marked and unmarked look different | fixed: neither shows the changed-baseline notice or the device names | "a request that ran out looks the same…" |
| 6 corrected default text turns English | test added; display unchanged. The copy is `configurationPolicies/breezeDefaultsTexts.ts` and names the API file | `BreezeDefaultsPage.test.tsx`, the comparison and one test for each language |
| 7 unnamed restricting group | fixed: plain text with the short id | "a group whose name is not known…" |
| 8 baseline hidden by a filter | fixed: "n of N baselines", and a notice with Clear filters after creating, editing or switching. It goes away when the filters change | `BaselineList.test.tsx`, "says so when…" (two) |
| 9 lines without a red test | tests added for all ten | `BaselineApplyTab`, `BaselineList`, `ComplianceStatusTab`, `WakeStatusPanel.menu`, `TargetLink`, `ConfigPolicyDetailPage` |

Seen red: 23 alterations, one for each changed or named line, put in and taken out one at a time. Every one failed at least one test. The first version of the unknown-sort test stayed green without its guard and was rewritten.

Look at in a browser: `/configuration-policies` and a policy record, with organization A in the header and a policy of organization B applied to a group; an MSP policy applied to a group (a name in the list and strip, a link in the drawer); `/audit-baselines#baselines&os=linux`, create a Windows baseline; `/audit-baselines#approvals` left open past an expiry.

Checks of round 2: the suites of the changed folders with `shared`, `devices`, `incidents`, `dashboard`, `src/lib/__tests__`, `src/lib/i18n` and `src/locales`: 12657 passed, 1 todo. `pnpm pre-pr` failed once on two type errors in a test; after the fix that file was run again (21 passed) and `pre-pr` completely: 61 passed, 0 failed, 0 skipped. No reviewer subagent ran for this round. Nothing was opened in a browser, and the CI was not awaited.

The sections below are from round 1, with "Needs the API" and decision 1 brought up to date.

## All findings

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/audit-baselines/[id]` | F1: Compliance tab never says which devices fail | needs the API | `GET /audit-baselines/compliance` has totals only |
| 2 | `/audit-baselines` | F7: numbers open no devices | needs the API | as 1 |
| 3 | `/configuration-policies/[id]` | F11: channel without name, script search by case | fixed (channel); script search needs the API | The channel is read by its id. The script route compares with a case-sensitive `like` |
| 4 | `/configuration-policies/[id]` | F27: what the policy applies to is plain text | fixed, two links left | Groups, sites, organizations, devices, scripts and rule sets are links. Wake-status devices were links already (`featureTabs/WakeStatusPanel.tsx`). Left: a linked software or peripheral policy, because `/software-policies` and `/peripherals` read no address of one policy |
| 5 | `/configuration-policies` | F2: groups, sites, organizations plain text | fixed | Device groups are links now. Sites, organizations and the policies that block a delete were links already (`page/DeletePolicyDialog.tsx`) |
| 6 | `/audit-baselines/[id]` | F3: compliant numbers open no devices | needs the API | as 1 |
| 7 | `/configuration-policies/[id]` | F31: tabs still English | fixed | Hardware monitoring, OneDrive, library picker, default words of Automation |
| 8 | `/configuration-policies/[id]` | F33: devices without row actions | fixed | Both tables have the device menu. They stay tables of their own: a compliance row is a device and a check, a wake row carries wake facts, neither fits `DeviceListView` |
| 9 | `/configuration-policies/defaults` | F5: names and descriptions English | fixed | Changed server text is shown in the server's words |
| 10 | `/configuration-policies` | F4: number of devices plain text, cards no links | cards: was fixed already; number needs the API | Cards are `HashLink`s in `ConfigurationPoliciesPage.tsx` |
| 11 | `/configuration-policies` | F5: no sort, no page size | page size: was fixed already; sort needs the API | `ListPager` in `ConfigPolicyList.tsx` |
| 12 | `/audit-baselines` | F16: header and tables by hand | header: was fixed already; tables left | `PageHeader` in `AuditBaselinesPage.tsx`. Two of the three tables now use the shared sort heads |
| 13 | `/configuration-policies` | F14: header and table by hand | header: was fixed already; table left | `PageHeader` in `ConfigurationPoliciesPage.tsx` |
| 14 | `/configuration-policies/[id]` | F28: reach and "Outranked on N devices" open no devices | needs the API | The reach route gives counts only |
| 15 | `/audit-baselines/[id]` | F10: drift is no question of the Devices list | needs the API | There is no such filter field |
| 16 | `/audit-baselines` | F12: no search, filter, sort | fixed | Baselines and Approvals, kept in the address |
| 17 | `/configuration-policies` | F6: no filter by feature | needs the API | The list route takes no feature |
| 18 | `/configuration-policies/[id]` | F32: page for a new policy has its own header | fixed | Its title row is `PageHeader` |

## One line each

| # | state | line |
|---|---|---|
| 1 | needs the API | devices behind a baseline's results |
| 2 | needs the API | same list, for all baselines |
| 3 | fixed | channel name; the script search needs the API |
| 4 | fixed | links; linked software and peripheral policies left |
| 5 | fixed | device groups are links |
| 6 | needs the API | same list as 1 |
| 7 | fixed | translated |
| 8 | fixed | device menu in both tables |
| 9 | fixed | translated |
| 10 | needs the API | devices of a policy; the cards were fixed already |
| 11 | needs the API | a sort of the policy list; the page size was fixed already |
| 12 | left | tables; the header was fixed already |
| 13 | left | table; the header was fixed already |
| 14 | needs the API | devices of a policy, and of an outranked one |
| 15 | needs the API | a filter field "drifts from baseline" |
| 16 | fixed | search, filters, order |
| 17 | needs the API | a feature filter of the policy list |
| 18 | fixed | shared header |

## Needs the API

- The devices behind the results of a baseline, by state (1, 2, 6), and a device filter field for them (15).
- The devices a policy reaches, and those where it is outranked (10, 14).
- The organization of a device group in `appliesTo.targets` and in `restrictingGroups` of a policy that the MSP owns (round 2, point 1). Until then the list, strip and precedence line show such a group as a name.
- `sort` and `feature` on the list of policies (11, 17).
- A script search that ignores upper and lower case (3).

## Also changed, found on the way

- A baseline request that ran out was shown as Pending or Approved, with a live Execute in the second case. It reads Expired and offers no Execute.
- With links in the "Applies to" drawer, a click could lose targets that were not applied. Leaving asks first.

## Look at these pages in a browser

Each at 390, 1024 and 1280 px.

| page | state |
|---|---|
| `/configuration-policies` | a policy applied to a device group: its name opens the Devices list for that group |
| `/configuration-policies/<id>` | drawer "Applies to" with a site and a group; change it, then press a link: the question about unsaved changes comes |
| `/configuration-policies/<id>` | Compliance status and Wake-on-LAN status with rows: the menu at the right edge stays visible |
| `/configuration-policies/<id>` | Automation tab with a stored channel and script; Hardware monitoring and OneDrive in German |
| `/configuration-policies/new` | the header, with a long name |
| `/configuration-policies/defaults` | in German, and the search in German |
| `/audit-baselines#baselines` | several baselines: search, filters, sort, then switch the organization |
| `/audit-baselines#approvals` | requests of every status, one of them run out |

## Review

Review run: in-session reviewer subagent. Seven findings, all fixed: filters lost at an organization switch, no organization in the questions of the wake menu, stale wake status after a menu action, approved requests that ran out, the search hint, one French word, a weak test (removed, see below).

## Checks

| check | result |
|---|---|
| `vitest run src/components/configurationPolicies` | 1881 passed; one test was removed afterwards and its file run again: 9 passed |
| `vitest run src/components/shared src/components/auditBaselines` | 1622 passed |
| `vitest run src/lib/__tests__ src/lib/i18n src/locales` | 1856 passed, 1 todo; an earlier run failed on a link without the same-page handler, which is fixed |
| `eslint` on both folders | clean |
| `pnpm pre-pr`, after the last code change | 61 passed, 0 failed, 0 skipped, with lint and `astro check`. An earlier run failed once: a web test read an API file without a CI path rule |
| documentation | `features/audit-baselines.mdx` describes the new controls; no other text was wrong |

The API code and its contract tests were not touched, so they were not run.

Seen red with the old source: 20 tests of the policy record and list, 4 of the defaults page, 9 of the baseline pages, 5 for the review fixes. One of the 20 failed only as a follow-on of a language test.

## Refused calls

None.

## Not verified

- Nothing was opened in a browser; the layout follows from the classes.
- Playwright specs were not run. A search found none that uses a changed control.
- `deviceRowChanged.test.ts` was not seen red: the helper is new.
- The whole web and API unit suites and the integration suites are left to CI. The result of the CI was not awaited.
- No native speaker read the translations.

## Decisions for the owner

1. The defaults page shows a translation only while the API's text equals the English one of the catalog. A web test now compares the catalog with a copy that names the API file, but a change made only in the API still turns no test red, because a web test may not read that file. Recommendation: put a comment beside the texts in `policyBaselineDefaults.ts` that names the copy, in the next pull request that touches the API.
2. The compliance and wake tables stay on their pages with the shared device menu, instead of `DeviceListView`.
3. Baselines and approvals are searched and sorted in the browser, because their routes send every row.
4. The tables of findings 12 and 13 were left: moving them to `ObjectList` is larger than the label, and the policy list cannot be sorted before the API can.

## Release note

Configuration policies link the groups, sites, scripts and rule sets they use, compliance and wake results have the device menu, and the Breeze defaults, Hardware monitoring and OneDrive pages are translated. Compliance baselines and their approvals can be searched, filtered and sorted.
