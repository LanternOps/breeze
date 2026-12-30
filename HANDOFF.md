# Handoff: device facts, waves A2 and A5

## For the waves that build on this one

- **`sortKeys` and `deviceFactFamilyOfSort` are not in #15734**, nor in `wave-15708`. They come with `wave-15710` (#15780). A2 therefore takes a family's sort keys from `DEVICE_LIST_PROJECTION_SORT_KEYS` by the prefix of the family's projection, which `wave-15710`'s own shared test says is the same list. Once that wave is on `main`, `routes/devices/queryFields.ts` can read `sortKeys` instead.
- **The answer of `GET /devices/query/fields` compared with the types and mocks of `wave-15708`:** no difference (`families`, `searchAlso: []`, limits 3 / 24 / `classAllSort: false`). On this base every family's `ready` is false, so the real answer is `families: {}`.
- **`classAllSort` is one flag for the whole answer**, not one per family, as the contract has it. It is true only when the release switch is open and the server can sort class All by every sort key of every family it offers. The four security sort keys that are no facts (`status`, `riskLevel`, `lastScanAt`, `definitionsUpdatedAt`) can already be sorted there, so today only the release switch keeps it false.
- **A5's integration test evaluates rules on facts with a stand-in** for `deviceMatchesFilters`, because A1 and A3 are not merged. Once the security family is ready, remove that `vi.mock` from `securityFactReevaluation.integration.test.ts`; everything else in the test is real.

## Result

| | |
|---|---|
| A2 | Pull request https://github.com/LanternOps/breeze/pull/15981 (`…/wave-15700`), "comes after #15734", `Refs #15700`, `Refs #15690` |
| A5 | Branch `…/wave-15700b`, pushed, **no pull request**; its text is at the end of this file |

### A2, what the plan asked for

- `GET /devices/query/fields` with ready families, permissions and limits: done.
- 401 without sign-in, 403 without `devices:read`; mounted before `/devices/:id`: done.
- A family's own permission on rows, counts, export and targets, in one function: done.
- Shared limits, 8 / 64 accepted and 3 / 24 answered while closed: done.
- `classAllSort: false` until every sort key works, pinned by a test: done.

### A5, what the plan asked for

- `withSecurityFactChanges`: lock, read, write, read, announce after commit: done.
- `upsertSecurityStatusForDevice` runs through it, so the report route and the command result are both covered: done.
- `escrowRecoveryKeys` announces the first active key and the loss of the last: done, with no added statement.
- Query budget of `PUT /agents/:id/security/status`: 10 to 13 statements (the lock and two reads). Transactions (2) and Redis (31 commands, 7 round trips) did not move.
- An unchanged report queues nothing: tested on real rows.

## Deviations from the plan

1. **A5 lock:** `FOR NO KEY UPDATE` instead of `FOR UPDATE`. It is the strength the upsert of an existing row takes anyway, so a report blocks nobody it did not block before.
2. **A5 lock and first read are two statements.** In one statement the read would use a snapshot from before the wait and miss what the earlier report stored.
3. **A5 loads the security projection on first use** (`await import`), before the lock. A static import made 11 unrelated test files fail at load, because their schema mocks lack the patch tables that the projection's imports read.
4. **A2 `targets.ts`** is in the plan's list but needed no change: it compiles through the same function as the rows.
5. **Files beyond the plan's lists, asked for by tests of the repository:** `services/mcpCoverage.ts` (A2, entry for the new route); `helpers.securityScan.test.ts` and `helpers.threatAction.test.ts` (A5, their database mocks have no lock; the second now also checks that each write of the row goes through the new function).

6. **`main` moved after #15981 was opened** (tests, CI and web only when last looked at). It was not merged again there, to spare a second CI run; `wave-15700b` has it.

## Known limit

Two overlapping key uploads of one device, one that removes the last key and one that adds a new one, can each see "had a key" and "has a key" wrongly, so a group on "recovery key" could stay behind until the next change. It needs the job of the first to run before the second commits; the job's delay normally prevents that. Closing it needs a lock in `escrowRecoveryKeys`, or a job for each rotated key. The plan's test forbids the second.

## In a browser

Nothing to see for either half. Optional, signed in as a user with `devices:read`: request `/api/v1/devices/query/fields`. Expected: 200, `families` empty, limits 3 and 24, `classAllSort` false. Then open `/devices` and one security page and see that the lists load as before.

## Release note

None (both halves).

## Review summary

Review run: in-session reviewer subagent, one for each half, reading only.

- **A2:** no bug. Two tests repeated the narrow limits as numbers; they follow the release switch now. If a family gets a permission of its own, callers outside production that build their own permissions (benchmark script, query-work suites) must pass it.
- **A5:** no fault in the production code. It found the unit tests that the change broke (13 files, also seen failing); all fixed. It asked for a test of the command-result path; added. The known limit above is from this review.

## Checks

