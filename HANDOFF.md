# Handoff: device questions, waves W4 and W5 (security pages)

PR: #15792, https://github.com/LanternOps/breeze/pull/15792 (ready, targets `main`, comes after #15755)

## Round 2

The three decided owner points are in, tests first. Replaces points 1 and 2 of "Read first (round 1)" and decisions 1 to 3 below.

### Read first

1. **No conflict with #15780** as it is now, tried and tested. See "Together with #15780".
2. **Files On-Demand is one line, but it belongs in #15780.** `facts/onedrive.tsx` is empty on this branch and filled there. In `filterLabels`:
   `'onedrive.filesOnDemandOn': { label: t('factsOnedrive:fields.filesOnDemandOn'), values: { true: t('factsOnedrive:values.on'), false: t('factsOnedrive:values.off') } },`
3. No browser check of this round.
4. **When groups open to facts:** the API's group rule check accepts only listed values for a choice (`apps/api/src/services/deviceGroupRuleValues.ts`), while a list still takes any text. A list filtered by an old typed method, such as `BitLocker`, would then work, but saving it as a group would be refused. Not reachable while `DEVICE_FACTS_GROUP_USE` is false.

### What was asked

| Point | State |
|---|---|
| 1. Encryption method is a choice in the shared definition | done. Values: `bitlocker`, `filevault`, `luks`, `zfs`, `none`, `unknown`, from the agent, the API projection and the page's old list. The page's own field is gone. |
| 2. "is unknown" and "is known" | done in the chip, operator lists, advanced editor and group rule text, 8 locales. `operatorLabel` asks `deviceFactField`, so OneDrive's facts get the words too. |
| 3. On and Off | done for firewall and real-time protection: pickers, chips, Firewall tiles and quick filters |

What else reads the definition: the shared contract test and `factsLabels.test.ts` were extended; `DEVICE_FACT_KEYS`, the operators and the column's `exportValue` are unchanged; the API's list comparison keeps no list of allowed methods, so an old text keeps its meaning.

### Choices made

- **No new property.** `FilterFieldDefinition.enumLabels` already named `true` and `false` in the chip. The value picker reads it now, and `factFilterFields` passes it on for a yes/no fact.
- The chip after the Unknown quick filter now says "Firewall is unknown" and "Password policy is unknown", from the shared words. The pages' own chip texts and four unused locale keys per language are removed.
- The advanced editor hid `isNull` and `isNotNull` on every yes/no field; it now offers them for facts.
- A value outside a field's labels showed as "Unknown group" in the editor. It now reads as it is, except for groups and sites.
- The reviewed count of texts equal to English went up by four per language: the four product names.
- One sentence in `apps/docs/.../features/devices.mdx` names the new operator words.

### Together with #15780

`git merge-tree` of this branch with `origin/feature/15690-device-questions-on-devices-list/wave-15710` (`e84be7ffb5`): **no conflict**. Before that branch merged `main` there were two, both from #15621 (`onedriveDeviceList.tsx` and `OneDriveFleetPage.test.tsx`); the solution was #15780's side in both, and it holds for later ones of that kind.

Tried locally as a merge with the Files On-Demand line added, then aborted, nothing committed: OneDrive, facts, filters, device groups, page fields, `factsLabels`, Firewall and Encryption pages: 63 files, 1,979 tests pass. The `main` conflict in `deviceListColumns.ts` was solved as briefed (`...ONEDRIVE_FACT_SORT_KEYS`, with `onedrive.kfmShare` in `onedrive.ts`), the same text as in #15780. With #15780 the group page also names the facts of a rule, so it reads "Firewall is On".

### The same devices

The 194 openings of round 1 once more on the round 2 code: **0 request differences**.

### Seen red first

- Shared definition: 2 failed. Web: 39 failed (words, On/Off, pick list, tiles, locale files); 2 of those because the page's own field still existed. All pass now.
- `securityListScope.test.tsx` still looked for the button "Enabled": changed to "On".

### Checks of round 2

| Command | Result |
|---|---|
| `npx vitest run src/components/security` (web, final tree) | 65 files, 1,200 tests pass |
| `npx vitest run` on `shared/filter`, `components/filters`, every other filter test, `devices/facts`, `DeviceListView`, `deviceListExport`, `deviceBulkActions.pages`, `components/onedrive` (web) | 115 files, 2,864 tests pass |
| `npx vitest run src/lib/__tests__ src/locales src/lib/i18n` (web) | 108 files, 1,944 pass, 7 fail: the reviewed counts of texts equal to English. Counts raised by the four product names; that file and `src/locales` run again: 756 tests pass |
| `npx vitest run` (shared package) | 431 files, 9,905 tests pass, 1 skipped |
| `npx vitest run contract src/services/deviceFacts` (API) | 293 files, 9,669 tests pass, 3 skipped |
| `pnpm exec astro check` (web), `tsc --noEmit` (shared) | 0 errors |
| `pnpm pre-pr` | 60 pass, 1 fail: `typecheck @breeze/api` ran out of memory, so it has **no result** |

