---
tracking_issue: LanternOps/breeze#13236
wave_issues: []
source_issues: "#13181"
spec: docs/superpowers/specs/ai-mcp/2026-12-04-agent-tool-grants-spec.md
covers: "Agent tool grants: the 300-entry allowlist cap becomes a 1,024-entry, 128-character-per-entry payload bound kept above the picker's selectable entries by CI, the high-impact capability confirmation ships with it, scoped picker grants never admit an operation added later, and the picker records capabilities chosen in full so it can show ungranted operations for review (all eight spec decisions, approved 2026-12-04; revised after the Codex review the same day)"
waves: W1 the bound and its safeguards (1,024 entries and 128 characters per entry, set-based partner/organization merge, contract pins, whole-catalog exposure pin, high-impact header confirmation, picker counter removed, Recipe Card fallback) · W2 the chosen-in-full record (column, API field, picker review row, agents-list badge)
depends_on: "W1 → W2. Not file-disjoint (shared validators, CapabilityPicker.tsx and its test, the 8 settings locale files), so they do not run in parallel. Each wave is one PR off `main`, never stacked."
branch_pattern: feature/<parent#>-agent-tool-grants/wave-<subissue#>
---
# Agent tool grants — plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans. Each wave section below is self-contained: read the spec, then only your wave's section, the Global Constraints and the planning decisions it cites. Steps use checkbox (`- [ ]`) syntax.

**Goal:** a partner can grant an agent every operation in the catalog operation by operation (one agent per kind stays); a scoped grant the picker writes never admits an operation added to the catalog later; a high-impact capability header asks before it grants; and the picker says when a capability the operator chose in full has operations the agent does not hold.

**Architecture:** the stored authority does not change. `ai_agents.tool_allowlist` stays a list of explicit entries and is the only configurable grant; the merge, the run snapshot, the guardrail and the release re-check read it. (Some narrow run profiles supply their own fixed tool list instead, for example `troubleshootToolAllowlist`, `apps/api/src/services/aiAgents/troubleshootProfile.ts:59`; that is unchanged.) W1 moves the count, bounds each entry's length, makes the partner/organization merge linear, pins today's rules with tests, and adds a confirmation to the picker's high-impact headers. W2 adds one column, `ai_agents.tool_capabilities_chosen text[]`, that has no effect on authority, proven through the real write, admission, dispatch and release paths.

