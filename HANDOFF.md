# Handoff: file actions and the selection (task A, third round)

PR #15045, branch `fix/file-actions-shown-items`, base `main`. Web only.

## What it does

- One derived list, the entries of the open folder that are selected, in the order shown. Copy, move, delete, download, the counter and the header checkbox use it.
- The selection ends when another folder is asked for and when its listing (or an error) arrives. Nothing can be selected while a folder loads.
- A Shift-click starts at the item clicked before in this folder. Without one it takes only that item.
- The questions keep the items they were opened with. What they name is what is sent.
- The folder picker named no items. It now lists them, because otherwise there was nothing to compare with the request. This is a small change in `FolderPickerDialog.tsx`, beside `FileManager.tsx`. No new texts.
- An open context menu closes when a folder is asked for.

## Checks

| Check | Result |
|---|---|
| New tests on the code before | 12 of 15 failed; the other three hold what already worked |
| Web file manager suites | 166 passed |
| Web guards and locales | 1426 passed, 1 todo |
| `pnpm pre-pr` | 57 passed, 0 failed |

## Not verified

- The whole web suite: left to CI.
- Nothing was run in a browser against a real device.

## Release note

- **The file browser acts only on the items it names** (#14922). Deleting, copying or moving files could include files of the folder opened before, which the question did not name.
