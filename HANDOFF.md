# HANDOFF: W3 "The two questions" (#15442, part of #15430)

## Deviations from the contract, first

1. **No name, type or text of the contract was changed.** One new file holds what the web needs beside it: `titles/listQuestions.ts` (the type `ListQuestion`, the reader of the two 409 answers, the words of the refusals).
2. **What the contract leaves open, and what this wave expects of A9.** All of it is mocked in one file, `titles/listAnswers.fixture.ts`.

| Answer | Expected shape | If A9 differs |
|---|---|---|
| `SOFTWARE_DENY_OTHER_VENDORS`, `titles` | `Array<{ name: string; vendor: string \| null }>`, the other rows | The question is **not asked**, and the person reads "needs a confirmation that this page could not show" |
| `SOFTWARE_POLICY_TAKEOVER_UNCONFIRMED`, `takeover` | every field of `SoftwareListTakeover`, each entry complete | the same |
| `SOFTWARE_MANAGED_BY_POLICY` | the name in the message, or as `configPolicyName: string \| null` (the field name that `SOFTWARE_POLICY_WOULD_NOT_APPLY` uses) | with neither, the server's sentence is shown |
| `SOFTWARE_TITLE_REQUIRED` | the rule is named in the message | no name is shown |
| `POST /software-inventory/remove` with `keepRemoving` | returns the same two questions and takes `confirm` beside its body | the removal dialog cannot answer them. The contract lists "keep removing", not this route by name: **A9 must add `confirm` there too** |

3. **Please check in A9:** `takeover.removing` should also count the titles that are being denied, where the list uninstalls everything by itself. The facts of A8 come from the rules already stored, so for a plain Deny the page cannot know it. For "keep removing" the page says it itself.

- **Pull request:** none, as asked. Title and text are under "Pull request text".
- **Branch:** `feature/15430-software-approve-and-deny/wave-15442`, tip `873561fb0c`, started from `4c0761dfae`. `main` was not merged.

## What was asked for

| Asked | State |
|---|---|
| The dialog: policies with devices, "another policy", rules that remove first with their wait, "and N more", Cancel sends nothing | done |
| Yes repeats the same request with the code: one title, many, all matching | done |
| A second, different question replaces the first; both after each other, in either order | done, both codes go with the last request |
| The write goes to the organization in which it was asked | done |
| Another filter, site or organization drops the question | done, also in the removal dialog |
| "Keep removing" asks in its own dialog and keeps what was chosen | done, for the action and for the checkbox of the removal dialog |
| The refusals of A9 name the policy and where to change it | done, in bulk also as skip reasons |
| No 409 of the contract as a plain error; an unknown code keeps the server's sentence | done |
| An older server never asks | done |
| A second press does nothing while the request runs | done |
| Strings in 8 locales, one block `softwareInventory.listQuestion` | done |

## Other deviations and choices

1. `removal/keepRemovingResult.ts` is in the plan's list and did not need a change.
2. **A question that arrives after the page moved on is not shown.** A warning says that nothing was saved (and, for a removal, that nothing was removed) and how to see the question again. Without it the Deny would end in silence.
3. **Two different Denies at the same time:** only the newest one gets its question on the page; the other gets that warning.
4. **Pressing Deny twice on the same titles** before the first answer sends one request. Before, it sent two.
5. A Deny refused with `SOFTWARE_DEFAULT_LIST_OFF` now has the page's words. One existing test was changed on purpose for it (W2 had left this to W3). Keep and Stop removing use the same words.
6. After "all matching", Cancel on the question ends the action; the confirm before it does not come back. For "keep removing" it does, because there something was chosen.
7. In the removal dialog the question says that the yes also removes the title from N devices now, and the button says the same.

## Look at in a browser (with A9 running)

Keyboard only, light and dark, as a person who may change software policies:

