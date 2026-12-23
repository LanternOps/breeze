# Handoff: alerts, act from where you are, and say whose alert it is

- **PR:** #15122, https://github.com/LanternOps/breeze/pull/15122
- **Branch:** `fix/alerts-act-and-name`, base `main`. One commit per group, then one for unused strings, one for the review findings, and merge commits of `main`.
- **Premise check:** passed. `POST /:id/unsuppress` is in `routes/alerts/alerts.ts` and `useAlertActions.ts` calls it.

## Each point

| Point | Result | What was done, or why not |
|---|---|---|
| `/alerts/[id]` F2 | done | Suppress and Dismiss on the page: same dialog, permission and states as in the list. |
| `/alerts` F2 | done | "End suppression" in the row, the drawer, the page and the device's history, also after "Forever". The page says until when, or that there is no end. Undo sends the status from before, the new action sends none. |
| `/alerts` F16, `/alerts/[id]` F9 | done | Resolve is one press everywhere; "Resolve with a note" is a second choice beside it. See the decisions. |
| `/alerts` F20, F21 | done | "Suppress" is the only word. The dialog is translated. |
| Groups F3 | done | Asks from three unfinished alerts on, with the number. If the server resolved another number, the message gives both. |
| Groups F2 | done | The dialog says when a ticket is open, or that this could not be checked. It looks at the tickets of the root alert only. |
| Groups F4, F11 | done | The open group stays open, no spinner. The recorded feedback is shown for this visit of the page: the server does not return it. |
| Groups F1, F5 | done | The organization is named and linked when all are selected; device names are links. |
| Groups F14 | partly | Everything the web writes is translated, also the note for a ticket. The summary, step titles, reasons and event titles of a root cause analysis come from the server in English and stay so. |
| Groups F7 (without paging) | done | At 50 groups the page and the tiles say that these are the 50 most recent. |
| `/alerts` F7, F8 | done | The title links to the page, the rest of the row opens the drawer, the drawer links to the page and names the organization when all are selected. |
| `/alerts/[id]` F5, F6 | done | Organization and site as links, from three new optional fields of `GET /alerts/:id`. A ticket without a number opens by its id. |
| `/alerts` F1, `/alerts/[id]` F3 | done | An alert chosen in the search palette opens that alert. |
| `/alerts` F11 | done | The drawer opens at once with a loading state. A history that could not be read says so and offers Retry. |
| `/alerts` F6 | done | Cancel keeps the selection. A refusal keeps it too, and alerts that failed stay selected. |
| `/alerts` F22 | done | The button says "Set up monitors" and opens Monitors. |
| `/alerts` F23, `/alerts/correlations` F16 | done | `PageHeader`. Its `description` now takes links as well as text. |
| `/alerts/[id]` F12, F13 | done | Translated ticket status. The ticket dialog is the shared `Dialog`; two quick presses create one ticket. |

## Requests per action

"List re-read" is `GET /alerts` and `GET /alerts/summary`.

| Action | Before | Now |
|---|---|---|
| Acknowledge or Resolve in the list or drawer | POST, list re-read | the same; an acknowledged alert open in the drawer is also read again, as before |
| Suppress in the list | POST, list re-read; the status showed before the answer | the same requests; the status shows after the answer |
| Undo of Suppress | POST with the status from before, list re-read | the same; a second press sends nothing |
| End suppression | not offered | POST without a status, list re-read; the open drawer reads its alert again |
| Dismiss one alert | `POST /alerts/bulk` with one id | `POST /alerts/:id/dismiss`, list re-read |
| Suppress, Dismiss, End suppression on the alert's page | not offered | POST, then the alert is read again |
| Refused with 409 | list re-read | list re-read, and the alert in the open drawer. The same after a 400, which the server sends when the status no longer allows the action |
| Bulk action | one POST, list re-read with the filter of the press | one POST, list re-read with the filter of now |
| Open the drawer | reads the alert, then opens | opens, then reads the alert |
| Resolve group | POST at the first press | from three alerts on, POST after the question |
| Create a ticket from a group | opens the dialog | one GET of the root alert's tickets, then the dialog |
| Any group action | one read of the groups, with a page spinner | one read of the groups in the background |

## What a person sees differently

