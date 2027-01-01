# Handoff: the documentation says what the product does, security and backup
## State
Finished

Branch: `docs/true-security-backup`, from `origin/fix/shared-parts-joined-22`. Since round 2 it also holds `origin/fix/shared-parts-joined-27`. Apart from that merge it changes only the pages listed below and the generated `apps/api/src/data/docsIndex.json`. No pull request was opened.

## Pages

"Corrected" counts corrected statements. Where the count of checked statements was written down while checking, it is approximate; "not counted" means the page was checked section by section and no number was kept.

| page | statements checked | corrected | left, why |
|---|---|---|---|
| features/security.mdx | about 210 | 36 | field storage details of old agent versions and version history: not in the code |
| features/cis-hardening.mdx | about 170 | 10 | see private notes |
| features/dns-security.mdx | not counted | 16 places | agent version and macOS statement of the built-in package section; some daily-alert statements |
| features/peripheral-control.mdx | not counted | 20 places | see private notes |
| features/user-risk.mdx | about 130 | 31 | the Beta note is a product decision; see private notes |
| features/vulnerability-management.mdx | about 95 | 15 | see private notes |
| security/caller-verification.mdx | not counted | 10 | none |
| security/trust-center.mdx | not counted | 4 | none |
| security/trust-center-attestation.mdx | not counted | 0 | none |
| security/trust-center-embed.mdx | not counted | 0 | none |
| security/trust-center-portal-editing.mdx | not counted | 3 | none |
| security/trust-center-questionnaire.mdx | not counted | 1 | none |
| backup/overview.mdx | not counted | 7 | none |
| backup/policies.mdx | not counted | 16 | none |
| backup/profiles.mdx | not counted | 9 | see private notes |
| backup/restoring.mdx | not counted | 11 | none |
| backup/monitoring.mdx | not counted | 12 | none |
| backup/https-backups.mdx | not counted | 1 | none |
| backup/https-restores.mdx | not counted | 4 | none |
| backup/incremental-backups.mdx | about 60 | 2 | the figure of 21 million objects and the chain retention rules were not proved |
| backup/storage.mdx | about 95 | 24 | third-party facts (RustFS, rclone), retention prose sentence by sentence |
| backup/troubleshooting.mdx | about 105 | 16 | none |
| backup/backup-providers.mdx | about 95 | 9 | see private notes |
| backup/cloud-to-cloud.mdx | about 45 | 8 | see private notes |
| backup/encryption.mdx | 14 | 4 | see private notes |
| backup/vault.mdx | about 45 | 7 | see private notes |
| backup/sla.mdx | about 40 | 9 | see private notes |
| backup/hyperv.mdx | about 110 | 15 | late-result window |
| backup/sql-server.mdx | about 75 | 8 | late-result window, `sqlcmd` versions, minimum SQL roles |
| backup/verification.mdx | about 60 | 10 | duration estimate of a test restore |
| backup/disaster-recovery.mdx | about 110 | 11 | texts of some errors |
| backup/bare-metal-recovery.mdx | about 80 | 19 | list of what Windows keeps, junction rules and version history were only partly traced |

Every page has its subject in the product. None has to be removed for that reason.

## Private notes

- one private note for the orchestrator: features/security.mdx
- one private note for the orchestrator: features/cis-hardening.mdx
- one private note for the orchestrator: features/vulnerability-management.mdx
- one private note for the orchestrator: features/user-risk.mdx
- one private note for the orchestrator: features/peripheral-control.mdx
- one private note for the orchestrator: features/dns-security.mdx
- one private note for the orchestrator: backup/profiles.mdx
- one private note for the orchestrator: backup/sla.mdx
- one private note for the orchestrator: backup/vault.mdx
- one private note for the orchestrator: backup/storage.mdx
- one private note for the orchestrator: backup/encryption.mdx
- one private note for the orchestrator: backup/verification.mdx
- one private note for the orchestrator: backup/backup-providers.mdx
- one private note for the orchestrator: backup/cloud-to-cloud.mdx

## The 30 most important corrections

Paths: `web` = `apps/web/src/components`, `api` = `apps/api/src`.

