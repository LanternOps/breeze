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

## Round 2

Every point held. The tests are in `apps/web/src/components/flows/`.

| point | result | where | test |
|---|---|---|---|
| 1. A refused name can come back | fixed. A waiting name is forgotten when its row becomes a field of the script. A refusal because of the script stays with the name, so a failed read of the scripts, or typing in another row meanwhile, does not lift it. | `editor/scriptParameterNames.ts` (`settleNames`), `editor/ActionsSection.tsx` | `ScriptParametersEditor.test.tsx` "is forgotten once its row is a field of the script"; `FlowEditorPage.parameters.test.tsx` "is not taken over because the scripts could not be read again" |
| 2. Back opens the Document tab while a name is refused | fixed. The text is read-only until the name is settled, and the tab says why. | `editor/FlowEditorPage.tsx` | `FlowEditorPage.parameters.test.tsx` "makes the document read-only after Back" |
| 3. Typing can go into another row | fixed. A row has an identity of its own. When a value being typed becomes a field of the script, focus and cursor go there. For a list or yes/no field, and for a name being typed, the focus is let go. | `editor/scriptParameterNames.ts` (`trackRows`), `editor/ScriptParametersEditor.tsx` | `ScriptParametersEditor.test.tsx` "typing while the scripts are still read" (6 tests) |
| 4. A value beside a stored secret is shown | fixed, also in the read-only view. Remove clears it; in the read-only view that button is disabled, like all others there. | `editor/ScriptParametersEditor.tsx` | `ScriptParametersEditor.test.tsx` "a parameter filled from a stored secret" (2 tests) |
| 5. `log-level` and `log_level` | fixed with `scriptParameterEnvSuffix`: against other rows, against the script, and for Add. Two such names that already stand in a flow are marked. | `editor/scriptParameterNames.ts` | `ScriptParametersEditor.test.tsx` "two names that are one on the device", "that already stand in the flow", "Add takes a name that is free on the device" |
| 6. A late answer opens a second dialog | fixed. Every action of the list drops a read that is still waiting, Edit and Open included. | `flowListActions.tsx` | `FlowsPage.test.tsx` "Run now, when its answer is late" (2 tests) |
| 7. Run dialog: organization, monthly limit | fixed. It names the organization of a flow that belongs to one, and both monthly limits have their own message. | `FlowRunDialog.tsx`, about ten lines | `FlowRunDialog.test.tsx` "names the organization", "names the monthly limit" |
| Missing: change of organization while it sends | added. The dialog stays for its answer and sends once; it was red only because the organization was not named. | | `FlowsPage.test.tsx` "a change of the organization while the start is under way" |
| Missing: double click on Start | added, and it found a fault: two clicks before the page drew again sent two starts. Fixed. | `FlowRunDialog.tsx` | `FlowRunDialog.test.tsx` "a double click on Start" |
| `ScriptParametersEditor.test.tsx` did not change the script | fixed: it now does, and passed at once. | | "a parameter only the flow has is kept and marked, also after another script is chosen" |

Known limits of point 4: until the list of scripts is read, or when it cannot be read, the editor does not know that a parameter is a secret, so its row still shows the value as text. The Document tab shows the whole document, this value included.

## Pull request

#15644, https://github.com/LanternOps/breeze/pull/15644 (branch `fix/flow-list-and-editor-say-more`). Not merged. The review summary (round 1) is posted, and `@strix-security review` after the last push of each round. CI was not watched.

## Needs the API

- `GET /flows`: a sort field and direction. Then the columns of the list can be sorted.
- The rows of `GET /flows` do not say which version of the document a flow has. An older flow that does not run by hand is therefore recognised only after Run now has read its record.

## Look at these in a browser

