---
tracking_issue:
wave_issues: []
source_issues: "#13181"
spec: docs/superpowers/specs/ai-mcp/2026-12-04-agent-tool-grants-spec.md
covers: "Agent tool grants: the 300-entry allowlist cap becomes a 1,024 payload bound kept above the catalog by CI, new catalog operations are never granted to an existing agent without a save, and the picker records capabilities chosen in full so it can offer new operations for review (all eight spec decisions, approved 2026-12-04)"
waves: W1 the bound (1,024, contract tests, regression pins, picker counter removed, Recipe Card fallback) · W2 the chosen-in-full record (column, API field, picker review row, agents-list badge) plus the high-impact capability confirmation
depends_on: "W1 → W2. Not file-disjoint (shared validators, CapabilityPicker.tsx and its test, the 8 settings locale files), so they do not run in parallel. Each wave is one PR off `main`, never stacked."
branch_pattern: feature/<parent#>-agent-tool-grants/wave-<subissue#>
---
# Agent tool grants — plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans. Each wave section below is self-contained: read the spec, then only your wave's section and the Global Constraints. Steps use checkbox (`- [ ]`) syntax.

**Goal:** a partner can grant an agent every operation in the catalog (one agent per kind stays), nothing added to the catalog later reaches an existing agent until a person saves it, and the picker says so when a capability the operator chose in full has grown.

**Architecture:** the stored authority does not change. `ai_agents.tool_allowlist` stays a list of explicit `tool:action` entries and is the only thing the merge, the run snapshot, the guardrail and the release re-check read. W1 only moves a number and adds tests that pin today's rules. W2 adds one non-authoritative column, `ai_agents.tool_capabilities_chosen text[]`, that only the agent write path, the agent read routes and the picker touch. A source-scan contract test keeps every other reader out.

**Spec:** `docs/superpowers/specs/ai-mcp/2026-12-04-agent-tool-grants-spec.md` (approved 2026-12-04: every decision in §8 at its recommended option; follow-ups #13197 and #13198 are out of scope here).

**Verified against** `origin/main` `e0c6e0cc3f` (2026-12-04). Paths are repo-relative. Line numbers drift: re-grep before editing.

## Global Constraints

- **Authority never moves.** Nothing in this plan changes `checkAgentGuardrails` (`apps/api/src/services/aiGuardrails.ts:3943`, allowlist test `:4081-4086`), `isToolAllowlisted` / `intersectToolRefs` (`apps/api/src/services/aiAgents/toolAllowlist.ts:38-68`), `normalizeAgentPolicy` / `mergeAgentPolicies` (`apps/api/src/services/aiAgents/effectivePolicy.ts:51`, `:200`), the `AiAgentPolicy` type (`packages/shared/src/types/aiAgents.ts:714-734`) or `AI_AGENT_POLICY_SNAPSHOT_VERSION` (`:867`, stays 18). If a step seems to need one of these, stop and ask.
- **Stored form stays per operation.** The picker never compacts to a bare tool (`capabilityModel.test.ts:54-57` keeps passing). Bare entries keep their meaning (every action, including later ones); rewriting them is #13198, not this plan. No catalog check on write; that is #13197.
- **One agent per kind stays.** No change to `ai_agents_partner_kind_uq` / `ai_agents_org_kind_uq` or to any `resolveEffectiveAgent(System)` caller.
- **Web:** new copy goes into all 8 locales (`en de-DE es-419 fr-CA fr-FR it-IT pt-BR tr-TR`) under `apps/web/src/locales/<locale>/settings.json`; mirror the plural keys the way `aiAgentsPage.catalog.allowlistCapRefused_*` does in each locale. Never `t(cond ? 'a' : 'b')` (`apps/web/src/lib/i18n/keyUsage.test.ts`): two literal `t()` calls. Mutations go through `runAction` (the agent form and create flow already do; this plan adds no new mutation call). Confirmations use `ConfirmDialog` (`apps/web/src/components/shared/ConfirmDialog.tsx`), never `window.confirm` (`docs/agents/ui-coherence.md` rule 14).
- **Scoped test runs:** never `pnpm --filter <pkg> test -- --run <path>` (the `--` makes vitest run the whole suite in watch mode). Use `cd <pkg> && npx vitest run <file> [<file> …]` or `pnpm --filter <pkg> test --run <path>`. Vitest path filters are substring matches: list files explicitly and check the reported file count (`docs/agents/testing.md`).
- **Typecheck the way CI does:** `NODE_OPTIONS=--max-old-space-size=12288 pnpm exec tsc --build apps/api/tsconfig.tests.json`, `pnpm --filter @breeze/shared typecheck`, `cd apps/web && pnpm exec astro check`.
- **Settings rule 9:** neither wave adds a setting. The PR template checkbox is answered "no setting added": the bound is a payload limit and the W2 column is a non-authoritative picker record with no level, resolver or UI home of its own.
- **Public repo:** no infrastructure names, no customer names, no per-tool gap tables in PR bodies or comments.

## Wave map and parallelism

| Wave | Ships | Migration | Depends on | Model tier |
|---|---|---|---|---|
| W1 | Bound to 1,024; bound-above-catalog, single-operation and "added later is not granted" contract tests; whole-catalog exposure pin; picker counter removed; Recipe Card fallback reads the constant | No | nothing | opus |
| W2 | `tool_capabilities_chosen` column, API read/write, list `newOperationCount`, picker "N new operations, not granted" row with Review, agents-list badge, high-impact capability confirmation, docs | Yes (one `ADD COLUMN`) | W1 merged | opus |

**Why two waves, not three.** The brief's shape had the high-impact confirmation as its own wave if it could run beside W2. It cannot: it edits `toggleCapability` and the header checkbox in `apps/web/src/components/settings/aiAgents/CapabilityPicker.tsx`, the same test file and the same 8 locale files W2 edits for the review row. A separate wave would be sequential and would rebase over W2's picker changes, so it is a task inside W2 (Task W2.7), as the spec's §9 rollout also places it.

**Why W1 and W2 do not run in parallel.** Both edit `packages/shared/src/validators/aiAgents.ts`, `CapabilityPicker.tsx`, `CapabilityPicker.test.tsx` and the 8 `settings.json` files. Start W2 from `main` after W1 merges. Never stack W2 on W1's branch: a PR whose base is not `main` runs no CI (`docs/agents/tenancy-rls.md`, cascade section, last paragraph).

## Decisions made while planning (reversible; say so in the PR if you change one)

1. **`MAX_AGENT_FLOW_TOOLS` moves to `apps/api/src/services/flows/toolNames.ts`** (a leaf module with no imports) and is exported; `agentFlowTools.ts` imports it. The W1 contract test then reads it without importing `agentFlowTools.ts`, which pulls in `db`.
2. **The picker's selection helpers move to shared.** `entriesToSelection`, `selectionToEntries`, `capabilityState`, `isWithinCeiling` and the `UnrecognisedReason` type move from `apps/web/src/components/settings/aiAgents/capabilityModel.ts` to a new `packages/shared/src/utils/agentToolGrants.ts`, re-exported unchanged from `capabilityModel.ts` (the precedent is `outcomeFor`, `capabilityModel.ts:9-16`). W2's API list route and the web picker then compute "chosen" and "new" with one implementation.
3. **Flow tools (`flow__<slug>`) are outside the chosen and new-operation rules.** The API catalog never lists flows (`agentToolCatalog.ts:691-701`); the web adds an organization's enabled manual flows on top (`useAgentToolCatalog.ts`). Counting them would make the drawer and the list badge disagree, and a newly enabled flow is not catalog growth. The header checkbox and its "x of y" count still include flows, as today.
4. **The list badge is computed by the API**, as `newOperationCount` on each `GET /ai/agents` row, next to `hasPartnerBaseline`. The list page has no catalog or ceiling; fetching them per row would be one request per organization row.
5. **Unknown capability ids** are refused by the service with a new `UnknownToolCapabilityError` (`code: 'unknown_tool_capability'`), mapped to `400 { error, code, unknown: string[] }`. Stored ids are de-duplicated and sorted.

## Decisions the owner should make before W2 is dispatched

1. **What a drawer save does to a pending review prompt.** Spec §5.4 says the chosen list is recomputed on save as "header is all". Read literally, saving the drawer for any reason (say, an instructions edit) while a chosen capability shows "3 new operations, not granted" drops that capability from the record, so the prompt and the list badge disappear without the operator having opened the row (it may be collapsed under "More capabilities").
   - (a) Literal spec: the save is the review; leaving the new operations unticked declines them. Simple, and gives a way to dismiss the prompt.
   - (b) Keep the choice until the operator unticks an operation in that capability (or its header). The prompt stays until acted on; dismissing it means unticking something in the capability.
   - The code difference is one line in the form's save (send the recomputed list for (a), the picker's live list for (b)); Task W2.6 is written for (a) and names the line and the test that changes for (b). **Recommend (b)**: the badge exists to be acted on, and (a) clears it as a side effect of unrelated edits.
