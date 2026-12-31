# Handoff: backup pages on the shared list

Branch `fix/backup-vault-sql-verification`. **No pull request was opened, as the brief asks**; its text stands below.

## Round 2: the nine points of the independent review

| # | point | result | note |
|---|---|---|---|
| 1 | SQL Server, Backup Now: the mark went while the backup ran | fixed | The mark stays until the job has ended, read with `GET /backup/jobs/:id` (organization read, or backup read in one's own organization): every 10 s for five minutes, then once a minute, about two hours in all, paused while the tab is hidden, stopped on leaving. Then: "not known here any more", with the link to the job. The same after an unanswered start that names a job. 403: "started and still running", no further read. The text says queued, started or finished (200). |
| 2 | Checks of one device: reading ended too early or never | fixed | Reads until the started check (by its id) has ended, also after a failed first read. Only rows that the list shows keep it going. One read at a time, paused while hidden, 3 s for two minutes, then 15 s, about half an hour; then it says that it stopped, with "Read again". |
| 3 | Vault form: an unreadable 2xx counted as saved | fixed | The answer must name the vault. Otherwise the text stays, the window says that the outcome is not known, and the list is read again; for a new vault it says to look there first. The form now also outlives a list read that fails or is refused. |
| 4 | Vault form: Back, another tab and a reload dropped the text | fixed | `useUnsavedForm` in the form, `useUnsavedForms` in `BackupDashboard.tsx`, as on the settings pages. No shared file changed. |
| 5 | Messages of the former organization | fixed | Vault sync, activate, deactivate and save, SQL Server discovery, and starting a check say nothing once the header shows another organization; this covers the messages of `runAction` itself (`orgOfAction.ts`). |
| 6 | Recent Failures without a total | fixed | Shows `--`, opens nothing, and the list offers no order and says why. |
| 7 | Databases drawer and Back | fixed | Opening adds a history entry, closing takes it back. A link opened directly is closed by rewriting the address. |
| 8 | Editing a vault without `devices:read` | fixed | An edit loads no device list; the device is named from the row. |
| 9 | `backup/sql-server.mdx` | fixed | Names what the list and the drawer show, and says that a backup can wait for another one on the device. |

All nine points held in the code.

**Round 2, seen red:** against the code before it, 35 tests of the vault, verification and leaving suites failed, 12 of the SQL Server suite, and 1 for the refused discovery. The early release was corrected in the test that expected it. After the in-session review 4 more tests: 2 seen red on the code before the fix, 2 with the guard taken out. The tests for the second press of Close, for a link opened directly and for leaving the SQL Server page passed on the old code too: they keep what was right. The test of the 404 answer came after its code and was not seen red.

**Round 2, decisions for the owner**

1. A backup may run up to 24 hours; the page follows it for about two hours and then gives up. After that Backup Now is offered again, with the notice beside it.
2. A person who may not read the job keeps the mark until the page is opened again, because its end cannot be seen.
3. After an unanswered start the mark says "running" although only the job knows; the notice beside it says that the start is not known.

**Round 2, review:** in-session reviewer subagent, four findings of low severity, all fixed: an unknown save that nobody was told of after leaving the form, an unanswered start without a message in a narrow case, an answer used after the page was left, and a read that never ends.

---

## Findings of the first round

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Vault tab | F44, tiles open nothing | fixed | Total opens the whole list, Errors opens it filtered to Failed. A tile that counts 0 is text. Size counts bytes, not rows, and stays text. |
| 2 | Vault tab | SF5, table by hand | fixed | `ObjectList` with search, status filter, sorting, column choice, pages and cards. |
| 3 | Vault form | SF8 and SF3, window by hand, partly English | fixed | Shared `Dialog`; closing with changes asks (`useDiscardGuard`); a failed save keeps the text and says why in the window; every text in 8 languages. |
| 4 | SQL Server tab | SF5, two nested tables and an own search | fixed | List of instances, databases in a drawer (reason below). `q` and `instance` in the address are kept. |
| 5 | Verification tab | SF5, two tables by hand, cut at 50 | fixed | Two lists with prefixes `failures` and `readiness`. A cut list says "the newest 50 of N" and offers no order. A sentence about the cut existed on `main` for the failed checks (`BackupVerificationOverview.tsx`, `failuresShown`); the order and its reason are new. |
| 6 | Verification tab | F44, tiles that open nothing | was fixed already | Seen in `BackupVerificationOverview.tsx` on `main` (`CountToList`): Low Readiness and Recent Failures lead to their list when it holds exactly the counted rows. Average and High Readiness count nothing that a list below shows, so they stay text by the rule in the brief. |
| 7 | Verification of one device | SF5 and SF6, table by hand, no `runAction` | fixed | List with prefix `checks`. Started, refused with the reason, ended at once and "no answer came" are each announced. |
| 8 | Encryption keys | SF5, table by hand | fixed | The component **is** shown: Encryption tab, only while the preview feature `backup_client_encryption` is on. |

## Asked for and where it stands

- Shared list on all named pages: done. Address, reload and Back: each list keeps its state under its own prefix. Tests cover the reload and, for the databases drawer and the vault form, Back; not tried in a browser.
- Nothing of the former organization after a switch: done for vaults, verification and encryption keys (`key` in `BackupDashboard.tsx`; SQL Server had it); messages: round 2, point 5.
- Permissions: Sync, Discover, Backup Now and starting a check are offered with `devices:execute`; add, edit, activate and deactivate a vault with `organizations:write`, as the routes ask.
- Baselines: `VaultConfigDialog.tsx` left `no-fixed-inset-overlay.txt`, `MssqlDashboard.tsx` left `no-handwritten-list-search.txt`; two dead keys left `humanizedKeyBaseline.json`. None added.
- Documentation corrected: `backup/vault.mdx`, `backup/sql-server.mdx`, `backup/verification.mdx` named buttons, a type choice and a confirmation that do not exist.

## Why a drawer for the databases of an instance

The shared list has no expandable row (its extra line under a row is documented for "3 hidden" only), and `components/shared/**` was not to be changed. Hyper-V, a tab beside it, opens its details in a drawer too. The number of steps is the same: one press opens the databases, one more starts the backup. A running backup stays marked in the list ("Backup running: AppDb") and in the drawer until its job has ended.

## Deviations

- The vault Errors tile counts vaults whose shown status is Failed. An **inactive** vault with an old failure counts as Inactive, so tile, filter and status agree.
- Edit, Activate, Deactivate (vault) and Discover (instance) are in the row menu; Sync and Databases stay in the row.
- Starting a check still has no question before it, as today. Its error is now a toast, no longer a line in the page.
- Found in review and fixed with finding 7: the history of a device was read only once more after a check started; now it is read until the check ends.
- `DeviceVaultStatus.tsx` and `MssqlBackupChains.tsx` are unchanged: no finding names them.

## Needs the API

Nothing blocked a finding. The list of one device's checks has no total, so the page can say "the newest 50" but not of how many.

## Left

- Nothing of the eight findings and the nine points.
- On the device page the keys of the check list (`checks.*`) stay in the address after a change of the tab, like those of other prefixed lists there; `DeviceDetails.tsx` was not in the brief.
- French uses two words for a vault in older texts; the new ones follow the form.

## Checks

| check | result |
|---|---|
| `vitest run src/components/backup src/components/devices/deviceRecordLanguage` | 1902 passed, 63 files |
| `vitest run src/components/shared src/lib/__tests__ src/lib/i18n src/locales` | 3567 passed, 1 todo, 216 files |
| `eslint src/components/backup` | clean |
| `pnpm pre-pr` (with `astro check` of web and docs, and eslint) | 62 passed, 0 failed, 0 skipped |

`pnpm pre-pr` and eslint ran on the final code; `pre-pr` on the branch tip with `origin/main` merged. The two vitest rows ran just before the last merge of `main`, which changed no file of theirs. API contract tests were not run: nothing they read changed.

### Seen red first (first round)

- Vault list and form: 20 new or changed tests failed on the old code (no list, menu, tile link, dialog role, discard question, alert in the window, translations, order of answers).
- Organization switch: 3 failed (no second read after the switch).
- SQL Server: 5 failed (no table with that name, no drawer).
- Verification: 9 failed. The test for a late older answer was seen red by taking the guard out.
- Encryption keys: 3 failed.
- After the review: 5 failed on the code before the fixes. The polling test first passed on the old code, was corrected, and then failed on it.

## Not verified

- **No browser**: layout at 390, 1024 and 1280 px, focus after a tile, and Back were not looked at.
- The whole web and API suites (left to CI). Playwright was not run; no spec uses a changed control.
- Translations were written with care but not read by native speakers.

## For a look in a browser

| page | state that shows the change |
|---|---|
| Backup > Vault | one failed, one never synced and one inactive vault: press Errors, sort by Size, open the row menu; at 390 px the cards |
| Vault form | type a path, then Escape, Back, another tab and a reload: the question each time; save while the API refuses: the reason in the window; edit as a user without `devices:read`; German |
| Backup > SQL Server | two instances and a search: Databases, then Back; Backup Now, close the drawer while it runs: the mark until the job ends; two backups on one device: "queued" |
| Backup > Verification | a read that fails in part: `--`; more than 50 failed checks: the sentence, no sorting; fewer: the tile leads to the list |
| Device > Backup, at the end | start an integrity check: toast, then Running until it ends; a user without `devices:execute` |
| Backup > Encryption | with the preview feature on and two keys |

## Review of the first round

Review run: in-session reviewer subagent. No high finding, two medium, five low; all seven fixed (history stops being read, a claim that the history was read again, exactly 50 checks called a part, a wrong place in the documentation, reload tests that could pass through the stored preference, no Retry for the device of a saved vault, advice to run a check for people who may not). Left as optional: the instance search does not look in the device name (it says so), and an error of a later instance read stands behind the open drawer.

No call was refused that the work needed.

## Decisions for the owner (first round)

1. Encryption keys: converted although only a preview shows the page. Revert commit `feat(web): encryption keys on the shared list` if the page is to go.
2. Should an inactive vault whose last sync failed count as an error? Now it does not.
3. Should High Readiness open a list? That needs a list of all devices with a score on the tab.

## Pull request text

Title: `feat(web): backup vaults, SQL Server, verification and encryption keys on the shared list`

```markdown
## Summary

- Vaults, SQL Server instances and their databases, failed checks, low-readiness devices, the checks of one device and encryption keys use `ObjectList`: sorting, column choice, pages, cards on a phone, state in the address.
- The vault form uses the shared `Dialog` and is translated. It asks before typed text is dropped, also by Back, another tab or a reload, says why a save failed, and keeps the text when no readable answer came. Editing needs no device list.
- A SQL Server backup stays marked until its job has ended; the page says whether it was queued, started or finished. Back closes the databases of an instance.
- Starting a check goes through `runAction` and says what became of it; the history is read until the check ends, more slowly after a while, and the page says when it stops.
- An outcome is not announced over another organization than the one it belongs to.
- A list that holds only a part, or whose total is not known, says so and offers no order. Vault tiles open exactly the rows they count.

## Linked Issues

Refs #14986, #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the backup pages and the end of the device's Backup tab

## Type of Change

- [x] New feature

## UI statement (`docs/agents/ui-coherence.md`, section 6)

- Page type: lists inside existing tabs; no new page. Rows are vaults, instances, databases, checks, readiness scores and keys, so none is a device group.
- Shared parts: `ObjectList`, `FilterBar`, `DeviceCell`, `EntityLink`, `Drawer`, `Dialog`, `useDiscardGuard`, `useUnsavedForms`, `ConfirmDialog`, `EmptyState`, `ErrorState`, `MissingValue`.
- Handwritten tables, overlays, tab strips, search boxes and formatters added: 0. Removed: 7 tables, 1 overlay, 1 search box.
- New nouns: none.

## Testing

| check | result |
|---|---|
| `vitest run src/components/backup src/components/devices/deviceRecordLanguage` | 1902 passed, 63 files |
| `vitest run src/components/shared src/lib/__tests__ src/lib/i18n src/locales` | 3567 passed, 1 todo, 216 files |
| `eslint src/components/backup` | clean |
| `pnpm pre-pr` (with `astro check` of web and docs, and eslint) | 62 passed, 0 failed, 0 skipped |

Review run: in-session reviewer subagent, twice. Seven and four findings, all fixed.

### Not verified

- Not looked at in a browser: layout at 390, 1024 and 1280 px, Back, focus after a tile.
- Left to CI: the whole web and API suites, integration suites, Playwright (no spec uses a changed control).

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXFPPcpFxS3B6cWbWh2
```

## Release note

Backup: vaults, SQL Server instances, failed checks and the checks of a device can be sorted, paged and arranged by column; the vault form warns before it drops changes, a SQL Server backup stays marked as running until it has ended, and starting a check says what became of it.
