# Handoff: software wizard, patches and software policies

PR: #15099, https://github.com/LanternOps/breeze/pull/15099
Branch `fix/software-wizard-follow-ups`, base `main`. One commit per part, plus one test-only commit, one commit with the review findings and three merges of `origin/main`. Head: `dc14751e3e`.

## Each point

| Point | State | What a person sees differently |
|---|---|---|
| 1. The wizard swaps the package | Done | Opened from a package, the wizard selects that one or none. If it is not in the list, it is read by its own id (`GET /software/catalog/:id`) and can be chosen like any other. If it cannot be selected, a notice names it and gives the reason: not in the catalog, no version to install, versions or package could not be loaded, or (fleet deployment) it belongs to one organization. "Start New Deployment" follows the same rule. Without a package the first deployable one is still preselected. |
| 2. Bulk decline | Done | It stops after three requests in a row without an answer: "Declined: 1. Failed: 3. Not sent: 2. …" Any HTTP answer, a refusal or a server fault included, starts the count again. |
| 3. Maintenance window picker | Done | "The deployment goes to the devices chosen in this wizard; only the times of the window are used." |
| 4. `/patches` F3 | Done | Approving ticked patches asks first, with the number and for whom it counts: the devices in the ring, or all organizations under the partner. |
| 4. `/patches` F5 | Done | A bulk approval or decline that worked says so with the number. If part of an approval fails, the approved part is still reported. |
| 5. `/software-inventory` F3 | Done | A choice Active / Inactive / All, kept in the address. An inactive policy has "Activate", which asks first and warns when the policy enforces its rules. |
| 5. F2 | Done for what the page can do | The tile shows the server's total of active policies. A note says "Showing 100 of 140 policies" when more exist. The missing ones cannot be paged to. |
| 5. F6 | Done | Choosing a security agent state stays on the Policies tab. |
| 6. `/software` F25 | Done | "Organization" instead of "customer" in the wizard, 8 locales. The other half of the finding (a raw planned time) was already fixed on main and was left alone. |
| 6. F24 | Done | The device step speaks of devices only; the tip says that groups are under Advanced. |
| 6. F14 | Done | Cancelling asks first from the list and from the deployment, with the number of devices without a result. It says that an install that was already sent or has started is not stopped and that its result is not recorded. |
| 6. F13 | Done | Both chosen days count as whole days in the reader's own time, for deployments and for fleet requests. |

All other findings still held on `origin/main`.

## What the server would have to send

- F2: nothing new for the total. To reach policies past the first 100, the page needs paging (the route already takes `limit` and `offset`).
- F3: `GET /software-policies` has no value for "all". The page reads active and inactive separately and joins them. One read with `isActive=all` would remove the second request.
- F14: the counts put "waiting", "sent" and "running" together as pending. A separate count of installs already sent would let the question say how many will still run.

## Release note

- The software deployment wizard no longer selects another package when the one you opened it from cannot be deployed. It says why and lets you choose.
- Approving several patches at once now asks first and says for whom the approval counts. Bulk approvals and declines confirm how many patches they covered, and a bulk decline stops when the server no longer answers.
- Inactive software policies can be listed and activated again.
- Cancelling a software deployment asks first and explains what happens to installs that were already sent.
- The "to" date in the deployments list includes the chosen day.

## Review

Review run: in-session reviewer subagent. 11 findings, none of high severity. 10 fixed:

- a lost part of a large approval hid the parts that were approved
- the cancel question could come back by itself after a retry
- a policy could be listed twice for a moment under "All"
- the cancel text left out installs that were sent but had not started
- activating a policy did not say when its check was not scheduled
- three tests asserted too little
- French used two words for a package
- "Switch on" stood next to "Deactivate"; it is now "Activate"

Not changed: Spanish texts use both "partner" and "socio". Each new text follows its neighbours; the split is older than this branch.

## Checks

| Check | Result |
|---|---|
| `vitest run src/components/software` (two halves) | 831 passed |
| `vitest run src/components/patches` | 583 passed |
| `vitest run src/lib/i18n src/locales src/lib/__tests__` | 1807 passed, 1 todo |
| `vitest run contract` (API) | 9467 passed, 3 skipped |
| `eslint src` (web) | 0 errors |
| `astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr` | 57 passed, 0 failed, 0 skipped (on `f8e829f7f0`) |

The three web `vitest` rows ran on the head commit. In a first run there, with four suites at once, two tests hit the 5 second test timeout (one guard test, one patches test). Both suites passed completely when run alone.

`pre-pr` ran on the commit before the last merge. That merge brought two commits from `main` that share no file with this branch, so `pre-pr` was not repeated. The contract, lint and separate `astro check` runs were before the merges of `main`; the changes of this branch are the same since then.

Seen red first: 11 wizard cases (part 1), 2 decline and 5 approval cases (2, 4), the window sentence (3), 10 policy cases (5), 7 cases for the deployments and the wording (6), and 8 cases for the review findings. The date tests of the deployments list also passed with a time zone other than UTC.

## Refused calls

None. The PR and its comments were made through REST.

## Not verified

- Nothing was clicked through in a browser against a running stack.
- The translations were not read by native speakers.
- The whole web and API unit suites, the integration suites and E2E: left to CI.
- The API typecheck was not run on its own: nothing under `apps/api` changed.

## Decisions for the owner

- "Three requests in a row without an answer" counts only requests that got no HTTP response. A 5xx from a gateway counts as an answer, so it does not stop the run.
- In fleet mode, a package that a person picked is taken out of the selection when it belongs to one organization, and none takes its place. A package the wizard chose itself is still replaced by the first one of the partner.
- The row button for a deployment is still labelled "Cancel"; the question says "Cancel deployment" and "Keep deployment".
- A policy generated from a configuration policy has no "Activate" button; it is managed where it comes from.