| page | state |
|---|---|
| `/flows` | Open the menu of an enabled manual flow (Run now, Edit, View runs), of a draft, and of an enabled flow with only a schedule or event trigger (Run now gives a message). Also at 390 px. |
| `/flows/new` | Title "New flow"; add Run a script and choose a script with a required, a number, a yes/no and an automatically supplied parameter. |
| `/flows/[id]/edit`, draft | Add two parameters, give the second the name of the first: message beside the field, Save and the Document tab are held. Then choose another script. |
| `/flows/[id]/edit`, draft with a refused name | Open the Document tab first, then the form, then Back: read-only text with a message. |
| `/flows/[id]/edit`, script with a secret parameter | A flow that holds a value for it: the value is not shown, Remove clears it. |
| run dialog | From the list, for a flow of one organization: name and organization. |
| `/flows/[id]/edit`, enabled | Chosen devices, one of them deleted or not visible to the viewer: names plus a count. Also with groups and with a filter on a site. |

## Review summary

Round 2 is the independent review in the table above; no further reviewer was run on its fixes. While fixing point 3 I found that a row lost its identity when it took over a name that another row gave up; fixed, with two tests.

Round 1. Review run: in-session reviewer subagent. Four findings, all fixed:
1. (medium) After another script was chosen, a refused name could hold Save with no field to correct, and a value could move to another parameter. While fixing it I found a sibling: a name that the new script leaves free was shown, but the old one was still in the document.
2. (low to medium) Retry for a failed list dropped a refused name.
3. (low) Browser Back to the Document tab dropped it as well.
4. (low) A filter on a site or an organization outside the viewer's lists showed its id.

Findings 1, 3 and 4 have tests. Finding 2 has the same cause and fix as 3 (the typed names are held by the page); the Retry path has no test of its own.

## Checks, round 2

| check | result |
|---|---|
| `src/components/flows`, `src/lib/i18n`, `src/locales`, `src/lib/palettePages` | 98 files, 1858 passed |
| `src/lib/__tests__`, `pageFilterFieldLabels.test.tsx` | 55 files, 1006 passed, 1 todo |
| `pnpm pre-pr`, after the last code change | 61 passed, 0 failed, 0 skipped (includes lint and `astro check`) |
| merge of `main` | nothing to merge: the branch already held the newest `main` |

## Checks, round 1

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

- Round 2, against the code of round 1: 18 failed, 62 passed in the four test files. After the first fix, the two tests for a taken-over name were red as well.

- Before the implementation, 5 test files: 24 failed, 65 passed. Examples: "New automation" in place of "New flow"; Add emptied `PARAM2`; a duplicate name left one row of two; no run dialog, Edit or View runs; no device names.
- `FlowEditorPage.parameters.test.tsx` was written after the code. Run against the old editor: 3 of 3 failed. The first two failed at the missing field for the script's own parameter, before they reached the held Save.
- The four tests for the review findings, against the commit before the fixes: 4 failed, 21 passed.
- `no-handwritten-tablist` failed because the editor no longer offends; its baseline entry was removed.
- `flowPages.server.test.tsx` was not seen red: it guards the server render, which worked before.

## NOT verified

- Nothing was run against a real API: no run started, no draft saved. The browser check used mocked answers.
- The changes of round 2 were not looked at in a browser; the browser check is from round 1.
- The Playwright specs were not run. They use test ids that did not change, so none was edited.
- The server-render test covers the list, the form of a new flow and the loading state of a stored one, not a loaded editor.
- The whole web suite and the API suites: left to CI.

## Decisions for the owner

- Run now is in the row menu, not a button of its own in the row.
- A required parameter without a value is shown as missing, but does not hold Save of a draft.
- The Document tab cannot be opened by its tab while a name is refused. Back still opens it: the text is then read-only, and Save returns to the form.
- Two names that are one on the device and already stand in a flow are marked, but do not hold Save: the flow may have been stored that way.
- Edit on an enabled flow opens the editor to read, as from the record.
- `FlowDetailPage.tsx` keeps its own copy of the rule for who may change a flow; the list and the editor now share `useMayChangeFlow`. Left: other work.
- The shared run dialog now also names the flow when it is opened from the record.
- `AutomationEditPage.tsx` had no finding and was not changed.

## Refused calls

None in the calls to GitHub, in both rounds.

## Release note

Flows: each row of the list offers Run now, Edit and View runs. The flow editor shows a script's own parameters, refuses two parameters with the same name on the device, and lists the chosen devices of an enabled flow by name.
