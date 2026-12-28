# Handoff: schedule a script from the run dialog (spec)

**PR:** #15627, https://github.com/LanternOps/breeze/pull/15627 (draft, to `main`, `Refs #14941, #14970`)
**Branch:** `docs/spec-schedule-script` at `347c9de17c`
**File:** `docs/superpowers/specs/2026-12-28-schedule-script-from-run-dialog-design.md` (348 lines)

## Summary

- The run dialogs get one choice, **When**: Now, Once at a time, or On a schedule. Now stays exactly as it is.
- The other two make and enable a normal flow with one script step, after one question in the same place.
- The premise holds: no run dialog has a time today, and scenario S8 in `ui-coherence.md` records it as a fail.
- Compared: hand off to the flow editor (A), make the flow in the dialog (B, recommended), a new table (C).
- No new table, migration, permission, role or setting. No agent change. No address changes.
- One addition to the flow document: a "once" trigger. Flows have only cron rules today. After its run the flow
  switches itself off and reads Finished.
- One new address: `POST /flows/publish` saves and enables in one transaction. `GET /flows` gains filters by
  script, device and group, the next start and the last run.
- Where it is found: script runs page, Scripts tab of the device, Device groups page, and `/flows`.
- Stop is the existing Disable. Change is the existing editor.
- Offline device: waits or is skipped, as chosen. Device joins or leaves the group: counts from the next run.
- Script that needs an approval: approved in advance with a device limit, or each run waits for approval.
- Maker loses the permission: the next run starts nothing, the flow pauses with the reason, a colleague enables it.
- Ten parts, each at most about 800 lines, no file with two owners. Parts 1 and 2 must ship in one release.

## Decisions for the owner

1. Should the two built-in technician roles be able to schedule? They lack `automations:write`. Recommended: change
   no role now. No answer: they see the choice disabled, with the reason.
2. Is "Run without asking each time" preselected? Recommended: yes. No answer: yes.
3. May a selection of several organizations be scheduled? Recommended: not in this version. No answer: refused, with
   the reason.
4. Daily schedule and offline devices? Recommended: skip for daily and custom, wait for once, weekly and monthly. No
   answer: the same.
5. A "once" flow afterwards? Recommended: it stays, as Finished. No answer: it stays.
6. On while Flows are marked as a preview? Recommended: yes. No answer: on, and the mark stays.

Question 1 matters most: without a role change, the technicians of a new installation cannot use the feature.

## Review

Review run: in-session reviewer subagent. One round, code reading only: 13 findings, all settled in the spec. The
largest: a "once" flow could be switched off while its start was still being retried; Finished could not be told from
a stop; one organization over the limit pauses a partner-wide schedule for all. The fixes were not reviewed again.

## Checks

| Check | Result |
|---|---|
| `pnpm pre-pr`, first commit | 58 passed, 0 failed, 0 skipped |
| `pnpm pre-pr`, final commit after merging `main` | 58 passed, 0 failed, 0 skipped |

- Neither run included a typecheck or lint: `pre-pr` selects them by changed package, and none changed.
- API, web, contract and integration suites were not run. They are left to CI. CI results were not read.
- **Seen red:** no check. `pre-pr --help` started the real checks and stopped with a broken pipe, because its output
  was cut off; that run does not count.
- **Refused calls:** none.

## Not verified

- Nothing was run in a browser. Statements about today were read in code at `56ea2f8bf7`.
- Line counts per part are estimates.
- Whether the web app can already read the time zone of the organization and the partner everywhere the dialog opens.
- That nothing removes an older waiting copy of a script when a newer one is queued for the same offline device. A
  text search found no such rule; question 4 rests on it.

## Release note

None now (design only). For the feature: "Run a script once at a chosen time or on a schedule, from the same dialog
that runs it now."

## Private notes for the orchestrator

None.
