# Handoff: backup pages on the shared list

Branch `fix/backup-vault-sql-verification`. **No pull request was opened, as the brief asks**; its text stands below.

## Findings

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

- Shared list on all named pages: done. Address, reload and Back: each list keeps its state under its own prefix. Tests cover the reload; Back was not tried in a browser.
- Nothing of the former organization after a switch: done for vaults, verification and encryption keys (`key` in `BackupDashboard.tsx`; SQL Server had it).
- Permissions: Sync, Discover, Backup Now and starting a check are offered with `devices:execute`; add, edit, activate and deactivate a vault with `organizations:write`, as the routes ask.
- Baselines: `VaultConfigDialog.tsx` left `no-fixed-inset-overlay.txt`, `MssqlDashboard.tsx` left `no-handwritten-list-search.txt`; two dead keys left `humanizedKeyBaseline.json`. None added.
- Documentation corrected: `backup/vault.mdx`, `backup/sql-server.mdx`, `backup/verification.mdx` named buttons, a type choice and a confirmation that do not exist.

## Why a drawer for the databases of an instance

The shared list has no expandable row (its extra line under a row is documented for "3 hidden" only), and `components/shared/**` was not to be changed. Hyper-V, a tab beside it, opens its details in a drawer too. The number of steps is the same: one press opens the databases, one more starts the backup. A running backup stays marked in the list ("Backup running: AppDb") and in the drawer, also after the instances were read again.

## Deviations

- The vault Errors tile counts vaults whose shown status is Failed. An **inactive** vault with an old failure counts as Inactive, so tile, filter and status agree.
- Edit, Activate, Deactivate (vault) and Discover (instance) are in the row menu; Sync and Databases stay in the row.
- Starting a check still has no question before it, as today. Its error is now a toast, no longer a line in the page.
- Found in review and fixed with finding 7: the history of a device was read only once more after a check started; now it is read until the check ends.
- `DeviceVaultStatus.tsx` and `MssqlBackupChains.tsx` are unchanged: no finding names them.

## Needs the API

Nothing blocked a finding. The list of one device's checks has no total, so the page can say "the newest 50" but not of how many.

## Left

- Nothing of the eight findings.
- On the device page the keys of the check list (`checks.*`) stay in the address after a change of the tab, like those of other prefixed lists there; `DeviceDetails.tsx` was not in the brief.
- French uses two words for a vault in older texts; the new ones follow the form.

## Checks

| check | result |
|---|---|
| `vitest run src/components/backup src/components/devices/deviceRecordLanguage` | 1845 passed, 61 files |
| `vitest run src/components/shared src/lib/__tests__ src/lib/i18n src/locales` | 3565 passed, 1 todo, 215 files |
| `eslint src/components/backup` | clean |
| `pnpm pre-pr` (with `astro check` of web and docs, and eslint) | 62 passed, 0 failed, 0 skipped |

All on the branch tip, with `origin/main` merged. API contract tests were not run: nothing they read changed.

### Seen red first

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
| Vault form | type a path, press Escape: the question; save while the API refuses: the reason in the window; German |
| Backup > SQL Server | two instances: Databases, Backup Now, close the drawer while it runs, Refresh |
| Backup > Verification | more than 50 failed checks: the sentence, no sorting; fewer: the tile leads to the list |
| Device > Backup, at the end | start an integrity check: toast, then Running until it ends; a user without `devices:execute` |
| Backup > Encryption | with the preview feature on and two keys |

## Review

Review run: in-session reviewer subagent. No high finding, two medium, five low; all seven fixed (history stops being read, a claim that the history was read again, exactly 50 checks called a part, a wrong place in the documentation, reload tests that could pass through the stored preference, no Retry for the device of a saved vault, advice to run a check for people who may not). Left as optional: the instance search does not look in the device name (it says so), and an error of a later instance read stands behind the open drawer.

No call was refused that the work needed.

## Decisions for the owner

1. Encryption keys: converted although only a preview shows the page. Revert commit `feat(web): encryption keys on the shared list` if the page is to go.
2. Should an inactive vault whose last sync failed count as an error? Now it does not.
3. Should High Readiness open a list? That needs a list of all devices with a score on the tab.

## Pull request text

Title: `feat(web): backup vaults, SQL Server, verification and encryption keys on the shared list`

```markdown
## Summary

- Vaults, SQL Server instances and their databases, failed checks, low-readiness devices, the checks of one device and encryption keys use `ObjectList`: sorting, column choice, pages, cards on a phone, state in the address.
- The vault form uses the shared `Dialog`, asks before it drops typed text, says why a save failed and is translated.
- Starting a check goes through `runAction` and says what became of it; the history is read until the check ends.
- A list that holds only a part says so and offers no order. Vault tiles open exactly the rows they count.

## Linked Issues

Refs #14986, #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the backup pages and the end of the device's Backup tab

## Type of Change

- [x] New feature

## UI statement (`docs/agents/ui-coherence.md`, section 6)

- Page type: lists inside existing tabs; no new page. Rows are vaults, instances, databases, checks, readiness scores and keys, so none is a device group.
- Shared parts: `ObjectList`, `FilterBar`, `DeviceCell`, `EntityLink`, `Drawer`, `Dialog`, `useDiscardGuard`, `ConfirmDialog`, `EmptyState`, `ErrorState`, `MissingValue`.
- Handwritten tables, overlays, tab strips, search boxes and formatters added: 0. Removed: 7 tables, 1 overlay, 1 search box.
- New nouns: none.

## Testing

| check | result |
|---|---|
| `vitest run src/components/backup src/components/devices/deviceRecordLanguage` | 1845 passed, 61 files |
| `vitest run src/components/shared src/lib/__tests__ src/lib/i18n src/locales` | 3565 passed, 1 todo, 215 files |
| `eslint src/components/backup` | clean |
| `pnpm pre-pr` (with `astro check` of web and docs, and eslint) | 62 passed, 0 failed, 0 skipped |

Review run: in-session reviewer subagent. Seven findings, all fixed.

### Not verified

- Not looked at in a browser: layout at 390, 1024 and 1280 px, Back, focus after a tile.
- Left to CI: the whole web and API suites, integration suites, Playwright (no spec uses a changed control).

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXFPPcpFxS3B6cWbWh2
```

## Release note

Backup: vaults, SQL Server instances, failed checks and the checks of a device can be sorted, paged and arranged by column; the vault form warns before it drops changes, and starting a check says what became of it.
