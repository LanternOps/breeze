| Point | State | In short |
|---|---|---|
| T3. Deploy on a software card with the keyboard opens two windows | fixed now | The card opens its record only for a key pressed on the card itself. Edit and Deploy (all buttons of the card) do their own work only. |
| T4. Enter in "add an application" saves the ring without the application | fixed now | Enter in the field for the package id adds the rule; Enter in the search does not save. An empty field adds and saves nothing. |
| T10. "Insert variable" opens a menu that the keyboard cannot enter | fixed now | One menu for software and scripts, with the keys of the other menus, also inside a dialog and a drawer. One small rest needs `ScriptForm.tsx` (below). |

Branch: `fix/keys-software-rings`, base `origin/fix/shared-parts-joined-38` (moved from `-23` by fast-forward, before any commit of this work; no forced push). All three faults were still in the code of the new base.

## What was done beyond the brief, and deviations

- **T3:** the card no longer needs the buttons to stop the key, so the handler on Edit is gone. Space on the card also scrolled the page; it does not now. The card is still a `role="button"` with buttons inside (the small step that was decided).
- **T4:** the picker closes after a rule is added and took the focus with it. The focus now goes to "Add application", also after Cancel and after a choice from the list. Two new texts in 8 languages, in one `role="status"`: "Rule added for …. Save the ring to apply it." (read out) and "… already has a rule." (also visible; before, nothing happened and nothing was said). Enter that ends a composed text (Japanese, Chinese, Korean) is left alone.
- **T4, search:** the list follows the typing, so Enter starts nothing more. It only no longer saves.
- **T10:** `ActionMenu` has no groups and no empty state, and is not in "Yours". The menu therefore uses its key handling (`useMenuKeyboard`). It is `VariableMenu` in `scripts/TenantVariableMenu.tsx`; `VariableInput.tsx` uses it too.
- **T10, a fault found on the way:** Tab into a field selects all of its text, so a person who walks with Tab to "Insert variable" would have replaced the whole address by the variable. The variable now goes after the text. A selection that the person made is still replaced.
- **T10:** the menu of scripts is now drawn at the end of the page as in software, opens upwards when there is no room below, and stays inside a small window.
- **T10:** rows that cannot be picked (secrets) keep the attribute `disabled`, so the arrows skip them. When no row can be picked, the menu has the focus and says the reason. To let the arrows reach these rows, `ScriptForm.test.tsx` would have to change (below).
- An Enter that is held does not go on into the next control (menu, field, "Add application").

## Other fields in `patches/UpdateRingForm.tsx` (asked for in T4)

Read, nothing changed. None has the fault of T4, because there is no other field whose text must first be "added":
- Name, rollout order, description, deadline, grace period, Windows release, and each "hold after release" are fields of the ring. Enter saves the ring with the typed value.
- The maximum version of a pinned application (in `RingAppRulesSection.tsx`) is the same: Enter saves the ring with it. Empty, the form refuses to save.
- Still open there, not part of this work: removing a rule or a category override takes the focused button away, and the focus falls to the dialog.

## Checks

All on the last commit of the branch:

| Check | Result |
|---|---|
| Tests in `components/patches`, `software`, `scripts` | 236 of 236 files, 4234 tests passed |
| Every other web test that reads the source from disk, and all of `locales` and `lib/i18n` | 233 files ran, 232 passed; 5366 tests passed, 1 failed, 1 marked as todo |
| `npx astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr` | 80 passed, 1 failed |

The two that are red do not come from this work:
- `lib/i18n/keyUsage.test.ts` names `components/organizations/Pax8OrderBuilder.tsx:314` (a changing key without the remark `/* i18n-dynamic */`). This branch does not touch that file; it is the same in the base. The line is below.
- `golangci-lint` cannot build a Go package on this machine, because the header `pcap.h` is not installed. No Go file was changed.

No API route or service was changed, so no API, contract or integration tests were run.

One reviewer read the finished difference: 7 findings. Fixed: a selection made by dragging out of the field, the first focused row below the edge of the menu, held Enter, double tap on a phone, the reason when no row can be picked, a test in a drawer. Left for the owner of `ScriptForm.tsx`: the two blocks of lines below.

**Seen red**
- First round, against the code before the fixes: 20 of 25 tests red. Deploy opened the record too; `onSubmit` ran once on Enter; the focus stayed on the button of the menu. The other 5 describe what worked already.
- After the review: 4 more red before their fix. The guard `no-direct-scroll-into-view` was red once for a line of this work; it uses the shared helper now.
- One new test failed now and then, because it opened the menu in the first frame of a dialog. It waits for the dialog now: 8 of 8 runs passed.
- In the T3 test the half for Edit was green before, because Edit already stopped the key. Deploy is the proof.

