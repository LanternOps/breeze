# Handoff: #15501, refuse a CIS rollback

- PR: #15510, https://github.com/LanternOps/breeze/pull/15510
- Branch: `fix/15501-cis-rollback-refuse`, head `b43ca5343a`, `origin/main` merged (nothing newer at the last fetch).
- The premise holds: on real Postgres, before the change, a queued rollback created a device command, and an older AI approval that named `rollback` completed.

## What each point of the brief became

1. Constant pair: `apps/api/src/services/cisRollback.ts`. Code `CIS_ROLLBACK_NOT_AVAILABLE`. The last sentence differs from the example: "A finished fix keeps a rollback hint that helps a person undo it by hand." A pending or failed fix has no hint, and a `sysctl` hint restores only the running value.
2. `POST /cis/remediate`: 501, directly before the insert, so every existing answer comes first.
3. `POST /cis/remediate/approve`: 409 with `rollbackActionIds`; reject works.
4. Dispatch job: only exactly `apply` is sent. The reason is in `details.error` (plus `details.errorCode` for a rollback). The gate runs before the approval-age and approver checks, which would return the action for an approval it can no longer get.
5. AI tool: refused in the handler and in `precheckBeforeFiling`. `rollback` is gone from the description, the search hint, the input schema, the chat declaration and the agent tool catalog. The dispatch schema in `aiToolSchemas.ts` keeps it, so an older approval ends in the refusal. No contract test required the two to agree.
6. Texts: `cis-hardening.mdx` corrected, with a section on undoing a fix by hand; `docsIndex.json` regenerated (it also picked up a section that was already on main). `mcp-server.mdx` and `ai-agents.mdx` do not mention a CIS rollback. `rollback` left the frozen impact baseline, and its maximum went from 253 to 252. The web locale label stays, because older approvals and allowlists still name the action.
7. No rollback was built and the agent was not touched.

## Checks

| Check | Result |
|---|---|
| Named unit suites and neighbours | 59 files, 2747 passed |
| All contract tests (`vitest run contract`) | 290 files, 9590 passed, 3 skipped. The first run had 3 failures in the description budget test (the description must name its action); fixed, then run again in full |
| Named integration suites, real Postgres and Redis | 8 files, 65 passed |
| `test:site-scope-coverage` | 15 passed |
| `test:integration-suite-coverage` | 5 passed |
| `pnpm test:docs-automation` | 6 passed |
| `pnpm pre-pr` | 58 passed, 1 failed: `typecheck @breeze/api` was killed for lack of memory |
| API typecheck in parts | Source project clean; the 9 changed or added test files clean; the other test files not checked |

Seen red before the change: 20 unit tests, and 4 of 5 integration tests (the fifth is the `apply` control). Afterwards 11 deliberate breaks, one at a time, each failed at least one test.

## Review

One in-session reviewer subagent. No path found that creates a new command with an action other than `apply`. Docs findings, a stale comment and a missing test were fixed; the rest is under the decisions below.

## Refused calls

None. Both PR comments were posted (review summary, then `@strix-security review`).

## Not verified

- CI on the PR; the whole API and web unit suites, the other integration suites and E2E.
- The complete API typecheck.
- An agent-run approval with `rollback` end to end. It has a handler test and the release-key contract test; the chat approval was run end to end.
- A real device.

## Decisions for the owner

1. **Commands sent before the deploy.** A rollback command already in the device queue for an offline device is still delivered later, and the agent then applies the fix again. The brief makes the job the last gate, so this was left. Options: accept it, or cancel such commands in a follow-up.
2. **MCP and flows.** `precheckBeforeFiling` runs in chat only. A caller there that ignores the published schema can still file a rollback, which ends in the refusal.
3. **Web.** The Remediations tab still shows Approve on a pending rollback, and pressing it shows the message. It could be hidden.
4. **Order of the 501.** "After every check that runs today" was taken literally. Once a new scan shows the check as passing, a rollback request gets the existing 400 "not currently failing" and not the 501.
5. **Lists with a decided rollback.** Approving a list that holds an already rejected rollback also answers 409, as the brief says "one of the actions".
6. **#15488 and #15495 were not on main** at the last fetch. #15495 changes `cisJobs.ts`, `cis-hardening.mdx` and `docsIndex.json`, so this branch may need main merged again; regenerate the index with `npx tsx scripts/build-docs-index.ts`.

## Release note

CIS hardening: Breeze no longer accepts a rollback of a CIS fix. It applied the fix again and reported success. Requests and approvals are now refused with a clear message, and the docs explain how to undo a fix by hand with its rollback hint.
