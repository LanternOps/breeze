---
discussion: LanternOps/breeze#15310
status: draft, awaiting owner review
---

# File MFA-gated patch and policy actions for approval over MCP - Implementation Plan

**Goal:** An MCP credential that calls one of our listed MFA-gated patch or policy actions gets a pending
approval instead of `MFA_REQUIRED`. The action runs once, only after a person approves that request with a
fresh hardware-backed factor.

**Architecture:** One list in `aiToolMfaGate.ts` says which gated actions can be filed. The MCP list gate,
call gate, decide step and release step all read it. The approver's recorded factor stands in for the MFA
claim the credential cannot have. `MCP_TIER3_INTENTS_ENABLED` is the only server switch. No new
environment variable and no second list elsewhere.

**Tech stack:** Hono/TypeScript API, PostgreSQL + Drizzle, React islands, Vitest.

**Written against:** `origin/main` at `ae4f50eb71`. Statements about current code were read at that revision
unless marked **inferred**. Re-check line numbers before editing.

## What is true today

- `MFA_GATED_TOOL_ACTIONS` (`services/aiToolMfaGate.ts`) gates the actions below. API-key and OAuth callers
  carry `token: {}`, so `mfaGateRefusesCaller` refuses them while `ENABLE_2FA` is on.
- `isMcpIntentEligible` answers `mfa_required` for a gated call, and `tools/list` calls it web-app only.
- Most of these actions are below Tier 3, so they never reach the approval path. `createActionIntent`
  refuses them as `tool_not_tier3`.
- `checkMcpOriginReleaseAuthority` (`services/mcpPrincipalAuth.ts`) refuses a gated action at release with
  `mcp_mfa_required`. The rebuilt context deliberately carries no synthetic MFA.
- `requiresFreshApproverFactor(toolName)` matches on tool name only. The web app has a copy of that list
  (`apps/web/src/lib/intentApprovals.ts`).
