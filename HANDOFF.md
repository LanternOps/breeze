# Handoff: admin pages on the shared parts

Branch `fix/admin-pages-shared-parts`, tip `72433dce25`, `origin/main` merged in (nothing newer at the last check).

| # | page | finding | result | note |
|---|---|---|---|---|
| 1a | AI provider catalog | `window.confirm` in `LlmProviderCatalog.tsx`, delist | fixed | The old text was wrong about what happens; see "Decisions for the owner" |
| 1b | Package catalog | `window.confirm` in `ThirdPartyCatalog.tsx`, delete | fixed | Now also says that it worked |
| 1c | Trust queue | `window.confirm` in `TrustQueue.tsx`, approve with an override | fixed | Shows the typed reason; a no keeps it for the next try |
| 1d | Trust queue | `window.confirm` in `TrustQueue.tsx`, restore | fixed | |
| 2a | Deletion request | hand-drawn window, `AccountDeletionRequestDetail.tsx` | fixed | New `AccountDeletionDecisionDialog.tsx` |
| 2b | AI kill switch | hand-drawn window, `AiKillSwitch.tsx` | fixed | `ReasonDialog.tsx` |
| 2c | AI provider catalog | two hand-drawn windows, `LlmProviderCatalog.tsx` | fixed | New revision, run verification |
| 2d | Connected apps | two hand-drawn windows, `OrgConnectedAppsPage.tsx` | fixed | Also: after an org switch nothing of the former one stays |
| 2e | Package catalog editor | hand-drawn window, `ThirdPartyCatalogEditor.tsx` | fixed | Labels now belong to their fields |
| 2f | Trusted devices | hand-drawn window, `UserDevicesPage.tsx` | fixed | |
| 3 | Package catalog | search box of its own, `ThirdPartyCatalog.tsx` | fixed | `FilterBar`; `#q=` and `#filters=` in the address |
| 4 | Deletion request | record layout of its own, `AccountDeletionRequestDetail.tsx` | fixed | `RecordPage` |
| 5 | System | hand-drawn tab strip, `system/SystemPage.tsx` | fixed | `OverflowTabs`, same `?tab=` |
| 6 | Quarantined devices | old table behind `useDeviceListPreview`, `QuarantinedDevices.tsx` (asked for during the work) | fixed | `QuarantinedDevicesTable.tsx`, the unreachable branches, and its texts in 8 languages removed |

None was fixed already, none was left, none needs the API.

## Release note

The platform admin pages ask their questions in Breeze's own windows, which name what is affected and keep what you typed when something fails. The third-party package catalog keeps its search in the address, and a deletion request opens on the same record layout as other records.

## Decisions for the owner

1. **Delist text.** The old question said partners who already use the provider keep working. The code and the user docs say their AI pauses until they choose another endpoint. I changed the question to say so, in 8 languages. Please confirm the wording.
2. **Deletion request buttons.** Approve is the button in front and Reject is under More. They stood side by side before. Approve is no longer red on the page; it is red in the window.
3. **A deletion request whose user is gone.** Its buttons did nothing when clicked. They are now disabled and say why.
4. **403 on an override or restore.** The window stays open with the server's message. Before, the whole page turned into "not authorized".
5. **Trust queue prompts.** The reason and the account email are still asked with `window.prompt`, and so is the version for a smoke test. They were not in the findings, and the order had to stay. A later wave could replace them.

## Pull request text

Title:

```
fix(web): platform admin pages use the shared windows, questions, search and record layout
```

Body:

````markdown
## What changes

The platform and org admin pages use the shared windows, questions, search, tabs and record layout.