### Review

One in-session reviewer subagent on the diff of this round, by reading: no defect in what is live. Three notes: group rule text needs the facts among the group page's fields (comes with #15780), the group check of old methods ("Read first" 4), and the docs sentence (added).

### Not verified

- No browser check of round 2.
- API type check, see the table.
- Whole web suite, whole API unit suite, integration suites: left to CI.

### Look at in a browser

1. `/devices`: add "Encryption method": a pick list; filter "Firewall", switch between On and Off, then "is unknown". The chip follows. The same in the advanced editor.
2. `/security/firewall`: tiles On and Off, their numbers and the quick filters.
3. An old link with a typed method, for example `BitLocker`: the chip and the editor show that text, the list is as before.
4. One language other than English.

### Still open

Decisions 4 (empty CSV cells) and 5 (clean-up of `securityDeviceList.tsx`), as you said. `securityFilterField` is now used by that file and three tests only.

### Release note (replaces the one below)

Antivirus, firewall, encryption and password policy facts are now columns and filters on every device list, so you can combine them. The encryption method is picked from a list, the firewall and real-time protection read On and Off, and a device that reported without a value is "unknown". The Firewall tiles open the devices they count.

---

# Round 1 (as handed over then)

## Read first (round 1; points 1 and 2 are solved in round 2)

1. **Words of #15755 or the locale files that do not fit the spec.** The spec and plan call the "no value" choice "is unknown". The shared operator label still says "is null", so after "Open in Devices" the chip reads "Firewall is null" where the page's own quick filter says "Firewall is Unknown". No label for it exists in the locale files. I changed neither.
2. **Smallest deviation from the contract: the Encryption page keeps one filter field of its own, the method, as a pick list.** The shared fact is a `string` without values and the server compares exact, lower-case values. On every other list a person types it: `BitLocker` finds nothing, `bitlocker` does. After "Open in Devices" the same devices are listed, but the chip shows the stored value. The good end state is to make the shared fact a choice with `values` and delete this field.
3. `#15755` has to land first: its branch is merged in.
4. The API type check could not run here (out of memory). It is **not** passed; CI has to say.

## What the plan asked for

| Item | State |
|---|---|
| W4.1 eleven columns, default columns, names in `facts/security.tsx` | done |
| W4.2 `securityDeviceList.tsx` passes `ownFacts`, cells and `securityFilterField` from `facts/` | done |
| W4.3 Antivirus and Firewall drop own columns and fields, keep quick filters, defaults, sort | done |
| W4.4 Firewall tiles are links, Coverage stays plain | done |
| W5 Encryption and Password policy on `ownFacts`; tiles, drawers, recovery keys, list ids kept | done, except the method field above |
| Tests the plan names | done, written before the code |
| Browser checks | **not done** |

## Which devices a page reaches: how it was compared

A temporary harness (not committed) mounted each of the four pages at the same openings on the old and the new code: every tile, quick filter, operator of the old fields, sort, search, page number, device class and details link of today's tests, and saved columns, order and sort. The facts endpoint answered 404. It recorded the list requests, the counts, what "select all matching" targets and the export request.

- Antivirus 42, Firewall 30, Encryption 66, Password policy 56: 194 openings, **0 request differences**, after W4, after W5 and again after merging #15755's newer commits.
- Only the CSV column headers differ: Provider to Antivirus, Status to Antivirus status, Real-time to Real-time protection, Method to Encryption method, Status to Encryption, Recovery Key to Recovery key, Status to Password policy, Local Accts to Local accounts, Admin Accts to Admin accounts.
- The links of today's tests stay in the repo as `an old link gives the same request`, for an older server and for one that names the facts.
- 404: the pages keep columns, filters, tiles and quick filters. "Open in Devices" and "no value" on account counts are held back. Other lists send today's request without a projection.

## Other deviations

- `usePageHistory` on Firewall: without it Back does not work between the new tile links.
- `securityPages.prefs.test.tsx` could not stay unchanged: column names changed. Its checks are the same.
- W5 touched `facts/security.test.tsx` only, to drop an allowance W4's test had for the two pages.
- A third commit holds tests from the review, so the PR has three commits besides merges.
- `securityTestFixtures.ts` got helpers for the facts answer and for kept links.
- Four link tests and two long Encryption tests have a 15 s limit; the two Encryption ones were already close to the default 5 s before this change.
- Adding an account count or threats filter now starts at "equals", the first shared operator, not "greater than".

## Look at in a browser

