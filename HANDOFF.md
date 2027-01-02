# Handoff: a script opens to read for people who may not change it

Branch `fix/scripts-to-read`, made from `fix/shared-parts-joined-42` (b4474bc2c2). Web only. No API, no migration, no pull request opened.

| Point | State | Commit | Where |
|---|---|---|---|
| 1. The script page is a form to read for people without `scripts:write` | fixed now | c427b40319, 0ab87c15ff | `ScriptForm.tsx`, `ScriptEditPage.tsx`, new `useScriptLock.ts`, 8 language files |
| 2. Edit and Delete for scripts of the provider | fixed now; for built-in scripts the tick boxes were fixed already | 0eaac40b80 | `scriptListActions.tsx`, `useScriptLock.ts`, `ScriptEditPage.tsx` |
| 3. A missing organization is said at its picker | fixed now | 869146bee9, 0ab87c15ff | `ScriptForm.tsx`, `ScriptEditPage.tsx` |
| 4. The focus after a parameter or an exit code is removed | fixed now | b9f65622e0, 0ab87c15ff | `ScriptForm.tsx` |
| 5. The result of a run after its dialog closed by itself | fixed now | 99c692f067 | `ScriptExecutionModal.tsx` |
| 6. New script in German: the form is drawn twice | fixed now (added later) | 7bb4cb0f8e | `ScriptForm.tsx` |

0ab87c15ff is the one round after the review: it touches points 1, 3 and 4.

## Deviations

- **One file more than the list:** `scripts/useScriptLock.ts` holds the one test "may change this script" for the list, the bulk bar and the form. It mirrors `authorizeScriptWrite` in `apps/api/src/services/scriptWrite.ts`.
- **The note is a paragraph of the form**, in the look of `ReadOnlyNote`, because the text of that one is about settings. See "Lines for files of others".
- **The last row is removed:** the focus goes to the row before it (rule of the shared `useListFocus`), and to the add button only when no row is left.
- **Permissions that are never read:** nothing is offered while they are on their way. After five seconds (`ACCOUNT_READ_LIMIT_MS`, the limit of the lists) the read counts as failed. Save is then there and the API decides, as it does today. What the owner of the script decides stays locked.
- **The message of a run is also said when the dialog goes with its page** before the 1.5 seconds are over, since a run usually leads to another page. It is not said when the person closes the dialog.
- **A locked form also leaves out** the buttons that add and remove rows, the two menus of variables, the help on custom fields and the hint on Tab. "Cancel" is called "Close" there.
- **The page of a new script** is locked too for people without `scripts:write`.
- **Point 6, the same pattern elsewhere in the form:** none found. The names of the keys on a Mac were set after the first drawing already, and the test device is read from the browser in an effect.
- The last two commits end with a session line under the co-author line.

## Checks

All on the last commit, 7bb4cb0f8e:

- **Web tests:** 297 of the 3662 test files ran, all passed (6729 tests passed, 1 todo). They are the whole folder `src/components/scripts` and every web test that reads source from disk (229 files; some are in both).
- **`npx astro check --minimumSeverity error`:** 0 errors in 7165 files.
- **`pnpm pre-pr`:** 78 passed, **1 failed**, so it ends with an error. The failure is `golangci-lint`: the machine lacks the header `pcap.h`, so `agent/internal/discovery/arp.go` cannot be read. This branch changes no Go file; CI has to confirm the Go lint. ESLint, the contracts and all type checks passed.
- **Not run:** the other web test files, the tests of the API and the integration tests, as no route or service changed, and any real browser.

### Seen red first

- Point 1: 19 of 19 new tests.
- Point 2: 12 of 37 (menu of the row, bulk bar, Delete of the page).
- Point 3: 6 of 51.
- Point 4: 3, the focus was on the body of the page.
- Point 5: 2, no message was said.
- Point 6: German and Turkish, "Hydration failed because the server rendered text didn't match the client". English and French passed before, as both write "300s" there.
- After the review: 6 (Enter held down twice, the menu of variables, a late refusal twice, permissions that are not read).

"Saving from a field of a row keeps the focus" was green before and after; it guards the shared hook.

## To look at in a browser

Nothing here was seen in a real browser. Monaco is a stand-in in the tests.

