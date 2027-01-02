## Result

Branch `fix/administration-second-step`, from `origin/fix/shared-parts-joined-50`. One commit for each point. No pull request is open.

| Point | State | What |
|---|---|---|
| 1. One view for a missing right | fixed now | The six pages use `PlatformAdminOnly` with their old test ids. Each shows its title. Their own texts are gone from the 8 language files. |
| 2. Trust action page | fixed now | 401 asks to sign in, as before. 403 shows `PlatformAdminOnly`, new test id `trust-action-requires-platform-admin`. |
| 3. Links to the system page | fixed now | Two palette entries, the old address, two tests, `MONITORING.md`. |
| 4. Sign up and passwords | fixed now | Eye and link "Sign in". Shown in a browser, before and after (below). |
| 5. Administrator accounts | fixed now | Field, two variables, heading, cell and import deleted. |
| 6. Words | fixed now | ASN line, "Todo está al día.", the link back in fr-FR, fr-CA, it-IT, tr-TR. |
| 7. Two lists at 1024 px | fixed now, in part other than described | Order of the columns in two monitor lists; narrower error column in Denials. See deviations. |

## Deviations

- **Point 7, file names.** `W/monitors/monitorListColumns.tsx` does not exist. The columns of the network checks are in `W/monitors/networkCheckColumns.tsx`; `MonitorsListPage.tsx` is in `W/monitoring/`. I changed those.
- **Point 7, Denials** is the tab `/ai-risk#denials` (`W/ai-risk/RejectionDenialLog.tsx`). Status and time were already in view there. What lay outside the frame at 1024 px was the last column, the conversation. The error column is now at most 240 px wide below 1280 px (320 px from there on, as before), and its full text is in the `title`.
- **Point 1, keys.** `patchAdvisories.unauthorized` was in `admin.json`, not in `patches.json`. `patches.json` and `settings.json` are unchanged.
- **Point 2, title.** The page had no heading in this state. It uses the title that the browser tab has already (`pages:titles.adminTrustAct`), so there is no new text.
- **Point 6, the second key.** `common.signInLower` is used only by `ResetPasswordForm`, which the reset page and the invitation page show. So it could change. The form writes a text and then the link, so the sentence is split over the two keys.
- **Point 7, people who arranged their columns themselves** keep their own order. Only the default changed.
- **Test halves.** The large web run was split into two halves with 2 workers and 2 of the 4 slots each, so that together they use what one run uses.

## Measured at 1024 and 1280 px

Made-up answers, built web application. "In view" means left of the fixed menu column, or inside the frame where there is none. Numbers are the right edge of the column / the edge of the view, in px; 1 px is rounding.

| List | Window | Before, English | Before, German | After, English | After, German |
|---|---|---|---|---|---|
| Network checks, Status | 1024 | 830 / 537, outside | 881 / 483, outside | 213 / 537 | 237 / 483 |
| Network checks, Last checked | 1024 | 1113 / 537, outside | 1150 / 483, outside | 313 / 537 | 331 / 483 |
| Network checks, Status | 1280 | 830 / 793, outside | 881 / 739, outside | 213 / 793 | 237 / 739 |
| Network checks, Last checked | 1280 | 1113 / 793, outside | 1150 / 739, outside | 313 / 793 | 331 / 739 |
| Monitors, Enabled | 1024 | 693 / 663, outside | 847 / 663, outside | 222 / 663 | 223 / 663 |
| Monitors, Enabled | 1280 | 919 / 919 | 919 / 919 | 347 / 919 | 281 / 919 |
| Denials, conversation | 1024 | 758 / 718, outside | 793 / 718, outside | 719 / 718 | 719 / 718 |
| Denials, conversation | 1280 | 975 / 974 | 975 / 974 | 975 / 974 | 975 / 974 |

What now lies outside instead. Network checks, 1024 px: type (German; in view in English), asset, target, monitor, interval. Network checks, 1280 px: target, monitor, interval. Monitors, 1024 px: owner, and in German the last 18 px of "Deployed to".

## Point 4 in a browser

| | Before | After |
|---|---|---|
| Press on the eye after `secret` is typed | The rule appears, the field loses the focus, and **the press is lost**: the password stays hidden, because the message moves the eye | The password is shown, no rule, the focus stays in the field |
| Eye with Tab and Space | works | works |
| Press on "Sign in" with `nobody` in the email field | The link moves 14 px under the pointer; the page stays | The link does not move; the sign-in page opens |

## Checks

- **Web tests:** 752 of 3733 files: all of `components/{admin,auth,security,monitors,monitoring,ai-risk}`, `lib`, `locales`, and every web test that reads files from disk. 14011 passed, 1 todo, 3 failed. The 3 are in `lib/__tests__/siteLimitPages.test.tsx` ("AI for Office: organizations"). They fail in the same way on the unchanged `fix/shared-parts-joined-50`, so they are not from this work.
- **`npx astro check`:** 7231 files, 0 errors, 0 warnings.
- **`pnpm pre-pr`:** 80 passed, 1 failed: `golangci-lint`, because the machine had no `pcap.h`. With that system package installed, the same lint command alone passes (0 issues). This branch changes no Go file.
- **API tests, contract and integration tests:** not run. No file of the API is changed.
- **Review:** one reviewer read the finished difference (reading only). No defect that blocks. Its two small notes are decisions 2 and 3 below.
- **One test failed once under load** and passed alone: `MFASetupForm.keyboard.test.tsx`, "takes 129870 after 123456 was refused". It passed in the large run too.

