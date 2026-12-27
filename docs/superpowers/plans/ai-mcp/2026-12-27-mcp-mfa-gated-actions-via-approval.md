---
discussion: LanternOps/breeze#15310
status: draft, revised after owner review
---

# File MFA-gated patch and policy actions for approval over MCP - Implementation Plan

**Goal:** An MCP credential that calls one of our listed MFA-gated patch or policy actions gets a pending
approval instead of `MFA_REQUIRED`. The action runs once, only after a person approves that request with a
fresh hardware-backed factor. Nothing that runs code on a device can be filed.

**Architecture:** One list in `aiToolMfaGate.ts` says which gated actions can be filed. The MCP list gate,
call gate, decide step and release step all read it. The approver's recorded factor is passed to the MFA
gate as evidence for one intent, tool and action. It never becomes an MFA claim. `MCP_TIER3_INTENTS_ENABLED`
is the only server switch. No new environment variable and no second list elsewhere.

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
| `manage_patches` | `approve`, `decline`, `defer`, `bulk_approve` | 2 |

Every other entry in `MFA_GATED_TOOL_ACTIONS` keeps today's refusal.

### Not fileable: policy content that runs code

A filing is refused when the policy content it writes, assigns or brings into effect contains any of:

- a script or command, in an automation or in compliance remediation;
- a software deployment, from an automation or a software policy;
- a privileged access (`pam`) rule;
- a `device_lifecycle` purge window. It runs no code, but it permanently deletes device records and history.

The check covers the settings in the call and the policy's effective content: its own links, linked feature
policies and what it inherits from a parent. This matters for the actions that carry no settings themselves:

- `apply_configuration_policy` and `activate` put existing content into effect.
- `manage_policy_feature_link:remove` can hand a feature type back to the parent policy.

It reuses `codeRunningReferences`, `policyCodeInEffect` and the hand-off feature types in
`configPolicyCodeAuthoring.ts`, so there is one definition of what runs code. The purge window is one added
case. Release runs it again. The
refusal says to use the web app, and creates no approval.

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
  fileable action from an MCP origin to Tier 3, with the scope in "Who approves". It never lowers the scope
  of an action already classified `four_eyes`.
- A credential in `MCP_UNATTENDED_TIER3_PRINCIPALS` is also filed, if it can own an intent. It has no MFA
  claim, so unattended mode must not skip the person.
- A credential that cannot own an intent keeps `MFA_REQUIRED`. The call gate uses `canOwnMcpIntents`, the
  rule `tools/list` uses, so these principals never reach `principal_not_supported`.
- The intent belongs to the organization of the row it changes. `INTENT_ROW_TARGET` gains `activate` and
  `deactivate` for `manage_configuration_policy`, plus `apply_configuration_policy` (by `configPolicyId`) and
  `remove_configuration_policy_assignment` (by `assignmentId`, through its policy). Today it covers only
  `update`, `delete` and the feature links. A contract test requires an entry for every fileable action that
  names a row.
- With `ENABLE_2FA=false` the gate refuses nobody, so nothing here applies and calls run as today.

### 3. Approval

`requiresFreshApproverFactor` takes the tool, the action and whether the intent came from MCP:

- `diagnose_connectivity` is unchanged, for every origin.
- A fileable action needs the fresh factor **only for an MCP-origin intent**. Matching on tool and action
  alone would also change web chat, where `manage_configuration_policy:create` is already a supervised
  approval.
- `manage_patches:install` is not in the list, so its approval does not change.

#### Who approves

| Action | Scope |
|---|---|
| `manage_configuration_policy:create`, `update` | `supervised` |
| `manage_policy_feature_link:add`, `update` | `supervised` |
| `manage_patches:scan` | `supervised` |
| `manage_configuration_policy:activate`, `deactivate`, `delete` | `four_eyes` |
| `apply_configuration_policy`, `remove_configuration_policy_assignment` | `four_eyes` |
| `manage_policy_feature_link:remove` | `four_eyes` |

These scopes apply to MCP-origin intents only. Web chat keeps its own. `four_eyes` keeps today's
sole-operator rule: when the requester is the only eligible approver, they approve with the same fresh
factor. See the open question.

#### What the approver sees

The approval names the change instead of a short id. It shows:

- the policy's name and organization;
- the action, and for a feature link its type;
- the target's kind and name;
- the number of devices the policy covers, or will cover after `apply_configuration_policy`.

The server reads these when the intent is filed. They never come from the call's own text. Names are escaped
and shortened like other model-chosen text. Name and target are part of the pinned content, so a rename or a
new target ends as `content_changed`. The device count is a figure at filing time and is labelled so. It is
not pinned, because group membership moves on its own.

The API returns `requiresFreshFactor` on the approval, and the web app reads it instead of keeping its own
copy of the list. The approvals inbox must use it too. Today the inbox sends a supervised approve without a
proof and does not use the fresh-factor path. The phone app already handles `fresh_mfa_required`; its flow
needs a test on a device.

### 4. Release

Before running, release reloads the winning approval row and requires all of:

- the intent is `executing`, MCP-origin and its action is still in the list;
- `isFreshApproverFactor` is true for the recorded method, level and step-up-grant flag;
- every check in `checkMcpOriginReleaseAuthority` still passes against the live credential.