**In a real Chromium**, with the components alone in a small page (360 × 420, no API): Tab into the field and on to the button, Enter, End, Enter puts the variable after the text, with the cursor behind it; Space; Escape leaves the dialog open; Tab goes on in the dialog; Enter in both fields of the ring does not submit; the first row that can be picked is in view below 12 that cannot, and the wheel still scrolls. The whole pages were not looked at in a browser.

## To look at in a browser

1. `/software`, one package with an installer. Tab to Deploy on its card, press Enter, then again with Space. Only the wizard opens, and the address has no `package=`.
2. The same card: Tab to Edit, Enter: only the edit window. Tab to the card, Space: the record opens and the page does not scroll.
3. `/patches`, edit an update ring. "Add application", type `Vendor.App` in the field for the package id, Enter. The rule is in the list, the ring is not saved, the focus is on "Add application". Repeat with the same id: "already has a rule" is shown.
4. The same with a screen reader: each of the two messages is read out once.
5. `/software`, Add package, installer by address, `https://example.com/app.msi` typed; at least one plain and one secret variable, and one custom field. With Tab to "Insert variable", Enter, arrows, Enter. The variable stands after the address and the focus is in the field. Escape in the open menu leaves the window open.
6. The same in the Versions tab of a package (a drawer), in the field for uninstall arguments at the bottom: the menu opens upwards when there is no room.
7. `/scripts`, edit a script: "Variables" above the editor, choose one with the keyboard. It stands at the cursor of the editor and the editor has the focus. Also with no variables at all: the sentence is read, Escape closes.
8. A script parameter that is bound to a secret variable, with many plain variables: the focused row is in view.
9. Points 5 and 7 on a phone: the menu stays inside the screen, and a double tap on a row presses nothing under it.

## Decisions for the owner

1. **Should the arrows also reach the rows that cannot be picked (secrets), so that a screen reader says why?** Recommended: yes, as in `ActionMenu`. It needs the lines for `ScriptForm.test.tsx` below.
2. **Should the name of the package become the one button of a software card?** Recommended: later, with the list of software; the fault itself is gone.

## Lines for files of others

**`apps/web/src/components/scripts/ScriptForm.tsx`** (focus in the field after a variable was chosen for a parameter; today it is on the button beside it). In `<TenantVariableBindingField … onPick>`:

```tsx
onPick={key => {
  setValue(
    `parameters.${index}.variableKey` as unknown as keyof ScriptFormValues,
    key as never,
    { shouldDirty: true }
  );
  setFocus(`parameters.${index}.variableKey` as FieldPath<ScriptFormValues>);
}}
```

**For decision 1.** In `scripts/TenantVariableMenu.tsx`: take `disabled={row.disabled}` away, return early in `choose` when `row.disabled`, drop `:not([disabled])` from the query for the first row, and change the `disabled:` classes to `aria-disabled:`. Then in `scripts/ScriptForm.test.tsx` (lines 506, 661, 665), `scripts/ScriptVariablePicker.test.tsx` and `software/VariableInput.test.tsx`:

```tsx
// in place of .toBeDisabled()
.toHaveAttribute('aria-disabled', 'true')
// in place of .not.toBeDisabled()
.not.toHaveAttribute('aria-disabled')
```

**`apps/web/src/components/organizations/Pax8OrderBuilder.tsx`** line 314 (red in the base):

```tsx
message: t(/* i18n-dynamic */ stillOpen ? 'pax8.errors.orderChanged' : 'pax8.errors.submitNotKnown')
```

**Documentation:** none needed. The pages in `apps/docs` do not describe these keys.

## Release note

- Software: pressing Enter or Space on Deploy in the library opens only the deployment wizard.
- Update rings: Enter in the field for a package ID adds the application to the rules. Before, it saved the ring without the application.
- Software and scripts: the menu for inserting a variable works with the keyboard, and the variable no longer replaces a text that was only selected by moving into the field with Tab.

## Pull request text

**Title:** fix(web): Enter does what the button says in software, update rings and variables

**Body:**

Three places where the keyboard did something other than the control says.

- **Software library:** Enter or Space on Deploy opened the package as well as the wizard. The card now only answers keys pressed on the card itself.
- **Update rings:** Enter in "Add application" saved the ring without the typed application, so a person could believe that it was blocked. Enter now adds the rule. The result is read out, an application that has a rule already is named, and the focus goes on at "Add application".
- **Insert variable** (software and scripts): the menu could not be entered with the keyboard. Both places now share one menu with the keys of the other menus: the focus goes in, arrows, Home and End move, Escape and Tab close only the menu. In software the variable goes to the cursor and the focus back to the field. A text that Tab had selected is no longer replaced.

Two new texts, in all 8 languages. No setting, no API change, no migration.

**Tests:** new tests with real key presses for each place, in a dialog and in a drawer, seen red before the fix.

Refs #14905
