# Handoff: wave W3, device lists offer the facts the server names

Pull request: #15755, https://github.com/LanternOps/breeze/pull/15755
Branch: `feature/15690-device-questions-on-devices-list/wave-15706`. Comes after #15734, #15727 and #15730, all three merged into it.

No name or text of the contract was missing or wrong. Round 2 is at the end of this file.

## What the plan asked for

| Step | State |
|---|---|
| 1. `useDeviceFacts()` reads the answer once and keeps it in memory for the signed-in user | done |
| 2. `factRequest.ts`, pure; a family without room says "This list already loads the most extra data it can." | done, text in 8 languages |
| 3. Fact columns grouped in the chooser, off by default, registered but unavailable when not named; fields in `PageFilterFieldsContext`; class All follows `classAllSort`; rows, "all matching" and export use one built query | done |
| 4. `inRules` on page filter fields; the page's own filter can hold such a fact | done |
| 5. `ownFacts`; "Open in Devices" with filters, `class=agent` and `show=<family>`, hidden while a filter names a fact that was not offered; `newOperators` wait for the answer; the page's own column or field wins | done; no page uses `ownFacts` yet |
| 6. `cells.tsx`: `Pill`, `NotReported`, `Unknown`, `CountValue` | done; the copies in `security/securityDeviceList.tsx` stay until W4 |
| 7. `show=` under the list's hash prefix, stays in the address | done |
| The family files `security`, `onedrive`, `time`, `baseline`, `cis` with no column yet | done |

The answer that never comes, comes late, or comes after the person changed the columns: each has its own test in `DeviceListView.facts.test.tsx` ("waiting for the answer").

## Deviations

- `ruleOperators` was added beside `inRules`: a group can compare some facts in fewer ways than a list can. Removed again in round 2.
- One more file, `facts/useListFacts.tsx`: the hook between the answer and the list.
- `factFamilyLabel` in `facts/index.ts`: `DeviceFactColumns` holds no name for the family, and the chooser and the filter need one.
- A list that needs the answer waits three seconds at most (`FACTS_WAIT_MS`). The plan names no number.
- A read that brought nothing is tried again on another page of the same visit, without holding a list back. The plan says once per page load.
- While a slow read is under way, a fact sort in the link stays in the address and the list shows its own order. It leaves the address when the read fails, or when the sort has no room beside the filter.
- An exported file names columns whose projection was not read among those left out, as it does for columns above the limit.
- A column of `show=` that the person hid stays hidden when the list is refreshed. The shared list forgets this on a refresh, so `useListFacts` keeps it.
- Tests changed outside the plan's list: `list/DeviceListView.test.tsx` (one test answered "the first request", now by address) and `locales/factsLabels.test.ts` (reads the names from the shared definitions, as W0 left to this wave).

## To look at in a browser

Not done in this session. With no family filled in nothing new is visible, so this is a check that nothing changed.

1. Open `/devices`, an organization's and a site's Devices tab, and a group's page. They look and load as before.
2. In the network tab: one `GET /devices/query/fields` for the visit, and no `include` in `POST /devices/query` beyond what the page had.
3. Against a server without the endpoint (404): the same, and saved columns are still there.
4. After W4: open `/devices#show=security`, untick a column, press Refresh. It stays hidden.

## Review

Review run: in-session reviewer subagent, on the first commit of this branch, by reading only. Six findings, all fixed: a fact sort in a link lost on a slow answer; a hidden `show=` column back after a refresh; a sort without room beside the filter left in the address; a file asked for before the answer refused by the server; an existing test that answered by order; missing test cases. The fixes had no second review.

## Checks

| Check | Result |
|---|---|
| `apps/web`: `facts`, `list`, pages that mount the list, page filters, i18n, locales, `lib/__tests__` | 295 files, 6411 passed, 1 todo. Run before the last merge of `main` |
| `apps/web`: every other test in `security`, `onedrive`, `partner`, `organizations` | 108 files, 1918 passed. After the merge |
| `apps/web`: `facts`, `DeviceListView`, `deviceListExport`, `factsLabels` | 23 files, 624 passed. After the merge |
| `packages/shared`: `src/featureOwnership src/deviceFacts` | 2 files, 24 passed |
| `apps/api`: `npx vitest run contract` | 291 files, 9684 passed, 3 skipped |
| `pnpm pre-pr` | 62 passed, 1 failed: type check `@breeze/api` ended for lack of memory, no result. ESLint, and the type checks of web and shared, pass |

