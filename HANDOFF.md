# Handoff: device questions on the Devices list, W0 and W1

PR: #15727, https://github.com/LanternOps/breeze/pull/15727 (ready, base `main`, `Closes #15694`, `Refs #15690`)
Branch: `feature/15690-device-questions-on-devices-list/wave-15694`

## For the waves built on this

The contract holds as written: `ListColumn.chooserGroup?: { id; label }` and `ObjectListProps.visitColumns?: readonly string[]`. Added beside it: `ColumnChooserItem.fixedPlace?: boolean` (no move buttons; `ObjectList` sets it).

Label keys, namespaces `factsSecurity` and `factsOnedrive`:

- `family`; `columns.<field>`; `fields.<field>`; `values.<value>`. `<field>` is the last part of the fact's key (`securityStatus.provider` is `columns.provider`).
- `values` is flat: `on off yes no notReported unknown noneReported` in both files; in security also every provider id, `protected unprotected`, `encrypted partial unencrypted`.
- The OneDrive column "Folder backup" is `columns.kfmRedirected`; `fields.kfmRedirected` is "Folders redirected". `kfmProtected`, `kfmFolders` and `reported` have only a `fields` entry.
- Not in these files, because other files have them: names of encryption methods (`encryptionMethodLabel`, `security.json`), and "{{redirected}}/{{total}} redirected", "No folders", "Signed in", "Not signed in" (`common.json`, `longTail.onedrive.values`).

`visitColumns`: W3 can pass ids before the columns are registered or available; they show once they are. The array is compared by content. An id that is dropped and named again is shown again.

## What the plan asked for

| Wave | Asked | State |
|---|---|---|
| W0 | two files in eight locales | done |
| W0 | baselines with a reason per word | done |
| W0 | `locales/factsLabels.test.ts` | done, with more cases: filter named as its column, no double names, three answers differ, product names equal the API's, common words equal in both files |
| W1 | `chooserGroup`, grouped chooser | done |
| W1 | `visitColumns.ts`, pure function and hook | done |
| W1 | `ObjectList` passes the effective set to table, chooser and `state.columns` | done |
| W1 | a list without it is unchanged | done, one test in `ObjectList.test.tsx` and one in `ColumnChooser.test.tsx` |

## Deviations

1. `fixedPlace` on `ColumnChooserItem`: the plan asks for no move buttons but names no field.
2. Group and fixed place are put on the chooser's items in `visitColumns.ts` (`chooserItemsForVisit`), not in `resolveColumns`, because `ListTable.tsx` is not a file of this wave.
3. A column that is saved as shown and also named by the visit stays the person's own: its place, its move buttons, and hiding it is saved.
4. French says "Chiffré" where `security.json` says "Crypté" beside "Non chiffré". Italian "Off" is "Disattivo" in both files; the Password policy page says "Non attivo". French "Comptes administrateur", where `security.json` says "Comptes administratifs". Spanish "Cifrado" with a capital. `security.json` itself is not changed.
5. "Entitled libraries" follows `devices.json` ("Zugewiesene Bibliotheken"); `common.json` uses another word ("Berechtigt") on the OneDrive page today.
6. `noneReported` is in the OneDrive file too, as the plan's table says, though only threats need it.

## Decisions for the owner

1. "Reset to defaults" also switches off the columns of the visit (they can be ticked again). The other reading would leave them on. Taken because the button promises the defaults.
2. The groups in the chooser stand in the order of the person's saved columns. Someone who shows a column, moves it to the front and then hides it may see its group before the other. The Hidden list works that way today. Left as it is.
3. In W4, "Password policy" with Yes and No reads thinly; `security.json` has better words if wanted.

## Look at this in a browser

1. `/devices`: open Columns. Same list as before: "Shown, in order", then "Hidden", no other heading. Tick and untick a column, move one, search, press Escape, Reset. Then the same with the keyboard only.
2. The same on `/organizations`, and both at phone width.
3. Nothing shows groups or columns of a visit until W3.

## Review

Review run: in-session reviewer subagent. No blocking or high finding. Fixed: missing tests for a visit column that is unavailable or registered late; "Crypté"; two Italian words for Off. Accepted: order of the groups (decision 2).

## Checks

| Check | Result |
|---|---|
| web: `src/components/shared/list src/lib/i18n src/locales` | 74 files, 1507 tests passed |
| web: `src/components/devices/list src/components/onedrive src/components/security/securityPages.prefs` | 36 files, 881 tests passed |
| `pnpm pre-pr` | 60 passed, 0 failed, 0 skipped; with ESLint and typecheck of `@breeze/web`. Two test files changed after its ESLint step; ESLint was run on them again: no finding |
| API contract tests | not run: nothing they read changed |
| `origin/main` | not moved since the branch was made, so no merge was needed |

Seen red first: `localeParity`, `translationCoverage` and `factsLabels` with only the English files (84 failed); `ColumnChooser` and `ObjectList` cases for groups, fixed place and visit columns (7 failed) and `visitColumns.test.ts` (no module); "common words equal in both files" (Italian). The tests of a late or unavailable visit column were added after the code and passed at once. The two "as before" tests passed before the change too, on purpose.

Refused calls: none.

## Not verified

- Nothing was opened in a browser.
- No native speaker read the translations.
- The whole web suite, and the API, agent and integration suites, were left to CI.

## Release note

None (nothing visible until W4).
