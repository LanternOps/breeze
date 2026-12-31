# Handoff: Backup pages, the list of recovery codes and the file browser

## Round 2

| # | point | result | note |
|---|---|---|---|
| 1 | Search and the address | fixed | a) A secret that the address already holds is taken out in place, with the same line as for a pasted one. Text that starts like a token goes at once; text that only looks like a code or a part of a token goes once the list is read, because a device can be called so. b) The exemption compares with names, IDs and the snapshot only. c) A run of 32 or more hexadecimal characters counts as a secret unless it is in one of those. A complete token of 64 counts always. d) The field is emptied (new `key` for the bar) and keeps the focus. |
| 2 | Revoke | fixed | The route (`apps/api/src/routes/backup/bmr.ts`, `DELETE /bmr/tokens/:id`) answers `{ id, status: 'revoked' }`. Anything else is the unknown outcome: the token is read again. An answer to that read, or to Refresh, about another token is not taken either. |
| 3 | After Preview | fixed | The status follows the rule of the route; a used and completed token stays "used". The row, the filter "In use" and the reason beside Create bundle agree. |
| 4 | Folder in the search result | fixed | Such a folder can hold files: the agent records an entry also for a folder with its own mode, owner or attributes (`dirNeedsEntry` in `agent/internal/backup/backup.go`), and a selected folder restores all beneath it (`backupSelectedPaths.ts`). The search gives no number, so the page reads it from the listing of the parent folder. If it cannot be read, the page asks and says so. |
| 5 | Link to a later page of a filtered list | fixed | Reads on until the filtered page is filled, all is loaded, or the limit of ten reads is reached. The pager cannot leave out its total, so a line below it says that the numbers count only the loaded tokens. |
| 6 | Late Preview | fixed | The same for Create token and "Load by ID". A new token that is not opened is named in the message, with how to reach it. |
| 7 | Create bundle | fixed | "This bundle is ready already. It was not built again." or "The recovery bundle is being built." The answer does not tell a new build from one already on its way, so the second text holds for both. |
| 8 | Tests | done, one part left | Restored: the number of filtered rows. Added: a double click on the revoke question sends one request. Left: the description of the search field, see "Left". |

## Round 1

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | Backup, Recovery Bootstrap | SF5, handmade table without sorting, column choice or pages | fixed | Uses `ObjectList` and `FilterBar`. While only a part of the tokens is loaded the list says so, and offers no order. |
| 2 | Backup, Recovery Bootstrap | SF6, code actions outside `runAction` | fixed | Refresh, Preview, Create bundle and Revoke. No answer means "not known", and the token or the bundles are read again. Create token and "Load by ID" belong to parts the brief leaves: left, other work. |
| 3 | Backup, Recovery Bootstrap | SF7, reload loses filters and search | fixed | Search, filters, order, page and open token are in the address under `tokens.`. |
| 4 | Backup, Recovery Bootstrap | SF8, handwritten questions or windows | was fixed already | On main, `RecoveryBootstrapTab.tsx` had no `window.confirm` and no `fixed inset-0`, and stood in neither baseline. Revoke already asked with `ConfirmDialog`. |
| 5 | Backup, Snapshots | SF8, large folder asks with `window.confirm` | fixed | `ConfirmDialog` with the name of the folder and the number of files. Opening another folder or backup drops the question and selects nothing. |
| 6 | Backup, Snapshots | SF5, handmade search result with its own selection | left | See "Left". |

## What the brief asked, and where it stands

- Move the list into its own file without a behaviour change: done, first commit (`6f3851b8ba`). At that commit alone the guard `no-handwritten-list-search` is red, because the search box changed file; the second commit removes the search box and its baseline line.
- One commit per page: one for each page, plus the move, one commit with the fixes from the review and one for round 2.
- Web only; `apps/api`, `packages/`, `components/shared/**` and `components/layout/**` untouched: done.
- Baselines only shrink: done, two lines removed (`no-handwritten-list-search.txt`, `no-window-confirm.txt`), none added.
- Eight locales: done, 12 unused keys removed.
- Newest main merged before the last push: done, as a merge commit.

## Look at these in a browser

