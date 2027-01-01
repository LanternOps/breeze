# Handoff: what is typed stays (recipes, a colleague's message, the notes beside Wisp)

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Operator, Library tab (`/operator`) | N1, a filled recipe form goes without a question | fixed | `RecipeLibrary.tsx`, `StartRecipeForm.tsx`, `OperatorWorkspace.tsx`: links, another organization, reload, Back, another recipe and Close ask first. An untouched form asks nothing. |
| 2 | Message history, one message | N2, a refused delivery speaks to the reader | fixed | `EndpointMessageDetailView.tsx`, new key `endpointMessages.history.notPermitted` in 8 locales. The send window keeps its sentence. |
| 3 | Agreements, window "Record signed agreement" | N3, a question about nothing | fixed | `RecordSignedAgreementDialog.tsx` compares the method with the first one. |
| 4 | Wisp pages from 1024 px, concerns in the rail | N4, the outcome of a concern and the note of "not useful" | fixed | `WispConcernsPanel.tsx` with the new `wispConcernDrafts.ts`. `WispCompanionShell.tsx` is unchanged: the rail is still removed, not hidden. |
| 5 | Ticket, the requester's block | N5, Offboard and Onboard follow the role | fixed | In `OffboardPersonLauncher.tsx` and `OnboardPersonLauncher.tsx`, which the ticket mounts. |
| 6 | Contacts card of an organization | N5, Offboard and Onboard follow the role | fixed | The same two components; `settings/ContactsCard.tsx` itself is unchanged. |

No point was fixed already, none was left, none needs the API.

## What was asked for and where it stands

- N1 to N5: done on `fix/windows-and-notes-keep-their-text`, on top of `fix/shared-parts-joined-23` (4324d8bbff), tip `acbb9102d1`, two commits. `origin/main` was not merged.
- Pull request: none, no number and no URL. The brief says that the orchestrator opens it. The text is below.
- Shared parts and API: nothing missing, nothing changed there.

## Deviations

1. **N1, Close in the library.** Close, another recipe and Back all ask through `leaveView` of `useUnsavedForms`, which uses `useDiscardGuard` inside. So Close on the library form now asks about unsaved changes in this section. In a window (ticket, contact) the question is as before.
2. **N4, "the open row".** Kept is which concern has its outcome or note field open. The expanded details of a row are not kept.
3. **N4, a concern that somebody else closed.** Its outcome goes once a read shows that concern as closed. The normal list leaves closed concerns out, so until "Show all" is read or the person signs out the text stays in memory, unseen. The note of "not useful" stays, because it can still be sent for a closed concern.
4. **N4, pressing Resolve or "Not useful" a second time** closes the field and keeps the text. Before, it emptied it.
5. **Files outside "Yours".** The two launchers are in `components/aiOperator/`, not in `tickets/` or `contacts/`: they are the two buttons the brief means.
6. **Added after the review:** a start that is given up while it is on its way no longer takes the person to the task; an action on a concern that is on its way locks its field when the rail comes back; an open form stays if the role is read again meanwhile.

## What to look at in a browser

Nobody has looked at this in a browser.

1. **Operator, Library.** Needs an organization with the Operator on, a startable recipe with a form, and a role that may start it. Start a recipe and type in the form.
   1. Follow a link of the side menu: a question comes. Cancel: page and text stay.
   2. Change the organization: the same.
   3. Press Back: the same, and after Cancel the address still has `#recipe=...`. Discard closes the form.
   4. With a second recipe: press its Start: one question, then the other form.
   5. Press Close: one question.
   6. Repeat with an untouched form: no question.
   7. Start the recipe for real: its task opens without a question.
2. **Message history.** Needs a message with a delivery whose reason is `no_permission`. Its row says "Sending to this device was not permitted." Look at 390 px too: the sentence is in a table cell.
3. **Record signed agreement.** Needs an agreement that can be recorded as signed. Change the method, set it back, close: no question. Leave it changed, close: a question.
4. **Wisp page at 1024 and 1280 px.** Needs an open concern, and one that Wisp has raised with you, so that "Not useful" shows.
   1. Press Resolve, type an outcome, open Help, close Help: field open, text there.
   2. The same with a kept reply, and with the note of "Not useful".
   3. Send it: field and text are gone. Sign out and in: nothing is left.
5. **Ticket requester and contact.** Needs the Operator on and both recipes available. With a role that may start them, Offboard and Onboard are there and open the form. With one that may not, neither button shows.

## What the next waves must know

- `StartRecipeForm` has `onUnsaved` for whatever is around it. With it, the surrounding window or page asks, not the form. Whoever mounts the form in a page must pass it and ask.
- A test that shows Offboard or Onboard needs a signed-in role with `ai_agents:write` and `organizations:write`.
- `useWispConcernDrafts` is a store for the whole page load: tests that mount `WispConcernsPanel` and type must reset it.
- Not in this package, and seen only in the code: `endpointMessages/EarlierChats.tsx` shows the reason of an ended chat through `endpointChat.errors.*`, whose `no_permission` also speaks to the reader ("You do not have permission to chat with this device."). Whether a chat can reach that view with this reason was not checked. If it can, the fix is the one of N2.

