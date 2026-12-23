# Handoff, round 2: alerts, act from where you are, and say whose alert it is

- **PR:** #15122, https://github.com/LanternOps/breeze/pull/15122
- **Branch:** `fix/alerts-act-and-name`, base `main`. Round 2 is two commits after `ba43756f67` and two merge commits of `main`. Nothing under `apps/api` was changed in this round.
- This file replaces the one of round 1.

## Each point of round 2

| Point | Result | What was done |
|---|---|---|
| 1. Bulk action and the selection | done | Every question of a bulk action is a modal dialog. It keeps each alert with the status it had when asked. If the list is read again and an alert is gone or has another status, the question says how many are left out and Confirm sends the rest. With none left, Confirm is off and the text says why. The same holds for bulk Suppress. Cancel keeps the selection. |
| 2. Groups of other organizations | done | A group names its organization unless that is the one selected in the header. The question names it unless the person can see only that one. Without a known name it says "Unknown organization". The old test was corrected. |
| 3. Resolve | done | One dialog in the row, the drawer, the alert's page and the device's Alerts tab. It names the alert, the optional note has the focus, Enter or the button sends `{ note }`. A refusal keeps the dialog and the note, except when the alert changed or is gone (400, 404, 409): then it closes and the alert is read again. "Resolve with a note" is gone. |
| 4. Tests | done | The group that was named, failed alerts stay selected, an older read of the groups. Each fails when the fault is put in; see "Seen red". |
| 5. End suppression | done | The hint says that the alert is open again; the message says the status the server answered. |
| 6. Finished groups, refused group actions | done | "Resolve group" is not offered when every alert is finished. After 404 or 409 on any group action the groups are read again. |
| 7. Undo without an answer | done | Says that it is not known whether the alert is still suppressed, and reads the list again. An open drawer reads its alert again too. |
| 8. The device's Alerts tab | done | Shows "Suppressed until" and offers Dismiss with the shared question. See decision 3 for the extra read. |
| 9. Small texts | done | The drawer's ticket link uses the subject when there is no number, as the alert page does. A "Suppressed until" that has passed reads "The suppression ended on …". |

## Requests: what the first press did on `main`, and what it does now

"List" is `GET /alerts` and `GET /alerts/summary`. "Then" is what follows the answer to a question.

| Place and action | First press on `main` | First press now |
|---|---|---|
| Row: Acknowledge | sends the POST | the same |
| Row: Resolve | opened the drawer (reads the alert); Resolve there opened a form for the note, then POST | opens the dialog, sends nothing; then POST, list |
| Row: Suppress | opened the dialog; then POST | the same |
| Row: Dismiss | opened the bar above the list; then `POST /alerts/bulk` with one id | opens a dialog; then `POST /alerts/:id/dismiss`, list |
| Row, drawer, page: End suppression | not offered | sends the POST without a status |
| Undo in the message after Suppress | sends the POST with the status from before, list | the same; a second press sends nothing |
| Drawer: Acknowledge | sends the POST | the same |
| Drawer: Resolve | opened a form for the note; then POST | opens the dialog; then POST, list |
| Drawer: Suppress | opened the dialog; then POST | the same |
| Drawer: Dismiss | closed the drawer and opened the bar; then `POST /alerts/bulk` | opens a dialog over the drawer; then `POST /alerts/:id/dismiss` |
| Alert's page: Acknowledge | sends the POST | the same |
| Alert's page: Resolve | **sent the POST at once**, with an empty note | opens the dialog; then POST |
| Alert's page: Suppress, Dismiss | not offered | opens a dialog; then POST |
| Device's Alerts tab: Acknowledge | sends the POST | the same |
| Device's Alerts tab: Resolve | opened a form in the row; then POST | opens the dialog; then POST |
| Device's Alerts tab: Suppress | opened the dialog; then POST | the same |
| Device's Alerts tab: Dismiss | not offered | opens a dialog; then `POST /alerts/:id/dismiss` |
| Device's Alerts tab: End suppression | not offered | sends the POST without a status |
| Bulk: Acknowledge, Resolve, one or two alerts | sends the POST | the same |
| Bulk: Acknowledge, Resolve, three or more | opened the bar; then POST | opens a dialog; then POST with those still as they were |
| Bulk: Dismiss | opened the bar; then POST | opens a dialog; then POST with those still as they were |
| Bulk: Suppress | opened the dialog; then POST | the same dialog; then POST with those still as they were |
| Group: Resolve group | **sent the POST at once** | with one or two unfinished alerts the same; from three on opens a dialog, then POST |
| Group: Acknowledge, Mark wrong group, Dismiss grouping | sends the POST | the same |
| Group: Create ticket | opened the dialog | one GET of the root alert's tickets, then the dialog |

