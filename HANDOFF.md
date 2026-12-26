# Handoff: the flow editor says when saving an older flow adds a limit

PR: #15322, https://github.com/LanternOps/breeze/pull/15322 (branch `feat/flow-editor-limit-notice`, base `main`, `Refs #13824`). Open, not merged. CI was not watched.

## Premise: holds

- The form compiles every edit of a stored version 1 document to version 2 (`FlowEditorPage.tsx`, `editorState.ts`), and an existing test pins that.
- `EVENT_RUNS_PER_MINUTE` = 60 is counted per flow and organization, for version 2 event triggers only (`quietPeriod.ts`, `eventTrigger.ts`). Run now needs an enabled flow that is version 2, or version 1 with a manual trigger (`runService.ts`, `flowRecordHeader.tsx`).
- Nothing in the editor said so.

## What it does

- One line beside Save, or inside the existing question for a flow still compared with its job. Save is not held and no question was added.
- "Saving updates this older flow. Once it is enabled, events start at most 60 runs a minute for each organization, and Run now becomes available."
- The limit part shows only with an event trigger. The Run now part is left out for a manual flow, which has it already.
- No shared constant is exported to the web, so the editor has one, with a comment naming the server's.
- Docs page `features/flows.mdx`, section Saving: one sentence. `ActionsSection.tsx` and `sections.test.tsx` are untouched.

## Release note line

- The flow editor now says, before the first save of an older (version 1) flow, what that save adds: at most 60 event-started runs a minute for each organization, and Run now. (#15322) Not seen in a browser: the footer line at narrow widths and the line inside the comparison question.

## Checks (after the last code change)

| Check | Result |
| --- | --- |
| Web: `src/components/flows`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` | 144 files, 2567 passed, 1 todo |
| `astro check` | 0 errors, 0 warnings |
| `eslint src` (web) | clean |
| API contract tests (`npx vitest run contract`) | 287 files, 9511 passed, 3 skipped |
| `pnpm pre-pr` | 58 passed, 0 failed, 0 skipped |

Left to CI: whole web and API unit suites, integration, E2E.

## Seen red

- First version of the new test file, before the implementation: 10 of 14 failed because the notice was missing. The other 4 were cases where nothing must show.
- Final file: 16 of 16 fail against the old component. The cases where nothing must show fail there only because the status region is missing.
- Four deliberate breaks failed 1, 1, 2 and 6 tests.
- One of my own expectations was wrong and was changed: an edit typed back does not remove the notice, because Save still stores version 2.
- The i18n key test caught a missing `i18n-dynamic` marker; fixed.

## Review

In-session reviewer subagent, read only. No high-severity findings. Fixed: the notice in the question might not have been read by a screen reader; Italian grammar and unquoted labels in four locales; two missing tests. Not changed: the two items under decisions 3 and 4. The fixes had no second review. Summary posted on the PR, then `@strix-security review`.

## Refused calls

None.

## NOT verified

- Nothing was seen in a browser.
- No real screen reader was tried.
- Translations were not read by native speakers.

## Decisions for the owner

1. The line appears at the first edit, not when the flow opens: an unchanged document is never sent, so until then a save adds nothing. A document typed as version 1 on the Document tab stays version 1 and shows nothing.
2. A manual version 1 flow with no event trigger shows nothing, because Run now is not new to it.
3. A version 2 document typed by hand without `quietPeriodMinutes` gets the 60 minute default. The line does not mention it. Saves from the form keep 0.
4. No test ties the editor's 60 to the server's. Exporting the number from `packages/shared` would; that was outside "web only".

# Round 2

Reviewed head: `bf899cbc86`. New head of the PR branch: `ffb02f38ac`. `origin/main` had not moved, so there was no merge. All three points held in the code.

| Point | What changed | Red first |
| --- | --- | --- |
| 1. Flow moved back to its Job | `FlowEditorPage.tsx`: nothing is said when `flow.convertedFrom.state` is `reverted`. A second test pins that a `switched` flow still shows the line. | Yes: the line was there. The `switched` test passed from the start. |
| 2. Flicker on the Document tab | `FlowEditorPage.tsx`: the line is worked out from the last document that parsed. It goes when a parsed document adds nothing, and broken JSON after that does not bring it back. | Yes: the text node was gone while the JSON was broken. |
| 3. Tests | Save and enable asserts that version 2 was sent; a version 1 webhook flow shows Run now without the limit; a second edit must keep the same text node. | No, these pin behaviour that was right already. Sending version 1 on purpose failed the first; replacing the text node on every edit failed the third. The webhook case was not broken on purpose. |

Checks after the last code change:

| Check | Result |
| --- | --- |
| `FlowEditorPage.firstSaveNotice.test.tsx` | 20 passed |
| Web: the same four paths as before | 144 files, 2571 passed, 1 todo |
| `astro check` | 0 errors, 0 warnings |
| `eslint src` (web) | clean |
| API contract tests | 287 files, 9511 passed, 3 skipped |
| `pnpm pre-pr` | 58 passed, 0 failed, 0 skipped |

A round 2 comment and a new `@strix-security review` comment are on the PR. The PR description still has the round 1 counts: editing it cancels a CI run in progress. No calls were refused.

Not verified: a browser, a real screen reader, CI on the new head. No second reviewer read the round 2 change.

For the owner: the sentence in `features/flows.mdx` does not name the exception for a flow moved back to its Job. It was not in the points, so it is unchanged.
