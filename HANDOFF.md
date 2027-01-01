# Handoff: trust queue and sending domains, second factor and words

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | /admin/trust-queue | T15, a missing second factor keeps the page | fixed | Approve, Restrict, Suspend, the override, Restore, the first read and "Load more" |
| 2 | /admin/sending-domains | T15, a missing second factor keeps the page | fixed | Suspend and Force release say it in the window; Unsuspend has no window and says it in a toast; the first read and "Load more" say it in place |
| 3 | /admin/trust-queue | English words in `TrustActionDialog.tsx` | fixed | 8 languages, buttons reuse `admin.trustQueue.actions.*` |
| 4 | /admin/trust-queue | English words in `TrustClassifierBanner.tsx` | fixed | numbers through `formatNumber`; `blockerLabel` and its table removed |
| 5 | /admin/trust-queue | Codes the server sends shown as codes | fixed | shared `codeLabel`; an unknown code is shown as it is |
| 6 | /admin/sending-domains | Codes the server sends shown as codes | fixed | the same function, through `domainStateLabel` |

Nothing was "fixed already": both pages had the finding on the base branch, and `main` holds older versions of the same files.

Work branch: `fix/trust-queue-second-factor-and-words`, on `fix/shared-parts-joined-17`. PR number and URL: none, on purpose (the brief). `origin/main` is not merged.

## What was asked and where it stands

- A 403 that asks for the second factor leaves the page and says in the open window what is missing: done on both pages, for `MFA_REQUIRED` and `MFA_STEP_UP_REQUIRED`.
- Only a 403 without such a code ends the page: done, one rule (`components/admin/secondFactorNeeded.ts`) for every action and read of both pages.
- The same on "Load more": done. The loaded rows stay and the words stand there with Retry.
- The test that held the other behaviour is changed: done.
- Dialog and classifier banner in every language: done. `signupSourceLabel` stays, `TrustActionPage.tsx` uses it. The exports of `TrustActionDialog.tsx` are unchanged.
- One shared function for server codes: done (`components/admin/serverCodeLabels.ts`).
- Coverage counts up only for words that are the same: done, reasons in the comments. `admin.json`: pt-BR 32 to 35, es-419 33 to 35, de-DE 50 to 53, it-IT 55 to 57, tr-TR 24 to 26. These are strings made only of placeholders and punctuation, and "{{entries}} ASNs" in German and Portuguese.

## Deviations

1. New files in `components/admin`, beside the ones named as mine: `secondFactorNeeded.ts`, `serverCodeLabels.ts`, `serverCodeLabels.test.ts`, `adminSecondFactor.test.tsx`. Also changed: the tests `adminWindows.test.tsx` and `sendingDomainsList.contract.test.tsx`.
2. The sentence is a general form of the one in `PatchAdvisoriesAdmin`, because that one speaks of advisories: "This requires a session signed in with two-factor authentication. Sign in again with your second factor."
3. Another 403 on the override or on Restore also ends the page, by the same rule as the other actions. A toast says why.
4. If the page ends while a refusal stands in a sending-domain window, a toast repeats that refusal, so that it is not lost unread.
5. Automatic trust reasons (the known `auto:` ones) are translated too. Reasons a person typed stay as typed.
6. The sending-domain windows scroll when they are higher than the screen, and open on Cancel.
7. The plan of a partner is shown as the server sends it.
8. The Status column of the sending domains still sorts by the server's code, not by the translated word.
9. A change of the language while the sending domains are open reads the list again.

## Review

Review run: in-session reviewer subagent (it read the code and ran nothing).

- Fixed: the sending-domain windows opened on the text and not on Cancel.
- Fixed: a refusal in the window could vanish when the page ended.
- Fixed: wording in Turkish (why the email is asked for), Brazilian Portuguese (hosting entries) and Canadian French (space before ";").
- Left: when the quiet read after an action is refused, the page shows the general "may be out of date" notice with Retry and not the special sentence. That notice is in the shared list parts.

## Checks