Reads that differ from `main`: after a 400, 404 or 409 the list is read again, and so is the alert in the open drawer; after 404 or 409 on a group action the groups are read again; the device's Alerts tab makes one more `GET /alerts` for the ends of suppressions, only when a suppressed alert is shown.

## What a person sees differently since round 1

- Resolve asks in the same small dialog everywhere.
- The question of a bulk action is a dialog and says when alerts are left out. While a bulk action runs, the button says "Processing…" and offers no second one.
- Groups of other organizations carry their organization, also in the question.
- Messages after "End suppression" and a failed Undo say only what is known.

## Release note

Alerts can now be suppressed, dismissed and opened again after a suppression from the list, the drawer, the alert's own page and the device's Alerts tab. That includes alerts suppressed "Forever". Resolve asks in the same dialog in all these places, with an optional note. Bulk actions ask in a dialog and leave out alerts that changed in the meantime. "Resolve group" asks before it resolves three or more alerts. Alerts and correlated groups name their organization, the alert's page also its site, and choosing an alert in the search opens that alert.

## Checks (after the last code change and the last merge of `main`)

| Check | Result |
|---|---|
| `src/components/alerts`, `DeviceAlertHistory` | 603 passed |
| `src/components/layout` | 542 passed |
| guards, `src/lib/__tests__` | 833 passed, 1 todo |
| `src/lib/i18n`, `src/locales` | 974 passed, 1 timed out at 5 seconds: `discoveryCountPlurals`, not part of this change, passes when run alone |
| API `npx vitest run contract` | 284 files, 9467 passed, 3 skipped |
| `pnpm pre-pr` (eslint, all repository contracts, `astro check`) | 58 passed, 1 failed: the typecheck of `@breeze/api` ran out of memory, left to CI |

**Seen red first:** 53 failing tests for points 1 to 9, of which 6 (the refused actions on the alert page) failed only because the test file lacked an import; one more for a fault in the new code, where another action closed the open Resolve question; 6 more after the review.

**Proven by a planted fault,** because the code was already right: "Resolve group" sent for the first group in place of the named one (1 test fails); the guard against older reads of the groups removed (1); failed alerts taken out of the selection (1). A fourth fault, a bulk action that ignores what changed since the question, makes 5 tests fail.

**Browser:** Chromium with a stubbed API at 1280 and 390 px, one organization selected: list, drawer, Resolve dialog in the list and on the page, bulk Dismiss, groups with a group of another organization and its question, the device's Alerts tab. No page errors, no sideways scrolling of the page, the note field has the focus. The pictures were taken before the review fixes, which change no layout.

## Review summary

Review run: in-session reviewer subagent, on the new commits only. No path was found by which an action reaches an alert that its question did not name. One medium finding, one question of scope, six small ones, two translations.

- Fixed: a running bulk action was not visible and a second small one was dropped in silence; a held Enter key could answer the Resolve question it had opened; a Resolve that was already sent could be "cancelled" on screen; an alert that is gone (404) was not read again; the device's Alerts tab could show the end of an earlier suppression for a moment, and missed the end when another organization is selected; "Unknown organization" showed while the list of organizations was loading; German and Turkish texts of the bulk question.
- Not changed: one or two alerts in a bulk Resolve or in a group are resolved without a question. See decision 2.
- Each fix has a test, except the two texts and the read of a device whose organization is not the selected one.

## Refused calls

None. No GitHub write was refused.

## Not verified

- Nothing ran against a real API or database.
- The whole web and API unit suites and the integration suites were left to CI, and their result was not awaited.
- The API typecheck. No API code changed in this round.
- Translations have not been read by native speakers.

## Decisions for the owner

1. **The list of groups does not follow the organization in the header.** The server answers with every group the person may see. The groups are named, not hidden. Whether the list should follow the header is open.
2. **Below three alerts** a bulk Resolve and "Resolve group" send at the first press, as accepted in round 1. Resolve of a single alert now asks, so the rule is no longer the same everywhere, and a small group of another organization is named on its card but not in a question. Asking always would be a small change.
3. **The end of a suppression on the device's Alerts tab** needs one more read, because `GET /devices/:id/alerts` does not answer with it. Adding the field on the server would save that read. The read covers 100 suppressed alerts of the device; beyond that the line is missing.
4. **An alert that joins a group after the question** is resolved with it, because the server takes no list of alerts. The message gives both numbers when they differ.
5. **After a 409** the drawer stays open and shows the current state. **Recorded feedback on a group** is gone after a reload. **English in root cause analyses** needs work on the server. All as in round 1.

One private note for the orchestrator, as in round 1: `apps/web/src/components/alerts/CorrelatedAlertGroups.tsx`.
