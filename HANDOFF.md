# Handoff: wave 5 of #15666, the editor opens filled in (#15671)

- PR: #15767, https://github.com/LanternOps/breeze/pull/15767 (ready, open, not merged)
- Branch: `feature/15666-schedule-script-from-run-dialog/wave-15671`, tip `2ee89c3271a34b20169f762852e8f4f4c31447ba` (round 1: `a9f7effcc7`)
- Contract of wave 1 (names, types, texts): no change needed.
- Comes after #15719, #15725, #15644 and #15648. The branch contains them and `origin/main`. No merge had a conflict.

## Round 2

Tip `2ee89c3271a34b20169f762852e8f4f4c31447ba`, one push. No name in `lib/flowPrefill.ts` or `useNewRecordOrg` changed. `FlowFormView`'s `onListsFailedChange` keeps its first argument and gained a second one.

| Point | What I did | Red first |
|---|---|---|
| 1. Owner | When the partner may not be chosen, the page asks which organization the flow is for, in both editors. None is taken, and what belongs to the partner is cleared by the same function as in any change of owner. If the right comes back, the person still chooses. While the right is not known, the choice and the devices stay, also in the entry, and Save waits. | `FlowEditorPage.orgSwitch.test.tsx`: all 4 tests under "a flow for all organizations, and the right to make one". `FlowEditorPage.prefill.test.tsx`: "a right that is lost while the page is open asks…", "opened by a person who is known not to have that right…", "while the right is not known nothing is dropped…" |
| 2. Person | The signed-in person is compared in every phase. A late answer changes neither the address nor opens the dialog, and the stored flow is not read for someone else. If the address is already the stored flow's, that flow is read afresh for the new person. | "another person signs in while the stored flow is read…" (2 cases), "another person signs in while the create runs…", "another person at the address of the stored flow…" |
| 3. Step link and Back | The link in the list of problems keeps the other keys. So does the step button in the list of steps, which had the same fault. An entry is read again, with its age, each time its key comes back. | "a link to a step keeps the choice…", "a step chosen in the list of steps…", "Back to the choice shows it with its changes…", and in `FlowIssuesPanel.test.tsx` "keeps the other keys…" |
| 4. Lists | Scripts count when a step runs one, channels when a step notifies, the target as before. This is read from the document, so a step typed in the Document tab counts too. The notice with Retry follows it, and so does the line above the triggers. | "channels that may not be read do not hold a flow that notifies nobody" |
| 5. Document that is not whole | The step list takes only objects with a `tool`. A field of a type that the list cannot print is left out there. The text stays as typed. | "a document that is not whole does not break the page…" |
| Focus | `preventScroll`, then `block: 'nearest'`. In a window of 950 px the notice and the time are both in view. | "the focus scrolls no further than the time needs…" |

**To know:**

- "All devices" stays when the page asks for the organization, as in any change of owner today. Nothing is sent before an organization is chosen.
- One existing test changed: "does not save while a list cannot be read for it" in `FlowEditorPage.orgSwitch.test.tsx` now adds a notice to its flow, because of point 4.
- `FlowEditorPage.tsx` is new on the allowlist of `no-direct-scroll-into-view.test.ts`, because of the `block: 'nearest'` you asked for.
- New file `components/flows/stepHash.ts`. Changed outside the plan's list, because of the points: `FlowIssuesPanel.tsx`, `FlowStepList.tsx`, `FlowFormView.tsx`.
- Not seen red: the two `stepsToShow` cases in `editorState.test.ts`, and two tests that pin behaviour that stays ("they hold one that does…", "scripts that cannot be read hold…").
- One private note for the orchestrator. File to look at: `apps/web/src/components/flows/editor/useFlowPrefillEntry.ts`.

**Checks:** the three web commands below gave 1488, 869 (1 todo) and 745 passed. `pnpm pre-pr`: exit code 1, 62 passed and 1 failed. Web, shared and docs typechecks, web lint and script contracts passed. The API typecheck ran out of memory again, so its result is unknown. Browser, Chromium with the API mocked: the 11 steps of round 1 and 5 new ones ok. No second review was run.

**Merges:** `origin/main` twice (8 commits, no conflict, no flow page or editor file). The four branches had not moved. `pre-pr` and the browser walk ran before these merges, the three web commands between them. On the tip: the web typecheck (0 errors), `src/lib/__tests__` with `src/lib/i18n` (1243 passed, 1 todo) and `src/components/flows/editor` (363 passed).

**The strix comment** was posted again after the push. The added footer is there again.

Everything below is round 1. Its decisions are answered: 1 stays, with the scrolling above; 2 and 3 stay as they are.

## Decisions for the owner

1. **Focus on the time.** On a window of normal height this scrolls the notice and the owner out of view. Kept, because the plan asks for it. The other way: focus without scrolling, or put the notice next to the time.
2. **Leaving during a create.** The page asks first. Whoever leaves all the same, or reloads, finds the choice still there and could save it a second time. A full fix needs a "being saved" mark in the stored entry, which is wave 1's contract.
3. **A malformed key** (`from=@` followed by something that is not 32 hex characters) opens the blank editor without a message. Only a well-formed key that is not there gives the message.

