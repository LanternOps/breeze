---
title: Agent tool grants (using the whole tool catalog with one agent per kind)
status: approved by the owner on 2026-12-04, every decision in §8 at its recommended option; follow-ups #13197 (decision 5) and #13198 (decision 6); revised 2026-12-04 after the Codex plan review (see the plan's Review record); plan: docs/superpowers/plans/ai-mcp/2026-12-04-agent-tool-grants.md
date: 2026-12-04
tracking_issue: 13181
builds_on:
  - docs/superpowers/specs/ai-mcp/2026-09-06-ai-agent-builder-design.md (capability picker, the per-operation persistence rule)
  - docs/superpowers/specs/ai-mcp/2026-08-22-ai-agents-program-and-wave1-design.md (agents, runs, the 300 cap's origin)
related: "#13113, #13146, #6144, #13112"
---

# Agent tool grants

Claims about code are labelled **Verified** (read on `origin/main` at `e0c6e0cc3f`), **Inferred**, or **Not checked**. §10 collects them. Line numbers are as of that commit.

## 1. Problem

An AI agent's tool permissions are a flat list of operations, `toolAllowlist`, capped at 300 entries. The agent tool catalog offers about 429 selectable mutating operations over about 143 tools in 16 capabilities, and a partner or an organization can have one live agent of each kind. So no agent can be granted the whole catalog operation by operation, which is the only form the picker writes, and the work cannot be split across several agents of the same kind. (The 300 cap does already allow a whole-catalog grant through bare tool names, one entry per tool; a bare name also admits every action added to that tool later, which is what the picker's per-operation rule exists to avoid, §3.3.) The catalog grows with every AI tool wave, so the gap grows too.

The owner's question: *"if there can be only one triage agent, and a limit on tools, how should we make use of all the tools in general?"*

Short answer from the code: the 300 is the only thing in the way of a per-operation whole-catalog grant. Nothing downstream needs the list to be short, though a longer list has size and merge costs that need their own bounds (§5.2). What the operator lacks is a way to choose "all of Tickets" once and be told, rather than silently granted, when Tickets has an operation the agent does not hold. The design below keeps the stored grant as explicit operations, replaces the count with payload bounds, asks before a high-impact capability header grants, and records which capabilities the operator chose in full so ungranted operations can be offered for review.

## 2. Users and scope

- **Partner (MSP) admins** own the grant. A partner-wide row is the baseline for every organization under the partner. With no partner baseline there is no effective agent at all, even if an organization row exists (`effectivePolicy.ts:582`, Verified).
- **Organization admins** can only narrow. An organization with no override row inherits the partner's list (`effectivePolicy.ts:207-266`). With an override row, the organization row's list is intersected with the partner's (`effectivePolicy.ts:300`, using `intersectToolRefs`, `toolAllowlist.ts:55-68`, Verified). The picker shows the partner's list as the organization's ceiling and counts an out-of-ceiling entry as stale, not as granted (`capabilityModel.ts:83-117`, Verified). Nothing refuses an out-of-ceiling entry at write time, except the `run_script` script check (`scriptAuthorization.ts:81,118`, Verified).
- **Under the new design the ceiling means the same thing.** The organization still narrows by intersection of operations. A capability the partner chose in full is a ceiling of the operations the partner holds, not of the capability. A new operation the partner has not reviewed is outside every organization's ceiling until the partner adds it.
- Only the mutating-operation grant is in scope. Read-only operations are always available to an agent and are not in the list (`aiGuardrails.ts:4084-4086`, `capabilityModel.ts:47-53`, Verified).

## 3. What the code does today

### 3.1 Readers and writers of the allowlist (finding 1)

**Stored form.** `ai_agents.tool_allowlist`, `jsonb` `string[]`, not null, default `[]` (`apps/api/src/db/schema/aiAgents.ts:60`, Verified).

**Validators.** `TOOL_REF = /^[a-z0-9_]+(:[a-z0-9_]+)?$/` (`packages/shared/src/validators/aiAgents.ts:16`), with no length limit on an entry; the only bound on bytes is the 1 MiB default request body limit (`apps/api/src/middleware/bodyLimit.ts:307`). The cap `AI_AGENT_TOOL_ALLOWLIST_MAX = 300` (`:24`) is applied in the create fields (`:309`) and the update schema (`:368`); the preview schema inherits it from the create object (`:395`). The Recipe Card also has a literal `300` fallback in its error text (`RecipeCard.tsx:137`). The check is shape and count only; the API does not check entries against the catalog on write (`agentService.ts:280,713,723,885,897` pass the list through; no catalog import in `agentService.ts`, Verified). So an unknown tool name or an action that does not exist yet can be stored, and the picker carries such entries over unchanged on an unrelated edit (`CapabilityPicker.tsx:121-134`, Verified).

**Writers.**

