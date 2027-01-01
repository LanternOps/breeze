# Keyboard: registry, event log, services and processes

Branch `fix/keys-remote-tools`, from `origin/fix/shared-parts-joined-27`. No pull request is open. Nothing was merged into it.

| Point | State | What |
|---|---|---|
| T6: the registry windows are windows for the keyboard | fixed now | New value, edit value and new key are on the shared `Dialog`; delete is on `ConfirmDialog` with the same texts as before. Each has a role and a name, starts the focus in its first useful field, keeps Tab inside, closes on Escape and gives the focus back to the button that opened it. All fields and the X have names. |
| T6: a changed value asks before its window closes | fixed now | "Discard unsaved changes?" with "Keep editing" as the first choice. The same number shown in the other base is not a change. |
| T6: the tree by keyboard | was fixed already | The expand button has a name and `aria-expanded`, and the key name is a button. The tree is nested lists of plain buttons. Nothing changed. |
| T8: open an event without a mouse | fixed now | The first cell of a row is a button: "Show details: Error, Disk, 11, time". |
| T8: the event details are a window | was fixed already | They were on the shared `Drawer`. |
| T8: open service and process details without a mouse | was fixed already | The name is a button with `aria-expanded`. |
| T8: the focus when a list is read again | fixed now | Rows stay while the same list is read again. If the focused row is gone, the focus goes to the row in its place, and otherwise to the heading. Services rows stayed already. |
| T8: a process is its number and its name | fixed now | Open row, selection and details go by both. Before, another process with a reused number took over the open row. |
| Both: a control that is saving or reading stays | fixed now | Save, Refresh, Retry, Load older and the page buttons use `aria-disabled` and a guard, so they keep the focus and take no second press. |
| Both: names say what and to what | fixed now | "Edit: Shell", "Delete: Shell", "Kill Process: name (PID n)", and the same for services. |
| Both: a failure is read out once | fixed now | Failures come into a region that is always in the page. After Retry the region says "Loading…", so the same failure is read out again. |

Questions before a dangerous step keep their texts, and the check before a process is ended is unchanged.

## Deviations

1. The tables are not converted to `shared/list/ListTable.tsx`. It asks for cards on phones and another layout, far more than these points need. They use its focus part, `useListFocus`, in place.
2. Start, Stop and Restart that are not allowed for a service stay natively `disabled`, because `RemoteToolsPage.test.tsx` (not ours) asserts that.
3. Leaving "New Key" with a typed name does not ask, as in the "New Folder" window. The brief asks for the question on a changed value.
4. A failed read of events, services or processes uses `role="status"`, not `alert`: tests of `RemoteToolsPage` look for the one `alert` of the page. The registry uses `alert`.
5. One line was removed from `lib/__tests__/baselines/no-fixed-inset-overlay.txt`, a file outside "Yours". The list may only shrink, and its test fails when a cleared file is still named.
6. New small file `remote/useRetrying.ts`, used by the four components.
7. A click beside a registry window does not close it. The old windows did not close on it either, and dragging over text to select it can end outside.
8. Node here is 22.24.0, the repository pins 22.23.4.

## Review

One reviewer read the first version and named 9 defects and one older problem. Nine of the ten are fixed in full. The third is fixed for the click beside the window and left for Escape in "New Key" (deviation 3). Fixed:

- After a change, Edit and Delete in the rows wait until the key is read again. Otherwise a second edit started from the old value, was refused, and the typed text was lost.
- Events of one filter no longer stay under the next filter, where Export and the line on coverage treated them as its answer.
- A click beside the window, and the focus after "Keep editing" that it caused.
- The same failure after Retry was silent.
- A failure of the keys was read out again with each failure of the values.
- What is wrong with the input is now said at its field, which gets the focus.
- The choice between hexadecimal and decimal has a name.
- Process details are kept only if the device answers with the same name.
- Older: choosing the open log again after a failure showed "no events".

## Checks

