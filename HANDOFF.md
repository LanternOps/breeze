# Handoff: Backup pages, the list of recovery codes and the file browser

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
- One commit per page: one for each page, plus the move and one commit with the fixes from the review.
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
6. Backup, Snapshots, a folder with more than 1,000 files: tick it, then Cancel, then again with Select folder.

## Deviations

- The details of the open token moved below the list, which now has the full width. The lookup by ID stands beside the form. The content of both is unchanged.
- Pressing a row no longer opens it: View does. The open row says "Details shown below".
- Refresh, Preview and Revoke are in the menu of the row.
- A token whose time is up is shown as Expired, also when the server still sends another status.
- "Created" is a new column, hidden by default: with it, Expires went under the row actions at 1024 px.
- The number beside the filters is gone; the pager gives the range, and the heading the number loaded.
- The note about the incomplete list stands beside the search box but is no longer its accessible description: `FilterBar` has no option for that.
- With more than 100 tokens, an order in the address counts again only once all are loaded.
- After a change of organization, an action begun in the former one shows no message, also when it failed.

## Checks

- `npx vitest run src/components/backup src/components/shared src/lib/__tests__ src/lib/i18n src/locales` in `apps/web`: 275 files, 5,397 passed, 1 todo, 0 failed.
- `pnpm pre-pr` after the last code change: 61 passed, 0 failed, 0 skipped. This includes `astro check` for the web app.
- `npx eslint src/components/backup`: no findings.
- Browser look (Chromium, made-up answers) at 390, 1024 and 1280 px: no sideways push, row actions in view, View brings the details into view, reload keeps the address, no page errors.
- Docs searched for the changed controls (`apps/docs/src/content/docs`): no text to correct.
- Main moved by three commits after the last merge. They touch none of the folders above and merge without a conflict.

Seen red first:

- The new list tests before the list existed: 23 of 23 (no table "Token catalog").
- The folder question: 4 of 4 (no dialog).
- The review findings: 10 of 11 new cases. The eleventh, a refused Refresh or its success after an organization change, was green already.
- Eight behaviours broken on purpose, one at a time. For the token list all six turned a test red: reading on to the named page, the reason on a 401, the unknown outcome, the secret in the search, the order of a part, and the expired status. For the folder question, removing the folder check turned its test red. Removing the check of the backup did not: the change of backup also clears the folder list, so the other check covers it.

## Not verified

- No run against a real server: the browser look used made-up answers.
- No Playwright spec was run. None names a control that changed.
- The complete API and web unit suites, integration tests and agent tests were not run here: left to CI.
- The translations were not read by native speakers.

## Decisions for the owner

- Is it right that a late answer after a change of organization says nothing, also when it is a failure? The brief says to drop late answers, so it does.
- Should the token ID be shortened in the list at narrow widths? It is shown whole, as before.

## Refused calls

None.

## Review

Review run: in-session reviewer subagent. It reported four findings, all confirmed and fixed with tests:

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
- The messages of Create token and "Load by ID": other work.

## Pull request text

Title: `fix(web): backup: the list of recovery tokens and the question for a large folder`

````markdown
## Summary

- The list of recovery tokens is a shared list now: sorting, column choice, pages, phone cards. Search, filters, order, page and open token stay in the address, so reload and Back bring them back. While only a part of the tokens is loaded, the list says so and offers no order.
- Refresh, Preview, Create bundle and Revoke go through `runAction` and say how they ended. A request without an answer is not called a failure: the page says that the outcome is not known and reads the token or the bundles again.
- The file browser asks with `ConfirmDialog` before a folder of more than 1,000 files is chosen, with its name and the number of files. When another folder or backup is opened meanwhile, nothing is chosen.

The plaintext of a token gets into no row, message or address, also when a person pastes it into the search. Request paths and bodies are unchanged.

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

- `npx vitest run src/components/backup src/components/shared src/lib/__tests__ src/lib/i18n src/locales` in `apps/web`: 275 files, 5,397 passed, 1 todo, 0 failed.
- `pnpm pre-pr` after the last code change: 61 passed, 0 failed, 0 skipped. This includes `astro check` for the web app.
- `npx eslint src/components/backup`: no findings.
- Browser look (Chromium, made-up answers) at 390, 1024 and 1280 px: no sideways push, row actions in view, View brings the details into view, reload keeps the address, no page errors.

Not verified: no run against a real server (the browser look used made-up answers), no Playwright spec run (none names a changed control). The complete API and web unit suites, integration tests and agent tests are left to CI.

pt-BR strings are machine-drafted pending native review
es-419, fr-FR, fr-CA, de-DE, and it-IT strings are machine-drafted pending native review

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbutRfKpErM9pivR7xz3
````

## Release note

- Backup, Recovery Bootstrap: the list of recovery tokens can be sorted, filtered and paged, keeps its view on reload, and each action says how it ended, also when no answer came.
- Backup, Snapshots: choosing a folder with more than 1,000 files asks in a dialog that names the folder and the number of files.
