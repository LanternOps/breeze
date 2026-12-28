---
tracking_issue: LanternOps/breeze#14653
spec: docs/superpowers/specs/web-ui/2026-12-19-multi-select-non-device-lists-spec.md
issue: LanternOps/breeze#7947
---

# Multi-select and Bulk Actions on Lists That Are Not Devices: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended)
> or superpowers:executing-plans to implement one wave of this plan task by task. Read the spec, the
> global sections of this plan, and then your wave. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Software Inventory titles, Scripts, Flows, Monitors and Backup jobs move onto the shared
list (`ObjectList`) and gain row selection, "select all N matching" and a bulk bar, backed by one
`POST /<resource>/bulk` contract; an approved software title becomes permitted, not required.

**Architecture:** W1 puts the contract in `packages/shared` (result type, caps, the one software rule
schema), makes Approve write a `permittedOnly` rule that the evaluator does not ask for, and adds the
Software Inventory status filter, `/query/targets` and `/bulk`. The web ports the titles table first
(W2, no API change) so #8959 can add its actions to the registry early, then adds selection and bulk
(W3). The other four pages follow, each an API part and a web part.

**Tech stack:** Hono/TypeScript API, PostgreSQL + Drizzle under forced RLS, Zod in `packages/shared`,
Astro + React islands, Vitest (unit, integration, web jsdom), Playwright.

**Spec:** `docs/superpowers/specs/web-ui/2026-12-19-multi-select-non-device-lists-spec.md` (rulings
OD-1 to OD-10 in §7, 2026-12-19). § numbers below refer to it.

**Written against:** `origin/main` at `0f2244aa67` (2026-12-19). Re-check every `path:line` before
editing; lines drift.

**Evidence labels.** **verified**: the plan author re-read the code at that revision. **reported**: a
read-only exploration pass cited `path:line` and the author did not re-read it. **not checked**: an
assumption the wave confirms before relying on it. Web paths are relative to `apps/web/src/`, API
paths to `apps/api/src/`, unless they start with `apps/`, `packages/` or `docs/`.

**Read before any wave:** `CLAUDE.md`, `docs/agents/ui-coherence.md` (web parts, all of it),
`apps/web/DESIGN.md` (Tables; Dialogs, Drawers & Menus), `docs/agents/testing.md`,
`docs/agents/tenancy-rls.md`, `apps/api/migrations/README.md` (W4), and the shared list plan's C4, C5
and C7 (`docs/superpowers/plans/web-ui/2026-12-11-shared-list-component.md`).

## Global Constraints

- **No tenancy change** (spec §5). No new table, no new column, no RLS policy change, no cascade,
  merge or export registration. `software_policies.rules` is already `excludedOpen`
  (`services/tenantExportPolicyRegistry.ts:1028`, verified). A wave that finds it needs a table stops
  and amends this plan under `docs/agents/tenancy-rls.md` first.
- **Bulk contract (spec §4.2).** `POST /<resource>/bulk { action, ids, ...params }`, zod discriminated
  by `action`; 200 once request-level checks pass, body `BulkActionResult` (C1). Request-level checks
  in this order: permission and scope of the per-row action; `requireMfa()` where the row route has it;
  the row route's page-level gates; schema, cap and body limit. An id the caller cannot see is
  `skipped` with `NOT_FOUND`, the same whether missing or out of scope.
- **Per item:** separate rows go through `runBulkItems` (C4): one short RLS transaction per item, in
  sequence, never in a `Promise.all`. Software titles are one transaction for the batch (C3).
- **Audit (OD-6 A):** the per-row audit stays, one per changed item, with `details.batchId` shared by
  the request. No summary row.
- **Caps** come from `packages/shared/src/constants/bulkActionCaps.ts` (C1), read by the zod `.max()`
  and by the web `maxTargets`. `BULK_ID_LIMIT` (`packages/shared/src/constants/index.ts:188`) is
  billing's and is not used.
- **Request path** under `withDbAccessContext`. A caught query failure is isolated with
  `withDbTransaction`, catch outside it.
- **Web:** every mutation through `runAction`; selection and filters in `window.location.hash` through
  `ObjectList`'s own URL state; overlays are `Dialog`, `ConfirmDialog`, `Drawer`; every new interactive
  element carries a `data-testid`; no page draws its own row checkboxes (the W2 guard).
- **Locales:** every new or removed `en` key changes in all 8 locales (`de-DE en es-419 fr-CA fr-FR
  it-IT pt-BR tr-TR`, reported). Skip-code labels live in each page's own namespace; new API error
  codes go in `packages/shared/src/constants/errorCodes.ts` and `errors.json` in every locale.
- **Copy:** keep today's row labels (Approve, Deny, Clear). New copy uses "Organization", "Flow",
  "Configuration policy" (`ui-coherence.md` §2). "Permitted, not required" names the OD-1 flag.
- **Guard baselines are shrink-only.** A wave that removes a hand-written part from a baselined file
  removes the file from that baseline in the same PR.
- **PR statement:** every web PR carries the `ui-coherence.md` §6 statement.
- **Public repository:** no person, customer or company names, hosts or IPs in code, tests, commits
  or PR bodies.
- After the last commit of an API part, run the **whole** API unit suite through the heavy wrapper:
  `scripts/dev/heavy -- bash -c 'cd apps/api && npx vitest run'`. Several registry contracts fail only
  in the full run.

## Review Focus

1. **"All matching" where the filter's set changes between count and confirm** (a title cleared by
   someone else, a new title reported, the set crossing 1,000). The confirm shows the server's counts
   at resolution; over the cap the action is disabled with its reason; no keys are returned over the
   cap. (W1 Task 5, W3 Task 3)
2. **Two titles that differ only in case or a null vendor** (`Zoom` / `zoom`, vendor `null` / `""`).
   One key, one rule, one status; a re-run is `unchanged`. (W1 Tasks 1 and 3)
3. **Switching organization while the bulk dialog is open.** The write lands in the organization the
   user confirmed (`orgIdOverride`, `stores/auth.ts:1654`, spec-cited), or nothing is written. (W3
   Task 4)
4. **A policy edited in the editor after W1:** a permitted rule survives a save of the Default
   Allowlist, a permitted rule in a policy switched to blocklist is refused, and the AI tool cannot
   strip or smuggle the flag. (W1 Task 2, W3 Task 5)
5. **A per-row refusal inside a batch** (a system script, a flow that was published, a job already
   finished) never aborts the others and never shows as success. (W5a to W8a, each Task 1)

---

## Waves

Parts of one wave run **in parallel off `main`**; none is stacked. "Merges after" is a merge-order gate,
not a base branch.

