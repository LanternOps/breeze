# Handoff: unhandled "Connection is closed." after an integration test

Work branch: `fix/alert-notice-test-connection`. No pull request was opened, as asked. The branch of #16026 was not touched.

## Cause and proof

It is a fault in BullMQ 5.81.2, not in the test, `closeRedis` or `createNotificationWorker`.

1. A `Worker` makes a blocking connection of its own. Its start (`RedisConnection.init`) waits for the server's answer to `INFO`.
2. `close()` during that time disconnects the client. The open `INFO` is rejected with "Connection is closed.", so the start fails.
3. `close()` also removes all listeners of the connection.
4. The constructor has `this.initializing.catch(err => this.emit('error', err))`. With no listener left, `emit('error')` throws. The promise that `.catch()` returned is rejected, and nobody has it.

Proof: the creation of every promise was recorded while 300 workers were closed 0 to 3 ms after their start. 97 rejections had no handler. All 97 were the same promise: made by `Promise.catch` in `new RedisConnection` (`redis-connection.js:87`), called from `new Worker` (`worker.js:120`), with `RedisConnection.init` as its parent. The message and the ioredis frames are those of the merge queue log. An `error` listener on the worker does not help.

Your reading of the log was right: it is the previous test's worker, closed while its blocking connection was still starting.

## What was changed

- `patches/bullmq@5.81.2.patch` (the repository already patched this version): the handler emits only when there is a listener, in both builds. BullMQ 6 has the same guard; it was compared with 6.9.11.
- `pnpm-lock.yaml`: only the hash of that patch, three lines.
- New `apps/api/src/config/bullmqCloseWhileStarting.test.ts`, and a pointer to it in the comment of `bullmqCronParser.test.ts`.

No handler for unhandled rejections, no ignored errors, no retry. `alertNoticeRecovery.integration.test.ts` is unchanged.

**Production has the same hole:** `shutdownNotificationDispatcher` and every other worker shutdown close the same way. It needs a stop during the few milliseconds of a start. The process then logs and reports a fatal error but goes on. That is why the fix is in the library and not in one test. Waiting for the worker to be ready before closing was rejected for production, because a shutdown would then wait for as long as Redis is away.

## Runs before and after

| | Before | After |
|---|---|---|
| New test | 2 of 3 failed, 3 unhandled | 3 passed |
| BullMQ alone, closed 0 to 3 ms after the start | 97 unhandled in 300 | 0 in 600 |
| `alertNoticeRecovery`, 100 temporary cases that end 0 to 3 ms after the start, CPU load | 9 unhandled, exit 1, all 100 passed | 0 unhandled, exit 0 |
| `alertNoticeRecovery`, "dismissed" case 100 times, CPU load | 0 unhandled | 0 unhandled |

The temporary cases are not on the branch.

## Other tests that start and close a worker

None had to be changed: the fault was in the one place they all use. These 41 files were found by search, their worker lines were read, and all were run with the fix. 40 passed. `gmailWorkerE2e` is skipped because it needs a live key.

`accountingJobDelay`, `adminErasureOnce`, `adminErasureRecovers`, `adminErasureStops`, `agentCommandRelay`, `agentCommandRelayFollowUpOrder`, `agentCommandRelayRetry`, `agentCommandRelayShards`, `agentCommandRelayWithdraw`, `agentPresenceLifecycle`, `alertNoticeRecovery`, `alertPublishAfterCommit`, `approvedIntentRequeue`, `automationRunRecovery`, `callerVerificationWorkstation`, `deviceGroupReevaluationMerge`, `discoveryNetworkGate`, `diskRunwayAlert`, `dynamicGroupReevaluation`, `emailRecoveryRegistration`, `eventDispatchQueue`, `gmailMarkHandledQueue`, `gmailWorkerE2e`, `groupStatusWorker`, `jobSchedulerLoss`, `logForwardingCursor`, `networkCheckSingleAlertDevice`, `offlineDetectorRecovery`, `orgArchivePurge`, `orgGroupEvaluationWorker`, `pamOpenCleanupRetry`, `patchSiteInstallLimit`, `serverFeatures`, `softwareUploadSessionCleanup`, `storedScheduleValues`, `tenantErasureBackupPolicy`, `ticketEmailIntake`, `ticketImportWorker`, `webhookRetryQueue`, `wispOneShotDelivery`, `wispUnattendedDelivery`

