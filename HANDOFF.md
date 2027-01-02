# Handoff: a read ends, and rows stay

Branch `fix/a-read-ends-and-rows-stay`, from `fix/shared-parts-joined-47`. Six commits, no pull request opened. Only `apps/web/src` is changed: no API, no migration, no new text in any language file.

| Point | Result |
|---|---|
| 1. `useRead` has a limit of 30 s | **Fixed now.** Also the readers under `src/hooks` with the same fault |
| 2. Rows stay when the read after a good save fails (sites in 3 files, Gmail card, sign-in providers) | **Fixed now** |
| 3. "Start scan" error under the button, told once, with the reason | **Fixed now** |
| 4a. Service principals: Disable can be asked after a failed read | **Fixed now** |
| 4b. Sign-in providers: the lockout question closes after the answer | **Fixed now.** The busy look of its button needs one file of somebody else, see "Lines for files of others" |

## What changed, in short

1. A read without an answer fails after 30 seconds with the same kind of error as the limit of `fetchWithAuth` (`TimeoutError`). "Try again" starts a new one. A changed key or a closed page still drops the old read without a word. The own 30-second limit of `RecommendationsPage.tsx` is gone. New option `timeoutMs`.
2. The rows stay, with the existing notice "This could not be refreshed. What is shown may be out of date." and Retry. The saved row shows what was saved. After a 403 or 404, or with another organization in view, nothing stays.
3. The alert region stands under the button. The message per device is gone, except for a 403. The first reason the server gave is the second line of the summary.
4. See the table.

### Reads with a longer limit

| Read | Limit | Why |
|---|---|---|
| `security/AdminAccountsDrawer.tsx` | 120 s | up to 100 pages one after the other; Retry goes on where it stopped |
| `scripts/ScriptBundleImport.tsx` (export window) | 120 s | up to 50 pages one after the other |
| `security/TrendsPage.tsx`, both reads | 60 s | 90 days over all organizations |
| `security/edr/useEdrList.ts` (lookup) | 60 s | up to 10 pages |
| `security/edr/usePromotedIncidents.ts` | 60 s | up to 9 pages |
| `security/AdminAuditDetailsDrawer.tsx` | 60 s | page after page until the device is found |
| `cisHardening/useCisList.ts` (all baselines) | 60 s | all pages |
| `devices/StaticGroupMembers.tsx` | 60 s | waiting for one of six shared places counts |

These are judged from the code, not from measured times.

## Deviations

- **Point 3, which reason is added.** Not "the first `ActionError`" in every case. Left out: a 403 (it keeps its own message, so it would be told twice), status 0 (no answer, so no reason of the server), 401, and the fallback text.
- **Point 4a, a press after a failed read.** It asks at once with the rows that are there. It used to read again first. A key made just before can be missing in the question; the page says above it that the read failed.
- **Point 4b, the tick.** After a refusal the question is asked afresh, so the box must be ticked again. The reason is the lock against a double press in `ConfirmDialog`, which only `isLoading` releases, and `SsoLockoutDialog.tsx` does not pass that on. While the request runs, Cancel and Escape do nothing, but the buttons do not look busy. The lines below solve both.
- **Point 2, sign-in providers.** A lost connection now shows the translated "Failed to fetch SSO providers" and no longer the raw text of the browser.
- **Point 2, Gmail.** A mailbox that was just connected is not in the kept rows, because the server gives back only its id. The notice says that the list may be old. The plain error of the card has a Retry now.

## Checks

- **Web tests:** every test file of the changed folders (1,187) together with every web test that reads the source from disk (226): 1,371 files after removing doubles. First run: 1,371 of 1,371 files ran, 1 test failed. `no-translated-comparisons` refused a comparison with a translated text in `SecurityScanManager.tsx`. That was repaired, with the last commit.
- **After that commit, run again:** all of `components/security` (95 of 95 files, 2,010 tests passed) and all tests that read the source (226 of 226 files, 5,301 passed, 1 marked as todo). The other folders were not run a second time.
- **`npx astro check`** on the final code: 7,231 files, 0 errors, 0 warnings.
- **`pnpm pre-pr`** on the final code: 80 passed, 1 failed. The failure was `golangci-lint`: a system header (`pcap.h`) was missing on the machine. With the header installed, that one check was run again by itself and passed with 0 issues. This branch changes no Go file.
- **API, contract and integration tests:** not run, because no route or service is changed.

### Seen red first

- `useRead`: 6 tests (no limit). Readers under `src/hooks`: 14.
- Point 2: 13 tests (rows gone, no notice).
- Point 3: 2 tests (region before the button; a second message).
- Point 4a: 1. Point 4b: 3.
- From the review: the Gmail Retry, the cold load of the sign-in providers, and 4 long reads. The one for incidents and the one for scripts had a mistake in their own set-up at first. For the incidents the limit was taken out again to see the test fail for the right reason. The scripts one was first red because its Retry button was there, which is the right reason.
- **Not seen red:** `AdminAccountsDrawer.limit.test.tsx` (written after the code), "asks only what was pressed last when the read fails", and "never read, after another one" (both guard what already worked).

### Review

One reviewer read the difference, one round. Fixed from it: a customer's providers that were never read were called "may be out of date" on a cold load (important); four long reads without a longer limit; the Gmail card without a Retry. Not done here: the busy look of the lockout question (file of somebody else).

## Measured in a browser

Chromium with a made-up API, development server, at 360, 768 and 1280 px, in English and German, before and after: 8 views × 3 widths × 2 languages = 48 each time.