1. The backup page has ten tabs, **Restore** among them: `web/backup/BackupTabStrip.tsx:11`
2. A destination is made in the **Backup** feature of a configuration policy, with **New destination**: `web/configurationPolicies/featureTabs/BackupTab.tsx:1056`
3. The button that checks a destination is **Test**: `web/configurationPolicies/featureTabs/BackupDestinationSection.tsx:408`
4. A destination that is in use cannot be deleted: `api/routes/backup/configs.ts:59`
5. A schedule outside the **Backup Window** does not run: `api/routes/backup/helpers.ts:267`
6. A restore goes to the original device on screen; another device only through the API: `api/routes/backup/restore.ts:311`
7. A selective restore takes the exact file or the folder, not names that start alike: `agent/internal/backup/restore.go:1418`
8. Symbolic links are restored: `agent/internal/backup/restore.go:383`
9. A restore session for storage is refused, with no fallback: `api/services/backupStorageSessions.ts:636`
10. A device counts as protected when it has a restore point: `api/routes/backup/dashboard.ts:835`
11. The VM Restore Wizard is on the **Hyper-V** tab: `web/backup/BackupDashboard.tsx:89`
12. Restoring a Hyper-V export is an API action: `api/routes/backup/hyperv.ts:727`
13. Which Hyper-V power and checkpoint actions ask first: `web/backup/HypervVMActions.tsx:33`
14. A VM that is off or saved is exported as it is: `agent/internal/backup/hyperv/vmselect.go:94`
15. Restoring a SQL database is an API action: `api/routes/backup/mssql.ts:643`
16. The system databases are not backed up: `agent/internal/backup/mssql/discovery.go:273`
17. A SQL restore under another name moves the files: `agent/internal/backup/mssql/restoremove.go:167`
18. How the readiness score is made up: `api/routes/backup/readinessCalculator.ts:525`
19. A recovery group needs a recovery source: `api/services/drExecutionService.ts:489`
20. What the Windows recovery does not import: `agent/internal/backup/bmr/bmr.go:95`
21. A recovery that is under way blocks a new one: `api/services/bareMetalRecoveryService.ts:162`
22. The recovery token is made with **Create token**: `web/backup/RecoveryBootstrapTab.tsx:1387`
23. SLA checks run every 5 minutes: `api/jobs/backupSlaWorker.ts:593`
24. Which peripheral policy wins: `api/services/peripheralEffectivePolicy.ts:139`
25. Without a trusted client address the IP allowlist refuses access: `api/services/ipAllowlist.ts:38`
26. The bounds of the security risk levels: `api/services/securityPosture.ts:160`
27. User risk scores are calculated every six hours: `api/jobs/scheduleRegistry.ts:319`
28. The user risk levels start at 50, 70 and 85: `api/services/userRiskScoring.ts:66`
29. Creating, deciding and completing an access review need MFA: `api/routes/accessReviews.ts:122`, `:375`, `:506`
30. On a device, **Remediate All** installs the patches of one software product: `web/devices/DeviceVulnerabilitiesTab.tsx:540`

## Faults of the product that a person meets (usability)

- The DNS sync interval can only be set through the API: `AddDnsIntegrationModal.tsx` has no field for it.
- The administrative disable of caller verification has no screen: `api/routes/callerVerification.ts`.
- The backup policy accepts a **Time** outside the **Backup Window** without a warning: `api/routes/backup/helpers.ts:267`.
- Threat actions are shown without `devices:execute` and then end in an error: `ThreatList.tsx`, `ThreatDetail.tsx`. The detail shows the raw category name.
- A provider device that was unlinked is linked again by the next sync, and no screen links one by hand: `api/routes/backup/providerDevices.ts:119`.
- An SLA configuration and a vault cannot be removed on a screen.
- The webhook form does not offer the backup or vulnerability events.
- The Google wizard for cloud-to-cloud shows two different lists of scopes: `web/c2c/C2CConnectionWizard.tsx:27`, `c2cConfigDraft.ts:5`.
- An error says "Disable it instead" about a destination, and no control does that: `api/routes/backup/configs.ts:62`.
- Messages say "Test connection", the button is **Test**: `apps/web/src/locales/en/backup.json:2218`. "Local Path" and **Backup Path** name the same field: `policies.json:410`.
- The link "test the connection" opens **Profiles**, which has no test: `web/backup/BackupOverviewContent.tsx:168`.
- The restore wizard cannot choose another device: `api/routes/backup/restore.ts:311`.
- No page shows the diagnostic logs of an agent: `api/routes/devices/diagnosticLogs.ts:17`.
- The VM Restore Wizard sends people to the SQL and Hyper-V tabs for a restore that is not there: `backup.json:1454`.
- The recovery plan editor has no field for the source and saves groups that need one without a warning: `DRPlanGroupCard.tsx`. All devices of a group share one source.
- The step "Bare-metal recover (boot media)" uses no boot media.
- An unused recovery code that ran out blocks a new recovery, and the panel has no way to cancel it: `BareMetalRecoveryPanel.tsx:357`.
- **VM Specs** asks for a disk size that is never sent: `web/backup/VMRestoreWizard.tsx:188`.
- Low and medium risk have nearly the same colour: `BackupVerificationTab.tsx:41`.
- The fleet question for **Accept risk** says that findings do not reopen automatically; a nightly job reopens them after the date: `api/jobs/vulnerabilityJobs.ts` (`expireAcceptedRisks`).
- On a device, today can be chosen as the end of an accepted risk and is then refused: `web/devices/DeviceVulnerabilitiesTab.tsx`.
- The button is **Accept Risk** on the device and **Accept risk** on the fleet page.
- The user risk list starts at a score of 50, whatever threshold the organization set: `web/security/UserRiskPage.tsx` (`LOWEST_SCORE`).