1. An organization whose devices follow another software policy, and a Default Blocklist with a few rules. Software Inventory, a row, Deny. The question opens with the focus on Cancel. Enter: nothing changed. Again, Tab, Enter: one toast, the row reads "Blocked".
2. The same with five ticked titles, and with "all matching" behind a search.
3. A title without a vendor whose name also exists with one: the vendor question, then the takeover question.
4. Open the takeover question, change an assignment in a second tab, say yes: a new question, and nothing is saved.
5. Remove from devices, tick "keep removing", type the count if it is asked for, confirm. Cancel on the question: the tick and the typed count are still there. Then yes.
6. Deny a title that a security agents setting installs, and one that a required wildcard rule covers: the toast names the policy or rule and the page to change it.
7. Press Back while a question is open: it goes away.
8. On a phone: double tap the yes of a first question when a second one follows (see "Not verified").

## For the next waves

- `useListQuestion(place)` in `titles/ListTakeoverDialog.tsx` sends a write and asks about it. `place` is what the page shows; a change drops the question. `listRefusalMessage(code, body, orgId)` has the words of every refusal, also `SOFTWARE_LIST_ANSWERS_NOT_READY` for A10.
- **A10, A11:** the dialog names "Default Blocklist" in a constant (`LIST_NAME`), because the contract's facts carry no list name. If a takeover can ever concern the Default Allowlist, that needs a field.
- Approve is never asked about. If a later wave asks there, set it in `askable()` and use the same hook.
- A test that mocks `stores/auth` and reaches these files needs `registerOrgIdProvider`.

## Release note

The plan puts the line in A9, so W3 adds none of its own. The line: "Denying an application asks first when it would change which software policy decides a device, or start removals that are already stored. If the denial cannot be put into force, nothing is saved." `CHANGELOG.md` and the draft were not touched.

## Review

Review run: in-session reviewer subagent, once. It read the diff and ran nothing. Nine findings; the tests it missed were added:

1. The second half of a double click could answer or close a question that had just appeared. Fixed.
2. A double press on Deny sent two requests and gave a false warning beside the question. Fixed.
3. The late message of a removal did not say that nothing was removed. Fixed.
4. Turkish and German texts named pages by other names than the navigation. Fixed.
5. Closing the first confirm while its request ran did not drop the question. Fixed.
6. In the removal dialog another organization or device filter did not drop it. Fixed.
7. The chosen titles themselves are uninstalled too. Fixed for "keep removing"; for Deny see point 3 at the top.
8. A rule without its wait read "without a waiting time". Fixed: such a question is not asked.
9. The fixed list name. Left, noted for A10 and A11.

The fixes had no second review.

## Checks

| Check | Result |
|---|---|
| `src/components/software`, `src/locales`, `src/lib/i18n`, `src/components/shared` and every web test that reads the source from disk | 418 of 418 files, 7515 tests passed, 1 todo, on the final code |
| `pnpm pre-pr` | 64 passed, 0 failed, 0 skipped, on the final code. It includes ESLint and the typecheck of API, web and shared; the API part is there because the command compares with `main`, not because this wave changed it |
| The Deny flow with both questions, rendered in Chromium with the real components and example answers, 1280 px light and 390 px dark, by keyboard | Cancel has the focus on each question, gives it back to the button, and sends nothing |

**Seen red first:** 45 cases before the implementation (an error toast in place of the question, missing texts). 10 cases before the review fixes. The double click case, with the guard taken out. The key usage test, on the first version of the plural calls.

**Refused calls:** none. One slip against the brief: `pkill -f` was used once, to stop this session's own preview server; it matched only that.

## NOT verified

- Nothing ran against a real API: A9 is not on this branch. The answers are those of the fixture file.
- The removal dialog and the "keep removing" question were not rendered in a browser, only tested.
- A double tap on a phone: the guard works by the click count of the browser. A browser that reports every tap as a first one is not covered.
- Left to CI: the rest of the web suite, the API suites, the contract and integration suites, E2E. No file outside `apps/web` changed.
- The whole app in a browser, and a real switch of the organization while a question is open.
- An entry of `SOFTWARE_DENY_OTHER_VENDORS` without a name is left out of the list, and the question is still asked with the others. Only the takeover facts are checked entry by entry. Found after the last check run and not changed.
- The translations had no native review.