- The same actions with the same words wherever an alert is shown, and a way back from "Forever".
- A question with a number before a group of three or more alerts is resolved.
- Whose alert it is: organization in the drawer and on groups, organization and site on the page.
- The title opens the alert's page; the search palette opens the alert that was chosen.
- The drawer appears at once.
- Suppress shows its result after the server answered, not before.

## Release note

Alerts can now be suppressed, dismissed and made active again from the list, the drawer, the alert's own page and the device's Alerts tab. That includes alerts suppressed "Forever". "Resolve group" asks before it resolves three or more alerts. Alerts and correlated groups name their organization, the alert's page also its site, and choosing an alert in the search opens that alert.

## Checks

| Check | Result |
|---|---|
| `src/components/alerts`, `DeviceAlertHistory`, `PageHeader` | 582 passed |
| `src/components/layout` | 542 passed |
| guards, `src/lib/__tests__` | 833 passed, 1 todo |
| `src/lib/i18n`, `src/locales` | 974 passed, 1 timed out at 5 seconds: `discoveryCountPlurals`, not part of this change, passes when run alone |
| API `src/routes/alerts` | 589 passed |
| API `npx vitest run contract` | 284 files, 9467 passed, 3 skipped |
| `pnpm pre-pr` (eslint for api and web, all repository contracts, `astro check`) | 58 passed, 1 failed: the typecheck of `@breeze/api` ran out of memory |
| API typecheck in parts | source half: finished without errors; tests half: ran out of memory twice, left to CI; `src/routes/alerts/*.test.ts` alone: clean |

**Seen red first:** group 1, 35 failing tests; group 2, 15; group 3, 13 in the web and 3 in the API; group 4, 3 (Escape and name of the dialog, double press, ticket status); after the review, 4. Three more tests written after the review were proven by undoing the code they guard: the bulk re-read with the filter of now, the callbacks of the page as it is now, and the message for a small group. Not seen red for the right reason: three bulk selection tests in group 3, which first failed on a wrong label in the test. Not seen red at all: the test for the renamed "Set up monitors" link, the one for links in the `PageHeader` description (a type change), and the two API tests that no name reaches a person who may not see the organization or site (they guard the existing check).

`discoveryCountPlurals.test.ts` needs nearly its whole limit of 5 seconds even when it runs alone, so it can fail in a busy run. This change does not touch it.

**Browser:** Chromium with a stubbed API at 1280 and 390 px: list, drawer, history that failed, note dialog, alert page active and suppressed, Suppress dialog, ticket dialog with its warning, groups, group question, group after resolving. No page errors and no sideways scrolling. The pictures were taken before the review fixes; those change one spacing on the alert page and otherwise no layout.

## Review summary

Review run: in-session reviewer subagent. No critical finding, three important, seven small.

- Fixed: a bulk action re-read the list with the filter of the press; the device's alert history let an older read overwrite a newer one; a 400 because the alert changed first left the old status on screen; a failed re-read after an action could leave the rows of the previous filter; an open question survived a change of organization; the message after resolving a small group spoke of a question nobody was asked. Tests were added for each, and two weak tests made stricter.
- Not taken: re-reading after a 500 or a lost connection. Four existing tests say on purpose that these do not re-read.
- Still open: no test covers two reads of the same alert or of the groups that answer out of order. The guards are there.

## Refused calls

None. No GitHub write was refused.

## Not verified

- Nothing ran against a real API or database. The API tests use a mocked database.
- The whole web and API unit suites and the integration suites were left to CI, and their result was not awaited.
- The typecheck of all API test files.
- Translations have not been read by native speakers.

## Decisions for the owner

1. **Resolve** is one press for a single alert in every place, and the note is a second choice. The other way was to ask for a note every time.
2. **Dismiss of one alert** asks in a dialog that names it and uses its own route. Bulk dismiss keeps the bar above the list.
3. **Groups below three alerts** resolve without a question, as in the list.
4. **After a 409** the drawer stays open and shows the current state. It used to close.
5. **The device's Alerts tab** uses the same actions and words, because it shares the hook.
6. **Recorded feedback on a group** is gone after a reload. Keeping it needs a field from the server.
7. **English in root cause analyses** needs work on the server.
8. **The heading on `/alerts/correlations`** sits close under the tabs, as before this change. Left alone.

One private note for the orchestrator: `apps/web/src/components/alerts/CorrelatedAlertGroups.tsx`.