| Wave | Scope | Area | Tier | Depends on (merged) | Migration |
|---|---|---|---|---|---|
| W1 | Shared contract and rule schema; `permittedOnly` through every rule reader; Approve and Block take the title off the other list; first-creation lock; status filter; `/query/targets`; `/bulk`; `runBulkItems`; shared list plan line | API + shared + docs | Opus | none | no |
| W2 | Software Inventory titles on `ObjectList` (server source, today's endpoint), title action registry with today's row actions, Clear through `runAction`; generic skip reason; bulk result toast helper; `no-new-handwritten-selection` guard | web | Opus | none | no |
| W3 | Software Inventory selection, "all matching", bulk bar, status filter, organization pin; "Permitted, not required" in the policy editor; Playwright | web | Opus | W1, W2 | no |
| W4 | Existing approvals marked permitted (owner question Q1; cancelled if C) | API (migration) | Opus | W1 | yes, if A or B |
| W5a / W5b | Scripts: `POST /scripts/bulk` / port with static source | API / web | Opus / Sonnet | W1 / W2, W5a | no |
| W6a / W6b | Flows: `POST /flows/bulk` / port | API / web | Opus / Sonnet | W1 / W2, W6a | no |
| W7a / W7b | Monitors: `POST /monitor-definitions/bulk` / port | API / web | Opus / Sonnet | W1 / W2, W7a | no |
| W8a / W8b | Backup jobs: `POST /backup/jobs/bulk` / port | API / web | Opus / Sonnet | W1 / W2, W8a | no |

The web parts W5b to W8b are Sonnet sessions because they consume the shared list and touch no
`components/shared/list/` file; any task in them that edits a shared list file is out of scope and
stops. Branches: `feature/7947-multi-select-non-device-lists/wave-<sub-issue#>`; PR body
`Closes #<sub-issue#>`.

## Sequencing and gates

1. **W1 and W2 start at once.** They are file-disjoint: W1 owns `apps/api`, `packages/shared` and one
   docs line; W2 owns `apps/web` only and reads today's `GET /software-inventory`. W2 merges on its own,
   with no API dependency, which is what unblocks #8959's web wave (below).
2. **W3** starts after W2 merges and may start before W1 merges: it builds against C1 and C3 with
   mocked `fetchWithAuth`, and if it needs an unmerged shared file it copies it verbatim
   (`git show origin/<W1 branch>:packages/shared/src/types/bulkActions.ts`). W3 merges after W1.
3. **W4** waits for the owner's answer to Q1 and for W1 to merge. Aim to merge it before the release
   that carries W1, so customers see one change. If the answer is C, cancel W4.
4. **W5a to W8a** start after W1 merges, all four at once (file-disjoint: each owns its route file and
   its tests; caps and code unions were fixed in W1). **W5b to W8b** each start after W2 merges and
   merge after their own `a` part; they may start before it, against C1 with mocked fetch.
5. `pnpm test` runs neither RLS nor integration suites. W1, W4, W5a to W8a run `pnpm test-stack up`,
   the named integration files, then `pnpm test-stack down`.
6. Every PR targets `main`, so CI runs. A plain branch based on a sibling gets no CI; do not stack.
7. #7947 is done when W8b merges (OD-10 A). Alerts move with the page review (ui-coherence D8).

## Coordination with #8959 (Software Inventory remove)

#8959 (spec `docs/superpowers/specs/vuln-patch/2026-12-19-software-inventory-remove-spec.md`, branch
`spec/8959-software-inventory-remove`, verified) adds to the titles list "Remove from devices", "Keep
removing", "Stop removing", a status line under the badge, and a per-rule `autoRemove` flag on
blocklist rules (its §4.2, §4.3, waves W2 and W4).

- **Web extension points (W2 creates them):** `components/software/titles/registry.ts` exports
  `SOFTWARE_TITLE_ACTION_PROVIDERS` and `SOFTWARE_TITLE_STATUS_LINES` (C5). #8959's web wave adds one
  provider file and one status-line file and appends one line to each array. It does not edit
  `SoftwareInventory.tsx`, `titles/policyListActions.tsx` or `titles/columns.tsx`. Its row menu needs no
  `ActionMenu` move of its own: the port already draws the shared row menu.
- **Rule keys (W1 creates the file):** `packages/shared/src/validators/softwarePolicyRules.ts` (C2). This
  feature puts `permittedOnly` in the block marked `// Allowlist-only keys (#7947)`; #8959 puts
  `autoRemove` in the block marked `// Blocklist-only keys (#8959)`, and each adds one line to
  `MODE_ONLY_RULE_KEYS`. The route schema (`routes/softwarePolicies.ts:57-64`), the AI tool schema
  (`services/aiToolSchemas.ts:2061-2068`) and the normalizer (`services/softwarePolicyService.ts:319-350`)
  read this file after W1, so #8959's W4 edits the normalizer at its own marked line and the shared file,
  not three schemas. `PolicyForm.tsx` keeps a form schema of its own: W3 adds the allowlist checkbox;
  #8959 adds the blocklist toggle in the blocklist branch.
- **Order:** W2 has no dependency and should be dispatched first. If #8959's web wave is ready earlier, it
  waits for W2 only; it does not wait for W1 or W3. #8959's W4 waits for W1 (the shared rule file).

## Migration slots

Newest committed migration at `0f2244aa67`: `2027-02-23-100300-patch-version-holds.sql` (verified).

- W4 only: `2027-02-24-100300-software-approvals-permitted.sql`. Re-check the newest name on
  `origin/main` before enqueue and rename to sort after it (#8959's W1 and W3 add migrations too).

Rules: idempotent; no inner `BEGIN;`/`COMMIT;`; it writes rows, so
`SELECT set_config('breeze.scope', 'system', true);` first; row counts reported with
`GET DIAGNOSTICS` and `RAISE WARNING`; then `pnpm db:check-drift`. No other wave has a migration.

## Contracts between waves

### C1. Shared bulk types and caps (W1)

`packages/shared/src/types/bulkActions.ts` (create, exported from the types barrel):

```ts
export type BulkItemOutcome = 'succeeded' | 'unchanged' | 'skipped' | 'failed';
export interface BulkActionResult<Id, Code extends string> {
  batchId: string;
  total: number; succeeded: number; unchanged: number; skipped: number; failed: number;
  skippedReasons: Partial<Record<Code, number>>;
  results: Array<{ id: Id; outcome: BulkItemOutcome; code?: Code }>;
}
export interface SoftwareTitleKey { name: string; vendor: string | null }
export type SoftwareTitleBulkAction = 'approve' | 'deny' | 'clear';
export type SoftwareTitleBulkCode = 'NOT_FOUND' | 'GOVERNED_BY_OTHER_POLICY' | 'MOVED_FROM_OTHER_LIST';
export type ScriptBulkCode = 'NOT_FOUND' | 'SYSTEM_SCRIPT_READ_ONLY' | 'PARTNER_WIDE_FORBIDDEN' | 'ACTIVE_EXECUTIONS';
export type FlowBulkCode = 'NOT_FOUND' | 'PARTNER_WIDE_FORBIDDEN' | 'VERSION_CONFLICT' | 'ALREADY_ENABLED'
  | 'NOT_ENABLED' | 'FLOW_HAS_HISTORY' | 'VALIDATION_FAILED';
export type MonitorBulkCode = 'NOT_FOUND' | 'OWNERSHIP_FORBIDDEN' | 'MONITOR_HAS_DEPENDENTS';
export type BackupJobBulkCode = 'NOT_FOUND' | 'SITE_DENIED' | 'NOT_CANCELABLE' | 'STOP_SIGNAL_NOT_SENT';
export type SoftwareTitleSkipReason = 'excluded' | 'alreadyApplied';
```

`code` on a `succeeded` or `unchanged` item is informational (`GOVERNED_BY_OTHER_POLICY` on a Clear,
`MOVED_FROM_OTHER_LIST` on an Approve that took the title off the Default Blocklist,
`STOP_SIGNAL_NOT_SENT` on a cancel). Every code union is fixed here so W5a to W8a never edit a shared
file; a wave that needs another code adds it to its own union in its own PR and says so.

`packages/shared/src/constants/bulkActionCaps.ts` (create): `SOFTWARE_TITLE_BULK_MAX = 1000`,
`SCRIPT_BULK_MAX = 200`, `FLOW_BULK_MAX = 200`, `MONITOR_BULK_MAX = 200`, `BACKUP_JOB_BULK_MAX = 200`
(spec §4.2, OD-4 A).

### C2. The software rule schema (W1)

`packages/shared/src/validators/softwarePolicyRules.ts` (create):

- `softwarePolicyRuleSchema`: today's keys from `routes/softwarePolicies.ts:57-64` (name 1..500, vendor
  1..200, minVersion and maxVersion 1..100, catalogId uuid, reason 1..1000), then two marked blocks:
  `// Allowlist-only keys (#7947)` with `permittedOnly: z.boolean().optional()`, and
  `// Blocklist-only keys (#8959)`, empty.
- `MODE_ONLY_RULE_KEYS: Readonly<Record<string, 'allowlist' | 'blocklist'>> = { permittedOnly: 'allowlist' }`.
- `ruleKeyModeIssues(mode, rules): Array<{ index: number; key: string }>`: every rule that carries a
  key of `MODE_ONLY_RULE_KEYS` with a true value under another mode. Generic; #8959 adds no code here.
- `type SoftwarePolicyRule = z.infer<typeof softwarePolicyRuleSchema>`; `db/schema/softwarePolicies.ts:25-32`
  becomes `export type SoftwarePolicyRuleDefinition = SoftwarePolicyRule` (db/schema already imports
  `@breeze/shared`, verified in `db/schema/ai.ts`).