1. Backup, Recovery Bootstrap, with several tokens: search, choose a filter, sort by Device, press View, reload. All of it comes back, and the details stand below the list.
2. The same with more than 100 tokens: the note beside the search, no sorting, "Load more".
3. The same page at 1024 px with the sidebar open: token IDs wrap over about six lines, which makes tall rows. Nothing is covered.
4. Create a token, then paste its plaintext into the search: the page says that this is a secret, and the address stays without it.
5. Block the network, then Revoke: a warning that the outcome is not known.
   Preview a new token and press View on another one before it ends: the other one stays open.
6. Backup, Snapshots, a folder with more than 1,000 files: tick it, then Cancel, then again with Select folder. The same for a folder found by the search, for the tick and for "Restore this folder".

## Deviations

- The details of the open token moved below the list, which now has the full width. The lookup by ID stands beside the form. The content of both is unchanged.
- Pressing a row no longer opens it: View does. The open row says "Details shown below".
- Refresh, Preview and Revoke are in the menu of the row.
- "Restore this folder" in the search result is a button, not a link: opened in a new tab, a link would pass the question.
- The texts for an unknown outcome say "No usable answer came", because they also cover an answer that cannot be read.
- A token whose time is up is shown as Expired, also when the server still sends another status.
- "Created" is a new column, hidden by default: with it, Expires went under the row actions at 1024 px.
- The number beside the filters is gone; the pager gives the number of filtered rows, and the heading the number loaded.
- The note about the incomplete list stands beside the search box but is no longer its accessible description: `FilterBar` has no option for that.
- With more than 100 tokens, an order in the address counts again only once all are loaded.
- After a change of organization, an action begun in the former one shows no message, also when it failed.

## Checks

- `npx vitest run src/components/backup src/components/shared src/lib/__tests__ src/lib/i18n src/locales` in `apps/web`: 275 files, 5,428 passed, 1 todo, 0 failed.
- `pnpm pre-pr` after the last code change: 61 passed, 0 failed, 0 skipped. This includes `astro check` for the web app.
- `npx eslint src/components/backup`: no findings.
- Browser look in round 1 (Chromium, made-up answers) at 390, 1024 and 1280 px: no sideways push, row actions in view, View brings the details into view, reload keeps the address, no page errors.
- Docs searched for the changed controls (`apps/docs/src/content/docs`): no text to correct.
- Main moved by two commits after the last merge. They change other pages (the device policies tab, with its texts and palette entry), and merge without a conflict.

Seen red first, round 2: 24 cases of the token list and 7 of the file browser before the change (5 of the 24 only for changed texts). The double click test was green from the start; with both guards against a second press taken out it was red. Taken out one at a time, these also turned a test red: the check that nothing else was opened, the comparison with names only, and the check of a late folder count.

Seen red first, round 1:

- The new list tests before the list existed: 23 of 23 (no table "Token catalog").
- The folder question: 4 of 4 (no dialog).
- The review findings: 10 of 11 new cases. The eleventh, a refused Refresh or its success after an organization change, was green already.
- Eight behaviours broken on purpose, one at a time. For the token list all six turned a test red: reading on to the named page, the reason on a 401, the unknown outcome, the secret in the search, the order of a part, and the expired status. For the folder question, removing the folder check turned its test red. Removing the check of the backup did not: the change of backup also clears the folder list, so the other check covers it.

## Not verified

- No run against a real server: the browser look used made-up answers.
- The changes of round 2 were not looked at in a browser; tests in jsdom cover them.
- No Playwright spec was run. None names a control that changed.
- The complete API and web unit suites, integration tests and agent tests were not run here: left to CI.
- The translations were not read by native speakers.

## Decisions for the owner

- Is it right that a late answer after a change of organization says nothing, also when it is a failure? The brief says to drop late answers, so it does.
- Should the token ID be shortened in the list at narrow widths? It is shown whole, as before.

## Refused calls

None.

## Review

Round 2 implements the points of an independent review; no further reviewer ran on it.

Round 1: Review run: in-session reviewer subagent. It reported four findings, all confirmed and fixed with tests:

