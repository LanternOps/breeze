# Handoff: backup recovery codes, file restore steps, health table

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/backup` | F27: "Start restore" grey without a reason, steps in any order | was fixed already | On `main` since 319d2c5c (#15611). `RestoreWizard.tsx`: step buttons are disabled with the reason as title (line 783), and `restore-missing` says beside the button what is missing (line 1139). Tests "the steps (F27)" in `RestoreWizard.test.tsx`. No change made. |
| 2 | `/backup` | F35: token search compares only the device id | fixed; target of listed tokens needs the API | Name and host name were fixed on `main` already. New: the search compares the shown words for type and status, and the target where the page knows it; a line beside the search says when not all tokens are loaded. |
| 3 | `/backup` | F36: two ways to rebuild a machine and a lookup, no word on which to use | fixed | A short text at the top, from `bare-metal-recovery.mdx`. The lookup says what it is for. The recovery media stand under the code form and no longer need a selected token. |
| 4 | `/backup` | F37: the form is gone after a code is made | fixed | "Close this code and create another" clears the code and gives an empty form. Also fixed: reading the snapshots again, with no tokens in the list, took the whole tab and a shown code off the screen. |
| 5 | `/backup` | F42: health table is a list of its own | fixed; sorting of a partly loaded list needs the API | Shared `ObjectList` with sorting, column choice, pages, phone cards, links to the device and its Backup tab. |

| finding | result |
|---|---|
| F27 | was fixed already |
| F35 | fixed (one part needs the API) |
| F36 | fixed |
| F37 | fixed |
| F42 | fixed (one part needs the API) |

**Pull request:** none, as the brief asks. Branch `fix/backup-recovery-and-health`.

## Round 2

| # | point | result |
|---|---|---|
| 1 | A revoked token can look active again | Fixed. Requests are followed for each token (`useTokenRequests.ts`): an answer older than the token's newest change is dropped, and buttons are held by that token's own requests only. Also for Preview (no sign-in after a revoke) and for the bundles of a revoked token. |
| 2 | Rows of the old filter under the new one | Fixed. Organization and filters are compared; until the answer is there the list shows its loading state, with a placeholder where the counts stand. Reading the same list again keeps the rows. |
| 3 | A cut token list looks complete | Fixed. Different tokens loaded are compared with the server's total, and the filter count names the total. "Load more" reads from the start when the end brought nothing new. The wrong test is corrected. |
| 4 | More health pages | Fixed. (a) The stale notice stays while any page on screen is stale. (b) A row that comes twice appears once, with the newer values. (c) When a kept order applies with the last page, a line above the list says so and names the column. |
| 5 | Actions that can only be refused | Fixed. Preview and Create bundle of a revoked, expired or used token are held with the reason; Create bundle also when the snapshot is gone or a recovery uses the token. Create token, Revoke, Create bundle and Create recovery code are held with a reason by the permission that the route asks for (`usePermissions`). |
| 6 | First row without a link | Fixed in the name cell: a name without a link can take the focus. `useRovingRows.ts` is untouched. |
| 7 | A reload loses the filters | Fixed. `health.state`, `health.source`, `health.search` and `health.all` stand in the address. A list opened on a later page reads the pages it needs, ten at most, and then shows the last page there is. |
| 8 | Guidance contradicts the form | Fixed. The guidance names the type to choose, in all eight locales. The type starts as Bare metal for a snapshot marked Bare-metal restorable, else as Full, and stays what the person chose. |

**Seen red (Round 2):** 9 health tests (points 2, 4, 6, 7) and 19 recovery tests (points 1, 3, 5, 8) failed before the change. The test for a token made while the list is read was written after the code and seen red with that code taken out. Guards that passed from the start: no order line without a kept order; unknown filter values in the address; a role that may do both sees nothing held. One check was added after the code and not seen red: a blank after the search reads nothing new.

**Not verified (Round 2):** no real API. On a temporary page with made-up data at 390, 1024 and 1280 px: no sideways scroll, no hydration error, filters kept over a reload, and (1024 and 1280 px) the order line after the last page. The role reasons and the revoke races were seen in tests only. Translations not read by native speakers. No further reviewer round, as asked.

Commit `d010f4a76c` holds one failing new test (its made-up answers were incomplete); `fa0394eb72` completes it.

## Why the health table is not a `DeviceListView`

A row is one backup, not one device. A device that Breeze and a provider both back up has two rows, and a provider reports machines and Microsoft 365 or Google Workspace accounts that are no Breeze device at all. A device list could show neither. So it is the shared `ObjectList`. No action runs on several of these rows, so rows have no checkbox (the finding's "rows cannot be selected" stays so on purpose). `no-new-device-tables.test.ts` is green without a new exception.

## Needs the API

- **F35:** `GET /backup/bmr/tokens` does not return `targetConfig`. The page shows and searches the target only for a token that was made, loaded or refreshed in this visit. With the field in the list answer, the page needs no further change.
- **F42:** `GET /backup/health/devices` has no sort parameter and pages by name. The page now reads 200 rows at a time (the most the server gives) and offers sorting only once all rows are loaded; until then the headers and a line above the list say so.

## Left

- Parts named in the brief as other work: untouched.
- The token list itself is still a hand-written table with its own filters (it stays in the `no-handwritten-list-search` baseline). Not in a finding.
- Changing from "All organizations" to one organization keeps the address, and so also the filters and the page number of the health list; the pager corrects a page past the end.

## Look at in a browser

1. `/backup`, tab Recovery Bootstrap, no tokens: the text "Which way to use" at the top, and the recovery media list below the code form.
2. Same tab: create a recovery code. The code, the line that it cannot be shown again, and the button. Press the button: empty form, focus in the snapshot field, the status of the last recovery stays.
3. Same tab with more than 100 tokens: the line beside the search. Refresh a token that has a target: the row shows it.
4. Same tab: Revoke on a token opens a question with the device and the token id.
5. `/backup`, tab Overview, one organization and all organizations: sort by Status (worst first), open "Backup tab" of a row, Columns; at 390 px the cards.
6. Overview with more than 200 rows: the line with "Load more", headers not sortable until all rows are loaded. Sort, change a filter and load the rest: the line that names the order.
7. Overview: set filters and reload; press Tab into a list whose first row is a provider's.
8. Recovery Bootstrap: an expired token (Create bundle held); a snapshot that is not Bare-metal restorable with the type Bare metal; the tab as a role that may only read backups.

## Review (Round 1)

Review run: in-session reviewer subagent

It read `git diff origin/main...HEAD` and reported 7 points:

- Fixed: the target is not in the list answer (the tests had made it up); the revoke question could be closed while its request ran and then close the one for another token; sorting over a part of the rows; the code stayed in a second place of the component's memory; a long target made the row very tall.
- Not changed: the search also finds a token by its snapshot id and device id when a name is shown instead (useful for pasted ids), and does not search dates; the page number noted under "Left".

## Checks

| Check | Result |
|---|---|
| `vitest src/components/backup` | 59 files, 1788 passed |
| `vitest src/lib/i18n src/locales src/lib/__tests__` | 107 files, 1861 passed, 1 todo |
| `vitest src/components/shared` | 103 files, 1536 passed |
| `eslint src` (web) | clean |
| `pnpm pre-pr`, complete, after the last code change | 62 passed, 0 failed, 0 skipped (includes `astro check` for web and docs; no API type check, as no API file changed) |

**Seen red first (Round 1):** the new tests of F35, F36 and F37 (13 failed before the change), the new tests of F42 with the adapted ones (42 failed before the change), and the revoke question (fails without the guard). Two of the tests are guards that did not need a change to hold: "leaves the code in no storage, address or log" failed only because the button was missing. The tests for the target were rewritten after the review and were not seen red in their new form; nor was the one for "sorting once all rows are loaded".

**Refused calls:** none.

## Not verified

- No run against a real API or database. The two views were drawn at 390, 1024 and 1280 px on a temporary page with made-up data: nothing pushed the page sideways and no hydration error appeared. The full `/backup` page with menu and tabs was not opened.
- Playwright: no spec was found that uses the changed controls; none was changed or run.
- The API unit suite and the whole web suite are left to CI.
- The translations were not read by native speakers.

## Decisions for the owner

- **Partly loaded health list:** no sorting until all rows are loaded, instead of an order that covers a part. A server sort would lift this.
- **Kept order after the last page:** it applies and a line says so. The other choice, keeping the server's order until a header is pressed, needs a change in the shared list.
- **Ten reads:** a list opened on a page past 2000 rows shows the last page of those.
- **Restore type:** without a chosen snapshot, or with one that is not marked Bare-metal restorable (also: not assessed yet), it starts as Full. Bare metal chosen by hand is held for such a snapshot, as the server takes only marked ones.
- **A token past its time** counts as expired on the page before the server says so.
- **Columns:** all columns are shown at first, as before; from 1280 px down the table scrolls inside its own frame. A shorter default could be chosen.
- **Leaving the tab with an open code:** the code is lost, and the text beside it says so. There is no question on leaving.

## Release note

Backup: the Recovery Bootstrap tab says which way to rebuild a machine fits which case, and a new button closes a recovery code and starts the next one. The backup health list can be sorted, keeps its filters over a reload, and links to each device and its Backup tab.

## Pull request text

Title: `fix(web): recovery codes, recovery guidance and the backup health list`

```
Refs #14986, #14905