- An MCP credential never carries `partnerOrgAccess`, so `canManagePartnerWidePolicies` is false for it
  (#10930). See "Partner-wide actions".

## Scope

| Tool | Actions | Wave |
|---|---|---|
| `manage_patches` | `scan` | 1 |
| `manage_configuration_policy` | all (`create`, `update`, `activate`, `deactivate`, `delete`) | 1 |
| `apply_configuration_policy` | the tool | 1 |
| `remove_configuration_policy_assignment` | the tool | 1 |
| `manage_policy_feature_link` | `add`, `update`, `remove` | 1 |
| `manage_patches` | `approve`, `decline`, `defer`, `bulk_approve` | 2, after question 1 |

Every other entry in `MFA_GATED_TOOL_ACTIONS` keeps today's refusal.

## Design

### 1. One list

`aiToolMfaGate.ts` gains `MFA_FILEABLE_TOOL_ACTIONS`, beside `MFA_GATED_TOOL_ACTIONS`, and
`isMfaFileableToolAction(toolName, action)`. A contract test requires every entry to be MFA-gated too. The
file's comment about Tier 3 actions losing their approval path is updated.

### 2. Filing

- When the MFA gate would refuse the caller, the action is fileable and `MCP_TIER3_INTENTS_ENABLED` is on,
  the call is treated as effective Tier 3. It then passes every existing Tier 3 gate: `ai:execute`,
  `ai:execute_admin` in production, the production allowlist, domain grant, RBAC, rate limit and org reach.
- `createActionIntent` gets a narrow input, in the style of `mcpRegistryTierApproval`, that raises only a
  fileable action from an MCP origin to Tier 3, `supervised`. An action already classified Tier 3 keeps its
  own approval scope.
- A credential in `MCP_UNATTENDED_TIER3_PRINCIPALS` is also filed. It has no MFA claim, so unattended mode
  must not skip the person.
- With `ENABLE_2FA=false` the gate refuses nobody, so nothing here applies and calls run as today.

### 3. Approval

`requiresFreshApproverFactor` takes the tool, the action and whether the intent came from MCP:

- `diagnose_connectivity` is unchanged, for every origin.
- A fileable action needs the fresh factor **only for an MCP-origin intent**. Matching on tool and action
  alone would also change web chat, where `manage_configuration_policy:create` is already a supervised
  approval.
- `manage_patches:install` is not in the list, so its approval does not change.

The API returns `requiresFreshFactor` on the approval, and the web app reads it instead of keeping its own
copy of the list. The approvals inbox must use it too. Today the inbox sends a supervised approve without a
proof and does not use the fresh-factor path. The phone app already handles `fresh_mfa_required`; its flow
needs a test on a device.

### 4. Release

Before running, release reloads the winning approval row and requires all of:

- the intent is `executing`, MCP-origin and its action is still in the list;
- `isFreshApproverFactor` is true for the recorded method, level and step-up-grant flag;
- every check in `checkMcpOriginReleaseAuthority` still passes against the live credential.

If the factor check fails, the release ends as `mcp_mfa_required` and nothing runs. If it passes, only this
execution's rebuilt context gets `token.mfa: true`. `mfa_src` stays unset, so code that asks for a
real session factor (`mfaAssuranceSource.ts`) still says no. The context is never stored or reused.

The alternative is to pass the approval through `ToolExecutionContext`. That is narrower, but the handlers
also reach other `hasSatisfiedMfa` readers, for example `configPolicyCodeAuthoring.ts`, and each would need
to learn it. See question 2.

### 5. Changes between request and approval

`argument_digest` already proves the input did not change. The target needs `effect_digest`, which release
recomputes and refuses as `content_changed`.

| Action | Pinned content |
|---|---|
| `manage_policy_feature_link:update` | Exists today: feature type, linked policy, inline settings |
| `manage_policy_feature_link:remove` | Same content as `update` |
| `manage_policy_feature_link:add` | Parent policy: owner, status, existing links |
| `manage_configuration_policy:update`, `activate`, `deactivate`, `delete` | Policy: owner, name, status, feature links, assignments |
| `apply_configuration_policy` | Policy content, plus the target's identity and owner |
| `remove_configuration_policy_assignment` | Assignment: policy, level, target |
| `manage_patches:approve`, `decline`, `defer`, `bulk_approve` (wave 2) | Patch identity and the current approval row for each named scope |
| `manage_configuration_policy:create`, `manage_patches:scan` | Nothing exists to pin, so the argument digest is enough |

Pin content, not `updated_at`. For MCP-origin intents the pin is mandatory: a target that cannot be read
refuses the filing, and a release without a pin fails closed. Other origins keep today's rule.

### 6. `tools/list`

- Fileable actions get the existing sentence: "require approval in the Breeze mobile or web app: the call
  returns a pending action - use get_action_status".
- Gated actions that are not fileable keep the MFA sentence.
- `isToolWhollyMfaGated` must not hide a tool whose actions can be filed. Listed still implies callable.
- With the switch off, or for a credential that cannot own an intent, the text is unchanged.

### Partner-wide actions

`approve`, `decline`, `defer` and `bulk_approve` check `canManagePartnerWidePolicies` after the MFA gate.
An MCP credential always fails that check. Filing them without more work would ask a person to approve
something that is then refused. The same is true of a policy owned by the partner rather than one org.

- **Wave 1** refuses at filing, with the handler's existing partner-wide message, any call that names a
  partner-owned policy. No approval is created.
- **Wave 2** adds the four patch actions once question 1 is answered.

## Questions for the owner

1. **Who supplies partner-wide authority for patch approvals?** Recommended: the approver. The decide step
   requires an approver with full partner access, and release re-checks that access before running. The
   alternative is to leave these four actions web-app only.
2. **How does the handler learn that MFA was satisfied?** Recommended: `token.mfa: true` on the one rebuilt
   context, as in section 4. The alternative is evidence in `ToolExecutionContext`.
3. **Should a partner setting sit on top of the server switch?** Recommended: not in wave 1. The credential
   already needs `ai:execute`, and every action needs a person.

## Tasks

### Wave 1

- [ ] Add the list, the helper and the subset contract test.
- [ ] Match the fresh-factor rule on tool, action and origin. Update all callers.
- [ ] Return `requiresFreshFactor` from the API. Use it in the chat dialog, run card and approvals inbox.
      Remove the web copy of the list.
- [ ] Add the effect-digest resolvers and the MCP-origin mandatory rule. Update the coverage contract test.
- [ ] File fileable calls in `tools/call` and `createActionIntent`. Refuse partner-owned targets at filing.
- [ ] Re-check the recorded factor at release, in both the worker and any inline path.
- [ ] Update `tools/list` text and visibility.
- [ ] Update the MCP documentation.

### Wave 2

- [ ] Add partner-axis approval and release for the four patch actions, then add them to the list.

## Tests

**New behaviour**

- A listed call returns `pending_approval`, writes nothing, and runs once after a fresh approval.
- An approval by session tap or reused step-up grant is refused and leaves the request pending.
- A release whose recorded factor is missing, too low or reused ends as `mcp_mfa_required`.
- A changed policy, feature link or assignment ends as `content_changed`.
- A revoked credential, lost scope or lost org access between request and approval stops the release.
- An unattended principal is filed, not run.
- A partner-owned target is refused at filing.

**Unchanged behaviour**

- `list`, `compliance` and other reads run directly, with no approval.
- Web chat approval of `manage_configuration_policy` needs no new factor.
- `manage_patches:install` approval is the same for chat, agents and MCP.
- Gated actions outside the list still return `MFA_REQUIRED`.
- With `MCP_TIER3_INTENTS_ENABLED` off, `tools/list` and `tools/call` answers are identical to today.
- With `ENABLE_2FA=false`, calls run as today.
- `diagnose_connectivity` approval is unchanged.

Each release and approval test is also run with its check removed, to show that the test fails without it.