| Check | Result |
|---|---|
| A2 shared `validators/deviceList browserSafeBarrel deviceListColumns deviceFacts` | 4 files, 38 passed |
| A2 API `services/deviceListQuery routes/devices/query routes/devices/bulkLifecycle mcp-coverage siteSummary` | 32 files, 546 passed |
| A2 integration `deviceListFactPermissions deviceListQuery deviceListExport deviceListTargets` | 6 files, 104 passed |
| A2 all contract tests | 292 files, 9651 passed, 3 skipped |
| A2 `pnpm pre-pr` | 61 passed, 1 failed: API typecheck out of memory in its test half |
| A2 API typecheck, source half, and its five test files | passed |
| A5 every unit suite that loads the changed modules (390 files), first run | 13 files failed, 377 passed |
| A5 those 13 files and all of `routes/agents/helpers*`, `routes/agents/security*`, `recoveryKeyEscrow`, `deviceFacts`, after the fix | 30 files, 1090 passed |
| A5 integration `securityFactReevaluation deviceGroupReevaluationMerge agentHotPathQueryBudget deviceFactValues deviceListFactPermissions`, with `main` merged | 5 files, 71 passed, 1 skipped |
| A5 all contract tests, with `main` merged | 292 files, 9651 passed, 3 skipped |
| A5 API typecheck, source half, and its seven test files | passed |
| A5 `pnpm pre-pr` | 61 passed, 1 failed: the API typecheck ran out of memory in its test half. Its source half passed, and so did a typecheck of the seven test files of this change; the rest is left to CI |

**Seen red first**

- A2: the shared limit (1 test); permission check, route, mount order and export limit (4 files). The integration suite passed at its first run; its value was shown by control: without the check in rows, counts or export, 6, 1 and 1 tests fail.
- A5: the announcing unit tests (nothing announced, module missing) and all 6 integration tests written at that point; the budget at 13 against 10. The seventh, the command result, was written after the code and not seen red. Control: without the lock, "two reports of one device at once" fails.

**CI on #15981** when this was written: not finished. "Cargo Audit" and "NPM Audit" are red (three RUSTSEC findings; js-yaml 4.3.2, GHSA-2xrw-5p2q-h55j). The pull request changes no dependency file, so they need a fix of their own. No other job had failed; 39 were still queued or running

## Not verified

- The API typecheck of the whole test half, for both halves (out of memory here).
- The whole API unit suite, the web suites and the integration suites not named above.
- Anything in a browser.
- Groups on security facts through the real filter engine (A1 and A3 are not merged).

## Refused calls

None.

## Decisions for the owner

- None needed to merge. If the known limit above matters, choose between a lock in `escrowRecoveryKeys` and leaving it.

## Private notes

- One private note for the orchestrator (file: `apps/api/src/services/deviceListQuery/factPermissions.ts`).

## Pull request text for A5

Base `main`, head `feature/15690-device-questions-on-devices-list/wave-15700b`. Open it after #15734 and #15981.

Title: `feat(api): security reports and escrowed recovery keys announce the device facts they change`

```markdown
## Summary

- When a security report changes a fact of a device (antivirus, firewall, encryption, password policy, threats, accounts), the dynamic groups that use that fact are worked out again. This covers the agent's report and the result of a security command.
- When a device gets its first active recovery key, or loses its last, the same happens for the recovery key fact. A replaced key announces nothing.
- A report that changes no fact queues nothing.

No group can use these facts yet, so no group's members change with this pull request; until groups open, a changed report queues a job that finds no group.

**How:** the report's upsert runs between two reads of the device's facts, made with the projection the device list shows. The device's own report row is locked first, with the lock the upsert takes anyway, so two reports of one device follow one another. The request is made after the commit; a rolled back report announces nothing.

**Cost:** `PUT /agents/:id/security/status` goes from 10 to 13 statements (the lock and two reads), pinned in `agentHotPathQueryBudget`. Transactions and Redis commands do not change.

**Comes after #15734 and #15981**, whose commits are part of this branch until they are merged.

Beyond the files its plan names: `helpers.securityScan.test.ts` and `helpers.threatAction.test.ts`, whose database mocks do not have the lock.

## Linked Issues

Closes #15700
Refs #15690

## Merge Danger

**Door:** two-way (revert the PR; no migration, no stored data)

**Blast radius:** the security report of every agent

## Type of Change

- [ ] Bug fix
- [x] New feature
- [ ] Refactor (no behavior change)
- [ ] Documentation
- [ ] CI / build / tooling
- [ ] Other: <!-- describe -->

## Testing

Written first and seen red: the announcing unit tests and six of the seven tests of the new integration suite. Control: without the lock, "two reports of one device at once end in the last state" fails.

| Command | Result |
|---|---|
| api: `routes/agents/helpers*`, `routes/agents/security*`, `recoveryKeyEscrow`, `deviceFacts` and the other files that load them | 30 files, 1090 passed |
| api integration: `securityFactReevaluation deviceGroupReevaluationMerge agentHotPathQueryBudget deviceFactValues deviceListFactPermissions` | 5 files, 71 passed, 1 skipped |
| api: `npx vitest run contract` | 292 files, 9651 passed, 3 skipped |
| `pnpm pre-pr` | 61 passed, 1 failed: the API typecheck ran out of memory in its test half. Its source half passed, and so did a typecheck of the seven test files of this change; the rest is left to CI |

**Not verified**

- The filter engine does not know the security facts yet, so the integration suite evaluates the rules on them with the device list's own conditions. Choosing the groups, the queue, the job and the membership writes are the real code.
- Left to CI: the whole API unit suite, the web suites and the other integration suites.
- Nothing was looked at in a browser: there is nothing to see.

- [ ] Existing tests pass (`pnpm test` / `make test`)
- [x] Added new tests
- [ ] Manual testing (describe below)

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXCqdrFAEaKQNTpassK
```