**Spec:** `docs/superpowers/specs/ai-mcp/2026-12-04-agent-tool-grants-spec.md` (approved 2026-12-04: every decision in §8 at its recommended option; follow-ups #13197 and #13198 are out of scope here).

**Verified against** `origin/main` `e0c6e0cc3f` (2026-12-04). Paths are repo-relative. Line numbers drift: re-grep before editing.

## Global Constraints

- **Authority never moves.** Nothing in this plan changes the decisions of `checkAgentGuardrails` (`apps/api/src/services/aiGuardrails.ts:3943`, allowlist test `:4081-4086`), `isToolAllowlisted` / `intersectToolRefs` (`apps/api/src/services/aiAgents/toolAllowlist.ts:38-68`), `normalizeAgentPolicy` / `mergeAgentPolicies` (`apps/api/src/services/aiAgents/effectivePolicy.ts:51`, `:200`), the `AiAgentPolicy` type (`packages/shared/src/types/aiAgents.ts:714-734`) or `AI_AGENT_POLICY_SNAPSHOT_VERSION` (`:867`, stays 18). **One exception, W1 only:** `intersectToolRefs` changes its lookup from `Array.includes` to a `Set` (planning decision 4). Its output, entries and order, must stay identical; W1 proves it. If any other step seems to need one of these, stop and ask.
- **Stored form stays per operation.** The picker never compacts to a bare tool (`capabilityModel.test.ts:54-57` keeps passing). Bare entries keep their meaning (every action, including later ones); rewriting them is #13198, not this plan. No catalog check on write; that is #13197.
- **One agent per kind stays.** No change to `ai_agents_partner_kind_uq` / `ai_agents_org_kind_uq` or to any `resolveEffectiveAgent(System)` caller.
- **Every test states an exact expected outcome and has a control that fails when the behaviour does not hold.** "Not denied", "is a subset" and "not that reason" are not acceptable assertions on their own. For each control, run it red once and say in the PR body that you did.
- **Web:** new copy goes into all 8 locales (`en de-DE es-419 fr-CA fr-FR it-IT pt-BR tr-TR`) under `apps/web/src/locales/<locale>/settings.json`; mirror the plural keys the way `aiAgentsPage.catalog.allowlistCapRefused_*` does in each locale. Never `t(cond ? 'a' : 'b')` (`apps/web/src/lib/i18n/keyUsage.test.ts`): two literal `t()` calls. Mutations go through `runAction` (the agent form and create flow already do; this plan adds no new mutation call). Confirmations use `ConfirmDialog` (`apps/web/src/components/shared/ConfirmDialog.tsx`), never `window.confirm` (`docs/agents/ui-coherence.md` rule 14).
- **Scoped test runs:** never `pnpm --filter <pkg> test -- --run <path>` (the `--` makes vitest run the whole suite in watch mode). Use `cd <pkg> && npx vitest run <file> [<file> …]` or `pnpm --filter <pkg> test --run <path>`. Vitest path filters are substring matches: list files explicitly and check the reported file count (`docs/agents/testing.md`).
- **Typecheck the way CI does:** `NODE_OPTIONS=--max-old-space-size=12288 pnpm exec tsc --build apps/api/tsconfig.tests.json`, `pnpm --filter @breeze/shared typecheck`, `cd apps/web && pnpm exec astro check`.
- **Settings rule 9:** neither wave adds a setting. The PR template checkbox is answered "no setting added": the bound is a payload limit and the W2 column is a picker record with no effect on authority and no level, resolver or UI home of its own.
- **Public repo:** no infrastructure names, no customer names, no per-tool gap tables in PR bodies or comments. When a test prints a list of tools, the PR body gives the count, not the list.

## Wave map and parallelism

| Wave | Ships | Migration | Depends on | Model tier |
|---|---|---|---|---|
| W1 | Bound to 1,024 entries and 128 characters per entry; set-based partner/organization merge; selectable-entry contract test through the real validators; single-operation pin; "added later is not granted" pin over all four partner/organization combinations; whole-catalog runtime exposure pin (registration, gateway tool limit, context-fit measurement, flows); high-impact header confirmation in the picker; picker counter removed; cap fixtures rebuilt; Recipe Card fallback reads the constant; docs and release note | No | nothing | opus |
| W2 | `tool_capabilities_chosen` column, API read/write, list `ungrantedOperationCount` batched per real `(partner, kind)`, picker review row "N ungranted operations to review" with explicit ceiling states, agents-list badge, no-effect-on-authority tests through the real write, admission, dispatch and release paths, explicit export classification test, docs | Yes (one `ADD COLUMN`) | W1 merged; owner decision 1 answered | opus |

**Why the confirmation is in W1.** W1 is the first release in which the picker can save a whole-catalog grant operation by operation. Today a header click commits at once, and the act-mode acknowledgement in `AiAgentForm.tsx:93-98` only fires on a transition into act mode, so widening an agent that is already acting gets no second look. Organizations without an override inherit the partner baseline (`effectivePolicy.ts:253`). A grant saved before W2 ships would never be reviewed by W2's confirmation. So the confirmation ships with the bound (decided 2026-12-04; was owner decision 2). It is a picker safeguard: the API and the Recipe Library write the allowlist through their own paths and do not ask.

**Why W1 and W2 do not run in parallel.** Both edit `packages/shared/src/validators/aiAgents.ts`, `CapabilityPicker.tsx`, `CapabilityPicker.test.tsx` and the 8 `settings.json` files. Start W2 from `main` after W1 merges. Never stack W2 on W1's branch: a PR whose base is not `main` runs no CI (`docs/agents/tenancy-rls.md`, cascade section, last paragraph).

**Why W1 stays one wave.** It is larger than before, but the parts belong in one release: the bound must not ship without the confirmation (above), and the merge, size and exposure bounds are what make a 1,024-entry list safe to accept. The pins alone could land first as their own PR; that would add a release-ordering dependency and buy nothing a reviewer needs.

**Branch names.** `branch_pattern` follows the multi-wave feature convention in `CLAUDE.md` ("Feature Lifecycle Tracking": `feature/<parent#>-<slug>/wave-<subissue#>`), which the `feature-lifecycle` tooling expects. `AGENTS.md`'s `feat/<issue>-<slug>` list covers single-issue work. The spec and plan branch (`spec/13181-agent-tool-grants`) is unchanged.

## Decisions made while planning (reversible; say so in the PR if you change one)

1. **(W1) `MAX_AGENT_FLOW_TOOLS` moves to `apps/api/src/services/flows/toolNames.ts`** (a leaf module with no imports) and is exported; `agentFlowTools.ts` imports it. It is the **runtime exposure** limit: at most 20 allowlisted `flow__` names are resolved for one run (`agentFlowTools.ts:68`). T1.5 reads it without importing `agentFlowTools.ts`, which pulls in `db`.
2. **(W1) The picker's flow-entry limit becomes a shared constant, `AGENT_PICKER_FLOW_ENTRIES_MAX = 100`,** in `packages/shared/src/validators/aiAgents.ts`. Today `useAgentToolCatalog.ts:70` fetches up to 100 enabled flows with a literal `limit: 100`; it reads the constant instead. This is the **selectable-entry** limit, and the bound test (T1.2) uses it, not the runtime 20: the picker can write up to 100 flow entries even though a run exposes at most 20.
3. **(W1) Per-entry length bound `AI_AGENT_TOOL_REF_MAX_LENGTH = 128`** on every `toolAllowlist` entry (create, update and preview schemas). Today `TOOL_REF` (`validators/aiAgents.ts:16`) has no length limit, so the only bound on bytes is the 1 MiB request body limit (`apps/api/src/middleware/bodyLimit.ts:307`). The longest flow tool name is 54 characters (`flow__` plus a 48-character slug, `toolNames.ts`); T1.2 asserts every catalog key fits. The existing `analysisProposedActionSchema` bounds a tool name at 80 (`validators/aiAgents.ts:458`), so a length bound on tool references is not new.
4. **(W1) `intersectToolRefs` builds a `Set` of each side once and probes it,** instead of `Array.includes` per entry (`toolAllowlist.ts:55-68`). With 1,024 entries on each side the current code makes up to about 4 × 1,024 × 1,024 string comparisons per merge, about 11.7 times the 300-entry worst case, and the merge runs at admission, release, act revalidation, policy decide and preview. The change is local and keeps the output (entries and order) identical. `isToolAllowlisted`'s signature does not change.
5. **(W1) Context fit.** If T1.5's whole-catalog `full` prefix measures more than 10% above `PROFILE_PREFIX_TOKENS.ai_agents.full` (79,071, `apps/api/src/services/aiModels/toolProfiles.ts:201`), the whole-catalog agent surface joins `PREFIX_SURFACE_SOURCES.ai_agents` (`apps/api/src/services/llm/toolCapture/advertisedPrefix.ts:49`) and the three `ai_agents` pins are re-measured. The pins are already defined as the largest variant per surface. Consequence to state in the PR body and release note: `auto` then assumes the larger prefix for every agent, so some context windows that resolved to `full` resolve to `standard`.
6. **(W2) The picker's selection helpers move to shared.** `entriesToSelection`, `selectionToEntries`, `capabilityState`, `isWithinCeiling` and the `UnrecognisedReason` type move from `apps/web/src/components/settings/aiAgents/capabilityModel.ts` to a new `packages/shared/src/utils/agentToolGrants.ts`, re-exported unchanged from `capabilityModel.ts` (precedent: `outcomeFor`, `capabilityModel.ts:9-16`). W2's API list route and the web picker then compute "chosen" and "ungranted" with one implementation.
7. **(W2) Flow tools (`flow__<slug>`) are outside the chosen and ungranted rules.** The API catalog never lists flows (`agentToolCatalog.ts:691-701`); the web adds an organization's enabled manual flows on top. Counting them would make the drawer and the list badge disagree, and a newly enabled flow is not catalog growth. The header checkbox and its "x of y" count still include flows, as today.
8. **(W2) The list badge is computed by the API**, as `ungrantedOperationCount` on each `GET /ai/agents` row. It is batched by each organization row's **own** partner, never by the caller's `auth.partnerId`: a system caller has no partner of its own, and `GET /ai/agents/ceiling` already resolves the selected organization's partner for that reason (`routes/aiAgents.ts:690-698`).
9. **(W2) Unknown capability ids** are refused by the service with a new `UnknownToolCapabilityError` (`code: 'unknown_tool_capability'`), mapped to `400 { error, code, unknown: string[] }`. Stored ids are de-duplicated and sorted.
10. **(both) Pre-existing, not fixed here:** the picker labels a Tier-1 flow read-only and so never offers it as a selectable mutating entry (`useAgentToolCatalog.ts:81,87`, `capabilityModel.ts` `mutating`), while the runtime exposes only Tier-1 flows and refuses higher tiers (`agentFlowTools.ts:75,114-116`). This plan does not change it; it needs its own issue.

## Owner decision for W2 (decided 2026-12-04: option (b))

The plan was approved on 2026-12-04 with the recommended option. **W2 implements (b):** the choice stands until the operator acts on that capability, and the review row has a **Stop tracking** button. The options are kept below for the record; where a W2 task says "option (a)" / "option (b)", build (b).

1. **What an unrelated save does to a pending review row.** The review row says "N ungranted operations to review" for a capability the operator chose in full. The copy is factual on purpose: the row cannot tell how the gap arose. It may be catalog growth, a wider partner ceiling, an allowlist-only PATCH from an older client or the API (the update schema makes every field optional, `validators/aiAgents.ts:361-375`), the drawer's plain-text fallback editor when the catalog fails to load (`WhatItDoesStep.tsx:159-166`), or a client that sends a chosen id with a narrower grant. The question is only when the row goes away.
   - (a) **The save is the review.** On every save the chosen list is recomputed as "header is all" (spec §5.4 as first written). A save for any reason, say an instructions edit, drops a capability with ungranted operations from the record, and its row and badge disappear even if the operator never opened it (it may be collapsed under "More capabilities").
   - (b) **The choice stands until the operator acts on that capability.** The chosen list changes only when the operator, in the picker, unticks an operation or the header of that capability (removes it), makes it "all" (adds it), or presses **Stop tracking** on its review row (removes it without granting anything). An unrelated save sends the list unchanged.
   - The code difference is the value the forms send (Task W2.6) plus the Stop tracking button and one locale key. **Decided: (b).** the badge exists to be acted on, (a) clears it as a side effect of unrelated edits, and with factual copy a row that persists is never wrong. Task W2.6 and T2.12 are written for both; the worker implements the one chosen.

---

## W1 — the bound and its safeguards

**Goal.** Raise `AI_AGENT_TOOL_ALLOWLIST_MAX` from 300 to 1,024 and bound each entry at 128 characters, as payload bounds. Make the partner/organization merge linear. Add the CI contract tests that keep the bound above everything the picker can select, pin the single-operation bare-name shape, prove over all four partner/organization combinations that an operation the agent was not given is denied by the allowlist and nothing else, and pin what a whole-catalog `full` run registers and whether it fits. Ask for confirmation before a high-impact capability header grants. Remove the picker's "N of 300" counter and rebuild the tests that depended on 300.

**Model tier:** opus. The wave widens what can be granted to an agent, and its main deliverable is tests against the permission gate and the run's tool registration; a vacuous pin is the risk.

**Migration:** none.

**Depends on:** nothing.

### Bounds this wave sets (spec §5.2)

Three separate bounds. A reviewer should be able to check each one.

- **Entries:** at most 1,024 per stored row (validator). The effective list in a run snapshot can be longer than either row: every entry of `intersectToolRefs`'s result comes from one of the two rows, and bare names on opposite sides keep the scoped entries of both (partner `[a, b:1, b:2]`, organization `[b, a:1, a:2]` gives four entries). So the effective list holds at most 2,048 entries.
- **Bytes:** at most 128 characters per entry, so at most about 132 KiB of JSON per stored list and about 264 KiB per effective list in `ai_agent_runs.policy_snapshot`. A maximal create body (1,024 entries of 128 characters plus every other field at its maximum) stays well under the 1 MiB body limit, so a request with a valid count can no longer answer 413.
- **Merge cost:** with planning decision 4, linear in the two list lengths. The measurement step below checks it, together with the preview's per-operation ceiling check (`agentPreview.ts:116-124`) and `fullRunToolExposure` (`runLoop.ts:2358`), which scan the list with `includes`.

### Files

- `packages/shared/src/validators/aiAgents.ts` — `:16-24`: the 1,024 constant and its docstring; new `AI_AGENT_TOOL_REF_MAX_LENGTH = 128` and `AGENT_PICKER_FLOW_ENTRIES_MAX = 100` (decisions 2, 3); a `toolAllowlistEntry = z.string().max(AI_AGENT_TOOL_REF_MAX_LENGTH).regex(TOOL_REF)` used at `:309` and `:368` (preview inherits it, `:395`). Leave `supervisedActionKeys` (`:285`) alone.
- `packages/shared/src/validators/aiAgents.test.ts` — `:180-188`.
- `apps/api/src/services/aiAgents/toolAllowlist.ts` — `intersectToolRefs` set-based (decision 4).
- `apps/api/src/services/aiAgents/toolAllowlist.test.ts` — equivalence test (T1.6).
- `apps/api/src/services/flows/toolNames.ts` — `export const MAX_AGENT_FLOW_TOOLS = 20;` with a one-line docstring (runtime exposure limit per run, `agentFlowTools.ts:68`).
- `apps/api/src/services/flows/agentFlowTools.ts` — `:36` delete the local constant, import it from `./toolNames` (already imported from there, `:33`).
- `apps/api/src/services/aiAgents/agentToolGrants.contract.test.ts` — new (T1.2, T1.3, T1.4).
- `apps/api/src/services/aiAgents/runLoop.wholeCatalogExposure.contract.test.ts` — new, no `vi.mock` (T1.5). Pattern: `runLoop.fullExposure.contract.test.ts`.
- `apps/api/src/services/llm/toolCapture/surfaces.ts` — export a factory for an agent capture surface with a given allowlist (today `agentSurface`, `:84`, is module-private), so T1.5 can build the whole-catalog surface. Do not add it to `CAPTURE_SURFACES` unless decision 5 triggers.
- `apps/web/src/components/settings/aiAgents/useAgentToolCatalog.ts` — `:70` `limit: AGENT_PICKER_FLOW_ENTRIES_MAX`.
- `apps/web/src/components/settings/aiAgents/CapabilityPicker.tsx` — delete the counter paragraph (`:515-520`, `data-testid="capability-picker-allowlist-count"`); the high-impact confirmation in `toggleCapability` (`:222-232`, Task W1.6). Keep the refusal in `commit` (`:133-156`) and `refusalNotice` (`:312-325`); they read the constant and now guard only the payload bound.
- `apps/web/src/components/settings/aiAgents/CapabilityPicker.test.tsx` — the cap block (`:310-470`) and new confirmation tests.
- `apps/web/src/components/settings/aiAgents/allowlistCap.fixtures.ts` — rebuilt from the constant.
- `apps/web/src/components/settings/AiAgentForm.test.tsx` — the cap block (`:811-850`).
- `apps/web/src/components/settings/aiAgents/AgentCreateFlow.test.tsx` — the 301-entry case (`:765-795`).
- `apps/web/src/components/settings/aiAgents/agentErrors.test.ts` — the cap block (`:60-110`).
- `apps/web/src/components/settings/AiAgentsPage.test.tsx` — the Escape case for the confirmation inside the real drawer.
- `apps/web/src/components/aiOperator/RecipeCard.tsx` — `:137` `?? 300` becomes `?? AI_AGENT_TOOL_ALLOWLIST_MAX` (import from `@breeze/shared`).
- `apps/web/src/components/aiOperator/RecipeCard.test.tsx`.
- `apps/web/src/locales/{en,de-DE,es-419,fr-CA,fr-FR,it-IT,pt-BR,tr-TR}/settings.json` — delete `aiAgentsPage.catalog.allowlistCount` (en `:5171`) once `rg -n "allowlistCount" apps/web/src` shows no other reader; add the confirmation keys (Task W1.7). Keep `allowlistCapRefused_*` and `aiAgentsPage.errors.toolAllowlistTooLong`; they interpolate `{{max}}`.
- `apps/docs/src/content/docs/features/ai-agents.mdx` — the existing **Choosing what an agent can do** section (`:198`): two sentences (Task W1.8).
- `docs/release-notes/next-release-draft.md` — bullets below.

Untouched on purpose: `apps/web/src/components/settings/aiAgents/agentErrors.ts:77-97` and `apps/web/src/lib/api/aiOperatorWorkflows.ts:203-210` already read the constant. An over-long entry is an entry-level issue (`toolAllowlist.<i>`), which `toolAllowlistCapIssues` already leaves to the generic mapping (`agentErrors.test.ts`, "leaves an entry-level failure").

### Tests first (red before green)

Write each test, run it, and see it fail for the stated reason before changing the code it covers.

- [ ] **T1.1 Shared bounds.** `packages/shared/src/validators/aiAgents.test.ts:180`: the constants are 1,024, 128 and 100. `aiAgentPolicyFieldsSchema`, `createAiAgentSchema` (with a valid `kind`/`name`), `updateAiAgentSchema` and `previewAiAgentSchema` (`:395`, not covered today) each accept exactly 1,024 entries and refuse 1,025 with an issue whose path is exactly `['toolAllowlist']`; each accepts a 128-character entry and refuses a 129-character one with an issue whose path is exactly `['toolAllowlist', <index>]`. Red: the constant is 300 and there is no length limit.

- [ ] **T1.2 The bound holds everything the picker can select.** New `agentToolGrants.contract.test.ts`, test "every catalog operation plus the picker's flow entries fits the allowlist bound with 25% headroom, through the real validators":
  - `catalogKeys` = the mutating operation keys of `buildAgentToolCatalog()` in catalog order (`tools[].operations` with `!op.readOnly`), which is exactly what the picker writes when every capability is ticked (`selectionToEntries`, `capabilityModel.ts:78-81`). Assert it is non-empty and has no duplicates.
  - `flowEntries` = `AGENT_PICKER_FLOW_ENTRIES_MAX` synthetic flow names that pass `isFlowToolName`, each at the maximum length (`flow__` plus a 48-character slug).
  - `whole = [...catalogKeys, ...flowEntries]`. Assert `Math.ceil(whole.length * 1.25) <= AI_AGENT_TOOL_ALLOWLIST_MAX`; the failure message prints both counts and the fix ("raise AI_AGENT_TOOL_ALLOWLIST_MAX in packages/shared/src/validators/aiAgents.ts in this PR").
  - Parse `whole` through `createAiAgentSchema` (kind `triage`, a name, mode `shadow`), `updateAiAgentSchema` and `previewAiAgentSchema`: each succeeds and returns `toolAllowlist` equal to `whole`. Control: `whole` padded with valid filler to `MAX + 1` is refused by each with an issue at exactly `['toolAllowlist']`.
  - Every catalog key's length is at most `AI_AGENT_TOOL_REF_MAX_LENGTH`; print the longest.
  - A maximal create body (1,024 entries of 128 characters, every other array and string field at its schema maximum) serializes to less than 1 MiB.
  - Red: written while the constant is still 300, the headroom assertion fails (about 429 catalog keys plus 100 flow entries is 529 before headroom). Put the measured counts in the PR body.

- [ ] **T1.3 Single-operation bare-name pin.** Same file. A helper `singleOperationMutatingTools(catalog)` returns, sorted, the names of tools whose mutating operations are exactly one operation with `action === null` (the key is then the bare tool name; see `agentToolCatalog.contract.test.ts:162-168`). Three tests:
  - Helper on a synthetic `AgentToolCatalogDto`: a tool with one null-action mutating operation is listed; a tool with two mutating actions, a tool with one named mutating action and one read-only action (shaped like `disk_cleanup`: `preview` read-only, `execute` mutating), and a read-only null-action tool are not. Red: the helper does not exist.
  - Contract: `singleOperationMutatingTools(buildAgentToolCatalog())` equals a frozen `SINGLE_OPERATION_MUTATING_TOOLS` array. Fill it from a first run (start empty: red, and the failure prints the list). The failure message states the rule from spec §5.5: a tool in this list is stored as a bare name, and a bare name admits every action, so giving it an action discriminator widens every agent that holds it, including runs already admitted (their policy snapshot keeps the bare name, `runService.ts:2268`, and dispatch reads the snapshot, `runLoop.ts:3690`) and grants written later by clients that still write the bare name. The remedy is to ship the new shape under a new tool name. Anything else needs its own reviewed plan covering admitted runs and older clients; rewriting stored rows alone is not enough. Adding a new single-operation tool also fails the test; adding the name to the array is the deliberate acknowledgement.
  - Control: take the real catalog, turn one listed tool into a tool with two named mutating actions, and assert the comparison against the frozen array fails (the mutated tool is missing from the helper's output).

- [ ] **T1.4 An operation the agent was not given is denied by the allowlist, in every partner/organization combination.** Same file. This is the end-to-end pin spec §3.6 found missing. It simulates "the agent was saved before operation X existed" with real catalog operations, so every check before the allowlist runs for real.
  - **Operations:** every mutating operation X of `buildAgentToolCatalog()`, including tools with a single named mutation. `C` is X's capability; `L` is every mutating key of `C` except X, in catalog order.
  - **Fixture:** `enabled: true`, `mode: 'shadow'`, no protected resources. Build the effective policy the way a run gets it, `mergeAgentPolicies(normalizeAgentPolicy(partnerRow(P)), orgRow ? normalizeAgentPolicy(orgRow(O)) : null)`, and turn it into an `AgentGuardrailPolicy` the way `runLoop.ts:2717-2724` does (`deviceId: 'dev-1'`, `deviceSiteId: 'site-a'`). Stub `BREEZE_AI_AGENTS_ENABLED=true` as `aiGuardrails.agentPrincipal.contract.test.ts:50` does; copy its `policyWith` fixture shape (`:31-47`). Call `checkAgentGuardrails(tool, { deviceId: 'dev-1', [TOOL_ACTION_INPUT_KEYS[tool] ?? 'action']: X.action }, policy)` (omit the action key when `X.action` is null).
  - **Expected outcomes, compared exactly on `disposition` and `reason`:**
    - `DENY(X)` = `{ disposition: 'deny', reason: 'Tool "<tool>[:<action>]" is not in the agent\'s allowlist' }`, built with the same template as `aiGuardrails.ts:4085`.
    - `GRANTED(X)` = `{ disposition: 'propose', reason: 'Tool "<tool>" mutates; shadow mode records a proposal instead of executing' }` (`:4137-4144`), except for a tool in `TIER1_NON_READONLY_TOOLS` (`aiGuardrails.ts:373`, the `workspace_*` tools), where it is `{ disposition: 'allow' }` (`:4096-4098`).
  - **Six cases per X:**

    | Case | Partner row | Organization row | Expected |
    |---|---|---|---|
    | partner baseline only, not granted | `L` | none | `DENY(X)` |
    | partner baseline only, granted | `L ∪ {X}` | none | `GRANTED(X)` |
    | neither | `L` | `L` | `DENY(X)` |
    | partner only | `L ∪ {X}` | `L` | `DENY(X)` |
    | organization only | `L` | `L ∪ {X}` | `DENY(X)` |
    | both | `L ∪ {X}` | `L ∪ {X}` | `GRANTED(X)` |

  - **Denied before the allowlist:** if a case expected to be `GRANTED(X)` instead denies with a different reason (an input the fixture cannot carry, a ticket-only path), X goes into a frozen `GATED_BEFORE_ALLOWLIST` map of key to reason. Assert the computed map equals the frozen map exactly, so a new entry fails. Those keys are outside the coverage this test claims; the PR body states their count. Assert the covered set is non-empty.
  - **Named single mutation:** a separate `it` for `disk_cleanup:execute` (a read-only `preview` and one named mutation, `aiToolSchemas.ts:1819-1821`): assert it is not in `GATED_BEFORE_ALLOWLIST` and all six cases hold.
  - **Bare entries (documents spec decision 6, #13198):** for a multi-action tool, partner `L ∪ {bare tool}` with no organization row gives `GRANTED(X)`; partner `{bare tool}` with organization `L` gives `DENY(X)` (the intersection keeps only the organization's scoped entries).
  - **Red:** run it once with case 1 built from `L ∪ {X}` and watch every operation fail; restore it. Say so in the PR body.

- [ ] **T1.5 Whole-catalog runtime exposure.** New `runLoop.wholeCatalogExposure.contract.test.ts`, no `vi.mock`. `ALL = catalogKeys` from T1.2. Copy fixtures from `runToolProfile.test.ts:1-30`.
  - **Registration, exact set.** `declaredFullRunToolExposure(ALL)` (`runLoop.ts:2389`) equals, as a sorted set, `declaredFullRunToolExposure([])` plus every catalog tool name that `listChatSurfaceToolNames()` declares. Assert it is a strict superset of `declaredFullRunToolExposure([])` (granting must change something), and that the real `createBreezeMcpServer` accepts it as `onlyTools` (pattern: `runLoop.fullExposure.contract.test.ts:29-35`).
  - **Gateway tool limit.** `registered = declaredFullRunToolExposure(ALL).length + MAX_AGENT_FLOW_TOOLS + outcomeToolsForRun({ profile: 'full' }).length`; assert `registered <= GATEWAY_MAX_TOOLS` (`apps/api/src/services/aiModels/gateway/limits.ts:10`, 512) and print it. Then build the advertised request for a whole-catalog `full` agent surface (the `surfaces.ts` factory with `ALL`) with `MAX_AGENT_FLOW_TOOLS` synthetic flow tools from the real `buildFlowSdkTools` added to its tools, and pass it through `translateMessagesRequest` (`apps/api/src/services/aiModels/gateway/openai/translateRequest.ts`): it must not throw. Control: the same request padded to `GATEWAY_MAX_TOOLS + 1` tools throws `/Too many tools/` (`translateRequest.ts:119`).
  - **Profiles, triage `full` run with the whole-catalog grant and 20 flow names** in `exposedNames` and `flowToolNames`, through `applyRunToolProfile` (`apps/api/src/services/aiAgents/runToolProfile.ts:39`):
    - `toolProfile: 'full'`: identity. `exposure.names` is `null`, `exposedNames` equals the input exactly, `onlyTools` is the input set.
    - `toolProfile: 'standard'` and `'minimal'`: the registry names in `exposedNames` equal exactly `CURATED_PROFILES.ai_agents[profile]` (`toolProfiles.ts:151`) intersected with the input's bare names, as `mcp__breeze__<name>`, and that set is non-empty. The flow names kept equal a frozen expectation written as a literal after the first run, with a comment saying why (the profile's `scripts` domain rule).
    - `toolProfile: 'auto'` with `effectiveWindow: 2_000` (below every `ai_agents` pin): throws `AgentRunBlockedError` with `errorCode: 'tool_profile_underpowered'` and `outcome.contextWindow: 2000`.
    - `toolProfile: 'auto'` with `effectiveWindow` comfortably above the `ai_agents.full` pin: identity.
  - **Context fit.** `measured = advertisedPrefixTokens(advertisedRequest(wholeCatalogSurface, 'full'))` (`advertisedPrefix.ts:178`), counted with the 20 flow tools. Assert `measured <= PROFILE_PREFIX_TOKENS.ai_agents.full * 1.10`; print `measured` and the pin. If it fails, apply planning decision 5 in this PR (the surface joins `PREFIX_SURFACE_SOURCES.ai_agents`, re-pin, and `toolProfiles.prefix.contract.test.ts` must pass), then this assertion passes against the new pin. Put both numbers in the PR body. The spec's 307 exposed names (Codex run) is not re-used; this test measures.
  - Red: the new file fails to import the `surfaces.ts` factory until it is exported.

- [ ] **T1.6 The set-based merge is the same function.** `toolAllowlist.test.ts`: keep every existing case unchanged. Add a property test: for 500 seeded random pairs of lists drawn from a small vocabulary of bare and scoped entries (so matches, bare/scoped crossings and duplicates are common), the new `intersectToolRefs` returns exactly what a copy of the current implementation, kept in the test file as `referenceIntersect`, returns, order included. Control: a deliberately wrong reference (one that drops the `keep(b, a)` pass) fails on the seeded data.

- [ ] **T1.7 Picker: counter gone, refusal at the bound.** `CapabilityPicker.test.tsx`:
  - Rebuild `allowlistCap.fixtures.ts` from the constant: five capabilities (`cap_a` … `cap_e`) of `AI_AGENT_TOOL_ALLOWLIST_MAX / 4` mutating operations each (assert the division is an integer), plus the read-only operation per tool it has today. Four capabilities reach exactly the bound; the fifth passes it.
  - `queryByTestId('capability-picker-allowlist-count')` is null (red: it renders today). Delete the test "keeps the counter right after capability and single-operation toggles" and every other `count()` assertion; replace each with an assertion on the last `onChange` argument's length.
  - Ticking `cap_a` … `cap_d`: `onChange` is called 4 times, the last argument has exactly `MAX` entries, and no refusal shows. Ticking `cap_e` next: `onChange` is not called again, its header stays unchecked, and the refusal reads exactly the en `allowlistCapRefused_other` text with `count = MAX / 4`, `left = 0`, `max = MAX`.
  - Keep, with counts rebuilt from the constant: a single operation at the bound is refused and the refusal clears once the selection shrinks; the "room actually left" case (three capabilities plus half of the fourth); every shrink goes through; Recommended; unrecognised entries are preserved on an unrelated change and removed only by Remove.

- [ ] **T1.8 Form and guided create at the bound.** `AiAgentForm.test.tsx`: ticking all five capabilities shows the refusal, sends nothing while ticking, and the save carries exactly `MAX` entries. The server-refusal case uses `MAX + 1` entries (four full capabilities plus `cap_e`'s first operation; today's three-plus-one becomes 769, which is under the new bound), a mocked 400 whose zod text is built from `MAX`, and expects the `toolAllowlistTooLong` sentence with `max = MAX`, `selected = MAX + 1`. `AgentCreateFlow.test.tsx` (`:765-795`): the fallback textarea submits `MAX + 1` lines; same expectations. Red: the fixtures produce 300-based numbers.

- [ ] **T1.9 Error mapping at the bound.** `agentErrors.test.ts`: every `412` becomes `MAX + 1`, the "in-cap count alone" case uses exactly `MAX`, and the zod text is built from `MAX`. The production rule (`agentErrors.ts:92`, no mapping at or below the constant) is unchanged; the test now proves it at the real boundary. Red: with the constant at 1,024 and the old numbers, the `412` cases return `null`.

- [ ] **T1.10 Recipe Card fallback.** `RecipeCard.test.tsx`: an `AGENT_TOOL_ALLOWLIST_FULL` 422 body without `limit` renders the `allowlistFull` text with the constant. Red: it renders 300.

- [ ] **T1.11 High-impact header confirmation** (Task W1.6). `CapabilityPicker.test.tsx`, with a fixture capability whose `tone` is `'high'` (read `tone` from the catalog; never a hard-coded capability list):
  - Ticking its header from "none" opens `ConfirmDialog` (`data-testid="capability-high-impact-confirm"`) and does not call `onChange`. The dialog names the capability and the exact number of operations this click would add.
  - Cancel: `onChange` not called, header unchanged. Confirm: `onChange` called once with exactly the entries an unconfirmed tick produces today (compute them with the same fixture and a standard-tone twin).
  - From "some" to "all" asks, and the count is only the operations not yet held.
  - **Under a search** that leaves one operation of the high capability visible: the dialog's count is 1, and Confirm adds exactly that operation (the header acts on visible operations, as the existing "restart" test pins).
  - A click that the payload bound would refuse shows the refusal and no dialog.
  - Unticking a high header, ticking a standard header, ticking single operations and Recommended do not ask.
  - **Escape, in the real drawer:** `AiAgentsPage.test.tsx`, open an agent's edit drawer, tick a high header, press Escape: the dialog closes and the drawer stays open (the drawer owns Escape, `AiAgentsPage.tsx:74`); a second Escape closes the drawer.
  - Red: no dialog.

### Steps

- [ ] **W1.1** Write T1.1–T1.11 and see each fail as described.
- [ ] **W1.2** Shared: the three constants, the per-entry schema, the docstring (a payload bound that stops a hand-written client storing an unbounded list, not a policy; `agentToolGrants.contract.test.ts` keeps it above the picker's selectable entries with 25% headroom; the picker refuses growth past it and `agentErrors.ts` maps the 400).
- [ ] **W1.3** Move `MAX_AGENT_FLOW_TOOLS` to `toolNames.ts`; `agentFlowTools.ts` imports it. Run `apps/api/src/services/flows/agentFlowTools.test.ts` unchanged. `useAgentToolCatalog.ts` reads `AGENT_PICKER_FLOW_ENTRIES_MAX`.
- [ ] **W1.4** `intersectToolRefs`: build `Set`s once; keep the two passes and their order.
- [ ] **W1.5** Export the agent capture surface factory from `surfaces.ts`; if T1.5's context-fit assertion fails, apply planning decision 5.
- [ ] **W1.6 High-impact confirmation.** In `toggleCapability` (`CapabilityPicker.tsx:222-232`): compute `next` as today. If the click ticks (state is not "all"), the capability's `tone` is `'high'`, and the commit would not be refused by the payload bound, hold `next` in state and open `ConfirmDialog` (`variant="warning"`); Confirm runs `commit(next, capabilityId)`, Cancel drops it. The message counts `next.size - selected.size`. Nothing else in the toggle changes.
- [ ] **W1.7 Locales.** Remove `aiAgentsPage.catalog.allowlistCount` from all 8 locales. Add to all 8 (plural forms as each locale's `allowlistCapRefused_*`). Proposed English; the worker may tighten wording, keeping the meaning:
  - `aiAgentsPage.catalog.highImpactConfirm.title`: "Grant {{capability}} operations?"
  - `aiAgentsPage.catalog.highImpactConfirm.message_one`: "{{capability}} is a high-impact capability. This adds {{count}} operation this agent can use."
  - `aiAgentsPage.catalog.highImpactConfirm.message_other`: "{{capability}} is a high-impact capability. This adds {{count}} operations this agent can use."
  - `aiAgentsPage.catalog.highImpactConfirm.confirm`: "Grant"
- [ ] **W1.8 Docs.** In the existing **Choosing what an agent can do** section of `apps/docs/src/content/docs/features/ai-agents.mdx` (`:198`), add: ticking the header of a high-impact capability asks for confirmation in the picker (the API does not ask); an agent's allowlist holds up to 1,024 entries of up to 128 characters, enough for every operation in the catalog. Do not add a new subsection.
- [ ] **W1.9 Measurement (spec §9).** Record the numbers and the machine in the PR body; if no local stack is available, say so and do not invent numbers.
  - Unit timing, median of 20 runs after 5 warm-ups, on: `intersectToolRefs` with 1,024 × 1,024 entries of 128 characters, equal length, sharing a 120-character prefix, no matches (worst case for string comparison); the same with every entry matching; and an asymmetric pair (partner: bare names for half the catalog tools and scoped keys for the other half; organization: the opposite), whose result is longer than either row. Also `buildAgentPreview` with a 1,024-entry draft against a 1,024-entry ceiling, and `fullRunToolExposure` with a 2,048-entry effective list. **Pass:** each at most 10 ms. Report the `intersectToolRefs` worst case before and after W1.4. If preview or exposure fails, build a `Set` at that call site (same matching rule) and report again.
  - Storage, on a local stack (`pnpm wt-stack up` or `pnpm test-stack up`; tear it down after): save a partner triage agent with every catalog key, trigger one run, and record `SELECT pg_column_size(tool_allowlist) FROM ai_agents WHERE id = '<agent id>';` and `SELECT pg_column_size(policy_snapshot) FROM ai_agent_runs WHERE id = '<run id returned by the run-now call>';` (`ai_agent_runs` has no `created_at`). Repeat with an organization override built as the asymmetric pair above, and record the organization row and the run snapshot.
- [ ] **W1.10** Recipe Card fallback reads the constant. Release-note bullets in `docs/release-notes/next-release-draft.md`, at the end of their sections (a merge-queue conflict hot spot: rebase just before enqueueing).

### Commands

```bash
cd packages/shared && npx vitest run src/validators/aiAgents.test.ts
cd apps/api && npx vitest run src/services/aiAgents/agentToolGrants.contract.test.ts src/services/aiAgents/runLoop.wholeCatalogExposure.contract.test.ts src/services/aiAgents/runLoop.fullExposure.contract.test.ts src/services/aiAgents/toolAllowlist.test.ts src/services/aiAgents/agentToolCatalog.contract.test.ts src/services/aiAgents/runToolProfile.test.ts src/services/aiModels/toolProfiles.prefix.contract.test.ts src/services/llm/toolCapture/surfaces.test.ts src/services/flows/agentFlowTools.test.ts
cd apps/web && npx vitest run src/components/settings/aiAgents/CapabilityPicker.test.tsx src/components/settings/AiAgentForm.test.tsx src/components/settings/aiAgents/AgentCreateFlow.test.tsx src/components/settings/AiAgentsPage.test.tsx src/components/settings/aiAgents/agentErrors.test.ts src/components/aiOperator/RecipeCard.test.tsx src/lib/api/aiOperatorWorkflows.test.ts src/lib/i18n/keyUsage.test.ts
# before the PR: the whole API unit suite (registry contract tests fail only there), web suite, typechecks
cd apps/api && npx vitest run
cd apps/web && npx vitest run
```

### CI notes

- No migration, no tenancy change: the Integration Tests shards are not expected to change, but they still run and block.
- `agentToolGrants.contract.test.ts` runs in Test API. From now on, an AI tool wave that pushes the catalog past `1024 / 1.25 − 100` (about 719) mutating operations goes red here, in that wave's PR. `runLoop.wholeCatalogExposure.contract.test.ts` goes red when a whole-catalog run would pass the gateway's tool limit or outgrow the `auto` prefix pin.

### Rollback (W1)

- Reverting the web part alone (counter, confirmation) is safe.
- **Do not revert the shared validator** while any agent row holds more than 300 entries: the drawer resends the complete list on every save (`agentDraft.ts:334`), so the old validator would refuse every routine edit of that agent (`validators/aiAgents.ts:368`). Rows and admitted runs keep their grants either way. Check first: `SELECT count(*) FROM ai_agents WHERE jsonb_array_length(tool_allowlist) > 300;`.
- Reverting the per-entry length bound or the set-based merge alone is safe (looser validation; identical merge output).

### Release note (W1)

- **API clients: `toolAllowlist` count and length validation changes** on `POST /ai/agents`, `PATCH /ai/agents/:id` and `POST /ai/agents/preview`: up to 1,024 entries (was 300), and each entry at most 128 characters (there was no length limit). A request with 301 to 1,024 entries that used to answer `400` now succeeds; an entry longer than 128 characters now answers `400`. No catalog operation or flow name comes near 128 characters. Nothing else about the field changes.
- **What this widens.** The 300 cap already allowed a grant over the whole catalog through bare tool names (one entry per tool; a bare name admits every action of that tool, including actions added later). The Settings → AI Agents picker can now grant it operation by operation. A scoped `tool:action` grant, which is what the picker writes, never admits an operation added later. A bare tool name still does, and an exact entry stored before its operation existed (the API checks shape, not the catalog) matches that operation once it ships.
- **Settings → AI Agents:** the "N of 300 tool permissions selected" counter is gone. Ticking the header of a high-impact capability now asks for confirmation. This is a picker safeguard; the API and Recipe Library writes do not ask.

### Not in this wave

The `tool_capabilities_chosen` column, any API field, the review row and the badge (W2); rewriting bare entries (#13198); catalog checks on write (#13197); the flow tier mismatch (planning decision 10); audit rows recording allowlist contents (spec §7).

---

## W2 — the chosen-in-full record, the review row, the badge

**Goal.** Record which capabilities the operator chose in full (`ai_agents.tool_capabilities_chosen`), with no effect on authority. The picker shows "N ungranted operations to review" with a **Review** button on a chosen capability that has in-ceiling operations the agent does not hold; the agents list shows a badge on any agent with such operations.

**Model tier:** opus (migration, the agent write path, the export-policy registry, and the tests that prove the column has no effect on authority).

**Migration:** yes, one additive column.

**Depends on:** W1 merged to `main` (shared files overlap). The owner's answer to decision 1 above.

Read first: `apps/api/migrations/README.md` and `docs/agents/tenancy-rls.md` (the export-policy row and buckets, `:57`, `:71-80`).

### Data model and semantics

- **Column:** `ai_agents.tool_capabilities_chosen text[] NOT NULL DEFAULT '{}'`. Capability ids from `AGENT_CAPABILITIES` (`apps/api/src/services/aiAgents/agentToolCatalog.ts:35-57`), de-duplicated and sorted on write. Existing rows get `'{}'`, so no review row shows until a row is next saved through the picker. No backfill (spec §5.6).
- **Partner row** (`partner_id` set, `org_id` null): the capabilities the partner admin chose in full for the baseline, judged against the whole catalog (no ceiling).
- **Organization row:** the capabilities the organization admin chose in full within its ceiling, the partner baseline's current `toolAllowlist` (`loadPartnerBaselineCeiling`, `effectivePolicy.ts:482`). "Ungranted" for an organization row means an in-ceiling operation the organization row lacks, so an operation the partner has not added is never offered to organizations (spec §2).
- **Invariant: no effect on authority.** Two agents whose stored `toolAllowlist` and other policy fields are identical have the same stored allowlist, the same admitted run snapshot, the same dispatch decisions and the same release decisions, whatever their `tool_capabilities_chosen`. The resolvers read whole rows (`effectivePolicy.ts:563-578`, `wisp/unattendedEligibility.ts:402-407`), so the column is physically read on those paths; the invariant is about effect, and T2.7 tests it through the real paths. `normalizeAgentPolicy` copies named fields only, `mergeAgentPolicies` never sees the column, it is not added to `AiAgentPolicy` (doing so would also force an entry in `AiAgentPolicyProvenance`, `types/aiAgents.ts:737`), and `AI_AGENT_POLICY_SNAPSHOT_VERSION` stays 18. If you want the stronger property that authority paths never read the column at all, those whole-row selects need explicit projections; that is out of scope.
- **Writers of `ai_agents` rows that do not set the column, and must leave the default:** four-eyes promotion clones the effective policy into a new organization override (`supervisedKeyGrant.ts:265-294`, `cloneValuesFromEffective`): no organization operator made a picker choice, so the clone gets `[]`; pinned by T2.14. The research and troubleshoot provisioners; the designer setup, which parses `createAiAgentSchema` (`designerSetup.ts:149-157`) and so gets the schema default; the E2E seeds (`e2e-tests/seed-operator-agent.sql:20`, `e2e-tests/seed-operator-recipe-library.sql:29`), which insert bare grants directly and get the column default.
- **Readers of the allowlist that need no change:** the patch finalizer reads the admitted snapshot (`runFinalizers.ts:416`) and gates install proposals on `manage_patches:install` (`patchPlan.ts:374`); MCP `list_ai_agents` projects named identity fields only (`aiToolsAiAgentGovernance.ts:214-217`).
- **Rule (shared, used by the API list and the web picker):** over catalog tools that are not `flow__` names, a capability is **chosen-eligible** exactly when `capabilityState(capability, selected, catalog, ceiling)` with no search filter (`onlyKeys = null`) is `'all'`; **ungranted operations** of a chosen capability are its in-ceiling mutating operation keys that the entries do not hold, where "hold" means the entry is the key or the bare tool name (`isToolAllowlisted` semantics, as `entriesToSelection` already applies).

### Files

Shared:
- `packages/shared/src/utils/agentToolGrants.ts` — new: the four helpers moved from `capabilityModel.ts` (planning decision 6) plus `chosenCapabilities(entries, catalog, ceiling): string[]` and `ungrantedOperationsByCapability(chosen, entries, catalog, ceiling): Record<string, string[]>`. Export from `packages/shared/src/utils/index.ts` (next to `agentOutcome`, `:32`).
- `packages/shared/src/utils/agentToolGrants.test.ts` — new.
- `packages/shared/src/validators/aiAgents.ts` — `createAiAgentObjectSchema` (`:350-355`) gains `toolCapabilitiesChosen: z.array(z.string().regex(/^[a-z_]+$/)).max(64).default([])`; `updateAiAgentSchema` (`:361-375`) gains the same field `.optional()` with no default. On the create object, not `aiAgentPolicyFieldsSchema`: it is not a policy field. `previewAiAgentSchema` inherits it and ignores it.
- `packages/shared/src/validators/aiAgents.test.ts`.
- `packages/shared/src/types/aiAgents.ts` — `AiAgentDto` (`:1012`) gains `toolCapabilitiesChosen: string[]` (required: the column is NOT NULL) and `ungrantedOperationCount?: number | null` (list-only, documented like `lastRunAt`, `:1040-1054`; `null` = not computed).

API:
- `apps/api/migrations/<name>.sql` — new (naming below).
- `apps/api/src/db/aiAgentsToolCapabilitiesChosen.migration.test.ts` — new (pattern: `apps/api/src/db/aiAgentsPatchProfile.migration.test.ts`).
- `apps/api/src/db/schema/aiAgents.ts` — after `toolAllowlist` (`:60`): `toolCapabilitiesChosen: text('tool_capabilities_chosen').array().notNull().default(sql\`'{}'::text[]\`)` (precedent `schema/backupProviders.ts:182`), with a comment: a picker record with no effect on authority; never merged or snapshotted.
- `apps/api/src/services/tenantExportPolicyRegistry.ts:130` — add `"tool_capabilities_chosen"` to the `ai_agents` `excludedOpen` list (spec §6: same bucket as `tool_allowlist`).
- `apps/api/src/services/tenantExportPolicyRegistry.aiAgentsToolCapabilitiesChosen.test.ts` — new (T2.9).
- `apps/api/src/services/aiAgents/agentService.ts` — `UnknownToolCapabilityError` beside `InvalidSupervisedActionKeysError` (`:100`); validate ids against `AGENT_CAPABILITIES` in `createAgent` (`:668`) and `updateAgent` (`:779`) before anything is written; write the normalized list through `scalarPolicyColumns` (`:271-284`; add `toolCapabilitiesChosen` to `ScalarPolicyInput`, `:262-269`) so create writes it and update writes it only when present. It is never passed to `assertActPrerequisites` (`:894-900`) and never combined with `toolAllowlist`.
- `apps/api/src/services/aiAgents/researchAgentEdit.ts` — `pinResearchCreateInput` (`:52-63`) pins `toolCapabilitiesChosen: []`. PATCH already refuses the key (`ALLOWED_TOP`, `:25`); `troubleshootAgentEdit.ts:18-22` likewise. Add tests, not code, for those two.
- `apps/api/src/services/aiAgents/toolGrantReview.ts` — new: `loadUngrantedOperationCounts(rows)` returns `Map<agentId, number | null>`. Partner rows: no ceiling. Organization rows: one query mapping the rows' distinct `org_id`s to their `partner_id`, then one query for the live partner baselines (`livePartnerBaselineWhere` semantics) of those distinct partners, keyed by `(partnerId, kind)`. Two queries for the page however many rows or partners; never `auth.partnerId` (planning decision 8). No baseline for the row's `(partner, kind)` gives `null`. Catalog: `buildAgentToolCatalog()` (memoized). Count = the sum over the row's chosen capabilities of `ungrantedOperationsByCapability(...)`. Run it in the caller's DB context, as the list route's other loaders do. No `try/catch` around the reads (if you add one, wrap the query in `withDbTransaction` with the catch outside, per `CLAUDE.md`), and no `Promise.all` beside a transaction.
- `apps/api/src/routes/aiAgents.ts` — `mapRow` (`:193-227`) adds `toolCapabilitiesChosen`; the error mapper (`:262-300`) maps `UnknownToolCapabilityError` to `400 { error, code, unknown }`; the list route (`:489-551`) adds `ungrantedOperationCount` per row from `loadUngrantedOperationCounts(rows)`. (The neighbouring `hasPartnerBaseline` still keys on `auth.partnerId`, `:529,542`; that is pre-existing and not changed here.)
- Tests: `apps/api/src/services/aiAgents/agentService.test.ts`, `apps/api/src/routes/aiAgents.test.ts`, `apps/api/src/services/aiAgents/effectivePolicy.test.ts`, new `apps/api/src/services/aiAgents/toolGrantReview.test.ts`, new `apps/api/src/services/aiAgents/toolCapabilitiesChosenReaders.contract.test.ts`, new `apps/api/src/__tests__/integration/aiAgentToolCapabilitiesChosen.integration.test.ts`, `apps/api/src/__tests__/integration/aiAgents.routes.integration.test.ts`, `apps/api/src/__tests__/integration/aiAgentGraduation.integration.test.ts`.

Web:
- `apps/web/src/components/settings/aiAgents/capabilityModel.ts` — re-export the moved helpers; `summarise` stays.
- `apps/web/src/components/settings/aiAgents/CapabilityPicker.tsx` — props `chosenCapabilities: string[]`, `onChosenChange(next: string[])` and `ceilingState: AgentCeilingState` (`useAgentToolCatalog.ts:18`); the live chosen set (Task W2.6); the review row.
- `apps/web/src/components/settings/aiAgents/steps/WhatItDoesStep.tsx:146-152` — pass `draft.toolCapabilitiesChosen`, `patch({ toolCapabilitiesChosen })` and the ceiling state.
- `apps/web/src/components/settings/aiAgents/agentDraft.ts` — `Draft` gains `toolCapabilitiesChosen: string[]` (`draftFrom`, `:176`, from `agent?.toolCapabilitiesChosen ?? []`); `buildAgentSaveBody` (`:284`) takes `opts.toolCapabilitiesChosen?: string[]` and adds it to the body only when defined. Research and troubleshoot bodies (`:288-290`) never carry it.
- `apps/web/src/components/settings/AiAgentForm.tsx` — `save` (`:182`) passes the value from Task W2.6.
- `apps/web/src/components/settings/aiAgents/AgentCreateFlow.tsx` — same in its `create` callback (`:177-210`).
- `apps/web/src/components/settings/AiAgentsPage.tsx` — row badge next to the inert badge (`:826-838`), `data-testid="ai-agent-ungranted-ops-badge-<id>"`, `badgeClass('warning', { size: 'sm' })` (amber is "waiting", `apps/web/DESIGN.md` Status-Is-Status rule).
- Every explicitly typed `AiAgentDto` fixture gains `toolCapabilitiesChosen` (the field is required). Known: `apps/web/src/components/settings/AiAgentGraduationPanel.test.tsx:585`. Find the rest with `rg -n "AiAgentDto" apps/web/src apps/api/src --glob '*.test.*'`.
- Tests: `CapabilityPicker.test.tsx`, `capabilityModel.test.ts` (unchanged, must stay green through the re-export), `agentDraft.test.ts`, `AiAgentForm.test.tsx`, `AgentCreateFlow.test.tsx`, `AiAgentsPage.test.tsx`.
- `apps/web/src/locales/<8 locales>/settings.json` — new keys (Task W2.9).

Docs and notes:
- `apps/docs/src/content/docs/features/ai-agents.mdx` — update the existing **Choosing what an agent can do** section (`:198`); do not add a new subsection. Add: when every operation of a capability is selected, the agent records the capability as chosen in full; if that capability later has operations the agent does not hold (Breeze added one, the partner baseline widened, or the list was changed outside the picker), the picker shows "N ungranted operations to review" and the agents list shows a badge; nothing is granted until someone ticks it and saves.
- `docs/release-notes/next-release-draft.md` — bullets below.

### Migration rules (from `apps/api/migrations/README.md`)

- **Name:** `YYYY-MM-DD-HHMMSS-ai-agents-tool-capabilities-chosen.sql`, sorting after the newest committed migration **at implementation time**. Compare against the files, not the calendar:
  ```bash
  git ls-tree --name-only origin/main apps/api/migrations/ | sed 's#.*/##' | grep -E '^[0-9]{4}-.*\.sql$' \
    | node -e 'const n=require("fs").readFileSync(0,"utf8").split("\n").filter(Boolean);console.log(n.sort((a,b)=>a.localeCompare(b)).pop())'
  ```
  On 2026-12-04 that was `2027-02-06-110000-monitor-kind-disk-runway.sql` (names run ahead of real time). Not `2026-08-06` (closed block). If another migration merges first while the PR is queued, rename yours before merge; never rename a shipped one.
- **Content:** idempotent, no `BEGIN;`/`COMMIT;`:
  ```sql
  ALTER TABLE ai_agents ADD COLUMN IF NOT EXISTS tool_capabilities_chosen text[] NOT NULL DEFAULT '{}';
  COMMENT ON COLUMN ai_agents.tool_capabilities_chosen IS
    'Capability ids the operator chose in full in the picker. No effect on authority: never merged, snapshotted or read by the guardrail; the picker uses it to show ungranted operations for review.';
  ```
  It writes no rows, so no `set_config('breeze.scope', 'system', true)` and no partner-export pre-locks (those cover set-based row writes; `ai_agents` carries no partner-export trigger in `apps/api/migrations`).
- **RLS:** unchanged; the existing `ai_agents` policies cover the column.
- **Cascade / org merge:** `ai_agents` is already in `CORE_ORG_CASCADE_DELETE_ORDER` (`apps/api/src/services/tenantCascade.ts:308`). Its org-merge executor, `mergeAiAgents` (`apps/api/src/services/orgMergeCustomExecutors.ts:1396`), disables colliding loser agents, clears their `supervisedActionKeys` and repoints the rows; none of those steps derives a grant from the new column, which rides along. No change to either list.
- **Export policy:** required, because a column was added to an org-cascade table: `tool_capabilities_chosen` → `excludedOpen` in `CORE_TENANT_EXPORT_POLICY` (`tenantExportPolicyRegistry.ts:130`). It is `text[]`, outside the types the registry forces into the open-container bucket (`json`, `jsonb`, `bytea`, `tenantExportPolicy.ts:76`), so nothing but T2.9 stops it being classified `included` by mistake.
- **Then:** `pnpm db:migrate && pnpm db:check-drift` against a local database, and `pnpm --filter @breeze/api test --run src/db/autoMigrate.test.ts src/db/migrationRlsScope.test.ts`.

### Tests first (red before green)

- [ ] **T2.1 Migration file.** `aiAgentsToolCapabilitiesChosen.migration.test.ts`: the file exists under the expected slug; contains `ADD COLUMN IF NOT EXISTS tool_capabilities_chosen text[] NOT NULL DEFAULT '{}'`; contains no `BEGIN;`/`COMMIT;`, no `INSERT`/`UPDATE`/`DELETE`. Red: no file.
- [ ] **T2.2 Shared rule.** `agentToolGrants.test.ts` on a synthetic catalog, exact outputs: a partner row (no ceiling) holding every `tickets` operation → `chosenCapabilities` returns exactly `['tickets']`; one missing → `[]`; an organization row whose ceiling lacks one `tickets` operation → `['tickets']` when every in-ceiling operation is held; a held out-of-ceiling (stale) operation → `[]` (mirrors `capabilityState` 'some'); a bare multi-action entry counts as holding every action; `flow__` tools are ignored by both functions; `ungrantedOperationsByCapability(['tickets'], …)` returns exactly the in-ceiling unheld `tickets` keys, nothing for unchosen capabilities and nothing outside the ceiling. Red: module absent. `capabilityModel.test.ts` passes unchanged after the move.
- [ ] **T2.3 Shared validators.** Create without the field gives `[]`; update without it leaves it `undefined`; `'Tickets'`, `'tickets-1'`, `''` refused; 65 ids refused, 64 accepted. Red: field absent.
- [ ] **T2.4 API write and read.**
  - `agentService.test.ts`: create stores the sorted, de-duplicated list; update without the field puts no `toolCapabilitiesChosen` key in `.set()`; update with `[]` clears; an id not in `AGENT_CAPABILITIES` throws `UnknownToolCapabilityError` before any write; research create stores `[]` whatever was sent; research and troubleshoot PATCH carrying the field are refused by their existing guards.
  - `routes/aiAgents.test.ts`: GET returns `toolCapabilitiesChosen`; unknown id → `400` with `code: 'unknown_tool_capability'` and `unknown`; list rows carry `ungrantedOperationCount`: partner row with `tickets` chosen and one catalog operation missing → `1`; organization row with a baseline → counted against its baseline; organization row with no baseline → `null`; nothing chosen → `0`.
  - `toolGrantReview.test.ts`: **two partners with the same agent kind**, each with a different baseline, and one organization row under each: each row is counted against its own partner's baseline (the two counts differ, and swapping the baselines swaps them). **A system caller** (`auth.partnerId` null) listing both gets the same counts. Exactly two reads for the page whatever the row count (assert with 1, 5 and 50 rows); none for a page of partner rows only. Red: none of it exists.
- [ ] **T2.5 Merge output keys (unit).** `effectivePolicy.test.ts`, beside the retired-model precedent (`:348`): `normalizeAgentPolicy` of a row carrying `toolCapabilitiesChosen: ['tickets']` returns no such key; `Object.keys(mergeAgentPolicies(p, o).effective).sort()` equals a frozen list of today's keys, and so do the provenance keys. Control: add a dummy key to a local copy of the merge output once, see it fail, remove it, and say so in the PR body. This catches a policy-shape change; it does not by itself prove the invariant (T2.7 does).
- [ ] **T2.6 Named-reference tripwire.** `toolCapabilitiesChosenReaders.contract.test.ts`: walk `apps/api/src` (skip `*.test.ts`) for `toolCapabilitiesChosen` or `tool_capabilities_chosen`; the set of files must equal exactly `db/schema/aiAgents.ts`, `services/aiAgents/agentService.ts`, `services/aiAgents/researchAgentEdit.ts`, `services/aiAgents/toolGrantReview.ts`, `routes/aiAgents.ts`, `services/tenantExportPolicyRegistry.ts`. The failure message says the column has no effect on authority and a run, guardrail, release, admission, merge or snapshot path must not use it (spec §5.1). This is a tripwire for a new named use, not proof: whole-row reads and the writer in `agentService.ts` are not caught by a filename scan, which is why T2.7 exists. Precedent: `apps/api/src/services/deviceNoteWriteCallers.contract.test.ts`. Red: written first, the set is empty.
- [ ] **T2.7 No effect on authority, through the real paths (real Postgres).** New `aiAgentToolCapabilitiesChosen.integration.test.ts`. Use the route harness of `aiAgents.routes.integration.test.ts` for writes and the run fixtures of `agentRunAdmission.integration.test.ts` for admission. Let `G` be an explicit grant holding every `tickets` operation except X plus one operation Y of another capability; mode `shadow`.
  - **POST, two partners.** Partner A creates a triage baseline with `toolAllowlist: G` and `toolCapabilitiesChosen: []`; partner B creates one with `toolAllowlist: G` and every capability id. Each has an organization with no override.
  - **Stored allowlist:** both rows' `tool_allowlist` equal `G` exactly (same entries, same order).
  - **Admission:** admit one run in each organization with `createAndEnqueueAgentRun` (`runService.ts:1372`). The two `ai_agent_runs.policy_snapshot.effective` objects are deep-equal, and neither has a `toolCapabilitiesChosen` key at any depth.
  - **Dispatch:** the `AgentGuardrailPolicy` built from each snapshot (as `runLoop.ts:2717-2724`) gives, for both runs, exactly `DENY(X)` and `GRANTED(Y)` (T1.4's definitions).
  - **Release:** create an agent-originated intent for Y and one for X on each run, and call `checkAgentReleaseAuthority` (`apps/api/src/services/actionIntents/agentReleaseAuthority.ts:51`), which checks the snapshot and the live policy (`:373-395`). Both agents give the same result: Y passes, X is refused on the allowlist.
  - **Metadata-only PATCH after admission:** PATCH partner A's agent with only `toolCapabilitiesChosen: ['tickets']`. Its stored `tool_allowlist` is unchanged; the already-admitted run's `policy_snapshot` is byte-identical to before; release of the two existing intents gives the same results as before; a run admitted after the PATCH has a snapshot `effective` deep-equal to the first run's.
  - **Sensitivity control:** PATCH partner A's agent with `toolAllowlist: G ∪ {X}` and no other change. The same assertions now differ: stored allowlist changes, the next admitted snapshot differs, dispatch for X gives `GRANTED(X)`, and live release for a new X intent passes. This proves the comparisons above can fail.
  - Red: the column does not exist yet (the POST with the field fails or the column insert fails).
- [ ] **T2.8 Round trip on real Postgres.** `aiAgents.routes.integration.test.ts`: POST with `toolCapabilitiesChosen: ['tickets','alerts_monitoring','tickets']` stores and returns `['alerts_monitoring','tickets']`; PATCH without it leaves it; PATCH with `[]` clears. This proves the `text[]` binding through postgres.js, which mocked Drizzle cannot.
- [ ] **T2.9 Export classification, asserted.** New `tenantExportPolicyRegistry.aiAgentsToolCapabilitiesChosen.test.ts` (precedent: `tenantExportPolicyRegistry.deviceVolumeForecast.test.ts`): `getTableColumns(aiAgents).toolCapabilitiesChosen.name` is `tool_capabilities_chosen`, and `getTenantExportPolicyRegistry().ai_agents.columns.tool_capabilities_chosen` has `decision: 'exclude'` and `openContainerReviewed: true` (the `EXCLUDED_OPEN` decision, `tenantExportPolicyRegistry.ts:17`). Control: put the column in `included` once and watch this test fail; the live-schema suite would pass in that state, because it only checks that the column is classified (`apps/api/scripts/check-tenant-export-policy.ts:38-41`). Also run `tenant-export-policy.integration.test.ts` and `tenantExportErasureRoundtrip.integration.test.ts` after the migration (both Integration Tests only).
- [ ] **T2.10 Picker review row.** `CapabilityPicker.test.tsx`, W1 fixture style:
  - Partner draft (`ceilingState: 'not_applicable'`), `chosenCapabilities={['tickets']}`, entries missing one `tickets` operation → `capability-ungranted-ops-tickets` reads exactly "1 ungranted operation to review" and has `capability-ungranted-ops-review-tickets`; Review expands the row and marks the operation (`capability-ungranted-op-<idSafe(key)>`); ticking it calls `onChange` with the key added and, on rerender, the row is gone.
  - Not chosen → no row.
  - Organization draft: `ceilingState: 'resolved'` with a ceiling that lacks the missing operation → no row; with a ceiling that holds it → the row. `ceilingState: 'loading'` or `'failed'` → no row, whatever `ceiling` is. `'resolved'` with `ceiling: null` (no baseline; the row is inert) → no row.
  - Red: props and row absent.
- [ ] **T2.11 The live chosen set.** `CapabilityPicker.test.tsx`; for each event, assert the exact `onChosenChange` argument (or that it was not called):
  - Ticking a header to "all" with no search → the id is added.
  - **Under a search** that leaves one operation of the capability visible, ticking the header adds only that operation; the id is added only if that commit makes the whole capability (unfiltered, in-ceiling, non-flow) "all", and is not added otherwise.
  - A commit the payload bound refuses → `onChosenChange` not called.
  - A Recommended click that completes a capability → the id is added; one that does not → not.
  - Ticking the last missing operation individually → added. Unticking any operation or the header of a chosen capability → removed.
  - For a `tone: 'high'` capability, the id is added after Confirm, never on Cancel.
  - Option (b) only: **Stop tracking** on the review row → removed, `onChange` not called.
- [ ] **T2.12 Draft and save body.** `agentDraft.test.ts`: `draftFrom` carries `toolCapabilitiesChosen` (`[]` when the DTO lacks it); `buildAgentSaveBody` includes it only when `opts.toolCapabilitiesChosen` is defined; never for research or troubleshoot. `AiAgentForm.test.tsx`: when the catalog is not loaded, or an organization row's ceiling state is `loading`, `failed`, or `resolved` with no baseline, the PATCH body has no `toolCapabilitiesChosen` key. **Option (a):** stored `['tickets']`, a `tickets` operation ungranted, save after an instructions edit → body's list excludes `tickets`. **Option (b):** the same save → body's list is `['tickets']`. Write only the case for the owner's option. `AgentCreateFlow.test.tsx`: the create body carries the id after a header tick.
- [ ] **T2.13 List badge.** `AiAgentsPage.test.tsx`: a row with `ungrantedOperationCount: 2` shows `ai-agent-ungranted-ops-badge-<id>` reading exactly "2 ungranted operations to review"; `0`, `null` or absent → no badge.
- [ ] **T2.14 Promotion clone leaves the record empty.** `aiAgentGraduation.integration.test.ts` (or the integration test that covers `manage_ai_agents:authorize_supervised_key`; find it with `rg -l authorize_supervised_key apps/api/src/__tests__/integration`): partner baseline with `tool_capabilities_chosen = '{tickets}'`, no organization row; promotion creates the organization override; its `tool_capabilities_chosen` is `'{}'` and its `tool_allowlist` equals the partner's effective list. Control: the partner row's value is `'{tickets}'` in the same test, so a clone that copied it would fail.

### Steps

- [ ] **W2.1 Shared.** Move the helpers, add `chosenCapabilities` / `ungrantedOperationsByCapability`, the validator field and the DTO fields (T2.2, T2.3).
- [ ] **W2.2 Migration and schema.** T2.1, then the SQL file, the Drizzle column, `pnpm db:migrate && pnpm db:check-drift`, the export-policy line (T2.9).
- [ ] **W2.3 API write path.** `UnknownToolCapabilityError`, validation, `scalarPolicyColumns`, research pin, route mapping (T2.4).
- [ ] **W2.4 API read path.** `mapRow`, `toolGrantReview.ts` batched by each row's own partner, list `ungrantedOperationCount` (T2.4).
- [ ] **W2.5 Authority pins.** T2.5, T2.6, T2.7, T2.8, T2.14.
- [ ] **W2.6 Picker state and the save.** The picker holds a live chosen set: it starts from `chosenCapabilities`; after a **successful** commit it recomputes membership for each touched capability from the complete in-ceiling, non-flow capability (no search filter): a capability that the commit made "all" is added; a capability where the operator unticked an operation or the header is removed; a refused commit changes nothing. It reports through `onChosenChange`. The review row shows for capabilities in the live set, and only when the ceiling question is settled (`ceilingState` is `not_applicable`, or `resolved` with a non-null ceiling). The forms send a value only when the catalog is loaded and the ceiling question is settled that way; otherwise they send nothing and the stored value stays:
  - **option (a):** `toolCapabilitiesChosen: chosenCapabilities(lines(draft.toolAllowlist), catalog, ceiling)`.
  - **option (b):** `toolCapabilitiesChosen: draft.toolCapabilitiesChosen` (the live set), plus the **Stop tracking** button on the review row, which removes the id from the live set.
- [ ] **W2.7 List badge** (T2.13).
- [ ] **W2.8** Update every typed `AiAgentDto` fixture (see Files).
- [ ] **W2.9 Locales.** Add the keys to all 8 locales; plural keys follow each locale's existing `allowlistCapRefused_*` forms. Proposed English (the worker may tighten wording; keep it factual, never "new" or "added since"):
  - `aiAgentsPage.catalog.ungrantedOperations_one`: "{{count}} ungranted operation to review"
  - `aiAgentsPage.catalog.ungrantedOperations_other`: "{{count}} ungranted operations to review"
  - `aiAgentsPage.catalog.ungrantedOperationsReview`: "Review"
  - `aiAgentsPage.catalog.ungrantedOperationsHint`: "This capability was chosen in full, but this agent does not have these operations. Tick the ones it should have, then save."
  - `aiAgentsPage.catalog.ungrantedOperationTag`: "Not granted"
  - option (b) only, `aiAgentsPage.catalog.ungrantedOperationsStopTracking`: "Stop tracking"
  - `aiAgentsPage.ungrantedOperationsBadge_one`: "{{count}} ungranted operation to review"
  - `aiAgentsPage.ungrantedOperationsBadge_other`: "{{count}} ungranted operations to review"
- [ ] **W2.10 Docs and release note.**

### Commands

```bash
cd packages/shared && npx vitest run src/utils/agentToolGrants.test.ts src/validators/aiAgents.test.ts
cd apps/api && npx vitest run src/db/aiAgentsToolCapabilitiesChosen.migration.test.ts src/services/aiAgents/agentService.test.ts src/routes/aiAgents.test.ts src/services/aiAgents/effectivePolicy.test.ts src/services/aiAgents/toolGrantReview.test.ts src/services/aiAgents/toolCapabilitiesChosenReaders.contract.test.ts src/services/tenantExportPolicyRegistry.aiAgentsToolCapabilitiesChosen.test.ts src/services/aiAgents/agentToolGrants.contract.test.ts src/db/autoMigrate.test.ts src/db/migrationRlsScope.test.ts
# integration (real Postgres + Redis; tear down afterwards)
pnpm test-stack up
cd apps/api && pnpm test:integration src/__tests__/integration/aiAgentToolCapabilitiesChosen.integration.test.ts src/__tests__/integration/aiAgents.routes.integration.test.ts src/__tests__/integration/aiAgentGraduation.integration.test.ts src/__tests__/integration/aiAgentEffectivePolicy.integration.test.ts src/__tests__/integration/tenant-export-policy.integration.test.ts src/__tests__/integration/tenantExportErasureRoundtrip.integration.test.ts src/__tests__/integration/orgMergeRegistry.integration.test.ts
pnpm test-stack down
cd apps/web && npx vitest run src/components/settings/aiAgents/CapabilityPicker.test.tsx src/components/settings/aiAgents/capabilityModel.test.ts src/components/settings/aiAgents/agentDraft.test.ts src/components/settings/AiAgentForm.test.tsx src/components/settings/aiAgents/AgentCreateFlow.test.tsx src/components/settings/AiAgentsPage.test.tsx src/components/settings/AiAgentGraduationPanel.test.tsx src/lib/i18n/keyUsage.test.ts
# before the PR: whole API unit suite (orgMerge.test.ts and the registry contracts fail only there), web suite, typechecks
cd apps/api && npx vitest run
cd apps/web && npx vitest run
```

### CI notes

- The export-policy suites (`tenant-export-policy.integration.test.ts`, `tenantExportErasureRoundtrip.integration.test.ts`) fail only under **Integration Tests**, never Test API. T2.9 is the Test API check.
- `Check Migrations` replays every migration on Postgres 16 and 18 and runs drift; a migration that sorts before the newest one on `main` fails the naming check. Re-run the naming command just before enqueueing.
- PR base must be `main`. A stacked PR runs no CI; if one is ever needed, `gh workflow run CI --ref <branch>`.
- New English keys without the other 7 locales fail the web locale tests.

### Rollback (W2)

- Reverting the web part alone is safe: the API keeps returning the field and the old web never sends it, so stored values stay.
- **Reverting the API while the migrated column stays** must keep the `tool_capabilities_chosen` line in `tenantExportPolicyRegistry.ts`. Without it the registry no longer classifies a live column of an org-cascade table and tenant export fails closed (`tenantExportPolicy.ts:210-218`). Revert everything else, or ship a release that keeps that line.
- The column itself is never dropped on rollback; it has no effect on authority, so leaving it is harmless.

### Release note (W2)

- **API clients: AI agents gain `toolCapabilitiesChosen`** (`string[]`, capability ids) on every agent response, and list rows gain `ungrantedOperationCount` (`number | null`). `POST /ai/agents` and `PATCH /ai/agents/:id` accept an optional `toolCapabilitiesChosen`; an id that is not a capability answers `400 unknown_tool_capability`. A client that never sends it is unaffected: create stores `[]` and update leaves the stored value alone. It records which capabilities the operator chose in full, so Settings → AI Agents can show "N ungranted operations to review" when such a capability has operations the agent does not hold. It grants nothing and has no effect on what an agent may do; `toolAllowlist` is still the agent's grant. Research and troubleshoot agent edits refuse the field like any other non-editable field.
- **Self-hosters:** one migration adds `ai_agents.tool_capabilities_chosen` with a constant default (no table rewrite on supported Postgres versions). The column is excluded from tenant data exports. If you roll the API back after this migration, keep the export-policy line (see the upgrade notes) or tenant export refuses to run.

### Not in this wave

Notifications about ungranted operations (spec decision 4); a catalog check on write (#13197); rewriting bare entries (#13198); the flow tier mismatch (planning decision 10); `hasPartnerBaseline` for system callers; several agents per kind; audit rows recording allowlist contents; any change to the guardrail, the merge or the snapshot.

---

## Verified / Inferred / Not checked

**Verified** (read on `e0c6e0cc3f`): every file and line cited in this plan, including the constant and its four schema uses (`validators/aiAgents.ts:24,309,368,395`) and the absence of a length limit on `TOOL_REF` (`:16`); the 1 MiB default body limit (`bodyLimit.ts:307`); the two-sided `includes` intersection and that its result can be longer than either input (`toolAllowlist.ts:55-68`); the preview's per-operation ceiling scan (`agentPreview.ts:116-124`); that `ai_agent_runs` has `queued_at` and no `created_at` (`schema/aiAgents.ts:181`); the guardrail order, exact deny and propose reasons, and the workspace `allow` branch (`aiGuardrails.ts:3983-4147`); `disk_cleanup` having a read-only `preview` and one named mutation; the full-run exposure path, its declared-name filter, flow exposure and the profile applier (`runLoop.ts:2358-2392,2475-2510,2899-2925`, `runToolProfile.ts:39-80`); that a `full` run has no required-tool floor (`surfaceRequiredTools.ts:18-20`); `GATEWAY_MAX_TOOLS = 512` and where the gateway enforces it; the 79,071-token `ai_agents.full` pin and its seven-entry measurement fixture; the picker's 100-flow fetch, the runtime's 20-flow slice and the flow tier labels; the header handler acting on visible operations under search and the existing "restart" test; the act acknowledgement firing only on entry to act mode; every 300-based test the review listed; the resolvers' whole-row selects, `assertActPrerequisites` and the allowlist write in `agentService.ts`, snapshot persistence at admission, dispatch reading the snapshot, and release checking snapshot and live policy; the ceiling route resolving a system caller's organization partner and `loadPartnerBaselineCeiling` returning null for a null partner; the web ceiling states; the export check's classification-only test and the open-container type set; the org-merge executor; the promotion clone, the patch finalizer and proposal gate, the two E2E seeds, the designer's schema parse and the MCP projection; the drawer's full-list save body; the typed graduation-panel fixture; the existing docs section; the newest migration name on 2026-12-04; `ConfirmDialog` and ui-coherence rule 14.

**Inferred:** that `ADD COLUMN … DEFAULT '{}'` is metadata-only (Postgres 11+ behaviour for a constant default); that a nested `ConfirmDialog` stacks above the agent `Drawer` and Escape reaches the dialog first (T1.11 proves it); that few or no T1.4 operations are denied before the allowlist (T1.4 lists any that are); that the set-based merge brings the worst case well under 10 ms (W1.9 measures it); that no stored agent entry today is longer than 128 characters (only a hand-written API client could have stored one).

**Not checked:** the catalog counts (429 mutating operations, 143 tools, 16 capabilities), the 307 exposed tool names and the 13,195-byte size come from #13146 and the Codex run in the spec, not from a run here (this worktree has no installed dependencies). Whether the whole-catalog `full` prefix fits the current pin (T1.5 measures it). I ran no tests, no typecheck and no migration. Production row counts and sizes of `ai_agent_runs`.

## Review record

Reviewed 2026-12-04 by Codex (`gpt-6.2-astra`, `xhigh`, read-only) against `origin/main` `e0c6e0cc3f`: 16 findings (4 blockers, 11 should-fix, 1 nit). Each was checked against the code before it was applied.

| # | Finding | Disposition | Reason |
|---|---|---|---|
| 1 | T1.4/T2.7 accept any non-allowlist outcome; identical partner/org lists hide a wrong merge | Adopted | Confirmed in `aiGuardrails.ts` and `effectivePolicy.ts:300`. T1.4 now runs six partner/organization cases with exact dispositions and covers `disk_cleanup:execute`. |
| 2 | T1.5 passes on an empty set; no registration, gateway-limit or context-fit check | Adopted | Confirmed: `full` has no required floor and the prefix pin uses a seven-entry fixture. T1.5 now tests exact sets, the 512-tool limit through translation, `auto`, and the prefix, with flows. |
| 3 | W2 non-authority tests cannot catch an effect through the writer or whole-row reads | Adopted | Confirmed in `agentService.ts:894` and the whole-row resolvers. T2.7 now goes through POST, metadata-only PATCH, admission, dispatch and release, with a sensitivity control; the invariant is "no effect on authority". |
| 4 | W1 ships the wider picker before the high-impact confirmation | Adopted | Confirmed: the header commits at once and the act acknowledgement fires only on entry to act mode. The confirmation moved to W1 as a picker safeguard; former owner decision 2 recorded as decided. |
| 5 | 20 is the runtime flow limit, not the picker's; synthetic fixture does not prove a whole-catalog save | Adopted | Confirmed (100 fetched, 20 exposed). Separate selectable-entry and runtime-exposure constants; T1.2 parses the real selection through the validators. The flow tier mismatch is recorded, not fixed. |
| 6 | Rewriting rows does not cover admitted runs when a bare tool gains an action | Adopted | Confirmed: admission snapshots the list and dispatch reads the snapshot. The remedy is a new tool name; T1.3 gains a mutation control. |
| 7 | Existing 300-based tests fail or turn an over-limit fixture into an in-limit one | Adopted | Confirmed in all four test files. Tests rebuilt around `MAX` and `MAX + 1`; guided create added to the W1 commands. |
| 8 | Entry count, bytes and merge cost need separate bounds; snapshot SQL is wrong | Adopted with change | Confirmed. Added a 128-character entry bound and a set-based merge (planning decisions 3 and 4), a measurement with a 10 ms threshold, and fixed the SQL to select by run id. The set-based merge is a larger change than the review asked for; it is recorded as a planning decision. |
| 9 | List badge keyed on the caller's partner; null ceiling conflates loading, failed and absent | Adopted | Confirmed (`routes/aiAgents.ts:690`, `effectivePolicy.ts:486`, `useAgentToolCatalog.ts:18`). Batched by each row's own partner; explicit ceiling states in display and save. |
| 10 | A header checked under search can stand for one operation | Adopted | Confirmed (`CapabilityPicker.tsx:214-232`, existing "restart" test). Chosen membership is computed from the whole capability after a successful commit; the dialog counts the actual selection; real drawer for Escape. |
| 11 | Export test accepts `included` | Adopted | Confirmed: the live check tests classification only and `text[]` is not forced into a bucket. T2.9 asserts the exclusion with a control. |
| 12 | Whole-catalog and future-operation claims too broad | Adopted | Confirmed: bare names already allowed a whole-catalog grant under 300; stored exact references can match later operations. Spec and release notes qualified. |
| 13 | "New since chosen" does not follow from the save rule | Adopted | Confirmed: allowlist-only PATCH and the fallback editor can remove operations. Copy is now "N ungranted operations to review"; owner decision 1 restated. |
| 14 | Rollback has consequences in both waves | Adopted | Confirmed (`agentDraft.ts:334`, `tenantExportPolicy.ts:210`). Rollback rules added to both waves and the spec. |
| 15 | Inventory misses the promotion clone, the patch proposal gate and E2E seeds; designer needs no exception | Adopted | Confirmed in each file. Inventory updated, T2.14 added, designer exception removed. |
| 16 | Branch convention, typed fixture, existing docs section | Adopted with change | Fixture and docs adopted. Branch pattern kept: `CLAUDE.md`'s multi-wave feature convention governs wave branches; `AGENTS.md`'s list covers single-issue work. |
