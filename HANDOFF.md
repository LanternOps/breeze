# Handoff: playbook runs survive a failed query

Branch `fix/playbook-queries-in-their-own-transaction`, from `fix/shared-parts-joined-36`. Two commits, one for each point.

| Point | Result | Where |
|---|---|---|
| 1. Nightly clean-up of playbook runs | **Fixed now** | `apps/api/src/jobs/playbookRetention.ts`: each of the two steps runs in `withDbTransaction`, its catch outside |
| 2. Playbook tools of the assistant | **Fixed now** | `apps/api/src/services/aiToolsPlaybooks.ts`: all three catches (`list_playbooks`, `execute_playbook`, `get_playbook_history`) stood around a query; the queries now run in `withDbTransactionIfHeld`, the catch outside |

The reverse of point 1 is fixed too: when cancelling failed, the finished delete was undone when the transaction ended. It now stays.

## Deviations

- `withDbTransactionIfHeld`, not `withDbTransaction`, in the tools: the other tool files use it, and it also works for a caller that holds no transaction.
- `execute_playbook` runs as a whole in the savepoint, because it has several queries. One side effect: when something after the insert throws, the `pending` record is undone too. Before, the tool answered "failed" and the record stayed until the clean-up cancelled it. No test covers this side effect.
- `npx astro check` was not run separately; `pnpm pre-pr` ran the same command.
- "Never two heavy commands at once" was kept. Within one command, most unit and web runs had 4 Vitest workers; the first named run and the contract reruns used the settings of the config.

## Checks

| Check | Result |
|---|---|
| `src/jobs/playbook*` and `src/services/aiTools*` | 407 of 408 files passed, 9229 of 9230 tests (failure A) |
| Integration: the 3 files with `playbook` in the name, and `caughtQueryWorkerRows` | 4 of 4 files, 30 tests |
| `*.contract.test.ts` | 230 of 231 files, 8139 of 8140 tests (failure A) |
| `test:rls` / `test:rls-coverage` | 2 of 2 files, 26 passed, 5 skipped / 1 of 1 file, 117 tests |
| `test:site-scope-coverage` / `test:integration-suite-coverage` / `test:request-db-role` | 15 / 5 / 8 tests, all passed |
| All of `src/jobs/` | 401 files passed, 1 skipped, of 402 |
| All of `src/services/`, in 4 parts | 4188 files passed, 1 skipped, 7 failed, of 4196 (list below) |
| Web tests that read the source from disk | 220 of 220 files, 5077 tests |
| `pnpm pre-pr` (type checks and `astro check` included) | 78 passed, 0 failed, 0 skipped |
| Review by one subagent | nothing to fix; it named the side effect above |

The integration suite was not run as a whole, only the files named above.

### The 7 failed files: not from this branch

All 7 were run again on this branch and on the untouched base. Both gave the same result: the same 8 tests failed in 6 files, and the seventh passed.

- **A. `aiTools.userOwnedRelease.contract.test.ts`**: real, on the base. It pins line numbers that have moved. Fix below.
- **B. `mcpGuidancePromptTools.test.ts`**: real, on the base. A documentation line differs from the code. Fix below.
- `ipAllowlistMode.config.test.ts`: the shell it ran in lacks required settings (`DATABASE_URL`, `APP_ENCRYPTION_KEY`, `MFA_ENCRYPTION_KEY`).
- `logForwarding.socket.test.ts`, `quotePdf.classicRegression.test.ts`, `llm/__scripts__/discovery-report.test.ts`: fail on the base too. Probably the machine (socket buffers, fonts, running as root); the cause was not looked into.
- `aiModels/aiModelRegistry.contract.test.ts`: ran into its 60 s limit once under load; passed in the contract run and in both reruns.

## Seen red first

`playbookQueryFailures.integration.test.ts` (new, 7 tests, real PostgreSQL) before the fix: 5 failed, 2 passed.

- Delete fails: the job ended with "Both prune and stale-cancel operations failed", although only the delete was broken.
- Cancel fails: the caught database error came back when the transaction ended, and the job failed.
- Each of the three tools: the next statement of the request failed with 25P02 (transaction is aborted).
- Green before and after: both steps work; both steps fail and the job is tried again.

## To look at in a browser

Nothing: no page and no text changed.

## Decisions for the owner

1. **A variable with a quote, a line break or a backslash breaks `execute_playbook`.** Values are put unescaped into JSON text, so a value such as `C:\Users` makes the tool answer "failed" when a step uses it. This is older than this branch, found by reading, not reproduced. Recommendation: a small follow-up that escapes the value (`JSON.stringify(value).slice(1, -1)` in the replace function). It was not part of the two points, so it was left.

## Lines for files of others

**`apps/api/src/services/aiTools.userOwnedRelease.contract.test.ts`** (failure A), in `SAFE_WRITE_SITES`:

- line 156: `'services/aiToolsAgentLogs.ts:408'` becomes `'services/aiToolsAgentLogs.ts:410'`
- line 159: `'services/aiToolsAgentLogs.ts:473'` becomes `'services/aiToolsAgentLogs.ts:475'`

**`apps/docs/src/content/docs/features/ai-tools.mdx`**, line 152 (failure B): the closing backtick belongs at the end of the sentence, as in the code. The end of the line becomes:

```
timezone: "UTC" } (the schedule fields start no scan: scheduled scans run only from the policies of the Sensitive Data page)` |
```

Neither was tried out. The documentation needs no other change.

## Release note

Fixed: when one step of the nightly clean-up of playbook runs fails, the other one is still carried out. When a playbook tool of the assistant runs into a database error, the assistant now gets the error message and can go on, where before the whole request failed.

## Pull request text

**fix(api): a failed query in playbook runs no longer takes the whole job with it**

Refs #14905

Two places caught a failed query inside a transaction that they shared with other work. PostgreSQL refuses every later statement of such a transaction, and the caught error comes back when it ends, so the catches had no effect.

- **Nightly clean-up of playbook runs:** deleting old runs and cancelling stale ones each run in their own savepoint, with the catch outside. If one fails, the other still takes effect and the run is recorded as incomplete. If both fail, the job fails and is tried again, as before.
- **`list_playbooks`, `execute_playbook`, `get_playbook_history`:** their queries run in a savepoint with the catch outside. The assistant gets the same sentence as before, and the request goes on.

What is deleted or cancelled, and when, is unchanged. If `execute_playbook` fails after it stored its record, the record is now undone with it, where before a `pending` record stayed behind.

**Tests:** a new integration test against a real PostgreSQL breaks each step and each tool with a trigger or a renamed table. 5 of its 7 tests failed before the fix. The unit tests of the changed files mock the new helper.

No migration, no new setting, no change in the web app.
