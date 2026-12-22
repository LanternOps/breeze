# Handoff, round 2: wave #12279 (W04 of #12275)

PR (step 1): #14871, https://github.com/LanternOps/breeze/pull/14871. Not merged, issue not closed.
Branch (step 1): `feature/12275-unifi-multi-key/wave-12279`
Branch (step 2, the drop, no PR): `feature/12275-unifi-multi-key/wave-12279-drop`

## What changed
Step 1 stops every read and write of `unifi_integrations.api_key_encrypted` and keeps the column. Its migration, `2027-02-28-140000-unifi-integrations-copy-legacy-only-keys.sql`, only copies a key that exists nowhere else, as `pending`. Nothing had to be relaxed: the column is already nullable and its cloud-key check is gone.

## To do for step 2
1. Wait until the release that carries #14871 is out.
2. Merge `main` into the drop branch.
3. Rename the migration. `2027-02-28-150000` is a **placeholder slot, chosen when the PR is opened**; it must sort after the newest migration on `main`. Change every reference.
4. In `docs/release-notes/next-release-draft.md`, the drop's note is marked with a comment. Keep it, and remove step 1's note if it is still there.
5. Open the PR with the closing keyword for #12279.

The drop migration repeats the copy, under the table lock, for connections a pre-v0.131.0 instance made after step 1 ran. A deleted key cannot come back this way: a cloud connection's last key cannot be deleted, and self-hosted connections are not copied.

## Differences from the #12368 pattern
- **No `retiring` export-policy entry.** `unifi_integrations` is a partner table and is not in that registry. The export policy suite passes.
- **The rotation registry lists the column again.** Round 1 had removed it. The column can still hold a sealed key that the drop will copy, so a rotation must keep re-sealing it. The drop branch removes the entry.

## Checks on step 1
| Check | Result |
|---|---|
| `main`'s UniFi key suite, with `main`'s code, on this schema with nothing re-added | 24 of 24 passed |
| v0.133.0's own connection and key services run beside this version's on one database, both directions (one-off, not committed) | 2 passed |
| Integration: every touched file, `tenant-export-policy`, rotation walker, non-bypass migration owner, org merge registry (27 files) | 303 passed, 1 skipped |
| `test:rls-coverage` | 117 passed |
| `pnpm db:check-drift` | no drift |
| Unit: UniFi, column registry and rotation, migration guards, export policy | 4141 passed |
| `pnpm pre-pr` | 56 of 57 steps passed; the full API typecheck was killed for lack of memory |
| Typecheck of all API source plus the touched test files | no errors |

After the last merge of `main` (one unrelated backup change), only the UniFi, export-policy and migration suites were rerun: 37 integration and 3698 unit tests passed.

## Checks on the drop branch
Run before its last merge of step 1: UniFi key, copy, drop and rotation integration suites, 39 passed; unit, 3704 passed; drift check, no drift. No `pre-pr`, typecheck or RLS coverage run there.

## Not verified

- **Left to CI:** the full API unit suite, the full API typecheck, the rest of the integration suite and the web suite (no web change).
- In round 1, two test files this branch does not change failed locally: `ipAllowlistMode.config.test.ts` (4 tests, same on plain `main`) and `logForwarding.socket.test.ts` (1 test, cause unknown, not compared with `main`).
- No run against a copy of production data, and no count of connections whose key is only in the old column.
- No real rolling deploy or image rollback, no live UniFi account, no browser check.
- The release-note SQL for v0.132.x and older was run in round 1; it has since gained a guard that skips connections without a key row, and that version was run in a rolled-back transaction with the expected result.
- The row lock that makes the copy safe beside a simultaneous reconnect is reasoned, not covered by a concurrent test.
- After the last merge of `main` (one unrelated backup change), only the UniFi, export-policy and migration suites were rerun: 37 integration and 3698 unit tests passed.
- That the migration warning reaches an operator's log: the tests read it from the database client only.

- No independent reviewer looked at the round 2 changes.

## Deviations
- The migration slot is 140000, not 110000, on the later instruction.
- The migration takes a row lock on the rows it copies. The table lock is gone, as asked.

## Decisions for the owner
1. **Old secrets stay in the column until the drop.** This version no longer clears or updates it, so a key that was replaced, or whose connection moved to self-hosted, stays there encrypted for one release. This follows from no write naming the column.
2. **Rolling back to v0.131.x or v0.132.x needs one SQL step first**, because those versions copy the old column's value over a connection's only key. The release notes have it.

Decisions 2, 3 and 4 from round 1 were accepted and are unchanged.
