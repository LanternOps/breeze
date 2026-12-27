# Handoff: spec for approved and denied software titles side by side

**Result:** draft pull request #15384, https://github.com/LanternOps/breeze/pull/15384 (branch `spec/software-approve-and-deny`, head `520c9c75b9`, base `main` at `74630a2882`). One new file: `docs/superpowers/specs/vuln-patch/2026-12-27-approve-and-deny-side-by-side-spec.md`. No code.

## Does the premise hold?

Yes. Approve and Deny each fill their own default list, and each list has its own assignment at organization level, priority 0. A device follows one software policy, so the second list would lose the tie on every device. `checkDefaultListPlacement` (`apps/api/src/services/softwarePolicyCoverage.ts`) therefore refuses the second action with 409 `SOFTWARE_POLICY_WOULD_NOT_APPLY`. `softwarePolicyTie.integration.test.ts` holds this.

Two nuances:

- Approve of a title that is on the blocklist succeeds, but only takes it off that list.
- If the first list reaches only some devices, the second is allowed for the others.

## Decisions for the owner

1. **D1, design.** Recommended: one list decides a device and stores both answers. Alternatives: both lists apply together, or approvals in their own table.
2. **D2, first Approve in an organization with no list.** Recommended: record the approval only. Alternative: start a strict allowlist, as today.
3. **D3, first Deny where a partner-wide policy decides.** Recommended: name that policy and ask before the write. Alternative: judge the partner's denials together with the organization's, as a separate spec.

Conservative choices made while writing, open to change:

- Deny is refused when a remaining required rule (a wildcard, or the name without a vendor) still covers the title.
- An action never switches a default list back on.

## Review

Review run: in-session reviewer subagent. It checked the first version against the code and reported 18 findings: no wrong fact about the core of today's behaviour, several design gaps, and some sentences that were wrong or too broad. All are handled in the second commit. The list is in the review-summary comment on the pull request. The second version was checked by its author only.

## Checks

| Check | Result |
|---|---|
| `pnpm test:docs-automation` | 6 passed |
| `bash scripts/security/check-customer-pii.sh` | OK |
| `pnpm --filter @breeze/docs check` | 0 errors, 0 warnings |
| `pnpm --filter @breeze/docs build` | 220 pages built |
| `cd apps/api && npx vitest run contract` | 290 files, 9,574 passed, 3 skipped |
| `pnpm pre-pr` | 55 passed, 0 failed, 0 skipped |

The contract tests started on the first version of the spec and the text changed while they ran. The docs checks and pre-pr ran on the final version.

- **Seen red:** no check failed.
- **Refused calls:** none.

## Not verified

- Today's behaviour was read in the code and its tests, not tried in a running system.
- The integration suites named in the spec were read, not run. All other API and web suites are left to CI. CI results and the answer to the security review comment were not awaited.
- The proposed tests do not exist yet. That each goes red without its guard is a requirement, not a result.
- The sizes of the waves are estimates.

Private notes for the orchestrator: none.
