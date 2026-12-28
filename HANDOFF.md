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

# Round 2

Every point held. EDR = `components/integrations/EdrTenantMapping`, lists = `components/settings/settingsListPages.test.tsx`.

| # | point | result | where | test |
|---|---|---|---|---|
| 1 | EDR question names the wrong organization | fixed; a server condition is under "Needs the API" | `EdrTenantMapping.tsx`: `handleMap` reads the mapping again before the request, `askAnew` asks again. Also when the list showed no organization, and for the Apply button | `EdrTenantMapping.test.tsx`, "when another person moved the tenant meanwhile" (8 tests) |
| 2 | a deletion that cannot be cancelled any more | fixed within the visit; after opening the page anew it needs the API | `AccountDeletionPage.tsx`: `approved`, `statusInRefusal` | `AccountDeletionPage.test.tsx`: approved, cancelled by somebody else, unknown conflict, lost answer |
| 3 | revoked rows stay | fixed | new `settings/useTakenOut.ts`, used by `MobileDevicesPage`, `MyConnectedAppsPage`, `OfficeAddinBindingsPage` | "takes a revoked phone/app out at once" (late, not at all); lists: "a revoked binding leaves the list before it is paged" |
| 4 | a choice made during a re-read is lost | fixed | `MyConnectedAppsPage.tsx`, `ConnectionToolListMode` | "keeps a choice made while the saved one is read again", "a saved choice can be changed back" |
| 5 | "There are none" after the first add | fixed | `KnownGuestsSettings.tsx` `unlessEmpty`, `ApproverDevicesSection.tsx` `unlessNoneActive` | lists: "does not say that there are no known guests"; `ApproverDevicesSection.test.tsx`: "does not say that there is none" |
| 6 | page numbers and scope in the address | fixed | `useSortedPages.ts` corrects the address; `TenantVariablesPage.tsx` keeps `scope` | lists: "the address of the variables" (5 tests) |
| 7 | test approval says more than is known | fixed, 8 locales | `TestApprovalPage.tsx`, `account.approval.*` | `TestApprovalPage.test.tsx`, first three tests |
| - | the value of a secret is in no address, sort or message | held already; the test is new | none | lists: "never holds the search text or the value of a secret" |

The merges of `main` had no conflicts, also not in `pageFilterFieldLabels.test.tsx` or the baselines.

# Pull request

PR 15660: https://github.com/LanternOps/breeze/pull/15660, branch `fix/account-pages-and-settings-lists`, base `main`.

About 3,260 changed lines without locale files (2,277 added, 979 removed), over the 2,500 mark. Round 2 added about 630, mostly tests.

## Needs the API

1. `PUT /edr/tenants/:id/mapping`: accept the organization the person saw and refuse when the tenant is in another one. The page reads the mapping again just before the request; a change in the moment between the two can only be caught by the server.
2. `GET /auth/account-deletion-request` answers with waiting requests only. It should also answer an approved one, so that the page shows it when it is opened anew. A machine-readable status in the 409 of the cancellation would replace reading it from the text.
3. `POST /auth/me/test-approval` could say apart: no phone registered, and notifications switched off.

## Pages to look at in a browser

Round 2 first: `/integrations` (move a mapped tenant in a second session while the question is open), `/account/delete` (approve as an administrator, then cancel), `/account/test-approval` (notifications switched off on the phone), `/settings/variables#scope=partner`.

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

## Checks (round 2, final commit)

| Check | Result |
|---|---|
| `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, `pageFilterFieldLabels.test.tsx`, `components/account`, `components/integrations` | 3093 passed, 1 todo |
| `components/settings` | 4682 passed |
| `pnpm pre-pr` | 60 passed, 0 failed, 0 skipped |
| `astro check` | 0 errors |
| `src/components/shared` | round 1 only: green; nothing there was changed since |
| `origin/main` | merged; nothing newer after the last push |

## Seen red

Round 2: 24 tests for the points and 8 for the review failed on the code before the fix. Not seen red, because they guard what was right already: the secret value, an unknown scope, a page kept while the list is read, the revoked phone shown as revoked after the read, the form after somebody else cancelled.

Round 1: relative times and phones 14, connected apps 6, deletion and test approval 7, approver devices 5, passkey name 1, EDR with tickets and theming 6, settings lists 15, review fixes 6.

## Review

Round 2: one in-session reviewer subagent, 2 medium and 4 low findings. All are fixed but one: an approved deletion after the page is opened anew, which needs the API. Round 1: 3 medium and 7 low findings; the row that stayed after a revoke, left then, is point 3 above. Both summaries are comments on the PR.

## Refused calls

None.

## Not verified

- Nothing of round 2 was seen in a browser.
- Every browser look used stubbed answers, never a real API.
- Wisp memory with rows and flow limits showed their unavailable state in the browser, so they were only seen in tests.
- Approver device questions, EDR mapping, theming and organization settings were not seen in a browser.
- Playwright specs were not run. The test ids of the approver-device and partner-settings specs were kept.
- The whole web suite and the API suites are left to CI. No CI result was read.
- Translations are machine-drafted.

## Decisions for the owner

1. An approver device or passkey registered with an empty name is now stored under the default name in the language of the page, not in English. The finding asked for the words; this follows from it. Say so if the stored name should stay English.
2. Sort and page of the known guests are not in the address: Partner settings reads the whole hash as its tab.
3. After a cancelled deletion whose answer was lost, the request stays with the error, and pressing Cancel again shows the true state. Before, the page read the status, where "none waiting" can also mean approved.
4. On the test approval page the description no longer names 60 seconds; the time comes from the server's answer.
5. Seen, not changed: the sentence before the date of a deletion request reads "by" as a person in French, Italian and Turkish (`account.deletion.processedByPrefix`).
6. The session's default branch name was not used; the branch the brief names was.

## Release note

Account pages and settings lists: revoking a phone or an app keeps the reason you typed, the lists for variables, Outlook add-in bindings, connected apps, Wisp memory and known guests can be sorted and paged, and device names, statuses and dates follow your language.