| Check | Result |
|---|---|
| Web tests: `components/remote`, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`, and every test that reads files from disk | 437 of 3545 test files run, 8681 tests passed, 0 failed |
| `npx astro check` in `apps/web` | 0 errors, 0 warnings in 7020 files |
| `pnpm pre-pr` | 71 passed, 0 failed, 0 skipped |
| API tests | none run: no file under `apps/api` changed |
| A real browser or a screen reader | not done |

Nothing in `translationCoverage.test.ts` had to change: the new words that equal English fit under its limits.

## Seen red

- First version, the three keyboard test files on the old code: 33 of 49 failed. Many failed because the new names were missing, so 18 were run again with the old names: all 18 failed for the behaviour itself (no window role, three reads instead of two, the focus on the page body).
- After the review, the same files on the first version: 10 of 55 failed, all on the points above. Now 55 of 55 pass.

## To look at in a browser

Needs an online Windows device and a role with `devices.execute` and `scripts.execute`. Use the keyboard only.

1. Registry, a key with a text value and a number. Tab to "Edit", press Enter: the focus is in the data. Type, press Escape: the question comes. "Keep editing" goes back to the field.
2. The same value: save. The focus returns to Edit, the row is dimmed until the new data is there, and Edit opens the new data.
3. A number value: type letters, press Save twice. The field is marked and has the focus each time.
4. Select text in the data by dragging with the mouse and let go outside the window: it stays open.
5. A test key with two values: delete the first. The focus goes to the value that took its place.
6. Event log with more than one page: open an event with Enter, close it with Escape, press Refresh. The focus stays.
7. Event log with the filters open: choose another level. The old events go at once.
8. Processes with auto-refresh on: put the focus on a process far down and wait for two reads. It stays on that process.
9. Services: start a stopped service. The focus stays on the button, then goes to the name of the service.
10. Take the device offline, press Refresh, then Retry twice with a screen reader on. Each answer is read out.
11. A phone width, light and dark: the registry windows scroll inside and their buttons stay in view.

## Decisions for the owner

1. Should "New Key" and "New Folder" ask before a typed name is thrown away? Recommendation: no, it is one short word.
2. Should these tables move to `ListTable`, with cards on phones? Recommendation: yes, as its own piece of work for all tabs of the remote tools together.

## Lines for files of others

`apps/web/src/components/remote/RemoteToolsPage.tsx`: none needed.

`apps/docs/src/content/docs/features/system-tools.mdx`:

- Line 118, replace "Click a process row to view additional details" with "Click a process row, or press Enter on its name, to view additional details".
- Line 250, replace the item with: "- **Edit values.** Click the pencil next to a value, or double-click its row, to open the edit dialog. Modify the data and save. If you close the dialog with a change that is not saved, it asks first."
- Line 394, replace "Click an event to see its full details" with "Click an event, or press Enter on its level, to see its full details".

## Release note

The registry, event log, services and processes of the remote tools now work without a mouse. Registry windows can be closed with Escape and ask before a changed value is lost. Events can be opened with Enter. The focus stays in its place when a list is read again.

## Pull request text

Title: `fix(web): registry, event log, services and processes work without a mouse`

Body:

## Summary

- The registry windows are on the shared `Dialog` and `ConfirmDialog`: names, focus inside, Escape, focus back. A changed value that is not saved asks before the window closes.
- An event opens with a button in its first cell. Event, service, process and registry rows keep the focus while the list is read again, and a process goes by its number and its name.
- Save, Refresh and Retry keep the focus while they run and take no second press. Failures are read out from a region that is always in the page.
- After a registry change, Edit and Delete wait until the key has been read again. Events of one filter no longer show under another.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** four tabs of the remote tools page

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests: real key presses, with a look at where the focus is
- Web tests: 437 of 3545 test files run, 8681 tests passed, 0 failed
- `astro check`: 0 errors, 0 warnings in 7020 files
- `pnpm pre-pr`: 71 passed, 0 failed, 0 skipped

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Page type: tool tabs in the remote tools page. Shared parts: `Dialog`, `ConfirmDialog`, `Drawer`, `useListFocus`, `SortableTh`. Hand-written tables, tab strips, search boxes and formatters added: 0. Hand-written overlays: 0 added, all those of the registry removed.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5Mi8bidrSfRpLLZLkoo