Two heavy runs overlapped for some minutes by mistake: a stopped run had not ended. Both were discarded and run again.

Seen red first: `DeviceListView.facts` before the list was connected (31 failed; some of them also from wrong selectors in the tests, corrected later), and six tests for the review's findings, each for its own reason. The pure units (`factRequest`, `useDeviceFacts`, `cells`, `exportPlan`) were written together with their tests, so they were not seen red. Instead nine changes to that code were tried: eight fail a test. The ninth, the guard for a person who signed out, changes nothing, because that read is already detached. Taking out the rule for a group under review fails its test.

Refused calls: none.

## Not verified

- Nothing was looked at in a browser.
- `GET /devices/query/fields` is mocked in every test; nothing ran against the real one or an older server.
- The type check of `@breeze/api`, the rest of the web suite, the API unit suite and the integration suites: left to CI. The state of CI was not looked at.

## Decisions for the owner

- The cap of three seconds for a list that needs the answer. Longer keeps a saved column from appearing late; shorter shows rows sooner.
- When a filter, a sort and columns together need more projections than the server takes, the filter goes first, then the sort, then the columns in their order.

## Release note

None until W4.

## Round 2

Pushed once to the PR branch. `@strix-security review` was not posted, and CI was not waited for.

| Point | What changed | Test |
|---|---|---|
| 1. "Open in Devices" loses a chosen group | `openInDevicesHref` takes the groups. The link carries the page's fixed groups, else those the address names, on every page that has the link. The address holds several groups and the Devices page sends them as this list does, so the link never has to be hidden for them. Class is as it was | `DeviceListView.facts.test.tsx`: "leads to no more devices than the list shows", 5 cases; each follows the link and compares the groups asked for |
| 2. "Save as group" for a fact that groups do not take | `filterUsesFields` asks `factInRules` for every condition on a fact, at any depth, by its key. The list hands the question down in a new `FactInRulesContext` (`pageFilterFields.ts`). Outside a device list nothing changes. The filter's count of matching devices follows the same rule | the same file: "a fact the list has no field for is saved in a group only when the server takes it in rules"; "a fact field of the page's own is judged the same way" |
| 3. A failed first read is not tried again after a change of page | When the read settles without an answer and the page is another one, the open lists start one new read there. Nobody waits for it, and several lists share it. If that one brings nothing either, no other starts on that page | `useDeviceFacts.test.ts`: "a first read that brings nothing after the page changed is tried again there, once", 2 cases; "the second try after a change of page brings the facts to the list" |

All ten cases were seen failing first, for the missing behaviour.

Two effects to know:

- `ruleOperators` is gone from `PageFilterField`: `factInRules` already knows which comparisons a group takes. `inRules` stays, as in the contract; for a fact inside a device list, `factInRules` decides.
- A page's own field for a fact (`filterFields`) can now be saved in a group once the server takes the family in rules. Before, it never could.

Merges: `main` had nothing new and does not hold #15621 yet, so `onedrive.kfmShare` was not added. Wave 15694 had one new commit, a merge of `main`; merging it changed no file.

| Check | Result |
|---|---|
| `apps/web`: list, filter bar, filter fields, facts, group page | 47 files, 1218 passed |
| `apps/web`: the pages that mount the list | 199 files, 4535 passed |
| `apps/web`: `lib/i18n`, `lib/__tests__/no-` | 44 files, 858 passed |
| ESLint on the changed files, `astro check` | no errors |
| `apps/api`: the three contract suites that scan `apps/web/src` | 3 files, 16 passed |

Not verified in round 2:

- `pnpm pre-pr` as a whole was not run again: the type check of `@breeze/api` runs out of memory here. No API file changed. The other contract suites were not run again either.
- Nothing was looked at in a browser. To check point 1: open a list with "Open in Devices" and `group=<id>` in the address, follow the link, and compare the two totals.
- No second review of these changes.