API error code `SOFTWARE_RULE_KEY_MODE_MISMATCH` (400) in `errorCodes.ts` and `errors.json` × 8.

### C3. Software Inventory API (W1)

- `GET /software-inventory` gains `policyStatus` (repeatable: `no_policy | allowed | blocked | audit`)
  and each row gains `allowedRequired: boolean` (true when the title's winning status is `allowed` from
  a rule without `permittedOnly`). Order gains the tie-breaker `LOWER(name), LOWER(COALESCE(vendor,''))`
  in the sort's direction. Status precedence where several active policies name a title: blocked, then
  allowed, then audit; the badge and the filter read the same CTE.
- `POST /software-inventory/query/targets { query, excluded, action }` with
  `query = { orgId, siteId?, search?, vendor?, policyStatus? }`, `excluded: SoftwareTitleKey[]` (max 1,000),
  `action: SoftwareTitleBulkAction`. Answers `MatchingResolution<SoftwareTitleKey, SoftwareTitleSkipReason>`
  (C5): at most `SOFTWARE_TITLE_BULK_MAX + 1` titles read; `alreadyApplied` counts titles the action
  would not change (approve: on the Default Allowlist with `permittedOnly` and not on the Default
  Blocklist; deny: on the Default Blocklist and not on the Default Allowlist; clear: on neither).
- `POST /software-inventory/bulk { action, titles: SoftwareTitleKey[] }`, `?orgId=` required in effect
  (one resolved organization). Body `BulkActionResult<SoftwareTitleKey, SoftwareTitleBulkCode>` plus the
  row action's `overrides` and `defaultConfigPolicyLink` fields. A placement refusal is 409 for the whole
  request with nothing written. Each title is read again in the organization's inventory under RLS;
  a title not found there is `skipped` `NOT_FOUND` (spec §4.2), so a key
  taken from another organization's list writes nothing.
- The row routes `/approve`, `/deny`, `/clear` keep their request and response shapes; their effect
  changes as C3a says.

**C3a. One write path.** `applyDefaultListChange(tx, { orgId, action, titles, actor, batchId })` in
`services/softwareInventoryDefaultLists.ts` (create) is called by the row routes (one title) and by
`/bulk`: takes `pg_advisory_xact_lock(hashtext('software-default-lists:' || orgId))`, runs the placement
check, locks the default lists `FOR UPDATE` ordered by name (Allowlist before Blocklist), applies every
title, bumps `approvalGeneration` once per changed list, re-links once, and returns per-title outcomes.
Approve writes `{ name, vendor, permittedOnly: true }` or sets the flag on an existing rule, and removes
the title from the Default Blocklist. Deny removes it from the Default Allowlist. Clear removes it from
both. Matching is `LOWER(name)` and `LOWER(COALESCE(vendor, ''))`, as today (`softwareInventoryPolicy.ts:460-463`, verified).

### C4. API bulk helper (W1)

`apps/api/src/lib/bulkOps.ts` gains:

```ts
export class BulkItemRefusal<Code extends string> extends Error {
  constructor(public readonly code: Code, message?: string);
}
export function runBulkItems<Id, Code extends string>(
  ctx: DbAccessContext,
  items: Id[],
  key: (id: Id) => string,
  perItem: (id: Id) => Promise<{ outcome: 'succeeded' | 'unchanged'; code?: Code }>,
): Promise<BulkActionResult<Id, Code>>;
```

Same isolation as `runBulkIsolated` (`lib/bulkOps.ts:78-92`, reported): outside the request context, one
`withDbAccessContext` transaction per item, in sequence. A thrown `BulkItemRefusal` is `skipped` with
its code; anything else is `failed` with no code and is logged with `safeErrorMessage`. Duplicate keys
are folded before the loop. Route handlers that answer with `c.json` today turn each refusal into a
thrown `BulkItemRefusal` (reported: scripts, backup and flows do not throw today).

### C5. Web: generic matching resolution and the title registry (W2)

- `components/shared/list/types.ts`: `MatchingResolution<Id = string, Skip extends string = MatchingSkipReason>`
  with `skipped: Partial<Record<Skip, number>>`. Device callers compile unchanged.
- `components/shared/list/bulkResultToast.ts` (create): `bulkResultMessage(result, labels): { type, message, details }`
  turns a `BulkActionResult` into one `runAction` outcome: success when nothing was skipped or failed,
  warning otherwise, with a details list of skipped and failed items by code label.
