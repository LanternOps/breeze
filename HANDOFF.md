# Handoff: security numbers and log filters

**Pull request:** #15244, https://github.com/LanternOps/breeze/pull/15244
**Branch:** `fix/security-numbers-and-log-filters`

## Release note

Security, patch and CIS pages count only devices that were measured, and logs and remote sessions follow the organization chosen in the header. Some percentages will change after the update, because devices without data no longer count.

## Points

| Point | State | Notes |
|---|---|---|
| 1 Score without data | done | `null` instead of 0; one sentence on the dashboard, `/security` and `/security/score` |
| 2 Never scanned for patches | done | percentage over scanned devices, "not scanned" beside it |
| 3 "Affected" on `/security/score` | done | the number of devices without data is given beside it |
| 4 Open recommendations only | done for `/security` | the tile "Critical + High" of `/security/recommendations` still counts all states: its summary comes from `routes/security/recommendations.ts` |
| 5 CIS | done, one part left | `routes/agents/helpers.ts` still stores a failed scan as score 0 with one failed check, stores a scan that evaluated nothing as 100, and publishes `cis_deviation` / `cis_score_changed` from those values. The pages and the AI tools leave such results out when they read |
| 6 UAC interception | done | asked per Windows device, given as a count |
| 7 Organization filter | done for event logs and session history | software policy violations need `routes/softwarePolicies.ts`: left. `/pam` needs `routes/pam.ts`: left. The web page `/logs` has only the search; trends and correlation accept the organization in the API |
| 8 PAM rule | done | the preview in the dialog does not take the organization of the dialog (`routes/pam.ts`): left |
| 9 Threats and vulnerabilities pages | done | paged by the server, with its total |
| 10 Event log filters | done | |
| 11 Audit | done | |
| 12 Device groups in exports | done | CSV: a last line, as wide as the header |
| 13 Questions before Promote and Execute | done | the baseline compliance filter was taken away: the server cannot answer it |
| 14 "Waiting for the device" | done | limit unchanged |
| 15 Actions a viewer cannot run | done | hidden, with the permission that each route asks for |
| 16 Refused and failed reads | done for `/reports`, `/endpoint-messages`, `/analytics` | `/vulnerabilities`: not true any more, #15230 repaired it on `main` while this work ran; `main`'s version was kept |
| 17 Narrow widths, View all | done | not looked at in a browser |
| 18 Words | done, parts left | a restored threat still reads "Removed" (`mapThreatStatus` in `routes/security/helpers.ts`); raw category and "-" in `ThreatDetail.tsx` and `ThreatRulePanel.tsx`; names and values of the password checks come from the server in English |

## Readers of the changed answers

**Point 1, security score (`null` when nothing was measured)**
- Web: `SecurityPostureCard`, `SecurityDashboard`, `ScoreDetailPage`.
- AI tool `get_security_compliance`.
- `GET /security/posture`: its average is `null` without devices too.
- Customer portal and its preview: own read model (`services/portal/securityReadModel.ts`), already worked with `null`; unchanged.
- Phone app and reports: do not read these fields.

**Point 2, patch compliance (over scanned devices)**
- Web: dashboard card, KPI strip, Patches > Compliance (summary bar and list), `/security/score`, the Patches tab of a device.
- The exported patch compliance report.
- AI tool `manage_patches`.
- `FleetOrchestrationPage`: reads only `summary`; unchanged.
- Security posture report (`postureEvidence.ts`): already counted only assessed devices; unchanged.
- `GET /update-rings/:id/compliance` still answers 100 with nothing measured. No caller was found in this repository, and `fix/patches-and-policy-page-details` changes that file: left.

**Together with `fix/patches-and-policy-page-details`:** a trial merge with that branch's tip had no conflict in `patches/compliance.ts`. `DevicePatchStatusTab.tsx` was the one conflict; the change was rewritten and that file then merged without one. That branch decides which approvals stand, this one which devices count.

## Seen red

New tests, run against the production files of `main`:

