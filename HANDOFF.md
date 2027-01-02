# Forms of the integrations and pages of the administration

Branch `fix/provider-forms-and-administration`, from `origin/fix/shared-parts-joined-54`. No pull request is open.

| Point | Result |
|---|---|
| 1. Backup providers: Cancel leaves the password behind | fixed now |
| 2. Secrets invite a saved password | fixed now: the five places named, and Stripe (`autoComplete="off"` there, which browsers ignore on a password field) |
| 3. Google and Microsoft 365: text typed while a save runs | fixed now |
| 4. EDR: a second press on "Add connection" | fixed now |
| 5. Accounting: typed text is thrown away | fixed now, on **Refresh**. **Refresh settings** was no fault: see Deviations |
| 6. Patch advisories: 401 reads as a missing right | fixed now |
| 7. Partner registration: a press on the terms is lost | seen in a browser first, then fixed now |
| 8. Trust action page has no title when signed out | fixed now |
| 9. Reset password: the link is half a sentence | fixed now |

No point was fixed already, and none was left out.

## Deviations

1. **Point 5 names the wrong button.** "Refresh settings" updates two values on the panel and takes no form away. A test shows that the text stays after it; that test was green before any change. The button beside it, **Refresh**, reads the whole status again. The panel is gone meanwhile, and the typed text with it. So Refresh asks, and so does Retry in the notice after a refresh that failed. Refresh settings still works at once: a question there would announce a loss that does not happen.
2. **Point 5, the words.** It is the same window as on leaving a section. Its sentence says "Switching will discard them", which is untrue here. `useUnsavedForms` takes an optional `message`, and the panel passes the new key `integrations:accountingConnection.refreshDiscards` (8 languages).
3. **Points 1 and 4, while a save runs.** Cancel and "Add connection" are disabled for that time, as Cancel on the backup connection card already is. Otherwise the late answer empties what was typed after a new start.
4. **Point 7** also covers the words beside the box. In the browser they were lost the same way.
5. **Point 9** needed no new words. `common.backToSignIn` has the whole sentence in all 8 languages and is used on the sibling pages. `common.signInLower` and `resetPassword.form.backTo` are gone.

6. **Eleven commits, not nine.** One for each point, and two from the review (the words in deviation 2, and EDR in deviation 3).

## Checks

- **Web tests:** 730 of 3,772 files ran: every test in `components/integrations`, `components/admin`, `components/auth`, `components/settings`, `lib/api`, `lib/i18n` and `locales`, and every web test that reads the source from disk. 729 files passed (14,700 tests, 4 skipped, 1 to do). One file failed: `components/backup/backupTexts.test.tsx`, "keeps every tab in the strip and brings the one a link opens into view". **It fails the same way on `origin/fix/shared-parts-joined-54`** without this branch, so that state brings the failure with it.
- **`astro check`** in `apps/web`: passed, as the web type check of `pnpm pre-pr`.
- **`pnpm pre-pr`:** 79 of 80 checks passed. The Go linter failed because the machine had no `pcap.h`. With the header installed, the same lint command alone passed (0 issues). `pre-pr` was not run as a whole again. This branch changes no file in `agent/`.
- **API tests, contract tests and integration tests:** not run. The branch changes no route, no service and no migration.

Reviewer: one subagent, one round, by reading. It found no blocking bug. Two of its three notes are fixed (deviation 2, and deviation 3 for EDR). The third is under "Lines for files of others".

## Seen red

Each of these failed before its change, for the reason in the point:

- Point 1: closed with Cancel and with "Add connection" (2 tests); the form stays during a save (1).
- Point 2: SentinelOne, Huntress, Pax8, Microsoft 365, Stripe (5).
- Point 3: typed during the save, typed during the read after it, and a read that fails and is asked for again, for both cards (6).
- Point 4: the second press (1); the form stays during a save (1).
- Point 5: Refresh (1) and Retry (1).
- Point 6: the status on the error (2) and the page (1).
- Point 7: the box, its words and both links (4). In the browser as well: see below.
- Point 8: the title (1).
- Point 9: the whole sentence, in 8 languages (8).

Green from the start, as guards only: "with nothing typed Refresh reads at once", "Refresh settings takes nothing away", "the box is still ticked with the mouse and with the keyboard", "with nothing typed meanwhile the form is as the server has it".

## Measured in a browser

Chromium, development server, made-up answers of the API, English and German, at 360, 768, 1024 and 1280 px.

- **Point 7.** Before: in all 32 cases (box, words, two links) the target moved 28 px between press and release, the box stayed empty and no link opened. After: it moved 0 px, the box was ticked and the link opened, in all 32.
- **Point 1.** Closed with "Add connection" while the password was visible and opened again: the password is empty and hidden.
- **Point 4.** After the second press the typed name is still there, and the focus is on the provider list.
- **Point 5.** Refresh with typed text opens the window (278 px wide at 360, 398 px on wider screens). Escape keeps the text and puts the focus back on Refresh. Discard reads the status again. The browser's own question does not appear as well.
- **Points 6 and 8.** With a 401 both pages show one title and "Sign in as a platform admin".
- **Point 9.** The link is one line: 95 px wide in English and 147 px in German, and centred.
- At no width was one of these pages wider than the window.
- In German, the trust action page was read before the language had been applied, so the browser check saw its title in English. The German words are in the catalogue ("Partner-Vertrauensaktion") and are step 6 below.