- Already wait until the worker is ready: `serverFeatures`, `groupStatusWorker`, `diskRunwayAlert`, `dynamicGroupReevaluation`, `networkCheckSingleAlertDevice`, and the helper `failedJob.ts`.
- Can close soon after a start, so they had the same exposure: `automationRunRecovery`, `approvedIntentRequeue`, `pamOpenCleanupRetry`, `patchSiteInstallLimit`, `jobSchedulerLoss`, `webhookRetryQueue`, `eventDispatchQueue`, `alertPublishAfterCommit`, the `adminErasure*` files and `tenantErasureBackupPolicy`. This is from reading; none was made to fail on its own.

## Checks

- New test and `bullmqCronParser.test.ts`: 10 passed, 20 times in a row, 0 unhandled.
- `alertNoticeRecovery.integration.test.ts`: 39 passed, 20 times in a row, exit 0, 0 unhandled.
- Worker files: 41 files, no unhandled rejection. `emailRecoveryRegistration` failed to load in the first run because of a setting of this machine that its configuration check refuses. Without that setting: 18 passed.
- `dockerfileWorkspaceManifests.test.ts` (reads the lockfile and the patches): 37 passed.
- Types of the two changed test files: 0 errors. ESLint: clean.
- `pnpm pre-pr`: 60 passed, 1 failed. The failure is the API typecheck, killed for lack of memory. It did **not** pass; CI has to run it.
- `origin/main` was merged before the last push.

## Review

Review run: in-session reviewer subagent, reading only. No real defect. It confirmed that no start-up error is lost that was visible before. Two small notes, both done: longer waits in the new test, and the pointer in `bullmqCronParser.test.ts`.

## Not verified

- The original test did not fail here without the widened window, so its natural rate is unknown.
- Full API typecheck, full unit and integration suites, the API image build with the new patch.

## Refused calls

None.

## Decisions for the owner

1. This is not a tests-only change: it alters a patched dependency that the API runs. Recommendation: accept it, because it is what BullMQ 6 does and the alternative leaves production and the other files exposed.

## Release note

Optional, because users see no difference: "Stopping the API while it is still starting no longer logs a false fatal error about a closed Redis connection."

## Pull request text

Title: `fix(api): a BullMQ connection closed while it starts no longer ends a test run`

---

## Summary

- A BullMQ connection that is closed while it is still starting no longer leaves a rejected promise that nobody handles. This ended integration shards with exit code 1 although every test had passed ("Unhandled Rejection: Connection is closed.").
- The cause is in BullMQ 5, not in a test. `close()` removes the listeners of the connection. The start that it cut short then fails, and the constructor reports it with `emit('error')`. Without a listener that call throws, inside a `.catch()` nobody waits for.
- `patches/bullmq@5.81.2.patch` now emits the event only when somebody listens. BullMQ 6 has the same guard. The patch goes away with the BullMQ 6 upgrade (#10016).

The API and its worker process create and close their workers in the same way. A stop during the start could log and report the same error as fatal. The process went on, so nothing was lost.

## Linked Issues

Refs #14489 (unstable tests)

## Merge Danger

**Door:** two-way (revert the PR)

**Blast radius:** every BullMQ queue and worker, only for a start that fails when nobody listens for errors

## Type of Change

- [x] Bug fix

## Testing

- [ ] Existing tests pass (`pnpm test` / `make test`): the files below, the rest is left to CI
- [x] Added new tests

`bullmqCloseWhileStarting.test.ts` runs a small server that never answers `INFO`, so a connection stays in its start for as long as the test needs. It covers a worker, a queue on the shared connection, and that a failed start is still reported to a listener.

| | Before | After |
|---|---|---|
| New test | 2 of 3 failed, 3 unhandled rejections | 3 passed |
| BullMQ alone: worker closed 0 to 3 ms after its start | 97 unhandled in 300 | 0 in 600 |
| `alertNoticeRecovery`, 100 temporary cases that end 0 to 3 ms after the start, under CPU load | 100 passed, 9 unhandled, exit 1 | 100 passed, 0 unhandled, exit 0 |
| `alertNoticeRecovery`, its "dismissed" case 100 times, under CPU load | 0 unhandled | 0 unhandled |

- New test and `bullmqCronParser.test.ts`: 10 passed, 20 times in a row.
- `alertNoticeRecovery.integration.test.ts`: 39 passed, 20 times in a row, exit 0 each time.
- The 41 integration files that use a worker: 40 passed and 1 is skipped because it needs a live key. No unhandled rejection.
- `pnpm pre-pr`: 60 checks passed, among them ESLint. The API typecheck ran out of memory and is left to CI.

### Not verified

- The unmodified integration test did not fail here in 100 repeats of the suspect case. The link to the merge queue failure is the same message, the same stack and the same outcome.
- The full API typecheck. The compiler finds no error in the two changed test files.
- The full unit and integration suites: left to CI.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms: Linux only
- [x] No secrets, credentials, or personal data included

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXFPPrj49qsJMfYEw9H
