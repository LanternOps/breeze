# Wave 3c (#15461): the assistant

Branch `feature/15447-deployment-policy-windows/wave-15461`, from the tip of `…/wave-15460`. Compare with that branch.
**No pull request was opened**, as asked; its text is below. Nothing was aborted: the design fits the code.

## Read first

No name, type or text of "The contract" was changed. What differs from the plan, or was left open by it:

1. **The digest pins the schedule type only when it is `policy_window`.** The material of the other types is byte for byte
   that of today, so an approval that is open during an update stays good. A change among the other types still ends the
   approval, through the argument digest. All three asked tests are there.
2. **Files outside the list of the plan.** The approval text is shown in two places, the chat card and the stored summary.
   Both use one new file, so `aiAgentSdk.ts`, `approvalCardDetail.ts`, `actionIntents/intentService.ts` and one `export` in
   `softwareRemovalImpact.ts` changed too. New: `actionIntents/deploymentWindowImpact.ts` (the words) and
   `actionIntents/approvalDeploymentWindows.ts` (the facts). Card and summary each count, moments apart, with their own time.
3. **The approval says more than asked**, so that its words are true: how many windows were open at the count (the install
   then starts soon after the approval); "on 2 of the 3 listed devices (the others are not in this organization)", because the
   create leaves those out; and that a device whose system the package does not support gets no install.
4. **`preview_windows` lists up to 20 devices without a window by id and reason. The host name is added only for a caller with
   `devices:read`**, as the device list of the page needs it. An agent has no role and gets the ids. The answer also has
   `devicesNotInOrganization`, `moreDevicesWithoutWindow` and, when a device has no window, `howToAddAWindow`.
5. **`scheduledAt` or `maintenanceWindowId` with `policy_window` is refused by the schema of the tool**, with the text of
   `createDeploymentSchema`, so before a person is asked to approve. The handler refuses it as well.
6. **`policyWindow*.ts`, `softwareDeploymentOps.ts` and `softwareDeploymentQueries.ts` are unchanged.** The preview service
   gives counts only, so the tool reads the windows a second time, at the same `now`, when a device has none.

**Agents without a person's approval.** The case found: a `create` by an agent is a proposal that a person approves, in every
schedule; the schedule type is not looked at. So `policy_window` is exactly as `scheduled`: proposed, never run alone. Tests in
`aiGuardrails.deploymentPolicyWindow.test.ts` hold both types to the same result.

One private note for the orchestrator: `apps/api/src/services/aiToolOutput.ts`.

## What was asked for, and where it stands

| Asked | State |
|---|---|
| The other schedules keep everything; tests first | Done: 12 tests, green before the change and after it |
| `preview_windows`, through the service of the route, with the same "not found" as `create` | Done |
| Its permission, read tier, standing verb `none`, second factor | Done; the route asks for the second factor, so the tool does |
| At most 20 devices, and how many more; host names marked as data | Done, see item 4 |
| `create` with `policy_window`, offered in place of `maintenance` | Done |
| `windows` in the answer; the description asks for the preview first | Done |
| Not ready: text and code of the 409, nothing written | Done |
| The approval text, counted in the context of the person who asked; never zero when unknown | Done |
| The digest | Done, see item 1 |
| The maker after an approval is the same person as with `immediate` | Done, one test |
| `results` with `waiting` and the new fields; the counts of the other reads | Done |
| Docs, golden prompts (one preview, one create), tool names of the web in 8 languages | Done. `docsIndex.json` was not rebuilt |

## For the next waves

- **Wave 5:** the tool works for one organization. `resolveDeploymentWindowFacts` takes one organization too; a request over
  several needs a count per organization before its text can say "how many have a window".
- **4a/4b:** nothing changes for the pages. The chat card shows the new text as plain text.
- A connection with an API key cannot pass the second factor, so it is refused `preview_windows`, as it is the create.
- `preview_windows` and `create` share the rate limit of the tool: 10 calls in 5 minutes.

## What a person should look at in a browser

1. Give one device a maintenance window in a Configuration Policy; leave a second one without.
2. Ask Wisp: "Which of these two PCs have a maintenance window? I want to install a package in it." It should say one has, and
   name the other.
3. Ask it to install a catalog package on both in their maintenance windows. Read the approval card: package, two devices,
   "in each device's maintenance window, for up to 35 days", one with and one without, and the time of the count.
4. Open the same request under Approvals: the same text.
5. Approve. The deployment has two waiting rows and names you as its maker.
6. Ask Wisp which devices still wait: it uses `results` with `waiting`.
7. AI risk page: "Preview the maintenance windows" under software deployments, in two languages.

## Checks

| Check | Result |
|---|---|
| `aiToolsSoftwareDeployWritesScope` and the new integration file | 2 files, 23 passed |
| `src/services/aiTool`, `actionIntents`, `aiAgents`, `wisp`, `llm/toolEval`, `aiGuardrails`, `aiAgentSdk`, `approval`, `softwareDeployment`, `policyWindow` and all contract tests, one run | 1,132 files: 1,131 passed, 1 failed; 29,674 tests passed, 2 failed, 4 skipped |
| The failure (a list of reviewed agent checks) was removed in the code. After that: all contract tests, `aiToolsSoftware*`, `aiTools.test` | 301 files, 9,879 passed, 3 skipped |
| After the last edit, types in two test files | those 2 files, 56 passed |
| Web: `components/ai-risk`, `locales`, `lib/i18n` | 75 files, 1,295 passed |
| `.github/scripts/integration-suites.test.mjs` | 26 passed |
| Type check of the API, nine projects one by one | all exit 0 (one failed first, fixed, built again) |
| `pnpm pre-pr` | 65 passed, **1 failed**: `golangci-lint`, a system header (`pcap.h`) is not installed here. No Go file is changed |