2. **(Optional) Ship the high-impact confirmation in W1 instead of W2.** W1 alone already lets a partner grant the whole catalog, and the spec calls the confirmation "the one place a whole-catalog grant gets a second look". Moving it makes W1 touch `CapabilityPicker.tsx`'s header handler and add locale keys, and takes the Task W2.7 text unchanged. **Recommend keeping it in W2** unless W2 is expected to ship a release or more after W1.

---

## W1 — the bound

**Goal.** Raise `AI_AGENT_TOOL_ALLOWLIST_MAX` from 300 to 1,024 and redefine it as a payload bound. Add the CI contract tests that keep the bound above the catalog, pin the single-operation bare-name shape, and prove end to end that an operation added to the catalog later is not granted to an existing agent. Remove the picker's "N of 300" counter. The Recipe Card fallback reads the constant.

**Model tier:** opus. The wave widens what can be granted to an agent, and its main deliverable is tests against the permission gate; a vacuous pin is the risk.

**Migration:** none.

**Depends on:** nothing.

### Files

- `packages/shared/src/validators/aiAgents.ts` — `:18-24` constant and docstring.
- `packages/shared/src/validators/aiAgents.test.ts` — `:180-188`.
- `apps/api/src/services/flows/toolNames.ts` — add `export const MAX_AGENT_FLOW_TOOLS = 20;` with a one-line docstring (at most this many `flow__` entries are exposed to one run, `agentFlowTools.ts:68`).
- `apps/api/src/services/flows/agentFlowTools.ts` — `:36` delete the local constant, import it from `./toolNames` (the file already imports from there, `:33`).
- `apps/api/src/services/aiAgents/agentToolGrants.contract.test.ts` — new.
- `apps/api/src/services/aiAgents/runLoop.fullExposure.contract.test.ts` — add one case.
- `apps/web/src/components/settings/aiAgents/CapabilityPicker.tsx` — delete the counter paragraph `:515-520` (`data-testid="capability-picker-allowlist-count"`). Keep the refusal in `commit` (`:142-155`) and `refusalNotice` (`:312-325`); they read the constant and now guard only the payload bound.
- `apps/web/src/components/settings/aiAgents/CapabilityPicker.test.tsx` — `:311-353`.
- `apps/web/src/components/settings/aiAgents/allowlistCap.fixtures.ts` — `:8-11`.
- `apps/web/src/components/settings/AiAgentForm.test.tsx` — `:811-831`.
- `apps/web/src/components/aiOperator/RecipeCard.tsx` — `:137` `?? 300` becomes `?? AI_AGENT_TOOL_ALLOWLIST_MAX` (import from `@breeze/shared`).
- `apps/web/src/components/aiOperator/RecipeCard.test.tsx`.
- `apps/web/src/locales/{en,de-DE,es-419,fr-CA,fr-FR,it-IT,pt-BR,tr-TR}/settings.json` — delete `aiAgentsPage.catalog.allowlistCount` (en `:5171`) once `rg -n "allowlistCount" apps/web/src` shows no other reader. Keep `allowlistCapRefused_*` and `aiAgentsPage.errors.toolAllowlistTooLong`; they interpolate `{{max}}`.
- `docs/release-notes/next-release-draft.md` — one bullet (below).

Untouched on purpose: `apps/web/src/components/settings/aiAgents/agentErrors.ts:77-97` and `apps/web/src/lib/api/aiOperatorWorkflows.ts:203-210` already read the constant.

### Tests first (red before green)

Write each test, run it, and see it fail for the stated reason before changing the code it covers.

