# Handoff: configuration policies and compliance baselines, third pass

PR: #15642, https://github.com/LanternOps/breeze/pull/15642 (branch `fix/policy-reach-and-baseline-pages`, targets `main`, not merged)

## Round 2

All six points held. Each fix has a test that failed first, with the exceptions named below the table.

| # | point | result | where | test |
|---|---|---|---|---|
| 1 | Scripts of another organization | fixed | `AutomationTab.tsx`: the request names the organization of the policy and asks for the built-in scripts. For a policy of the MSP the route has no such filter, so the picker leaves out scripts of a single organization (`usable`) and says "Not all entries are loaded yet." in place of a count that would include them. | `AutomationTab.test.tsx`, "the scripts a policy can use" (2) |
| 2 | Too many requests | fixed | `InlineEntityPicker.tsx`, `usePickerRows.ts`: a settled search reads one page of matches, more on demand. The other pages are read only when the server found nothing that can be chosen. Closing the picker or leaving the page stops after the request that is open. | `InlineEntityPicker.test.tsx`, "asks for no more than somebody looks at" (7) |
| 3 | Rows of the former organization | fixed | `ConfigurationPoliciesPage.tsx`: rows carry the question they answer, and any other question shows loading. On another page of the same list the pager stays and waits, so it keeps the focus. | `ConfigurationPoliciesPage.test.tsx`, "only the rows of the question it asked last" (3) |
| 4 | Two menus for one policy | fixed | `PolicyStateActions.tsx`: one busy mark for each policy id, shared by row, card and the page of the policy. | `ConfigPolicyList.layout.test.tsx`, "while the state of a policy changes" |
| 5 | Link of the peripheral policy | fixed | `PeripheralControlTab.tsx`: the link takes the pointer in the locked form. `PeripheralPolicyView.tsx` (new): somebody who may not change a policy sees its facts and exceptions, from the link and from the list. | `PeripheralControlTab.test.tsx`, "the linked policy of a parent"; `peripheralJourneys.test.tsx`, "shows a reader the policy of the address" |
| 6 | Buttons that the server refuses | fixed | `BaselineApplyTab.tsx`: no Approve on one's own request, one line says that somebody else has to; Reject stays, as the server takes it. `useSiteLimit.ts` (new): a person limited to some sites gets no change, no Copy and no New Policy, and one line says why. | `BaselineApplyTab.test.tsx`, "does not offer to approve a request of one's own"; `ConfigurationPoliciesPage.test.tsx`, "limited to some sites" (4) |

Behaviour to know:

- **Point 2:** when the server finds some matches, scripts on pages that were not read and that hold the word in other letters are not shown. The picker says so ("After the first 100 of 240, the search tells upper from lower case."). A search that finds nothing can still read up to 2,000 scripts, once.
- **Point 6:** the list does not say that a person is limited to sites. The page of a policy does, so for a person of an organization the web reads one of their own policies once (`access`). Until it answers, no change is offered. With no policy of their own organization in the list, or when that read fails, it is not known and the server decides.

Passed at once, so not seen red: the picker stops when the page is left; "none" is not said while more can be read; the same list read again keeps its rows; the limit cannot be read; no question for a person of the MSP. An older test about counts after further pages was replaced: a search no longer reads as many pages as the list has.

The test of the locked link checks the pointer rule and not a click, because the test library sends no click into a disabled form. A click was tried in Chromium on a small page with the same structure: blocked before, works now.

