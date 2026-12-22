# Handoff, round 2: PR #12382, drop `portal_users.entra_*`

- PR: #12382, https://github.com/LanternOps/breeze/pull/12382 (still a draft)
- Branch: `feature/11377-portal-registration/wave-11387-b`, one new commit, `c5f38515aa`. `main` had not moved, so there was nothing to merge. Round 1 is in `handoff/cloud-12382-portal-columns`.

## The three changes

1. **Lock timeout.** `SET LOCAL lock_timeout = '5s';` is the second statement, right after the system-scope line, with a short comment in the wording of `2027-02-02-160000`.
   - Test: a scratch database with the legacy objects committed, the unmodified file, and the runner's own `applyMigrationInTransaction`. Behind an open reader it fails with `55P03` within the limit. Both columns, the index, the trigger and its function are still there and the ledger is empty. After the reader ends, the second run applies.
   - **At boot:** the runner does not retry in the same process. The file rolls back, the API logs `[auto-migrate] Applying: …` and `[CRITICAL] API startup failed:` with `canceling statement due to lock timeout`, and exits with code 1. The shipped Compose files restart it, and that start tries again. This is from reading the code; no real API boot was run. The runner is not changed.
2. **Counts.** The summary is a WARNING when any bucket is non-zero, and a NOTICE when all are zero. The header says where each goes. The limit of 20 sample ids is unchanged.
3. **Upgrade note.** An "Unreleased" entry in `upgrades.mdx` with the five requested points plus the lock wait. `docsIndex.json` is generated from the docs and a unit test compares them, so its entry for that page is updated too. Regenerating also changed entries of other pages that are out of date on `main`; I left those out.

## Checks, on the pushed tip

| Check | Result |
|---|---|
| `portalEntraColumnsDrop` and `portalIdentityFinalBackfill` integration | 18 passed |
| API contracts (portal, `autoMigrate`, migrations, export policy, docs index) | 63 files, 3762 passed |
| Full migration replay on an empty database | passed |
| `db:check-drift` | no drift |
| Migration naming guard; release-order guard | OK; OK, 1 active row, unchanged |
| ESLint and typecheck of the changed test file | passed |

The drop migration still sorts last.

## Seen red

- Before the timeout line, the file waited for the reader and then applied, so the lock test failed. The placement test failed too.
- The WARNING assertion failed on the old NOTICE.
- Not seen red: the "all-zero counts are a NOTICE" case, which already held.

## Refused calls

None.

## Not verified

- Everything not in the table is left to CI, including the full suites and the full API test typecheck.
- The docs site was not built with the new entry.
- The CI and security review results for the pushed tip.
- `logForwarding.socket.test.ts` failed here in round 1, cause unknown. Not rerun.

## Decisions for the owner

1. **WARNING only when a count is non-zero.** The request said to raise the summary as WARNING. A warning on every fresh install, with all counts zero, would be noise. To warn always, replace the `IF` with the single WARNING.

No reviewer subagent ran in this round; none was asked for.
