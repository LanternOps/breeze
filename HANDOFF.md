# Handoff: spec for approved and denied software titles side by side, round 2

**Result:** draft pull request #15384, https://github.com/LanternOps/breeze/pull/15384 (branch `spec/software-approve-and-deny`, head `aec668c53f`, base `main`). One new file: `docs/superpowers/specs/vuln-patch/2026-12-27-approve-and-deny-side-by-side-spec.md`. No code.

All eight points hold. Design 1 stays, and D1 to D3 keep their recommendations. Point 7 needed a new decision, D4. Paths below are under `apps/api/src/`; sections are those of the spec.

| Point | Holds? | Checked at | What changed in the design |
|---|---|---|---|
| 1. Proof of section 3 | Yes | `planDefaultListChange` (`services/softwareInventoryDefaultLists.ts`), `applyServiceRules` (`services/softwarePolicyServiceRules.ts`), `decideInstallRemediation` (`jobs/softwareComplianceWorker.ts`) | Approve never edits a rule in an allowlist. A required rule stays and the answer says "already allowed, and required"; otherwise a permitted rule is added beside it. The claim now covers every finding type, and tests use several required rules with one name or catalog item (section 3). |
| 2. Takeover | Yes | `ensureDefaultConfigPolicyLink` (`services/softwareInventoryPolicy.ts`), `checkDefaultListPlacement` (`services/softwarePolicyCoverage.ts`) | One question for every such case, also child policies, organization policies and devices that are not there yet. It names displaced policies, device numbers and armed rules. The answer carries a code for exactly that state, checked again in the transaction (4.2, D3). |
| 3. Denial that starts removals | Yes | `policyUninstallsByItself`, `willBeArmedForRemoval` (`services/softwarePolicyRemovalArming.ts`) | Each switch is named. The check compares what the policy removes by itself before and after any change, also when `allowUnknown` is turned off or an allow rule is taken away (4.4). |
| 4. Exactly the title | Yes | `matchesSoftwareRule`, `matchArmedUninstallViolations` (`services/softwarePolicyService.ts`), `ruleMatchesTitle` | A table gives vendor, version and catalog item for each action, and another what the page says when the answer covers more or less. A finding stores the rule that made it, and a removal needs that same rule, equal in all fields (4.5). |
| 5. Time | Yes | `violationFingerprint`, `withStableViolationTimestamps` (`services/softwarePolicyService.ts`), `shouldQueueAutoRemediation` (`jobs/softwareComplianceWorker.ts`), `jobs/softwareRemediationWorker.ts` | A denial has its own start time, and each title waits for itself. A Remediate order stores its titles. An Approve leaves a person's queued removal alone, says on how many devices one waits, and links to where it can be stopped (4.6). |
| 6. Managed software | Yes | `desiredManagedPolicy` (`services/securityAgents/managedPolicyGenerator.ts`), `findManagedDevices` (`services/softwareRemoval/refusals.ts`) | Deny is refused with its own code. A wildcard denial leaves the title alone on those devices, and the page explains it (4.7). |
| 7. Old and new servers | Yes | `services/instanceRegistry.ts`, `remoteTicketV3Enabled` (`config/env.ts`) | Three releases. Release 1 already writes as release 2, without filling the arrays. Release 2 fills them only with a switch on and when every process record shows the format. What a rollback refuses is listed (section 5, D4). |
| 8. Facts | Yes, all six needed a correction or more detail | see below | Sections 1.1, 1.5, 4.8 and 5 corrected. |

Facts for point 8:

- Clear passes over a default list that is switched off. Approve and Deny write it and leave it off.
- A policy the partner owns can be assigned at partner level or to one organization, site, device group or device (`validateAssignmentTarget`, `services/configurationPolicy.ts`).
- The page status reads active policies in the caller's scope; partner-wide ones count for callers at partner level only.
- `manage_software_policy` refuses a policy without rules (`services/aiToolsCompliance.ts`). `manage_software_policies` does not (`services/aiToolsPolicyPrereqs.ts`).
- When linking fails, the rules stay stored today. In the design they are one unit with the link.
- The inventory actions and "keep removing" keep unknown arrays. A policy save with rules, and an update with rules by either assistant tool, rebuild them.

## Waves

Seven waves in three releases (before: five waves without a migration). Waves 2 and 3 are L, waves 1, 4 and 6 M, wave 5 S to M, wave 7 S. Waves 2 and 4 need a small migration. The table is in section 7.

## Decisions for the owner

1. **D1, design.** Recommended: one list decides a device and stores both answers.
2. **D2, first Approve in an organization with no list.** Recommended: record the approval only.
3. **D3, a Deny that changes which policy decides, or puts stored rules into force.** Recommended: ask first.
4. **D4 (new), what starts the filling of the arrays.** Recommended: a switch, off in release 2, on by default in release 3 where release 2 has run. Alternative: the release number alone.

Conservative choices made while writing, open to change:

- An Approve does not cancel a removal that a person ordered.
- A row without a vendor is stored without a vendor, and a Deny asks first when that covers other rows.
- Deny is refused when another required rule covers the title or names the same catalog item.
- An action never switches a default list on.

## Review

Review run: in-session reviewer subagent. It checked the new text against the code: no case where an Approve adds a finding, and nothing that overturns Design 1. Its findings are handled in the spec; the main ones are in the review comment on the pull request. The fixes after it were checked by their author only.

## Checks

| Check | Result |
|---|---|
| `pnpm test:docs-automation` | 6 passed |
| `bash scripts/security/check-customer-pii.sh` | OK |
| `pnpm --filter @breeze/docs check` | 0 errors, 0 warnings |
| `pnpm --filter @breeze/docs build` | 220 pages built |
| `cd apps/api && npx vitest run contract` | 290 files, 9,580 passed, 3 skipped |
| `pnpm pre-pr` | 55 passed, 0 failed, 0 skipped |

The contract tests started before the last two text commits. The other checks ran on the final text.

- **Seen red:** no check failed.
- **Refused calls:** none.

## Not verified

- Today's behaviour was read in the code and its tests, not tried in a running system.
- The integration suites named in the spec were read, not run. All other API and web suites are left to CI. CI results and the answer to the security review comment were not awaited.
- The proposed tests do not exist yet. That each goes red without its guard is a requirement, not a result.
- The sizes of the waves are estimates.

One private note for the orchestrator: `apps/api/src/services/configPolicyAutomaticUninstall.ts`.