- **Questions.** Delisting an AI provider, deleting a package catalog entry, approving a partner with an override and restoring a partner no longer open a browser window. Each is a `ConfirmDialog` that names the record, says what happens, starts on Cancel, keeps the record it was opened for, and stays open with the error when the request fails.
- **Windows.** The windows of the deletion request, AI kill switch, AI provider catalog, connected apps, package catalog editor and trusted devices are the shared `Dialog`/`ConfirmDialog`. Escape closes them, focus goes in and comes back, they do not close while their request runs, and a window with typed text asks before it is lost.
- **Package catalog.** The search and "Breeze-tested only" are the shared `FilterBar` and stand in the address, so a reload, Back and a copied link show the same entries. Saving and deleting now say that they worked.
- **Deletion request.** It is a `RecordPage`: the user's name and the status in the header, Approve in front, Reject under More.
- **System page.** The tabs are `OverflowTabs`; `?tab=` is unchanged.
- **Delist text.** The old question said partners who already use a provider keep working. Their AI pauses until they choose another endpoint (`llmConfigResolver.ts`, and the user docs say so), and the question now says that, in all 8 languages.
- **Quarantined devices.** The page always showed the shared device list; the old table behind a switch that always said yes is gone, with its texts and tests. What only its tests checked is now checked on the list.
- Row actions of the three admin tables stay visible at 390 px.

No request changes: address, method, headers, body, and the order of reason, typed word and second sign-in. `adminActionRequests.test.tsx` was written against the old pages first and passes on both.

## Shared parts (docs/agents/ui-coherence.md, section 6)

- Page types: record (deletion request), list (package catalog), settings-like admin pages (the others).
- Shared parts used: `RecordPage`, `RecordFacts`, `FilterBar`, `useListFilterHash`, `OverflowTabs`, `Dialog`, `ConfirmDialog`, `useDiscardGuard`, `useFocusAfterAction`, `usePageHistory`.
- Hand-written parts: 12 baseline lines removed, 0 added. The admin folder has no line left in the five baselines.

## Evidence

- Seen red first: the five guards after removing the lines (5 failed), 72 window tests on the old pages, 9 further tests before the review fixes.
- Admin, shared, guards, i18n, locales and every web test that reads source from disk: 368 of 368 files passed; 6,854 tests passed, 0 failed, 1 todo.
- `pnpm pre-pr`: 61 passed, 0 failed, 0 skipped (includes `astro check`).
- `eslint src`: clean.
- Looked at in Chromium with a mocked API at 390, 1024 and 1280 px: nothing scrolls the page sideways, and focus is inside each window. Not repeated for the quarantined devices page.

## Not verified

- Nothing was run against a real API or database.
- Playwright specs were not run; the test ids that `third_party_catalog.spec.ts` uses are kept.
- Left to CI: the rest of the web suite, and the API, agent and integration suites (no API change).

Refs #14920, #14905

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01Pmtbuu7vWG1b9zchz1JCq1
````

## Pull request

None opened, as asked. The orchestrator opens it.

## Look at in a browser

| page | state | steps that show the change |
|---|---|---|
| `/admin/llm-provider-catalog` | a listed provider | Delist; then Add revision, type, Escape: it asks first |
| `/admin/third-party-catalog` | some entries | Search, tick "Breeze-tested only", reload; Delete; Edit, type, Escape |
| `/admin/trust-queue` | a restricted partner; one with Restore | Approve, give a reason; Restore |
| `/admin/account-deletion-requests/<id>` | a pending request | Approve; More, Reject |
| `/admin/ai-kill-switch` | any | Press the switch, type a reason, Escape. Confirming stops AI for everyone: use a test server |
| `/admin/connected-apps` | an app in use | Block org-wide; switch organization while the window is open |
| `/admin/users/<id>/devices` | a paired phone | Block this device |
| `/admin/quarantined` | a quarantined device | The page looks as before: list, Refresh, Approve, Deny |
| `/admin/system` | any | Change tabs, also at 390 px and with the arrow keys |

## What was asked for, and where it stands

- Five findings on shared parts: done.
- Requests unchanged, written down first: done, `adminActionRequests.test.tsx` (22 tests, green on the old pages and on the new).
- Baseline lines out first, guards seen red: done, 12 lines removed, none added.
- New texts in 8 languages, unused ones removed: done, except TrustQueue (below).
- Docs: searched for the renamed controls; nothing needed changing.
- Quarantined devices, added during the work: done. `components/devices/list/**` and the hook are unchanged.
- One review, fixes, `pnpm pre-pr`, push, no pull request: done.

## Quarantined devices: the old table and the new list

Tests of the old table, compared before they were deleted:

