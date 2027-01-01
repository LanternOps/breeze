# Handoff: platform administration pages say what failed

Branch `fix/admin-pages-say-what-failed`, from `origin/fix/shared-parts-joined-25`. No pull request was opened.

| Point | State | What |
|---|---|---|
| V1 Sending domains: a refusal stays in the window | fixed now | Suspend and Force release keep their window open with the reason, whatever the refusal (409, 404, 500, no answer, missing second factor). The button works again, and the row behind the window is read anew. Only 401, and a 403 that does not ask for a second factor, still end the page. |
| V2 `useDialogAction` gives back the server's code | fixed now | A failure is `{ ok: false, status, code?, body? }`, and the hook also returns `errorCode` for `DialogError`. |
| V3 `TrustActionPage` | fixed now | All text in 8 languages, with the trust queue's own words. `partial_suspend` is shown as done, with a warning about what is not finished and a link to the trust queue. The source of a sign-up comes from one shared function. What the page sends, its token and when a link is no longer good are unchanged. |
| V4 Button to sign in again | fixed now, in the files that are mine | The app's own way does ask for the factor again: `/login` shows its form to a person who is still signed in, the password is followed by the enrolled factor, and then `next` is opened. In the windows of Sending domains, and in the toast of Unsuspend. |
| V4 in the trust queue | left: `TrustQueue.tsx` is not in "Yours" | The shared parts are ready. Exact lines are below. |

## Deviations

1. After a 5xx or no answer, the window says that there was no clear answer and that the action may have happened, instead of "Unable to suspend". The trust mail page does the same.
2. The sign-in button is not shown for an account without a password: its provider would sign it in as before and the factor would be missing again.
3. The sign-in button is not on the trust mail page, because its address holds the token and would become part of the sign-in address. It is not on the first read of Sending domains either: the server asks for the factor only for the actions.
4. The trust mail page now says what happens for Approve too, not only for Suspend.
5. After success on the trust mail page, the focus goes to the heading that says the outcome. There is no toast beside it, unless the person has left the page.
6. The server gives one answer for a wrong code, too many tries and a link that is no longer good. The page names all three, and does not guess.
7. `not_found` on Sending domains has its own words in 8 languages.

## Checks

On the final commit:

| Check | Result |
|---|---|
| Web tests: `src/components/admin`, `src/locales`, `src/lib/i18n`, and the 216 test files that read the source from disk | 261 of the 3535 web test files ran: 261 passed (5912 tests passed, 1 todo) |
| `npx astro check` in `apps/web` | 7001 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 71 passed, 0 failed, 0 skipped |

No API route or service was changed, so no API, contract or integration test was due. Nothing was looked at in a browser. One reviewer subagent, one round: 9 findings. Fixed: the words for too many tries, an invented field in a fixture, the unclear outcome on Sending domains, the button for accounts without a password, a toast button that could not be read, messages after the page is gone, an outcome announced twice, and Turkish wording. Left, because the files are not mine: the button in the trust queue, and the two API lines below.

## Seen red

- Before the change, 38 tests in 5 files failed: missing words, windows that closed, no button, missing functions.
- Some of the `TrustActionPage` tests were red then only because the test id `trust-action-confirm` did not exist. So the finished code was broken on purpose, one thing at a time:

| Broken on purpose | Tests red (of 94 in 3 files) |
|---|---|
| no handling of `partial_suspend` | 2 |
| no guard against a second submit | 1 |
| no "unclear" state | 1 |
| Sending domains closes its window on refusals, as before | 5 |

## To look at in a browser

Every step needs a platform administrator. Use test addresses under `example.com`.

1. **Sending domains, Suspend refused.** One domain. Open Suspend, release the domain in a second tab, then confirm in the first. The window stays, says that the domain is no longer here, and the button works again. (Suspending a domain that is suspended already is no refusal: the server accepts it.)
2. **Sending domains, Force release refused.** The same with Force release in both tabs.
3. **No answer.** One domain. Open Suspend, set the browser offline, confirm. The window says that there was no clear answer.
4. **Second factor, window.** An administrator with a password and an enrolled factor, in a session that was signed in without it. Suspend a domain: the message has "Sign in again". Press it: the sign-in page asks for password and factor, then opens Sending domains again.
5. **Second factor, Unsuspend.** The same session and a suspended domain. The toast has the button, readable in the light and the dark theme, and leads the same way.
6. **Account without a password.** The same as 4, with an administrator who signs in through a provider. The message has no button.
7. **Trust mail page, Approve and Suspend.** One unused link of each kind, for a partner with a device and a sending domain. Look at it in German and in Turkish, and at 360 px width: no English words, nothing cut off.
8. **Trust mail page, wrong code.** An unused link. Enter a wrong code: the reason stands under the field, the code is selected, and typing replaces it.
9. **Trust mail page, not finished everywhere.** An unused Suspend link, with the answer of `POST /admin/trust/act` replaced by a 500 with `{"error":"partial_suspend","status":"suspended"}`. The page says that the partner is suspended, with the warning and the link to the queue.
10. **Screen reader and keyboard.** Steps 1, 8 and 9 with the keyboard alone: each message is read once, and the focus is never lost.