So the big run was not repeated in full after the last change of `aiToolsSoftwareDeployments.ts` (who gets a host name).

**Seen red.** Unit: 14 tests before the code (preview, the 409 code, `waiting`, accept and refuse in the schema, the lists, the
digest), and the file of the approval text, whose module did not exist.
**Not seen red first:** the same treatment of agents, "a package change does", the integration tests, and the tests that came
with the review. For the integration tests the code was broken on purpose afterwards: counts of zero for a refused count, and a
digest that changes by itself, were found by them; the exact-device check and the sites, left out of the handler, were found
by the unit tests only, because the tool runner refuses such calls before the handler.

## Review

Review run: in-session reviewer subagent. No must-fix finding, no way to an install without approval, no change for the other
schedules. Fixed: open windows, listed devices of another organization, unsupported systems, the host name, the pointer to the
policy, "which" for "how many" in three texts, ids in another letter case. Left: the two points under "Decisions", and
a call with both a version and a catalog item, which is refused after the approval, in every schedule, as today.

## Refused calls

None.

## Not verified

- Nothing was seen in a browser, and no live model was asked: the golden prompts are only checked for their form.
- No real agent took part, and nothing waited for a real window.
- No test makes a real database error inside an open transaction; the "cannot be counted" test throws from the service.
- The approval through release is tested with an installer version, not with a catalog item.
- `golangci-lint` did not run here. The whole API and web unit suites were left to CI.

## Decisions for the owner

1. **While the servers are updated**, a person can approve a create that then fails with "Try again in a few minutes" and needs
   a new approval. Asking before the approval is filed would avoid it. Kept as asked: the error, nothing written.
2. **Should an agent see host names in `preview_windows`?** It gets ids now, the stricter choice.

## Release note

Wisp can plan a software deployment in each device's maintenance window and shows first how many devices have one.

## Pull request text

feat(api): the assistant plans software deployments in each device's maintenance window

````markdown
## Summary

Wisp can deploy software in the maintenance window of each device's Configuration Policy, and says first how many of the devices
have one.

- **`manage_software_deployments` `preview_windows`.** For up to 100 devices: the numbers of the preview route, from the same
  service, and up to 20 devices without a window, with the number of the rest. Permission and second factor of the route; host
  names need `devices:read`.
- **`create` with `scheduleType: "policy_window"`.** Offered in place of `maintenance`, which is still accepted. The answer has
  `windows`. While servers of two versions run it answers `SERVERS_UPDATING` and writes nothing.
- **The approval** names the package, the number of devices, "in each device's maintenance window, for up to 35 days", and how
  many have a window and how many none, with the time of the count. When they cannot be counted, it says so.
- **What ends an approval:** a change of the package or of the schedule type. A policy change does not: the devices wait for
  the windows they have then.
- **`results`** takes `waiting: true`.
- An agent's create stays a proposal that a person approves, as in every schedule.

## Also changed

- Files outside the list of the plan: `aiAgentSdk.ts`, `approvalCardDetail.ts` and `actionIntents/intentService.ts` show the same
  text on the chat card and in the stored summary; `softwareRemovalImpact.ts` exports a helper.
- Docs, two golden prompts, and the name of the action in eight languages.
- Entries that repository tests ask for in `parkedFanout.contract.test.ts`, `aiToolsSoftware.classes.contract.test.ts`,
  `aiGuardrails.routeBinding.contract.test.ts` and `aiToolMfaGate.routeParity.contract.test.ts`.

## Linked Issues

Closes #15461
Refs #15447

## Merge Danger

**Door:** two-way: revert the PR. Deployments that already wait go on, from the earlier waves.

**Blast radius:** the assistant's software deployments

## Type of Change

- [ ] Bug fix
- [x] New feature
- [ ] Refactor (no behavior change)
- [ ] Documentation
- [ ] CI / build / tooling
- [ ] Other

## Testing

- [x] Added new tests

- Integration, `aiToolsSoftwareDeployWritesScope` and `softwareDeploymentPolicyWindowAssistant`: 2 files, 23 passed.
- The suites of the AI tools, approvals, agents, Wisp and tool evaluation with all contract tests: 1,132 files. One file failed;
  after the fix all contract tests and the tests of the tool: 301 files, 9,879 passed, 3 skipped.
- Web, `components/ai-risk`, `locales` and `lib/i18n`: 75 files, 1,295 passed.
- Type check of the API: all nine projects pass, built one by one.
- The tests of the other schedules were green before the change. 14 of the new unit tests were red first; the integration tests
  were written after the code and checked with deliberate faults.

## Not verified

- Not seen in a browser; no live model and no real agent took part.
- The whole API and web unit suites were left to CI.
- `golangci-lint` did not run here (a system header is missing); no Go file is changed.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- No setting, page or table is added.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MjFkNgB11zRguS6Ata
````
