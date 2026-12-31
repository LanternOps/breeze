# Wave W1 (#15440): the policy page keeps what it does not show

PR: none, as the brief asks. Finished text below under "Pull request text".
Rounds 2 and 3 are at the end of this file. Round 3 has the newest head and checks.

Branch: `feature/15430-software-approve-and-deny/wave-15440`, head after round 1 `3a684b0c56`, from `e13142ef4d`.
Compare with `e13142ef4d`: 19 files changed, 663 insertions(+), 50 deletions(-).

## Contract: read this first

- **Titles that Breeze manages:** wave A8 fixed the field as **`managedByBreeze: Array<{ deviceId: string; titles: Array<{ name: string; vendor: string | null; version: string | null }> }>`** in the answer of `GET /software-policies/:id/remediate/preview`, the shape of `targets`. It lists at most 500 devices. `readManagedTitles` in `RemediateConfirmDialog.tsx` groups it by name with the number of different devices. An older server sends no such field, and then the dialog shows nothing new.
- Such titles are not in `targets` and in no count of the answer. The page takes nothing out itself.

## What the plan asked for

1. `PolicyForm`: done. A policy with only approvals or only denials can be saved; both numbers are named; the other modes are disabled with the reason under the field.
2. `ComplianceDashboard`: done. A save sends no list that the person did not edit. That holds for `software` too.
3. `RemediateConfirmDialog`: done. `targets` with `deviceIds`; `deviceIds` alone with an old server or `targetsCapped: true`, and the dialog says so; `droppedTitles` and `withoutTitles` in words; managed titles as left out.
4. Eight locales: done, beside the related blocks.

## What a save sends now

| The person changed | Sent about the rules |
|---|---|
| name, description or enforcement | nothing: no `rules`, no `mode` |
| a software rule | `software` and `mode`; on an allowlist also `allowUnknown` |
| the mode (only offered without approved or denied titles) | the same, for the new mode |
| only "Allow unknown software" | `allowUnknown` alone |

`approved`, `denied` and `executable` are never sent, and neither is `since`. An edit that is taken back counts as no edit.

**`allowUnknown` must go with `software`.** The route reads software rules without it as "off" (`mergeRulesUpdate`). The first version of this wave left it out, which would have turned the option off on every edit of a rule. The review found it; it is fixed and has a test.

## Deviations

- `mode` is no longer sent when no rule changed. The route checks the stored rules whenever it gets a mode, and would refuse a rename because of an old leftover option.
- An empty `targets` that is not marked as capped, beside devices, is treated like a missing one: `deviceIds` alone, with the warning.
- The dialog uses `scrollBody` of the shared `ConfirmDialog`. A long software name pushed the device counts out of the dialog; seen in the browser, and it was so before this wave.
- Five existing test files changed. Eight of their cases expected an unedited list in the request. Those that test the mapping of a rule now edit a rule first.

## For the next waves

- **W4:** `PolicyForm` has the prop `keptRules` (`approved` and `denied` as stored). To edit the lists, send each one only when edited. A change of mode needs every list of the policy in one request (`SOFTWARE_LIST_REQUIRED_FOR_MODE`). `softwareRulesToSend` in `ComplianceDashboard.tsx` builds the rules of a request.
- **W4:** the notes are `policy-approved-rules-note`, `policy-denied-rules-note`, `policy-mode-fixed-note`.
- **A8:** see "Contract".
- `droppedTitles` is counted for each device, and a changed version counts as dropped. The text says "confirmed removals", not "titles".

## Review

Review run: in-session reviewer subagent. Five findings.

Fixed:

1. Editing a rule turned "Allow unknown software" off (above).
2. Rules could be saved under a mode that somebody else had changed meanwhile. The mode now goes with the rules.
3. The text for dropped titles named the wrong unit and reason.
4. The note under the mode claimed that the titles belong to the present mode, which is not so for a policy that an older server left inconsistent.

Not changed:

5. An allowlist with a leftover `autoRemove` on a rule: changing only "Allow unknown software" is refused by the server. Any edit of a rule cleans the list. Sending the list unasked would break the rule of this wave.

The fixes were not reviewed a second time.

## Checks

