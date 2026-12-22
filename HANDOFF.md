# Handoff: PR #12382, drop `portal_users.entra_*`

- PR: #12382, https://github.com/LanternOps/breeze/pull/12382 (still a draft)
- Branch: `feature/11377-portal-registration/wave-11387-b`, pushed normally (no rebase, no force-push). The fallback branch was not needed.

## Answers to the brief

- **Merge.** Plain merge commits. `main` wins everywhere, and only PR-B's own commit is re-applied on top.
- **Shipped backfill: the brief's file name was out of date.** PR-A was renamed at its squash merge and shipped as `2027-01-30-140000-portal-identity-final-backfill.sql`. The branch still held an old `2027-01-28-210000` copy that never shipped. That copy is gone, and the shipped file is byte-identical to `main`. I read the brief's intent as "keep PR-A's shipped file untouched", so I did not abort.
- **Drop migration.** Renamed to `2027-02-28-120000-portal-users-drop-entra-columns.sql`, all references fixed. It sorts last on the final tree.
- **New readers or writers since November.** None of the columns, index, trigger or function. The migrated database has no function or view that reads them.
- **Fixtures without `browser_access`.** Two, both in `ticketEmailRequesterRole.integration.test.ts`, through a client typed `any` that tsc cannot see. Fixed. The insert census contract now covers Drizzle inserts too.
- **Diff against `main`: 18 files.** Fifteen are PR-B's original files. The other three:
  - `ticketEmailRequesterRole.integration.test.ts`: the two inserts above;
  - `portalAccountWriters.contract.test.ts`: text that still described the removed writer fence;
  - `scripts/migration-release-order.tsv`: the row its guard requires for a migration that must ship a release after another.
- **PR body.** Updated: conditions 1 and G2 ticked, warning replaced by the one-line note.

## Review summary

Review run: in-session reviewer subagent. No blocking defects. Fixed: the missing release-order row, three gaps in the drop test (a positive `mismatched` count, the sample id, the second partial state), two stale texts. Not changed: no `lock_timeout` (below), limits of the text-based census, the generated timings file, the upgrade note.

## Checks

"Final" is the pushed tip. `main` moved several times, so some checks ran on earlier merges.

| Check | Tree | Result |
|---|---|---|
| API contracts (portal, migrations, export policy, org merge, cascade) | final | 73 files, 3988 passed |
| Integration: changed files, export policy, cascade, export/erasure, org merge | one merge earlier | 28 files, 248 passed |
| RLS coverage | one merge earlier | 117 passed |
| Site-scope coverage; integration suite coverage | one merge earlier | 15 passed; 5 passed |
| `pnpm pre-pr` | one merge earlier | 56 passed, 1 failed: the API typecheck ran out of memory in its test half |
| Typecheck of only this PR's test files; source half of the API typecheck | one merge earlier | passed |
| Integration: every file touching portal logins, plus cascade, export, org merge | earlier | 148 files passed, 1 skipped; 1428 tests passed |
| RLS session context | earlier | 26 passed, 5 skipped |
| Full migration replay, drift check, non-superuser replay | earlier | all passed |
| API unit shards 1 to 6 of 8 | earlier | 112,768 passed, 11 failed in 3 files this PR does not touch |

Of the 11 unit failures, 10 (`ipAllowlistMode.config`, `proxyTrustBootCheckWiring`) came from a setting preset in the local shell and pass without it. The last is listed under "Not verified".

The first non-superuser replay attempts failed on my own setup (a reused server, then a missing local password). On a fresh server it passed.

## Seen red

- The extended census failed on exactly the two `ticketEmailRequesterRole` inserts.
- `main`'s version of that suite failed 2 cases with 23502 on `browser_access` against this schema.
- Not seen red: the three assertions added to the drop test after review. They describe existing migration behaviour and passed at once.

## Refused calls

None. Every push and GitHub write succeeded.

## Not verified

- `logForwarding.socket.test.ts` "stops reading a long refusal body near its start and drops the connection" fails here, cause unknown.
- API unit shards 7 and 8, the full API test typecheck, the full Integration Tests matrix, Postgres 18 and the web unit suite: left to CI.
- The CI and security review results for the pushed tip.
- The drop on a production-size table or under concurrent load.
- The G2 result and the owner's approval are taken from the brief.

## Departures from the brief

- The brief asked for the whole API unit suite. A later orchestrator message said to stop the remaining shards and leave them to CI, so 7 and 8 did not finish.
- An orchestrator message asked for a status branch: `handoff/cloud-12382-portal-columns-status` holds `STATUS.md` and can be deleted.
- Before the rule against reading issues and comments arrived, I had read two orchestrator comments on this PR and the title and state of issue #11387. Nothing in them changed what I did beyond the brief.

## Decisions for the owner

1. **`lock_timeout` on the drop.** The migration sets none, so its short exclusive lock on `portal_users` waits behind any long transaction, and portal sign-ins queue behind it. Adding `SET LOCAL lock_timeout = '5s'` would make that boot fail and retry instead. I left the approved migration as it was. Recommendation: deploy when no long export or dump is running, or add the line before merge.
2. **Upgrade note.** It is owed with the release that carries this: stop every v0.130 or older instance first, and rolling back to those versions no longer works. The points are in the PR body; `upgrades.mdx` is not changed.