## To look at in a browser

Against a real server. Use test data only.

1. **Saved password.** A browser profile with a saved sign-in for this Breeze address. Open Integrations and the cards of Microsoft 365 (direct connection), SentinelOne, Huntress, Pax8 and Stripe. No secret is filled in, and leaving the page asks nothing. Only a real profile can show this.
2. **Google Workspace and Microsoft 365.** An organization with a stored connection, and a slow network in the developer tools. Press "Update connection" and change the second field while it runs. Your text stays and the other fields show what the server has.
3. **Accounting.** A partner with a connected QuickBooks account and automatic payments switched on. Type into the fee field and press Refresh: it asks. Cancel keeps the text. "Refresh settings" does not ask, and the text stays.
4. **Partner registration in Safari and Firefox**, with registration open. Leave a wrong confirmation in the last field, then press the box and each link with the mouse. Only Chromium was tried here.
5. **Patch advisories and a trust action link** with a session that has ended: the page has its title and "Sign in as a platform admin" until the sign-in page opens.
6. **The trust action page in German**, signed out: the title reads "Partner-Vertrauensaktion".

## Decisions for the owner

1. **Backup providers: should "Add connection" throw typed text away?** It does now, as point 1 says. On the EDR page the same button keeps the text (point 4). **Recommendation:** let the backup page do what the EDR page does, and leave emptying to Cancel. It is a change of about three lines.

## Lines for files of others

1. `apps/web/src/components/shared/states/StateRegion.tsx`, `movedOn`: when Retry opens a question first, the focus in that window counts as "moved on". After Discard the focus is then on the page body instead of in the region. Suggested:
   ```ts
   const movedOn = (event: Event) => {
     const to = event.target as Node;
     if (event.type === 'focusin' && isWindowAround(to, region)) follow();
     // A question that Retry asked first: the focus comes back from it.
     else if (to instanceof Element && to.closest('[role="dialog"][aria-modal="true"]')) return;
     else if (!region.contains(to)) stop();
   };
   ```
   This was not tried. The plain Refresh button also leaves the focus on the page body, before and after this branch.
2. `apps/docs/src/content/docs/features/accounting-integrations.mdx`, about line 369. Replace the line on **Refresh** with:
   ```
   - **Refresh** re-checks the current connection status. If something you entered on the panel is not saved, it asks before discarding it.
   ```
3. `apps/web/src/components/integrations/unifi/**` has five password fields with `autoComplete="off"` (`ConnectionChooser.tsx` about 86, `TelemetryCollectorsCard.tsx` about 195, `ApiKeysCard.tsx` about 241 and 344, `ControllersCard.tsx` about 206). For the same result as in point 2: `autoComplete="new-password"`.

## Release note

- Integration forms keep what you type: while a Google Workspace or Microsoft 365 connection is being saved, and when "Add connection" is pressed a second time on the EDR page. Refresh on the accounting page asks before it discards unsaved entries.
- Cancelling a new backup provider connection clears the password that was typed.
- Browsers no longer fill a saved password into the secrets of integrations.
- When a session has ended, Patch advisories asks you to sign in instead of saying that access is denied.
- On partner registration, the terms box and its links react to the first click.

## Pull request text

**fix(web): integration forms keep typed text, and administration pages say when a session ended**

Refs #14905

**Integrations**

- Backup providers: Cancel and "Add connection" empty the form and hide its password again when they close it.
- The secrets of Microsoft 365, SentinelOne, Huntress, Pax8 and Stripe carry `autoComplete="new-password"`, so browsers no longer fill in a saved password.
- Google Workspace and Microsoft 365: the read after a save fills only the fields that are still as they were sent.
- EDR: a second press on "Add connection" keeps a typed form and moves the focus to its first field.
- Backup and EDR: a new connection stays open while it is being saved.
- Accounting: Refresh, and Retry after a failed refresh, ask before they discard unsaved entries. `useUnsavedForms` takes an optional `message` for that.

**Administration and sign-in pages**

- Patch advisories keeps the status of a refused read: 401 asks the person to sign in, 403 says that access is denied.
- The trust action page shows its title when the person is signed out.
- Partner registration: a press on the terms box, its words or its links is no longer lost when a field's message moves the page.
- Reset password: the link back is one whole sentence. Two half-sentence keys are removed.

One new key, `integrations:accountingConnection.refreshDiscards`, in all 8 languages. No migration, no API change, and nothing about who may do what.

**Tests:** new tests for each point, seen failing first. 730 web test files ran and 729 passed; `backupTexts.test.tsx` fails the same way without this change.