## Release note

Text you have typed is no longer lost without a question when you leave a recipe form in the Operator library, and an outcome or note you are writing on a Wisp concern is still there after you open Help or a kept reply. Offboard and Onboard on tickets and contacts now show only for roles that may start them.

## Decisions for the owner

1. **Should the texts on a concern survive a reload?** Now they live in memory only. Recommendation: keep it so; they can be about a customer, and nothing then stays on the device.
2. **Should a start that was given up with Discard, while it was on its way, still open its task?** Now the task starts, a message says so, and the person stays where they went. Recommendation: keep it so.
3. **Is the wording right: "Sending to this device was not permitted."?** Recommendation: yes. It is true for the sender and for a colleague. A native reader has not checked the other seven languages.

## Review

Review run: in-session reviewer subagent. One round, read only, over the whole difference to the base. Five findings, all handled:

| finding | outcome |
|---|---|
| Medium: the late answer of a given-up start cleared the unsaved mark of the next form and left the page | fixed, with a test |
| Low: a request on its way did not hold the field that is drawn again | fixed, with a test |
| Low: a test used a server answer that does not occur | test rewritten |
| Low: no test for a real link, a change of organization, a reload, Back | tests added |
| Low: the library form went when the role was read again | fixed, with a test |

The fixes for these findings were not reviewed a second time.

## Checks

| check | result |
|---|---|
| Web tests: the folders `ai`, `wisp`, `aiOperator`, `endpointMessages`, `agreements`, `tickets`; `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`; the tests of `ContactsCard` and `unsavedForms`; every web test that reads source from disk | 557 of 557 files, 11159 tests passed, 1 todo |
| `pnpm pre-pr`, complete, after the last code change | 69 passed, 0 failed, 0 skipped; with lint and typecheck of web and API |
| `npx astro check` in `apps/web` | 0 errors, 0 warnings, 513 hints in 6990 files |
| Docs search for the controls | nothing renamed, no text is wrong now, docs unchanged |
| Playwright | `operator-recipe-library.spec.ts` uses these controls; no test id changed, so nothing was adapted. Not run |

**Seen red before the fix:** 14 tests (N1: 4, N2: 1, N3: 1, N4: 4, N5: 4), then 4 more for the review findings. Tests that were green at once were checked by taking the code out again: sign-out hook (6 red), change of person (1), outcome of a closed concern (1), answered note (1), drop on dismiss and resolve (3), clearing the mark before the way to the task (1).

**Refused calls:** none.

## Not verified

- No look in a browser, at no width.
- Playwright specs not run.
- The whole web and API suites and the API contract tests were not run; nothing under `apps/api` changed.
- The translations were not read by native speakers.

## Pull request text

Title: `fix(web): what is typed stays in recipe forms and Wisp concerns`

```markdown
## Summary

- **Recipe library:** a filled start form asks before a link, another organization, a reload, Back, Close or another recipe takes it away. An untouched form asks nothing, and a started recipe opens its task without a question.
- **Wisp concerns:** the outcome and the "not useful" note of each concern, and the open field, are kept while the rail makes room for Help or a kept reply. They go when they are sent, when the concern is closed, at sign-out and when another person signs in. They live in memory only.
- **Message history:** a refused delivery reads "Sending to this device was not permitted.", because the reader may not be the sender. The send window keeps its own sentence.
- **Record signed agreement:** a method that is set back to its first value is no unsaved change.
- **Offboard and Onboard** on a ticket's requester and on a contact are offered to roles that may start the recipe, with the same hook as the recipe library.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way (web only, revert the PR)

**Blast radius:** the Operator library, the concerns panel of Wisp, the Offboard and Onboard buttons

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests, seen red before the fix; those that were green at once were checked by removing the code they cover
- Web tests of the changed folders, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales` and every web test that reads source from disk (`npx vitest run <files>` in `apps/web`): 557 of 557 files, 11159 tests passed, 1 todo
- `pnpm pre-pr`: 69 passed, 0 failed, 0 skipped (with lint and typecheck of web and API)
- `npx astro check` in `apps/web`: 0 errors, 0 warnings

**Not verified**

- No look in a browser
- Playwright specs not run; no test id changed
- The whole web and API suites are left to CI
- Translations not read by native speakers

## UI coherence

No new page, table, list, filter, overlay or tab strip. Hand-written tables, overlays, tab strips, search boxes and local formatters added: 0. The questions about unsaved text come from `useUnsavedForms` and `useDiscardGuard`. No new noun in the copy. No setting is added or changed.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MiMHispjxig7ghBvG8
```

## Each point in one word

- N1: **closed**
- N2: **closed**
- N3: **closed**
- N4: **closed**
- N5: **closed**