| Writer | What it writes | Depends on short / per-operation? |
|---|---|---|
| Capability picker, edit drawer and guided create (`CapabilityPicker.tsx:114-152`, `capabilityModel.ts:78-81`) | One `tool:action` per selected operation; never compacts to a bare tool (`capabilityModel.test.ts:54-57`). Refuses growth past the cap (`CapabilityPicker.tsx:148`) | Yes, the cap guard (#13146). Per-operation by design. |
| Recipe Library "add tools" (`apps/web/src/lib/api/aiOperatorWorkflows.ts:184-212`, called from `RecipeCard.tsx:131`) | Appends **bare tool names**; refuses past the cap with a synthetic 422 (`:203-210`) | Yes, its own cap check. |
| Troubleshoot provisioner (`troubleshootProvisioning.ts:65`, list at `troubleshootProfile.ts:26-28`) | Five bare tool names | No. |
| Research provisioner and edit (`researchProvisioning.ts:63`, `researchAgentEdit.ts:61`) | `[]` | No. |
| Four-eyes promotion (`supervisedKeyGrant.ts:265-294`, `cloneValuesFromEffective`) | Clones the partner's effective list into a new organization override when none exists | No. |
| Designer setup (`fleetDesign/designerSetup.ts:149-157`) | Parses `createAiAgentSchema`, so every schema default applies | No. |
| E2E seeds (`e2e-tests/seed-operator-agent.sql:20`, `e2e-tests/seed-operator-recipe-library.sql:29`) | Bare grants, inserted directly | No. |
| Any API client (POST/PATCH `/ai/agents`) | Any `TOOL_REF` strings, up to 300; an allowlist-only PATCH is valid (every update field is optional, `validators/aiAgents.ts:361-375`) | Count only. |

All Verified.

**Readers.**

| Reader | Where | Depends on short / per-operation? |
|---|---|---|
| Effective-policy merge (partner ∩ organization) | `effectivePolicy.ts:51-59` (normalize), `:300` (intersect), `toolAllowlist.ts:55-68` | Correctness does not depend on length. Cost does: each entry of one list is matched against the other with `includes`, so comparisons grow with the product of the two lengths. The result can be longer than either row (bare names on opposite sides keep both sides' scoped entries). |
| Organization ceiling for the picker and preview | `loadPartnerBaselineCeiling`, `effectivePolicy.ts:482-503` (returns null for a null partner id); `agentPreview.ts:80-124` (one ceiling scan per catalog operation) | Correctness does not depend on length; the preview's cost grows with the ceiling's length. |
| Run admission snapshot | `runService.ts:1511-1523` resolves `effective` (with the list) and `:2268` stores it in `ai_agent_runs.policy_snapshot` (`schema/aiAgents.ts:158`); under a Wisp grant the list is narrowed first (`runService.ts:929-941`). Dispatch reads the snapshot, not the live row (`runLoop.ts:3690`) | Copies the whole list into every run row. Size, not correctness. A later edit of the agent row does not change an admitted run's snapshot. |
| Run-time gate | `checkAgentGuardrails`, `aiGuardrails.ts:3943`, allowlist test at `:4081-4086` (`includes` of bare tool or `tool:action`). Policy built from the snapshot at `runLoop.ts:2717-2724` | Exact string match. A capability-level entry would match nothing. |
| Run-profile floors | `resolveRunProfileToolAllowlist`, `runLoop.ts:2423-2437` | Narrow profiles use their own floors; `full` uses the agent's list. |
| Tool exposure for `full` runs | `fullRunToolExposure`, `runLoop.ts:2358-2380`: every read-only tool plus every tool with an allowlisted operation | **Size matters here.** A larger grant registers more tool schemas for `full` runs. The model's tool profile can then trim or block (`runToolProfile.ts:44-76`). |
| Release and act-time re-check | `agentReleaseAuthority.ts:381-395,581,624`; `actRevalidation.ts:399,432`; `policyDecide.ts:564,650`; `intentService.ts:2612` | Re-resolve the **live** effective policy and re-run the gate. Same string semantics. |
| Proposal gates | `alertVerdicts.ts:313`, `sweepFindings.ts:406,529`, patch install proposals (`runFinalizers.ts:416` reads the admitted snapshot; `patchPlan.ts:374` tests `manage_patches:install`), all via `isToolAllowlisted`, `toolAllowlist.ts:38-45` | String match. |
| Workspace admission | `runService.ts:1849-1851` (all four `workspace_*` must match) | String match. |
| Flows | `agentFlowTools.ts:68,100,174`: `flow__<slug>` entries; a run resolves at most 20 (`:36`, before availability and tier are checked), and the save warning examines at most 100. The picker offers up to 100 enabled flows (`useAgentToolCatalog.ts:70`), so it can write more flow entries than a run exposes | String match; per-organization dynamic names. |
| Recipe readiness | `recipeReadiness.ts:140-141,329` (`isToolAllowlisted` with no action, so only a bare entry satisfies it) | Per-entry. |
| Script and supervised-key checks | `scriptAuthorization.ts:81,118`; `supervisedKeyGrant.ts:283`; `scriptReviewerAutonomy.ts:248,264`; `agentService.ts:181-251` (act prerequisite) | Per-entry. |
| Plan approval, recovery subject | `planApproval.ts:175,183`; `recoveryAuthorizationSubject.ts:826` | Read the list; no length logic seen. |

All Verified except the last row's "no length logic", which is Inferred from the lines cited.

**Prompt.** The allowlist is not rendered into the run prompt. `promptContext` takes only `effective.instructions` from the policy (`runLoop.ts:2256-2270`, Verified). Its only effect on tokens is the tool schemas registered for `full` runs (row above).

**Audit.** `ai.agent.created/updated` records the agent id, kind and owner, not the list contents (`agentService.ts` `recordAgentAudit`, Verified). So no audit record depends on the list, and no audit record shows what a change granted.

**Export, org merge, cascade.** `tool_allowlist` is `excludedOpen` in the tenant export policy (`tenantExportPolicyRegistry.ts:130`, Verified). Org merge disables a colliding loser agent and repoints rows, without reading the list (`orgMergeRegistry.ts:816-829`, Verified). `ai_agents` is in the cascade order (`tenantCascade.ts:308`, Verified).

**Not the same thing.** `partner_ai_models.tool_allowlist` (`schema/aiModelRegistry.ts:118`) is a model offering's tool **exposure** list, shaped `{ domains, tools }` (`aiModelRegistryApi.ts:140-143`). It shares the name only.

### 3.2 Where 300 came from (finding 2)

`git log -S'.max(300)'` on the validator: introduced in `835c11dc05` (2026-08-22, "AI agents wave 1", #3838) as `.max(300)` on both schemas, with no comment. The commit message does not mention it. The builder design (2026-09-06, line 19) records "max 300" as a fact without a reason. #13146 moved it to the named constant and documented only that the picker and the error mapping read it. **Verified:** no reason is written down anywhere searched. **Inferred:** it was a payload bound picked when the catalog was much smaller.

### 3.3 Shape of an entry, and capability-level references (finding 3)

- An entry is a bare tool (`manage_services`) or `tool:action` (`TOOL_REF`, `aiAgents.ts:16`). A bare entry admits **every** action of the tool, including actions added later (`toolAllowlist.ts:7-9,43`; gate `aiGuardrails.ts:4082`). Verified.
- The builder design chose per-operation storage on purpose: "bare means 'every action, including ones added later'; compacting would widen authority silently" (`2026-09-06-ai-agent-builder-design.md:101`), and "What the operator selects is exactly what is stored and enforced; no silent widening or narrowing" (`:37`). Verified.
- **No capability-level reference exists in the stored form.** Capabilities exist only in the catalog: `AGENT_CAPABILITIES` (`agentToolCatalog.ts:35-57`, 17 ids, 16 of which currently have mutating operations per #13146) and the authored map `TOOL_CAPABILITY` (`:98` onward), which a contract test keeps total over the registry (`agentToolCatalog.contract.test.ts:18-23`). Flow tools map to `automations_reports` by name prefix (`agentToolCapability`, `:698-701`). Verified.
- **Capability is a UI grouping, not an authority boundary.** It is authored by hand ("ambiguous ones resolved by reading the tool's own description", `agentToolCatalog.ts:96-97`) and is distinct from tool domains (`CAPABILITY_DOMAINS`, `:60-85`). Verified. Inferred: if a capability became an authority unit, re-filing a tool between capabilities would change what existing agents may do.
- **External MCP grants (#6144)** are domain-level: `mcp_domains` on API keys and OAuth grants, `null` meaning every domain "including domains added later" (`packages/shared/src/validators/mcpDomains.ts:4-9,19-31`; enforced per call, `routes/mcpServer.ts:2426`). That is a narrowing filter over a human principal whose own permissions still apply, so "includes later" is a reasonable default there. An agent has no user role (`aiGuardrails.ts:3940-3942`), so the allowlist is its authority. Verified (the filter and the no-RBAC rule); the comparison is Inferred.

### 3.4 What limits an agent besides the allowlist (finding 4)

In order, inside `checkAgentGuardrails` (`aiGuardrails.ts:3943-4140`, Verified):

1. Global and kill switches deny everything (`:3983-4000`).
2. Never-agent tools and human-only actions are denied before the allowlist is read, so no entry can reach them (`:4008-4019`).
3. Site scope from the run's device (`:4021-4022`).
4. Disabled or `off` mode denies (`:4027-4028`).
5. A mutation from a run with no device is denied, with narrow exemptions for ticket-scoped ticket writes, sandbox tools and coordinator carriers (`:4077-4079`).
6. **Allowlist** (`:4081-4086`).
7. Protected services, paths, registry keys and device tags deny (`:4088-4089`).
8. An allowlisted sandbox (`workspace_*`) operation executes here, before the mode branches, so it runs even in `shadow`. Its effect is bounded to the run's own sandbox (`:4060-4066,4091-4098`).
9. **Mode decides the outcome.** `shadow`: every allowlisted mutation becomes a recorded proposal, never executed (`:4137-4145`). `act`: only an operation in the act manifest executes unattended; every other mutation becomes a proposal (`:4110-4130`). The act manifest has five entries, four of them real tools, frozen by a test (`actManifest.ts:256-269`).

Outside the gate: `run_script` executes unattended only for scripts in `actAssets.scriptIds` (`packages/shared/src/types/aiAgents.ts:664-680`); policy-decided approval needs the key in `actAssets.supervisedActionKeys`, which a partner can only offer and only an organization row grants (`effectivePolicy.ts:227-235,253-262`); `limits.maxActionsPerRun` (1-10) bounds the proposals one run can raise (`aiAgents.ts:55`, `troubleshootProfile.ts:30`); release re-runs the gate against the live policy (`agentReleaseAuthority.ts:381-395`). All Verified.

**So the allowlist decides which mutations an agent may propose** (and so which approval cards people see), and which of the few act-manifest operations it may run unattended. It does not decide what runs unattended beyond that. A whole-catalog grant in `shadow` or `act` mode produces proposals across the whole catalog, each one still subject to approval and the release re-check. The risk it adds is approval load and the chance a person approves an unfamiliar operation. It also allows unattended execution wherever the other prerequisites already hold (act mode plus an act-manifest operation, an authorized script or an authorized supervised key). A partner-wide grant reaches every organization that inherits the baseline. Inferred from the gate order above. The Codex review reached the same reading independently (§8a).

### 3.5 What depends on one agent per kind (finding 5)

- Uniqueness: `ai_agents_partner_kind_uq` and `ai_agents_org_kind_uq`, partial on live rows (`schema/aiAgents.ts:82-85`); create maps the race to 409 `agent_kind_exists` (`routes/aiAgents.ts:232-260,318-321`); re-enable pre-checks it (`:2571`). Verified.
- Resolution: `resolveEffectiveAgentInner` selects the organization row and the partner baseline by `(owner, kind)` with `limit(1)` (`effectivePolicy.ts:562-582`). Every run, release and re-check goes through `resolveEffectiveAgent(System)(orgId, kind)`: about 35 call sites, including run admission (`runService.ts:1511`), release (`agentReleaseAuthority.ts:238,581`), act revalidation (`actRevalidation.ts:399`), policy decide (`policyDecide.ts:564`), run stop (`runStop.ts:450`), graduation (`graduationService.ts:941`, "the" triage agent), Wisp (`wisp/checkInRunReadiness.ts:18`, `wisp/promotions.ts:69`, `wisp/specialistLaunchers.ts:369,481,498`), operator tasks (`aiOperator/serviceRecoveryLaunch.ts:44`), designer and patch launches. Verified (grep of callers). The snapshot records the partner baseline's id as the run's agent (`effectivePolicy.ts:596`), and release refuses when the re-resolved agent differs from the run's (`agentReleaseAuthority.ts:248-254`). Verified.
- Triggers name a kind, not an agent: alerts (`automationRuntime.ts:2347-2352`), sweeps (`jobs/aiAgentSweepScheduler.ts:741,781`), metric anomalies (`metricAnomalySubscriber.ts:190`), Wisp assessments (`wisp/assessment.ts:294`). Chat-launched analysis is admitted under the triage agent and needs all four `workspace_*` operations on it (`runService.ts:1849-1851`; #13112). Verified.
- Budgets and limits live on the agent row and are resolved per kind (`aiOperator/taskLimitsLoader.ts:27`). Verified.

Option C needs a routing key on every one of these paths, a rule for which agent owns a run, release and graduation record, per-agent budgets, and a UI to choose. Inferred size: larger than the rest of this spec combined.

### 3.6 Do new operations reach existing agents today? (finding 6)

- **Scoped entries: no.** A new action on a tool is not admitted by `tool:other` entries (`toolAllowlist.ts:43-44`; test "admits the specific tool:action entry and nothing else of that tool", `toolAllowlist.test.ts:11`). The picker never writes a bare entry for a multi-operation tool (`capabilityModel.test.ts:54-57`). Verified.
- **Bare entries: yes.** A bare `tool` entry admits actions added to that tool later (`toolAllowlist.test.ts:6`). The troubleshoot provisioner stores bare names for multi-action tools (`troubleshootProfile.ts:26-28`) and the Recipe Library adds bare names (`aiOperatorWorkflows.ts:184-212`; readiness requires bare, `recipeReadiness.ts:140-141`). Verified. Which recipe tools have more than one action: Not checked.
- **New tools: no, unless a matching entry is already stored.** A tool added to the catalog is in no list the picker wrote. But the API checks shape, not the catalog (§3.1), so an exact reference saved before its tool or action existed (`tool` or `tool:action`, typed by an API client or carried over by the picker as an unrecognised entry) matches it once it ships. A `flow__` name saved before its flow existed is the documented case: the API accepts it with a warning and gates it live (`routes/aiAgents.ts:174-180`). Verified.
- No test simulates "the catalog gains an operation; an existing agent does not get it" end to end. The two unit tests above pin the parts. Verified by search, not exhaustively.

## 4. Options considered

**A. Raise the cap.** Change the constant.
*Strongest objection:* it moves the wall; the next tool wave hits it again, and nothing tells the operator about new operations in a capability they chose in full.

**B. Grant by capability** (one stored entry per capability plus per-operation exclusions; new operations excluded until reviewed).
*Strongest objection:* it makes an authored UI grouping into authority. Every reader in §3.1 matches strings, so B must either change the gate, which is a frozen contract surface (`toolAllowlist.ts:23-29`), or expand capabilities to operations before the gate. And "new operations start excluded" needs to know which operations existed when the grant was made, which means a per-operation catalog revision that does not exist, or a stored list of reviewed operations, which is the per-operation list again. Re-filing a tool between capabilities would change grants. It also reverses the builder spec's explicit rule (§3.3).

**C. Several agents per kind with routing.**
*Strongest objection:* about 35 call sites, every trigger, release, graduation and Wisp path assume one agent per `(org, kind)` (§3.5). It solves the cap only by splitting it, and the cap would still bind each agent.

**D (proposed). Explicit operations, capability-level choice.** Keep the stored grant as explicit operations. Replace the 300 with payload bounds that a contract test keeps above everything the picker can select. Record which capabilities the operator chose in full, as a note with no effect on authority, so the picker can show "3 ungranted operations to review" in Tickets.
*Strongest objection:* the stored list stays long and is copied into every run's policy snapshot. The Codex run measured the whole catalog as 13,195 bytes of compact JSON (§8a; not re-run here). Inferred: Postgres compresses `jsonb` values of that size (TOAST), and #13146 already allowed 300 entries. What grows over time is the number of `ai_agent_runs` rows, not the list. §9 measures it. A second objection: the "chosen in full" note is a new column that exists only for the picker.

## 5. Proposed design

### 5.1 Stored form

- `ai_agents.tool_allowlist` is unchanged: explicit `tool:action` entries (bare only for single-operation tools, flows, and existing bare entries). It stays the only configurable grant. (Some narrow run profiles use a fixed tool list of their own instead of the agent's, for example device troubleshooting, `troubleshootProfile.ts:59`; that is unchanged.)
- New column `ai_agents.tool_capabilities_chosen text[] NOT NULL DEFAULT '{}'`: capability ids the operator chose in full in the picker. **No effect on authority.** It is never merged, never snapshotted and never consulted by the gate. The resolvers select whole rows (`effectivePolicy.ts:563-578`), so it is physically read there and dropped by `normalizeAgentPolicy`; the guarantee is about effect, and the plan tests it through the real write, admission, dispatch and release paths.

### 5.2 Validator and bounds

Three bounds, each checked separately:

- **Entries:** raise `AI_AGENT_TOOL_ALLOWLIST_MAX` to 1024 and redefine it as a payload bound, not a policy. The effective list in a run snapshot can hold up to twice that (§3.1, merge row).
- **Bytes:** add a per-entry bound of 128 characters (`AI_AGENT_TOOL_REF_MAX_LENGTH`). Without it, bytes are bounded only by the 1 MiB request body limit. The longest flow tool name is 54 characters; a contract test asserts every catalog key fits.
- **Merge cost:** `intersectToolRefs` builds a set of each side once instead of calling `includes` per entry, so the merge is linear in the two lengths. Output and order are unchanged. The plan measures the merge, the preview and the full-run exposure at the worst case.
- Add `toolCapabilitiesChosen: z.array(z.string().regex(/^[a-z_]+$/)).max(64)` to the create fields and update schema (optional on update).
- API contract test (new, beside `agentToolCatalog.contract.test.ts`): every reachable mutating operation key in `buildAgentToolCatalog()` plus the picker's flow-entry limit (`AGENT_PICKER_FLOW_ENTRIES_MAX`, 100: the picker offers up to 100 flows, although a run exposes at most 20), plus 25% headroom, must be at most `AI_AGENT_TOOL_ALLOWLIST_MAX`, and that selection must pass the real create, update and preview schemas. The catalog growing past the bound then fails CI in the wave that grows it, not in a customer's picker. The runtime side (how many tools a whole-catalog `full` run registers, the gateway's 512-tool request limit, and whether the advertised prefix fits the `auto` pin) is a separate contract test.
- API write path: `toolCapabilitiesChosen` ids must be in `AGENT_CAPABILITIES`; unknown ids are a 400. Entries are not checked against the catalog (unchanged; see decision 5).

### 5.3 Run-time resolution

No change. The merge, the snapshot, the gate, the release re-check, the proposal gates and flows keep reading `toolAllowlist`. `AI_AGENT_POLICY_SNAPSHOT_VERSION` (18) does not change because `effective` does not change.

### 5.4 Picker

- A capability is added to `toolCapabilitiesChosen` when a successful picker change makes the whole capability "all": every in-ceiling, non-flow mutating operation held, judged without any search filter (`capabilityState(...).checked === 'all'`, `capabilityModel.ts:83-110`). Under a search the header acts on visible operations only (`CapabilityPicker.tsx:214-232`), so a header click there adds the id only if the whole capability ends up held. Unticking an operation or the header of that capability removes the id. A refused change does nothing. What an unrelated save does to the record is the plan's open owner decision.
- On load, for each chosen capability, in-ceiling operations missing from the list are **ungranted**. The picker cannot tell how the gap arose: the catalog or the partner ceiling may have grown, or the list may have been narrowed outside the picker (an allowlist-only PATCH from an older client or the API, the drawer's plain-text fallback when the catalog fails to load, `WhatItDoesStep.tsx:159-166`, or a client that sends a chosen id with a narrower grant). So the copy is factual: the capability row shows "3 ungranted operations to review" with a **Review** button that expands them; ticking them is a normal edit and a normal save. For an organization row the row shows only when its ceiling has loaded and a partner baseline exists; while the ceiling is loading, after it failed, or with no baseline, there is no row and the save leaves the record alone.
- The agents list shows a badge on an agent with any such operations, computed by the API against each organization row's own partner baseline.
- **High-impact headers** (`tone: 'high'` in `AGENT_CAPABILITIES`): ticking the header asks for confirmation, naming the capability and the number of operations the click adds. This is a picker safeguard; the API and the Recipe Library write the allowlist through their own paths and do not ask. It ships with the bound (decision 7).
- The counter "N of 300" goes. The refusal message stays for the payload bound, which the contract test keeps out of reach of the catalog.
- Recipe Library: the helper keeps its own check against the new constant. The literal `300` fallback in `RecipeCard.tsx:137` reads the shared constant instead.

### 5.5 Rule for operations added later

**The guarantee, and its scope.** A scoped `tool:action` entry, which is what the picker writes for every multi-operation tool, never admits an operation added to the catalog later; a person has to save it. This is today's rule for scoped entries (§3.6); D keeps it and adds the review row. It does not cover:

- **Bare entries**, which keep their existing meaning: every action of the tool, including later ones (decision 6, #13198). The Recipe Library and the troubleshoot provisioner write them, and any API client may.
- **Exact references stored before their operation existed.** The API checks shape, not the catalog, and the picker carries unrecognised entries over unchanged (§3.1). Such an entry matches its operation once it ships (decision 5, #13197).

One gap the rule needs closed (raised by Codex): a tool that has one operation today is stored as a bare name. If it later gains an action discriminator, that stored bare name silently admits every new action. Rewriting stored rows would not be enough: every admitted run keeps the bare name in its policy snapshot, which dispatch reads (§3.1), and an older client could keep writing the bare name. Add a contract test that pins the set of single-operation mutating tools in the catalog, so the change fails CI. The wave that makes such a change gives the new shape a new tool name; any other remedy needs its own reviewed plan that covers admitted runs and older clients.

### 5.6 Migration and backward compatibility

- **Data:** none required. Every stored list stays valid (Inferred: no stored entry is longer than 128 characters, since only a hand-written API client could have stored one). Existing rows start with `tool_capabilities_chosen = '{}'`, so no review row shows until the row is next saved. Optional backfill: none (a backfill would have to guess intent from a list that may have been edited by hand). Four-eyes promotion, which creates an organization override by cloning the partner's effective list, leaves the new column at its default: no organization operator chose anything.
- **API:** `toolAllowlist` keeps its type and meaning. Clients that sent ≤300 entries of ordinary length see no change. `toolCapabilitiesChosen` is optional on write and returned on read; a client that never sends it leaves it unchanged on update and `[]` on create.
- **Org override rows:** same column and semantics; the ceiling for "ungranted" is the partner's current list.
- **Migration file:** one `ALTER TABLE ai_agents ADD COLUMN IF NOT EXISTS tool_capabilities_chosen text[] NOT NULL DEFAULT '{}'`. No row writes, so no system-scope election is needed.

## 6. Tenancy and data model impact

- No new table. One column on `ai_agents`, which is already dual-owned (`org_id` XOR `partner_id`) and already partner-wide-first.
- RLS: unchanged; existing policies cover the new column.
- Tenant export policy: add `tool_capabilities_chosen` to the `ai_agents` entry (`tenantExportPolicyRegistry.ts:130`). Recommended `excludedOpen`, the same class as `tool_allowlist`, so agent policy configuration stays together. It is `text[]`, so the `json`/`jsonb`/`bytea` rule does not force it, and the live-schema export check only tests that the column is classified; a unit test must assert the exclusion itself.
- Org merge: the `ai_agents` executor (`orgMergeCustomExecutors.ts:1396`, `mergeAiAgents`) disables colliding loser agents, clears their `supervisedActionKeys` and repoints the rows; none of those steps derives a grant from the new column, which rides along. No registry change. Cascade: no change.
- Drift: `pnpm db:check-drift` after the migration.

## 7. Out of scope

- Several agents per kind, and any routing by alert or ticket type (option C).
- Checking allowlist entries against the catalog on write.
- Changing the meaning of bare entries, or rewriting the bare entries the Recipe Library and the troubleshoot provisioner store.
- Recording allowlist changes in the audit log (§3.1: today's audit row does not record them). Worth its own issue.
- External MCP domain grants (#6144); model offering tool exposure lists.
- Setting up sandboxed analysis in fewer screens (#13112), except that granting all of the workspace capability stays possible.

## 8. Decisions (approved 2026-12-04)

1. **Stored authority: explicit operations or capability entries.**
   - (a) Explicit operations (A/D). Pro: no change to any authority path; new operations never widen a scoped grant; matches the builder rule. Con: long lists in rows and snapshots.
   - (b) Capability entries plus exclusions (B, the orchestrator's starting position). Pro: short lists; "all of Tickets" is literally stored. Con: needs a per-operation catalog revision or a stored reviewed set to keep new operations out; turns an authored UI grouping into authority; changes the gate or adds a resolve-time expansion step that the merge, preview, admission and release must all agree on.
   **Decided: (a).** The code argues against the starting position: B adds a resolution step to every authority path in §3.1 to save list length, which nothing downstream needs. Codex reached (a) independently.
2. **The "chosen in full" note (the one quorum disagreement, §8a).**
   - (a) Add `tool_capabilities_chosen` and the review prompt (D, §5.1, §5.4). Pro: the operator chooses "all of Tickets" once and is told when Tickets grows, which is the part of the owner's question a raised cap does not answer. Con: one new column whose only reader is the picker; one export-policy line.
   - (b) Picker only, no column (Codex). New operations simply appear unticked in the capability row's "x of y" count. Pro: no schema change. Con: nothing points the operator at them; a capability that was "all" quietly becomes "some".
   **Decided: (a)**, shipped as wave 2 so wave 1 (the bound) does not wait on it. After review, the row's copy is factual ("N ungranted operations to review", §5.4), because the record cannot show that a missing operation is new.
3. **The bound.** (a) 1024 plus the CI contract test (§5.2). (b) No count at all, only the request body size limit. **Decided: (a):** a count stops a hand-written client storing megabytes of strings, and the test keeps it above the catalog. Both reviewers agree. After review, a 128-character per-entry bound and a linear merge were added (§5.2): count alone does not bound bytes or merge cost.
4. **How ungranted operations are surfaced** (only if 2a). (a) Picker row and agents-list badge (§5.4). (b) Also a notification to agent owners when a deploy adds operations. **Decided: (a)**; (b) needs a deploy-time catalog diff the product does not have.
5. **Catalog check on write.** (a) Keep shape-only (today). (b) Refuse newly added entries that name no reachable mutating operation or flow. **Decided: (a) for this work**, (b) as a follow-up, filed as #13197: junk entries match nothing, and (b) changes API behaviour for clients that store stale entries.
6. **Bare multi-action entries.** (a) Leave as they are. (b) Make the Recipe Library write scoped keys and the troubleshoot provisioner store scoped keys. **Decided: (a) here, (b) as a follow-up issue, filed as #13198**: those entries do widen when a tool gains an action, which is the behaviour this spec avoids elsewhere.
7. **High-impact capabilities.** (a) Ticking the header of a `tone: 'high'` capability (`agentToolCatalog.ts:35-57`) asks for a one-line confirmation. (b) No change. **Decided: (a):** with no count to stop at, this is the one place a whole-catalog grant gets a second look in the picker. Product call. After review it ships in wave 1, with the bound: wave 1 is the first release in which the picker can save a whole-catalog grant, the act-mode acknowledgement only fires on entry to act mode (`AiAgentForm.tsx:93-98`), and a grant saved before a later wave would never be reviewed by it. It is a picker safeguard; API and Recipe Library writes do not ask.
8. **One agent per kind.** (a) Keep. (b) Allow several (C). **Decided: (a)** (§3.5). Both reviewers agree.

### 8a. Advisor quorum

My position was written down before the Codex run: keep explicit operations as the only authority, keep one agent per kind, replace the 300 with a bound kept above the catalog, and add a non-authoritative "chosen in full" note for the review prompt.

Codex (`gpt-6.2-astra`, `xhigh`, read-only, 2026-12-04) was given the problem, the three options and the files, not my position. Its recommendation: **option A.** Keep one triage agent, keep the `string[]` of explicit operations, raise the bound to 1,024, add a contract test that the whole catalog plus flow entries fits, and fix the Recipe Card's literal `300`. No migration.

- **Agreement:** stored authority stays explicit operations; B rejected because an exclusion list cannot identify a future operation without versioned membership or a stored reviewed set, which preview, ceiling, admission and release would all have to share; C rejected because the resolver, the run's recorded agent id, release's identity check and org merge all assume one agent per kind; what a whole-catalog grant risks (§3.4).
- **Disagreement:** the "chosen in full" note. Codex resolves capability selection at edit time only and lets new operations appear unticked; it does not propose a column. Recorded as decision 2.
- **Adopted from Codex:** the 1,024 figure; the preview schema and Recipe Card points (§3.1); the single-operation tool gap (§5.5); the shadow-mode sandbox exception (§3.4).
- **Codex measurements** (it ran `buildAgentToolCatalog()` locally; not re-run here because this worktree has no installed dependencies): 429 distinct mutating operation keys over 143 tools and 16 capabilities; 13,195 bytes as compact JSON; `full`-run exposure of 225 tool names with an empty list and 307 with all 429 operations granted, before the model's tool profile trims it.

## 9. Test and rollout notes

Every test states an exact expected outcome and has a control that fails when the behaviour does not hold. The plan gives each test in full.

- **Shared:** the bounds accept their maximum and refuse one more (1,024 entries; 128 characters per entry); `toolCapabilitiesChosen` shape. Red first.
- **Selectable entries (§5.2):** every catalog key plus the picker's 100 flow entries, with 25% headroom, fits the bound and passes the real create, update and preview schemas. Control: the constant at 300 fails it.
- **Added-later pin for §5.5:** for every mutating catalog operation X, with the rest of its capability granted, `checkAgentGuardrails` gives exactly the allowlist deny when X is missing from the partner row, the organization row or both, and exactly the shadow-mode proposal when both hold it. Operations denied earlier in the gate are listed and excluded from the claim. This is the end-to-end test §3.6 found missing.
- **Single-operation shape pin (§5.5):** contract test listing the catalog's single-operation mutating tools. Control: give one a second action in a test catalog and watch it fail.
- **Runtime exposure:** a `full` run with a whole-catalog grant registers an exact, expected set of tools; that set plus 20 flows stays under the gateway's 512-tool limit through the real request translation; `full`, `standard`, `minimal` and an undersized `auto` give exact, expected results; and the whole-catalog advertised prefix is measured against the `auto` pin and re-pinned if it is more than 10% larger. The 307 names in §8a are not reused as evidence.
- **Merge equivalence and cost:** the set-based merge returns exactly what today's does on randomized inputs; the merge, preview and exposure are timed at the worst case (10 ms threshold).
- **No effect on authority (wave 2):** through POST and a metadata-only PATCH, two agents with identical grants and different chosen ids have the same stored allowlist, admitted snapshot, dispatch decisions and release decisions; a PATCH that changes the allowlist is the control that makes those comparisons fail.
- **Export:** a unit test asserts the column is excluded as an open container; the live check only tests that it is classified.
- **Web:** the high-impact confirmation (count of operations actually added, search, refusal, Escape in the real drawer); the review row with explicit ceiling states; the chosen record through header, search, refusal and preset; the 300-based picker, form, guided-create and error-mapping tests rebuilt around the new constant; locales in all 8.
- **Size check before merge:** `pg_column_size` of a whole-catalog `tool_allowlist` and of the snapshot of a run selected by its id (`ai_agent_runs` has no `created_at`), for a partner-only agent and for an asymmetric organization override, on a local stack.
- **Rollout, two waves.** Wave 1 (no migration): the bounds, the linear merge, the contract tests and pins, the high-impact confirmation, the picker counter removed, `RecipeCard.tsx:137` reads the constant. This lets a partner grant the whole catalog operation by operation, with the confirmation in the same release. Wave 2: the additive column, export-policy line, API field, picker review row and badge.
- **Rollback.** Wave 1: do not revert the shared validator while any row holds more than 300 entries; the drawer resends the full list on every save (`agentDraft.ts:334`) and the old validator would refuse every routine edit of that agent. Admitted runs keep their grants either way. Wave 2: reverting the web alone is safe; reverting the API while the column exists must keep the column's export-policy line, or tenant export fails closed on an unclassified live column (`tenantExportPolicy.ts:210-218`).
- Export-policy and org-merge suites run only under Integration Tests (`docs/agents/testing.md`).

## 10. Verified / Inferred / Not checked

**Verified** (read on `origin/main` `e0c6e0cc3f`): every file:line in §3; the cap's introduction commit and absence of a stated reason; the per-operation persistence rule and its test; the gate order; one-per-kind indexes and the ~35 kind-keyed resolution sites; the prompt does not include the allowlist; audit rows do not record list contents; export classification and org-merge handling of `ai_agents`.

Added after the plan review (also Verified on `e0c6e0cc3f`): no length limit on `TOOL_REF`; the two-sided `includes` merge and its longer-than-either result; dispatch reading the admitted snapshot; the picker's 100-flow fetch against the runtime's 20; the promotion clone, patch proposal gate, E2E seeds and designer schema parse; allowlist-only PATCH and the plain-text fallback editor; the header acting on visible operations under search; the act acknowledgement firing only on entry to act mode.

**Inferred:** the 300 was a payload bound for a smaller catalog; capability re-filing would change grants under B; a whole-catalog grant mainly adds approval load, plus unattended execution only where the other prerequisites already hold; TOAST keeps the size cost modest; option C's size. Withdrawn after review: "missing under a chosen capability means new" (the first version of §5.4) does not hold, because the list can be narrowed outside the picker.

**Not checked by me:** the catalog counts (429 operations, 143 tools, 16 capabilities), the 13,195-byte size and the 225 → 307 exposure figures come from #13146 and the Codex run, not from a run in this worktree (no installed dependencies here); whether a whole-catalog `full` prefix fits the current `auto` pin (the plan measures it); whether any recipe tool has more than one action; production row counts and sizes of `ai_agent_runs`.
