# Handoff: wave #12279 (W04 of #12275)

PR: #14871, https://github.com/LanternOps/breeze/pull/14871
Branch: `feature/12275-unifi-multi-key/wave-12279`. Not merged, issue not closed.

## Gate
Met, checked with `git merge-base --is-ancestor`: W1 `c34cd628bc` is in v0.131.0, W3 `8a8210af6a` is in v0.133.0.

## Answers
### 1. Does anything still read the column?

No code used its value. W3 removed the reconcile: `getSyncKeys` and `getKeyForTest` read only the key row. The rotation registry comment said the column was "still read as a fallback"; that was out of date. Two things still named the column:

- Writers: `upsertConnection`, `createSelfHostedIntegration`, and the mirror that `updateKey` and `deleteKey` ran.
- Full-row projections: `select()` in `getConnection` and `.returning()` in the upsert listed it because it was in the Drizzle table. Nothing used the value, but this matters for rollback (3).

### 2. Can a key exist only in the old column?

Yes. The plan's reconcile handled only a connection with exactly **one** key row. A cloud connection first made by a pre-v0.131.0 instance after the W1 backfill had run has **no** key row, and nothing creates one later. The migration copies that ciphertext verbatim (same AAD tag) as a `pending` key, in system scope, under the table lock the drop needs.

A connection that has a key row keeps it. If the old value differs, the migration logs a warning with the connection id and does not adopt it. SQL cannot tell a key re-sealed by a secret rotation from an unadopted reconnect, and overwriting a working key would be worse. A key left over on a self-hosted connection is dropped, as W1 intended.

### 3. What does going back one release cost?

No key is lost, but v0.133.0 does more than write the column: its UniFi connection, connect and key-change queries name it, so they fail with `42703` until the column exists again. The release notes give the SQL: re-add the column, empty. For v0.130.x and older, the first enabled key must also be copied back. Any API instance still on the old version during a rolling deploy fails the same way, so update `api` and `worker` together.

## Review
In-session reviewer subagent: 0 important findings, 5 minor, all fixed (see the PR comment). The full review is still to be run by the orchestrator.

## Checks

| Check | Result |
|---|---|
| Integration: every touched file plus the two UniFi key suites (25 files, batches of 5) | 272 passed, 1 skipped |
| `test:rls-coverage` | 117 passed |
| Integration: rotation walker, non-bypass migration owner, org merge registry, cascade contracts (20 files) | 203 passed |
| Integration: `tenant-export-policy` plus the two UniFi key suites | 34 passed |
| Unit: UniFi services and routes, column registry and rotation, migration guards, replay fixture (51 files, after merging main) | 4019 passed |
| API unit shards 1 and 3 of 8 | 17567 passed, 3 skipped; 16132 passed, 7 skipped |
| API unit shard 2 of 8 | 24321 passed, 8 skipped, **5 failed** (see "Not verified") |
| `pnpm db:check-drift` script | no drift |
| `pnpm pre-pr` | 56 of 57 steps passed; the API typecheck ran out of memory |
| Typecheck of all API source plus the 31 touched test files | no errors |

The export-policy registry and the migration replay fixture needed no change: neither names this column.

## Seen red
- `upsertConnection writes no legacy key column` and the self-hosted insert case, before the code change.
- 4 of the 7 migration tests, against the plan's one-line `DROP COLUMN`.
- The plain-table-owner test, with the system-scope lines removed from the migration.
- Main's UniFi key suite on the new schema: 23 of 24 failed without the column, 24 of 24 passed with it re-added. This is the evidence for the rollback notes.

## Not verified

- **Left to CI:** API unit shards 4 to 8, the full API typecheck (it ran out of memory here while checking the test files, so it did not pass here), the rest of the integration suite, and the web suite (no web change).
- Two test files fail here in code this branch does not change. `ipAllowlistMode.config.test.ts` (4 tests) fails the same way on plain `main`. `logForwarding.socket.test.ts` (1 test) also fails; cause unknown, not compared with `main`.
- No run against a copy of production data, and no count of how many connections hold a key only in the old column.
- A real rolling deploy or image rollback. The rollback claim comes from running main's UniFi key suite against the new schema: 23 of 24 tests failed without the column and 24 of 24 passed with it re-added. Both SQL snippets were run in a rolled-back transaction.
- No live UniFi account and no browser check (no web change).
- That the migration warnings reach an operator's log: the tests read them from the database client only.

- The merged tip was not run against a database again after the last merge of `main`. The integration runs above were on the tip before it.

## Refused calls
None on GitHub.

## Deviations
- API unit shards 4 to 8 were stopped on the orchestrator's instruction and left to CI.
- Issues #12279 and #12275 were read (bodies, and #12279's comments) before the rule against reading issues arrived. Nothing in them changed the work beyond the brief.

## Decisions for the owner
1. **The drop ships in the same release that stops naming the column.** v0.133.0 still names it in queries, so UniFi pages fail on any instance still on v0.133.0 during a rolling deploy. The plan's gate allows this, so I followed it. The stricter alternative is to ship the code change now and the migration one release later.
2. **Differing legacy values are reported, not adopted.** The migration logs the connection ids and keeps the key row. Before a production deploy, consider counting such connections, and those with no key row.
3. **A copied key starts as `pending`**, not with the parent's status, because the parent's last error is about having no key.
4. **A key left over on a self-hosted connection is dropped without a log line.** W1 already treated it as unused.