## Checks

| check | result |
|---|---|
| `apps/docs`: `pnpm run check` | 0 errors, 0 warnings, 0 hints |
| `apps/docs`: `pnpm run build` | 220 pages built; two highlighting warnings on pages of others (`deploy/cloudflare-tunnel.mdx`, `monitoring/stack.mdx`) |
| `apps/docs`: `node scripts/check-structured-data.mjs` | passed |
| internal links and anchors to and from the 32 pages | 269 checked, 0 broken. `apps/docs/package.json` has no link check, so this was a script of this session |
| `cd apps/api && npx vitest run src/services/aiToolsDocs.test.ts` | 44 of 44 passed |
| `npx tsx scripts/build-docs-index.ts` | 204 of 218 pages indexed; a second run changes nothing |
| `pnpm pre-pr` on the last commit | 69 passed, 0 failed, 0 skipped |
| ten corrected statements, chosen at random, to be refuted from the code | 6 held; 4 were too broad and were narrowed (scan report interval, bare-metal retry, duplicate peripheral events, closing of a finding). The narrowed sentences were not given to a second pass |

## Decisions for the owner

1. **Private notes.** Look at them before version 1.0. The pages keep their wording there. Recommended: decide each one in the product first, then the page.
2. **Actions that exist only in the API** (restore to another device, SQL and Hyper-V restore, DNS sync interval). The pages name the API route in a short sentence. Recommended: keep it until a screen exists.
3. **Version numbers in the text** ("from v0.120.0"). Kept where they state the version an agent needs. Recommended: take them out with version 1.0 if that is the lowest supported version.
4. **The Beta note on User Risk.** Kept. Recommended: decide it with the release.

## Release note

none

## Pull request text

Title: `docs: security and backup pages follow the product`

```
Refs #14905

The pages about security, caller verification, the Trust Center and backup were compared with the code, statement by statement: where something is, the names of tabs and buttons, the order of steps, what a question asks, permissions, limits, defaults, intervals and API routes.

30 of 32 pages changed. No code changed. `docsIndex.json` is generated from the pages.

**What a reader notices**
- Steps name the tabs, buttons and questions as the screen does, for example **New destination**, **Test**, **Create token**, **Remediate All**.
- Where an action exists only in the API, the page says so and names the route (restore to another device, SQL Server and Hyper-V restore).
- Limits and defaults are stated where a person needs them: backup window, readiness score, risk levels, scan states, permissions with MFA.

**Evidence**
- HANDOFF.md on `handoff/cloud-docs-true-security-backup` has the file and line for the 30 most important corrections.
- An independent pass tried to refute ten corrected statements, chosen at random, from the code: six held, four were too broad and were narrowed.
- All 269 internal links and anchors to and from these pages lead to a page and a heading that exist.
- `astro check` without errors, `astro build` with 220 pages, `aiToolsDocs.test.ts` 44 of 44, `pnpm pre-pr` 69 of 69.

**Not verified**
- Nothing was tried on a running system, an agent or boot media. Everything comes from reading the code.
- Backup: the figure of 21 million objects, chain retention rules, facts about RustFS and rclone, late-result windows of Hyper-V and SQL Server, `sqlcmd` versions and minimum SQL roles, duration of a test restore, texts of some recovery plan errors.
- Bare-metal recovery: the list of what Windows keeps and the junction rules were only partly traced.
- DNS security: the agent version and the macOS statement in the built-in package section.
- Statements about earlier versions.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```

