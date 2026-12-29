# Handoff: waves W6 and W7 (OneDrive page, group rule builder)

PR: #15780, https://github.com/LanternOps/breeze/pull/15780 (ready, comes after #15755; also holds #15621)

## Read first: one gap in a file of #15755

The column "Folder backup" sorts by `onedrive.kfmShare`, as the brief asks. That key is a registered sort key but not a fact, so `factFamilyOfSort` in `apps/web/src/components/devices/facts/factRequest.ts` does not know it. Effect on lists other than `/onedrive`, confirmed with a throwaway test on `DeviceListView`:

- `#sort=onedrive.kfmShare.desc` with the column hidden sends the sort **without** `include: onedrive`; the same link with `onedrive.driftCount` sends it. By its code the API refuses such a sort (400), and the list then falls back to its default order with a message. No wrong devices are shown.
- On class All the column cannot be sorted even when `limits.classAllSort` is true (`deviceListSortKeyAllowed` in `packages/shared` asks the same question).

Smallest fix, not made here because the file belongs to #15755: let `factFamilyOfSort` also take the family's registered sort keys, for example `ONEDRIVE_FACT_SORT_KEYS.includes(key)` gives `'onedrive'`.

No name or text of the contract was changed.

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

- Take the one-line fix for `onedrive.kfmShare` into #15755, or as a small PR after it?
- Should `/onedrive` hide "is empty" on the last report again? It would need a page field that overrides the shared one.
