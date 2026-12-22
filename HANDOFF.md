# Handoff, round 3: wave #12279 (W04 of #12275)

PR (step 1): #14871, https://github.com/LanternOps/breeze/pull/14871. Not merged, issue not closed.
Branch (step 1): `feature/12275-unifi-multi-key/wave-12279`
Branch (step 2, the drop, no PR): `feature/12275-unifi-multi-key/wave-12279-drop`

## Fix 1: clear old copies
The decided SQL runs after the copy, in the same migration (`2027-02-28-140000`). Only a value that a key row of the same connection holds byte for byte is cleared. The release notes, the migration header, the tests and the drop branch are updated.

## Fix 2: rotation and a missing column
Rotation and `--verify` skip any registered column that the database does not have, with one log line each, and list it in `skippedMissingColumns`. The coverage test had a gap: it accepted a column of the right name anywhere in the same schema file. It now checks the row's own table, or the "being removed" list.

## Checks on step 1
| Check | Result |
|---|---|
| `main`'s UniFi key suite, with `main`'s code, on this schema with nothing re-added | 24 of 24 passed |
| v0.132.1's own `getSyncKeys` after K1 in both places is changed to K2 (one-off, not committed) | returned K1 before the fix, K2 after |
| Migration against a simultaneous reconnect, key change, disconnect and pre-v0.131.0 reconnect, each side first, two real connections (one-off) | 14 passed, no deadlock, no lost key |
| Integration: every touched file, `tenant-export-policy`, rotation walker, non-bypass migration owner, org merge registry | 307 passed, 1 skipped |
| `test:rls-coverage` | 117 passed |
| `pnpm db:check-drift` | no drift |
| Unit: UniFi, column registry, rotation, migration guards, export policy | 4195 passed |
| `pnpm pre-pr` | 56 of 57 steps passed; the full API typecheck was killed for lack of memory |
| Typecheck of all API source plus the touched test files | no errors |

Seen red first:

- Four migration tests that expect the old value to be cleared, and the v0.132.1 case above.
- Rotation and `--verify` with a column dropped, for `unifi_integrations.api_key_encrypted` and `snmp_devices.community`: failed with `column does not exist`.
- The coverage test, until this column was on the "being removed" list.

## Checks on the drop branch
Run after its last merge of step 1: UniFi key, copy, drop and rotation integration suites, 43 passed; unit, 3782 passed; drift check, no drift. No `pre-pr`, typecheck or RLS coverage run there.

`scripts/check-migration-release-order.sh` fails on that branch **on purpose**: the drop is registered as one release after step 1. It passes once a stable release with step 1, and without the drop, is tagged.

## To do for step 2
1. Wait until the release that carries #14871 is out.
2. Merge `main` into the drop branch.
3. Rename the migration. `2027-02-28-150000` is a **placeholder slot, chosen when the PR is opened**. Change every reference, including the row in `scripts/migration-release-order.tsv`.
4. In `docs/release-notes/next-release-draft.md`, keep the note marked for the drop and remove step 1's note if it is still there.
5. Open the PR with the closing keyword for #12279.

## Not verified

- **Left to CI:** the full API unit suite, the full API typecheck, the rest of the integration suite and the web suite (no web change).
- In round 1, two test files this branch does not change failed locally: `ipAllowlistMode.config.test.ts` (4 tests, same on plain `main`) and `logForwarding.socket.test.ts` (1 test, cause unknown, not compared with `main`).
- No run against a copy of production data, and no count of connections whose key is only in the old column.
- No real rolling deploy or image rollback, no live UniFi account, no browser check.
- **A leftover value on a self-hosted connection is not cleared**, because no key row holds it. If that connection is later moved back to cloud here with a new key and then rolled back to v0.131.x or v0.132.x, the release-note SQL is needed.
- A value re-sealed by an earlier secret rotation differs byte for byte from its key row, so it is not cleared either. The same SQL covers it.
- After the last merge of `main` (eight commits, including #12382), the UniFi, rotation, export-policy, migration-owner and migration suites were rerun on a fresh database (52 integration and 3904 unit tests passed, no drift). `pre-pr`, RLS coverage and the typecheck were not.
- That the migration warning reaches an operator's log: the tests read it from the database client only.

- No independent reviewer has looked at the round 3 changes.

## Deviations
- One addition on the drop branch: the row in `scripts/migration-release-order.tsv`. That register arrived on `main` with #12382.

## Decisions for the owner
1. **A leftover key on a self-hosted connection stays in the old column until the drop.** The decided SQL clears only values that a key row holds, and a self-hosted connection has none. It does harm only if the connection goes back to cloud with a new key and is then rolled back to v0.131.x or v0.132.x without the SQL. Clearing it would be safe as far as I can see, but it was outside the decided fix.
2. **A v0.130.x instance still running during the upgrade stops syncing UniFi cloud connections**, because the migration empties the column it reads. This matters only for an upgrade straight from v0.130.x or older. The release notes say so.
