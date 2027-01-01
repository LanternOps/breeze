| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Admin, trust queue | `TrustQueue.tsx` `act()`: two browser prompts before a suspension | fixed | One window for each action: `admin/TrustActionDialog.tsx`. The requests are the same as before. |
| 2 | Admin, third-party package catalog | `ThirdPartyCatalog.tsx` `handleRetest`: the version is asked in a prompt | fixed | `admin/ThirdPartyCatalogTestDialog.tsx`, filled with the last version, with the error of the request in it. |
| 3 | Every page with one of the two text editors | `setLink` in `RichTextEditor.tsx` and `InlineRichTextEditor.tsx`: prompt and alert | fixed | One window for both: `common/useLinkDialog.tsx`. |
| 4 | Guard test | nothing keeps the next browser prompt out | fixed | `no-window-prompt.test.ts` covers `prompt` and `alert`. `confirm` had a guard already (`no-window-confirm.test.ts`); it now gives the reason for its exception `lib/unsavedWork.ts`. |

None was fixed already: all four browser questions were still in `origin/main` when the work began.

# Handoff: the last questions that still open a browser window

- Branch: `fix/last-browser-prompts`, started from `origin/fix/shared-parts-joined` at `111a3d2cfd`. Pushed.
- Pull request: none, as the brief asks. Title and text are below.
- `main` was not merged. Nothing under `apps/api`, `packages/` or `components/shared/**` was changed.

## What was asked for and where it stands

- Start from `fix/shared-parts-joined`, no pull request, `Refs #14905`: done.
- What each action sends, written down as tests that are green on the old code: done, and they stayed green.
- Trust queue, one window for each action: done. It names the partner, says what happens, gives the least length of the reason before typing, and asks for the email on Suspend. Suspend and Restrict start on Cancel. Enter sends nothing. A refusal stands in the window and everything typed stays. The second question for a restricted partner and the kept reason work as before.
- Package catalog, window with the version: done.
- One link window for both editors: done, in all 8 languages.
- Guard: done, with an empty baseline.
- Every window shows its buttons at 390 by 500 px: seen in Chromium for all of them.
- Trust queue texts are English only, as the brief asks. The texts of the catalog and the editors are in all 8 languages.
- Documentation: searched, no change needed. The patch management page says "click the re-test action and enter the version to test", which is still right.
- Playwright specs: none uses a control that changed, so none was adapted. None was run.

## Pull request text

**Title:** `fix(web): the last questions that opened a browser prompt use windows of the app`

````markdown
The trust queue, the package catalog and the two text editors asked with `window.prompt`. They now ask in windows of the app, and a guard test keeps the next browser prompt out.

Refs #14905

## What changes

**Trust queue.** Approve, Restrict and Suspend each have one window. It names the partner, says what the action does, says how long the reason must be and checks it there. Suspend asks for your own account email in the same window. Suspend and Restrict start on Cancel, and Enter in a field sends nothing. A refusal by the server stands in the window and what was typed stays. The requests are unchanged: the same three endpoints with `reason`, `confirmEmail` and `override`. If the server says that a part of a suspension did not finish (subscription, open checkouts, remote sessions), a message names it and stays until it is closed.

**Package catalog.** The re-test action opens a small window with the version, filled with the last one. An error of the request is shown in it.

**Text editors.** Both use one link window: address, Save, Cancel, and Remove link when there is a link. An address that is not http or https is refused beside the field and stays there. The link lands on the text that was marked before, the focus returns to the text, and Escape closes only the link window inside a dialog or drawer. An empty address on an existing link removes it, as before.

**Guard.** `no-window-prompt.test.ts` refuses `prompt` and `alert` in the web source. `no-window-confirm.test.ts` already did so for `confirm`; its one exception, `lib/unsavedWork.ts`, now has its reason beside it.

The texts of the trust queue are English only, like the rest of that page. All other new texts are in the 8 languages.

## Evidence

- Tests of the changed folders, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`, the pages that use the editors, and every web test that reads source files: 478 of 478 files, 8387 tests passed, 1 todo.
- After the last change, which corrected one sentence: `components/admin` and every web test that reads source files, 227 of 227 files, 5017 tests passed, 1 todo.
- `pnpm pre-pr`: 65 passed, 0 failed, 0 skipped. It includes ESLint, `astro check` for the web app and the API typecheck.
- New tests were seen red first. The tests of what each action sends were green on the old code as well.
- Chromium with mocked answers at 390 by 500 px: the buttons of every window are in view, the link lands on the marked word by mouse and by keyboard, focus and selection return, and Escape in a drawer closes only the link window.

Review run: in-session reviewer subagent

## Not verified

- The Playwright specs were not run; none of them uses a changed control.
- The whole web suite and the API suites are left to CI.
- No run against a real API. The browser check used mocked answers.
- Safari and real phones. A phone user agent in Chromium was checked.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXGaVsrKFWJMCtHViUj
````

## Release note

Adding a link in a quote, agreement, template or other rich text field now opens a small window instead of a browser prompt: a wrong address is explained beside the field and is not lost, and an existing link can be changed or removed there. The re-test action of the package catalog asks for the version the same way.

## Decisions for the owner

1. **Addresses without a scheme.** The link window refuses `example.com` and asks for http or https. Variables of contract templates (`{{…}}`) and a stored address that is not changed are still accepted. Should `https://` be added by itself instead?
2. **A link with nothing marked** applies only to the text that is typed next, as before. A field for the text of the link would be new behavior, so it was left out.
3. **Typed address and Escape.** Escape or Cancel closes the link window without a question, because it holds one short field. A click beside it does not close it once something is typed.
4. **"Continue" for a restricted partner.** The first window of Approve says "Continue" there, because one more question follows and nothing is sent yet.
5. **Offline devices of a suspended partner.** The window says that such a device keeps the agent but can no longer connect. Should the uninstall wait for it instead? That would be a change in the API.
6. **Trust queue texts in English only**, as asked.

