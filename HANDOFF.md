# Handoff: typed text is never lost (timesheet, new contract, ticket settings)

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/timesheet` | S1: week arrows and This week throw a correction away | fixed | asks first; while the correction is being sent the move waits for the answer |
| 2 | `/timesheet` | S1: technician select throws a correction away | fixed | same question, same wait |
| 3 | `/timesheet` | S1: a correction that is being sent is lost or sent twice | fixed | sent once; refused: the page stays, with the text |
| 4 | `/contracts/new` | S2: a typed contract goes without a question | fixed | `UnsavedDraft`, as on invoices |
| 5 | `/contracts/[id]` | S2: a half-typed line goes without a question | fixed | also Activate and, on an active contract, Done editing |
| 6 | `/settings/ticketing` Forms | S3: typed text goes without a question | fixed | |
| 7 | `/settings/ticketing` Categories | S3: typed text goes without a question | fixed | the edit, and the name of a new category |
| 8 | `/settings/ticketing` Templates | S3: a canned response that is being written goes without a question | fixed | |
| 9 | `/settings/ticketing` Categories | S5: "4h" in the SLA fields | fixed | field, parser, hint and message of Priorities |
| 10 | `/settings/ticketing` Forms | S4: a form is deleted by a second click on the same button | fixed | one question that names the form |

None of the points was fixed already; all ten were read on the base `fix/shared-parts-joined-16` before the work.

PR: none opened, as the brief asks. Branch: `fix/typed-work-time-contracts`.

## What to look at in a browser

1. `/timesheet`, a week with two finished entries that are not invoiced. Edit one, change the description, press ←, →, This week, and choose another technician (needs a user who sees the select). Each asks; Cancel keeps the text, Discard goes there. Put the text back: no question.
2. The same with a slow network: Save, then ← at once. "Saving…" stands beside This week, then the week changes. Look at this row at 390, 1024 and 1280 px.
3. `/timesheet`, two entries: change one, press Edit on the other. It asks.
4. `/contracts/new`: open it and leave: no question. Type a name and press a menu entry: it asks and names the contract. Create it: no question on the way to the contract.
5. A draft contract with one line: type a description under Add line, leave: it asks. Press Activate: it asks whether to activate without the edit. Delete the draft: no second question.
6. An active contract: Edit, type a line, Done editing: it asks.
7. `/settings/ticketing` with two forms, two categories and two canned responses: in each tab press Edit, change the name, press another tab, Edit on the other one, Cancel. Each asks.
8. Categories, Edit: type `4h`, `1h 30m`, `90`, then `abc` and Save. The reason stands at the field. Look at the edit form at 390 px.
9. Forms: Delete asks with the name of the form, also with the form open in the editor.

## What was asked for, and where it stands

- S1, S2, S3, S5 and S4 are done with the shared parts as they are (`useUnsavedForms`, `useUnsavedForm`, `useDiscardGuard`, `UnsavedDraft`, `ConfirmDialog`). No new hook, no change under `components/shared`, `packages` or `apps/api`.
- The tests came first. What was seen red, and how, stands below.

## Deviations

- `apps/web/src/locales/humanizedKeyBaseline.json` lost one line: the key `ticketFormsCard.confirmDelete` is gone, and the test of that file refuses entries without a key. It is not in `locales/*/`.
- `parseSlaMinutes` did not move: it already stands in `settings/slaMinutes.ts`.
- A category takes a target from one minute up, so `0` is refused at the field. Priorities take `0`.
- `TimesheetPage.times.test.tsx`: two tests went to another week with the arrow while a save was under way. The arrow waits now, so they go there by the address.
- Beyond the list, on the same pages, because the text would still have been lost:
  - Edit on another entry of the timesheet, and time logged in another week, ask as well.
  - Done editing and Activate on a contract wait for a field that is being saved. If it is refused, they ask.
  - A contract field that is changed again while it is being saved is sent again. Before, the newer text was dropped.
  - A form takes no more text while it is sent (ticket forms, categories, the contract that is being created, contract lines).
  - An open category edit stays on the page while the list is read again, also when that read fails. An older list does not replace a newer one on the three ticket cards.
- Nothing in the docs (`apps/docs/src/content/docs`) had become wrong, so nothing changed there.

## Left, with the lines to add

- **Text in the Log time panel of `/timesheet`** still goes without a question: with the Log time button, with another technician, and when the page is left. The form is `components/tickets/TicketQuickTimeEntry.tsx`, which belongs to somebody else.
  In `TicketQuickTimeEntry.tsx`:
  ```tsx
  import { useUnsavedForm } from '../settings/unsavedForms';
  // beside the state of the form; `opened` is a ref of the fields as they started
  useUnsavedForm(JSON.stringify(fields) !== JSON.stringify(opened.current));
  ```
  In `TimesheetPage.tsx`, around the panel:
  ```tsx
  <UnsavedFormsContext.Provider value={registerForm}>…<TicketQuickTimeEntry … />…</UnsavedFormsContext.Provider>
  ```
  and the Log time button closes the panel through `leaveView`. The ticket page uses the same form, so its own guard has to be looked at with it.
- Back, or a link into another week, while a correction is being sent still asks (the shared guard over the address). If the answer arrives while the question is open, the question closes and the page stays on its week. Nothing typed is lost.
- Leaving a contract by a link while a field is being saved does not ask, as on invoices. If the server then refuses, only the message says so.
- Auto-renew ticked and its term refused: the box goes off and hides the term. It comes back when the box is ticked again, but leaving the page does not ask.
- If somebody else changes the status of a contract while a line is being typed on it, the next read of the contract can close the editor.
- "Default time entry minutes" of a category stays a number field.

## Checks

| Command (in `apps/web` unless named) | Result |
|---|---|
| `npx vitest run src/components/time src/components/contracts src/components/settings` | 363 files, 6042 tests passed, on the final code |
| `npx vitest run src/components/shared src/lib/__tests__ src/lib/i18n src/locales` and every test that reads source from disk | 362 files, 6884 tests passed, 1 todo; before the last small fix in `ContractEditor.tsx` |
| the tests that read source from disk, outside the three folders | 194 files, 4420 tests passed, 1 todo, on the final code |
| `pnpm pre-pr` (root, with lint and typecheck) | 68 passed, 0 failed, 0 skipped, on the final code |

Together 714 of the 3485 test files of `apps/web` ran.

## Seen red

Before the code: 55 of the 116 tests in the five new or changed files failed, for the missing question, the missing wait, the number field, or text that was gone.

After the review, tests for its findings were added:

- Red before the fix: New after a save (forms, canned responses), the open category during a read, an older list after a newer one, Activate and Done editing during a save that is refused, a contract field changed again during its save, a field put back after its save, `06` for `6`, and a field that is only visited during its save.
- Red when the fix was taken out again: text in another timesheet form during a waiting week change, the hidden quantity of an allowance, and a contract line that takes no text while it is sent.
- Green from the start, because the code was there: Edit on another entry and another technician during a save, and Activate and Done editing after a save that succeeds.

## Refused calls

None.

## Not verified

- Nothing was looked at in a browser; no stack was started. The widths 390, 1024 and 1280 px were judged from the classes only: the waiting note stands in a row that wraps, and the category form keeps its two columns.
- No Playwright spec was run. `e2e-tests/tests/quote-contract-proposal.spec.ts` presses `activate-contract-btn` with nothing typed, so it meets no new question; no spec was changed.
- The translations were written by the same hand as the code, not by native speakers.
- Left to CI: the whole web suite, the API suites, the integration and contract suites. Nothing under `apps/api` or `packages` changed.

## Decisions for the owner

1. **Should Cancel in the edit row of the timesheet and in a contract line ask as well?** It discards at once today. Cancel in the three ticket cards asks, as on Statuses. Recommendation: leave it, the row is small and Cancel stands beside Save.
2. **Should Log time keep its text too?** Recommendation: yes, with the lines above, by whoever owns `TicketQuickTimeEntry.tsx`.
3. **Should "Default time entry minutes" take `1h 30m` as well?** Recommendation: yes, later, together with the other duration fields.

## Release note

Breeze now asks before typed text is thrown away on the timesheet, on new and existing contracts, and in the ticket forms, categories and canned responses. SLA targets of a ticket category can be typed as `4h` or `1h 30m`, and deleting an intake form asks first and names the form.

## For the next waves

- `leaveEntry` in `TimesheetPage.tsx` is the one way out of an open correction. A new control that changes the week, the technician or the open entry goes through it.
- `ContractEditor` has one `useUnsavedForm(unsaved)`. A new field is added to `headerDirty`, `createForm` or `newLineDirty`. `stored(key)` gives the value the server has, also while the contract has not been read again.
- On an active contract the editor registers with the page's own `useUnsavedForms` (for Done editing), on a draft with `UnsavedDraft`.

## Pull request text

Typed text is never lost: timesheet, new contract, ticket settings

````
## Summary

Typed text is asked about before it goes, with the shared questions that other pages use. Nothing is asked when nothing was typed.

- **Timesheet:** the week arrows, This week, the technician select and Edit on another entry ask before an open correction goes. While the correction is being sent they wait for the answer: saved, they go on by themselves; refused, the page stays with the text. It is sent once.
- **Contracts:** `/contracts/new` and the editor on `/contracts/[id]` use `UnsavedDraft`, as invoices do. Activate, and Done editing on an active contract, ask as well, and wait for a field that is being saved. A field that is changed again during its save is sent again. Creating a contract and deleting a draft leave without a question.
- **Ticket settings:** intake forms, categories and canned responses ask before another tab, another row, New or Cancel takes typed text away.
- **Category SLA targets** take `4h` or `1h 30m`, with the field, parser, hint and message of Priorities. A number without a unit is minutes.
- **Intake forms** are deleted after one question that names the form, in place of a second click on the same button.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the timesheet, the contract editor and three ticket settings cards

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass (the suites below, not the whole web suite)
- [x] Added new tests

The tests were written before the code they cover and seen red; three were seen red by taking their fix out again.

| Command (in `apps/web` unless named) | Result |
|---|---|
| `npx vitest run src/components/time src/components/contracts src/components/settings` | 363 files, 6042 tests passed, on the final code |
| `npx vitest run src/components/shared src/lib/__tests__ src/lib/i18n src/locales` and every test that reads source from disk | 362 files, 6884 tests passed, 1 todo; before the last small fix in `ContractEditor.tsx` |
| the tests that read source from disk, outside the three folders | 194 files, 4420 tests passed, 1 todo, on the final code |
| `pnpm pre-pr` (root, with lint and typecheck) | 68 passed, 0 failed, 0 skipped, on the final code |

Together 714 of the 3485 test files of `apps/web` ran.

**Not verified**

- Nothing was looked at in a browser, and no Playwright spec was run. `quote-contract-proposal.spec.ts` presses Activate with nothing typed, so it meets no new question.
- The translations were not read by native speakers.
- Left to CI: the whole web suite, the API suites, the integration and contract suites. Nothing under `apps/api` or `packages` changed.

**Not in this PR**

- Text in the Log time panel of the timesheet. Its form belongs to the ticket pages too.

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Settings: no setting is added or moved. Category SLA targets keep their home and level; only how they are typed changes.
- [x] UI: no new page, list, table, filter or tab strip. Shared parts used: `useUnsavedForms`, `useUnsavedForm`, `useDiscardGuard`, `UnsavedDraft`, `ConfirmDialog`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5Mio1HbotbD3X8j8XDF
````

## Review summary

Review run: in-session reviewer subagent

It read the whole diff and found no blocker. Fixed: New did nothing while a list was read after a save; Done editing and Activate did not wait for a field that was being saved; a contract field changed again during its save lost the newer text; an open category edit left the page while the list was read; older lists could replace newer ones; a waiting week change could drop another form; questions about nothing (`06` for `6`, a hidden allowance, the name of a catalog item). Left, and listed above: Log time, the address during a save, the refused renewal term, Cancel in rows.

## Closed or open

- S1 timesheet: **closed**
- S2 contracts: **closed**
- S3 ticket settings: **closed**
- S5 category SLA fields: **closed**
- S4 delete of an intake form: **closed**

## Round 2

Work branch: one commit on top, `0bdbae995f`. Nothing was merged, no pull request was opened. This branch (`handoff/…`) got only this section; the code is on `fix/typed-work-time-contracts`.

All eight points were true in the code. All eight are fixed.

| Point | page | result | what changed |
|---|---|---|---|
| 1 | `/contracts/[id]` | fixed | When the interval, the start or the end was saved since the contract was read, Activate reads it first and then decides about the question on billing twice. When that read fails, nothing is activated; a line under the button says so, and the next press reads again. The organization of a contract cannot be changed after it was created, so it needs no case of its own. |
| 2 | `/contracts/[id]` | fixed | After an activation the button stays off, and Delete draft goes, until the contract was read. When the read fails, the page says that the contract is active and offers Retry. |
| 3 | `/contracts/[id]` | fixed | A refused field counts as typed until it is saved or put back, so a late read does not replace it. Also for the custom interval, the renewal term, the notice, and a name that was emptied and is not sent. |
| 4 | `/contracts/[id]` | fixed | The color of a field compares with `stored()`, as the question before leaving does. Both use the same constants now. |
| 5 | `/contracts/[id]` | fixed | The box and the term stay as typed, with the reason at the term. Done editing asks. Leaving the term field sends both again; taking the tick out gives the term up. |
| 6 | `/settings/ticketing` Categories | fixed | What was saved stands in the list before the form closes. The test that expected 480 expects 90 now, with the read of the list held back. |
| 7 | `/settings/ticketing` Categories | fixed | A list that was read before or during a change is not shown; the list is read once the last change was answered. Holds for add, edit, switch on or off, and order. |
| 8 | `/timesheet` | fixed | A move that waits is dropped when the week, the technician or the view changes. |

Found on the way, in the same lines, and fixed:

- An end date that is emptied while another one is typed took the tick of auto-renew away for good. It comes back with the new date.
- A refused end date switched auto-renew off on the page when its tick was not saved yet.
- After the first term was saved, leaving asked about the 30 days of notice that the form proposes by itself. It asks only when somebody typed a notice.

### Seen red

36 tests failed before their fix: 30 in `ContractWorkspace.unsaved.test.tsx`, 1 in `ContractEditor.autosave.test.tsx`, 3 in `TicketCategoriesPage.test.tsx`, 2 in `TimesheetPage.unsaved.test.tsx`.

- The three tests of point 1 passed at first, because the read was answered in the same moment as the save. With the read held back they failed as they should: the contract was activated.
- Four tests for point 3 and point 5 (term and notice against a late read, the box against a late read, a refused end date) were written after the fix and seen red against the editor from before it.
- One new test was green from the start: an activation that was refused can be tried again.

Two existing tests expected what these points call wrong and were changed: the box that goes off with a refused term (`ContractEditor.autosave.test.tsx`), and the 480 minutes of point 6. `ContractWorkspace.refresh.test.tsx` got one pair of braces, because the read now answers whether it succeeded.

### Checks, all on the final code

| Command (in `apps/web` unless named) | Result |
|---|---|
| `npx vitest run src/components/time src/components/contracts src/components/settings` | 363 files, 6077 tests passed |
| the tests that read source from disk outside the three folders, with `src/locales` and `src/lib/i18n` | 206 files, 4620 tests passed, 1 todo |
| `pnpm pre-pr` (root, with lint and typecheck) | 68 passed, 0 failed, 0 skipped |

Not verified: nothing was looked at in a browser, no Playwright spec was run, and the two new sentences were not read by native speakers in the other seven languages. No reviewer subagent ran in this round.

### To look at in a browser

1. Two contracts of one organization, one active and billed yearly, one draft billed monthly with a line. On the draft choose yearly and press Activate at once, with a slow network: it asks about billing twice.
2. A draft with an end date: tick auto-renew, type `500` as the term and leave the field. The reason stands at the field and the box stays ticked. Look at it at 390 px.
3. Categories: save a new target with a slow network and press Edit on the same category at once. It shows the new target.

### Corrections to the sections above

- "Left": the point about auto-renew and its refused term is closed by point 5.
- "Decisions for the owner": 1 and 3 are decided as recommended; 2 went to another package, and `TicketQuickTimeEntry.tsx` was not touched.
- "For the next waves": a new field of `ContractEditor` also gets its `…Edited` flag set again when its save is refused (the third argument of `savePatch`). A new change on the categories page goes through `change`. `onChanged` of the editor answers whether the contract was read.
- Left as it is: for a contract without a notice the form shows 30 days in the color of an unsaved field until somebody saves it. The 30 days are only a proposal and are not stored.

### Pull request text: sentences to replace

The bullet **Contracts** becomes:

````
- **Contracts:** `/contracts/new` and the editor on `/contracts/[id]` use `UnsavedDraft`, as invoices do. Activate, and Done editing on an active contract, ask as well, and wait for a field that is being saved. Activate reads the contract again when its interval or dates were saved since, so the question about billing twice goes by the saved values, and it is offered once. A field that is changed again during its save is sent again; a refused one stays as typed, also the first term of auto-renew with its box, which shows the reason. Creating a contract and deleting a draft leave without a question.
````

The bullet **Ticket settings** gets this sentence at its end:

````
A saved category is in the list before its form closes, and an older list does not undo a new order.
````

The sentence on the tests and the table under **Testing** become:

````
The tests were written with the code they cover and seen red without it, except for a few that guard what already worked.

| Command (in `apps/web` unless named) | Result |
|---|---|
| `npx vitest run src/components/time src/components/contracts src/components/settings` | 363 files, 6077 tests passed |
| the tests that read source from disk outside these folders, with `src/locales` and `src/lib/i18n` | 206 files, 4620 tests passed, 1 todo |
| `pnpm pre-pr` (root, with lint and typecheck) | 68 passed, 0 failed, 0 skipped |
````

The line "Together 714 of the 3485 test files of `apps/web` ran." goes.

### Release note, corrected

Breeze now asks before typed text is thrown away on the timesheet, on new and existing contracts, and in the ticket forms, categories and canned responses, and a contract field that could not be saved keeps what was typed. SLA targets of a ticket category can be typed as `4h` or `1h 30m`, and deleting an intake form asks first and names the form.

### Closed or open

- Point 1: **closed**
- Point 2: **closed**
- Point 3: **closed**
- Point 4: **closed**
- Point 5: **closed**
- Point 6: **closed**
- Point 7: **closed**
- Point 8: **closed**
