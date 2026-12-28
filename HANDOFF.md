# Handoff: PR #14535, Sentry event budget

PR: #14535, https://github.com/LanternOps/breeze/pull/14535 (open, not merged). Branch `fix/sentry-standing-condition-budget`, last commit `046a66cab7`.

## The two findings

1. **Daily ceiling: fixed.** The process budget is a sliding 24-hour window: at most 100 error events in any 24 hours per process. Memory is at most 100 timestamps. The old refill test now expects each send to free its place exactly 24 hours later.
2. **Refused event spending the error's allowance: fixed.** `createEventThrottle` takes the budget as an option. The error's own limit is checked first, the budget last, and both are charged only when both allow the event. The held-back count is kept until an event of that error passes. A fake-clock test runs the requested sequence through the real `beforeSend`.

Docs (`environment.mdx`, `SENTRY_DSN` row) were rewritten to match the code, and the docs index was rebuilt. The rebuild also picked up docs text already on `main` that the committed index lacked.

## Review summary

Review run: in-session reviewer subagent. It reviewed the first fix commit and found no blocking defect.

| Finding | Action |
|---|---|
| Budget warning never counted the refusals after its last line | Fixed, test added |
| Docs said the limits stop a fault using up the quota | Reworded |
| The 6-hour interval was only loosely tested | 7-day test now expects exactly 32 events |
| A sixth event could go out right after a burst | Fixed, test added |
| Docs did not say what happens to an error no longer tracked | Added |
| An event lost after `beforeSend` still counts as sent | Not changed, listed under "Not verified" |

The fixes made after the review were not reviewed again.

## Checks

| Check | Result |
|---|---|
| `npx vitest run src/services/sentry` | 12 files, 115 tests passed |
| `npx vitest run contract` (run as two shards) | 291 files, 9,650 tests passed, 3 skipped. Run before the last merge of `main`, which changed no API source |
| `pnpm pre-pr` | 58 checks passed, 1 failed: the API typecheck ran out of memory and did not finish, so it is **left to CI**. A separate `tsc` run over only the two changed `.ts` files passed. Also run before the last merge of `main` |

An earlier contract run was stopped part-way and restarted, because the code changed while it ran.

## Seen red

- Any-24-hours test: 199 in the busiest 24 hours, 100 expected.
- Drained-budget test, with only the ceiling fixed: the new error's next occurrence was refused after the budget had room.
- Count across both limits: `1-9` where `10-99` was expected.
- Refill clock: a sixth event went out right after a burst.
- Refused-event log: the last 7 refusals were not counted.

## Refused calls

None. Every GitHub write succeeded.

## Not verified

- A running stack sending to a real Sentry project.
- Behaviour when the system clock is stepped (the window uses wall-clock time).
- API typecheck, full API unit suite, web suite and integration suites: left to CI.

## Decisions for the owner

- **A full 100 at once means up to 24 hours of silence.** After an outage spends the whole budget, that process sends nothing until the first event is 24 hours old. The alternative is a smaller burst plus a steady refill, for example 50 at once and 50 spread over the day. That also never exceeds 100 in 24 hours and never goes fully quiet, but sends less of a sudden outage. I kept 100 because the brief's test sequence expects 100 distinct errors to be sent.
- The budget resets when a process restarts, so a restart loop gets a new 100 each time. The docs say that counts restart. Sharing the count between processes would need Redis.

## Release note

Server-side Sentry reporting is limited so that a fault that never clears costs less of your quota: each distinct error sends 5 events, then one every 6 hours, and each API or worker process sends at most 100 error events in any 24 hours.