1. As a Viewer, open a script of an organization that has two parameters, an exit code and a category. Expected: the note above the form, every value readable, no Save, no Breeze AI, no test run.
2. The same page: select and copy code in the editor with the mouse and with the keyboard. Line numbers are there. Tab leaves the editor. Typing shows the reason.
3. The same page in dark mode and at 375 px: locked fields look locked and are readable, nothing is cut off.
4. As a Technician, open the same script: Run and the test run are there and work with an online device.
5. As an Org Admin, open a script that the provider shares with all organizations, and a built-in one: each has its own reason. In the list, neither has Edit or Delete.
6. As a Technician+ with selected organizations: the same for a script of all organizations.
7. As an Org Admin, tick a shared script and an own one, then Delete: the question names one script.
8. As a partner administrator with two organizations, set "A specific organization" without choosing one and save: the picker comes into view, has the focus and is read out.
9. Remove parameters with Enter and with the mouse, with three rows. Hold Enter down: one row goes.
10. Choose a variable from the menu of a parameter: the focus is on the menu button.
11. Run a script on one online device with a screen reader, from the list and from the device page: the result is said once while the dialog is open, and the message stays after it closed or led to another page.
12. Set the language to German and load `/scripts/new` anew: no "Hydration failed" in the console. "300 Sek." appears in "Execution Settings" right after the load.

## Decisions for the owner

1. **Duplicate is offered where the API may refuse the copy:** a script of all organizations for a partner user with selected organizations, and a built-in script for a partner user with several organizations. Recommendation: let Duplicate ask for the target organization in these cases, as the import does. It is left as it is, because hiding it would take away the way to adapt such a script.
2. **Scripts of the provider can still be ticked in the list**, and the bulk bar then leaves them out. Recommendation: make them as unselectable as built-in ones, with the line below.
3. **The row menu has no entry "View"** for a locked script; its name opens it. Recommendation: leave it.

## Lines for files of others

`apps/web/src/components/scripts/ScriptList.tsx`, `isSelectable` (decision 2):

```tsx
const ownerLock = useScriptOwnerLock(); // from './useScriptLock'
const isSelectable = useCallback(
  (script: Script): true | { reason: string } => {
    const lock = ownerLock(script);
    return lock ? { reason: scriptLockText(t, lock) } : true;
  },
  [t, ownerLock],
);
```

This also lets a platform administrator of the system scope tick built-in scripts. To keep that as it is today, test `script.isSystem` first.

`apps/web/src/components/settings/PermissionFieldset.tsx`, so that the form can use the shared note:

```tsx
export function ReadOnlyNote({ allowed, text, className = 'mb-4' }: { allowed: boolean; text?: string; className?: string }) {
  // …
  {text ?? t('permissionFieldset.readOnly')}
```

`apps/docs/src/content/docs/features/scripts.mdx`, after the steps of "Creating a script":

```md
### Viewing a script you cannot change

Open a script from the list to read it. If you do not have the permission to edit scripts (`scripts:write`), the page is view only: you can read every setting and copy the code, and a line at the top says what is missing. With `scripts:execute` you can still run it and use **Test run**.

Built-in scripts are view only. A script that your service provider shares with all its organizations can be changed only by the provider. Partner users need access to all organizations to change a partner-wide script.
```

## Release note

- **Scripts open to read.** People who may not edit scripts now see a script as a view-only page that says why, and no longer a form whose Save is refused. They can copy the code, and run it if they have the permission.
- Edit and Delete are no longer offered for built-in scripts and scripts of the service provider to people who cannot change them.
- When a script needs an organization, the editor says so at the picker.
- After you remove a parameter or an exit code, the keyboard focus stays in the list.
- After the run dialog closes by itself, a message still says that the devices took the run.
- The page of a new script no longer loads twice in German and other languages.

## Pull request text

fix(web): a script opens to read for people who may not change it

## Summary

- A script opens view only, with the reason, for people without `scripts:write` and for scripts of the provider or built-in ones. One test, `useScriptLock.ts`, decides it for the form, the row menu and the bulk bar.
- A missing organization is said at its picker, which takes the focus.
- The focus stays in the list after a parameter or an exit code is removed. The result of a run is said as a message once its dialog closed by itself.
- The form of a new script hydrates in every language.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the script editor, the actions of the script list and the run dialog

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass
- [x] Added new tests
- [ ] Manual testing

The folder of the scripts and every web test that reads source from disk pass (297 files), and so does `astro check`. `pnpm pre-pr` passes except for the Go lint, which could not run on the machine for want of a system header. Not yet looked at in a browser.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] If this PR adds or changes a page, list, table, filter, tab strip or overlay in `apps/web`: record page and list; uses `PermissionFieldset`, `useListFocus`, `ObjectList` actions, `showToast` and `useHydrated`; adds 0 hand-written tables, overlays, tab strips, search boxes and formatters.