## All findings

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/configuration-policies` | F4, reach number and cards | needs the API | The three cards are links already: `ConfigurationPoliciesPage.tsx`, `HashLink` cards that filter the list. The reach number stays text, see "Needs the API". |
| 2 | `/configuration-policies` | F5, sorting and page size | needs the API | The page-size choice is there already: `ListPager` in `ConfigPolicyList.tsx`, sizes in `policyListQuery.ts`. Sorting needs a parameter of the list route. |
| 3 | `/configuration-policies` | F6, filter by feature | needs the API | The list is paged by the server, so a filter in the browser would see one page only. |
| 4 | `/configuration-policies` | F14, header and table by hand | fixed | The header used `PageHeader` already. The table and the search box are now the shared ones, with cards on a phone. |
| 5 | `/configuration-policies/[id]` | F11, choice of scripts, channels, packages | fixed | A script search that finds nothing on the server reads the further pages without regard to case, also in descriptions (changed in round 2). Where the search still tells upper from lower case, the picker says so. The name of a stored channel was fixed already: `AutomationTab.tsx`, `itemEndpoint="/alerts/channels"`. |
| 6 | `/configuration-policies/[id]` | F27, names as plain text | fixed, one part left | Fixed: the linked peripheral policy. Fixed already: groups, sites, organizations (`TargetLink.tsx`), owning organization (scope badge in `RecordHeader.tsx`), scripts (`InlineEntityPicker`, `ComplianceTab.tsx`), rule sets (`RuleSetPicker.tsx`), wake status devices (`WakeStatusPanel.tsx`). The linked software policy: left: other work (`components/software` has no address for one policy). |
| 7 | `/configuration-policies/[id]` | F28, reach and "Outranked on N devices" | needs the API | Both answers hold numbers only. |
| 8 | `/audit-baselines` | F7, numbers do not open devices | needs the API | The compliance answer holds numbers only. |
| 9 | `/audit-baselines` | F16, header and tables by hand | fixed | The header used `PageHeader` already. The three tables are now the shared one, with cards on a phone. |
| 10 | `/audit-baselines/[id]` | F1, which devices fail | needs the API | No route lists the results of a baseline by device. |
| 11 | `/audit-baselines/[id]` | F3, compliant and non-compliant numbers | needs the API | As 10. |

## One word for each finding

| finding | result |
|---|---|
| 1, F4 | needs the API (cards: was fixed already) |
| 2, F5 | needs the API (page size: was fixed already) |
| 3, F6 | needs the API |
| 4, F14 | fixed |
| 5, F11 | fixed |
| 6, F27 | fixed (linked software policy: left) |
| 7, F28 | needs the API |
| 8, F7 | needs the API |
| 9, F16 | fixed |
| 10, F1 | needs the API |
| 11, F3 | needs the API |

## Needs the API

- **Policy reach and outranked devices (1, 7):** a device filter "reached by policy X" and "feature F of policy X is outranked". The filter must count as the reach does: reach also counts decommissioned devices and admitted devices that the rule no longer matches, which the Devices list does not show today.
- **Policy list (2, 3):** `sort` and `featureType` parameters on `GET /configuration-policies`.
- **Baseline results (8, 10, 11):** a paged list of the results of a baseline by device with a compliant or non-compliant filter, or a device filter for them. Today `GET /audit-baselines/compliance` gives sums, and `GET /audit-baselines/devices/:deviceId` answers for one device at a time.
- **Script search (5):** `GET /scripts?search=` could ignore case, as the software catalog does. The walk through the pages in the browser (`serverSearchMatchesCase`) can then go.
- **Scripts for a policy of the MSP (round 2, 1):** a filter on `GET /scripts` for scripts that belong to no single organization. The picker could then give a count.
- **Policy list (round 2, 6):** `access` for each row, or one answer for the list. `useSiteLimit.ts` can then go.

## Look at these in a browser

- `/configuration-policies` at 390 px (cards with the row actions) and at 1024 px (the action column stays at the right edge while the table scrolls inside its card). Try the search, a filter with no match, and a list of more than 25 policies.
- `/configuration-policies/<id>`, Automations, an action "Run script", with more than 100 scripts: type a name from a later page in lower case.
- `/configuration-policies/<id>`, Peripheral Control with a linked policy: its name opens it on the Peripherals page.
- `/audit-baselines` at 390 and 1280 px: Dashboard with results, Baselines (also as a user who may not edit), Approvals with a pending, an approved and an expired request.
- `/audit-baselines/<id>`, the approval step: the same table without sorting.
- Round 2: `/audit-baselines`, Approvals, with a pending request of your own (one line, Reject only).
- Round 2: `/configuration-policies` as a person limited to some sites; and with a slow connection, change the organization in the header.
- Round 2: a policy that inherits Peripheral Control: click the name of the linked policy, once as a person who may change it and once as a reader.
- Round 2: "Run script" in a policy of the MSP and in one of a single organization.

## Review of round 1

Review run: in-session reviewer subagent. No high or medium finding, three low ones.

1. Past 2,000 scripts the picker said "No matches" without a hint. Fixed, with a test.
2. The shared search box sends waiting text when it loses focus. A click on "Clear filters" within 300 ms of typing can then be lost, and a click on Next can land on page 2 of the new search. Not changed: it is how the shared `SearchBox` works on every list, and changing it needs a decision for all of them.
3. Tests: the check for what is absent did not look at the phone cards. Fixed. Upper and lower case past the limit was not tested. Fixed.

## Checks, after the last code change of round 2

| check | result |
|---|---|
| `vitest run src/components/configurationPolicies src/components/auditBaselines src/components/peripherals` | 130 files, 2099 tests passed |
| `vitest run src/lib/__tests__ src/lib/i18n src/locales src/components/devices/pageFilterFieldLabels.test.tsx src/components/automations src/components/flows` | 189 files, 3395 passed, 1 todo |
| `pnpm pre-pr` complete (with lint and `astro check` of the web) | 60 passed, 0 failed, 0 skipped |
| `main` merged before the last push | nothing new on `main` |

Round 1: Seen red first: the layout tests of the policy list (3) and of the baseline tables (3), the script search in lower case and by description (2), "No matches" while pages are read (1), the note past the limit (1), the link of the peripheral policy (1). `no-bare-hash-anchor` failed once on that link, which now claims its click. Two tests passed at once and were not seen red: "still asks the server when the list is longer" guards what worked before, and the test in `AutomationTab.test.tsx` was written after the change.

Docs: no control was renamed; `features/configuration-policies.mdx` still describes the list correctly.

## Not verified

- Nothing was run against a real API. The browser check used made-up answers.
- The Playwright specs were not run. `e2e-tests/pages/ConfigPolicyPage.ts` is adapted to the new row ids.
- The round 2 changes were not opened in a browser, except the pointer rule of the locked link.
- Whether the choices of notification channels and software packages also offer those of another organization: not looked at.
- Round 2 had no second reviewer.
- Dark theme, and languages other than English, in a browser.
- The full web and API unit suites and the integration suites: left to CI.

## Refused calls

None.

## Decisions for the owner

- The linked software policy stays plain text: a link to the whole list of policies would not open what its name says. It can become a link once that page has an address for one policy.
- The picker still reads up to 2,000 scripts after a search that found nothing. A search on the server that ignores case would end that (see "Needs the API").
- The table of results by baseline has no sorting, as before.
- Should the shared search box go on sending its text when it loses focus (review point 2)?

## Release note

Configuration policies and compliance baselines are easier to use on a phone: each list shows cards with the same actions as the table. In a policy automation, searching for a script ignores upper and lower case, and offers only scripts that the policy can use. A linked peripheral policy opens with one click, read-only for people who may not change it.
