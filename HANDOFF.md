# Handoff: a new number condition has no value yet

- PR: #15798, https://github.com/LanternOps/breeze/pull/15798 (open, not a draft)
- Branch: `fix/filter-number-starts-empty`, one PR to `main`, `Refs #13119`

## What changed for whom

- **Anyone filtering a list:** choosing a number field opens its editor with the focus in an empty number box. Nothing is requested and the rows stay until a number is given. Escape, Apply or a click outside without a number drops the condition, as for a text.
- **Advanced:** the row waits for its number. A typed number survives a change of operator when the new one takes a number.
- **People writing a group rule or a deployment, script, automation or flow target:** an untyped number is an unfinished condition. Saving, going on or running is refused with the message a blank text already gets. It is never saved as 0.
- **0 stays a value** when typed, in a link and in a saved rule.
- **On a phone:** a condition editor that would open below the visible window is held at its lower edge.

What a text does today, and so what a number does now: leaving the bar's editor without a value removes the new condition; in Advanced and in the rule builders the row stays and waits.

## Every caller, and the decision

| Place | Decision |
|---|---|
| `filters/defaultFilterValue.ts` | A number starts at `''`. Yes/no, enum, duration, list and `software.version` unchanged. |
| `defaultConditionForField` | Unchanged; follows from the above. |
| `filters/ConditionRow.tsx` `getDefaultValue` | A second copy of the defaults, used by Advanced and every rule builder. Number starts at `''`; its `between` is unchanged. |
| `filters/ValueInput.tsx` | An emptied box gave 0 (`valueAsNumber \|\| 0`); it now gives no value. A number held as text (`"14"`) is shown. |
| `shared/filter/FilterBar.tsx` | No change needed: an unfinished condition already becomes a waiting draft. |
| `shared/filter/ActiveChips.tsx` | A new number condition focuses the number box. Below `sm`, the editor stays on screen. |
| `shared/filter/ConditionEditor.tsx` | No change needed: it keeps a value of the same shape. |
| `shared/filter/AdvancedFilter.tsx` | No change needed: a new row already started blank. |
| `devices/FilterValueEditor.tsx` | Keeps a typed number across operators. Its two users only give it name and software pickers today, so nobody sees this yet. |
| `shared/filter/fieldLookup.ts` | The sample for `supports` stays 0 for a number, so pages keep offering their number fields. |
| Group form, deployment wizard, automation form, flow editor, script dialog | No change needed: they already refuse an unfinished condition. Tests added for the group form, the wizard and the script dialog. |
| Report scope and sweep dialogs | They do not offer a filter target. |

No place was found where the old start value of 0 was asked for on purpose. The ready-made chips that mean 0 (for example "failed patches > 0") carry their own value and are unchanged.

## Deviations from the brief

- **Printers has no number filter on `main`.** There is no "Runs out within (days)" field, and that page does not use the shared bar. OneDrive was checked in its place. A page that adds such a field gets the new behaviour without further work.
- **The phone editor position** was not in the brief. It already affected text fields; it is included because a number now depends on that editor being seen.
- `DeviceListView.projection.test.tsx` relied on the automatic 0 and now types a number.

## Checks

**Suites (round 1)**

- `npx vitest run src/components/shared/filter src/components/filters src/components/devices` plus the new deployment and script tests: 443 files, 7,428 tests passed.
- Page suites (`onedrive security patches software automations flows scripts monitoring alerts reports`, `src/hooks`, `lib/filterConditionCompleteness`): 611 files, 8,755 tests passed. Run before the last layout-only change to the editor (its position below `sm`).
- After merging the latest `main`: the filter, list, OneDrive, group, deployment and script suites again, 142 files, 3,361 tests passed.
- `pnpm pre-pr` after that merge: 60 passed, 0 failed, 0 skipped (includes the web typecheck).
- Browser, Chromium, mocked answers, Devices and OneDrive at 1280 and 390 px: 0 requests after choosing, 0 after Escape, exactly one for each of 14, 0, 0.5, -5 and 1.25; Advanced 0, then one after typing 0.
- API contract tests: not run, nothing they read was changed.

Seen red first: 37 of the new tests on the old code; the two `supports` tests with the sample value left out; the phone editor test before its fix. One commit in the branch history (`1b23de7da6`) holds a version of the projection test that still failed; the next commit fixes it.

## Review

In-session reviewer subagent, by reading only: no high or medium findings, three low ones, answered in the PR comment. It did not see the phone editor fix, which came later.

## Refused calls

None.

## Not verified

- A real API or database, Firefox, Safari, and a real phone with its on-screen keyboard.
- Automations and flows with a number field have no test of their own.
- The whole web suite, API suites, integration tests and E2E are left to CI.

## What to look at in a browser

1. Devices, Add filter, Disk %: the box has the focus and the rows stay. Type 14 and Apply, then edit it to 0.
2. The same on a phone, on a page with tiles above the bar (OneDrive), with the on-screen keyboard open.
3. New group with a CPU Cores condition and no number: Save names the condition.

## Decisions for the owner

Both answered in round 2: a new text condition also gets its box focused (done); emptying a value in Advanced stays as it is.

## Round 2

**What changed**

- **Enter applies.** Enter in the number or text box of a condition's editor does what Apply does when the condition is complete. When it is not complete, or the page refuses it, nothing happens and the editor stays open. After it, the focus is on the chip, as after Apply. Escape is unchanged.
- **Not** in list, pick, date, duration or `software.version` inputs, and not while a text is being composed.
- **No form around the filter is submitted** by Enter in a value input: in the editor, in Advanced and in the rule builder of the group form, script dialog and deployment wizard. The group form has the test. Before, Enter in the value box saved the group.
- **A new text condition has the focus in its box.** Pick lists, dates and yes/no are unchanged.

**How:** `filters/enterKey.ts` (new) decides; `ValueInput` marks its single number and text box with `data-single-value`, so page editors built on it behave the same. Used in `ActiveChips.tsx`, `AdvancedFilter.tsx` and `FilterBuilder.tsx`.

**Checks**

- Red first: 12 of the new tests failed before the change (`shared/filter/enterApplies.test.tsx`, `DeviceGroupFormDialog.incompleteCondition.test.tsx`).
- `src/components/{shared/filter,filters,devices,software,scripts}`: 583 files, 9,623 tests passed.
- `src/components/{onedrive,security,patches,automations,flows,monitoring,alerts,reports,tickets,backup,fleet}`, `src/hooks`, `lib/filterConditionCompleteness`: 611 files, 10,317 tests passed.
- `pnpm pre-pr`: 60 passed, 0 failed, 0 skipped.
- Browser, Chromium, mocked answers, Devices at 1280 and 390 px and OneDrive at 1280 px: Enter while empty sent 0 requests; 14, 0 and a text with Enter sent exactly one each.
- `main` had not moved, so there was nothing to merge. One push.

**Not verified:** a real input method (only simulated key events), Safari and Firefox. No reviewer subagent ran on this round. The script dialog and deployment wizard share the tested rule builder but have no Enter test of their own.

**Seen, not changed:** Enter in the bar's own search box and in the "Add filter" field search does not go through this change, so inside a form it could still submit it.

## Release note

Filters: choosing a number field, such as disk usage or CPU cores, now opens an empty box and waits for your number instead of filtering on 0 and emptying the list. For numbers and texts you can type at once and press Enter to apply.