| old test | on the new list |
|---|---|
| Deny fails: toast, window stays, list not read again | was checked; added that it can be sent again |
| Deny fails with 403: the server's reason | was missing, written |
| Deny works: window closes, list read again | was checked; added the message with the device's name |
| Approve works: list read again | was checked; added the message with the device's name |
| Device without a hostname: the message still reads right | was missing, written for Approve and Deny |
| Approve fails: toast, list not read again | was checked |
| Refresh reads the list again | was checked |

These tests were added to an existing list that already behaved this way, so they were not seen red.

What the old table could do and the new list cannot (not built):

- Deny was a button in the row. It is now in the row's menu.
- The row's buttons were disabled, with a spinner on Approve, while its request ran. The list shows nothing in the row; a second request is still not sent.
- Refresh was disabled and turned while the table was being read. The list now reads again quietly: the rows stay as they are until the answer comes, and a failed read is told above them.

`GET /agents/quarantined` has no caller left in the web app's code. Integration tests and the API description still name it. I did not touch the API.

## TrustQueue is not translated

Its texts are English in the code; only one error line (`admin.trustQueue.loadMoreFailed`) goes through the locale files. The new texts stand in the code with the rest.

## Deviations

- Branch name from the brief, not the one the cloud harness suggested.
- The provider catalog's entry form and its List and Activate buttons still report errors as toasts: they are not windows.
- The smoke test request in `ThirdPartyCatalog.tsx` is still not sent through `runAction`. It keeps its banner, so that file is not on the mutation guard's list. The six other changed pages were added to it.
- Small extras in the touched parts: row actions stay visible at 390 px, page headers of three admin pages stack on a phone.
- Two files outside `components/admin` were touched because guards require it: `shared/record/recordRoots.ts` (a variant note) and `devices/pageFilterFieldLabels.test.tsx` (the new filter factory is listed).
- `RecordPage` gets `kind="policy"`, as the baseline page does, because there is no link kind for a deletion request.

## For the next waves

- `admin/useDialogAction.tsx` (request behind an open window, error shown in it) and `admin/ReasonDialog.tsx` (question with a required reason) can be reused.
- `autoFocus` in a `Dialog` breaks the return of focus: it runs before the window notes where focus came from. Focus the field in an effect, as `ReasonDialog` does.
- `ConfirmDialog` with `scrollBody` puts the scrolling part first in the tab order.
- A `FilterBar` must take its fields from a factory listed in `pageFilterFieldLabels.test.tsx`.
- Still hand-written here: the tables of these pages and some raw palette colours.

## Review

Review run: in-session reviewer subagent. It found no blocking problem and confirmed that every request matches `main`. Seven findings, all fixed:

1. Focus was lost after the kill switch was used.
2. Cancelling an override dropped the typed reason.
3. Fields of two forms could be changed while they were being sent.
4. A finished verification could not be closed until the list was read again.
5. Refusals of a new revision or a verification were only a toast.
6. The package catalog was read although its filter was unreadable.
7. A tall question could be cut off on a short screen.

The fixes themselves, and the quarantined devices point, which came later, were not reviewed.

## Checks

| check | result |
|---|---|
| Admin, shared, guards, i18n, locales, and every web test that reads source from disk, after the last change | 368 of 368 files passed; 6,854 tests passed, 0 failed, 1 todo |
| `pnpm pre-pr`, complete, after the last change | 61 passed, 0 failed, 0 skipped |
| `eslint src` | clean |
| `tsc --noEmit` on the web app | clean after the merge; killed once for lack of memory before that, then run again |
| Chromium with a mocked API, 390, 1024, 1280 px | no sideways scroll, focus inside each window |

Of the tests that read source from disk, 200 of 200 files ran; they are part of the first row.

Seen red: the five guards (5 failed, 44 passed); 72 window tests on the old pages; 9 tests before the review fixes, each for its own reason. Two full runs each found one failure, both fixed: `pageFilterFieldLabels.test.tsx` (the filter fields must come from a listed factory) and `keyUsage.test.ts` (that factory must name its text namespace). The tests for server rendering and for keeping the opened record after a re-read were written after the code and were not seen red.

