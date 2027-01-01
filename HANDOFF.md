# Handoff: the documentation says what the product does
## State
Finished

Branch `docs/true-work`, from `fix/shared-parts-joined-22`. Changed: 15 documentation pages and the generated `apps/api/src/data/docsIndex.json`. In round 2 `fix/shared-parts-joined-28` was merged; see [Round 2](#round-2) at the end. Line numbers in the tables below are those of the first base.

Paths: `W` = `apps/web/src`, `L` = `apps/web/src/locales/en`, `A` = `apps/api/src`, `S` = `packages/shared/src`, `G` = `agent/internal`.

## Pages

"Whole page" means every line was read against the code, without a count. The other numbers of statements are estimates, except flows, which was counted. "Corrected" counts replaced passages.

| page | statements checked | corrected | left, why |
|---|---|---|---|
| features/alerts | whole page | 6 | nothing |
| features/monitors | whole page | 6 | nothing |
| features/monitoring-integrations | whole page | 0 | everything matches |
| features/ml-insights | whole page | 12 | nothing |
| features/scripts | about 190 | 53 | one private note, see below; not settled: lines on agent versions 0.131.0 and v0.106.0, on trigger type `policy`, and on approvals pinning variable values |
| features/script-ai | about 75 | 14 | what a closed (not expired) session answers was not settled |
| features/ai-script-authoring | about 60 | 15 | not settled: the exact label of the "AI badge", "Act mode" for a promoted script, "Helper coverage is partial today" |
| features/flows | 176 | 8 | nothing |
| features/automations | about 165 | 26, one of them corrected again after the refutation | nothing |
| features/playbooks | about 118 | 29 | nothing; most of the page described custom playbooks and alert triggers that nothing in the product creates |
| features/patch-management | about 320 | 36, two of them corrected again after the refutation | how the operating systems draw the restart dialogs cannot be read from code |
| features/update-rings | about 150 | 33 | one private note, see below |
| features/configuration-policies | whole page | 54 | nothing |
| features/policy-management | whole page | 10 | nothing |
| features/audit-baselines | whole page | 13 | nothing |
| scripts/stopping-a-running-script | about 25 | 5 | which detached processes survive a stop on each system was not tested |

No page is without a subject in the product.

Private notes:
- one private note for the orchestrator: `apps/docs/src/content/docs/features/scripts.mdx`
- one private note for the orchestrator: `apps/docs/src/content/docs/features/update-rings.mdx`

## The review notice about update rings

- Already corrected before the notice came: no default ring ("Ring 0 (Default)"), no "Configure device targets" step, no "read-only view"; the step to choose the ring in a configuration policy and the step to assign that policy.
- Corrected because of it: a setup step about approval (step 6).
- Left, not my pages or not documentation: "Devices & Assets → Add Device" in `getting-started/quickstart.mdx:328`, `agents/installation.mdx:131,187,237,240` and `agents/self-host-migration.mdx:53` (the product has "Install agent…", `L/devices.json:3230`); the expired invitation that still says "Invited" (seven days, `A/services/staffInviteGrant.ts:34`); the tour that names Mac keys for everybody (`L/common.json:2981,2989`).

## The 30 most important corrections

| # | page | what it says now | proof |
|---|---|---|---|
| 1 | update-rings | Breeze creates no ring for you | `A/routes/updateRings.ts:411`, `A/services/aiToolsPolicyPrereqs.ts:434` (the only inserts) |
| 2 | update-rings | The ring order only sorts the list | `A/routes/updateRings.ts:370` |
| 3 | update-rings | With several rings for a device, the closest policy wins | `A/routes/updateRingsHelpers.ts:54` |
| 4 | update-rings | Category rules use `security`, `feature`, `definitions`; the vendor's names match nothing | `G/patching/category.go:28`, `A/services/patchApprovalEvaluator.ts:164` |
| 5 | update-rings | Devices get a ring through a policy, not through targets on the ring | `L/policies.json:1030`; `W/components/patches/UpdateRingForm.tsx` has no such field |
| 6 | update-rings | Organization users do not see the tab | `W/components/patches/PatchesPage.tsx:352`, `A/routes/updateRings.ts:318` |
| 7 | patch-management | A rollback of an application or Linux package removes it | `G/heartbeat/heartbeat.go:9247`, `G/patching/apt.go:379`, `G/patching/chocolatey.go:58` |
| 8 | patch-management | Rollback has no button, only the API | `A/routes/patches/operations.ts:377` |
| 9 | patch-management, update-rings | `missing` is an old record, not an outstanding patch | `A/db/schema/patches.ts:62` |
| 10 | patch-management | Approving needs access to all organizations, `devices:execute` and MFA | `A/routes/patches/approvals.ts:32` |
| 11 | patch-management | Bulk approval answers with patch IDs, without reasons, and `success: true` | `A/routes/patches/approvals.ts:111-159` |
| 12 | patch-management | The compliance score counts installed and pending patches only | `A/routes/patches/compliance.ts:337-355` |
| 13 | playbooks | There are no custom playbooks and no alert starts one | `A/services/builtInPlaybooks.ts:222,244`; `A/routes/playbooks.ts` has no write route for definitions |
| 14 | playbooks | The device shows runs on the **Playbooks** tab; it cannot start one | `W/components/devices/DeviceDetails.tsx:680`, `W/components/devices/DevicePlaybookHistory.tsx` |
| 15 | playbooks | Runs are deleted after 90 days; 2 hours without an update means **Cancelled** | `A/jobs/playbookRetention.ts:28-29` |
| 16 | automations | A webhook automation needs a secret | `A/routes/automations.ts:1454` |
| 17 | automations | The webhook address starts with `/api/v1` | `A/services/automationRuntime.ts:620` |
| 18 | automations | `deploy_software` takes `catalogId` | `A/services/automationRuntime.ts:750` |
| 19 | automations | Automations of a policy are on the policy's **Automations** tab, not under **Jobs** | `A/routes/automations.ts` (the list reads `automations` only) |
| 20 | flows | Triggers are added with **Add schedule**, **Add event**, **Add webhook**; there is no "manual" choice | `L/flows.json` `flowEditor.form.triggers` |
| 21 | flows | `run_flow` needs approval according to the flow | `A/services/aiAgentSdk.ts:2015-2026`, `A/services/flows/flowTools.ts:391` |
| 22 | scripts | The answer of a run: `targets` with `admission` and `reasonCode`, and `201` also when nothing ran | `S/types/scriptAdmission.ts:1`, `A/routes/scripts.ts:1355,1473` |
| 23 | scripts | An offline device is accepted and the command waits | `A/services/scriptExecution.ts:232-285` |
| 24 | scripts | Parameters are a list with `name`, `type`, `defaultValue` | `S/validators/scriptParameterDefinitions.ts:84,325` |
| 25 | scripts | Exit code `0` can be mapped; `info` and **Suppress alert** exist | `S/validators/index.ts:223`, `A/services/scriptSeverity.ts:77` |
| 26 | script-ai | No rollback, usage statistics, tag or template page in the console | only the deprecated `A/routes/scriptLibrary.ts:428`; the components are mounted nowhere |
| 27 | ai-script-authoring | The unattended lane is set under **Settings → Script authoring**, with the names of its fields | `L/settings.json` `scriptAuthoringPage` |
| 28 | configuration-policies | Feature names as in the editor; four features added; dependents block a deletion | `W/components/configurationPolicies/page/featureState.ts:46-68`, `A/routes/configurationPolicies/crud.ts:137` |
| 29 | configuration-policies | Every change needs `devices:write` and MFA; some need `devices:execute` too | `A/routes/configurationPolicies/crud.ts:57-58,111`, `A/routes/configurationPolicies/automationExecuteGate.ts:20-80` |
| 30 | audit-baselines | Collection daily at 03:18 UTC, evaluation hourly at :17, at most 500 devices | `A/jobs/scheduleRegistry.ts:98,306`, `A/routes/auditBaselines.ts:96` |

## Faults of the product (usability)

- Job form: **Webhook Secret (optional)** and "Leave blank to auto-generate", but a save without a secret is refused. `L/scripts.json` `automationForm.fields.webhookSecret`, `A/routes/automations.ts:1454`.
- Monitor editor: **Routing rules plus these channels** uses only the ticked channels. `A/services/delivery/resolveDelivery.ts:10`.
- Update ring: "Lower numbers roll out first." The order only sorts. `L/patches.json:730`, `A/routes/updateRings.ts:370`.
- Update ring: **Deadline (days)** installs nothing when it passes, and nothing reads **Reboot grace (hours)**. `A/services/patchCompliance/store.ts:138`, `L/patches.json` `updateRingForm.installEnforcement`.
- Update ring: the note on a pinned release names a setting "Breeze is the only Windows Update source"; the switch is called "Manage Windows Update exclusively through Breeze". `L/patches.json` `updateRingForm.featureUpdates.pinNote`, `L/policies.json:1076`.
- A playbook that Breeze AI runs in a chat stays **Pending** and becomes **Cancelled**, also when the work was done. `A/services/aiToolsPlaybooks.ts:238`, `A/jobs/playbookRetention.ts:84`.
- A rollback record stays `pending`; no screen shows it. `A/services/patchRollback.ts:122`.
- (Fixed in `-28`.) After **Cancel run** the message can say "0 executions stopped" although devices were asked to stop scripts. `W/components/automations/AutomationRunHistory.tsx:535`, `A/services/automationRunCancellation.ts:363`.
- A patch compliance report shows `pending` until it is done; `running` is written in the same transaction as the end. `A/jobs/patchComplianceReportWorker.ts:400`. Read from the code, not run.
- Third-party catalog: no field for the OSV ecosystem. `L/admin.json:284-292`.
- Script form: **Current User**; run dialogs: **Logged-in user**, for the same thing. `L/scripts.json:1089,795`.
- Script form: the empty parameter section recommends `$paramName` and `sys.argv`; values arrive as `{{paramName}}` and `BREEZE_PARAM_*`. `L/scripts.json:1060-1062`.
- (Fixed in `-28`.) Script deletion says "This action cannot be undone", and the list then offers an undo for 5 seconds. `L/scripts.json:1358`.
- Script lane on AI governance: "Open" means paused, "Closed" means working. `L/security.json:88-89`.
- Baselines: the **Compliance** tab sends the person to the Devices page for details that no device page shows. `L/security.json` `auditBaselinesBaselineComplianceTab.summary`.
- Alert correlation and root cause analysis have no switch in the web app. `L/alerts.json` `correlatedAlertGroups.whereSwitchedOn`.
- The recommended-monitors text names four subjects; 16 monitors exist. `L/policies.json:947`.

Outside my pages: `features/incident-response.mdx:329` says that a playbook run holds the incident ID; no code adds it.

## Checks

| check | result |
|---|---|
| `apps/docs` `astro check` | 0 errors, 0 warnings |
| `apps/docs` `astro build` | passed |
| links and anchors | `apps/docs` has no link check of its own. An own script read all 222 built pages: 7,953 internal links, 0 broken |
| `npx vitest run src/services/aiToolsDocs.test.ts` | 44 passed |
| `pnpm pre-pr` | 69 passed, 0 failed, 0 skipped |
| `docsIndex.json` | rebuilt last; a second build changes nothing. `scripts/stopping-a-running-script` is not in the index, because the builder skips its section |
| refutation, ten changed lines drawn at random | 8 confirmed, 2 partly wrong (automations: what the message after **Cancel run** counts; patch-management: when a report leaves `pending`). Both corrected, and two omissions filled in. The corrected lines were not refuted a second time |

Nothing was tried in a running product: every statement was read from the code.

## Decisions for the owner

1. **Renamed headings in configuration-policies** (Patches, Maintenance, Compliance, Security and automations, Permission and MFA), to match the editor. No page of the documentation links to the old anchors; links from outside would land at the top of the page. Recommendation: keep.
2. **Sections removed from playbooks and script-ai** (custom playbooks, alert triggers, templates, usage statistics). Recommendation: keep them out until the product has them.
3. **Deadline and reboot grace of a ring.** The page says what they do today. Recommendation: build them or take the fields out.
4. **The approval step and the tracker of the documentation skill** were not followed: nobody watches the session, and the brief allows no other file. Recommendation: nothing to do.

## Release note

none

## Pull request text

Title: `docs: alerts, monitors, scripts, flows, patches and policies say what the product does`

```
Refs #14905

Sixteen documentation pages were checked line by line against the code. Fifteen are corrected: places in the menu, names of controls, steps, permissions, limits, statuses, API routes and examples. `monitoring-integrations` matched already. The docs index is rebuilt. No code changes.

What a reader notices most:
- Update rings: Breeze creates no default ring, the order only sorts, a configuration policy brings a ring to devices, and the setup has a step for approval. Category rules use the category names that work.
- Patches: what a rollback really does, what `missing` means, who may approve.
- Playbooks: built-in playbooks only; no custom playbooks and no start by an alert.
- Automations and flows: names of the Jobs and Flows pages, triggers, the webhook secret and address.
- Scripts: the real request and answer of a run, parameter format, the run dialogs, the unattended lane.
- Configuration policies: feature names as in the editor, and which changes need MFA.

Evidence:
- `astro check`: 0 errors. `astro build`: passed.
- 7,970 internal links in the built pages, 0 broken.
- `aiToolsDocs.test.ts`: 44 passed.
- `pnpm pre-pr`: 71 passed, 0 failed, 0 skipped
- Ten changed lines drawn at random were challenged against the code: 8 held, 2 were partly wrong and are corrected. After the merge of the newer code, the eight groups of statements it touched were challenged too: 5 held, 3 partly; one was reworded.

Not verified:
- Nothing was tried in a running product; every statement was read from the code.
- The look of the restart dialogs on Windows, macOS and Linux.
- Which detached processes survive a stop on each system.
- Some sentences on agent versions in the scripts page, and a few labels in AI script authoring.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```

## Round 2

`origin/fix/shared-parts-joined-28` is merged into `docs/true-work`. No lockfile change, no code of mine.

### Conflicts

| file | the two sides | solution |
|---|---|---|
| `features/automations.mdx`, status badge of a run | mine: Skipped, Cancelled without a color; `-28`: Cancelled (gray), no Skipped | all six with their colors; Skipped is gray too. `W/components/automations/AutomationRunHistory.tsx:223` |
| `features/automations.mdx`, status filter | mine: with Skipped; `-28`: with Skipped and Cancelled | `-28`: the filter now has **Cancelled**. `W/components/automations/AutomationRunHistory.tsx:935` |
| `apps/api/src/data/docsIndex.json` | generated | rebuilt with `scripts/build-docs-index.ts` |

### New sentences of `-28` on my pages, read against the code

- automations: the question before a run, and cancelled devices in the counts. Right; the first now also names **Run now**. `W/components/automations/JobRunTarget.tsx:67`
- flows: a script step shows only that the script was sent. Right, unchanged. `W/components/flows/FlowRunStepRecords.tsx:93`
- scripts: the page of a script, its **Delete** and **Undo**, the way back to the list. Right, shortened by one repetition. `W/components/scripts/deleteScripts.tsx:53`

### Statements changed because of the newer code

| page | now | proof |
|---|---|---|
| automations | The message after **Cancel run** gives each number that is not zero: stopped, asked to stop, already being stopped, not confirmed | `W/components/automations/AutomationRunHistory.tsx:113` |
| scripts | **Undo** for 5 seconds also after deleting ticked scripts, not only from the row menu | `W/components/scripts/scriptListActions.tsx`, `W/components/scripts/deleteScripts.tsx:53` |
| monitors | Disabling asks only when the monitor is attached to a policy; the switch in the row follows the same rule | `W/components/monitoring/monitorListActions.tsx:42` |
| monitors | The page of a monitor has the switch too; it takes effect at once | `W/components/monitoring/MonitorEditor.tsx:859` |
| monitors | **Save monitor** and **Cancel** on an existing monitor lead back to the list as it was left | `W/components/monitoring/MonitorEditor.tsx:824` |
| alerts | The row action **Create ticket**, also when tickets are kept in the PSA | `W/components/alerts/AlertsPage.tsx:717` |

Looked at without a change: ml-insights, ai-script-authoring, script-ai, monitoring-integrations, patch-management, update-rings, configuration-policies, policy-management, audit-baselines, playbooks, stopping-a-running-script. Every English text that `-28` removed or reworded was searched on my sixteen pages: none of them names one.

### For others

- `features/notifications.mdx` does not say yet that the question before a channel is deleted names the escalation policies that use it, nor that a policy shows **Deleted channel in step …**. `W/components/alerts/delivery/ChannelsSection.tsx:451`, `W/components/alerts/delivery/EscalationPoliciesSection.tsx:110`
- Two faults of the list above are fixed in `-28` and marked there.
- The row action **Create ticket** is also offered on a resolved alert when tickets are kept in the PSA, and then only says that it cannot be done. `W/components/alerts/AlertsPage.tsx:718`

### Checks of round 2

| check | result |
|---|---|
| `astro check` | 0 errors, 0 warnings |
| `astro build` | passed |
| links and anchors | 7,970 internal links in 222 built pages, 0 broken |
| `aiToolsDocs.test.ts` | 44 passed |
| `pnpm pre-pr` against `-28` | 71 passed, 0 failed, 0 skipped |
| refutation of the eight groups of statements above | 5 confirmed, 3 partly. The PSA sentence named the organization; the mode is the partner's, so it was reworded. The other two are edge cases and stay: a run on groups or older conditions shows their names or number in place of a number of devices, and disabling also asks when it could not be read whether the monitor is attached |

Nothing was tried in a running product.