| Check | Result |
|---|---|
| Final code: every `ComplianceDashboard` test | 16 of 16 files, 181 passed |
| Final code: `PolicyForm`, `RemediateConfirmDialog`, `failedReads`, `DeviceEffectiveConfigTab.names`, `no-silent-mutations` | 9 of 9 files, 497 passed |
| Web tests that read the source from disk | 190 of 190 files; 4141 passed, 1 todo |
| `pnpm pre-pr` | 63 passed, 1 failed: the API typecheck, which ran out of memory. This wave changes no API file; left to CI. Web and shared typecheck and eslint passed |
| `rulesToStore`, `ruleListSaveRefusal` and `carriedRuleListsRefusal` of the API with a request like the page's (a throwaway test, not committed) | after an edit of the visible list, `approved`, `denied` and `executable` equal what was stored; a change of mode is refused. It did not go through `mergeRulesUpdate`, so it could not show the `allowUnknown` finding |
| Chromium with made-up answers, 390, 1024 and 1280 px, light and dark | form, dialog with and without titles, managed titles, result message: nothing cut off, no page error |

Seen red before the change: 22 of 43 tests in the three files of the new cases. The other 21 are existing tests and guards. After the review, 8 more were red before their fixes. The switch to `scrollBody` has no test; it was checked in the browser.

"Byte for byte" is tested in the web suite against a model of the server's merge, not through a real route and database.

## Refused calls

None.

## Not verified

- The whole web suite and the API suites: left to CI, which has not run on this branch.
- The page against a running API, and against wave A8.
- The translations were not read by a native speaker.

## What a person should look at in a browser

1. Release N fills no list, so put an entry into `rules.approved` of a blocklist in the database.
2. Edit that policy. The note names one approved title, and the other modes are greyed out with a reason.
3. Change the name and save. The PATCH in the network view has no `rules`. The row in the database has the same rules.
4. Change the reason of a rule and save. `approved` is still the same.
5. Edit an allowlist with "Allow unknown software" on, change a rule and save. The option is still on.
6. Press Remediate and confirm. The POST has `targets` and `deviceIds`.
7. Open the dialog, take one title off the devices or approve it, run a check, then confirm. The message says what was left out.

## Decisions for the owner

- **An editor that was open while somebody else changed the policy.** The form sends its enforcement settings with every save, as before, but no longer the mode and the rules beside them. If the other person changed the mode, the settings apply to that new mode. Taken: accepted, because sending unedited lists would write over newer answers. The full answer is a version in the PATCH, which is a change of the API.
- **Another mode for a policy with approved or denied titles** needs a new policy until W4. Taken, because the server refuses it without every list.

## Release note

None of its own; the plan puts it in A6: "Remediate removes the applications that its dialog listed, and nothing that was found or denied afterwards."

## Pull request text

Title: `feat(web): the software policy page keeps rules it does not show, and Remediate sends its titles`

````markdown
## Summary

- **Policy editor.** A save sends only the rules that the person changed. Approved and denied titles that a policy holds beside its software rules stay as they are stored. The form names their number, and a policy with only such titles can be saved.
- **Mode.** The server refuses another mode while a policy has approved or denied titles, so the form does not offer one and says why.
- **Remediate.** The dialog sends the titles that it showed, with vendor and version, beside the devices. An older server, or more titles than one order may name, gets the devices alone, and the dialog says that everything found at that moment is removed.
- **Result.** The message says how many confirmed removals and devices were left out, and why.
- **Managed software.** Titles that Breeze manages are shown as left out when the preview names them (`managedByBreeze`), by name with the number of devices, also when there is nothing to remove.
- **Description.** Emptying the description of a policy is saved.
- **Auto-uninstall.** An allowlist with denied titles uninstalls them also when it allows unknown software, so the option needs `devices.execute` there too.

The dialog also keeps the device counts in view beside a long software name.

## Linked Issues

Closes #15440

Refs #15430

## Merge Danger

**Door:** two-way

**Blast radius:** saving a software policy, and the Remediate dialog

## Type of Change

- [ ] Bug fix
- [x] New feature
- [ ] Refactor (no behavior change)
- [ ] Documentation
- [ ] CI / build / tooling
- [ ] Other

## Testing

- [ ] Existing tests pass (`pnpm test` / `make test`): the suites below; the rest is left to CI
- [x] Added new tests
- [x] Manual testing: Chromium with made-up answers at 390, 1024 and 1280 px, light and dark

| Check | Result |
|---|---|
| Web tests of `src/components/software`, `src/locales`, and those that read the source from disk | 293 of 293 files; 5683 passed, 1 todo |
| Web type check (`astro check`) | 6386 files, 0 errors, 0 warnings |
| eslint on the changed files | 11 files, no findings |
| `pnpm pre-pr`, before the last two commits | 63 passed, 1 failed: the API typecheck, which ran out of memory. This wave changes no API file; left to CI. Web and shared typecheck and eslint passed |

