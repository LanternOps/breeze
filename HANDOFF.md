# Handoff: Backup page, fourth round

## Verdict

Both pull requests are ready to merge from this side: #15006 first, then #15018. The point that was left is done; nothing else changed.

- **#15006**: a failed check is no longer current when its job had a restore point and none is left. A job that never had one keeps its failure; the history keeps every row. SQL and in-memory copy use the same rule, with the organization condition of the other parts.
- **#15018**: the branch of #15006 is merged in.
- On both branches the release note draft is what `main` has. `CHANGELOG.md` is not touched.

## Checks

- Seen red first: the integration test and two cases of the in-memory copy.
- #15006: backup suites API 1926 and web 962 passed, guards, locales and sign-in 2053 passed, 1 todo; `backupVerificationSiteScope.integration.test.ts` 3 passed.
- #15018: backup suites API 1939 and web 1041 passed, guards, locales, store and sign-in 2077 passed, 1 todo; contract tests 9464 passed, 3 skipped, with a limit of 20 seconds per test.
- `pnpm pre-pr` on both: 59 passed, 1 failed. The API typecheck runs out of memory here. Its runtime code and the changed test files pass on their own.
- `pre-pr` and the contract tests ran before the last merge of `main`, which changes no backup code; the suites ran again after it.
- The new condition uses `backup_snapshots_job_id_idx`, seen in the query plan on generated rows of 20 organizations.

## Not verified

- The complete API typecheck, the whole unit suites and the other integration suites (left to CI).
- A real browser, a real agent, a real Hyper-V host.
- Translations were not read by native speakers.

## Decisions for the owner

1. Hyper-V and SQL Server jobs, jobs from a policy with custom settings, and older jobs match only themselves. Their failure stays until that same backup is checked again or its restore point is deleted. Recording what such a job covers would let a newer backup replace it.
2. A job with a restore point named on its row, but without one stored, counts as one whose restore point is gone.

The other decisions of the third round stand.

## Release note

- **The Backup page asks before it acts** (#14917). Applying a checkpoint, stopping a VM, deactivating a vault, "Run overdue", cancelling a restore, applying immutability and releasing a protection now ask first and name what they act on. An inactive vault can be activated again from the page. The overdue and attention lists say how many entries there are when they show only the first 20, and "Run overdue" tries the devices listed. The Hyper-V tab says from when each state is and asks the host again after an action. When no answer to an action came back, the row says that it is not known whether it ran, and the action stays off until a discovery shows its effect or you confirm that you want to run it again; the question says what a second run does. This holds in the browser tab until you sign out, also on another page and after an organization switch. When the answer to the start of a restore is lost, the wizard no longer calls it failed: it points to the restore history, and Start comes back only after you confirm. New fields: `overdueTotal`, `attentionTotal` and `attentionTotalIsMinimum` on `GET /backup/dashboard`, `discovery` on `POST /backup/hyperv/discover/:deviceId`. A Hyper-V discovery, checkpoint or power action that the host does not answer in time now answers `503` with the code `command_timeout` instead of `200`, also when the agent loses its helper while the action runs. A restore that the API refused to send answers with `code: "dispatch_refused"` next to `error`.
- **The Backup page says when a check failed** (#14917). A list, history or estimate that could not be read now shows an error with Retry instead of "all is well", an empty list or a zero. "All checks passing" needs at least one passed check, and a failed or partial check stays under "Recent Failures" until a later check of the same backup, or of a newer backup of the same thing, passes. A failed check of a Hyper-V or SQL Server job, of a job from a policy with custom settings instead of a backup profile, or of an older job is replaced only by a check of that same backup, because the job does not record what it covered. A failed check also ends when the restore point of its job was deleted, for example by retention; the history keeps it. Decommissioned devices are left out; a success rate with nothing finished has no value. A cancelled restore is no longer green, and the result of "Run all" names the devices that did not start, with the reason; a device whose policy has no backup destination is one of them. The dialog of "Run all" names them before the run, and "Run overdue" says how many overdue devices were not started. A VM restore starts only when the size of the machine was read or could not be read. The assistant says when it could not read the verification history. SQL Server discovery says how many instances it found. The recovery token list shows only what the server has, loads further pages, and no longer keeps a copy in the browser; no snapshot is chosen in advance. API, additions only: `overdueError` and `overdueTotal` on `GET /backup/dashboard`, `leftOut` on `GET /backup/jobs/run-all/preview`, the filter `currentFailures` with `total` on `GET /backup/verifications`, `notStarted` on `POST /backup/jobs/run-all`, `code` on a `409` of `POST /backup/jobs/run/:deviceId`, `readFailed` on `GET /backup/verifications` and `GET /backup/recovery-readiness`, a `503` with the code `command_timeout` (it was `200`) when a device does not answer a SQL Server discovery in time, `discovery` on `POST /backup/mssql/discover/:deviceId`, `pagination.total` on `GET /backup/bmr/tokens`.
