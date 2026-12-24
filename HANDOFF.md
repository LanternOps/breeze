# Handoff: small points of the last browser test

Pull request: #15266, https://github.com/LanternOps/breeze/pull/15266 (base `main`, branch `fix/last-small-page-points`).
All 24 points are done (14 of the first list, 10 of the added list); what was left out inside a point is in the table.

## The points

| # | Done | Left out, and findings |
|---|---|---|
| 1 | Reasons of failed bulk commands, purges and wakes are texts in the person's language; a code without a text gets one general sentence. | – |
| 2 | Shared `submitOnEnter` and `isWrongStepUpCode`: maintenance, force reboot, assign and reattach a parked device, TPM key, billing, topology arm, second factor, window step, script authoring, MCP ceiling, approver devices, move device, deploy key. Enter only: the two Wisp grant windows. | Not both faults, so not changed: MFA and profile windows, the PAM answer window, `ApprovalReauthField`, `ApprovalMfaCodeField`. |
| 3 | `useDescribeFlowIssue` in the Enable dialog, only those lines changed. | – |
| 4 | Security pages, `reports/templates`, `alerts/delivery` and the device comparison; a guard test finds fixed breadcrumbs in every page. | – |
| 5 | Severity, Integrity, Test Restore, Manual/Scheduled, device roles, time state, peripherals, management. | "Group assignment: None" exists only in `DeviceGroupsPage.tsx` (leave alone). The keys `timeSync.values.*` all existed; only a value nobody knew showed the raw key. The CSV export of devices stays English. |
| 6 | German: Auftragsverlauf, Lösung/Lösen, Offen, Restbetrag, Testwiederherstellung. Same mistakes corrected in es-419, fr-CA, fr-FR, tr-TR. `wrongWords.test.ts` holds them. | The words were not read by native speakers. |
| 7 | Edit/Delete of policies, New/Edit/Delete of rings hidden; `/configuration-policies/new` says why it is not possible, with a way back. | The policy name is now a link, because Edit was the only way into a policy. |
| 8 | The card is not shown when the server refuses the read. Another failure keeps Retry. | – |
| 9 | Tokens of DESIGN.md in security, audit baselines, backup, scripts, jobs, policy view, webhooks. `chipContrast.test.ts` measures every one. Values below. | Deployment chips and "Waiting for the maintenance window" (`components/software/**`), `SecurityScanManager` and the password card (leave alone; both are excluded in the test by name and should be added when those pull requests are in). |
| 10 | The chips have a row of their own below 1536 px. Measured in Chromium with the rendered page: one row, 32 px high, at 1024, 1280 and 1536 px. | – |
| 11 | Retry in the cleanup history; the compliance header has a toggle button with Delete beside it. | – |
| 12 | Quote line, new line, bulk bar, new block and the two product searches check two decimals and the sign, mark the field and say what is expected. A total that is not stored says so. | Same fault only in those fields. Invoice and contract fields already refuse. Clearing a unit price still saves 0, as before. |
| 13 | Runs in which no device was measured are left out of the trend. | The dashboard was right (27 scanned): a device counts as measured when it has a patch scan, and the score page now uses the same rule. Stored scores correct themselves with the next posture run. |
| 14 | Escape works again after a refused action, in every window that uses the shared `Dialog`. | – |
| 15 | One base rule in `globals.css`. Any `bg-*` class still wins; checkbox, radio, colour, range and file inputs are unchanged (measured in Chromium in both themes). No field needs a class, so no scan for new fields is needed: `globals.fieldBackground.test.ts` holds the rule. | Light theme: such fields change from white to the page background (#f9fafb). |
| 16 | Refused with `snapshot_not_vm_restorable` / `platform` in both routes and the AI tools, and counted among the backups that are not listed. | An unknown system stays allowed. |
| 17 | `usePageHistory()` on both pages. | `/software`, `/security/scans` as told. |
| 18 | Add, Edit, Activate and Deactivate need `organizations:write`, Sync needs `devices:execute`, as the server asks. | This differs from the Profiles tab (`backup:write`). |
| 19 | The button is drawn only with a handler. | – |
| 20 | Users, roles, access reviews, ticketing, AI models, connected apps and Office add-in bindings are hidden from a partner user limited to some organizations, on the settings home, in the sidebar and in the search. | See decision 6. |
| 21 | Any filter, group, sort or page of the job list in the address opens it. Closing the list clears them. | – |
| 22 | The header wraps, the tabs scroll. Measured in Chromium at 390 px: page width 390, before 837 in the same rendered sample. | The sample is not the page of the report (101 px too wide there). |
| 23 | Vault note, vault and virtual machine states, backup problems on the overview; webhook badges. | The API sends the parts of the problem; its English text stays for other readers. |
| 24 | The same question as other forms before a change of currency. | – |

## Measured contrast (lowest coloured text on a tint in each file, on page and card)

Forms without a background class, dark theme: 1.20 before, 15.8 after.

| File | Dark before | Dark after | Light before | Light after |
|---|---|---|---|---|
| auditBaselines/BaselineApplyTab.tsx | 2.04 | 5.37 | 4.14 | 4.98 |
| auditBaselines/BaselineDetailPage.tsx | 2.04 | 5.87 | 4.14 | 5.28 |
| auditBaselines/BaselineFormModal.tsx | 4.99 | 6.03 | 4.64 | 5.79 |
| auditBaselines/BaselineList.tsx | 2.04 | 5.87 | 4.14 | 5.28 |
| auditBaselines/BaselineOverviewTab.tsx | 2.04 | 5.87 | 4.14 | 5.28 |
| auditBaselines/ComplianceDashboard.tsx | 2.18 | – | 4.26 | – |
| automations/AutomationList.tsx | 1.41 | 5.74 | 3.97 | 5.38 |
| backup/BackupFailureCategoryBadge.tsx | 4.99 | 6.03 | 2.04 | 5.79 |
| backup/BackupHealthOverview.tsx | 4.99 | 6.03 | 4.64 | 5.57 |
| backup/BackupJobList.tsx | 4.15 | 5.74 | 2.04 | 5.38 |
| backup/BackupOverviewContent.tsx | 4.99 | 6.03 | 2.13 | 5.79 |
| backup/BackupProfilesTab.tsx | 1.69 | 5.74 | 4.28 | 5.38 |
| backup/BackupRunResult.tsx | 4.99 | 6.03 | 2.04 | 5.60 |
| backup/BackupVerificationTab.tsx | 4.99 | 6.03 | 1.89 | 5.35 |
| backup/BareMetalRecoveryPanel.tsx | 6.88 | 7.51 | 6.88 | 5.57 |
| backup/DeviceBackupActiveJobs.tsx | 7.59 | 8.35 | 2.04 | 5.80 |
| backup/DeviceBackupActivityBadge.tsx | 4.15 | 5.74 | 5.38 | 5.38 |
| backup/DeviceBackupTab.tsx | 2.09 | 5.74 | 2.04 | 5.38 |
| backup/DeviceVaultStatus.tsx | 4.15 | 5.74 | 3.28 | 5.38 |
| backup/EncryptionKeyList.tsx | 5.39 | 6.37 | 3.28 | 5.60 |
| backup/HypervDashboard.tsx | 4.15 | 5.74 | 2.04 | 5.38 |
| backup/InstantBootStatus.tsx | 4.15 | 5.74 | 3.28 | 5.38 |
| backup/MssqlBackupChains.tsx | 4.99 | 6.03 | 4.64 | 5.79 |
| backup/MssqlDashboard.tsx | 4.99 | 6.03 | 3.28 | 5.60 |
| backup/RecoveryBootstrapTab.tsx | 4.15 | 5.74 | 1.96 | 5.38 |
| backup/RestoreResultNotices.tsx | 8.33 | 9.16 | 2.13 | 6.03 |
| backup/RestoreSnapshotStep.tsx | 7.51 | 7.51 | 2.04 | 5.57 |
| backup/RestoreWizard.tsx | 4.15 | 5.74 | 2.04 | 5.38 |
| backup/SLAConfigDialog.tsx | 4.15 | 5.74 | 4.64 | 5.38 |
| backup/SLADashboard.tsx | 4.99 | 6.03 | 2.04 | 5.79 |
| backup/SnapshotBrowser.tsx | 2.09 | 5.74 | 4.47 | 5.38 |
| backup/SnapshotIntegrityBadge.tsx | 4.99 | 6.03 | 3.28 | 5.60 |
| backup/VMRestoreWizard.tsx | 4.99 | 6.03 | 3.28 | 5.60 |
| backup/VaultConfigDialog.tsx | 4.99 | 6.03 | 2.04 | 5.79 |
| backup/VaultDashboard.tsx | 4.15 | 5.74 | 2.04 | 5.38 |
| backup/backupDashboardHelpers.ts | 4.15 | 5.74 | 2.04 | 5.38 |
| billing/shared/statusPillRoles.ts | 5.39 | 6.03 | 3.28 | 4.77 |
| configurationPolicies/featureTabs/FeatureTabShell.tsx | 2.06 | 5.37 | 3.97 | 4.98 |
| devices/DeviceComplianceTab.tsx | 4.65 | 5.62 | 1.96 | 5.28 |
| devices/DeviceOverviewState.tsx | 4.65 | – | 4.14 | – |
| patches/patchChips.ts | 5.37 | 8.79 | 4.82 | 6.13 |
| scripts/ScriptList.tsx | 1.41 | 5.87 | 1.96 | 5.28 |
| security/AdminAuditPage.tsx | 2.46 | 5.62 | 4.26 | 5.34 |
| security/DeviceSecurityStatus.tsx | 2.59 | 6.03 | 4.64 | 5.60 |
| security/EdrPage.tsx | 6.88 | 7.51 | 6.88 | 5.57 |
| security/HuntressIncidentList.tsx | 1.75 | 5.37 | 4.04 | 4.98 |
| security/OtherEdrDetectionList.tsx | 1.49 | 5.37 | 4.04 | 4.98 |
| security/RecommendationsPage.tsx | 1.49 | 5.37 | 4.26 | 4.98 |
| security/RecoveryKeysPanel.tsx | 2.65 | 5.87 | 4.46 | 5.28 |
| security/S1ThreatList.tsx | 1.75 | 5.37 | 4.04 | 4.98 |
| security/ScoreDetailPage.tsx | 2.46 | 5.62 | 4.31 | 5.28 |
| security/SecurityDashboard.tsx | 1.97 | 6.03 | 4.26 | 5.60 |
| security/SecurityPolicyEditor.tsx | 2.65 | 5.87 | 4.46 | 5.28 |
| security/ThreatDetail.tsx | 1.75 | 6.03 | 4.04 | 5.79 |
| security/ThreatList.tsx | 1.75 | 5.62 | 4.04 | 5.28 |
| security/ThreatRulePanel.tsx | 2.36 | 5.74 | 5.38 | 5.38 |
| security/UserRiskPage.tsx | 2.36 | 5.74 | 4.47 | 5.38 |
| security/VulnerabilitiesPage.tsx | 1.95 | 5.62 | 4.26 | 5.28 |
| security/detectionRules/DetectionRulesPage.tsx | 4.99 | 6.03 | 4.64 | 5.79 |
| security/detectionRules/RuleSetBadges.tsx | 2.36 | 5.74 | 4.47 | 5.38 |
| security/detectionRules/RuleSetEditor.tsx | 2.15 | 6.03 | 4.64 | 5.79 |
| security/detectionRules/RuleTestPanel.tsx | 2.15 | 8.35 | 6.31 | 5.80 |
| security/securityDeviceList.tsx | 1.49 | 5.62 | 4.31 | 5.28 |
| security/sweeps/SweepDialog.tsx | 2.15 | 6.03 | 4.64 | 5.79 |
| security/sweeps/SweepsPanel.tsx | 4.99 | 6.03 | 4.64 | 5.79 |
| webhooks/WebhookDeliveryHistory.tsx | 2.90 | – | 4.47 | – |
| webhooks/WebhookForm.tsx | 5.09 | – | 5.09 | – |
| webhooks/WebhookList.tsx | 2.90 | 5.62 | 4.64 | 5.28 |

## Decisions for the owner

1. **Partner-wide policies and rings** that a person may see but not change keep their disabled buttons with the explanation (#14047). Only a missing permission hides a button.
2. **Policy name is a link** to the policy, since hiding Edit would have taken away the way in.
3. **Warning colour on a tint:** about 136 other component files still use the unreadable form. Only the named pages were changed, to keep the review possible. A follow-up could change the rest and add their folders to `chipContrast.test.ts`.
4. **Script language, trigger and operating system chips** are neutral now; they say no state.
5. **Older trend runs** do not record how many devices were measured. A run whose scores are exactly the stand-in values counts as not measured.
6. **Ticketing for a limited partner user:** the brief names it as a link to hide. The page's routing rules are open to that person, though. They still reach the page through "Ticket checklist templates". An entry of its own for the routing rules, or hiding only the refused tabs, would be cleaner.
7. **Trends page wording:** it says "No device was measured in this period", because the person picks the period and a device may have been measured before it. The score page and the dashboard say "No device was measured yet".
8. **Vault permissions** follow the server and differ from the Profiles tab.
9. **Closing the job list** clears its filters from the address; otherwise the next reload would open it again.
10. **Restore as VM:** a recorded disk layout counts before the device's own system, because the device can have been set up again since.
11. **Size of the pull request:** 271 files, +3037 / -995. About 65 files are colour classes only and about 60 are locale lines, so none of the points was held back.

## Release note

- Fixed: failed bulk actions say why in your language.
- Fixed: windows that ask for your password or code again accept Enter and say when it was wrong.
- Fixed: form fields and coloured badges are readable in the dark theme.
- Fixed: actions you have no permission for are no longer shown for policies, update rings, vaults and settings.
- Fixed: a quote price with more than two decimals, or a negative one, is refused with a reason instead of being rounded or changed.
- Fixed: the security score and trend say so when no device was measured, and patches are counted by one rule. Stored scores correct themselves with the next run.
- Changed: Restore as VM no longer offers file backups of macOS and Linux devices.
- Fixed: browser Back on Organizations and Flow limits, Escape after a refused action, and a filtered backup job list after a reload.

## Review

One in-session reviewer subagent read `git diff origin/main...HEAD`. No blocking finding; 1 of medium weight, 6 minor.

- Fixed: reasons of refused wakes, wording of the trends page, position of Save/Cancel in the SSO form, one duplicate limit that was one too high, a Turkish phrase.
- Kept, see above: ticketing (decision 6), the two files left out of the contrast test (point 9).

## Seen red first

Points 1 to 3 (their new tests), 4 (13 failed), 5 and 6 (14), 7 and 8 (4), 9 (237 of 316 measurements), 10 to 14 on the web (16), 13 in the API (7 of 41), 15 (6), 16 (4 in the API routes, 1 in the list, 2 shared, 1 in the wizard), 17 to 24 (20), the two product searches (2), the wake reasons (1).
Not seen red: the added test for voiding an invoice in its final form (the tests of the shared `Dialog` were red), and the integration test for point 16, which was written after the change.

## Checks

| Check | Result |
|---|---|
| Web `src/lib` | 4789 pass |
| Web `src/locales`, `src/hooks`, `src/styles`, `src/pages`, `src/services` | 936 pass, 1 failed (a stale line in the list of placeholder texts; removed, that file then passes 42 of 42) |
| Web `backup`, `webhooks`, `flows` | 2197 pass |
| Web `security`, `auditBaselines`, `automations`, `scripts`, `patches` | 2896 pass, 1 over its 5 second limit (loads every language; passes with a longer limit; file not changed here) |
| Web `billing`, `contracts`, `organizations`, `remote`, `layout` | 4691 pass |
| Web `settings` | 4155 pass |
| Web `devices` | 6454 pass, 1 failed once (`DeviceInfoTab`, a late read takes the answer meant for the save); passes 3 of 3 alone; not changed here |
| Web `configurationPolicies`, `shared`, `topology`, `ticketImport` | 3789 pass |
| Web `ai`, `aiAgents` | 1550 pass |
| API `security*`, `securityPosture`, `routes/backup`, `vmRestore*`, `aiToolsBackup*` | 4033 pass |
| Shared `vmRestoreEligibility` | 16 pass |
| All contract tests, after the merge of `main` | 9511 pass, 3 skipped |
| 45 database suites that use the changed API code, after the merge of `main` | 694 pass |
| `node --test .github/scripts/*.test.mjs` | 1652 pass |
| `pnpm pre-pr` | 59 pass, 1 failed: the API type check ran out of memory here and is left to CI, where the type check passed on the same commit. Web and shared type checks pass |

The folder suites ran before the last review fixes and the merge of `main`; the files changed after that were run again. The complete API and web suites are left to CI.

CI on the last commit of the pull request: 103 checks passed, 8 skipped, none failed.

## Refused calls

None. No write to GitHub was refused.

## Not verified

- No run of the whole application in a browser. The organizations toolbar (1024, 1280, 1536 px), Remote Tools (390 px) and the background of form fields were measured in Chromium with the rendered components and the compiled stylesheet.
- The new words were not read by native speakers.
- Restore as VM was not tried with a real backup.
- The API type check did not finish here (out of memory); CI passed it.