The tests of new behaviour were seen red before the change; the others are guards. Eight existing cases expected an unedited list in the request and were changed on purpose.

### Not verified

- The whole web suite and the API suites: left to CI.
- The page against a running API.

### UI coherence

No new page, table, filter or tab strip. The policies table stays as it is, and the dialog is the shared `ConfirmDialog`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. No new noun.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] If this PR adds or changes a page, list, table, filter, tab strip or overlay in `apps/web`: see "UI coherence"

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbuvBTNGE1RWV769UJrP
````

## Round 2

New head: `d2aea3b319`. Compare with `3a684b0c56`: 13 files changed, 132 insertions(+), 47 deletions(-). The pull request text was brought up to date.

1. **A cleared description:** done. An edit sends the text as it is, also when it is empty. A create is unchanged. A policy that has no description (`null`) gets an empty text with its next save from the page; both read the same there.
2. **"Auto-uninstall":** done. With a denied title the option needs `devices.execute` on every allowlist. The comment is corrected.
3. **The blank row:** done. A policy with approved or denied titles and no `software` list opens without a rule. Without such titles the blank row stays, also for a policy that holds only executable rules and no `software` list; there a person has to take the row out before saving.
4. **The words:** done in all 8 locales, singular and plural. `droppedTitles`: the policy no longer finds exactly that software on the device. `withoutTitles`: nothing of what was confirmed is found there now.

**Seen red before the change:** 6 tests. One for point 1 (the emptied text was missing in the request), one for point 2 (the option was enabled), two for point 3 (the blank row was there), two for point 4 (the old words). The other new tests are guards and were green from the start: a changed description, a new policy without one (red once, for a wrong placeholder in the test itself), the option without denied titles and with the permission, and the blank row that stays.

| Check, on the new head | Result |
|---|---|
| Web tests of `src/components/software`, `src/locales`, `src/lib/i18n`, and those that read the source from disk | 303 of 303 files; 5783 passed, 1 todo. 190 of these files read the source from disk, 156 are in the three folders, and some are both |
| Web type check (`astro check`) | 6386 files, 0 errors, 0 warnings |
| eslint on the files that the wave changed | 11 of 11 files, no findings |

**Not run in this round:** `pnpm pre-pr` as a whole, the rest of the web suite, every API suite and the API type check (no API file changed), the browser (only words and one disabled state changed), and a second review. The translations were not read by a native speaker.

**Not changed, as asked:** the enforcement settings that go with every save, and two people who edit at the same time. Both stay under "Decisions for the owner".

## Round 3

New head: `bd3b14df88`. Compare with `d2aea3b319`: 2 files changed, 72 insertions(+), 27 deletions(-).

**Result:** done.

- `RemediateConfirmDialog.tsx` reads `managedByBreeze`; what read `managedTitles` is gone. Names are grouped without regard to upper and lower case or spaces around them, as the server groups `software`. A device counts once for a name. The most devices come first, then by name.
- A device entry without `deviceId` or `titles`, and a title without a name, are skipped; the others stay.
- The block is shown both when there is something to remove and when there is nothing.
- The made-up answers in the tests have the real shape. Two devices with the same title in two versions are one line with 2 devices.
- The answer lists at most 500 devices, so for more devices the number in a line can be lower than the real one. The answer has no mark for that, and the dialog does not say it.
- "Contract: read this first" and the pull request text are corrected, and the open decision about the name is removed.

**Seen red before the change:** 4 tests, because the block was not shown: the two versions as one line, nothing to remove, grouping and counting, a malformed entry. The four cases for a missing or empty field are guards and were green from the start.

| Check, on the new head | Result |
|---|---|
| Web tests of `src/components/software`, `src/locales`, and those that read the source from disk | 293 of 293 files; 5683 passed, 1 todo. 190 of these files read the source from disk, 132 are in the two folders, and some are both |
| Web type check (`astro check`) | 6386 files, 0 errors, 0 warnings |
| eslint on the files that the wave changed | 11 of 11 files, no findings |

**Not run in this round:** `src/lib/i18n` (not asked, no such file changed), `pnpm pre-pr` as a whole, the rest of the web suite, the API suites, the browser, the page against a server with wave A8, and a second review.