If the factor check fails, the release ends as `mcp_mfa_required` and nothing runs.

If it passes, the execution's `ToolExecutionContext` carries evidence: the intent id, tool, action and
argument digest. `token.mfa` stays unset. Only `mfaGateRefusesCaller` reads the evidence, and it accepts it
only for the same tool and action. Every other `hasSatisfiedMfa` reader still says no, including
`codeAuthorityFor` in `configPolicyCodeAuthoring.ts`. So a policy that runs code is refused there too, even
if the filing check missed it. The evidence is built by release alone, is never stored and cannot come from
tool input.

Release also checks again, against live rows:

- The approver is still active, still belongs to the partner or organization, and still holds the
  permission the approval needed.
- The key that approved has not been revoked or replaced since.
- The policy content still runs no code.
- The target still matches its pin. This is read inside the write transaction, with the row locked, so no
  change can fall between the check and the write.

### 5. Changes between request and approval

`argument_digest` already proves the input did not change. The target needs `effect_digest`, which release
recomputes and refuses as `content_changed`.

| Action | Pinned content |
|---|---|
| `manage_policy_feature_link:update` | Exists today: feature type, linked policy id, inline settings. Extended with the linked policy's content |
| `manage_policy_feature_link:remove` | Same content as `update`, plus what the parent policy would then supply |
| `manage_policy_feature_link:add` | Full content of the policy it is added to |
| `manage_configuration_policy:update`, `activate`, `deactivate`, `delete` | Full policy content (below), plus assignments |
| `apply_configuration_policy` | Full policy content, plus the target's identity, name and owner |
| `remove_configuration_policy_assignment` | Assignment: level, target, policy name and owner |
| `manage_patches:approve`, `decline`, `defer`, `bulk_approve` (wave 2) | Patch identity and the current approval row for each named scope |
| `manage_configuration_policy:create`, `manage_patches:scan` | Nothing exists to pin, so the argument digest is enough |

**Full policy content** is the policy's owner, name and status, its feature links and their settings, the
content of each linked feature policy, and the same for the parent policy it inherits from.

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
- **Wave 2** adds the four patch actions. The authority comes from the approver: the decide step requires
  full partner access, and release checks it again before running. Until then they stay in the web app.

## Decisions from review

1. **Partner-wide authority** comes from the approver, in wave 2.
2. **MFA reaches the handler as evidence**, bound to the intent, tool and action. `token.mfa` is never set.
3. **No partner setting in wave 1**, because policy content that runs code cannot be filed.

## Open question

**Should `four_eyes` keep the sole-operator rule here?** Recommended: yes. A partner with one administrator
has nobody else to ask, and without the rule these actions could never be approved. The approver still needs
a fresh hardware-backed factor. If you want a second person in every case, `selfApprovalPolicy.ts` can
forbid it for these actions, as it does for PAM elevation.

## Tasks

### Wave 1

- [ ] Add the list, the helper and the subset contract test.
- [ ] Match the fresh-factor rule on tool, action and origin. Update all callers.
- [ ] Return `requiresFreshFactor` from the API. Use it in the chat dialog, run card and approvals inbox.
      Remove the web copy of the list.
- [ ] Refuse policy content that runs code, at filing and at release.
- [ ] Add the approval scopes for MCP-origin intents.
- [ ] Add the missing `INTENT_ROW_TARGET` entries and their contract test.
- [ ] Name the policy, target and device count in the approval text.
- [ ] Pass the approval evidence to `mfaGateRefusesCaller` only.
- [ ] Add the effect-digest resolvers and the MCP-origin mandatory rule. Update the coverage contract test.
- [ ] File fileable calls in `tools/call` and `createActionIntent`. Refuse partner-owned targets at filing.
- [ ] Re-check the factor, approver, key and target at release, in both the worker and any inline path.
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
- A script, command, deployment or privileged access rule is refused at filing: in the call's settings, in
  the policy's own links, in a linked policy and in a parent. No approval is created.
- With the filing check removed, `configPolicyCodeAuthoring` still refuses the write.
- Evidence for one tool or action does not satisfy the gate for another.
- `apply`, `activate`, `deactivate`, `remove` and `delete` go to another eligible approver when one exists.
- A credential with access to two organizations files under the policy's organization.
- A principal that cannot own an intent gets `MFA_REQUIRED`, not `principal_not_supported`.
- The approval text names the policy, target and device count, and ignores names supplied in the call.
- A changed linked policy or parent policy ends as `content_changed`.
- A deactivated approver, a lost permission or a revoked key stops the release.

**Unchanged behaviour**

- `list`, `compliance` and other reads run directly, with no approval.
- Web chat approval of `manage_configuration_policy` needs no new factor.
- `manage_patches:install` approval is the same for chat, agents and MCP.
- Gated actions outside the list still return `MFA_REQUIRED`.
- With `MCP_TIER3_INTENTS_ENABLED` off, `tools/list` and `tools/call` answers are identical to today.
- With `ENABLE_2FA=false`, calls run as today.
- `diagnose_connectivity` approval is unchanged.

Each release and approval test is also run with its check removed, to show that the test fails without it.
