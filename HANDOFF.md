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

## Why the health table is not a `DeviceListView`

A row is one backup, not one device. A device that Breeze and a provider both back up has two rows, and a provider reports machines and Microsoft 365 or Google Workspace accounts that are no Breeze device at all. A device list could show neither. So it is the shared `ObjectList`. No action runs on several of these rows, so rows have no checkbox (the finding's "rows cannot be selected" stays so on purpose). `no-new-device-tables.test.ts` is green without a new exception.

## Needs the API

- **F35:** `GET /backup/bmr/tokens` does not return `targetConfig`. The page shows and searches the target only for a token that was made, loaded or refreshed in this visit. With the field in the list answer, the page needs no further change.
- **F42:** `GET /backup/health/devices` has no sort parameter and pages by name. The page now reads 200 rows at a time (the most the server gives) and offers sorting only once all rows are loaded; until then the headers and a line above the list say so.

## Left

- Parts named in the brief as other work: untouched.
- The token list itself is still a hand-written table with its own filters (it stays in the `no-handwritten-list-search` baseline). Not in a finding.
- Changing from "All organizations" to one organization keeps the address, and so also the page number of the health list; the pager corrects a page past the end.

## Look at in a browser

1. `/backup`, tab Recovery Bootstrap, no tokens: the text "Which way to use" at the top, and the recovery media list below the code form.
2. Same tab: create a recovery code. The code, the line that it cannot be shown again, and the button. Press the button: empty form, focus in the snapshot field, the status of the last recovery stays.
3. Same tab with more than 100 tokens: the line beside the search. Refresh a token that has a target: the row shows it.
4. Same tab: Revoke on a token opens a question with the device and the token id.
5. `/backup`, tab Overview, one organization and all organizations: sort by Status (worst first), open "Backup tab" of a row, Columns; at 390 px the cards.
6. Overview with more than 200 rows: the line with "Load more", headers not sortable until all rows are loaded.

## Review

Review run: in-session reviewer subagent

It read `git diff origin/main...HEAD` and reported 7 points:

- Fixed: the target is not in the list answer (the tests had made it up); the revoke question could be closed while its request ran and then close the one for another token; sorting over a part of the rows; the code stayed in a second place of the component's memory; a long target made the row very tall.
- Not changed: the search also finds a token by its snapshot id and device id when a name is shown instead (useful for pasted ids), and does not search dates; the page number noted under "Left".

## Checks

| Check | Result |
|---|---|
| `vitest src/components/backup` | 59 files, 1757 passed |
| `vitest src/components/shared src/lib/i18n src/locales` | 156 files, 2528 passed |
| `vitest src/lib/__tests__` | 54 files, 869 passed, 1 todo |
| `eslint src` (web) | clean |
| `pnpm pre-pr`, complete, after the last code change | 62 passed, 0 failed, 0 skipped (includes `astro check` for web and docs; no API type check, as no API file changed) |

**Seen red first:** the new tests of F35, F36 and F37 (13 failed before the change), the new tests of F42 with the adapted ones (42 failed before the change), and the revoke question (fails without the guard). Two of the tests are guards that did not need a change to hold: "leaves the code in no storage, address or log" failed only because the button was missing. The tests for the target were rewritten after the review and were not seen red in their new form; nor was the one for "sorting once all rows are loaded".

**Refused calls:** none.

## Not verified

- No run against a real API or database. The two views were drawn at 390, 1024 and 1280 px on a temporary page with made-up data: nothing pushed the page sideways and no hydration error appeared. That was before the last commit; the full `/backup` page with menu and tabs was not opened.
- Playwright: no spec was found that uses the changed controls; none was changed or run.
- The API unit suite and the whole web suite are left to CI.
- The translations were not read by native speakers.

## Decisions for the owner

- **Partly loaded health list:** no sorting until all rows are loaded, instead of an order that covers a part. A server sort would lift this.
- **Columns:** all columns are shown at first, as before; from 1280 px down the table scrolls inside its own frame. A shorter default could be chosen.
- **Leaving the tab with an open code:** the code is lost, and the text beside it says so. There is no question on leaving.

## Release note

Backup: the Recovery Bootstrap tab says which way to rebuild a machine fits which case, and a new button closes a recovery code and starts the next one. The backup health list can be sorted and links to each device and its Backup tab.

## Pull request text

Title: `fix(web): recovery codes, recovery guidance and the backup health list`

```
Refs #14986, #14905

## What changes

- **Recovery codes (F37):** a code stays readable until it is closed. A button closes it and starts the next one with an empty form. Reading the snapshots again no longer takes a shown code off the screen.
- **Which way to use (F36):** the Recovery Bootstrap tab says at the top which of the two ways to rebuild a machine fits which case. The recovery media stand under the code form and need no selected token. The lookup by ID says what it is for.
- **Token search (F35):** compares the words that the row shows, and says beside the field when not all tokens are loaded. A token's target is shown and searched where the page knows it; the list answer does not carry it.
- **Backup health (F42):** on the shared list, with sorting, column choice, phone cards and links to the device and its Backup tab. A failed read offers Retry. Sorting is offered once all rows are loaded.
- The question before a token is revoked names the token and its device.

The health list is an `ObjectList` and not a `DeviceListView`: a row is one backup, so a device can have two, and a provider reports machines and cloud accounts that are no Breeze device.

F27 (steps of the file restore) was fixed already in #15611.

Settings: none added.

## Evidence

| Check | Result |
|---|---|
| `vitest src/components/backup` | 59 files, 1757 passed |
| `vitest src/components/shared src/lib/i18n src/locales` | 156 files, 2528 passed |
| `vitest src/lib/__tests__` | 54 files, 869 passed, 1 todo |
| `eslint src` (web) | clean |
| `pnpm pre-pr`, complete, after the last code change | 62 passed, 0 failed, 0 skipped (includes `astro check` for web and docs; no API type check, as no API file changed) |

## Not verified

- No run against a real API; the two views were drawn at 390, 1024 and 1280 px with made-up data.
- No Playwright spec uses the changed controls; none was run.
- The API unit suite and the whole web suite are left to CI.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5Mjyy81L7X8TNkVdPrm
```
