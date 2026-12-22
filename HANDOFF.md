# Handoff: wave #13195, remove `saved_filters`

**PR:** #14872, https://github.com/LanternOps/breeze/pull/14872
**Branch:** `feature/13184-device-groups/wave-13195`, base `main`. Open, not merged. The W6b list is empty.

## Decisions for the owner

1. **Release date.** The API announced `Sunset: Sun, 31 Jan 2027` for the removed routes. Once this is on `main`, any tag includes it. A release before that date removes them earlier than announced.
2. **`removedIn` is `0.134.0`, assumed.** `docs/release-notes/next-release-draft.md` has a to-do to correct it if the tag differs.
3. **The AI tool index keeps the words "saved filters"** under Devices, because people still use them for device groups and a test pins them. Say so if they should go.

## Answers the brief asked for

- **Gate:** `6c21de2b3b` (#13847) is an ancestor of `v0.133.0`. The shim and the conversion job first shipped in v0.132.0.
- **`logSearch.ts` and `logs.test.ts`:** a different feature, the stored filters of a saved log search. Not touched.
- **Other tables:** no column and no foreign key points at a saved filter.
- **Retired queue:** `saved-filter-conversion` is in `apps/api/src/jobs/retiredQueues.ts`.
- **Status codes now:** `404` for `GET` and `POST /filters`, `GET`, `PATCH` and `DELETE /filters/:id`, and `POST /filters/:id/preview`. `400` for `GET /groups/unconverted-saved-filters` and the same path under `/device-groups`. `POST /filters/preview` is unchanged. The `404`s and the `/groups` `400` have tests.
- **Release note and upgrade note** (upgrade through v0.133.0 first): in the next-release draft and `apps/docs/src/content/docs/deploy/upgrades.mdx`.
- **Migration order:** `2027-02-28-130000` sorted after the newest migration on `main` (`2027-02-27-120000`) before the last push.

## Beyond the W6b list

- Removed code that only the conversion or the shim used, in `deviceGroupSave.ts`, `deviceGroupOwnership.ts`, `groupFilterRefs.ts` and `deviceGroupFilterShape.ts`.
- Added the `saved-filter-endpoints` entry to `breaking-changes.json`, so the upgrade preflight warns.
- Removed "saved filters" from one settings description in 8 locales, and updated `docs/agents/ui-coherence.md`.

## Issue text

I read issue #13195 and asked for its comments once, at the start, before the rule against it. It held the title and the branch name, with no comments. It changed nothing.

## Review

One in-session reviewer subagent. It found one test that would have failed CI and one gap in the upgrade steps; both are fixed, with the smaller findings. The table is in the PR's review comment. The fixes and the later merges of `main` had no second review.

## Seen red first

- Migration suite with a placeholder migration: 4 of 4 failed.
- Preview route, retired queue and breaking-changes tests: 11 failed.
- Groups menu test and Device Groups page test: each failed on the old request.
- Not seen red: the `400` test for the retired `/groups` path and the reworked manifest surfaces, written after the code.

## Checks

| Check | Result |
|---|---|
| Eight integration files, including the four suites the plan names | 57 passed |
| RLS coverage, strict | 117 passed |
| Migration drift check | no drift |
| Wider device group integration files | 51 files, 645 passed |
| API unit tests, touched and related areas | 125 files, 2723 passed |
| The API subset re-run after the final merge | 73 of 75 files, 1086 passed, 2 timed out |
| API unit shard 1 of 8 | 17562 passed |
| Web lint | clean |
| Web contract, locale and i18n tests | 96 files, 1735 passed |
| Web device and organization record tests | 50 files, 1462 passed |
| `packages/shared` | 9561 passed |
| `pnpm pre-pr` | 60 passed, 1 failed: API typecheck, out of memory |
| API typecheck, source half and the 13 changed test files | pass |
| Web, shared and docs typechecks | pass |

Only the re-run row is on the pushed tip. The others ran before the final merge of `main`; the drift check, the wider integration files, `packages/shared` and shard 1 ran before the merge before that.

## Not verified

- **Left to CI, on the orchestrator's instruction:** API unit shards 2 to 8, all four web shards, the test half of the API typecheck. The brief asked for the whole API unit suite locally; that did not happen.
- **`services/logForwarding.socket.test.ts`:** one test failed here ("stops reading a long refusal body near its start and drops the connection"). This branch does not change that code. Cause unknown.
- **`workerRegistry.autopayWorker.test.ts` and `workerRegistry.scriptVerifyWorker.test.ts`:** one test in each times out while it loads a worker module. Same on plain `origin/main` here. Both passed here earlier. Cause unknown. Check them first in CI.
- **The migration's table lock** has no test of its own.
- **No browser walk.** Clicks to do:
  1. Devices → **Groups** menu: no "Saved filters" section. Search with no match. Choose a group. **Edit rule**, then **Update group**.
  2. Devices → **Device Groups**: no list of unconverted saved filters.
  3. `/settings/filters` lands on Device Groups.
  4. Build a filter in the Devices filter bar: the preview count updates.
  5. Audit log, an old `filter.create` entry: the type still reads "Saved view".

## Refused calls

None on GitHub.

## Left behind

The branch `handoff/cloud-13195-saved-filters-status` holds the interim `STATUS.md` and can be deleted.
