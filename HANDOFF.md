# Handoff: saving and running a script with the keyboard (T20)

Branch `fix/keys-scripts`, base `origin/fix/shared-parts-joined-38`. No pull request is open.

| Point | Result |
|---|---|
| T20: saving an empty script says nothing, and the focus stays on Save | **Fixed now.** The first field with an error gets the focus, also in a closed section, and its error is read. For the script text that is the editor, with the error in an alert region. |
| T20: the question before a run is not heard | **Fixed now.** The question (script, as whom, how many devices) is read when it appears, and it describes the confirming button. |
| T20: the result of a run is not heard | **Fixed now.** Result and error each go into a region that is on the page before the text. |
| T20: Ctrl+Shift+I does nothing on Windows and Linux | **Fixed now.** It works with Shift on every platform, and not with AltGr or Alt, not during composed input and not in a dialog. The button names the keys of the platform. |
| T20: nothing says how to leave the editor | **Fixed now.** A line above the editor says it (Ctrl+M, on a Mac Ctrl+Shift+M); it is also in the editor's name. |
| T20: one button and two selects have no name | **Fixed now.** The closing X, "site" and "status" in the run dialog. Also "run as" and the fields of the parameter and exit-code rows. |
| T20: Save and Execute lose the focus while they wait | **Fixed now.** `aria-disabled` and a guard in the handler in place of `disabled`. |

None of these was fixed already in base 38. What a run does and who may run it did not change.

## Deviations

1. The branch started from `fix/shared-parts-joined-23` and was moved to `fix/shared-parts-joined-38` by fast-forward, as asked later: no merge commit, no force push.
2. The error of the script text stands above the editor now, beside the line on how to leave it. Below the editor it was out of view once the editor had the focus.
3. Execute is `aria-disabled` also while something is missing (no device, over the limit, unfinished filter). It stays reachable and its description gives the reason.
4. A double click, or Enter held down, no longer asks and confirms in one go. Enter or Ctrl+S held down saves once.
5. Ctrl+S also works with Caps Lock and on non-Latin keyboard layouts: it shares the check with the assistant key.
6. Parameter and exit-code rows got labels, and three errors that were not shown at all (source, default value, options) are shown. Without that the focus would go to a field that gives no reason.
7. The question's colours use the ink tokens for warnings.
8. Two files outside "Yours" changed because a check demands it:
   - `apps/web/src/lib/__tests__/baselines/controls-have-names.txt`: 3 lines removed, the guard fails while corrected entries stand there.
   - `apps/web/src/components/scripts/GroupTargetPicker.verdict.test.tsx`: it checked `disabled` on Execute, now `aria-disabled`.

## Checks

All on the final code (`7a0f1a9b53`).

| Check | Result |
|---|---|
| Web tests: the folder `components/scripts`, the locale tests and every web test that reads the source from disk | 310 of 310 files ran: **309 passed, 1 failed** (6960 tests passed, 1 failed, 1 todo) |
| `pnpm pre-pr`, with `astro check` for `apps/web` | 81 checks: **80 passed, 1 failed** |
| API tests | none run, no file under `apps/api` changed |

The two failures do not come from this branch:

- `src/lib/i18n/keyUsage.test.ts`: `Pax8OrderBuilder.tsx:314` lacks a marker, in the base already. The line is under "Lines for files of others".
- `golangci-lint` in `pnpm pre-pr`: the C header `pcap.h` is not installed where this ran. No Go file changed, so the Go lint stays unchecked here.

### Seen red

- The two new files `ScriptForm.keyboard.test.tsx` and `ScriptExecutionModal.keyboard.test.tsx` on the old code: **21 of 27 failed**. The 6 that passed are cases that had to hold before and after (for example the Mac keys). The commit `6a25561071` holds that state.
- The 5 cases added after the review were written together with their fix, then run against the code before it (`dafed37071`): **5 of 5 failed**, the other 27 passed.

### Review

One reviewer, one round, 8 findings. Six are fixed (a missed test file; an error not read when the field already had the focus; held Enter; the same error twice; two errors read at once; the reason on a switched-off Execute). One is step 4 below, one is decision 1.

## To look at in a browser

Nothing here was run in a real browser or with a real screen reader. Data: a partner user who may write and run scripts, one organization with two online Windows devices, one saved PowerShell script with a required text parameter `days`.