## Round 2

`origin/fix/shared-parts-joined-27` is merged into `docs/true-security-backup`. Of the 32 pages, `-27` had changed one: `features/security.mdx`.

### Conflicts

| file | conflict | solved |
|---|---|---|
| `features/security.mdx`, tabs **Scans** and **Threats** | both sides had changed the **Scans** entry; the **Threats** entry stood in the same block | from `-27`: a custom scan does not start without a file or folder, and a failed scan shows its reason. From this branch: the labels **Active scans** and **Scan history** as on the screen, the 24-hour limit, the refusal of a second waiting scan, and **Restored** after a restore |
| `features/security.mdx`, API table | both sides had changed the scan rows | from `-27`: `400` for a custom scan without a path, the filters `status` and `sweepId`, `failureReason`. From this branch: the permission, `409` with `SCAN_ALREADY_QUEUED`, and the row for cancelling a scan |
| `apps/api/src/data/docsIndex.json` | generated | built again with `npx tsx scripts/build-docs-index.ts` |

### New sentences of `-27`, read against the code

All hold. One label was adapted to the screen: **Scan history**, in the sentence about the failed scans of a sweep.

| sentence | proof |
|---|---|
| **Good** from 80, **Needs work** from 60, **At risk** below, the same words everywhere | `web/security/scoreBand.ts`, `api/routes/security/scoreAnswers.ts` (`SCORE_LIMITS`) |
| A removed device leaves the score and the counts | `api/services/securityPosture.ts` (`countedDeviceConditions`) |
| The cards of the overview count the devices of the page they open | `web/security/SecurityDashboard.tsx` (`ANTIVIRUS_COUNTS`, `FIREWALL_COUNTS`, `PASSWORD_COUNTS`), `EncryptionOverviewCard.tsx` |
| **With Issues** counts devices and opens their accounts; `issue=any_issue` | `web/security/AdminAuditPage.tsx`, `api/routes/security/compliance.ts` |
| The number of failed scans of a sweep opens exactly those; **Show all scans** leads back | `web/security/sweeps/SweepsPanel.tsx`, `web/security/FleetScans.tsx` |
| A custom scan without a path is refused | `api/routes/security/schemas.ts` (`lacksScanPath`), `web/security/SecurityScanManager.tsx` |
| The reason of a failed scan | `api/routes/security/scanListItem.ts` (`scanFailureReasons`), `web/security/ScanOutcome.tsx` |

### Statements changed because of the newer code

All three are in `features/user-risk.mdx`:

- **True positive** and **False positive**: the answer stays visible as **Last judgement** with the score, the person and the time; only the other answer is then offered (**Change to: …**). After a change of the risk level it reads **Older judgement** and both buttons are back: `web/security/UserRiskJudgement.tsx`, `UserRiskPage.tsx`.
- When the feature is off, the page says whether that is on the server or in the settings of the organization: `UserRiskPage.tsx`.
- `GET /users/:userId` also returns `judgement`: `api/routes/userRisk.ts`.

In the folders named for round 2, `-27` changed no component or route of backup, disaster recovery, DNS security, CIS hardening, peripheral control, vulnerability management, access reviews, caller verification or the Trust Center. Those pages stay as they were.

### Checks of round 2

| check | result |
|---|---|
| `apps/docs`: `pnpm run check` | 0 errors, 0 warnings, 0 hints |
| `apps/docs`: `pnpm run build` | 220 pages built |
| `apps/docs`: `node scripts/check-structured-data.mjs` | passed |
| internal links and anchors to and from the 32 pages | 269 checked, 0 broken |
| `cd apps/api && npx vitest run src/services/aiToolsDocs.test.ts` | 44 of 44 passed |
| `pnpm pre-pr` on the last commit | 71 passed, 0 failed, 0 skipped |

Nothing was tried on a running system in this round either. The pass that tries to refute ten statements was not repeated.
