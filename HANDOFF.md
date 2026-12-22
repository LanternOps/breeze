# Handoff, round 2: security pages, unmeasured values

PR #14996, https://github.com/LanternOps/breeze/pull/14996. Pushed once; not merged. The first handoff is on `handoff/cloud-security-unmeasured`; this file only holds what changed.

## The five points: all correct, all done

1. **Encryption.** An unread state with BitLocker volumes: none protected is Unencrypted, some Partial. If every volume was read as protected it is Encrypted (not in your text, see decision 1). A volume with no reading decides nothing on its own. FileVault and Linux volumes never decide. The device risk level still reads the state word alone, so none of its decisions change.
2. **Password policy.** The rule per system and setting, with reasons, is `apps/api/src/services/passwordPolicySettings.ts`. The helper, the SQL and the posture evidence use it. Two gaps are failures: maximum age on macOS and complexity on Linux. Every other gap stays Unknown, because the agent's code sends zero and false there or does not read the setting. A summary with only one of these gaps now also counts as affected in Recommendations.
3. **Threats.** A device with an open threat is always affected. Only the case of one threat was wrong in the test; two and three were already counted.
4. **Removal.** X, Escape, the backdrop and Done all go through one exit. Queued files lose their tick, failed ones keep it, and so does a file the answer does not mention. No way of closing works while a request runs.
5. **`compliancePercent`** is `null` when nothing was measured, in the API and the assistant's answer. No typed client in this repository reads it; clients outside it were not checked.

One table of cases (`securityReportCases.fixtures.ts`) runs against the helpers and, on Postgres, against the SQL: row, filter and sort.

Main now has `components/shared/states/` with a rule to use it, so the DNS and PAM error boxes and the admin audit dash use those parts. Behaviour is unchanged.

## What the agent should send

- macOS: `maxAgeDays: 0` when passwords never expire.
- Linux: `complexityEnabled: false` when the PAM files were read and name no module.
- All systems: `null` for a setting it could not read. The server already reads a sent `null` as Unknown. There is no failure marker today: a failed read leaves out the whole summary, and on Linux an unreadable file looks the same as a setting that is not there.
- Windows: no `protected: false` for a volume whose BitLocker protection status is "Unknown", as a locked drive reports. It counts as unprotected today.
- macOS: no `protected: false` when the FileVault answer was not understood.

## Checks

| Check | Result |
|---|---|
| API unit, the named security suites | 86 files, 1942 passed |
| Web: security, sensitiveData, pam, dnsSecurity, guards, locales, i18n | 172 files, 2697 passed, 1 todo |
| Integration: `deviceListSecurity*`, `securityPasswordPolicyFailures`, `securityFleetSiteScope` | 36 passed |
| Integration `securityUnmeasuredValues` | 7 passed |
| `pnpm pre-pr` | 60 passed, 1 failed: API typecheck, out of memory |
| API typecheck | source project 0 errors; the 14 changed test files 0 errors; full test project left to CI |

Main was merged again just before the push; that merge changed only files under `docs/`. The query-work suite now also covers the unread encryption state.

**Seen red first:** 13 API tests for points 1 to 3 (7 encryption cases, 4 password, 1 threat, 1 recommendation), 2 for point 5, 6 web tests for point 4, and the shared table on Postgres. The other cases in the table guard behaviour that was already right.

**Refused calls:** none.

## Not verified

- No page was opened in a browser.
- CI had not finished when this was written. The full API and web suites, other integration suites, agent tests and E2E are left to it.
- Recommendations read stored posture snapshots: a password setting the agent left out counts from the next snapshot.

## Decisions for the owner

1. All BitLocker volumes protected but the state unread: shown as Encrypted. Keep, or Unknown?
2. Linux: the state is that of the root volume. If it is unread, the device stays Unknown even when another volume was read as unprotected.
3. macOS with an unread FileVault state is Unknown on the Encryption page but affected in Recommendations, because the posture score takes the default `false` as 0% coverage. Changing it means changing the score or its evidence.
4. The compliance evidence report (`postureEvidence.ts`) has its own rules and still treats an unread encryption state as not assessed, also when BitLocker volumes were read. Not changed.
5. A macOS summary that holds nothing but its source is Non-compliant, by the maximum age rule.

Settled from round 1: `compliancePercent`. The other decisions listed there are still open.