## Decisions for the owner

1. **Signing in again from a window of the trust queue loses the typed reason.** Options: put the button in and accept it; ask first; or keep the reason over the sign-in. **Recommended:** put the button in, with a line that says the reason must be typed again. Keeping the reason would write words about a partner into the browser's storage.
2. **The trust mail page shows what Approve does.** **Recommended:** keep it. The queue says the same in its window.

## Lines for files of others

`apps/web/src/components/admin/TrustQueue.tsx`

- `const { busy, error: questionError, errorCode: questionCode, run, clearError } = useDialogAction();`
- In `attempt`, its own `catch` can go:
  ```ts
  const result = await run(fallback, (options) => request(inWindow(options)));
  if (result.ok) setQuestion(null);
  else if (endsAdminPage(result.status, result.code)) endPage();
  ```
- `<DialogError message={questionError} code={questionCode} />`, and `errorCode={questionCode}` on `<TrustActionDialog>`.
- Remove the local `SuspendLeftovers` and `leftoversText`, and import `suspendLeftoversText` and `type SuspendLeftovers` from `./serverCodeLabels`. In `sayLeftovers`: `suspendLeftoversText(t, row.name, answer as SuspendLeftovers | null)`.
- The errors of the first read and of Load more have no place for the button: `ErrorState` takes only a message and Retry. It needs a slot for a second action first.

`apps/web/src/components/admin/TrustActionDialog.tsx`

- In the props: `errorCode?: string;`, and take `errorCode` in the function's parameters.
- `<DialogError message={error} code={errorCode} />`

`apps/web/src/components/shared/Toast.tsx`

- The action button is `text-primary` also on the red error toast, where it is hard to read. In `actionButton`: `` className={`shrink-0 rounded px-2 py-1 text-xs font-medium transition-colors ${isError ? 'text-destructive-foreground underline hover:bg-destructive-foreground/10' : 'text-primary hover:bg-muted'}`} ``

`apps/api/src/routes/admin/abuse.ts`

- The body of `partial_suspend` leaves out `remoteSessionTeardownFailures`, which the 200 body has. Both pages already show it as soon as it is sent.

`apps/api/src/routes/auth/cfAccessRedirectLogin.ts`

- `loginErrorRedirect` drops `next`. With Cloudflare Access on and its second factor not trusted, the person signs in again but does not come back to the page. It should carry the checked `next` on.

Documentation: a search of `apps/docs` found no page that describes these two screens, so there are no lines for it.

one private note for the orchestrator: `apps/web/src/stores/auth.ts`

## Release note

Platform administration: when suspending or releasing a sending domain is refused, the window now stays open and says why. If a second factor is missing, a button leads to the sign-in page and back. The page behind the trust links in administrator mails is now translated into all languages, and says when a suspension was not finished everywhere.

## Pull request text

**Title:** fix(web): a refused administration step stays in its window and says what to do

**Body:**

Refs #14905

A platform administrator whose action was refused often lost the window, or got a message without a next step.

- **Sending domains:** Suspend and Force release keep their window, with the reason in it, and can be sent again. When no clear answer came, the window says that the action may have happened.
- **Second factor:** where the server asks for one, a "Sign in again" button leads to the sign-in page and back. Accounts without a password do not get it, because signing in again would not add the factor.
- **Trust mail page:** translated into all 8 languages with the words of the trust queue. A suspension that was not finished everywhere is shown as done, with what is left to do. What the page sends and how its token works are unchanged.
- **Shared parts:** `useDialogAction` gives back the server's code and body, and `serverCodeLabels` holds one function each for the source of a sign-up and for what a suspension left behind.

**Tests:** new tests for `useDialogAction`, and more for both pages and the labels. Breaking the finished code on purpose in four places turned tests red each time.

**Risk:** web only. No API change, no migration.