1. Late answers still showed messages after a change of organization.
2. A 200 answer that cannot be read was called a success by Refresh and Preview (and by Create bundle, found while fixing).
3. Sorting was offered when the first read of the list had failed and a linked token was shown.
4. A device whose name looks like a one-time code could not be searched.

One private note for the orchestrator: `apps/web/src/components/backup/RecoveryTokenList.tsx`.

## Pull request

None: the brief says that the orchestrator opens it. Branch: `fix/backup-codes-and-file-browser`.

## Needs the API

- Search and order over all tokens when there are more than 100: `GET /backup/bmr/tokens` takes neither.

## Left

- Finding 6. The search result and the folder tree share one set of chosen paths. `ObjectList` keeps its selection to itself: it can neither start from chosen rows nor be set from outside, so a file chosen in the tree would not be chosen in the result. It also needs a source that pages by cursor without a total. `components/shared` was out of scope. The two baseline lines for `SnapshotBrowser.tsx` (search and selection) stay.
- The description of the search field by the note about the incomplete list. `FilterBar` and its search box take no `aria-describedby`, and `components/shared` was out of scope. The note stands directly below the field.
- The messages of Create token and "Load by ID": other work.

## Pull request text

Title: `fix(web): backup: the list of recovery tokens and the question for a large folder`

````markdown
## Summary

- The list of recovery tokens is a shared list now: sorting, column choice, pages, phone cards. Search, filters, order, page and open token stay in the address, so reload and Back bring them back. While only a part of the tokens is loaded, the list says so, also for its page numbers, and offers no order. A link to a later page of a filtered list reads on until that page is filled.
- Refresh, Preview, Create bundle and Revoke go through `runAction` and say how they ended. A request without a usable answer is called neither a success nor a failure: the page says that the outcome is not known and reads the token or the bundles again. Create bundle says whether the bundle is ready already or being built. A late answer does not take the place of a token opened meanwhile.
- The file browser asks with `ConfirmDialog` before a folder of more than 1,000 files is chosen, with its name and the number of files. When another folder or backup is opened meanwhile, nothing is chosen. A folder found by the search asks in the same way, for the choice and for its restore.

The plaintext of a token gets into no row or message. A search that holds it is refused and leaves the address, also when a link brought it. Request paths and bodies are unchanged.

## Linked Issues

Refs #14986, #14905

These are parts of both. The search result of the file browser keeps its own list: the shared list cannot share its selection with the folder tree.

## Merge Danger

**Door:** two-way

**Blast radius:** two tabs of the Backup page

## Type of Change

- [x] Bug fix

## UI coherence (section 6)

- Page type: no new page; a list inside an existing tab.
- Shared parts: `ObjectList`, `FilterBar`, `ConfirmDialog`, `EmptyState`, `ErrorState`, `LoadingState`, `useHashParam`, `runAction`.
- Handwritten tables, overlays, tab strips, search boxes and formatters added: 0. Removed: one table, one search box, one `window.confirm`.
- New nouns: none.

## Testing

- `npx vitest run src/components/backup src/components/shared src/lib/__tests__ src/lib/i18n src/locales` in `apps/web`: 275 files, 5,428 passed, 1 todo, 0 failed.
- `pnpm pre-pr` after the last code change: 61 passed, 0 failed, 0 skipped. This includes `astro check` for the web app.
- `npx eslint src/components/backup`: no findings.
- Browser look in round 1 (Chromium, made-up answers) at 390, 1024 and 1280 px: no sideways push, row actions in view, View brings the details into view, reload keeps the address, no page errors.

Not verified: no run against a real server (the browser look used made-up answers and came before the last changes), no Playwright spec run (none names a changed control). The complete API and web unit suites, integration tests and agent tests are left to CI.

pt-BR strings are machine-drafted pending native review
es-419, fr-FR, fr-CA, de-DE, and it-IT strings are machine-drafted pending native review

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbutRfKpErM9pivR7xz3
````

## Release note

- Backup, Recovery Bootstrap: the list of recovery tokens can be sorted, filtered and paged, keeps its view on reload, and each action says how it ended, also when no answer came.
- Backup, Snapshots: choosing a folder with more than 1,000 files, also one found by the search, asks in a dialog that names the folder and the number of files.