## Refused calls

None.

## Not verified

- The quarantined devices page was not opened in a browser; only its tests ran.
- No real API, database or sign-in: the browser check used made-up answers.
- Playwright specs were not run.
- Trust queue, AI kill switch and deletion requests were not carried out for real.
- The rest of the web suite, and the API, agent and integration suites, are left to CI.
- The translations were not read by native speakers.

## Private note for the orchestrator

None.

## Round 2

Branch `fix/admin-pages-shared-parts`, tip `c423ca8da3`. `main` was not merged and no pull request was opened, as asked. The pull request text below replaces the one above. This handoff branch still holds the code of round 1; only this file changed here.

| point | result | what changed |
|---|---|---|
| 1, late answers | fixed | `AiKillSwitch.tsx`, `LlmProviderCatalog.tsx` and `UserDevicesPage.tsx` count their reads, as `OrgConnectedAppsPage.tsx` did. A late answer, error or end of loading is dropped. The provider catalog's second read, the models to map, has its own count |
| 2, after a block | fixed | Block (both pages) and unblock (apps) are on the row before the quiet read. If that read fails, the rows stay with "This could not be refreshed. What is shown may be out of date." and Retry. A 403 or 404 still takes the rows away, as on the shared pages |
| 3, package catalog | fixed | A save or a delete counts up a number that the reading effect depends on, so it reads with the search and filter of the moment. A deleted entry leaves the rows and the total at once. If the read then fails and no row is left, only the error shows, not "nothing here" |
| 4, decided by somebody else | fixed | 409 or 404 reads the request again, and the window stays busy until then. No longer waiting, gone, or its user gone: the window closes with a toast. Still waiting, or the read fails: the window stays with the server's reason |
| 5, verification window | fixed | Provider, revision and base URL stand above the key |
| 6, low screens | fixed | `scrollBody` on the two trust queue questions and the package delete; they still open on Cancel |
| 7, two weak tests | fixed | Phone and switch hold the read and check the state in between. Quarantined devices: see below |

All points held in the code. Two details differ from the brief:

- **Point 5, labels.** The page has "Name" and "Base URL", but only the plural "Revisions". I added "Revision" in 8 languages. The revision cards on the page show no number, only the base URL.
- **Point 7, quarantined devices.** Without the right to change devices a row has no menu to open: `shared/list/RowActions.tsx:89` draws nothing when no action is left. The test now opens the menu with the right and finds Deny there, then checks that the menu is missing without it.

New texts: `toast.notWaiting` and `toast.gone` of the deletion request, `verifyForm.revision` of the provider catalog, each in 8 languages.

### Tests

- New file `adminReads.test.tsx`; `adminWindows.test.tsx` and `QuarantinedDevices.test.tsx` changed.
- Seen red, each for its own reason: 26 tests. Late answers 8, success and failed read 4, package catalog 4, deletion request 5, verification window 1, the blocked phone 1, low screens 3. In the first run some of them had a wrong text or id; I corrected those and ran them red again before changing the code.
- Not seen red, because the page already behaved so: the kill switch case of point 7, the quarantined devices case, a refused read takes the rows away (3), the second factor keeps the window. The test that a saved decision shows one message was written after the code.
- The expectation that a refused request can be sent again now uses 422 for all windows. 409 and 404 on a deletion request have their own tests.

| check | result |
|---|---|
| Admin, shared, guards, i18n, locales, and every web test that reads source from disk | 369 of 369 files passed; 6,884 tests passed, 0 failed, 1 todo |
| Of these, tests that read source from disk | 200 of 200 files |
| `tsc --noEmit` on the web app | clean |
| `eslint src` | clean |
| `pnpm pre-pr` | 61 passed, 0 failed, 0 skipped |

### Not verified

- The changes of this round were not looked at in a browser and not reviewed by a second reader.
- No real API was used. The rest of the web suite and the other suites are left to CI.
- The new translations were not read by native speakers.

### Left, for a decision

- The delist question (`LlmProviderCatalog.tsx`) and the unblock question (`OrgConnectedAppsPage.tsx`) have no `scrollBody` either. They were not in point 6, so I left them.
- After a delist, a failed read leaves the provider shown as listed, beside the error. Point 2 names only the two pages with a block.