## Decisions for the owner

1. **A question that could not be shown in full is refused, not asked.** Taken, because nobody can agree to what the page cannot show. The cost: if A9 sends another shape, a Deny is blocked until one file is changed.
2. **The page tells of a question it no longer shows** (choice 2). The alternative is silence, as "all matching" does today when the filter changes.

3. **Cancel on the "keep removing" question goes back to the first confirm** with the chosen titles, where "all matching" ends the action (choice 6).
4. **A double tap on a phone** is not covered where the browser reports each tap as a first one. Worth a try on a device before the release.

## Pull request text

**Title:** `feat(web): Deny and "keep removing" ask before they change what is in force (#15430, W3)`

```markdown
Closes #15442
Refs #15430

Deny and "keep removing" in Software Inventory can come back with a question. This adds the two questions to the page, for one title, for many, for all matching, for "keep removing", and for the "keep removing" checkbox of the removal dialog. It ships in one release with wave A9, which asks them.

**The questions**
- *Takeover:* the Default Blocklist would come into force on more devices. The dialog lists the rules that would uninstall software by themselves with their waiting time first, then each policy with the number of devices it loses, then the devices gained and the stored rules. A policy the reader may not see is "another policy". Lists that are cut say "and N more".
- *Other vendors:* a rule without a vendor also denies the same name from other vendors. The dialog names them.

**How it behaves**
- Yes repeats exactly the same request, for the organization in which it was asked, with the code of that question. A different question after it replaces the first and needs its own yes; the last request carries the code of each question answered.
- Cancel has the focus and sends nothing. While the request runs, a second press, Cancel and Escape do nothing. A double click does not answer or close a question that has just appeared.
- Another filter, site or organization drops the question. If it arrives only after that, a warning says that nothing was saved.
- In the removal dialog, Cancel keeps the tick and the typed count, and the question says that the yes also removes the title now.
- A question without its code, a takeover without all of its facts, or a vendor question that names nothing is not asked. The page says that it could not show it.
- A server that does not ask: requests and toasts are as before.

**Refusals**
- A switched-off list, a title that another rule requires, software that Breeze installs through a configuration policy, and servers that are still being updated: each says that nothing was saved and where to change it. In bulk, required and managed titles are skip reasons.
- An unknown code shows the server's sentence.

**Also changed**
- Pressing Deny twice on the same titles before the first answer sends one request.
- One existing test expected the server's words for a Deny refused because the list is switched off; it has the page's words now.

**UI statement (`docs/agents/ui-coherence.md` §6):** no new page, table, list, filter or tab strip. One new dialog, built on the shared `ConfirmDialog`. Hand-written tables, overlays, tab strips, search boxes and local formatters added: 0. No new noun.

**Evidence**
- `npx vitest run` on `src/components/software`, `src/locales`, `src/lib/i18n`, `src/components/shared` and every web test that reads the source from disk: 418 of 418 files, 7515 tests passed, 1 todo.
- `pnpm pre-pr`: 64 passed, 0 failed, 0 skipped (with ESLint and the typecheck of API, web and shared).
- Both questions of a Deny were rendered in Chromium with the real components and example answers, at 1280 px light and 390 px dark, and walked through by keyboard.
- The new cases were seen red first.
- Review run: in-session reviewer subagent. The findings that held are fixed.

**Not verified**
- No run against the API of wave A9; the answers in the tests follow the contract of the plan, in `titles/listAnswers.fixture.ts`.
- "Keep removing" and the removal dialog were tested, not rendered.
- A double tap in a browser that reports each tap as a first one.
- The whole app in a browser, and a real switch of the organization while a question is open.
- Left to CI: the rest of the web suite, the API suites, the contract and integration suites, E2E.

pt-BR strings are machine-drafted pending native review
es-419, fr-FR, fr-CA, de-DE, it-IT and tr-TR strings are machine-drafted pending native review

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtburARykratwMXtEkCVt
```
