# Handoff: approved and denied software titles side by side, spec and plan (round 3)

**Result:** draft pull request #15384, https://github.com/LanternOps/breeze/pull/15384 (branch `spec/software-approve-and-deny`, head `e27611f08d`, base `main`). Two documents, no code:

- `docs/superpowers/specs/vuln-patch/2026-12-27-approve-and-deny-side-by-side-spec.md`, status "approved 2026-12-27"
- `docs/superpowers/plans/vuln-patch/2026-12-27-approve-and-deny-side-by-side.md`, new

## What changed in the spec

- **Rulings.** D1 to D4 each have one "Ruled 2026-12-27" line. Text that only argued for a decision is gone.
- **D4, no switch.** Before a write fills an array, the server checks that every running server is new enough. API processes name the feature in the instance registry, job processes in the BullMQ worker name. If a server is older or unknown, or the lists cannot be read, the write is refused with the reason and nothing is stored.
- **One mechanism** for this and the deployment windows: `services/serverFeatures.ts`. The feature that ships first builds it.
- **Two releases, not three.** The third existed only to turn the switch on. The first two stay, so that a step back lands on a server that reads the arrays.
- **Section 7** has the new waves.

**Does the worker name hold for every queue?** Yes, read in the code and in BullMQ 5.81.2. An older worker is in the list without the name. The check asks five queues: `software-compliance`, `software-remediation`, `action-intents`, `flow-runs`, `ai-agent`. Every process that runs jobs starts the first three, so an older one is seen even if it touches the rules through another queue.

**Facts corrected after comparing with today's code**

- The round 2 reason for the switch, that an older worker cannot be seen, was wrong. It is gone.
- The waiting time needs two columns on `software_compliance_status`: when a list came into force on a device, and when it stopped. The row stays when the policy no longer decides the device.
- `security-agent-coverage` also reads rules, for managed policies only.
- Nothing in the software policy code changed on `main` since round 2.

## Case that the check cannot protect and the switch did

An API process of an older version that was started without Redis is in neither list. While it runs, a policy save on it drops the arrays, and an Approve on it can create a strict allowlist. The same holds for an older process that loses Redis, until it reconnects. The switch is not back. The conservative behaviour: a new process without Redis refuses to fill an array, and the release notes tell operators to restart such a server before the update.

## Waves

| Wave | Release | Content | Needs | Migration | Security review |
|---|---|---|---|---|---|
| A1 | 1 | Shared check of the running servers | | no | no |
| A2 | 1 | The three rule lists: schema, readers, saves | | no | short |
| A3 | 1 | What a list removes by itself counts denials | A2 | no | yes |
| A4 | 1 | A finding names its rule, and only that rule removes | A2 | no | yes |
| A5 | 1 | Waiting time per title | A4 | yes | short |
| A6 | 1 | A Remediate order covers the titles the person saw | A4 | yes, with export registration | yes |
| A7 | 1 | Approve records and nothing else | A4 | no | yes |
| A8 | 1 | Facts for the questions; managed software | A3, A6 | no | yes |
| A9 | 1 | Deny as one unit; names the feature | A1, A5, A7, A8 | no | yes |
| W1 | 1 | Policy page keeps the arrays; Remediate sends its titles | A8 | no | no |
| W2 | 1 | What an Approve did | A7 | no | no |
| W3 | 1 | The two questions | A9, W2 | no | no |
| A10 | 2 | Approve and Deny fill the arrays | release 1 tagged | no | yes |
| A11 | 2 | "Keep removing" with an allowlist | A10 | no | yes |
| W4 | 2 | Both lists in the policy editor | A10, W1 | no | no |
| W5 | 2 | Words, documentation, end to end | A11, W3, W4 | no | no |

A7 ships in one release with W2, and A9 with W3.

## Still open

1. **Who builds the shared check (A1)?** Recommended: whichever feature starts first, and the other waits for that merge. If both start together, give it to this plan. A1 needs nothing else.
2. **A list that goes out of force and back between two compliance passes (15 minutes apart), through a change made elsewhere,** does not start the waiting time again. Recommended: accept it.

Defaults chosen in the plan, open to change: Remediate takes at most 1,000 titles per device and 20,000 per request (500 devices, as today). Turning on "Uninstall when found" for an existing denial does not start its waiting time again.

## Review

Review run: in-session reviewer subagent. It reported 14 points on the plan and section 5, and all are fixed. The main ones are in the review comment on the pull request. The fixes were checked by their author only.

## Checks

All on `e27611f08d`, which includes `main` at `29007a9cde`.

| Check | Result |
|---|---|
| `pnpm test:docs-automation` | 6 passed |
| `bash scripts/security/check-customer-pii.sh` | OK |
| `pnpm --filter @breeze/docs check` | 0 errors, 0 warnings |
| `pnpm --filter @breeze/docs build` | 221 pages built |
| `cd apps/api && npx vitest run contract` | 290 files, 9,585 passed, 3 skipped |
| `pnpm pre-pr` | 56 passed, 0 failed, 0 skipped |

- **Seen red:** no check failed.
- **Refused calls:** none.

## Not verified

- Today's behaviour was read in the code and its tests, not tried in a running system.
- The server check was not tried with real servers of two versions. Its timing comes from the code.
- The integration suites named in the plan were read, not run. All other API and web suites are left to CI. CI results and the answer to the security review comment were not awaited.
- The planned tests do not exist yet. That each is red first is a requirement, not a result.
- That the agent ignores unknown keys in a command is assumed. A4 confirms it first.
- The sizes of the waves are estimates.

One private note for the orchestrator, the same as in round 2: `apps/api/src/services/configPolicyAutomaticUninstall.ts`.