1. `/devices`: choose Firewall and Encryption, filter "Encryption is Unencrypted" and "Firewall is Off" (the chooser says No), sort, export, tick two rows, reload, Back.
2. `/security/firewall`: click each tile and compare its number with the list's; Back between tiles; "Open in Devices" gives the same number.
3. `/security/encryption`: click each tile; add the filter "Encryption method" (a pick list); open a device's details and its recovery keys, also as a person without that permission.
4. `/security/password-policy`: a device with 0 accounts, one whose count is unknown and one without a report read differently.
5. Open an old saved link of each page. Repeat at phone width and in dark mode.

Steps 1 and "Open in Devices" need a server that names the facts.

## Release note

Antivirus, firewall, encryption and password policy facts are now columns and filters on every device list, so you can combine them. The Firewall tiles open the devices they count. The Encryption and Password policy pages say Unknown and Not reported apart.

## Review

One in-session reviewer subagent, nine findings, none about a list reaching other devices.

| Finding | Outcome |
|---|---|
| Method is typed text on other lists; chip shows raw value after "Open in Devices" (2 findings) | contract, see "Read first" 2 |
| "is null" wording | see "Read first" 1 |
| CSV cell empty where the list says Not reported or Unknown | server side, plan A3; see decisions |
| Firewall page mixes Enabled/Disabled, On/Off, Yes/No | see decisions |
| No test of the real facts on an ordinary list | fixed: `facts/security.list.test.tsx` |
| The id check could miss columns built by a helper | fixed: `deviceListExport.pages.test.ts` compares the built columns |
| Link tests could time out | fixed: explicit limit |
| Unused exports and comment in `securityDeviceList.tsx`, unused locale keys | left: the plan makes the exports a follow-up, locale files are not W4/W5's |

## Checks

Commands, in `apps/web`, on the final tree (after merging `main`):

| Command | Result |
|---|---|
| `npx vitest run src/components/security` | 65 files, 1,199 tests pass |
| `npx vitest run` on `devices/facts`, `DeviceListView.facts`, `deviceListExport`, `pageFilterFieldLabels`, `src/locales`, `src/lib/i18n` | 63 files, 1,327 tests pass |
| `pnpm exec astro check` | 0 errors, 0 warnings |
| `npx eslint` on the changed files | clean |

Before merging the last two commits of `main`:

| Command | Result |
|---|---|
| `npx vitest run` on `devices/facts`, all `DeviceListView`, `deviceBulkActions.pages`, `components/onedrive` and the two shared page tests | 28 files, 746 tests pass |
| `npx vitest run src/lib/__tests__ src/locales src/lib/i18n` | 108 files, 1,943 tests pass |
| `pnpm pre-pr` | 62 pass, 1 fail: `typecheck @breeze/api` ran out of memory, so it has **no result**. Type checks of web and shared pass |

### Seen red first

- `facts/security.test.tsx`: 21 failed, 2 passed (the family was empty).
- Antivirus and Firewall page tests: 10 failed (names, no "Open in Devices", no shared field, tiles without a link). `pageHistory` for Firewall: failed until the hook was added.
- Encryption and Password policy page tests: 6 failed (names, dash instead of Unknown/Not reported, no "no value" on counts).
- Not red, by design: the old-link tests and the recovery key test pass on the old pages too. They pin what must not change.
- The two tests added after the review were checked by breaking the code: without default columns the list test fails; with a column id that the patch page uses, the id test fails.

## Refused calls

None. The pushes, the PR and both comments went through at the first try.

## Not verified

- `main` moved five commits after the last merge. They merge without a conflict (`git merge-tree`), but the tests were not run on that result.
- Any browser, screen reader, phone width, dark mode.
- A real server that names the facts.
- API type check (out of memory), whole web suite, whole API unit suite, integration suites: left to CI. The PR's own commits change only files under `apps/web/src/components`, so the API contract tests were not run.

## Decisions for the owner

1 to 3 were decided and are done in round 2. 4 and 5 are open.

1. Make the encryption method a choice with values in the shared definition? Recommended: yes, then the page's own field goes.
2. A word for "is null"/"is not null" on facts ("is unknown"/"is known")? Recommended: yes, one locale change for all families.
3. One pair of words for firewall and real-time protection: cells say On/Off, tiles and quick filters Enabled/Disabled, the filter Yes/No. Recommended: On/Off everywhere.
4. Until plan A3 ships, a CSV cell is empty where the list says Not reported or Unknown, and a missing recovery key exports as "No". Merge A3 before or with this PR?
5. The follow-up the plan names: remove what `securityDeviceList.tsx` still exports for the two W5 pages (`securityReportFilterField`, `PillTone`; keep `Blank` and `Pill` until the OneDrive wave), and the locale keys nothing reads any more.