### Private note for the orchestrator

One private note for the orchestrator: `apps/api/src/routes/auth/accountDeletion.ts`.

### Pull request text

Title:

```
fix(web): platform admin pages use the shared windows, questions, search and record layout
```

Body:

````markdown
## What changes

The platform and org admin pages use the shared windows, questions, search, tabs and record layout.

- **Questions.** Delisting an AI provider, deleting a package catalog entry, approving a partner with an override and restoring a partner no longer open a browser window. Each is a `ConfirmDialog` that names the record, says what happens, starts on Cancel, keeps the record it was opened for, and stays open with the error when the request fails.
- **Windows.** The windows of the deletion request, AI kill switch, AI provider catalog, connected apps, package catalog editor and trusted devices are the shared `Dialog`/`ConfirmDialog`. Escape closes them, focus goes in and comes back, they do not close while their request runs, and a window with typed text asks before it is lost.
- **Package catalog.** The search and "Breeze-tested only" are the shared `FilterBar` and stand in the address, so a reload, Back and a copied link show the same entries. Saving and deleting now say that they worked.
- **Deletion request.** It is a `RecordPage`: the user's name and the status in the header, Approve in front, Reject under More.
- **System page.** The tabs are `OverflowTabs`; `?tab=` is unchanged.
- **Delist text.** The old question said partners who already use a provider keep working. Their AI pauses until they choose another endpoint (`llmConfigResolver.ts`, and the user docs say so), and the question now says that, in all 8 languages.
- **Quarantined devices.** The page always showed the shared device list; the old table behind a switch that always said yes is gone, with its texts and tests. What only its tests checked is now checked on the list.
- **Newest answer.** On the AI kill switch, the provider catalog, connected apps, trusted devices and the package catalog a late read no longer replaces a newer one. The package catalog reads again with the search of the moment after a save or a delete.
- **After a change.** A block or unblock is on its row at once. If the read after it fails, the rows stay with a notice that they may be out of date, and Retry. A deleted package is gone even if that read fails.
- **Deletion request that was decided meanwhile.** The window closes, a message says why, and the page shows how the request stands.
- **Verification window.** It names the provider, the revision and the endpoint.
- Row actions of the three admin tables stay visible at 390 px.

No request changes: address, method, headers, body, and the order of reason, typed word and second sign-in. New is one read of a deletion request after the server answers 409 or 404 to a decision. `adminActionRequests.test.tsx` was written against the old pages first and passes on both.

## Shared parts (docs/agents/ui-coherence.md, section 6)

- Page types: record (deletion request), list (package catalog), settings-like admin pages (the others).
- Shared parts used: `RecordPage`, `RecordFacts`, `StateRegion`, `ReadFailed`, `FilterBar`, `useListFilterHash`, `OverflowTabs`, `Dialog`, `ConfirmDialog`, `useDiscardGuard`, `useFocusAfterAction`, `usePageHistory`.
- Hand-written parts: 12 baseline lines removed, 0 added. The admin folder has no line left in the five baselines.

## Evidence

- Seen red first: the five guards after removing the lines (5 failed), 72 window tests on the old pages, 9 tests before the review fixes, and 26 tests for late answers, failed reads and requests decided meanwhile.
- Admin, shared, guards, i18n, locales and every web test that reads source from disk: 369 of 369 files passed; 6,884 tests passed, 0 failed, 1 todo.
- `pnpm pre-pr`: 61 passed, 0 failed, 0 skipped (includes `astro check`).
- `eslint src`: clean.
- Looked at in Chromium with a mocked API at 390, 1024 and 1280 px: nothing scrolls the page sideways, and focus is inside each window. Not repeated for the quarantined devices page and for the changes about late answers, failed reads and the verification window.

## Not verified

- Nothing was run against a real API or database.
- Playwright specs were not run; the test ids that `third_party_catalog.spec.ts` uses are kept.
- Left to CI: the rest of the web suite, and the API, agent and integration suites (no API change).

Refs #14920, #14905

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01Pmtbuu7vWG1b9zchz1JCq1
````