## Deviations

- There are more commits than one for each finding. The four findings have one each; the fixes after the browser check and the review are separate commits, so that nothing already pushed was rewritten.
- Three files outside the list in the brief were changed: `components/admin/useDialogAction.tsx` (a refusal scrolls itself into view, which every admin window that uses it gets), `docs/agents/ui-coherence.md` and `.github/scripts/unit-always-tests.txt` (both name the new guard).
- The trust queue also shows what a suspension could not finish. The brief did not ask for it; the review found that the answer was shown as a plain success.
- The test halves of the web run ran side by side with two workers each, which is the load of one run.

## To look at in a browser

Use 390 by 500 px and a normal desktop width.

1. **Trust queue**, a partner on probation: open Approve, Restrict and Suspend. Restrict and Suspend start on Cancel. Type a short reason: the button stays off. Press Enter in both fields: nothing is sent. Suspend with a wrong email: the refusal appears in the window and the text stays.
2. **Trust queue**, a restricted partner: Approve, Continue, then the second question. Refuse or cancel and open it again: the reason is still there.
3. **Package catalog**: the re-test action of a package with an earlier version, and of one without.
4. **A quote, a text block**: mark a word, add a link, change it, remove it. Try `mailto:a@example.com`. The block must not save while the window is open, and must save when you leave it afterwards.
5. **A quote, a table cell**: the link goes on the whole text of the cell.
6. **An editor inside a dialog or drawer**: Escape closes only the link window.
7. Repeat step 4 in Safari or on a phone if possible; it was not tested there.

## What the next waves must know

- A new `window.prompt` or `window.alert` in the web source fails `no-window-prompt.test.ts`. Its baseline is empty and can only stay so.
- A new editor gets its link question from `useLinkDialog(editor, { isAllowed, wholeText })`. Put `holdBlur` on the root of the editor and do not take over a new `value` while `open` is true.
- `DialogError` from `admin/useDialogAction.tsx` scrolls itself into view. New admin windows get this for free.
- Nothing was missing in `components/shared/**`. The branch relies on `ConfirmDialog` with `scrollBody`, `startOnCancel` and `confirmDisabled`, so check these after the other worker's change is joined.
- The Spanish and French texts of `errors.queueTest` in `admin.json` read poorly. They are older than this branch and were left.

## Review summary

Review run: in-session reviewer subagent

One round over `git diff origin/fix/shared-parts-joined...HEAD`. Seven findings, all fixed, each with a test that was red first:

| weight | finding | fix |
|---|---|---|
| high | The Suspend text promised an uninstall for devices that are offline | The text says what happens to them |
| high | On browsers that move the focus at once, closing the link window could save the field too early | The focus returns only after the window is gone |
| middle | A pasted address landed behind `https://` | The field starts selected; a doubled scheme is refused |
| middle | A suspension with unfinished parts was shown as a plain success | A message names them and stays |
| low | The row did not change after a partly finished suspension | It changes |
| low | With the cursor right beside a link, the window said "Add a link" but changed that link | It offers the change |
| low | Alt and an arrow in the link window moved the quote block behind it | Keys stay in the window |

The reviewer also suggested mentioning the approval email in the Approve text. That was left out: it is wording only. These fixes had no second review.

## Checks

| check | result |
|---|---|
| Old code: the affected tests before any change | 222 of 222 tests passed |
| Changed folders, shared, lib/__tests__, i18n, locales, editor pages, source-reading tests | 478 of 478 files; 8387 passed, 1 todo |
| The same for `components/admin` and the source-reading tests, after the last change | 227 of 227 files; 5017 passed, 1 todo |
| Web tests that read the source from disk | 202 of 202 files, part of both runs |
| `pnpm pre-pr`, complete, after the last code change | 65 passed, 0 failed, 0 skipped |
| Lint of the changed files, inside `pre-pr` | passed |
| `astro check` of `apps/web`, inside `pre-pr` | passed |
| API typecheck, inside `pre-pr` (the base branch changes the API, this one does not) | passed |
| Chromium, mocked API, before the last wording fix | all checks passed |
| API tests and contract tests | not run: nothing there was changed |

## Seen red

- Finding 1: 54 tests, because the window was missing.
- Finding 2: 13 tests, because the window was missing.
- Finding 3: 44 tests, because the window was missing.
- Finding 4: the guard failed on the old sources and named the 4 files.
- The refusal that scrolls into view: red with the old `useDialogAction.tsx`.
- Review fixes: 23 tests, 18 for the link window and 5 for the trust queue.

## Refused calls

None. Nothing was written to GitHub except the two branches.

## Not verified

- No Playwright spec was run.
- No run against a real API or database; the browser check used mocked answers.
- Safari, Firefox and real phones.
- Screen readers.
- The whole web suite and the API suites: left to CI.
- The translations were not read by native speakers.

## Private note

One private note for the orchestrator. File to look at: `apps/api/src/routes/admin/abuse.ts`.