| View | Before | After |
|---|---|---|
| Sites; Sites tab of an organization; delete a site, the next read gives 503 | list gone, error | rows and notice |
| Gmail card, disconnect, then 503 | list gone, error | rows and notice |
| Sign-in providers, delete, then 503 | list gone, error | rows and notice |
| Lockout question, the activation gives 409 | question gone | question stays, message shown |
| Service principals, Disable after a failed read | no question | question |
| Start scan, both devices give 409 | error 302 px (1280) and 630 px (768) above the button's lower edge, 2 alerts | under the button and its hint, 1 alert |
| Recommendations, 503 | error | same |

Width: nothing became wider. The same views are too wide before and after, by the same number of pixels, all from a name of 54 letters without a break: service principals 228 px at 360, scan manager 225 px at 360, recommendations 88 px at 360, ticketing tabs 10 px at 768 in German.

## To look at in a browser

1. **A hanging read.** Data: any organization. Hold `GET /security/recommendations` in the developer tools for more than 30 seconds. Expected: the error with Retry after 30 seconds; Retry loads the list. This was only tested with simulated time.
2. **Lockout question.** Data: an inactive sign-in provider with enforcement on and one user who is not linked. Activate, tick, and let the request fail. Expected: message, question still there, tick empty, Cancel works. With the keyboard the focus is on the box again.
3. **Start scan with a screen reader.** Data: two devices, one that refuses. Expected: the summary with the reason is read once.
4. **Start scan on a device that is not trusted (403).** Expected: its own notice as before, plus the summary.
5. **Sites with a screen reader.** Data: a site without devices. Delete it while `GET /orgs/sites` fails. Expected: the notice is read out and the focus is not lost.
6. **Long reads on a large customer.** Data: more than 2,000 scripts, or more than 1,000 devices. Open the export of scripts and the list of administrator accounts. Expected: they finish within two minutes.

## Decisions for the owner

1. **Single reads that take 30 to 60 seconds.** The server allows a database query 60 seconds. A page with one such read now fails at 30. Recommendation: keep 30 seconds and give a page `timeoutMs: 60_000` when somebody reports it, as the Trends page has.
2. **The tick after a refusal.** Recommendation: take the lines for `SsoLockoutDialog.tsx`; then the tick stays and the buttons look busy.

## Lines for files of others

**`W/settings/SsoLockoutDialog.tsx`**: add `isLoading = false` to the props (`isLoading?: boolean`) and `isLoading={isLoading}` on `<ConfirmDialog>`. Then in `SsoProvidersPage.tsx` pass `isLoading={submitting || statusBusy}` and take out `sentQuestion`, the condition in `onClose`, and the `else setLockoutQuestion(...)`.

**`W/shared/list/useListData.ts`** (two places, `current.load(query, controller.signal)`): a list without an answer waits for ever.
```ts
current.load(query, AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)])).then(
```
The checks on `controller.signal.aborted` stay as they are.

**`L/lib/dashboardGroups.ts`**, in `read`: same fault.
```ts
const limit = AbortSignal.timeout(30_000);
const groups = await loadDashboardGroups(signal ? AbortSignal.any([signal, limit]) : limit);
```

**`W/pam/useLiveRead.ts`**: every live tick starts the read again, also while one runs, so a read that hangs never reaches its limit.
```ts
if (lastTick.current === liveTick || read.loading) return;
// and the dependencies: [liveTick, key, read.loading]
```

**`W/devices/DeviceEventLogViewer.tsx`**: `READ_LIMIT_MS` is not needed any more; pass `{ signal }`.

**Loaders that do not pass the signal on** keep asking in the background after the limit: `GroupPolicyDialog`, `ScriptBundleImport`, `MoveUserToOrgDialog`, the sites in `OrgUsersTab`, `security/edr/sourceMatch.ts`. The page is right; only requests are wasted.

**Readers checked that need nothing:** `useRecordSource`, `useKeptList`, `linkGroupMembers`, `LogSearch`, `dr/readLimit.ts` and `previewRequest` have a limit. `deviceListClient`, `devicesFetch`, `scriptsFetch` and `endpointMessages` take the signal of their caller. `lib/remoteDesktop/launchDeps.ts` has none on purpose.

**Documentation:** no page describes these errors, so nothing has to change. `docsIndex.json` is unchanged.

## Release note

- A page that gets no answer from the server now says so after 30 seconds and offers Retry. It used to show the loading state without end.
- Sites, Gmail mailboxes and sign-in providers stay on screen when the list cannot be refreshed after a change. A notice says that it may be out of date.
- When a security scan cannot be started, the error stands under the "Start scan" button, once, with the reason.
- A service principal can be disabled also when the list could not be refreshed.
- When activating enforced single sign-on fails, the question stays open, so that you can try again.

## Pull request text

**fix(web): a read without an answer ends, and rows stay when a refresh fails**

Refs #14905

A page whose read got no answer showed its loading state for ever, and a good save followed by a failed refresh emptied the list.

- `useRead` gives every read 30 seconds, then fails like `fetchWithAuth` does, so Retry works. `timeoutMs` gives reads of many pages more time. The readers under `src/hooks` have the same limit.
- Sites (page and organization tab), the Gmail card and the sign-in providers keep their rows when the refresh after a save fails, with a notice and Retry. Nothing stays after a 403 or 404, or when another organization is in view.
- The error of "Start scan" stands under its button and is told once, with the first reason of the server. A 403 keeps its own message.
- Disable on a service principal asks also after a failed read, with the keys that are there.
- The lockout question of a sign-in provider stays open until the server has answered, and after a refusal.

No new tables, settings, texts or API changes. Who may do what is unchanged.

Tests: 1,371 web test files (the changed folders and every test that reads the source), `astro check`, and `pnpm pre-pr`. Looked at in Chromium at 360, 768 and 1280 px in English and German, before and after.