- `components/software/titles/` (create):
  - `types.ts`: `SoftwareTitleRow` (today's row plus `allowedRequired?`), `SoftwareTitleQuery`
    (`{ orgId: string | null; siteId?: string; search?: string; policyStatus?: PolicyStatus[]; sort }`),
    `titleRowId(row) = JSON.stringify([row.name, row.vendor ?? ''])` and `titleKeyFromRowId(id)`.
  - `registry.ts`: the two extension points.
    ```ts
    export interface SoftwareTitleActionContext {
      scope: 'all' | 'org'; orgId: string | null; siteId: string | null;
      refresh(): void; openPolicies(prefill: { name: string; vendor?: string; mode?: string }): void;
    }
    export type SoftwareTitleActionProvider = (ctx: SoftwareTitleActionContext) => {
      actions: ObjectAction<SoftwareTitleRow, SoftwareTitleQuery>[];
      element?: ReactNode; // a dialog the provider owns, rendered once by the page
    };
    export const SOFTWARE_TITLE_ACTION_PROVIDERS: readonly SoftwareTitleActionProvider[] = [
      usePolicyListTitleActions, useCreatePolicyTitleAction,
    ];
    export const SOFTWARE_TITLE_STATUS_LINES: ReadonlyArray<(row: SoftwareTitleRow) => ReactNode | null> = [];
    ```
    Providers are hooks, called in array order every render (the array is a module constant, so the
    order is stable). The page renders each provider's `element` and, under the badge, each non-null
    status line.
  - `source.ts`, `columns.tsx`, `policyListActions.tsx`, `createPolicyAction.ts`, `targets.ts` (W3).

## CI map

| Job | Catches in this feature |
|---|---|
| Check Migrations | W4: naming, replay on Postgres 16 and 18, drift |
| Test API | route and service tests; `migrationRlsScope.test.ts` (W4); `migrationPartnerExportLocks.test.ts` (W4); full-suite registry contracts; `errorCodes` users |
| Integration Tests | `softwareInventoryBulk.integration.test.ts`, `softwareInventoryStatusFilter.integration.test.ts`, `softwarePolicyPermitted.integration.test.ts` (W1); `softwareApprovalsPermittedMigration.integration.test.ts` (W4); `scriptsBulk`, `flowsBulk`, `monitorDefinitionsBulk`, `backupJobsBulk` integration files (W5a to W8a). These never fail in Test API. |
| Test Shared | `softwarePolicyRules.test.ts`, `softwareInventoryBulk.test.ts`, `bulkActionCaps.test.ts` |
| Test Web | component tests; guard tests (`no-*.test.ts`); `localeParity.test.ts`; `translationCoverage.test.ts`; `no-silent-mutations.test.ts` |
| Lint | `.github/scripts/unit-always-tests.txt` for the new guard test (it reads files) |
| Playwright | `e2e-tests/tests/software-inventory-bulk.spec.ts` (W3) |

## Guard baselines per wave

From `apps/web/src/lib/__tests__/baselines/` (verified 2026-12-19):

| Wave | File | Baseline that shrinks |
|---|---|---|
| W2 | none in a baseline today (`SoftwareInventory.tsx` is in none, verified by grep) | the new `no-new-handwritten-selection.txt` starts with today's offenders |
| W5b | `components/scripts/ScriptList.tsx` | `no-locale-date-time.txt:35` (reported), if the port drops its local formatter |
| W5b | `components/scripts/ScriptsPage.tsx` | `no-fixed-inset-overlay.txt:56` (reported), only if its overlay is replaced |
| W7b | `components/monitoring/MonitorsListPage.tsx` | `no-handwritten-tablist.txt:13` (reported), if its view tabs move to the shared strip |
| W6b, W8b | `FlowsPage.tsx`, `BackupJobList.tsx` | none (reported: in no baseline) |

---

## W1: Software Inventory API and the shared contract

**Goal:** C1 to C4 on `main`; Approve means permitted; both default lists stay exclusive; titles can be
filtered by status and changed in bulk.

**Files:** create `packages/shared/src/types/bulkActions.ts`, `constants/bulkActionCaps.ts`,
`validators/softwarePolicyRules.ts`, `validators/softwareInventoryBulk.ts` (+ tests, barrels);
modify `packages/shared/src/constants/errorCodes.ts`, `apps/web/src/locales/*/errors.json`;
modify `apps/api/src/db/schema/softwarePolicies.ts`, `routes/softwarePolicies.ts`,
`services/softwarePolicyService.ts`, `services/softwarePolicyServiceRules.ts`,
`services/softwarePolicyInstallPreview.ts`, `services/aiToolSchemas.ts`, `services/aiToolsCompliance.ts`,
`services/softwareInventoryPolicy.ts`, `services/softwarePolicyCoverage.ts`,
`services/aiToolsSoftwareInventory.ts`, `services/softwareInventoryReads.ts`, `routes/softwareInventory.ts`,
`middleware/bodyLimit.ts` (only if Task 6 needs it), `lib/bulkOps.ts`; create
`services/softwareInventoryDefaultLists.ts`, `services/softwareInventoryTargets.ts`,
`routes/softwareInventoryBulk.ts` (+ tests) and the three integration files in the CI map; modify
`docs/superpowers/plans/web-ui/2026-12-11-shared-list-component.md` (one line).

### Task 1: Shared contract (C1, C2) (Sonnet)

- [ ] Red, `packages/shared/src/validators/softwarePolicyRules.test.ts`: `accepts today's rule shape`;
  `accepts permittedOnly on a rule`; `ruleKeyModeIssues flags permittedOnly under blocklist and audit`;
  `ruleKeyModeIssues ignores permittedOnly false`; `every MODE_ONLY_RULE_KEYS key is a schema key`;
  `rejects a 501-character name`.
- [ ] Red, `validators/softwareInventoryBulk.test.ts`: `accepts 1000 titles` and `rejects 1001`;
  `rejects an empty titles array`; `rejects an unknown action`; `vendor null and "" are one key after
  normalization` (`normalizeTitleKey`: trims name, maps `""` to `null`); `targets rejects 1001 excluded`;
  `policyStatus accepts each of the four values and rejects others`.
- [ ] Red, `constants/bulkActionCaps.test.ts`: each cap equals its spec value (1000, 200, 200, 200, 200).
- [ ] Implement C1 and C2; `SoftwarePolicyRuleDefinition` aliases the shared type; error code
  `SOFTWARE_RULE_KEY_MODE_MISMATCH` in `errorCodes.ts` and `errors.json` × 8.
- [ ] Run `cd packages/shared && npx vitest run src/validators/softwarePolicyRules.test.ts src/validators/softwareInventoryBulk.test.ts src/constants/bulkActionCaps.test.ts`: PASS.
- [ ] Commit `feat(shared): bulk action contract and one software rule schema (#7947 W1)`.

### Task 2: `permittedOnly` through every rule reader (Opus)

Twelve API files read `software_policies.rules` (grep at `0f2244aa67` for `.rules` reads, the normalizer
and the evaluator, verified), and four more places take rules as input or write them: the install
preview, the AI tool schema, the inventory writes and `PolicyForm.tsx`. W1 changes five of the twelve
(`routes/softwarePolicies.ts`, `softwarePolicyService.ts`, `softwarePolicyServiceRules.ts`,
`aiToolsCompliance.ts`, and `softwareInventoryReads.ts` in Task 4) plus the install preview, the AI
schema, the inventory writes (Task 3) and the type; W3 changes `PolicyForm.tsx`. This task's rows:

| Reader | Change |
|---|---|
| `routes/softwarePolicies.ts:57-64`, create `:287`, update `:675` | schema from C2; `ruleKeyModeIssues` against the resulting mode (payload mode, else the stored one) → 400 `SOFTWARE_RULE_KEY_MODE_MISMATCH`; also on an update that changes only the mode |
| `services/softwarePolicyService.ts:319-350` normalizer | carries `permittedOnly: true` (drops false), on the line after `reason`; #8959 adds its key after it |
| `services/softwarePolicyService.ts:458-476` allowlist `missing` loop | skips a rule with `permittedOnly` |
| `services/softwarePolicyServiceRules.ts:122+` `applyServiceRules` | skips a rule with `permittedOnly` (no `not_running` or `service_unverified` for a permitted title) |
| `services/softwarePolicyInstallPreview.ts:56-62` | leaves permitted rules out of the catalog ids |
| `services/aiToolSchemas.ts:2061-2068`, `services/aiToolsCompliance.ts:294, :455` | the AI rule schema is `softwarePolicyRuleSchema`; create and update run `ruleKeyModeIssues` |
| `db/schema/softwarePolicies.ts:25-32` | Task 1 alias |

Unchanged, checked: `services/softwareInventoryReads.ts` (Task 4 owns it), `jobs/softwareComplianceWorker.ts`
and `jobs/softwareRemediationWorker.ts` (they read rules through the normalizer and act on violations),
`services/securityAgents/*` (generated policies never carry the flag), `services/pamBridge.ts` and
`services/configPolicyExecutableRules.ts` (read `rules.executable` only). `ComplianceDashboard.tsx` reads
violations, not rules, and needs no change.

- [ ] Red, `services/softwarePolicyService.test.ts`: `an allowlist rule with permittedOnly never yields
  missing`; `a permittedOnly rule still makes its installed title authorized`; `a required rule beside it
  still yields missing`; `the normalizer keeps permittedOnly true and drops false`.
- [ ] Red, `softwarePolicyServiceRules.test.ts`: `a permittedOnly rule with a catalog id adds no
  not_running violation`. `softwarePolicyInstallPreview.test.ts`: `a permittedOnly rule with a catalog id
  contributes no eligible device`.
- [ ] Red, route tests in `routes/softwarePolicies.test.ts` (existing file, verify name): `create blocklist
  with permittedOnly is 400 SOFTWARE_RULE_KEY_MODE_MISMATCH`; `update mode to blocklist on a policy whose
  stored rules carry permittedOnly is 400`; `a saved allowlist keeps permittedOnly`. AI: `manage_software_policy
  update keeps permittedOnly` and `create audit with permittedOnly is refused`.
- [ ] Red, integration `softwarePolicyPermitted.integration.test.ts` (real Postgres, compliance worker
  pass): a Default Allowlist with one permitted and one required rule, two devices, one with neither title:
  that device has one `missing` violation, not two; `installRemediationStatus` is not set by the permitted
  rule.
- [ ] Implement; run the unit files above and
  `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/softwarePolicyPermitted.integration.test.ts`
  with `pnpm test-stack up` first.
- [ ] Commit `feat(api): an approved software title is permitted, not required (#7947 W1)`.

### Task 3: One write path for the default lists (Opus)

- [ ] Red, `services/softwareInventoryDefaultLists.test.ts` (Drizzle mocked): `approve writes
  permittedOnly on a new rule`; `approve sets permittedOnly on an existing rule without it and reports
  succeeded`; `approve of a permitted title not on the blocklist is unchanged`; `approve removes the title
  from the Default Blocklist and reports MOVED_FROM_OTHER_LIST`; `deny removes it from the Default
  Allowlist`; `clear of a title another active policy names reports GOVERNED_BY_OTHER_POLICY`;
  `Zoom and zoom with vendor null and "" are one title`; `approvalGeneration bumps once per changed list,
  not per title`; `takes the advisory lock before the placement check`; `locks Allowlist before Blocklist`.
- [ ] Red, `routes/softwareInventory_list_approve.test.ts` and `softwareInventory_deny_clear_devices.test.ts`:
  the row routes keep their response shapes and now remove the title from the other list.
- [ ] Red, integration `softwareInventoryBulk.integration.test.ts` (first block): `two concurrent first-time
  Approve and Deny in one organization: one default list governs devices, the other call is 409, no tie`
  (`softwarePolicyCoverage.ts:128-132` known gap, verified); `concurrent Approve of A and Deny of A end
  with A on exactly one list`.
- [ ] Implement C3a in `services/softwareInventoryDefaultLists.ts`; `approveInventorySoftware`,
  `denyInventorySoftware`, `clearInventorySoftware` (`softwareInventoryPolicy.ts:411-739`, verified) call it
  with one title and keep their audit calls, adding `permittedOnly` and `batchId` to `details`. Inferred:
  the advisory lock holds until the request transaction commits because the request runs in one
  transaction under `withDbAccessContext`; the integration test is the proof. Update the comment in
  `softwarePolicyCoverage.ts` that names the gap, and the AI tool text in
  `services/aiToolsSoftwareInventory.ts:17`, `:53` ("Approve/deny keep any entry in the opposite list" is
  no longer true).
- [ ] Commit `feat(api): approve and deny keep the two default lists exclusive (#7947 W1)`.

### Task 4: Status in SQL, stable order (Opus)

- [ ] Red, `services/softwareInventoryReads.test.ts`: `the order ends with lower name and lower vendor in
  the sort's direction`; `policyStatus no_policy is a NOT EXISTS against the status CTE`.
- [ ] Red, integration `softwareInventoryStatusFilter.integration.test.ts`: `a title on a blocklist and an
  allowlist reads blocked in the badge and in the filter`; `total equals the filtered rows`; `60 titles with
  equal device counts appear exactly once across pages 1 and 2 at size 50`; `a partner-wide blocklist shows
  for partner scope and not for an org token` (`softwareInventoryReads.ts:51-60`, verified); `a site-restricted
  user's filter counts only allowed sites`; `allowedRequired is true for a rule without permittedOnly`.
- [ ] Implement: one CTE over `jsonb_array_elements(rules->'software')` for the policies `getPolicyStatusMap`
  reads today, collapsed by lowered key with the precedence of C3; the page, the count and Task 5 share
  the predicate builder `buildInventoryTitleFilter(params)`; `getPolicyStatusMap` is removed when nothing
  reads it (grep).
- [ ] Commit `feat(api): filter software titles by policy status (#7947 W1)`.

### Task 5: `/software-inventory/query/targets` (Opus)

- [ ] Red, `services/softwareInventoryTargets.test.ts` and integration (second block of
  `softwareInventoryBulk.integration.test.ts`): `returns eligible keys for 40 matching titles`;
  `1,200 eligible → overCap, no keys, eligibleCount 1200`; `reads at most 1001 titles` (spy on the limit);
  `excluded keys are counted under excluded`; `titles already permitted are counted under alreadyApplied
  for approve`; `query.orgId the caller cannot reach is 403`; `titles of another organization never appear`.
- [ ] Implement in `services/softwareInventoryTargets.ts`, reusing `buildInventoryTitleFilter`.
- [ ] Commit.

### Task 6: `/software-inventory/bulk` and the body limit (Opus)

- [ ] Red, `routes/softwareInventoryBulk.test.ts`: every check of spec §4.2 in order (`devices.write`
  403; no MFA 403 from `requireMfa`; site-ceiling 403 `SITE_CEILING_WRITE_DENIED_MESSAGE`; no resolved
  org 400; managed org 409; schema 400; 1,001 titles 400); `a placement 409 writes nothing`; `a re-run is
  all unchanged`; `one batchId on every audit row`; `writes one software_policy_audit row and one audit
  log row per changed title`.
- [ ] Red, integration (third block of `softwareInventoryBulk.integration.test.ts`): two partners, two
  organizations each; `a title installed only in organization B, sent for organization A, is NOT_FOUND and
  writes nothing`; `a partner-2 orgId is 403`; `a site-restricted user is refused at the site-ceiling gate`.
- [ ] Red, body size: `a body of 1,000 titles at the longest name and vendor, in 4-byte characters, is
  accepted`. Arithmetic first: 1,000 x (500 + 200) UTF-16 units of 4-byte characters is about 2.8 MB, over
  the 1 MiB default (`middleware/bodyLimit.ts:326`, reported). If the test is red, add a
  `software-inventory-bulk` rule in `bodyLimitForPath` (reported `:75`, union `:24-56`) sized to that
  worst case plus the envelope, and a test that 1 byte over it is 413. Record the number in the PR body
  (OD-4 confirmation).
- [ ] Implement in `routes/softwareInventoryBulk.ts`, mounted on `softwareInventoryRoutes` before
  `/:name/devices` (`routes/softwareInventory.ts:198`, verified); the handler reuses
  `resolveInventoryWriteOrg` (`:78-90`, verified; export it).
- [ ] Commit `feat(api): bulk approve, deny and clear of software titles (#7947 W1)`.

### Task 7: `runBulkItems` (C4) (Sonnet)

- [ ] Red, `lib/bulkOps.test.ts`: `a refusal is skipped with its code`; `an error is failed with no code`;
  `one failure does not roll back an earlier item` (integration-free: assert each item's own transaction
  call); `duplicate keys are folded`; `counts sum to total`.
- [ ] Implement; commit.

### Task 8: Closing condition for #7947 in the shared list plan (Sonnet)

OD-10 A. Done in W1, the first PR, so the shared list plan stops naming Alerts presets as a condition as
soon as work starts.

- [ ] In `docs/superpowers/plans/web-ui/2026-12-11-shared-list-component.md:151`, replace the last cell
  "#7947 stays open until alerts, scripts and software rows have presets" with: "#7947 closes after the
  last wave of `docs/superpowers/plans/web-ui/2026-12-19-multi-select-non-device-lists.md` (W8b). Alerts
  move onto the shared list in the page review (ui-coherence D8), not here (owner ruling OD-10, 2026-12-19)."
- [ ] Commit `docs(plan): #7947 closing condition per OD-10 (#7947 W1)`.

**Exit:** whole API unit suite; the three integration files; Test Shared. PR body: the reader table of
Task 2, the body-size number, release note line (spec §8).

### Execution split and parallelism (W1)

- Task 1 first (everything imports it).
- PARALLEL GROUP A: Task 2 (rule readers), Task 3 (`softwareInventoryDefaultLists.ts`,
  `softwareInventoryPolicy.ts`, `softwarePolicyCoverage.ts`, `aiToolsSoftwareInventory.ts`), Task 4
  (`softwareInventoryReads.ts`), Task 7 (`lib/bulkOps.ts`), Task 8 (docs). File-disjoint. The two
  integration files that Tasks 3 and 5 share are written in separate `describe` blocks; Task 3 creates the
  file.
- Then Task 5 (needs Task 4's predicate), then Task 6 (needs 3, 5, 7).
- **Opus:** Tasks 2 to 6. **Sonnet:** Tasks 1, 7, 8.

### Not verified / needs a browser or lab (W1)

- That a compliance pass after deploy removes the `missing` violations within one sweep (15 minutes,
  `jobs/softwareComplianceWorker.ts:87`, reported) on a real stack with several hundred titles.
- How often an organization has both default lists in force; the placement check makes them compete
  (`softwarePolicyCoverage.ts:116-139`, verified), so a Deny may be refused 409 where the Default
  Allowlist governs every device. Unchanged by this wave; note it in the PR.

---

## W2: Software Inventory titles on the shared list (web)

**Goal:** the titles table is `ObjectList` with a server source over today's API, the row menu is the
shared one, and the registry exists; no selection yet (rule 5: a list with no bulk action has none).

**Files:** modify `components/software/SoftwareInventory.tsx`, `components/shared/list/types.ts`;
create `components/shared/list/bulkResultToast.ts` (+ test), `components/software/titles/{types,registry,source,columns,policyListActions,createPolicyAction}.ts(x)`
(+ tests), `lib/__tests__/no-new-handwritten-selection.test.ts`,
`lib/__tests__/baselines/no-new-handwritten-selection.txt`; modify `.github/scripts/unit-always-tests.txt`,
`locales/*/policies.json` and `locales/*/common.json` (toast keys).

### Task 1: Generic skip reason and the toast helper (C5) (Opus)

- [ ] Red, `components/shared/list/types.test.ts`: a type test that `MatchingResolution<SoftwareTitleKey, 'excluded' | 'alreadyApplied'>`
  compiles and `MatchingResolution` with no arguments still accepts `notAgent`.
- [ ] Red, `bulkResultToast.test.ts`: `all succeeded is a success toast with the count`; `skipped items make
  a warning with a details line per code`; `failed items name the failure`; `unchanged only says nothing
  changed`.
- [ ] Implement; `common.json` keys for the counts × 8 locales. Commit.

### Task 2: Source, columns, row id (Sonnet)

- [ ] Red, `titles/source.test.ts`: `page 3 at size 50 sends offset 100 and limit 50`; `sort name asc sends
  sortBy name and sortOrder asc`; `a site in the hash sends siteId`; `a 403 for a site rejects with kind
  forbidden` (today's site refusal, `SoftwareInventory.tsx:191-197`, verified); `titleRowId round-trips a
  name with a pipe and a null vendor`.
- [ ] Implement `source.ts` and `columns.tsx` (name, vendor, versions, device count, first seen, last seen,
  policy status; dates through `lib/dateTimeFormat.ts`). The status cell renders the badge and every
  non-null `SOFTWARE_TITLE_STATUS_LINES` entry.
- [ ] Commit.

### Task 3: Registry and today's row actions (Opus)

- [ ] Red, `titles/policyListActions.test.tsx`: `Approve, Deny, Clear and Create policy appear in the row
  menu`; `Clear is hidden unless the row is allowed or blocked` (today, `SoftwareInventory.tsx:611-623`,
  spec-cited); `Clear goes through runAction`; `each action is disabled with "Choose an organization to
  change its software lists" in all organizations` (OD-5); `a 409 placement refusal toasts the row's
  message` (`:269-270`); `the defaultConfigPolicyLink note is kept` (`:272-292`); `no action sets sameOrg`.
- [ ] Red, `titles/registry.test.ts`: `a provider appended in the test appears in the row menu without
  editing SoftwareInventory.tsx` (mount the page with a stubbed registry); `a status line provider renders
  under the badge`.
- [ ] Implement C5's registry and providers; surfaces are `['row']` only in this wave.
- [ ] Commit.

### Task 4: The port (Opus)

- [ ] Red, update `SoftwareInventory.drawerHash.test.tsx`, `SoftwareInventory.site.test.tsx`,
  `SoftwareInventory.siteDrawer.test.tsx` (verified to exist) so they assert through `ObjectList`
  test ids: the drawer opens from the hash; the site chip narrows the list; an unreadable site shows its
  state and no rows; `rowSelection` is false (no checkboxes, no bar).
- [ ] Implement: `SoftwareInventory.tsx` mounts `ObjectList` with `listId 'software-titles'`, the source,
  the columns, and `SOFTWARE_TITLE_ACTION_PROVIDERS` flattened; it renders each provider's `element`. The
  hand-written table, menu, debounce and paging state go. The search box placeholder says it filters this
  list (rule 11).
- [ ] Run `cd apps/web && npx vitest run src/components/software src/components/shared/list`: PASS.
- [ ] Commit `feat(web): Software Inventory titles on the shared list (#7947 W2)`.

### Task 5: Guard `no-new-handwritten-selection` (Sonnet)

- [ ] Red, `lib/__tests__/no-new-handwritten-selection.test.ts` on `uiCoherenceGuard.ts`: a fixture file
  outside `components/shared/list/` with `type="checkbox"` in a row and a `Set` of selected ids is
  reported; a baseline entry whose file no longer matches fails as stale.
- [ ] Generate the baseline from today's matches (the spec §2 list: Alerts, Patches, Tickets, Threats,
  Vulnerabilities, Sensitive data, Security scans, Device groups, Contracts, Invoices, Quotes,
  Deliverables, and whatever else matches); sorted, one path per line. Add the test to
  `.github/scripts/unit-always-tests.txt`.
- [ ] Commit.

**Exit:** Test Web green; PR statement (list page; shared list, row menu, states; 0 hand-written tables
added, 1 removed).

### Execution split and parallelism (W2)

PARALLEL GROUP A: Task 1 (shared list files), Task 2 (`titles/source.ts`, `columns.tsx`), Task 5 (guard).
Then Task 3, then Task 4. **Opus:** 1, 3, 4. **Sonnet:** 2, 5, and the locale fan-out.

### Not verified / needs a browser (W2)

- Keyboard path through the row menu and the drawer on the new list; phone cards for titles.
- That no column lost its sort (the PR lists any).

---

## W3: Software Inventory selection and bulk (web)

**Goal:** tick titles or "all N matching", Approve, Deny or Clear them in one request, and filter by
status; the policy editor shows the permitted flag.

**Files:** modify `components/software/titles/{source,columns,policyListActions}.ts(x)`; create
`components/software/titles/targets.ts`, `titles/StatusFilter.tsx` (+ tests); modify
`components/software/SoftwareInventory.tsx`, `components/software/PolicyForm.tsx`,
`locales/*/policies.json`; create `e2e-tests/tests/software-inventory-bulk.spec.ts`.

### Task 1: Status filter (Sonnet)

- [ ] Red, `titles/StatusFilter.test.tsx`: `choosing No policy sends policyStatus=no_policy`; `two values
  send two params`; `the filter is in the hash and survives reload`; `Allowed rows with allowedRequired show
  "Allowed, required"`.
- [ ] Implement as the list toolbar; commit.

### Task 2: Bulk surface on the policy actions (Opus)

- [ ] Red, `policyListActions.test.tsx`: `with one organization the bar offers Approve, Deny, Clear`;
  `maxTargets is SOFTWARE_TITLE_BULK_MAX`; `the request carries only eligible titles`; `the result toast
  shows succeeded, unchanged, skipped and failed counts`; `GOVERNED_BY_OTHER_POLICY is named in the
  details`; `in all organizations the bar's actions are disabled with the OD-5 reason`.
- [ ] Implement: surfaces `['row', 'bulk']`; `rowSelection` on in the port.
- [ ] Commit.

### Task 3: "All matching" (Opus)

- [ ] Red, `titles/targets.test.ts` (pattern: `components/devices/list/deviceListTargets.ts:69-120`,
  verified): `preflight posts query and excluded keys`; `overCap disables the action with the cap in the
  reason`; `alreadyApplied is shown in the confirmation`; `the confirm sends the resolved keys, not the
  filter`.
- [ ] Implement `onMatchingPreflight` and the resolution in the confirm. Commit.

### Task 4: Organization pin (Opus)

- [ ] Red: `switching organization while the confirm is open writes to the confirmed organization` (assert
  `orgIdOverride` on the request); `a switch clears the selection` (`selectionKey` is the org id).
- [ ] Implement; commit.

### Task 5: "Permitted, not required" in the policy editor (Sonnet)

- [ ] Red, `PolicyForm.permitted.test.tsx`: `an allowlist rule shows the checkbox`; `blocklist and audit
  rules do not`; `a loaded rule with permittedOnly saves it back`; `switching the mode to blocklist clears
  the checkbox and says why`.
- [ ] Implement in the allowlist branch of the rule row (`PolicyForm.tsx:300-350`, reported); form schema
  `:9-19` gains `permittedOnly`. Commit.

### Task 6: Playwright (Sonnet)

- [ ] `software-inventory-bulk.spec.ts` (`data-testid` only): choose one organization, filter "No
  policy", select all matching, Approve, see the counts; reload and see the titles as Allowed.
- [ ] Commit.

**Exit:** Test Web; Playwright locally against a worktree stack (`worktree-stack` skill); rerun
ui-coherence §4 S3 for the titles list and record it in the PR; release note (spec §8).

### Execution split and parallelism (W3)

PARALLEL GROUP A: Task 1 (`StatusFilter.tsx`, `source.ts`), Task 5 (`PolicyForm.tsx`). Then Task 2, Task 3
(`targets.ts`), Task 4 (port), Task 6. **Opus:** 2, 3, 4. **Sonnet:** 1, 5, 6, locales.

### Not verified / needs a browser (W3)

- A real batch of 1,000 titles from a 3,000-title organization: time to confirm and the toast's details
  list at that size.
- Screen reader announcement of the selection count and of the result toast.

---

## W4: Existing approvals (owner-gated, Q1)

**Goal:** apply the owner's answer to Q1 to rules written before W1. Runs only for answer A or B.

**Files:** create `apps/api/migrations/2027-02-24-100300-software-approvals-permitted.sql`,
`apps/api/src/__tests__/integration/softwareApprovalsPermittedMigration.integration.test.ts`.

### Task 1: The migration (Opus)

- [ ] Red, integration (replay the file with `replayMigration`): with B, `a { name, vendor } rule in a
  Default Allowlist gains permittedOnly`; `a rule with minVersion, catalogId or reason is unchanged`; `a
  rule in a policy named Default Allowlist with managed_by_link_id set is unchanged`; `a list named
  otherwise is unchanged`; `approval_generation bumps only on changed policies`; `running the file twice
  changes nothing the second time`. With A, drop the shape predicate and keep the rest.
- [ ] Before writing, read the AFTER UPDATE trigger on `software_policies`
  (`2026-08-01-a-serialize-feature-policy-references.sql:606`, verified to exist) and run
  `migrationPartnerExportLocks.test.ts`; if it lists `software_policies`, take the configuration-material
  locks (README "Set-based writes").
- [ ] Implement: `SELECT set_config('breeze.scope', 'system', true);`, then one `DO $$` block that updates
  `rules` with `jsonb_agg` over `jsonb_array_elements(rules->'software')` for policies with
  `name = 'Default Allowlist' AND mode = 'allowlist' AND managed_by_link_id IS NULL AND org_id IS NOT NULL`
  (the row Approve finds, `softwareInventoryPolicy.ts:429-442`, verified), sets `permittedOnly` where the
  element has no key outside `name` and `vendor` (B) and no `permittedOnly` yet, bumps
  `approval_generation`, and raises a WARNING with the policy and rule counts.
- [ ] `pnpm db:check-drift`; `cd apps/api && npx vitest run src/db/migrationRlsScope.test.ts`.
- [ ] Commit `feat(api): mark approvals made before as permitted (#7947 W4)`.

**Exit:** Integration Tests; Check Migrations. PR body: the predicate and the release note line ("Titles
approved from Software Inventory before this release are now permitted, not required; a rule with a
version, catalog item or reason is unchanged").

### Not verified (W4)

- The counts on a production-sized database. Before the release, an operator may run the migration's
  `SELECT` count read-only on a copy; numbers only, no tenant names.

---

## W5a: `POST /scripts/bulk` (API) (Opus)

**Files:** create `routes/scriptsBulk.ts` (+ test), `__tests__/integration/scriptsBulk.integration.test.ts`;
modify `routes/scripts.ts` (mount only), and the delete and update handlers' write blocks extracted into
`services/scriptWrites.ts` (create) so the row routes and bulk call one function.

Actions: `delete` (`DELETE /scripts/:id`, `routes/scripts.ts:1193-1260`, reported: `scripts.delete`
+ MFA, system read-only 403, partner-wide error, active executions 409) and `set_category`
(`PUT /scripts/:id`, `:884`, `scripts.write` + MFA, `category` at `:317`). Cap `SCRIPT_BULK_MAX`. Mounted
on the scripts router; no `POST /:id` exists (reported), so `/bulk` does not collide.

### Task 1: Bulk route

- [ ] Red, route test: permission per action (`scripts.delete` for delete, `scripts.write` for
  set_category); MFA once; `a system script is skipped SYSTEM_SCRIPT_READ_ONLY`; `a script with active
  executions is skipped ACTIVE_EXECUTIONS`; `a partner-wide script without partner-wide rights is skipped
  PARTNER_WIDE_FORBIDDEN`; `an id of another organization is NOT_FOUND`; `one batchId on every
  script.delete audit`; `a re-run is unchanged for already-deleted scripts`.
- [ ] Red, integration: two partners; `a partner-1 user deleting a partner-2 script id gets NOT_FOUND and
  the row is untouched`; `one failing item does not roll back the others`.
- [ ] Implement with `runBulkItems`; the row routes call `services/scriptWrites.ts` and keep their
  responses (their tests stay green unchanged).
- [ ] Commit; whole API unit suite.

## W5b: Scripts on the shared list (web) (Sonnet)

**Files:** modify `components/scripts/ScriptList.tsx`, `components/scripts/ScriptsPage.tsx`; create
`components/scripts/scriptListActions.tsx` (+ tests); `locales/*/scripts.json`.

- [ ] Red, `ScriptList.test.tsx`: `ObjectList with a static source over fetchAllScripts rows`
  (`ScriptsPage.tsx:96`, reported); `filters and sort in the hash`; `bulk Delete confirms as destructive and
  goes through runAction`; `Change category opens a Dialog with the category list`; `system scripts are not
  selectable for delete, with the reason`; row Run, Edit, Delete stay in the row menu.
- [ ] Implement. Today's row delete waits 5 seconds for undo and does not use `runAction`
  (`ScriptsPage.tsx:240-256`, reported); the row delete keeps its undo and moves into `runAction`, and the
  bulk delete confirms instead (rule 9: confirm what is hard to undo).
- [ ] Shrink `no-locale-date-time.txt` (ScriptList, line 35) if the local formatter is gone; shrink the
  selection guard baseline if it lists the file.
- [ ] Commit.

## W6a: `POST /flows/bulk` (API) (Opus)

Actions (reported, `routes/flows.ts`): `enable` (`:279`, `automations.write` + MFA, body needs
`expectedVersion`, service `enableFlow` `services/flows/versions.ts:265` requires an interactive session),
`disable` (`:342`, `disableFlow` `:489`), `delete_draft` (`:156`, `automations.delete` + MFA,
`deleteDraftFlow` `services/flows/deleteDraft.ts:37`). Body: `{ action, items: Array<{ id, expectedVersion }> }`,
cap `FLOW_BULK_MAX`. Register before `/:id`, as the draft routes are (`flows.ts:62-70`, reported). Services
already write their audit (`flow.enable`, `flow.disable`, `flow.draft.delete`); each gains an optional
`auditDetails` parameter for `batchId`.

### Task 1: Bulk route

- [ ] Red, route test: per-action permission; MFA once; `version_conflict → VERSION_CONFLICT`;
  `already_enabled → ALREADY_ENABLED (unchanged)`; `not_enabled → NOT_ENABLED (unchanged)`;
  `flow_has_history → FLOW_HAS_HISTORY`; each 422 of `ENABLE_STATUS` (`flows.ts:193-212`) → `VALIDATION_FAILED`;
  `partner_wide_forbidden → PARTNER_WIDE_FORBIDDEN`; `a non-interactive session is refused once at the
  request` (not per item); the flows kill switch answers 404 (`flows.ts:46-53`).
- [ ] Red, integration: two organizations; `a flow id of another organization is NOT_FOUND`; `one enable
  that fails validation does not stop the next`.
- [ ] Implement: each service `{ ok: false, code }` becomes a `BulkItemRefusal` (reported: they return,
  not throw). Commit; whole API unit suite.

## W6b: Flows on the shared list (web) (Sonnet)

**Files:** modify `components/flows/FlowsPage.tsx`; create `components/flows/flowListActions.tsx` (+ tests);
`locales/*/flows.json`.

- [ ] Red: `the list pages on the server through GET /flows limit and offset` (`flows.ts:125-132`,
  reported; if the response has no total, use a static source over all pages and say so in the PR);
  `Enable, Disable, Delete draft in the bar send each flow's listed version`; `Delete draft is offered
  only for never-published drafts and confirms as destructive`; `a VERSION_CONFLICT item is named in the
  toast`; the row menu gains Open, Enable or Disable.
- [ ] Implement with the `components/flows/api.ts` pattern (`runAction`, reported); commit.

## W7a: `POST /monitor-definitions/bulk` (API) (Opus)

Actions (reported, `routes/monitorDefinitions.ts`): `enable`, `disable` (`PATCH /:id` `{ enabled }`,
`:276`, `updateMonitorDefinition`), `delete` (`DELETE /:id`, `:306`, `deleteMonitorDefinition`). Gates:
`alerts.write` + MFA, then `canMutateOrgWideGovernance` 403, checked once. Cap `MONITOR_BULK_MAX`.
Literal paths go before `/:id` (`:150`, `:220`, reported).

- [ ] Red, route test: gates once in order; `ownership 403 → OWNERSHIP_FORBIDDEN`; `MONITOR_HAS_DEPENDENTS`
  skipped; `enable of an enabled monitor is unchanged`; `monitor.update` and `monitor.delete` audits carry
  one batchId.
- [ ] Red, integration: org XOR partner rows (`monitor_definitions_one_owner_chk`, reported); `an org token
  cannot disable a partner-wide monitor (OWNERSHIP_FORBIDDEN or NOT_FOUND, never succeeded)`; two partners.
- [ ] Implement; commit; whole API unit suite.

## W7b: Monitors on the shared list (web) (Sonnet)

**Files:** modify `components/monitoring/MonitorsListPage.tsx`; create
`components/monitoring/monitorListActions.tsx` (+ tests); `locales/*/monitoring.json`.

- [ ] Red: static source (the API has no paging, `monitorService.ts:366`, reported); `the view tabs still
  narrow the list`; `bulk Enable, Disable, Delete through runAction`; `Delete confirms as destructive`; the
  legacy rules table (`LegacyRulesTable.tsx`) is untouched (spec §3).
- [ ] Implement. If the view tabs move to the shared tab strip, remove the file from
  `no-handwritten-tablist.txt` (line 13); otherwise leave it and say why in the PR. Commit.

## W8a: `POST /backup/jobs/bulk` (API) (Opus)

Action `cancel` (`POST /backup/jobs/:id/cancel`, `routes/backup/jobs.ts:682-773`, reported:
`devices.execute` + MFA; 404, site 403, not cancelable 409; a stop signal that was not queued is a 200
with a warning). Cap `BACKUP_JOB_BULK_MAX`. Mounted under `routes/backup/index.ts:42` (reported); no
collision with `/jobs/run/:deviceId`, `/jobs/run-all`, `/jobs/:id/cancel`.

- [ ] Red, route test: gates once; `a site the user cannot reach is SITE_DENIED`; `a finished job is
  NOT_CANCELABLE`; `a running job whose stop signal failed is succeeded with STOP_SIGNAL_NOT_SENT`;
  `backup.job.cancel audits carry one batchId`.
- [ ] Red, integration: `org_id NOT NULL` table (reported); two organizations; `another organization's
  job is NOT_FOUND`.
- [ ] Implement: extract the cancel body into `services/backupJobCancel.ts` (create), called by the row
  route and bulk; commit; whole API unit suite.

## W8b: Backup jobs on the shared list (web) (Sonnet)

**Files:** modify `components/backup/BackupJobList.tsx`; create `components/backup/backupJobListActions.tsx`
(+ tests); `locales/*/backup.json`.

- [ ] Red: static source (`GET /backup/jobs` has no paging, reported); search, status and config filters
  in the hash; `bulk Cancel appliesTo only queued and running jobs`; `STOP_SIGNAL_NOT_SENT is a warning
  line in the toast, not a failure`; row Cancel stays.
- [ ] Implement; commit. This is the last wave: the PR body says #7947 is done (OD-10 A).

---

## Owner questions

**Rulings at plan approval (owner, 2026-12-20).** The plan is approved. The questions below are settled:

- Q1: B. W4 is unblocked. A migration marks as permitted every Default Allowlist rule that has only a name and an optional vendor. Rules with a version bound, a catalog item or a reason stay required. The policy editor's checkbox turns a converted rule back.
- Product rules confirmed for W1: a name taken from inventory is stored so that it matches that name literally, and the vendor the device reported is recorded on the rule.


**Q1. What happens to approvals made before W1?**

What the code says (verified at `0f2244aa67`):

- Approve has written `{ name, vendor }` and nothing else since it shipped (`d8a6bc8335`, 2026-02-22;
  today `services/softwareInventoryPolicy.ts:466`, `:491`). The rule carries no marker, and the policy
  editor can write the same shape into the same list.
- The audit trail cannot settle it alone. `software_policy_audit` gets an `inventory_approve` row per
  approval only since 2026-06-12 (`27290cfdff`); the write is fire-and-forget (`:516-525`); the editor's
  audit records only which fields changed, not which rules (`routes/softwarePolicies.ts:743-753`). The
  table has no retention prune (grep), so the rows that exist are still there.
- Twelve API files read the rules, and W1 changes the ones that decide "missing" (W1 Task 2). W1 to
  W3 ship the same whatever the answer; only W4 depends on it.
- A Default Allowlist created by Approve has `allowUnknown: false` (`:490-493`), so every unlisted title on
  a governed device is already an `unauthorized` violation (`softwarePolicyService.ts:441-454`). That does
  not change under any option. What changes is the high-severity `missing` violations, and the devices
  whose only violations were those.
- The numbers customers see are devices compliant, in violation or unknown by worst status
  (`/software-policies/compliance/overview`, `routes/softwarePolicies.ts:409+`) and the user risk score,
  which reads the same status (`services/userRiskScoring.ts:703`). Changes show after the first
  compliance pass following deploy (about 15 minutes, inferred from `jobs/softwareComplianceWorker.ts:87`).

Options:

- **A. Mark every rule in every inventory Default Allowlist as permitted.** Day one: every `missing`
  violation from those lists disappears; devices whose only violations were `missing` turn compliant.
  Rules with a catalog item stop installing, so a Default Allowlist someone armed with auto-install stops
  installing.
- **B. Mark only rules with Approve's shape** (name and optional vendor; no version bounds, catalog item
  or reason). Day one: the same as A for those rules; rules with a version, catalog item or reason keep
  reporting `missing` and keep installing. A plain rule a person typed into the Default Allowlist also
  becomes permitted; the editor's new checkbox turns it back, and the release note says so.
- **C. Change nothing.** Day one: no change. Every earlier approval keeps making devices without the title
  non-compliant. The list shows those titles as "Allowed, required", and approving a title again, by row
  or in bulk, sets the flag; a customer with thousands of approvals does it in batches of 1,000.

**Recommend B:** it covers every approval the button has ever made, leaves alone every rule the button
could not have written, and the one case it can misread is visible in the editor and reversible.

## Final acceptance walk

On a worktree stack at `main` after W8b (`worktree-stack` skill), in a browser, recorded in the last PR:

1. Software Inventory, one organization: filter "No policy", "select all N matching", Approve; the toast
   counts match; a device that lacked those titles shows no new `missing` violation after the next pass.
2. Approve a title that is on the Default Blocklist; it leaves the blocklist. Deny it back; it leaves the
   allowlist.
3. All organizations: the bulk actions are disabled with the OD-5 reason; choose one organization and
   they enable.
4. Open the Default Allowlist in the policy editor: approved rules show "Permitted, not required"; save;
   the flag survives.
5. Scripts: bulk change category of three scripts, bulk delete two, one of them a system script (skipped,
   named).
6. Flows: bulk disable two enabled flows; bulk delete a draft and a published flow (one skipped).
7. Monitors: bulk disable and re-enable three; delete one with dependents (skipped, named).
8. Backup jobs: bulk cancel a queued and a finished job (one skipped).
9. ui-coherence §4 S3 rerun and its "today" column updated.
10. A user restricted to some sites: the Software Inventory bulk actions are refused with the
    site-ceiling message, as the row actions are.

## Not verified by this plan

- Every "reported" line above (Scripts, Flows, Monitors, Backup routes and web files) was read by an
  exploration pass, not re-read by the author; each wave confirms its lines first.
- Whether `GET /flows` returns a total (W6b decides server or static source).
- `runAction`'s option for a warning outcome with a details list (`lib/runAction.ts:23`, not checked
  beyond the export); W2 Task 1 confirms or extends it.
- Whether `software_policies` is a partner-export material table for the W4 lock rule (W4 Task 1 checks).

## Spec deviations

- Waves renumbered: the spec's W2 is split into W2 (port, no API change) and W3 (bulk), so #8959's web
  wave is not blocked on W1; W4 is the owner-gated migration; Scripts to Backup jobs are W5 to W8. The
  spec §3.1 and §8 tables were updated to match.
- The guard moves from the spec's W2 bulk wave to W2 (port), because it needs no API.
- `allowedRequired` on list rows and the "Allowed, required" label are added so a person can find rules
  that are still required, under any answer to Q1.