| check | result |
|---|---|
| Web tests: `components/admin`, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`, and every web test that reads the source from disk (206 files match) | 395 of 395 files, 7626 tests passed, 1 todo |
| `components/admin` + `keyUsage` + `translationCoverage`, again on the last commit | 35 of 35 files, 718 tests passed |
| eslint on `components/admin` and `lib/i18n` | clean (`pre-pr` also passed its web lint) |
| `astro check` | 6923 files, 0 errors, 0 warnings, 513 hints |
| `pnpm pre-pr`, on the last commit | 68 passed, 0 failed, 0 skipped |
| Docs search for these controls | no page names them, nothing changed |
| Playwright specs for these controls | none exist, so none adapted and none run |
| API checks | not needed, nothing changed there |

The full 395-file run was made one commit before the tip. The only later change is the return type of a helper in `adminSecondFactor.test.tsx`, which is in the 35 files that ran again.

Seen red:

- `adminSecondFactor.test.tsx` before the change: 21 failed, 1 passed (no message in the window, the page replaced, English text). `serverCodeLabels.test.ts` was written after its function and was not seen red.
- The three tests for the review findings: red before their fix, green after (Cancel has the focus, twice; the toast).
- On the way, repaired: `keyUsage` (a missing namespace), `translationCoverage` (the counts above), `astro check` (the type of a test helper).

Refused calls: none.

## NOT verified

- No browser look at all. That includes the layout at 390, 1024 and 1280 px, which no test measures.
- No run against a real server: the refusals in the tests are mocked answers.
- The translations were not read by native speakers.
- The complete web suite is left to CI.

## What to look at in a browser

"Without the factor" means a platform admin whose session was signed in without the second factor.

1. /admin/trust-queue, without the factor, one partner in the queue: Suspend, type a reason and the email, confirm. The window stays open, says the sentence, and keeps the typed text. The queue stays behind it.
2. The same with Approve and Restrict.
3. A partner whose approval has open blockers: Approve, then confirm the override. The sentence stands in the second window.
4. A restricted or suspended partner: Restore. The sentence stands in its window.
5. /admin/sending-domains, without the factor, one verified domain: Suspend and Force release. The window opens on Cancel, says the sentence after confirming, and the list stays.
6. A suspended domain: Unsuspend. A toast says the sentence and the list stays.
7. Both pages as a person who is not a platform admin: the page says that it needs a platform admin.
8. Both pages with the factor: each action works, says so, and the row changes.
9. /admin/trust-queue in German and in Turkish: the classifier banner (loaded, and not loaded), all action windows, the evidence of a partner with a sending domain and with an automatic trust reason.
10. /admin/sending-domains in German, one domain each that is verified, pending, failed and suspended by the platform: the Status column has words.
11. All windows at 390 px, in German: nothing pushes sideways, the buttons stay reachable.

## For the next waves

- `TrustActionPage.tsx` (not mine) can show states with `codeLabel` and `domainStateLabel` from `./serverCodeLabels`. Its source label needs a shared version of `ipSourceLabel` in `TrustQueueList.tsx`; then `signupSourceLabel` can go.
- A new status or reason on the server needs its word under `admin.trustQueue.*` or `admin.sendingDomainsAdmin.{statuses,statusReasons}`. Until then the code is shown.
- Lines I would add in files that are not mine:
  - `useDialogAction`: return the code with the refusal, `{ ok: false, status, code }`. `TrustQueue` catches it by itself today.
  - The shared `LoadError` / `readBody`: carry the `code` of the answer, so that the "may be out of date" notice can use the sentence too.

## Decisions for the owner

1. **Other failures on the sending domains** (for example 409 or 500) close the window and show a toast. Recommendation: keep them in the window too, in a later package, like the trust queue does.
2. **A way to sign in again from the message.** The sentence says what to do but has no button. Recommendation: one shared "Sign in again" link for all admin pages, not one per page.
3. **The plan name** in the trust queue stays as sent. Recommendation: leave it, plan names are product names.

## Release note

On the partner trust queue and the sending domains page, an action that needs two-factor sign-in now says so in its window and keeps the page and what you typed. The action windows, the classifier banner and the states on these pages now appear in your language.

## Pull request text

fix(web): name a missing second factor on the trust queue and sending domains, and translate their words

```
## Summary

On the partner trust queue and the sending domains page, an action that needs the second factor says so where the person is.

**Second factor**
- A 403 with `MFA_REQUIRED` or `MFA_STEP_UP_REQUIRED` keeps the page. The open window says what is missing and keeps the typed text. Unsuspend has no window and says it in a toast.
- "Load more" keeps the loaded rows and says the same with Retry.
- A 403 without such a code ends the page, for every action, and a toast says why.
- The sending domain windows open on Cancel and scroll when they are higher than the screen.

**Words**
- The trust action window and the classifier banner are translated in all 8 locales, with numbers and dates in the person's format.
- States and reasons that the server sends as codes go through one function, `codeLabel`, on both pages. An unknown code is shown as it is.
- Removed: `blockerLabel` and its table, which had no user.
- The counts in `translationCoverage.test.ts` go up only for strings made of placeholders and for "ASNs"; the reasons stand beside them.

This adds no setting, table or route. Web only.

## Linked Issues

Refs #14905

It covers the finding about the second factor on these two pages and the words of the trust queue; the issue has more points.

## Merge Danger

**Door:** two-way

**Blast radius:** two platform admin pages

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests
- [ ] Manual testing: none

**Evidence**
- Web tests of `components/admin`, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales` and every test that reads the source from disk: 395 of 395 files, 7626 tests passed.
- `npx vitest run src/components/admin src/lib/i18n/keyUsage.test.ts src/lib/i18n/translationCoverage.test.ts` on the last commit: 35 files, 718 tests passed.
- `npx astro check`: 0 errors. `pnpm pre-pr`: 68 passed, 0 failed, 0 skipped.
- The new second-factor tests were seen red first (21 of 22).

**Left to CI:** the complete web suite, and the API, agent and integration suites (nothing changed there).

**Not verified**
- No look in a browser, so the layout at 390, 1024 and 1280 px is not checked.
- No run against a real server; the refusals in the tests are mocked.
- The translations were not read by native speakers.
- No Playwright spec uses these controls; none was run.

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] UI coherence: two admin list pages, page type unchanged. They use `ObjectList`, `ConfirmDialog`, `StateRegion`, `ErrorState` and the admin `DialogError`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MmMyDkkGiVTx2Pyt7W
```

## Each point

- T15, a missing second factor: **closed**
- English words on the trust queue (action window, classifier banner): **closed**
- Server codes as words on both pages: **closed**