1. New script, name filled in, script text empty, Tab to **Create Script**, Enter. The cursor is in the editor; NVDA and VoiceOver read the error once.
2. New script, **Parameters** open, one parameter without a name, close the section, save. The section opens and the cursor is in the name field, in view.
3. Windows and Linux, in Chrome, Edge and Firefox: Ctrl+Shift+I with the focus in the name field and in the editor. The assistant opens. **Check that the browser does not open its developer tools instead or as well**; a browser may keep this key for itself.
4. Saved script, **Run**, choose both devices, Execute by keyboard. The question is read. Listen whether NVDA reads it twice (once as region, once as description of the button).
5. Confirm with both devices admitted. The dialog closes after 1.5 seconds: is the result read to the end?
6. Run with `days` empty, press Execute twice. The error is read both times and is in view.
7. In the editor: Ctrl+M, then Tab leaves it; Ctrl+M again, Tab indents. On a Mac with Ctrl+Shift+M.
8. A keyboard layout with AltGr (German or Polish): type the AltGr characters in the script. None opens the assistant or saves.
9. Width 375 px, light and dark: the line above the editor, the error beside it, the question and the two buttons of the run dialog.

## Decisions for the owner

1. **Focus after a parameter or exit-code row is removed.** It falls to the page today, as before this change, and T20 does not name it. Recommendation: to the remove button of the next row, or to **Add** when none is left, in a separate change with `useFocusAfterAction`.
2. **The run dialog closes 1.5 seconds after a run that every device admitted.** That can cut off the result for a screen reader (step 5). Recommendation: if step 5 shows it, leave the dialog open until it is closed by hand.
3. **Ctrl+Shift+I is the developer-tools key of most browsers on Windows and Linux.** Recommendation: if step 3 shows a clash, choose another key for all platforms.

## Lines for files of others

1. `apps/web/src/components/organizations/Pax8OrderBuilder.tsx:314`. `keyUsage.test.ts` fails on it in the base already:
   ```ts
   showToast({ type: 'warning', message: t(/* i18n-dynamic */ stillOpen ? 'pax8.errors.orderChanged' : 'pax8.errors.submitNotKnown') });
   ```
2. `apps/web/src/components/scripts/ScriptAiPanel.tsx:83`. The closing X has no name:
   ```tsx
   <button
     type="button"
     onClick={closePanel}
     aria-label={t('common:actions.close')}
   ```
   With it, remove the line `components/scripts/ScriptAiPanel.tsx ScriptAiPanel control 1` from `baselines/controls-have-names.txt`.
3. `apps/docs/src/content/docs/features/scripts.mdx`, at the end of step 3 "Write the script":
   ```
   Tab indents in the editor. To leave it with the keyboard, press Ctrl+M (Ctrl+Shift+M on a Mac), then Tab.
   ```
4. The same file, at the end of step 6 "Save":
   ```
   If something is missing, the script is not saved and the cursor goes to the first field with an error.
   ```

## Release note

Writing, saving and running a script works better with the keyboard and a screen reader. If something is missing when you save, the cursor goes to the field and the reason is read out. The question before a run, its result and its errors are read out too. Ctrl+Shift+I opens the Breeze AI panel on Windows and Linux, and a line above the editor says how to leave it with the keyboard.

## Pull request text

**Title:** fix(web): say what happens when a script is saved or run, and keep the focus

**Body:**

## Summary

- Saving a script with an error puts the focus on the first wrong field, also in a closed section, and the error is read out. An empty script leads to the editor.
- The question before a run, its result and its errors are read out from regions that are on the page before the text. The question describes the confirming button.
- Save and Execute keep the focus while they wait: `aria-disabled` and a guard in place of `disabled`. A double click or a held Enter does not ask and confirm in one go.
- The Breeze AI key works with Shift on Windows and Linux. A line above the editor says how to leave it with the keyboard.
- The run dialog and the parameter and exit-code rows have names for every control.
- What a run does and who may run it do not change.

pt-BR strings are machine-drafted pending native review
es-419, fr-FR, fr-CA, de-DE, and it-IT strings are machine-drafted pending native review
tr-TR strings are machine-drafted pending native review

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the script editor and the run dialog

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests: real key presses, with a check of the focused element, for saving and for running
- [x] 310 web test files: 309 pass; `keyUsage.test.ts` fails on `Pax8OrderBuilder.tsx`, in the base already
- [x] `astro check` passes
- [ ] Manual testing: not done, no browser or screen reader was used

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] UI: page types form and dialog; shared parts `Dialog`, `CollapsibleSection`, `scrollWithinNearest`; 0 hand-written tables, overlays, tab strips, search boxes or formatters added

🤖 Generated with [Claude Code](https://claude.com/claude-code)