## For wave 9

- `prefill.from` holds no `from=@…` key, so "Back to the page you came from" leads to the page without its ticks. Left so, as the brief says: wave 9 decides.

## What the plan asked for

| Step | State |
|---|---|
| 1. `flowValuesFromPrefill`, `editorFromText` | done |
| 2. Outer part reads the key after mount, waits for the person and the zone, then mounts the editor once | done, in `useFlowPrefillEntry.ts` |
| 3. `useNewRecordOrg(ownOrgOnly, initialOrgId?)` | done |
| 4. Unsaved compared with what was opened | done |
| 5. Each change written to the entry | done |
| 6. Tabs keep the rest of the address | done |
| 7. Notice and the link back | done |
| 8. Focus on the time once | done |
| 9. Entry deleted after a successful create | done, for **Save** and **Save and enable** |
| Flow list: an unknown start no longer shows its raw word | done |

The three faults to rule out each have a test, and each test fails when the fault is put back:

- the header's organization replaces the owner of the choice
- the effect that empties the devices runs after the fill
- another person's draft, or an older entry, is shown

## Deviations

- One file more than the plan lists: `components/flows/editor/useFlowPrefillEntry.ts`. It keeps the reading of the entry out of the 900-line page file.
- After **Save** of a filled-in flow the new address replaces the old one, so Back does not lead to a used choice.
- Changing the organization in the header keeps the address of the choice.
- Going to the address of another choice in the same tab asks first when there are edits, and is refused while a create runs.
- Without the right to save, the notice leaves out the lines about saving, approval and moved devices.
- The zone of a site that could not be read is not stored, so a reload asks again.
- A parameter name that was typed but refused does not survive a reload.

## Checks, on the tip above

| Check | Result |
|---|---|
| `vitest run src/components/flows src/hooks/useNewRecordOrg src/lib/flowPrefill src/lib/usePageHistory src/lib/i18n` | 75 files, 1466 passed |
| `vitest run src/lib/__tests__` | 869 passed, 1 todo |
| `vitest run src/components/auditBaselines src/components/snmp src/components/automations src/components/shared/NewRecordOrgField` | 745 passed |
| `pnpm pre-pr` | **exit code 1**: 62 passed, 1 failed. Passed: web, shared and docs typechecks, web lint, all script contracts. The API typecheck ran out of memory and was killed, so it did not pass and its result is unknown |
| Browser walk, Chromium, API mocked | 11 of 11 steps ok |

An earlier `pre-pr` run (files changed under it) and one that was cut off do not count and were replaced by the run above.

**Seen red:** 43 failed and 28 passed over 4 files before the code was there, because the feature was missing. After the review, 6 of the added tests failed before their fixes. **Not seen red:** the new cases in `editorState.test.ts`.

**Mutations:** 7 faults put in, all caught (11, 15, 2, 1, 1, 1 and 2 tests failed), all taken out again.

## Review

Review run: in-session reviewer subagent. Five findings, all fixed: a second create from one choice, the hash link rule, a choice lost while loading, unsaved state after a change of owner, a failed zone read stored for good. Details are in the PR comment.

One private note for the orchestrator. File to look at: `apps/web/src/components/flows/editor/FlowEditorPage.tsx`.

## Look at in a browser

Use the snippet in the PR to put a choice into the storage, with a header organization that differs from the owner.

1. Open the printed address. Owner, script, devices, name and time zone are set, and the focus is on the time.
2. Reload: no question. Change the name and reload: one question, and the change is kept.
3. Switch to Document and back, then use Back and Forward.
4. Follow the link back, then press Back in the browser.
5. **Save and enable**: one draft, the address is `/flows/<id>/edit`, and approval in advance is not ticked.
6. Open the first address again: blank editor with "no longer here".
7. Repeat step 1 in the dark theme and in a narrow window. Judge decision 1 here.

## Not verified

- **The API typecheck** (see above). This wave changes no API file; the branches brought in change `packages/shared`, which the API uses. CI decides.
- CI on the PR: it was still queued when this was written
- A real API or a full stack, also for the enable step
- A screen reader, and browsers other than Chromium
- The code editor of the Document tab in the browser walk (its assets are not served by `astro dev`)
- The whole web suite, and all API, shared, integration and end-to-end suites: left to CI. The API contract tests were not run, as this wave changes nothing they read.

## Refused calls

None was refused. Two writes came out differently from what was sent, because a footer is added to GitHub writes on the way:

- **The strix comment** is not only `@strix-security review`: a "Generated by Claude Code" footer follows it. If the review did not start, post that line again by hand.
- **The PR body** ends with that footer in place of the `🤖 Generated with [Claude Code](https://claude.com/claude-code)` line that was sent.

## Release note

None yet (nothing leads there).