## Seen red

Each test was run before the change and failed on the line that it is about.

- Point 1: `PlatformAdminOnly.test.tsx`, six pages (wrong words; two without a title), and the older tests with the new sentence in `ThirdPartyCatalog`, `adminCatalogLists`, `wispAdminList.contract`. `adminQueueStates` held the old Wisp sentence and failed after the change; it has the new one now.
- Point 2: the same table, row of the trust action page (the view was not there).
- Point 3: `systemPageRoutes.test.ts`, `paletteEntries.test.ts`.
- Point 4: `PasswordInput.test.tsx` (the field was left once), `PartnerRegisterForm.test.tsx` (the field lost the focus).
- Point 5: nothing to see red: the code could not be reached.
- Point 6: `TrustQueue.test.tsx` (ASN), `ResetPasswordForm.test.tsx` (four languages), `wrongWords.test.ts` (es-419).
- Point 7: `NetworkMonitorList.baseline.test.tsx`, `MonitorsListPage.test.tsx` (order of the columns). The width in Denials has no test, because the test environment has no layout; the measurement above shows it.

## To look at in a browser

1. As a partner administrator who is no platform administrator, open `/admin/llm-provider-catalog`, `/admin/ai-models`, `/admin/ai-kill-switch`, `/admin/third-party-catalog`, `/admin/wisp`, `/admin/patch-advisories`: title and the same view on each. (Seen with made-up answers, English at 1280 px and German at 360 px.)
2. As the same person, open `/admin/trust/act?token=made-up`: the same view. Signed out: the sign-in page. (The first half seen with made-up answers.)
3. As a platform administrator, press Ctrl+K and type "deprecated", then "server status": the tabs Deprecations and Health open. Also open `/settings/system/deprecations`. (The address was seen; the open tab was not.)
4. On `/register-partner` with registration switched on: the two presses of point 4. (Seen.)
5. On `/reset-password` with a token, in French, Italian and Turkish: the sentence with the link back. (Not seen; covered by a test.)
6. As a platform administrator, `/admin/trust-queue` with a partner without an ASN (data: a partner whose sign-up address has no number): no ASN line. (Not seen; covered by a test.)
7. `/monitoring#results`, `/alerts/monitors`, `/ai-risk#denials` at 1024 px with real names. (Seen with made-up answers.)

## Decisions for the owner

1. **System page, tabs Connections, Deprecations and Health** have a block of their own for a missing right (`…requires-platform-admin`), below the title and the tabs. They were not in the list. Recommendation: leave them, or give `PlatformAdminOnly` a form without a title in a later step.
2. **Turkish link back.** The sentence is the one asked for, but only "sayfasına dön" ("back to the page") is the link, so a list of links in a screen reader does not say which page. Recommendation: make the whole sentence the link, in `ResetPasswordForm.tsx`, for all languages.
3. **First picture of a system tab.** With `#` the server cannot know the tab, so Connections may be drawn for a moment before the tab of the link (read in the code, not seen). All other pages with tabs do the same. Recommendation: accept.

## Lines for files of others

None. Nothing in the documentation under `apps/docs` names the changed texts, addresses or column orders.

## Release note

- Pages of platform administration now show the same message to people who may not open them, and a trust action link no longer asks a signed-in person to sign in.
- On the sign-up page, showing the password and the link "Sign in" work at the first press while a field is being filled in.
- On smaller laptops the lists of network checks and monitors show status, last check and the switch without scrolling sideways.

## Pull request text

**fix(web): one view for a missing right in the administration, and small faults of sign-up and lists**

## Summary

- Every page of the administration listed here shows the shared `PlatformAdminOnly` view on a 403: LLM provider catalog, AI models, AI kill switch, third-party catalog, Wisp, patch advisories. The trust action page does so too; it told a signed-in person to sign in.
- The eye of a password field and the link "Sign in" on the sign-up page no longer take the focus out of a field. Before, the message of the field moved them from under the pointer and the press was lost.
- Network checks show status, last check and response first; monitors show the switch beside the name; the denied AI actions fit their frame at 1024 px.
- Links to the system page use `#deprecations` and `#health`. The trust queue has no ASN line without a number. Corrected words in Spanish, French, Italian and Turkish. A column that no list of administrator accounts filled is gone.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** what a person without the right reads in the administration, the sign-up form, and the default column order of two lists

## Type of Change

- [x] Bug fix

## Testing

- [ ] Existing tests pass: the folders changed and every web test that reads the source, except 3 tests of `siteLimitPages.test.tsx` that fail on the base branch too
- [x] Added new tests
- [x] Manual testing: built web application with made-up answers, English and German, at 360, 1024 and 1280 px

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [x] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] `docs/agents/ui-coherence.md`, section 6: no new page. Shared parts used: `PlatformAdminOnly`, `PageHeader`, `AccessDenied`, `ObjectList`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. New nouns: none.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
