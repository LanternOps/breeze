# Handoff: waves W6 and W7 (OneDrive page, group rule builder)

PR: #15780, https://github.com/LanternOps/breeze/pull/15780 (ready, comes after #15755; #15621 is on `main` by now)

The gap that round 1 reported here (`onedrive.kfmShare` sorted without its projection) is fixed in this PR: see "Round 2".

No name or text of the contract was changed.

## Round 2

| Asked | Where it stands |
|---|---|
| 1. The family definition says its sort keys; `factFamilyOfSort` and `deviceListSortKeyAllowed` ask that; parity test | done: `sortKeys` on `DeviceFactFamilyDefinition`, `deviceFactFamilyOfSort(key)` in `packages/shared/src/deviceFacts/index.ts` |
| 2. `DeviceListView`: hidden column sends the projection; class All exactly with `limits.classAllSort` | done: `DeviceListView.factSorts.test.tsx`, with the real OneDrive columns |
| 3. Order when projections run out: filter, sort, columns | unchanged, and now tested for `onedrive.kfmShare` |
| "is empty" on the last report | stays |

The parity test also holds each family's list equal to the registered projection sort keys with its prefix, so a new key cannot be registered and left out of its family.

**Know this for the API part:** the security family's list has four sort keys that are no facts: `securityStatus.status`, `.riskLevel`, `.lastScanAt`, `.definitionsUpdatedAt`. With the rule as asked they belong to the family too, so on class All the web allows them once `classAllSort` is true. A test of #15734 said that class All refuses two of them (`status`, `riskLevel`); it is changed accordingly. The server must therefore take every key of a family's `sortKeys` on class All before it answers `classAllSort: true`.

**Files of #15755 that change:** `facts/factRequest.ts` and `constants/deviceListColumns.ts`, their tests, and the family definitions in `packages/shared/src/deviceFacts/`.

**Red first:** 3 shared and 4 web tests failed before the fix. The `classAllSort: false` case was green before, as it should be.

**Merges:** `origin/main` twice. The second brought #15621 as one commit; its three conflicts were with the copy this branch already held (no difference between the two), so this branch's side was kept.

**Checks**

