# Handoff, round 2: PR #14940 (wave #14572, W10 of #13883)

**PR:** https://github.com/LanternOps/breeze/pull/14940, branch `feature/13883-agent-hot-path/wave-14572`. Not merged. One commit per fix, plus merges of main. CI had not reported on the round 2 commit when this was written; on the round 1 commit its type check, API tests and all integration shards had passed.

## Fix 1: overlapping script-monitor ticks

- A tick takes `pg_try_advisory_xact_lock(hashtext('monitor-script-tick'))` as its first statement. When it is held, the tick does nothing, logs one debug line and returns `overlapped: true`. The lock ends with the transaction, also when the tick fails (tested).
- Red on real Postgres: 3 due devices, 2 monitors, two ticks at the same time gave 2 probes per device and monitor. Now 1. A device that came online meanwhile gets one probe per monitor on the next tick, and no other device gets one.
- Quiet tick, 2 monitors x 10 devices: 7 statements, now 8. Policy and group reads stay at 3.

**Do the other two ticks need the same guard?**

| Tick | Two at the same time | Needed |
|---|---|---|
| Network checks, one organization, 3 failing checks | 3 alerts, 3 episodes, no errors | No: the row lock on the monitor state and the unique index on open alerts prevent duplicates |
| Security-scan schedule, 3 devices | 6 scans queued | Yes, not done here |

The scan problem is older than this PR: `schedulePolicyScans` looks for busy devices and then inserts, without a lock, and this PR does not touch that file. The claim allows one scan per device at a time, so the second scan runs after the first. Both probes were one-off tests and are not committed.

## Fix 2: #14949, one failing network check

- In `withDbTransaction`, catch outside: the choice of each check's device, the evaluation of each device, and each check inside that evaluation. The last is in `alertService.ts` and applies to the network-check sweep only. It is needed because all checks of an organization usually land on one device, where a savepoint per device would still lose them all.
- Red on real Postgres, 0 alerts stored each time: SQL error writing the second of three alerts; choosing the second check's device; evaluating one of two devices; after the second alert was written. Now the others are stored. In the first three cases the error is logged and reported once.
- **Events:** the event is staged on the alert's own row and published from it after the commit. An alert undone by a savepoint has no row, so nothing is announced (tested: published events equal stored alerts).
- **A trap this opened, closed in the same commit:** a failed check does not stop the evaluation, so the sweep would have counted it as evaluated and closed its open episode on the previous device. The evaluation now names the failed checks. They count in `checksFailed` and keep their episode (tested; the test fails without it).
- **Statements:** savepoints only. Per sweep: 9 instead of 4 for 2 checks, 6 instead of 3 for 1. All other statements are equal (42, 28, 47 and 62 in the four pinned cases). The policy pins stay at 3 and 21; savepoints are now pinned too.

## Checks, on the final code (only docs from main came after)

- `npx vitest run --config vitest.integration.config.ts` on 36 related files (the four files of this change included): 504 passed, 1 skipped.
- `npx vitest run` on all 220 contract and scan files: 7,824 passed. On the unit files of the changed code: 273 passed.
- `node --test .github/scripts/integration-suites.test.mjs`: 26 passed.
- `pnpm pre-pr`: 56 passed (eslint for the API included), **1 failed: the API typecheck was killed for lack of memory**, as in round 1, so CI decides it. A smaller typecheck of 30 files (every changed one and every caller) and all they import found 0 errors.

**Refused calls:** none. GitHub comments get a footer added automatically, so the Strix comment is not only its one line. The Strix check did run in round 1.

## Not verified

- The full API typecheck (out of memory here) and the full suites: left to CI.
- The 3,000-probe tick from the review was not repeated.

## Decisions for the owner

1. **Security-scan schedule:** add the same lock in a follow-up? Recommended: it is small, and the double scan is reproduced.
2. **Long ticks:** a script-monitor tick that outlasts its schedule makes others skip, so probes in a very large fleet can come later than their interval. The lock stops duplicates; it does not make a tick shorter.
3. **Failed link between an alert and its episode** (older, also in the device sweep): that one error is reported twice and costs the check its alert, although the code means to keep it. Left alone because the fix changes the device sweep too.
4. **A weak older test:** in `alertService.diskRunway.test.ts`, "its open episode is not detached" passes only because a mock is missing; its fixture rows are out of step. Production code is not affected.

Nothing is left running: the test stack and the container daemon are stopped.