- [ ] **T1.1 Shared bound.** `packages/shared/src/validators/aiAgents.test.ts:180`: the constant is 1,024; `aiAgentPolicyFieldsSchema`, `createAiAgentSchema` (with a valid `kind`/`name`), `updateAiAgentSchema` and `previewAiAgentSchema` (`:395`, not covered today) each accept exactly 1,024 entries and refuse 1,025. Red: the constant is 300.
- [ ] **T1.2 Bound above the catalog.** New `agentToolGrants.contract.test.ts`, test "the allowlist bound holds every catalog operation and every flow entry, with 25% headroom": `required = Math.ceil((distinctMutatingKeys + MAX_AGENT_FLOW_TOOLS) * 1.25)`, where `distinctMutatingKeys` is the size of the set of `op.key` over `buildAgentToolCatalog().tools[].operations` with `!op.readOnly`. Assert `required <= AI_AGENT_TOOL_ALLOWLIST_MAX`, and put `required`, the key count and the constant in the failure message with the fix ("raise AI_AGENT_TOOL_ALLOWLIST_MAX in packages/shared/src/validators/aiAgents.ts in this PR"). Red: written while the constant is still 300, it fails (the spec's control; the Codex run measured 429 keys, so `required` is about 562). Record the measured numbers in the PR body.
- [ ] **T1.3 Single-operation bare-name pin.** Same file. A helper `singleOperationMutatingTools(catalog)` returns, sorted, the names of tools whose mutating operations are exactly one operation with `action === null` (the operation key is then the bare tool name; see `agentToolCatalog.contract.test.ts:162-168`). Two tests:
  - Helper control on a synthetic `AgentToolCatalogDto`: a tool with one null-action mutating operation is listed; a tool with two actions, a tool with one named action (`tool:x`) and a read-only null-action tool are not. Red: the helper does not exist.
  - Contract: `singleOperationMutatingTools(buildAgentToolCatalog())` equals a frozen `SINGLE_OPERATION_MUTATING_TOOLS` array. Fill the array from a first run (start it empty: red, and the failure prints the list). The failure message states the rule from spec §5.5: a tool in this list is stored as a bare name, and a bare name admits every action, so giving it an action discriminator silently widens every agent that holds it; either ship the new shape under a new tool name, or ship a data migration in the same PR that rewrites stored bare entries to the scoped key that keeps the old behaviour. Adding a new single-operation tool also fails it; adding the name to the array is the deliberate acknowledgement.
- [ ] **T1.4 An operation added later is not granted.** Same file. This is the end-to-end pin spec §3.6 found missing; it simulates "the agent was saved before operation X existed" with real catalog operations, so every check before the allowlist runs for real.
  - For each catalog tool (skip `flow__` names) with two or more mutating operations, and for each of its mutating operations X: let `L` be every mutating operation key of X's capability (in catalog order, the order `selectionToEntries` writes) except X.
  - Build the effective policy the way a run gets it: `mergeAgentPolicies(normalizeAgentPolicy(partnerRow(L)), null)` (partner baseline only) and `mergeAgentPolicies(normalizeAgentPolicy(partnerRow(L)), normalizeAgentPolicy(orgRow(L)))` (organization override), with `enabled: true`, `mode: 'shadow'`. Turn it into an `AgentGuardrailPolicy` the way `runLoop.ts:2717-2724` does (`deviceId: 'dev-1'`, `deviceSiteId: 'site-a'`). Stub `BREEZE_AI_AGENTS_ENABLED=true` as `aiGuardrails.agentPrincipal.contract.test.ts:50` does; copy its `policyWith` fixture shape (`:31-47`).
  - Call `checkAgentGuardrails(tool, { deviceId: 'dev-1', [TOOL_ACTION_INPUT_KEYS[tool] ?? 'action']: X.action }, policy)` and assert it denies with a reason matching `/is not in the agent's allowlist/`. Asserting the reason, not just "denied", is what keeps the test from passing on an earlier deny.
  - Control, same loop: with `L ∪ {X}` the result is not that deny. If, for some X, the control also denies before the allowlist (input it does not carry, a ticket-only path), put X in a frozen `GATED_BEFORE_ALLOWLIST` map with the deny reason and assert the map's keys; do not silently skip.
  - Control for bare entries (documents spec decision 6, #13198): `L` plus the bare tool name admits X. This is today's meaning of bare entries, pinned so #13198 has to change it on purpose.
  - Red: run it once with `L ∪ {X}` in the main assertion to see it fail, then restore `L`; say so in the PR body.
- [ ] **T1.5 Whole-catalog exposure pin.** `runLoop.fullExposure.contract.test.ts`, new case: with every mutating catalog key granted, `fullRunToolExposure` (`runLoop.ts:2358`) exposes every reachable tool; for a triage `full` run under each of `AI_TOOL_PROFILES` (`packages/shared/src/validators/aiModelRegistryApi.ts:136`), `applyRunToolProfile` (`apps/api/src/services/aiAgents/runToolProfile.ts:39`) either returns (and its `exposedNames` are a subset of the input) or throws `AgentRunBlockedError` with `errorCode: 'tool_profile_underpowered'`. Copy fixtures from `runToolProfile.test.ts:1-30`. This is a characterization pin of spec §9 "Exposure"; its control is the existing blocked case at `runToolProfile.test.ts:34`. Put the exposed-name count in the PR body (Codex measured 307).
- [ ] **T1.6 Picker counter gone, refusal still at the bound.** `CapabilityPicker.test.tsx:311-353`: assert `queryByTestId('capability-picker-allowlist-count')` is null (red: it renders today). Rebuild `allowlistCap.fixtures.ts` from the constant: five capabilities of `AI_AGENT_TOOL_ALLOWLIST_MAX / 4` operations each (assert that division is an integer), so four reach exactly the bound and the fifth passes it. Keep the existing assertions that the fifth header is refused with `capability-picker-allowlist-refused` and that a shrink always goes through. Add: ticking four capabilities (exactly the bound) produces no refusal (spec §9 "ticking all 16 capabilities saves", at the bound rather than at 16).
- [ ] **T1.7 Form cap mapping.** `AiAgentForm.test.tsx:811-831`: still green against the rebuilt fixture (it reads the constant); adjust only the fixture-derived counts.
- [ ] **T1.8 Recipe Card fallback.** `RecipeCard.test.tsx`: an `AGENT_TOOL_ALLOWLIST_FULL` 422 body without `limit` renders the `allowlistFull` text with 1,024. Red: it renders 300.

### Steps

- [ ] Write T1.1–T1.8 and see each fail as described.
- [ ] Move `MAX_AGENT_FLOW_TOOLS` to `toolNames.ts`; `agentFlowTools.ts` imports it. Run `apps/api/src/services/flows/agentFlowTools.test.ts` unchanged.
- [ ] Set the constant to 1,024. Rewrite its docstring: a payload bound (stops a hand-written client storing an unbounded list), not a policy; `agentToolGrants.contract.test.ts` keeps it above the catalog plus flow entries with 25% headroom; the picker refuses growth past it and `agentErrors.ts` maps the 400.
- [ ] Remove the counter paragraph and the now-unused locale key in all 8 locales.
- [ ] Recipe Card fallback reads the constant.
- [ ] Size check (spec §9), on a local stack (`pnpm wt-stack up` or `pnpm test-stack up`; tear it down after): save a partner triage agent with every mutating catalog key, then record in the PR body `SELECT pg_column_size(tool_allowlist) FROM ai_agents WHERE id = '<id>';` and, after one run, `SELECT pg_column_size(policy_snapshot) FROM ai_agent_runs WHERE agent_id = '<id>' ORDER BY created_at DESC LIMIT 1;`. If no stack is available, say so in the PR body; do not invent numbers.
- [ ] Release-note bullet (below) in `docs/release-notes/next-release-draft.md` under "Self-Hosting / Upgrade Notes". That file is a merge-queue conflict hot spot: add the bullet at the end of the section and rebase just before enqueueing.

### Commands

```bash
cd packages/shared && npx vitest run src/validators/aiAgents.test.ts
cd apps/api && npx vitest run src/services/aiAgents/agentToolGrants.contract.test.ts src/services/aiAgents/runLoop.fullExposure.contract.test.ts src/services/aiAgents/agentToolCatalog.contract.test.ts src/services/aiAgents/runToolProfile.test.ts src/services/flows/agentFlowTools.test.ts
cd apps/web && npx vitest run src/components/settings/aiAgents/CapabilityPicker.test.tsx src/components/settings/AiAgentForm.test.tsx src/components/aiOperator/RecipeCard.test.tsx src/lib/api/aiOperatorWorkflows.test.ts src/components/settings/aiAgents/agentErrors.test.ts src/lib/i18n/keyUsage.test.ts
# before the PR: the whole API unit suite (registry contract tests fail only there), web suite, typechecks
cd apps/api && npx vitest run
cd apps/web && npx vitest run
```

### CI notes

- No migration, no tenancy change: the Integration Tests shards are not expected to change, but they still run and block.
- `agentToolGrants.contract.test.ts` runs in Test API. From now on, a later AI tool wave that pushes the catalog past `1024 / 1.25 − 20` (about 799) mutating operations goes red here, in that wave's PR.

### Release note (W1)

- **API clients: an agent's `toolAllowlist` may hold up to 1,024 entries** (was 300) on `POST /ai/agents`, `PATCH /ai/agents/:id` and `POST /ai/agents/preview`. A request with 301–1,024 entries that used to answer `400` now succeeds. Nothing else about the field changes: entries are still explicit `tool` or `tool:action` strings, and an operation added to the catalog later is not granted to any existing agent until someone saves it. The Settings → AI Agents picker no longer shows "N of 300 tool permissions selected".

### Not in this wave

The `tool_capabilities_chosen` column, any API field, the review prompt, the badge and the high-impact confirmation (W2); rewriting bare entries (#13198); catalog checks on write (#13197); audit rows recording allowlist contents (spec §7).

---

## W2 — the chosen-in-full record, the review prompt, the badge, the confirmation

**Goal.** Record which capabilities the operator chose in full (`ai_agents.tool_capabilities_chosen`, never authority). The picker shows "N new operations, not granted" with a **Review** button on a chosen capability whose catalog (or partner ceiling) has grown; the agents list shows a badge on any agent with such operations; ticking the header of a high-impact capability asks for a one-line confirmation.

**Model tier:** opus (migration, the agent write path, the export-policy registry, and the test that keeps the column out of every authority path).

**Migration:** yes, one additive column.

**Depends on:** W1 merged to `main` (shared files overlap). Answer to owner decision 1 above (Task W2.6 is written for option (a)).

Read first: `apps/api/migrations/README.md` and `docs/agents/tenancy-rls.md` (the export-policy row and buckets, `:57`, `:71-80`).

### Data model and semantics

- **Column:** `ai_agents.tool_capabilities_chosen text[] NOT NULL DEFAULT '{}'`. Capability ids from `AGENT_CAPABILITIES` (`apps/api/src/services/aiAgents/agentToolCatalog.ts:35-57`), de-duplicated and sorted on write. Existing rows get `'{}'`, so no prompt shows until a row is next saved through the picker. No backfill (spec §5.6).
- **Partner row** (`partner_id` set, `org_id` null): the capabilities the partner admin chose in full for the baseline, judged against the whole catalog (no ceiling).
- **Organization row:** the capabilities the organization admin chose in full within its ceiling, the partner baseline's current `toolAllowlist` (`loadPartnerBaselineCeiling`, `effectivePolicy.ts:482`). "New" for an organization row means an in-ceiling operation the organization row lacks, so an operation the partner has not added is never offered to organizations (spec §2).
- **Effective-policy merge:** the column is never read. `normalizeAgentPolicy` (`effectivePolicy.ts:51`) copies named fields only, `mergeAgentPolicies` (`:200`) never sees it, it is not added to `AiAgentPolicy` (doing so would also force an entry in `AiAgentPolicyProvenance`, `types/aiAgents.ts:737`), the run snapshot does not carry it, and `AI_AGENT_POLICY_SNAPSHOT_VERSION` stays 18. Pinned by T2.5 (unit), T2.6 (source scan) and T2.7 (real Postgres).
- **Rule (shared, used by the API list and the web picker):** over catalog tools that are not `flow__` names, a capability is **chosen-eligible** exactly when `capabilityState(capability, selected, catalog, ceiling).checked === 'all'` with flow operations excluded; **new operations** of a chosen capability are its in-ceiling mutating operation keys that the entries do not hold, where "hold" means the entry is the key or the bare tool name (`isToolAllowlisted` semantics, as `entriesToSelection` already applies).

### Files

Shared:
- `packages/shared/src/utils/agentToolGrants.ts` — new: the four helpers moved from `capabilityModel.ts` (decision 2) plus `chosenCapabilities(entries, catalog, ceiling): string[]` and `newOperationsByCapability(chosen, entries, catalog, ceiling): Record<string, string[]>`. Export from `packages/shared/src/utils/index.ts` (next to `agentOutcome`, `:32`).
- `packages/shared/src/utils/agentToolGrants.test.ts` — new.
- `packages/shared/src/validators/aiAgents.ts` — `createAiAgentObjectSchema` (`:350-355`) gains `toolCapabilitiesChosen: z.array(z.string().regex(/^[a-z_]+$/)).max(64).default([])`; `updateAiAgentSchema` (`:361-375`) gains the same field `.optional()` with no default. Put it on the create object rather than `aiAgentPolicyFieldsSchema`: it is not a policy field. `previewAiAgentSchema` inherits it and ignores it.
- `packages/shared/src/validators/aiAgents.test.ts`.
- `packages/shared/src/types/aiAgents.ts` — `AiAgentDto` (`:1012`) gains `toolCapabilitiesChosen: string[]` (required: the column is NOT NULL) and `newOperationCount?: number | null` (list-only, documented like `lastRunAt`, `:1040-1054`; `null` = not computed).

API:
- `apps/api/migrations/<name>.sql` — new (naming below).
- `apps/api/src/db/aiAgentsToolCapabilitiesChosen.migration.test.ts` — new (pattern: `apps/api/src/db/aiAgentsPatchProfile.migration.test.ts`).
- `apps/api/src/db/schema/aiAgents.ts` — after `toolAllowlist` (`:60`): `toolCapabilitiesChosen: text('tool_capabilities_chosen').array().notNull().default(sql\`'{}'::text[]\`)` (precedent `schema/backupProviders.ts:182`), with a comment: non-authoritative, read only by the agent routes and the picker; never merged or snapshotted.
- `apps/api/src/services/tenantExportPolicyRegistry.ts:130` — add `"tool_capabilities_chosen"` to the `ai_agents` `excludedOpen` list (spec §6: same bucket as `tool_allowlist`; a capability list is a grant-adjacent list).
- `apps/api/src/services/aiAgents/agentService.ts` — new `UnknownToolCapabilityError` beside `InvalidSupervisedActionKeysError` (`:100`); validate ids against `AGENT_CAPABILITIES` in `createAgent` (`:668`) and `updateAgent` (`:779`) before anything is written; write the normalized list through `scalarPolicyColumns` (`:271-284`; add `toolCapabilitiesChosen` to `ScalarPolicyInput`, `:262-269`) so create writes it and update writes it only when present.
- `apps/api/src/services/aiAgents/researchAgentEdit.ts` — `pinResearchCreateInput` (`:52-63`) pins `toolCapabilitiesChosen: []`. PATCH already refuses the key (`ALLOWED_TOP`, `:25`); `troubleshootAgentEdit.ts:18-22` likewise. Add tests, not code, for those two.
- `apps/api/src/services/fleetDesign/designerSetup.ts:160` — the `createAgent` input literal must type-check with the new defaulted field (add `toolCapabilitiesChosen: []` if `CreateAiAgentInput` now requires it).
- `apps/api/src/services/aiAgents/toolGrantReview.ts` — new: `loadNewOperationCounts(partnerId, rows)` returns `Map<agentId, number | null>`. Partner rows: no ceiling. Organization rows: one `loadPartnerBaselineCeiling(partnerId, kind)` per distinct kind among them (at most `AI_AGENT_KINDS.length` reads, never one per row); no visible baseline gives `null`. Catalog: `buildAgentToolCatalog()` (memoized). Count = sum over the row's chosen capabilities of `newOperationsByCapability(...)`. No `try/catch` around the reads (if you add one, wrap the query in `withDbTransaction` with the catch outside, per `CLAUDE.md`), and no `Promise.all` beside a transaction.
- `apps/api/src/routes/aiAgents.ts` — `mapRow` (`:193-227`) adds `toolCapabilitiesChosen: row.toolCapabilitiesChosen`; the error mapper (`:262-300`) maps `UnknownToolCapabilityError` to `400 { error, code, unknown }`; the list route (`:489-551`) adds `newOperationCount` per row from `loadNewOperationCounts(auth.partnerId, rows)`, next to `hasPartnerBaseline` (`:542`).
- Tests: `apps/api/src/services/aiAgents/agentService.test.ts`, `apps/api/src/routes/aiAgents.test.ts`, `apps/api/src/services/aiAgents/effectivePolicy.test.ts`, new `apps/api/src/services/aiAgents/toolGrantReview.test.ts`, new `apps/api/src/services/aiAgents/toolCapabilitiesChosenReaders.contract.test.ts`, `apps/api/src/__tests__/integration/aiAgentEffectivePolicy.integration.test.ts`, `apps/api/src/__tests__/integration/aiAgents.routes.integration.test.ts`.

Web:
- `apps/web/src/components/settings/aiAgents/capabilityModel.ts` — re-export the moved helpers; `summarise` stays.
- `apps/web/src/components/settings/aiAgents/CapabilityPicker.tsx` — props `chosenCapabilities: string[]` and `onChosenChange(next: string[])`; the review row; the high-impact confirmation (Task W2.7).
- `apps/web/src/components/settings/aiAgents/steps/WhatItDoesStep.tsx:146-152` — pass `draft.toolCapabilitiesChosen` and `patch({ toolCapabilitiesChosen })`.
- `apps/web/src/components/settings/aiAgents/agentDraft.ts` — `Draft` gains `toolCapabilitiesChosen: string[]` (`draftFrom`, `:176`, from `agent?.toolCapabilitiesChosen ?? []`); `buildAgentSaveBody` (`:284`) takes `opts.toolCapabilitiesChosen?: string[]` and adds it to the policy body only when defined. Research and troubleshoot bodies (`:288-290`) never carry it.
- `apps/web/src/components/settings/AiAgentForm.tsx` — `save` (`:182`) computes the list (Task W2.6) and passes it to `buildAgentSaveBody`.
- `apps/web/src/components/settings/aiAgents/AgentCreateFlow.tsx` — same in its `create` callback (`:177-210`).
- `apps/web/src/components/settings/AiAgentsPage.tsx` — row badge next to the inert badge (`:826-838`), `data-testid="ai-agent-new-ops-badge-<id>"`, `badgeClass('warning', { size: 'sm' })` (amber is "waiting", `apps/web/DESIGN.md` Status-Is-Status rule).
- Tests: `apps/web/src/components/settings/aiAgents/CapabilityPicker.test.tsx`, `capabilityModel.test.ts` (unchanged, must stay green through the re-export), `agentDraft.test.ts`, `apps/web/src/components/settings/AiAgentForm.test.tsx`, `apps/web/src/components/settings/aiAgents/AgentCreateFlow.test.tsx`, `apps/web/src/components/settings/AiAgentsPage.test.tsx`.
- `apps/web/src/locales/<8 locales>/settings.json` — new keys (proposed English below).

Docs and notes:
- `apps/docs/src/content/docs/features/ai-agents.mdx` — a short "Choosing what an agent may do" subsection: choosing a capability header grants every operation in it today; operations added to Breeze later are never granted automatically; the picker and the agents list say when a chosen capability has new operations; high-impact capabilities ask first.
- `docs/release-notes/next-release-draft.md` — bullet below.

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
    'Capability ids the operator chose in full at the last picker save. Non-authoritative: never merged, snapshotted or read by the guardrail; the picker uses it to offer operations added since.';
  ```
  It writes no rows, so no `set_config('breeze.scope', 'system', true)` and no partner-export pre-locks (those cover set-based row writes; `ai_agents` carries no partner-export trigger in `apps/api/migrations`).
- **RLS:** unchanged; the existing `ai_agents` policies cover the column.
- **Cascade / org merge:** `ai_agents` is already in `CORE_ORG_CASCADE_DELETE_ORDER` (`apps/api/src/services/tenantCascade.ts:308`) and has a custom org-merge handler (`apps/api/src/services/orgMergeRegistry.ts:816-829`) that disables colliding loser agents and repoints rows; the column rides along. No change to either list.
- **Export policy:** required, because a column was added to an org-cascade table: `tool_capabilities_chosen` → `excludedOpen` in `CORE_TENANT_EXPORT_POLICY` (`tenantExportPolicyRegistry.ts:130`). It is `text[]`, not `json`/`jsonb`/`bytea`, so the bucket rule does not force it; the spec puts it beside `tool_allowlist`.
- **Then:** `pnpm db:migrate && pnpm db:check-drift` against a local database, and `pnpm --filter @breeze/api test --run src/db/autoMigrate.test.ts src/db/migrationRlsScope.test.ts`.

### Tests first (red before green)

- [ ] **T2.1 Migration file.** `aiAgentsToolCapabilitiesChosen.migration.test.ts`: the file exists under the expected slug; contains `ADD COLUMN IF NOT EXISTS tool_capabilities_chosen text[] NOT NULL DEFAULT '{}'`; contains no `BEGIN;`/`COMMIT;`, no `INSERT`/`UPDATE`/`DELETE`. Red: no file.
- [ ] **T2.2 Shared rule.** `agentToolGrants.test.ts` on a synthetic catalog: partner row (no ceiling) holding every `tickets` operation → `chosenCapabilities` includes `tickets`; one missing → excluded; organization row whose ceiling lacks one `tickets` operation → chosen when every in-ceiling operation is held; a held out-of-ceiling (stale) operation → not chosen (mirrors `capabilityState` 'some'); a bare multi-action entry counts as holding every action; `flow__` tools are ignored by both functions; `newOperationsByCapability(['tickets'], …)` returns exactly the in-ceiling unheld `tickets` keys, nothing for unchosen capabilities and nothing outside the ceiling. Red: module absent. `apps/web/src/components/settings/aiAgents/capabilityModel.test.ts` must pass unchanged after the move.
- [ ] **T2.3 Shared validators.** Create without the field gives `[]`; update without it leaves it `undefined`; `'Tickets'`, `'tickets-1'`, `''` refused; 65 ids refused, 64 accepted. Red: field absent.
- [ ] **T2.4 API write and read.** `agentService.test.ts`: create stores the sorted, de-duplicated list; update without the field puts no `toolCapabilitiesChosen` key in `.set()`; update with `[]` clears; an id not in `AGENT_CAPABILITIES` throws `UnknownToolCapabilityError` before any write; research create stores `[]` whatever was sent; research and troubleshoot PATCH carrying the field are refused by their existing guards. `routes/aiAgents.test.ts`: GET returns `toolCapabilitiesChosen`; unknown id → `400` with `code: 'unknown_tool_capability'` and `unknown`; list rows carry `newOperationCount` (partner row chosen `tickets`, list missing one catalog operation → `1`; organization row with a baseline → counted against the baseline; organization row with no visible baseline → `null`; nothing chosen → `0`). `toolGrantReview.test.ts`: one ceiling read per distinct organization-row kind, none for partner rows. Red: none of it exists.
- [ ] **T2.5 Never authority (unit).** `effectivePolicy.test.ts`, beside the retired-model precedent (`:348`): `normalizeAgentPolicy` of a row carrying `toolCapabilitiesChosen: ['tickets']` returns no such key; `Object.keys(mergeAgentPolicies(p, o).effective).sort()` equals a frozen list of today's keys, and so do the provenance keys. Red: the frozen-key assertion is new; prove it bites by adding a dummy key to a local copy of the merge output once, then remove it, and say so in the PR body.
- [ ] **T2.6 Never authority (source scan).** `toolCapabilitiesChosenReaders.contract.test.ts`: walk `apps/api/src` (skip `*.test.ts`) for `toolCapabilitiesChosen` or `tool_capabilities_chosen`; the set of files must equal exactly `db/schema/aiAgents.ts`, `services/aiAgents/agentService.ts`, `services/aiAgents/researchAgentEdit.ts`, `services/aiAgents/toolGrantReview.ts`, `routes/aiAgents.ts`, `services/tenantExportPolicyRegistry.ts` (plus `services/fleetDesign/designerSetup.ts` if it needed the literal). The failure message says: this column is a picker record, never authority; a run, guardrail, release, admission, merge or snapshot path must not read it (spec §5.1). Precedent for a source-scan contract: `apps/api/src/services/deviceNoteWriteCallers.contract.test.ts`. Red: written first, the set is empty.
- [ ] **T2.7 Never authority, and the regression pin, on real Postgres.** `aiAgentEffectivePolicy.integration.test.ts`: insert a partner baseline and an organization override with `tool_capabilities_chosen = '{tickets}'`; `resolveEffectiveAgentSystem(orgId, kind)` returns an `effective` with no `toolCapabilitiesChosen` key and its JSON contains neither spelling. Then spec §9's regression pin with the column: the partner row holds every current `tickets` operation except X and has `tickets` chosen; `checkAgentGuardrails` on the resolved policy denies X with the allowlist reason; control: add X to the row, re-resolve, not that deny. Red: the column does not exist yet (insert fails).
- [ ] **T2.8 Round trip on real Postgres.** `aiAgents.routes.integration.test.ts`: POST with `toolCapabilitiesChosen: ['tickets','alerts_monitoring','tickets']` stores and returns `['alerts_monitoring','tickets']`; PATCH without it leaves it; PATCH with `[]` clears. This proves the `text[]` binding through postgres.js, which mocked Drizzle cannot.
- [ ] **T2.9 Export policy.** No new test code: after the migration, `apps/api/src/__tests__/integration/tenant-export-policy.integration.test.ts` ("classifies every live cascade table column exactly") is red until the registry line is added. Run it both ways; also run `tenantExportErasureRoundtrip.integration.test.ts`.
- [ ] **T2.10 Picker review row.** `CapabilityPicker.test.tsx`, using the W1 fixture style:
  - `chosenCapabilities={['tickets']}`, entries missing one `tickets` operation → the row shows `capability-new-ops-tickets` with "1 new operation, not granted" and a `capability-new-ops-review-tickets` button; Review expands the row and marks the new operation (`capability-new-op-<idSafe(key)>`); ticking it calls `onChange` with the key added and the notice is gone on rerender.
  - Not chosen → no notice. Partner ceiling `null` vs. an organization ceiling that lacks the operation → no notice in the second case.
  - Unticking any operation of a chosen capability calls `onChosenChange` without it, and no "new" notice appears for the operation just unticked.
  - Ticking a header to "all" calls `onChosenChange` with the id added; ticking the last missing operation individually to reach "all" does too.
  - Red: props and row absent.
- [ ] **T2.11 High-impact confirmation** (Task W2.7). Ticking the header of a `tone: 'high'` capability (today `author_scripts`, `security_response`, `backup_recovery`, `tenancy`, `agentToolCatalog.ts:35-57`; read `tone` from the catalog, never a hard-coded list) opens `ConfirmDialog` (`capability-high-impact-confirm`); Cancel → `onChange` not called; Confirm → `onChange` called with every in-ceiling operation, as an unconfirmed tick does today. From "some" to "all" also asks. Unticking a high header, ticking a standard header, ticking single operations and the Recommended button do not ask. Escape closes the dialog and leaves the drawer open (the drawer owns Escape, `AiAgentsPage.tsx:74`). Red: no dialog.
- [ ] **T2.12 Draft and save body.** `agentDraft.test.ts`: `draftFrom` carries `toolCapabilitiesChosen` (`[]` when the DTO lacks it); `buildAgentSaveBody` includes it only when `opts.toolCapabilitiesChosen` is defined; never for research or troubleshoot. `AiAgentForm.test.tsx`: the PATCH body carries the list from Task W2.6; when an organization row's ceiling fetch failed or has not resolved, the body has no `toolCapabilitiesChosen` key. **For owner option (a):** stored `['tickets']`, catalog grew, save without ticking → body excludes `tickets`. **For option (b):** the same save keeps `tickets`. Write only the case for the option the owner picked. `AgentCreateFlow.test.tsx`: create body carries the id after a header tick.
- [ ] **T2.13 List badge.** `AiAgentsPage.test.tsx`: a row with `newOperationCount: 2` shows `ai-agent-new-ops-badge-<id>` reading "2 new operations to review"; `0`, `null` or absent → no badge.

### Steps

- [ ] **W2.1 Shared.** Move the helpers, add `chosenCapabilities` / `newOperationsByCapability`, the validator field and the DTO fields (T2.2, T2.3).
- [ ] **W2.2 Migration and schema.** T2.1, then the SQL file, the Drizzle column, `pnpm db:migrate && pnpm db:check-drift`, the export-policy line (T2.9).
- [ ] **W2.3 API write path.** `UnknownToolCapabilityError`, validation, `scalarPolicyColumns`, research pin, designer literal, route mapping (T2.4).
- [ ] **W2.4 API read path.** `mapRow`, `toolGrantReview.ts`, list `newOperationCount` (T2.4).
- [ ] **W2.5 Authority pins.** T2.5, T2.6, T2.7, T2.8.
- [ ] **W2.6 Picker state and the save.** The picker holds a live chosen set for display: it starts from `chosenCapabilities`; a header tick to "all" or an individual tick that makes the capability "all" adds the id; unticking any of its operations (or its header) removes it; it reports through `onChosenChange`. The review row shows for capabilities in the live set. The forms compute what to send at save, only when the catalog is loaded and (for an organization row) the ceiling has resolved without failure; otherwise they send nothing and the stored value stays:
  - **option (a), as written in spec §5.4:** `toolCapabilitiesChosen: chosenCapabilities(lines(draft.toolAllowlist), catalog, ceiling)`.
  - **option (b):** `toolCapabilitiesChosen: draft.toolCapabilitiesChosen` (the live set).
  This is the only line that differs between the two options.
- [ ] **W2.7 High-impact confirmation.** In `toggleCapability` (`CapabilityPicker.tsx:222-232`): when the click would tick (state is not "all") and the capability's `tone` is `'high'`, open `ConfirmDialog` (`variant="warning"`) and run the existing tick on confirm. Nothing else in the toggle changes.
- [ ] **W2.8 List badge** (T2.13).
- [ ] **W2.9 Locales.** Add the keys to all 8 locales; plural keys follow each locale's existing `allowlistCapRefused_*` forms. Proposed English (the worker may tighten the wording; keep the meaning):
  - `aiAgentsPage.catalog.newOperations_one`: "{{count}} new operation, not granted"
  - `aiAgentsPage.catalog.newOperations_other`: "{{count}} new operations, not granted"
  - `aiAgentsPage.catalog.newOperationsReview`: "Review"
  - `aiAgentsPage.catalog.newOperationsHint`: "Added since this capability was chosen in full. Tick the ones this agent should have, then save."
  - `aiAgentsPage.catalog.newOperationTag`: "New"
  - `aiAgentsPage.catalog.highImpactConfirm.title`: "Grant all of {{capability}}?"
  - `aiAgentsPage.catalog.highImpactConfirm.message`: "{{capability}} is high impact: this agent will be able to propose every operation in it."
  - `aiAgentsPage.catalog.highImpactConfirm.confirm`: "Grant all"
  - `aiAgentsPage.newOperationsBadge_one`: "{{count}} new operation to review"
  - `aiAgentsPage.newOperationsBadge_other`: "{{count}} new operations to review"
- [ ] **W2.10 Docs and release note.**

### Commands

```bash
cd packages/shared && npx vitest run src/utils/agentToolGrants.test.ts src/validators/aiAgents.test.ts
cd apps/api && npx vitest run src/db/aiAgentsToolCapabilitiesChosen.migration.test.ts src/services/aiAgents/agentService.test.ts src/routes/aiAgents.test.ts src/services/aiAgents/effectivePolicy.test.ts src/services/aiAgents/toolGrantReview.test.ts src/services/aiAgents/toolCapabilitiesChosenReaders.contract.test.ts src/services/aiAgents/agentToolGrants.contract.test.ts src/db/autoMigrate.test.ts src/db/migrationRlsScope.test.ts
# integration (real Postgres + Redis; tear down afterwards)
pnpm test-stack up
cd apps/api && pnpm test:integration src/__tests__/integration/aiAgentEffectivePolicy.integration.test.ts src/__tests__/integration/aiAgents.routes.integration.test.ts src/__tests__/integration/tenant-export-policy.integration.test.ts src/__tests__/integration/tenantExportErasureRoundtrip.integration.test.ts src/__tests__/integration/orgMergeRegistry.integration.test.ts
pnpm test-stack down
cd apps/web && npx vitest run src/components/settings/aiAgents/CapabilityPicker.test.tsx src/components/settings/aiAgents/capabilityModel.test.ts src/components/settings/aiAgents/agentDraft.test.ts src/components/settings/AiAgentForm.test.tsx src/components/settings/aiAgents/AgentCreateFlow.test.tsx src/components/settings/AiAgentsPage.test.tsx src/lib/i18n/keyUsage.test.ts
# before the PR: whole API unit suite (orgMerge.test.ts and the registry contracts fail only there), web suite, typechecks
cd apps/api && npx vitest run
cd apps/web && npx vitest run
```

### CI notes

- The export-policy suites (`tenant-export-policy.integration.test.ts`, `tenantExportErasureRoundtrip.integration.test.ts`) fail only under **Integration Tests**, never Test API. A green Test API run says nothing about the missing registry line.
- `Check Migrations` replays every migration on Postgres 16 and 18 and runs drift; a migration that sorts before the newest one on `main` fails the naming check. Re-run the naming command just before enqueueing.
- PR base must be `main`. A stacked PR runs no CI; if one is ever needed, `gh workflow run CI --ref <branch>`.
- New English keys without the other 7 locales fail the web locale tests.

### Release note (W2)

- **API clients: AI agents gain `toolCapabilitiesChosen`** (`string[]`, capability ids) on every agent response, and list rows gain `newOperationCount` (`number | null`). `POST /ai/agents` and `PATCH /ai/agents/:id` accept an optional `toolCapabilitiesChosen`; an id that is not a capability answers `400 unknown_tool_capability`. A client that never sends it is unaffected: create stores `[]` and update leaves the stored value alone. It records which capabilities the operator chose in full, so Settings → AI Agents can show "N new operations, not granted" when Breeze adds operations to a capability. It grants nothing; `toolAllowlist` is still the agent's only authority. Research and troubleshoot agent edits refuse the field like any other non-editable field.
- **Self-hosters:** one migration adds `ai_agents.tool_capabilities_chosen` with a constant default (no table rewrite on supported Postgres versions). The column is excluded from tenant data exports.
- **Settings → AI Agents:** ticking the header of a high-impact capability (Author scripts, Security response, Backup and recovery, Tenancy; names as the picker shows them) now asks for a one-line confirmation.

### Not in this wave

Notifications about new operations (spec decision 4); a catalog check on write (#13197); rewriting bare entries (#13198); several agents per kind; audit rows recording allowlist contents; any change to the guardrail, the merge or the snapshot.

---

## Verified / Inferred / Not checked

**Verified** (read on `e0c6e0cc3f` in this worktree): every file and line cited in this plan, including the constant and its four schema uses (`validators/aiAgents.ts:24,309,368,395`), every reader of the constant (`rg AI_AGENT_TOOL_ALLOWLIST_MAX`: the picker, `agentErrors.ts`, `aiOperatorWorkflows.ts` and tests), the Recipe Card literal now at `RecipeCard.tsx:137` (the spec said `:136`; corrected in the spec), `MAX_AGENT_FLOW_TOOLS` being module-private at `agentFlowTools.ts:36`, the guardrail order and allowlist check (`aiGuardrails.ts:4000-4086`), `normalizeAgentPolicy` copying named fields only, the list route's `hasPartnerBaseline` batching, the troubleshoot and research edit guards, the export-registry entry, the org-merge custom handler, the cascade entry, the newest migration name on 2026-12-04, the `text[]` Drizzle precedent, `ConfirmDialog` and ui-coherence rule 14, and that `next-release-draft.md` is the release-note home.

**Inferred:** that `ADD COLUMN … DEFAULT '{}'` is metadata-only (Postgres 11+ behaviour for a constant default); that a nested `ConfirmDialog` stacks above the agent `Drawer` and that Escape reaches the dialog first (the worker proves it in T2.11); that no T1.4 operation is denied before the allowlist (if some are, T1.4 lists them explicitly); that the list route can afford one ceiling read per organization-row kind.

**Not checked:** the catalog counts (429 mutating operations, 143 tools, 16 capabilities), the 307 exposed tool names and the 13,195-byte size all come from #13146 and the Codex run in the spec, not from a run here (this worktree has no installed dependencies); I ran no tests, no typecheck and no migration. Whether any recipe tool has more than one action (relevant to #13198, not to this plan). Production row counts and sizes of `ai_agent_runs`.