## What changes

- **Recovery codes (F37):** a code stays readable until it is closed. A button closes it and starts the next one with an empty form. Reading the snapshots again no longer takes a shown code off the screen.
- **Which way to use (F36):** the Recovery Bootstrap tab says at the top which of the two ways to rebuild a machine fits which case. The recovery media stand under the code form and need no selected token. The lookup by ID says what it is for.
- **Token search (F35):** compares the words that the row shows, and says beside the field when not all tokens are loaded. A token's target is shown and searched where the page knows it; the list answer does not carry it.
- **Backup health (F42):** on the shared list, with sorting, column choice, phone cards and links to the device and its Backup tab. A failed read offers Retry. Sorting is offered once all rows are loaded.
- **Recovery tokens:** the newest state of a token stays on screen whatever order answers arrive in. The list says how many of the server's tokens are loaded until all are there. Actions that a token's state or the role does not allow are held with the reason. The restore type starts as one that the chosen snapshot allows, and the guidance names the type to choose.
- **Health list:** filters stand in the address. While another filter is read, nothing of the one before is shown. A row appears once, the notice about old data covers every page on screen, and the list says when a kept order applies. It works by keyboard from a row without a link.
- The question before a token is revoked names the token and its device.

The health list is an `ObjectList` and not a `DeviceListView`: a row is one backup, so a device can have two, and a provider reports machines and cloud accounts that are no Breeze device.

F27 (steps of the file restore) was fixed already in #15611.

Settings: none added.

## Evidence

| Check | Result |
|---|---|
| `vitest src/components/backup` | 59 files, 1788 passed |
| `vitest src/lib/i18n src/locales src/lib/__tests__` | 107 files, 1861 passed, 1 todo |
| `vitest src/components/shared` | 103 files, 1536 passed |
| `eslint src` (web) | clean |
| `pnpm pre-pr`, complete, after the last code change | 62 passed, 0 failed, 0 skipped (includes `astro check` for web and docs; no API type check, as no API file changed) |

## Not verified

- No run against a real API; the two views were drawn at 390, 1024 and 1280 px with made-up data.
- No Playwright spec uses the changed controls; none was run.
- The API unit suite and the whole web suite are left to CI.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5Mjyy81L7X8TNkVdPrm
```
