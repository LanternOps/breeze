# Handoff: policy and baseline pages show only controls and scores that are real

- PR: #14963, https://github.com/LanternOps/breeze/pull/14963
- Branch: `fix/policies-true-controls`, base `main`.
- Issues: Refs #14912, Refs #14905.

## Answers the brief asks for

**Part 1, what a delete route would have to handle**
- Results: `audit_baseline_results` cascades on a baseline delete, so the compliance history of every device for that baseline would go with it.
- Apply requests: `audit_baseline_apply_approvals` cascades too. Pending and approved requests, and work already queued for them, need an answer before the row goes.
- Assignments: there is no assignment table. The active baseline is one per organization and operating system, so deleting the active one leaves that system without drift evaluation.
- Partner-wide ownership: the table is `org_id NOT NULL` today; there are no partner-wide baselines. If they come, the delete needs the partner-wide write gate and must cover results in every organization.
- An audit log entry and a confirm dialog that names what is lost.

**Part 2, the choice**
The web sends the row's stored settings. The list route returns the complete row, `settings` included, so no API change and no integration case was needed. Trade-off: a list loaded before somebody else edited the baseline sends back the older settings.

**Part 3, readers of the CIS average with no results**
- Web card: "Nothing scanned yet". Failed read: error with Retry, tabs stay usable.
- Assistant tool `get_cis_compliance`: `null`.
- Posture report and Trust Center: already "not assessed".
- Portal, mobile app, exports: do not read it. The tenant export holds raw result rows.
- The fleet health `averageScore` is a reliability score, not CIS.

**Part 6, what the API lacks**
`GET /policies/:id/compliance` answers "not found" for a configuration policy without an organization. A status for a policy managed by the MSP needs a read over the organizations the caller can see, with the numbers per organization or a clear statement of what they cover. Until then the tab says so and points to the device's Compliance tab.
The numbers now come from a count over all results by status, limited to the policy's current rules and its organization's devices. The list still shows the first 50 without paging, and the note says so.

`components/shared/states/` was not on `main` at the start or at the last merge, so the alerts are inline markup.

## Review summary

Review run: in-session reviewer subagent. Seven findings, all checked in the code.
1. The numbers cover the rules the policy has now: done, with a unit and an integration test.
2. The numbers cover the devices of the policy's organization: done, same tests.
3. "Only reports" and a script on another rule of the same set: docs qualified; behaviour unchanged, see decisions.
4. Docs index not regenerated: done.
5. Active switch and a newer edit by somebody else: kept, see part 2.
6. The assistant's reference still lists the maintenance notification fields: kept, see decisions.
7. French wording "stratégie" changed to "politique" in the new strings.

## Checks

- `pnpm pre-pr`: 59 passed, 1 failed. Lint (API, web), the contract scripts and the web and docs typechecks passed. **The API typecheck was stopped for lack of memory: no result, left to CI.** This run used the default of 4 jobs instead of the requested 2 (it was started by a `--help` call, which the script does not support); the typechecks ran one at a time.
- Web: audit baselines, CIS, software, peripherals 846 passed; configuration policy feature tabs, Compliance Status, detail page, copy dialog 1094 passed; `src/locales` with `src/lib/__tests__` 1362 passed, 1 todo; `src/locales` again after the last string change 602 passed.
- API: CIS routes, assistant tool, score, policyManagement, docs index 209 passed, after the last change.
- Integration on real Postgres: `policyComplianceSiteScope` and `deviceComplianceLiveRules` 9 passed, `siteAggregateScope` 17 passed.
- The last merge of `main` brought documentation only.
- CI was still queued when this was written.

## Seen red before the change

- Part 1: 1 web case. Part 2: 2 web cases.
- Part 3: 4 web, 4 API. Part 4: 3 web.
- Part 5: 2 of 3 web; the "keeps stored values" case was already green and is a guard.
- Parts 6 and 7: 6 web, 2 API; integration "counts all results behind a page" (total 1 instead of 2).
- After the review: 1 API unit, and integration "counts live rules on the devices of the policy organization".

## Refused calls

- No GitHub write was refused.
- Container image pulls for the test stack answered 429 Too Many Requests at first; a later retry worked and the integration files ran.

## NOT verified

- API typecheck (see above).
- Whole API and web unit suites and the other integration suites: left to CI.
- No page was opened in a browser.
- The translations were not read by native speakers.

## Decisions for the owner

1. "Not available yet, only reports" is true for that rule. When another rule in the same set has a script, that script still runs when the set fails. Should the fallback run only when the failing rule has no remedy of its own?
2. A CIS scan that evaluated zero checks is stored with score 100 and counts in the page average; the posture report leaves it out. Should the page leave it out too?
3. The audit baselines compliance average is 0 when there are no results. Same treatment as CIS?
4. The assistant's reference still lists `notifyBeforeMinutes`, `notifyOnStart` and `notifyOnEnd`. Removing them alone could let an assistant edit reset stored values to defaults. Remove the settings altogether, or build the notifications?
5. The API still accepts `software_deploy` as a remedy, so stored rules can be saved. Close it for new rules later?
6. A script remedy with no script chosen also does nothing. Should the form require a script?
7. For a viewer who can only read, the Retry buttons inside the feature forms are disabled together with the form.
8. Should the Compliance Status list get paging?
9. One private note for the orchestrator: `apps/api/src/routes/policyManagement/compliance.ts`.
