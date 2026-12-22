# Handoff: security pages, unmeasured values

PR: #14996, https://github.com/LanternOps/breeze/pull/14996 (branch `fix/security-unmeasured-values`, base `main`). All 8 parts are done, one commit per part, plus commits for docs, the release note, review fixes and lint. Not merged, no issue closed.

## Answers the brief asks for

**1. Readers of the encryption value, and what each does now**

| Reader | Now |
|---|---|
| `securityStatus` projection: column, filter, tiles, export; `/security/encryption`; `/security/status`; device security card; AI compliance tool | Unknown is its own value; no report is Not reported |
| `computePosture` / `onlinePosture` | decision unchanged: unknown still adds one risk point |
| `computeSecurityScore`, dashboard encryption numbers | unchanged: they count encrypted and partial |
| `securityPosture.ts`, `postureEvidence.ts`, portal read models | read the raw column, not the projection: unchanged |
| Alerts and policies | no handler acts on this projection; the antivirus alert condition reads other columns |

**3. Where the security score uses the same stand-in values** (`apps/api/src/services/securityPosture.ts`, weights and values unchanged)

| Missing value | Stand-in |
|---|---|
| Encryption state | 50 |
| Real-time protection | 50 (on 85, off 20) |
| Antivirus definitions date | minus 10, not marked as a data gap |
| Firewall | 50 |
| Open ports | 60 online, 75 otherwise |
| Password policy | 60 |
| Local administrators | 70 |
| Critical/important patches | 100 |
| Windows version blank | 45, not marked as a data gap |

The two antivirus constants moved to `securityFactorReading.ts`, so the score and the reading share them. The encryption factor's evidence also stores the word the agent sent.

**`components/shared/states/`** is not on main. The existing `OrgRequiredState` and the PAM `ErrorAlert` are used.

## Review summary

Review run: in-session reviewer subagent, reading only. 9 findings: 4 fixed (cannot-encrypt devices missing from the recommendation, a false 0 for no data, a PAM save race, PAM race tests), 5 left as listed under "Decisions for the owner". Details are in the PR comment.

## Checks

| Check | Result |
|---|---|
| API unit, the named security suites | 86 files, 1899 passed |
| Web: security, sensitiveData, pam, dnsSecurity, guards, locales, i18n | 171 files, 2690 passed, 1 todo |
| Integration: `deviceListSecurity*`, `securityPasswordPolicyFailures`, `securityUnmeasuredValues`, `securityFleetSiteScope` | 42 passed |
| Integration `securityUnmeasuredValues` after the review fixes | 6 passed |
| `pnpm pre-pr` | 59 passed, 2 failed: API lint (fixed since) and API typecheck (out of memory) |
| API lint, changed files, after the fix | passed; `pre-pr` as a whole was not run again |
| API typecheck | source project 0 errors; the 13 changed test files 0 errors; full test project out of memory twice, left to CI |
| Typecheck web, shared, docs; lint web | passed |

After these runs main was merged once more (3 commits, no file in common with this work). Only CI has tested that merge.

## Seen red

- Parts 1 to 4: unit tests, web tests and all 6 tests of the new integration suite, each before its part.
- Part 5: 5 dialog tests. Part 6: 2 tests in German (the request carried `severity=alle`). Part 7: 6 tests. Part 8: 5 tests.
- Review fixes: 3 tests.
- Never red: three PAM organization tests added after review, and the AI tool's encryption test.
- The password policy commit contains one AI tool test that fails there because of its mock. The next commit fixes it, so the tip is green.

## Refused calls

None.

## Not verified

- No page was opened in a browser; component tests only.
- No native review of the translations.
- The whole API and web suites, the other integration suites, agent tests and E2E are left to CI. CI had not finished when this was written.
- A device that cannot encrypt counts as "no data" in Recommendations until its next posture snapshot, because older snapshots lack the reported word.

## Decisions for the owner

1. **Score breakdown and dashboard.** The breakdown's affected devices (`countFactorBelow`, below 80) and the dashboard's password compliance card use stand-in scores. The dashboard's admin card counts every device as flagged. Not changed, as the brief names other pages. They now disagree with Recommendations and the Password policy page.
2. **Unknown encryption in the device risk level.** It still adds a risk point. Keep it?
3. **Patches.** "No data" also covers a device that was scanned and has no critical or important patch. Separating them needs the scan signal that `postureEvidence.ts` already uses.
4. **Recommendation priority** is still a share of all devices, those with no data included.
5. **Devices without a posture snapshot** are in neither number when other devices have one.
6. **`compliancePercent`** is 0 in the API when nothing was measured; the page shows a dash. Should the API say `null`?
7. **Firewall and Antivirus** cells and exports stay blank for a device with no report, while Encryption and Password policy say "Not reported". Align them?
8. **Account counts** on the Password policy page show 0 for a summary object without any count.
