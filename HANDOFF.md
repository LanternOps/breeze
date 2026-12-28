# Handoff: flows, the list and the editor

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/flows` | F5: a row offers no Run now, no Edit, no way to the runs | fixed | In the row menu. Run now uses the record's dialog, permission and request. View runs opens `/flows/<id>#runs`. |
| 2 | `/flows` | F6: no column can be sorted | needs the API | The list is paged; `GET /flows` takes no sort and has a fixed order. |
| 3 | `/flows` | F7: "New Automation" on a page of flows | fixed | "New flow" on the button, in the empty state, the palette and the docs page. |
| 4 | `/flows/[id]/edit` | F3: script parameters typed by hand | fixed | The script's own fields with type, required mark and default; extra ones kept and marked. |
| 5 | `/flows/[id]/edit` | F4: a second parameter with the same name removes a row; Add empties one | fixed | Refused beside the field, nothing lost, Save waits. Add uses a free name. |
| 6 | `/flows/[id]/edit` | F6: chosen devices as program text on an enabled flow | fixed | Names with links; the ones the viewer cannot see are counted. |
| 7 | `/flows/[id]/edit` | F7: "New automation" as the title for a new flow | fixed | "New flow". |
| 8 | `/flows/[id]/edit` | F8: tabs written by hand | fixed | `OverflowTabs`, and `PageHeader` for the header. Tab names and addresses are unchanged. |

No finding was fixed already on `main`.

| finding | state |
|---|---|
| `/flows` F5 | fixed |
| `/flows` F6 | needs the API |
| `/flows` F7 | fixed |
| `/flows/[id]/edit` F3 | fixed |
| `/flows/[id]/edit` F4 | fixed |
| `/flows/[id]/edit` F6 | fixed |
| `/flows/[id]/edit` F7 | fixed |
| `/flows/[id]/edit` F8 | fixed |

## Pull request

#15644, https://github.com/LanternOps/breeze/pull/15644 (branch `fix/flow-list-and-editor-say-more`). Not merged. The review summary and the `@strix-security review` comment are posted. CI was not watched.

## Needs the API

- `GET /flows`: a sort field and direction. Then the columns of the list can be sorted.
- The rows of `GET /flows` do not say which version of the document a flow has. An older flow that does not run by hand is therefore recognised only after Run now has read its record.

## Look at these in a browser

| page | state |
|---|---|
| `/flows` | Open the menu of an enabled manual flow (Run now, Edit, View runs), of a draft, and of an enabled flow with only a schedule or event trigger (Run now gives a message). Also at 390 px. |
| `/flows/new` | Title "New flow"; add Run a script and choose a script with a required, a number, a yes/no and an automatically supplied parameter. |
| `/flows/[id]/edit`, draft | Add two parameters, give the second the name of the first: message beside the field, Save and the Document tab are held. Then choose another script. |
| `/flows/[id]/edit`, enabled | Chosen devices, one of them deleted or not visible to the viewer: names plus a count. Also with groups and with a filter on a site. |

## Review summary

Review run: in-session reviewer subagent. Four findings, all fixed:
1. (medium) After another script was chosen, a refused name could hold Save with no field to correct, and a value could move to another parameter. While fixing it I found a sibling: a name that the new script leaves free was shown, but the old one was still in the document.
2. (low to medium) Retry for a failed list dropped a refused name.
3. (low) Browser Back to the Document tab dropped it as well.
4. (low) A filter on a site or an organization outside the viewer's lists showed its id.

Findings 1, 3 and 4 have tests. Finding 2 has the same cause and fix as 3 (the typed names are held by the page); the Retry path has no test of its own.

## Checks

| check | result |
|---|---|
| `src/components/shared`, `src/components/flows`, `src/components/automations` | 188 files, 2966 passed |
| `src/lib/__tests__`, `src/lib/i18n`, `src/lib/palettePages`, `src/locales`, `pageFilterFieldLabels.test.tsx` | 108 files, 1996 passed, 1 todo |
| `pnpm pre-pr`, after the last code change | 61 passed, 0 failed, 0 skipped (includes lint and `astro check`) |
| After the merge of `main`: `src/lib/__tests__`, `src/lib/i18n`, `pageFilterFieldLabels.test.tsx` | 79 files, 1380 passed, 1 todo |
| After the merge of `main`: `src/components/flows`, `src/locales`, `src/lib/palettePages` | 74 files, 1463 passed |
| After the merge of `main`: `astro check` | 0 errors, 0 warnings |
| Docs search for "New automation" | `features/flows.mdx` changed; the one in `features/automations.mdx` is about the Jobs form and stays |
| Browser, mocked API answers, 390 / 1024 / 1280 px | list with its row menu, run dialog, editor of an enabled flow: no sideways scroll |

After the merge, the contracts and lint of `pre-pr` and `src/components/shared` were not repeated: the merge brought three commits that touch none of the changed files.

## Seen red

- Before the implementation, 5 test files: 24 failed, 65 passed. Examples: "New automation" in place of "New flow"; Add emptied `PARAM2`; a duplicate name left one row of two; no run dialog, Edit or View runs; no device names.
- `FlowEditorPage.parameters.test.tsx` was written after the code. Run against the old editor: 3 of 3 failed. The first two failed at the missing field for the script's own parameter, before they reached the held Save.
- The four tests for the review findings, against the commit before the fixes: 4 failed, 21 passed.
- `no-handwritten-tablist` failed because the editor no longer offends; its baseline entry was removed.
- `flowPages.server.test.tsx` was not seen red: it guards the server render, which worked before.

## NOT verified

- Nothing was run against a real API: no run started, no draft saved. The browser check used mocked answers.
- The Playwright specs were not run. They use test ids that did not change, so none was edited.
- The server-render test covers the list, the form of a new flow and the loading state of a stored one, not a loaded editor.
- The whole web suite and the API suites: left to CI.

## Decisions for the owner

- Run now is in the row menu, not a button of its own in the row.
- A required parameter without a value is shown as missing, but does not hold Save of a draft.
- The Document tab cannot be opened by its tab while a name is refused. Back still opens it; the typed name is kept, and Save then returns to the form. Editing the document's text there drops the refused name.
- Edit on an enabled flow opens the editor to read, as from the record.
- `FlowDetailPage.tsx` keeps its own copy of the rule for who may change a flow; the list and the editor now share `useMayChangeFlow`. Left: other work.
- The shared run dialog now also names the flow when it is opened from the record.
- `AutomationEditPage.tsx` had no finding and was not changed.

## Refused calls

None in the calls to GitHub: the pushes, the pull request and both comments went through at the first attempt.

## Release note

Flows: each row of the list offers Run now, Edit and View runs. The flow editor shows a script's own parameters, refuses two parameters with the same name, and lists the chosen devices of an enabled flow by name.