- API: `dashboard.measuredOnly` 6, `patches/compliance` 5, `logs` 3, `remote/sessions` 2, `auditLogs` 4, `securityComplianceReport` 2, `reports/runs.audit` 4.
- API with a database: `cisAverageScore`, `patchComplianceNotScanned`, `logsOneOrganization`: 7 of 7.
- Web: event log search 4, PAM rule 3, CIS failed scan 3, threats 6, session history 1, audit 30, analytics 8, audit baselines 11, endpoint messages 4, peripherals 2, report export 5, dashboard 12, security dashboard and score page 2 (these two come from a run whose log file was shared with another run: weaker evidence).
- Not seen red: the threat search with a chosen device, "Not scanned" on the device's Patches tab, the integration test of the UAC count.

## Review

One in-session reviewer subagent read the whole diff: nine findings, none critical. A second, full review has not run.

- Fixed: threat search returned nothing when a device was chosen; the device's Patches tab said 100 % for a device never scanned; the AI tool counted patches that are no longer outstanding; the posture average was 0 without devices.
- Left, with reason: CIS events (file of another change), update rings (other branch), PAM preview (file of another change), the UAC count read a cache device by device (since rewritten: it reads the policies in batches), a scan that left no patch row counts as "not scanned" on fleet pages.

The rewrite of the UAC count and the merge of `main` came after the review and were not reviewed.

## Checks

| Check | Result |
|---|---|
| All contract tests (`npx vitest run contract`, on the merged code) | 286 files, 9491 passed, 3 skipped |
| `node --test .github/scripts/*.test.mjs` | 1652 passed |
| Web on the merged code: `security`, `vulnerabilities` | 1089 passed; 1 (the ZFS filter label in 8 locales) reached its 5 s limit while other suites ran beside it, and passed when run again (197 passed with `vulnerabilities`) |
| Web on the merged code: `patches`, `auditBaselines`, `peripherals`, device patch tab | 818 passed, 1 failed on the old wording, corrected: 6 of 6 |
| Web on the merged code: `src/lib/__tests__`, `src/lib/i18n`, `src/lib/api`, `src/locales` | 2113 passed |
| Web before the merge: `dashboard`, `audit`, `logs`, `incidents`, `pam`, `reports`, `analytics`, `cisHardening`, `endpointMessages`, `remote` | passed; old expectations were corrected and those files run again |
| API: security, patches, CIS, posture, compliance report, logs, remote, audit logs, reports, fleet AI tools | passed |
| Database suites with security, cis, posture or logs in the name, and those of the changed reads | 63 files, 576 passed; 1 old expectation corrected and run again, 5 of 5 |
| `pnpm pre-pr`: script tests, eslint API and web, typecheck docs and shared | passed |
| Typecheck web | 2 errors in test files, corrected; run again: 0 errors |
| Typecheck API | in `pre-pr` the test half ran out of memory. The source half passes on its own, and so do the test files this branch changes. The other test files are left to CI |

## Refused calls

None.

## Not verified

- No browser check: dark theme, 390 px and 1024 px.
- Full API and web unit suites and all integration shards: left to CI.
- The database suites ran before `main` was merged the last time; that merge changed none of the files they cover.
- The typecheck of the API test files that this branch does not change (out of memory), see above.
- The result of the CI on the pull request.

## Decisions for the owner

1. The overall security score keeps its weighting per device; only the case "nothing measured" changed.
2. CIS "devices audited" means devices with a measured scan over active baselines.
3. The report says UAC interception is on only when every Windows device has it; otherwise it gives the count.
4. The compliance filter of a baseline was removed, not repaired.
5. Actions a viewer cannot run are hidden, not disabled.
6. Text typed in the event log search is searched with Enter or the button, no longer while typing.
7. In a CSV the device groups stand in the last line; in Excel above the header.
8. The AI tool counts only pending patches as outstanding, as the Patches page does.
9. Some text keys of the 8 languages may have no reader any more; they were left in place.