- `cd packages/shared && npx vitest run` (whole package): 431 files, 9907 tests passed, 1 skipped.
- `cd apps/web && npx vitest run src/components/filters src/lib/executionRefusedFields src/components/devices/DeviceGroup src/components/onedrive src/components/security/deviceBulkActions`: 52 files, 1602 tests passed.
- `cd apps/web && npx vitest run src/components/devices/DeviceFilterToolbar src/components/devices/list src/components/devices/DevicesPage src/components/devices/facts src/components/devices/pageFilter src/lib/i18n src/locales src/lib/__tests__/no-`: 124 files, 3047 tests passed.
- `cd apps/web && npx vitest run src/components/configurationPolicies/appliesTo src/components/alerts/AlertFilterBar src/components/security`: 77 files, 1367 tests passed.
- `pnpm pre-pr`: 63 passed, 1 failed. **The API typecheck ran out of memory here.** Run alone afterwards, its runtime half (`tsconfig.src.json`) passes; its test half runs out of memory again and is left to CI. This PR changes no API file of its own.
- These ran before the last merge of `origin/main` (#15621, which this branch already held). After it, again: this PR's own suites and their neighbours (web 74 files, 2197 tests; shared 22 files, 248 tests), the web and shared typechecks, and ESLint on the touched web folder. `pre-pr` was not repeated.

**Review:** no new reviewer in this round.

**Not verified:** the change was not opened in a browser or sent to a real server; the test half of the API typecheck; the full API and web suites and the integration suites (CI).

**Decisions for the owner:** none open.

# Round 1

## What the plan asked for

| Asked | Where it stands |
|---|---|
| W6.1 seven OneDrive columns in `facts/onedrive.tsx`, all on by default, cells from `facts/cells.tsx` | done |
| W6.2 the page passes `ownFacts: 'onedrive'`, its device column stays its own | done |
| W6.3 `openInDevicesFilter: null` removed | done; the link shows only when the server names the family |
| W6.4 `onedriveColumns` and `onedriveFilterFields` stay as thin readers | done; the tests of W4 are green without an edit |
| `onedrive.kfmShare` in `ONEDRIVE_FACT_SORT_KEYS`, `...ONEDRIVE_FACT_SORT_KEYS` kept in the merge | done |
| W7 `useDeviceFilterFields` offers families with `group: true`, group operators only | done |
| W7 `alsoName` keeps the names in a stored rule (cards and edit form; a new group passes none) | done |
| W7 `EXECUTION_REFUSED_FIELDS` holds `DEVICE_FACT_KEYS`; parity test extended | done |
| `components/devices/filterFields.ts` unchanged | yes |

## The fault to rule out: other devices than before

Before any change, a throwaway test recorded every request body the page sends, and ran again on the finished code. It covered 56 links (each OneDrive field with each operator, plus search, class, page, both folder sorts and mixed filters), two sets of saved columns with a saved sort, all 9 sortable headers, the 5 quick filters, the 4 tiles, the tile counts, CSV "this page" and "all matching", and "select all matching" with its preflight and its targets. The address and the stored preferences were compared too. **Byte-identical**, for a server that answers 404 and for one that names the family. Only the CSV header texts were left out: they follow the new column names. The links of today's page tests are among the 56.

Kept as tests in `OneDriveFleetPage.test.tsx`: seven links with the whole request compared, saved columns and sort, each tile's number against the list's total, each against both servers.

## Deviations

1. More than two commits: one per wave, then merges of the base branches, a fix after #15755 moved (it dropped `ruleOperators` from the page's fields; the hook now reads `groupOperators` from the shared definitions), and a comment in a test. Squashing would have needed a force push.
2. `alsoName` is an option, `useDeviceFilterFields(orgId, { alsoName })`. The groups page passes one group that holds the rules of all its cards.
3. Sign-in is a normal line on a phone card, no longer the second line: that place is Status's on `/devices`, and a second column asking for it is not drawn at all.
4. The filter "OneDrive last report" on `/onedrive` now has "is empty" and "is not empty", from the shared table. Under the page's own filter the first finds nothing and the second everything; it never widens the list.
5. A new count filter starts at "is" instead of "is greater than": the shared operator order.
6. The pickers for scripts and deployments no longer read `lib/executionRefusedFields.ts`: nothing in `apps/web` calls it today, they show the server's own verdict. The list is extended as the plan says, but the server's answer is what a person sees. The parity test cannot see whether the API holds the facts; A1's test does that.
7. Some words in the common locale file (`longTail.onedrive`: every `columns` entry but `drift`, `filters.kfmFolders`, `filters.kfmRedirected`, `values.on`, `values.off`) are no longer used by the page. Locale files were not to be touched.

## For a person in a browser

1. `/onedrive`: compare the four tiles with the list after a click on each; click a tile twice.
2. Open an old saved link of the page, reload, go Back.
3. With an API that names the family (A2 and A4): "Open in Devices" gives the same number, with the OneDrive columns shown and "OneDrive report is Yes" among the filters.
4. On `/devices`, open the column chooser: the OneDrive columns stand under "OneDrive". Combine "Library drift is greater than 0" with "Firewall is No" (needs W4).
5. At phone width, look at the cards of `/onedrive`: sign-in is a labelled line.
6. Device groups: New group and Edit group offer the same fields as before. With a mocked answer `group: true`, build a rule with OneDrive facts and read it on the group's card.

## Release note

"OneDrive sign-in, folder backup and library facts are now columns and filters on every device list. The OneDrive page has a link that opens its list on the Devices page." W7: none until A6.

## Checks

- `cd apps/web && npx vitest run src/components/filters src/lib/executionRefusedFields src/components/devices/DeviceGroup src/components/onedrive src/components/security/deviceBulkActions`: 52 files, 1598 tests passed.
- `cd apps/web && npx vitest run src/components/devices/DeviceFilterToolbar src/components/devices/list src/components/devices/DevicesPage src/components/devices/facts src/components/devices/pageFilter src/lib/i18n src/locales src/lib/__tests__/no-`: 123 files, 3040 tests passed.
- `cd apps/web && npx vitest run src/components/configurationPolicies/appliesTo src/components/alerts/AlertFilterBar`: 193 tests passed.
- `cd packages/shared && npx vitest run src/deviceFacts src/constants/deviceListColumns src/browserSafeBarrel`: 23 tests passed.
- `pnpm pre-pr`: 62 passed, 2 failed. The typechecks of web, shared and docs and all lint checks passed. **The API typecheck did not complete here and is left to CI**; this PR changes no API file of its own. `scripts/ci-shepherd/facts.test.mjs` timed out in that run and passed alone (20 of 20).
- After the last merge of `origin/main`: this PR's own suites and their neighbours again, 27 files, 500 tests passed. `pre-pr` was not repeated after that merge.

Seen red first: W6, 23 of 69 tests in four files (missing columns, fields, link, group save; two of them had a mistake of their own in reading the list's total, corrected afterwards); W7, all 7 new tests of the hook and the execution list, then 4 of 7 on the page and form (the other 3 say that nothing is offered, which is true before too). The "old link" tests were green before the change on purpose.

## Review

One in-session reviewer subagent read the two waves. No way to other devices found. Two low findings: the "is empty" operators (deviation 4, kept because the contract lists them) and the comment on the execution list's parity test (corrected).

## Refused calls

None.

## Not verified

- Nothing in a browser.
- The API typecheck (left to CI), and `pre-pr` after the last merge of `origin/main`.
- The API side is mocked; no request reached a real server.
- The full API and web suites and the integration suites are left to CI.
- Security facts in the rule builder show by name only after W4 fills `facts/security.tsx`. Until then a stored rule with one would read as its key.

## Decisions for the owner

Both answered in round 2: the sort fix goes here, "is empty" stays.
