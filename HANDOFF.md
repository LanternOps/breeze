| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/account/devices`, `/account/connected-apps` | rule 14, B/S: revoke window by hand, spinner on re-read, no `runAction` | fixed | Shared `RevokeAccessDialog` (names the phone or app, keeps the reason), `ReadRegion`, `runAction` |
| 2 | the same two pages | rule 4, C/S: English words and relative times | fixed | `relativeTime.ts` uses the language of the page |
| 3 | `/account/delete` | rules 4, 13, C/S: header, date | fixed | Also `runAction`, a toast for a cancelled request, and a lost answer |
| 4 | `/account/test-approval` | rule 13, C/S: header, words | fixed | |
| 5 | `/settings/profile` | rules 4, 14, C/S: window by hand, English device names | fixed | Turkish passkey wording corrected too |
| 6 | `/settings/flow-limits`, `/settings/connected-apps` | rule 13, C/S: header | fixed | |
| 7 | `/settings/variables` | rules 2, 13, C/M: links, sorting, pages | fixed | The value column is not sortable (secrets) |
| 8 | `/settings/office-addin-bindings` | rules 2, 13, C/M: user link, sorting, pages | fixed | |
| 9 | connected apps, Wisp memory, known guests | rule 13, C/M: sorting, pages | fixed | A Wisp list cut at 500 is neither sorted nor paged; it already said that it is cut |
| 10 | organization settings, ticket settings, theming | rule 4, C/S: stored codes, English fallback | fixed | Wrong German, French and Turkish status words corrected |
| 11 | `/integrations`, EDR tenant mapping | rule 14, C/S: the browser's own box | fixed | |

# Pull request

PR 15660: https://github.com/LanternOps/breeze/pull/15660, branch `fix/account-pages-and-settings-lists`, base `main`.

About 2,600 changed lines without locale files (1,678 added, 947 removed), so slightly over the 2,500 mark. All findings were already in at that point; nothing was left out for size.

## Needs the API

None.

## Pages to look at in a browser

| Page | State that shows the change |
|---|---|
| `/account/devices` | Two active phones: Revoke, type a reason, press Escape. The reason must survive. Also in German |
| `/account/connected-apps` | One active app: the same |
| `/account/delete` | No request; then a waiting request, and cancel it |
| `/account/test-approval` | A user with and without a registered phone |
| `/settings/profile` | An approver device without a name; revoke it |
| `/settings/flow-limits` | Any; header only |
| `/settings/connected-apps` | More than 10 apps, also at 390 px |
| `/settings/variables` | More than 50 variables: sort, next page, search; delete one that scripts use |
| `/settings/office-addin-bindings` | More than 10 bindings, also at 390 px |
| `/settings/wisp-memory` | More than 10 memories: headers on a wide screen, the sort select below 768 px |
| `/settings/partner#known-guests` | More than 10 guests, also at 390 px |
| organization settings | An organization in trial, in German; ticket settings with priorities |
| `/integrations`, EDR tenants | Change the organization of a tenant that is already mapped |

## Checks

| Check | Result |
|---|---|
| `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, `pageFilterFieldLabels.test.tsx` | 2000 passed, 1 todo |
| `src/components/shared`, `account`, `integrations` | 2603 passed, 1 failed: a race in a test stub. Corrected, account folder rerun green |
| `src/components/settings` | 4658 passed; `KnownGuestsSettings.test.tsx` did not load (mock lacked an export). Corrected, rerun green |
| account folder and `KnownGuestsSettings` after those corrections | 46 passed |
| eslint, `astro check` | clean; 0 errors |
| `pnpm pre-pr`, after the last code change | 60 passed, 0 failed, 0 skipped |
| `origin/main` | merged; nothing newer at the last push |
| Docs search | No text became wrong; no docs changed |

The two large runs were not repeated in full after the last corrections, which touched only tests.

## Seen red

The new tests of each page failed on the old code before the fix: relative times and phones 14, connected apps 6, deletion and test approval 7, approver devices 5, passkey name 1, EDR with tickets and theming 6, settings lists 15, review fixes 6. Not seen red: the organization status label test (written with its fix), the page number clamp, the cut Wisp list and the kept phone reason (they guard behaviour that was already right).

## Review

One in-session reviewer subagent: 3 medium and 7 low findings. The medium ones and most low ones are fixed. Left: when a phone, an account app or an Outlook binding was revoked and the list then cannot be read again, its row stays under the "may be old" notice. The summary is a comment on the PR.

## Refused calls

None.

## Not verified

- Every browser look used stubbed answers, never a real API.
- Wisp memory with rows and flow limits showed their unavailable state in the browser, so they were only seen in tests.
- Approver device questions, EDR mapping, theming and organization settings were not seen in a browser.
- Playwright specs were not run. The test ids of the approver-device and partner-settings specs were kept.
- The whole web suite and the API suites are left to CI. No CI result was read.
- Translations are machine-drafted.

## Decisions for the owner

1. An approver device or passkey registered with an empty name is now stored under the default name in the language of the page, not in English. The finding asked for the words; this follows from it. Say so if the stored name should stay English.
2. Sort and page of the known guests are not in the address: Partner settings reads the whole hash as its tab.
3. The session's default branch name was not used; the branch the brief names was.

## Release note

Account pages and settings lists: revoking a phone or an app keeps the reason you typed, the lists for variables, Outlook add-in bindings, connected apps, Wisp memory and known guests can be sorted and paged, and device names, statuses and dates follow your language.
