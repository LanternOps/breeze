---
spec: docs/superpowers/specs/ai-mcp/2026-11-30-wisp-autonomy-ladder-spec.md
wave_map: docs/superpowers/plans/ai-mcp/2026-11-30-wisp-autonomy-ladder-w00-wave-map-and-contracts.md
---

# Wisp Autonomy Ladder W01: One Proposal History, Record Only and a Working Ask — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every fix a Wisp assessment proposes becomes exactly one `action_intents` row:
- at Ask first, a pending approval card;
- at Record only, a closed row;
- when it is refused, a closed row with its reason.

Nothing a closed row holds can ever be approved or released. A released Wisp-origin card earns no unverified credit.

**Architecture:** A pure resolver (`resolveAssessmentAutonomy`) picks the level from the grant's pinned value, its live value (re-read for every proposal) and the run's admitted value. For each proposal, the finalizer:
- resolves the target device server-side;
- calls `createActionIntent` with one `wispAssessment` input, from which the trigger, the `(run, ordinal)` idempotency key and "closed at insert" are all derived;
- or calls `recordRefusedProposal` for a deterministic refusal.

A transient fault stores nothing. A partial unique index makes one row per proposal atomic in every status. Concern cards read the linked intent's state, and the approval link appears only while that intent is pending. A DB trigger and two contract tests make "a closed proposal is inert" structural.

**Tech Stack:** Hono/TypeScript API, Drizzle (queries only), hand-written SQL migrations, Vitest (API, web, shared), Postgres RLS, React islands.

**Spec:** spec §4.1–§4.3 (levels 1 and 2), §4.5 (the Wisp-origin no-credit rule), §4.8, §5, §6 W1, §9. Cross-wave names: wave map C1 (with C1a–C1c), C2–C5, C8, C9. This wave fixes #12958 and #12945.

## Global Constraints

- No flag. Record only is opt-in; Ask first is a repair. Default stays `'ask'` everywhere.
- Selectable levels in this wave: exactly `['record_only', 'ask']` (`ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS`). W01 has no writer for `ceiling_snapshot.assessmentAutonomy`, so no revision pins above `'ask'` and the DB guard keeps every grant at or below `'ask'`.
- **Identity:** one proposal is `(run, ordinal)`, keyed `wispProposalIdempotencyKey(runId, ordinal)` for all three outcomes. `action_intents_wisp_proposal_uq` makes it atomic in every status. Every writer inserts with `ON CONFLICT … DO NOTHING` on that index and returns the existing row. There is no lookup before the insert.
- **Rows per run:** ordinals below `AI_AGENT_LIMIT_DEFAULTS.maxActionsPerRun` (3) get a real outcome. Ordinals from 3 to 9 are stored as `wisp_refused:propose_cap`. Ordinals ≥ `ASSESSMENT_MAX_PROPOSAL_ROWS_PER_RUN` (10) write no row and add one `propose_overflow` entry each to `outcome.assessmentSkipped`.
- **Refusal or fault (wave map C1b):** a deterministic refusal is stored closed. A fault (`fanout_failed` and the rest of C1b's fault list, plus any unknown code) stores nothing and fails the item as today.
- A closed row: `status 'cancelled'`, `error_code` `'wisp_record_only'` or `'wisp_refused:<code>'`, `policy_decision_state 'human_required'`, the five other `policy_*` columns NULL, `decided_at` set, `decided_by_user_id`/`decided_via`/`decided_assurance_level`/`release_by` NULL, `correlation_id` a fresh UUID, `result` NULL. It has no `approval_requests`, `intent_outbox` or `ai_unattended_exposure` row and sends no notification (wave map C1).
- The refusal reason lives in `error_code`, never in `result` (retention nulls `result` on terminal rows, `apps/api/src/jobs/aiToolOutputRetention.ts:264-285`).
- Only `createActionIntent` (via `wispAssessment`) and `recordRefusedProposal` stamp `trigger_kind = 'wisp_assessment'`. Both require the `ai_agent` principal of a run with `profile = 'assessment'` and a `grant_id`.
- The target device is never the model's to choose: wave map C5's rules first, then `createActionIntent`'s own org and argument checks.
- Product defaults (owner): Tier 1 proposals are stored as refused; the digest review shows at most the 10 concerns behind that digest; only the grantor changes the level; ticket proposals stay refused, visibly.
- Migrations: the three files in wave map C9, named after `2027-02-02-110100-device-mtls-renewal-request.sql`. Idempotent: every CHECK is drop-then-add and every index `IF NOT EXISTS`. No inner `BEGIN`/`COMMIT`. `SELECT set_config('breeze.scope', 'system', true);` first. Redefined functions copy the newest definition verbatim (wave map, Global constraints). Task 19 re-checks the names against the base branch.
- Tests: red first.
  - API: `cd apps/api && npx vitest run <path>`.
  - Integration: `pnpm test-stack up` once, then `cd apps/api && npx vitest run --config vitest.integration.config.ts <path>`.
  - Shared: `cd packages/shared && npx vitest run <path>`. Web: `cd apps/web && npx vitest run <path>`.
  - Never `pnpm --filter <pkg> test -- --run <path>`. Run `pnpm test-stack down` when finished.
- Typecheck: `cd apps/api && NODE_OPTIONS=--max-old-space-size=12288 npx tsc --noEmit -p .; echo "exit $?"` and `cd apps/web && npx tsc --noEmit -p .; echo "exit $?"`. Read the exit code.
- Web: mutations through `runAction`; every new `en` key in all 8 locales (`apps/web/src/locales/{en,de-DE,es-419,fr-CA,fr-FR,it-IT,pt-BR,tr-TR}/ai.json`); `data-testid` on every new control.
- Public repo: no hostnames, tenant names or people's names in code, fixtures or PR text.

## Review Focus

1. **A grant lowered from Ask to Record only during finalization.** The finalizer re-reads the live level (`readLiveAssessmentAutonomy`) immediately before each proposal and takes the minimum with the admitted level. A proposal processed after the change is therefore a closed row, even inside the same finalization. A lowering that lands between that read and the insert can still produce one card; a card is a request to a person, not an action. A grant raised from Record only to Ask mid-run stays Record only for that run. Pinned in Task 11.
2. **A model-named device in another org.** Expected: a `wisp_refused:target_not_in_org` row and never a card. Pinned in Task 9 (unit) and Task 12 (real Postgres). The site-reach refusal cannot occur while assessment excludes site-restricted orgs (wave map C5), so it is unit-tested only.
3. **`update_concern` replacing evidence after a proposal was closed or decided.** The wire `approvalIntentId` is now pending-only, so code that copies it back into evidence (`apps/api/src/services/aiAgents/assessmentFinalizer.ts:194-199`) would erase the link. Expected: the raw `evidence.approvalIntentId` survives. Pinned in Task 11.
4. **A run finalized twice, or by two executors at once** (`assessmentFinalizer.ts:99-107`, `:487-490`). Expected: one row per ordinal, whichever outcome landed first. Pinned in Task 12 (sequential and concurrent).
5. **An `intent_created` redelivery with the policy-decide flag off, for an intent that is already terminal and still `unattempted`.** Expected: no approval rows, no status or `error_code` change, and exactly one fan-out for a pending non-Wisp intent redelivered twice. Pinned in Task 8 (CAS) and Task 13 (real Postgres).

Also exercised: concerns linked before this wave to decided or expired intents stop counting as "approval waiting" on the home, the brief and the needs-you list (Task 15).

## Execution split and parallelism

W01 runs as two sub-issues **in parallel**, each branched from `main` and opening one PR to `main` (never stacked). W01a is sub-issue #12969 and W01b is sub-issue #12974 (tracked as wave key W06) of #12956. The wave map contracts (C1–C9) are the oracle; W01b builds against them with `fetchWithAuth` mocked.

| Part | Branch | Tasks | Owns |
|---|---|---|---|
| **W01a — API** | `feature/12956-wisp-autonomy-ladder/wave-12969` | 1–15, 18-api, 19 (own-branch steps) | `packages/shared/src/types/**` (`wispAutonomy.ts`, `remediationTrigger.ts`, `index.ts`, `aiAgents.ts`, `wispConcerns.ts`, their tests); the three C9 migrations; every `apps/api/**` path in Tasks 2–15 and 18; one web fixture, `apps/web/src/components/wisp/WispHomeContent.test.tsx` (below) |
| **W01b — web** | `feature/12956-wisp-autonomy-ladder/wave-12974` | 16, 17, 18-web, 19 (whole wave) | `apps/web/src/components/ai/{WispConcernsPanel,useWispGrantControls,WispGrantSettingsPanel}.tsx` and their tests; `components/wisp/{wispThreadHash.ts,wispThreadHash.test.ts,WispPost.tsx}`; `stores/aiStore.ts`; `lib/{wispGrant.ts,wispGrant.test.ts}`; `locales/*/ai.json` |

**Task 18 is split by file**, because it is the only task that mixes the two:
- 18-api is `nudgeLinks.ts`, `nudgeDigest.ts`, `notifyUser.ts` and their tests (W01a).
- 18-web is `wispThreadHash.ts`, `WispPost.tsx`, the `WispConcernsPanel.tsx` review filter, their tests and the `wispConcerns.review.*` keys (W01b).
- They meet only at the `#review=<ids>` link format in Task 18's Interfaces.

**Task 19 is split by step** (below).

**Files both parts would otherwise touch.**

| File | Owner | How the other part gets it |
|---|---|---|
| `packages/shared/src/types/wispAutonomy.ts`, `packages/shared/src/types/index.ts` (Task 1) | W01a | W01b copies both verbatim: `git show origin/<W01a branch>:<path> > <path>` |
| `packages/shared/src/types/wispConcerns.ts` (Task 15) | W01a | Copied verbatim, the same way |
| `apps/web/src/components/wisp/WispHomeContent.test.tsx` | W01a | Its typed `Concern` literal (`:94`) stops type-checking once Task 15 adds the required `proposal` field, on either branch. W01a's Task 15 adds `proposal: null` there. W01b copies the file verbatim together with `wispConcerns.ts` and changes nothing else in it. |
| `apps/web/src/locales/*/ai.json` | W01b | W01a adds no locale key |
| `tenantExportPolicyRegistry.ts`, `parkedFanout.contract.test.ts` | W01a | W01b never touches them |

W01b re-copies after any W01a review change to those four files. Before opening its PR, rebased on `main` with W01a merged, it checks that `git diff origin/main --` over the four paths is empty. A non-empty diff means a stale copy: re-copy it from `main`.

**When each part can start.**
- W01a can start now. It touches none of PR #12957's files.
- W01b waits for PR #12957 to be on `main`. The plan ties only Task 18 to #12957. But #12957 also edits `WispConcernsPanel.tsx` and its test, `aiStore.ts`, `WispPost.tsx`, `wispThreadHash.ts` and all 8 `ai.json` files, so Tasks 16 and 17 would conflict with it too.
- W01b's group W-A then needs W01a's group A pushed (Task 1). Its group W-B needs W01a's group D pushed (Task 15 and the fixture line).

**Merge order.** W01a merges first, then W01b. Against an older API, W01b's grant control gets a 400, because `settingsBody` is a `strictObject`. Ship both in one release. With W01a alone, the digest's Open link carries a `#review=` hash the web does not read yet, so it lands on the bare thread.

**PARALLEL GROUPS**
- Two tasks share a group only if their file lists are disjoint (tests and registries included) and neither consumes the other's output.
- Concurrent subagents never `git commit`. The session commits once per group, after every member passes, and runs the groups in order.
- A migration task (2, 3, 14) never shares a group with another task that runs integration suites. Integration runs on one test stack already queue behind each other (`src/__tests__/integration/globalSetup.ts` holds a run lock). But each run applies the migration files in the worktree, so it would apply and record a half-written migration.

W01a:

| Group | Tasks | Why the tasks are disjoint and independent |
|---|---|---|
| A | 1 ∥ 18-api | The shared types vs `services/wisp/{nudgeLinks,nudgeDigest,notifyUser}.ts`. 18-api uses nothing from Task 1. **Push after commit** (unblocks W-A). |
| B | 3 alone | A migration. It shares `tenantExportPolicyRegistry.ts` with Task 2. |
| C | 2 ∥ 4 | 2: the `actionIntents.ts` schema, the registry, its migration and its tests. 4 (unit only): `schema/wisp.ts`, `grantAuthority.ts`, `grants.test.ts`, and it needs Task 3's column. Task 4's `GrantCeiling` fixture sweep stays out of Task 2's files. |
| D | 15 ∥ 5 ∥ 9 ∥ 10 | Concerns and activity; the resolver; `closedProposal`/`proposalTarget`; the release worker. No path is shared and no migration is in the group. 5 needs 4; 9 and 10 need 2. Task 9 runs before Task 8 because Task 8's branch uses `CLOSED_PROPOSAL_LIFECYCLE` from Task 9. Task 9's code lists already name Task 8's two new codes (C1b). **Push after commit** (unblocks W-B). |
| E | 6 ∥ 7 ∥ 8 | `runService`; the Wisp routes and grants service; `intentService`. 6 needs 5. 7 needs 3, and comes after 4 because both edit `grants.test.ts`. 8 needs 9. |
| F | 13 ∥ (11 + 12) | 13 is test-only. 11 and 12 run as one subagent: Task 12 is written and seen red at Task 11 Step 2b. 13 needs 8 and 9; 12 needs 8, 9 and 10. |
| G | 14 alone | A migration. It comes after 13, because Task 13's first mutation control needs the trigger absent. Task 13 Step 3's second control (with the trigger dropped) runs here. |
| H | 19 (W01a steps) alone | — |

W01b:

| Group | Tasks | Why the tasks are disjoint and independent |
|---|---|---|
| W-A | 17 without locale files ∥ the 18-web parser (`wispThreadHash.ts` and its test) | Disjoint paths. The parser is pure. Task 17's tests assert on test ids and calls, not on text. |
| W-B | 16, with `locales/en/ai.json` only | Its refusal-text test needs the `en` string. It shares no file with W-A: fold it into W-A if W01a's group D is already pushed. |
| W-C | the rest of 18-web (`WispPost.tsx`, `WispConcernsPanel.tsx` and its test) ∥ the locale fan-out | Code vs locale files. The fan-out writes Task 17's and Task 18's keys to all 8 `ai.json` files and Task 16's keys to the 7 non-`en` files. It needs only the key names fixed in the Interfaces of Tasks 16–18. 18-web needs Task 16's panel. |
| W-D | 19 (whole wave) alone | — |

**Sonnet.**
- W01a: none. Every API task touches a migration, the intent state machine, a DB trigger, the grant guard, the autonomy resolver or a server-built link that must stay relative. Task 1 is pure code, but every later wave keys on its vocabulary.
- W01b: two items, each on Sonnet with an Opus reviewer:
  - the 18-web `parseReviewHash` parser (a pure helper);
  - the W-C locale fan-out (copy only).
- Tasks 16, 17 and the rest of 18-web stay on Opus. They cover card-state gating, `runAction` error handling and hash-click routing.

**Migration slots (W01a).**
- `2027-02-02-120000-wisp-assessment-trigger-kind.sql` (Task 2)
- `2027-02-02-120100-wisp-grants-assessment-autonomy.sql` (Task 3)
- `2027-02-02-120200-action-intents-terminal-status-final.sql` (Task 14)

The newest migration on `main` on 2026-11-30 is `2027-02-02-110100-device-mtls-renewal-request.sql`. Re-check it at session start and again at Task 19 Step 1 (`git ls-tree --name-only origin/main apps/api/migrations/ | sort | tail -1`). If a newer one has landed, rename only these three unshipped files forward, keep their order, and re-run Tasks 2, 3 and 14.

**Task 19 split.**
- **W01a, before its PR:** Steps 1–4 on its own branch. That includes the web typecheck, because Task 15 changes a shared type the web reads.
- **W01b (lands last) owns whole-wave verification.** On its branch, rebased on `main` with #12957 and W01a merged:
  - the shared-copy diff is empty;
  - Step 2 (API and web typecheck, `pnpm lint`) passes on the combined tree;
  - Step 3 (the api, web and shared unit suites) passes on the combined tree;
  - CI on its head is green, the integration job included. Re-run Step 4 locally only if the rebase touched `apps/api` or `packages/shared`.
  - Each "Acceptance" item of wave map W01 is matched to the merged test that proves it, and that list goes in the PR.

**PR bodies.**
- **W01a** carries:
  - `Closes #12969`, `Closes #12958` and `Closes #12945`;
  - Task 14's rolling-deploy caveat;
  - the note that Tasks 10 and 11 are in this PR;
  - the integration-job note;
  - the settings rule 9 block.
- **Why W01a closes #12958 and #12945.** Task 19 Step 5 assigns both closing lines to the wave's PR, and W01a's merge completes both fixes:
  - #12958 (a proposal never becomes a card) is fixed by Tasks 9, 11 and 12.
  - #12945 (a concern keeps showing "approval waiting") is fixed by Task 15's pending-only `approvalIntentId`. Every existing reader already uses that field, including today's web panel (wave map C8).
- **W01b** carries:
  - only `Closes #12974`;
  - the known limit that the mobile digest still opens the bare thread;
  - the rule 9 home (the grant settings panel);
  - one statement that covers both parts.
- Neither PR closes #12956.

---

### Task 1: Shared vocabulary

**Files:**
- Create: `packages/shared/src/types/wispAutonomy.ts`, `packages/shared/src/types/wispAutonomy.test.ts`
- Modify: `packages/shared/src/types/remediationTrigger.ts:6-9` (add `'wisp_assessment'`; add `wispAssessmentTriggerKey`), `packages/shared/src/types/remediationTrigger.test.ts`, `packages/shared/src/types/index.ts` (export the new module next to `./wispConcerns` at `:1059`)

**Interfaces:**
- Produces (wave map C1, C1a, C3, C8):
  - `ASSESSMENT_AUTONOMY_LEVELS = ['record_only', 'ask', 'act_within_policy', 'full_auto'] as const`, `type AssessmentAutonomyLevel`
  - `ASSESSMENT_AUTONOMY_RANK: Readonly<Record<AssessmentAutonomyLevel, 0 | 1 | 2 | 3>>`
  - `ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS = ['record_only', 'ask'] as const`, `type SelectableAssessmentAutonomyLevel`
  - `minAutonomyLevel(a: AssessmentAutonomyLevel, b: AssessmentAutonomyLevel): AssessmentAutonomyLevel`
  - `ASSESSMENT_AUTONOMY_REASON_MAX = 200`
  - `WISP_PROPOSAL_IDEMPOTENCY_PREFIX = 'wisp-proposal:'`, `wispProposalIdempotencyKey(runId: string, ordinal: number): string`
  - `WISP_PROPOSAL_REFUSAL_CODES` (the 18 codes of wave map C1a), `type WispProposalRefusalCode`
  - `WISP_RECORD_ONLY_ERROR_CODE = 'wisp_record_only'`, `wispRefusedErrorCode(code: WispProposalRefusalCode): string`, `parseWispClosedErrorCode(errorCode: string | null): { kind: 'record_only' } | { kind: 'refused'; code: WispProposalRefusalCode } | null`. An unknown suffix parses to `{ kind: 'refused', code: 'create_refused' }`.
  - `CONCERN_PROPOSAL_STATES` and `type ConcernProposalState` (the nine states of wave map C8), `deriveConcernProposalState(i: { status: string; errorCode: string | null }): ConcernProposalState`
  - `interface ConcernProposal` (wave map C8 wire shape)
  - `wispAssessmentTriggerKey(concernId: string | null): string | null`

- [ ] **Step 1: Write the failing tests**

```ts
// wispAutonomy.test.ts
it('ranks the four levels and takes the minimum', () => {
  expect(ASSESSMENT_AUTONOMY_LEVELS.map((l) => ASSESSMENT_AUTONOMY_RANK[l])).toEqual([0, 1, 2, 3]);
  expect(minAutonomyLevel('ask', 'record_only')).toBe('record_only');
  expect(minAutonomyLevel('full_auto', 'act_within_policy')).toBe('act_within_policy');
});
it('offers only the built levels', () => {
  expect([...ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS]).toEqual(['record_only', 'ask']);
});
it('keys a proposal by run and ordinal', () => {
  expect(wispProposalIdempotencyKey('R1', 0)).toBe('wisp-proposal:R1:0');
  expect(wispProposalIdempotencyKey('R1', 9).startsWith(WISP_PROPOSAL_IDEMPOTENCY_PREFIX)).toBe(true);
  expect(() => wispProposalIdempotencyKey('R1', -1)).toThrow();
});
it('lists the refusal codes, including the cap and the create-side codes', () => {
  expect(WISP_PROPOSAL_REFUSAL_CODES).toEqual(expect.arrayContaining(['propose_cap', 'effect_unpinnable', 'script_not_runnable', 'tier_not_proposable']));
  expect(WISP_PROPOSAL_REFUSAL_CODES).toHaveLength(18);
});
it('round-trips closed error codes', () => {
  expect(parseWispClosedErrorCode('wisp_record_only')).toEqual({ kind: 'record_only' });
  expect(parseWispClosedErrorCode(wispRefusedErrorCode('target_not_in_org'))).toEqual({ kind: 'refused', code: 'target_not_in_org' });
  expect(parseWispClosedErrorCode('wisp_refused:something_new')).toEqual({ kind: 'refused', code: 'create_refused' });
  expect(parseWispClosedErrorCode('no_eligible_approvers')).toBeNull();
});
it.each([
  [{ status: 'cancelled', errorCode: 'wisp_record_only' }, 'would_do'],
  [{ status: 'cancelled', errorCode: 'wisp_refused:agent_policy_denied' }, 'refused'],
  [{ status: 'pending_approval', errorCode: null }, 'awaiting_approval'],
  [{ status: 'approved', errorCode: null }, 'accepted'],
  [{ status: 'executing', errorCode: null }, 'accepted'],
  [{ status: 'completed', errorCode: null }, 'done'],
  [{ status: 'failed', errorCode: 'execution_lost' }, 'failed'],
  [{ status: 'rejected', errorCode: null }, 'declined'],
  [{ status: 'expired', errorCode: null }, 'expired'],
  [{ status: 'cancelled', errorCode: 'no_eligible_approvers' }, 'withdrawn'],
])('derives %j → %s', (intent, state) => expect(deriveConcernProposalState(intent)).toBe(state));

// remediationTrigger.test.ts
it('knows the wisp_assessment kind and builds its concern key', () => {
  expect(REMEDIATION_TRIGGER_KINDS).toContain('wisp_assessment');
  expect(wispAssessmentTriggerKey('C1')).toBe('wisp_assessment:concern:C1');
  expect(wispAssessmentTriggerKey(null)).toBeNull();
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd packages/shared && npx vitest run src/types/wispAutonomy.test.ts src/types/remediationTrigger.test.ts`
Expected: FAIL, module not found and `'wisp_assessment'` missing.

- [ ] **Step 3: Implement**

`wispProposalIdempotencyKey` throws on a negative or non-integer ordinal. `deriveConcernProposalState` checks `parseWispClosedErrorCode` first for `cancelled`. `wispAssessmentTriggerKey` uses `buildTriggerKey(['wisp_assessment', 'concern', concernId])`.

- [ ] **Step 4: Run tests to verify they pass**

Run: the Step 2 command, then `cd packages/shared && npx vitest run src/validators/remediationTrigger.test.ts`
Expected: PASS (the validator derives its enum from the list).

- [ ] **Step 5: Commit**

```bash
git add packages/shared/src/types/wispAutonomy.ts packages/shared/src/types/wispAutonomy.test.ts packages/shared/src/types/remediationTrigger.ts packages/shared/src/types/remediationTrigger.test.ts packages/shared/src/types/index.ts
git commit -m "feat(shared): assessment autonomy levels, proposal identity, closed-proposal codes and the wisp_assessment trigger kind (#12956)"
```

---

### Task 2: Migration A — trigger kind, level columns and the proposal identity index

**Files:**
- Create: `apps/api/migrations/2027-02-02-120000-wisp-assessment-trigger-kind.sql`
- Modify: `apps/api/src/db/schema/actionIntents.ts` (two columns after `triggerKey` at `:232`; the partial unique index in the table-options block beside `scopeDeviceIdx` at `:544`), `apps/api/src/services/tenantExportPolicyRegistry.ts:76` (`assessment_autonomy`, `assessment_autonomy_reason` → `included`)
- Test: `apps/api/src/db/migration-action-intents.test.ts` (hand-written deny-list), `apps/api/src/__tests__/integration/remediationTriggerCheck.integration.test.ts`, `apps/api/src/__tests__/integration/actionIntentsImmutabilityTrigger.integration.test.ts`

**Interfaces:**
- Consumes: `REMEDIATION_TRIGGER_KINDS`, `ASSESSMENT_AUTONOMY_REASON_MAX` (Task 1).
- Produces: `actionIntents.assessmentAutonomy: text('assessment_autonomy').$type<AssessmentAutonomyLevel>()`, `actionIntents.assessmentAutonomyReason: text('assessment_autonomy_reason')`; constraints `action_intents_assessment_autonomy_chk`, `_reason_chk`, `_origin_chk` (wave map C4); index `action_intents_wisp_proposal_uq` (wave map C1).

SQL contents, in order:
1. System scope.
2. For each of `action_intents`, `script_executions`, `automation_action_results`: `DROP CONSTRAINT IF EXISTS <table>_trigger_kind_chk`, then re-add it with the eleven kinds of `2026-10-16-182900-remediation-trigger-provenance.sql:19-21` plus `'wisp_assessment'`.
3. The two `ADD COLUMN IF NOT EXISTS`.
4. The three CHECKs, each drop-then-add.
5. `CREATE UNIQUE INDEX IF NOT EXISTS action_intents_wisp_proposal_uq ON action_intents (org_id, requesting_agent_run_id, idempotency_key) WHERE trigger_kind = 'wisp_assessment'`. No existing row matches the predicate, so the build only scans.
6. `CREATE OR REPLACE FUNCTION action_intents_block_content_update()`, copied verbatim from `2027-01-19-110200-action-intents-origin-auth-epoch.sql:33-75`, plus the two `OR NEW.<col> IS DISTINCT FROM OLD.<col>` lines. Keep the `RAISE` text byte-identical (`src/testUtils/actionIntentsTriggerDenyList.ts` anchors on it).

Header comment: why each object exists (wave map C1, C2, C4); no rows written.

- [ ] **Step 1: Write the failing tests**

In `migration-action-intents.test.ts`, add `'assessment_autonomy'` and `'assessment_autonomy_reason'` to the hand-written expected deny-list. In `remediationTriggerCheck.integration.test.ts`, update the header's "eleven" to twelve and add:

```ts
it('accepts the wisp_assessment kind with a level and reason', async () => {
  await expect(insertIntent({ triggerKind: 'wisp_assessment', assessmentAutonomy: 'ask', assessmentAutonomyReason: 'grant_live:ask' })).resolves.toBeDefined();
});
it('pairs the level and reason with wisp_assessment, both ways', async () => {
  await expect(insertIntent({ triggerKind: 'wisp_assessment', assessmentAutonomy: null, assessmentAutonomyReason: null })).rejects.toThrow(/action_intents_assessment_autonomy_origin_chk/);
  await expect(insertIntent({ triggerKind: 'alert', assessmentAutonomy: 'ask', assessmentAutonomyReason: 'x' })).rejects.toThrow(/action_intents_assessment_autonomy_origin_chk/);
  await expect(insertIntent({ triggerKind: 'wisp_assessment', assessmentAutonomy: 'ask', assessmentAutonomyReason: null })).rejects.toThrow(/action_intents_assessment_autonomy_origin_chk/);
  await expect(insertIntent({ triggerKind: 'wisp_assessment', assessmentAutonomy: 'bogus' as never, assessmentAutonomyReason: 'x' })).rejects.toThrow(/action_intents_assessment_autonomy_chk/);
  await expect(insertIntent({ triggerKind: 'wisp_assessment', assessmentAutonomy: 'ask', assessmentAutonomyReason: 'x'.repeat(201) })).rejects.toThrow(/action_intents_assessment_autonomy_reason_chk/);
});
it('one row per (org, run, key) for wisp_assessment, in every status', async () => {
  const row = { triggerKind: 'wisp_assessment', assessmentAutonomy: 'record_only', assessmentAutonomyReason: 'r', idempotencyKey: 'wisp-proposal:R:0', status: 'cancelled' } as const;
  await insertIntent(row);
  await expect(insertIntent(row)).rejects.toThrow(/action_intents_wisp_proposal_uq/);
});
it('the identity index ignores every other trigger kind', async () => {
  const row = { triggerKind: 'alert', idempotencyKey: 'k', status: 'cancelled' } as const;
  await insertIntent(row); await expect(insertIntent(row)).resolves.toBeDefined();
});
```

(`insertIntent` stands for an intent insert built on the file's `seedFixture()` at `:51`; add it if the file has none. Each expected failure runs in its own transaction.) `actionIntentsImmutabilityTrigger.integration.test.ts` derives one rejecting-UPDATE case per deny-listed column. Add fixture values for the two new columns (a `wisp_assessment` row) if its per-column fixture map needs them.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/api && npx vitest run src/db/migration-action-intents.test.ts`
Expected: FAIL, deny-list lacks the two columns.
Run: `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/remediationTriggerCheck.integration.test.ts`
Expected: FAIL, `action_intents_trigger_kind_chk` rejects `wisp_assessment`.

- [ ] **Step 3: Write the migration, the Drizzle columns and index, and the export classification**

- [ ] **Step 4: Run tests to verify they pass**

Run: the two Step 2 commands, then:
- `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/actionIntentsImmutabilityTrigger.integration.test.ts src/__tests__/integration/tenant-export-policy.integration.test.ts`
- `cd apps/api && npx vitest run src/db/migrationRlsScope.test.ts`
- `pnpm db:check-drift`

Expected: PASS; drift clean.

- [ ] **Step 5: Commit**

```bash
git add apps/api/migrations/2027-02-02-120000-wisp-assessment-trigger-kind.sql apps/api/src/db/schema/actionIntents.ts apps/api/src/services/tenantExportPolicyRegistry.ts apps/api/src/db/migration-action-intents.test.ts apps/api/src/__tests__/integration/remediationTriggerCheck.integration.test.ts apps/api/src/__tests__/integration/actionIntentsImmutabilityTrigger.integration.test.ts
git commit -m "feat(api): wisp_assessment trigger kind, immutable level and reason on action intents, one row per proposal (#12956)"
```

---

### Task 3: Migration B — `wisp_grants.assessment_autonomy` and its guard

**Files:**
- Create: `apps/api/migrations/2027-02-02-120100-wisp-grants-assessment-autonomy.sql`, `apps/api/src/__tests__/integration/wispGrantsAssessmentAutonomy.integration.test.ts`
- Modify: `apps/api/src/db/schema/wisp.ts:104` (add the column, and `check('wisp_grants_assessment_autonomy_chk', …)` beside the existing checks at `:126-130`), `apps/api/src/services/tenantExportPolicyRegistry.ts:1206` (`assessment_autonomy` → `included`)

**Interfaces:**
- Produces: `wispGrants.assessmentAutonomy: text('assessment_autonomy').$type<AssessmentAutonomyLevel>().notNull().default('ask')`.

SQL:
1. System scope.
2. `ADD COLUMN IF NOT EXISTS assessment_autonomy text NOT NULL DEFAULT 'ask'`.
3. `ALTER TABLE wisp_grants DROP CONSTRAINT IF EXISTS wisp_grants_assessment_autonomy_chk;`, then `ADD CONSTRAINT … CHECK (assessment_autonomy IN ('record_only','ask','act_within_policy','full_auto'))`. The drop-then-add makes it re-runnable.
4. `wisp_grants_update_guard()` and `wisp_grants_insert_guard()`, copied verbatim from `2027-01-22-120000-wisp-grants-unattended-reads.sql:27-100`, plus wave map C3's rules.

Compare ranks in SQL with `array_position(ARRAY['record_only','ask','act_within_policy','full_auto'], <value>)`. The insert trigger already exists; only the function is replaced.

- [ ] **Step 1: Write the failing test**

Real Postgres, as `breeze_app` where the case needs a user context (follow `wispCheckInsRls.integration.test.ts` for context setup). Each expected failure runs in its own transaction:

```ts
it('defaults to ask', async () => expect((await insertGrant()).assessment_autonomy).toBe('ask'));
it('refuses a value outside the four', async () =>
  expect(setLevel(grantorCtx, 'bogus')).rejects.toThrow(/wisp_grants_assessment_autonomy_chk/));
it('lets the grantor lower and raise within the pin', async () => {
  await setLevel(grantorCtx, 'record_only');
  await setLevel(grantorCtx, 'ask');
});
it('refuses a non-grantor in either direction', async () =>
  expect(setLevel(partnerAdminCtx, 'record_only')).rejects.toMatchObject({ code: '42501' }));
it('refuses act_within_policy without a revision that pins it', async () =>
  expect(setLevel(grantorCtx, 'act_within_policy')).rejects.toThrow(/requires a current revision that pins it/));
it('accepts act_within_policy when the current revision pins it (system path, for W03)', async () => {
  const rev = await insertRevision({ assessmentAutonomy: 'act_within_policy' });
  await pointAt(rev); await setLevel(systemCtx, 'act_within_policy');
});
it('falls back to ask when the revision is erased underneath', async () => { /* delete revision; expect 'ask' */ });
it('a new grant cannot start above ask outside system scope', async () =>
  expect(insertGrant({ assessment_autonomy: 'full_auto' }, grantorCtx)).rejects.toMatchObject({ code: '42501' }));
it('the migration re-runs cleanly', async () => {
  await replayMigration('2027-02-02-120100-wisp-grants-assessment-autonomy.sql'); // existing integration helper (inferred name; use the one the suite already uses)
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/wispGrantsAssessmentAutonomy.integration.test.ts`
Expected: FAIL, column does not exist.

- [ ] **Step 3: Write the migration, the Drizzle column and the export classification**

- [ ] **Step 4: Run tests to verify they pass**

Run:
- the Step 2 command;
- `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/tenant-export-policy.integration.test.ts src/__tests__/integration/tenantExportErasureRoundtrip.integration.test.ts`;
- `cd apps/api && npx vitest run src/db/migrationRlsScope.test.ts`;
- `pnpm db:check-drift`.

Expected: PASS; drift clean.

- [ ] **Step 5: Commit**

```bash
git add apps/api/migrations/2027-02-02-120100-wisp-grants-assessment-autonomy.sql apps/api/src/db/schema/wisp.ts apps/api/src/services/tenantExportPolicyRegistry.ts apps/api/src/__tests__/integration/wispGrantsAssessmentAutonomy.integration.test.ts
git commit -m "feat(api): wisp_grants.assessment_autonomy, grantor-only and bounded by the revision pin (#12956)"
```

---

### Task 4: The ceiling carries the level; nothing in W01 pins one

**Files:**
- Modify:
  - `apps/api/src/db/schema/wisp.ts:51-74` (`WispCeilingSnapshot.assessmentAutonomy?: AssessmentAutonomyLevel`);
  - `apps/api/src/services/wisp/grantAuthority.ts`: `GrantCeiling` at `:96-104`, `ceilingSnapshotHash` at `:373-386`, `wispCeilingSnapshotSchema` at `:667-676`, `resolveGrantCeiling` at `:700-766`.
- Test: `apps/api/src/services/wisp/grantAuthority.test.ts`, `apps/api/src/services/wisp/grants.test.ts`

**Interfaces:**
- Produces: `GrantCeiling.assessmentAutonomy: { pinned: AssessmentAutonomyLevel | null; live: AssessmentAutonomyLevel }`. It is required on the type; `resolveGrantCeiling` is its only producer; test fixtures default to `{ pinned: null, live: 'ask' }`.
- Does **not** add an `assessmentAutonomy` option to `buildGrantSnapshot` (`grants.ts:221-242`). W03 adds it with the step-up writer.

- [ ] **Step 1: Write the failing tests**

```ts
// grantAuthority.test.ts
it('keeps every existing hash: absent and ask fold nothing', () => {
  expect(ceilingSnapshotHash({ ...SNAP })).toBe(ceilingSnapshotHash({ ...SNAP, assessmentAutonomy: 'ask' }));
});
it('folds a raised maximum into the hash', () => {
  expect(ceilingSnapshotHash({ ...SNAP, assessmentAutonomy: 'act_within_policy' })).not.toBe(ceilingSnapshotHash(SNAP));
});
it('fails closed on a malformed level', () => {
  expect(wispCeilingSnapshotSchema.safeParse({ ...SNAP, assessmentAutonomy: 'turbo' }).success).toBe(false);
});
it('resolveGrantCeiling returns the pinned and live levels', async () => {
  // existing resolveGrantCeiling harness: grant row assessmentAutonomy 'record_only', snapshot without the key
  expect((await resolveGrantCeiling(G, R)).assessmentAutonomy).toEqual({ pinned: null, live: 'record_only' });
});
// grants.test.ts — item 13: W01 has no writer for the revision key
it('createGrant and refreshGrant (with and without unattended reads) never pin a level', async () => {
  for (const write of [() => createGrant(args), () => refreshGrant(refreshArgs), () => refreshGrant({ ...refreshArgs, unattendedReads: true })]) {
    await write();
    expect(h.insertedRevision.ceilingSnapshot).not.toHaveProperty('assessmentAutonomy');
  }
});
```

Add a static case to `grants.test.ts`. It reads every non-test `.ts` under `apps/api/src` and asserts that `insert(wispGrantRevisions)` appears only in `services/wisp/grants.ts`, exactly twice (`:413`, `:489`). A third revision writer must then be reviewed against this rule.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/api && npx vitest run src/services/wisp/grantAuthority.test.ts src/services/wisp/grants.test.ts`
Expected: FAIL on the ceiling cases. The no-pin and static cases pass from the start. They are guards; their mutation control is in Step 4.

- [ ] **Step 3: Implement**

The hash adds `...(snapshot.assessmentAutonomy && snapshot.assessmentAutonomy !== 'ask' ? { assessmentAutonomy: snapshot.assessmentAutonomy } : {})` after the `unattendedReads` line. `resolveGrantCeiling` adds `assessmentAutonomy: wispGrants.assessmentAutonomy` to its select. Update every `GrantCeiling` literal that the typecheck finds in test fixtures.

- [ ] **Step 4: Run tests, mutation control, typecheck**

Run: the Step 2 command and the API typecheck. Expected: PASS; tsc exit 0.
Mutation control: temporarily add `assessmentAutonomy: 'ask'` to `buildGrantSnapshot`'s return; the no-pin case must go red. Revert.

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/db/schema/wisp.ts apps/api/src/services/wisp/grantAuthority.ts apps/api/src/services/wisp/grantAuthority.test.ts apps/api/src/services/wisp/grants.test.ts
git commit -m "feat(wisp): the grant ceiling carries the pinned and live assessment autonomy (#12956)"
```

---

### Task 5: `resolveAssessmentAutonomy` and the live read

**Files:**
- Create: `apps/api/src/services/wisp/assessmentAutonomy.ts`, `apps/api/src/services/wisp/assessmentAutonomy.test.ts`

**Interfaces:**
- Produces (wave map C2, verbatim): `AssessmentAutonomyTerm`, `AssessmentAutonomyTerms`, `AssessmentAutonomyResolution`, `resolveAssessmentAutonomy(terms): AssessmentAutonomyResolution`, `readLiveAssessmentAutonomy(grantId: string): Promise<AssessmentAutonomyLevel>`.
- Also: `termsFromCeiling(ceiling: Pick<GrantCeiling, 'assessmentAutonomy'>, opts: { admitted: AssessmentAutonomyLevel | null; live?: AssessmentAutonomyLevel; opKey: string | null }): AssessmentAutonomyTerms`. `live` overrides the ceiling's value, for the finalizer's per-proposal re-read.

- [ ] **Step 1: Write the failing tests**

```ts
const t = (o: Partial<AssessmentAutonomyTerms> = {}): AssessmentAutonomyTerms =>
  ({ revisionMax: null, live: 'ask', admitted: null, opKey: null, ...o });
it.each([
  [t(), { level: 'ask', limitedBy: null, reason: 'grant_live:ask' }],
  [t({ live: 'record_only' }), { level: 'record_only', limitedBy: null, reason: 'grant_live:record_only' }],
  [t({ admitted: 'record_only' }), { level: 'record_only', limitedBy: 'admission', reason: 'admission:record_only' }],
  [t({ live: 'record_only', admitted: 'ask' }), { level: 'record_only', limitedBy: null, reason: 'grant_live:record_only' }],
  [t({ live: 'act_within_policy', revisionMax: null }), { level: 'ask', limitedBy: 'grant_revision', reason: 'grant_revision:ask' }],
  [t({ live: 'full_auto', revisionMax: 'full_auto' }), { level: 'ask', limitedBy: 'not_built', reason: 'not_built:full_auto' }],
])('resolves %j', (terms, out) => expect(resolveAssessmentAutonomy(terms)).toEqual(out));
it('is never above the admitted level, whatever the live value', () => {
  for (const live of ASSESSMENT_AUTONOMY_LEVELS) {
    expect(ASSESSMENT_AUTONOMY_RANK[resolveAssessmentAutonomy(t({ live, admitted: 'record_only' })).level]).toBe(0);
  }
});
it('keeps every reason within the column bound', () => {
  for (const live of ASSESSMENT_AUTONOMY_LEVELS) for (const admitted of [null, ...ASSESSMENT_AUTONOMY_LEVELS])
    expect(resolveAssessmentAutonomy(t({ live, admitted })).reason.length).toBeLessThanOrEqual(ASSESSMENT_AUTONOMY_REASON_MAX);
});
it('reads a missing or inactive grant as record_only', async () => {
  h.grantRow = null; expect(await readLiveAssessmentAutonomy(G)).toBe('record_only');
  h.grantRow = { status: 'paused', assessmentAutonomy: 'ask' }; expect(await readLiveAssessmentAutonomy(G)).toBe('record_only');
  h.grantRow = { status: 'active', assessmentAutonomy: 'ask' }; expect(await readLiveAssessmentAutonomy(G)).toBe('ask');
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/api && npx vitest run src/services/wisp/assessmentAutonomy.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement**

The resolver takes the minimum over the terms in wave map C2's tie order, then clamps to the highest level in `ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS` with term `not_built`. `limitedBy` is `null` when the result equals `live`. `reason` is `` `${limitedBy ?? 'grant_live'}:${winningValue}` ``; for `not_built`, the winning value is the level that was clamped. `readLiveAssessmentAutonomy` selects `status, expires_at, assessment_autonomy` by id in `runOutsideDbContext(() => withSystemDbAccessContext(...))`.

- [ ] **Step 4: Run tests to verify they pass**

Run: the Step 2 command. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/services/wisp/assessmentAutonomy.ts apps/api/src/services/wisp/assessmentAutonomy.test.ts
git commit -m "feat(wisp): resolveAssessmentAutonomy, the one resolver for an assessment's level (#12956)"
```

---

### Task 6: Admission records the level

**Files:**
- Modify:
  - `packages/shared/src/types/aiAgents.ts:792-800`: add `AiAgentPolicySnapshot.wispAssessmentAutonomy?: AssessmentAutonomyResolution`. Its docstring says it is optional, absent reads as `'ask'`, and the version is not bumped (citing the `supervisedActionKeys` precedent at `:625-631`).
  - `apps/api/src/services/aiAgents/runService.ts`, where `resolved` is built after the grant ceiling (`:1456-1470`).
- Test: `apps/api/src/services/aiAgents/runService.assessment.test.ts`

**Interfaces:**
- Consumes: `resolveAssessmentAutonomy`, `termsFromCeiling` (Task 5); `GrantCeiling.assessmentAutonomy` (Task 4).
- Produces: every assessment run's `policy_snapshot.wispAssessmentAutonomy`. No other profile carries the key.

- [ ] **Step 1: Write the failing tests**

```ts
it('stamps the admitted level on an assessment run', async () => {
  ceiling.assessmentAutonomy = { pinned: null, live: 'record_only' };
  await admitAssessment();
  expect(insertedRun().policySnapshot.wispAssessmentAutonomy).toEqual({ level: 'record_only', limitedBy: null, reason: 'grant_live:record_only' });
});
it('leaves every other profile without the key', async () => {
  await admitAnalysis();
  expect(insertedRun().policySnapshot).not.toHaveProperty('wispAssessmentAutonomy');
});
it('still forces shadow for an assessment at every level', async () => {
  ceiling.assessmentAutonomy = { pinned: null, live: 'ask' };
  await admitAssessment();
  expect(insertedRun().modeAtStart).toBe('shadow');
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/api && npx vitest run src/services/aiAgents/runService.assessment.test.ts`
Expected: FAIL on the first case.

- [ ] **Step 3: Implement**

Compute with `admitted: null, opKey: null` only when `(input.profile ?? 'full') === 'assessment' && grantCeiling`. The forced shadow at `runService.ts:1561-1565` is unchanged in W01.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd apps/api && npx vitest run src/services/aiAgents/runService.assessment.test.ts src/services/aiAgents/runService.grantAdmission.test.ts`; `cd packages/shared && npx vitest run src/types/aiAgents.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/shared/src/types/aiAgents.ts apps/api/src/services/aiAgents/runService.ts apps/api/src/services/aiAgents/runService.assessment.test.ts
git commit -m "feat(wisp): an assessment run records the autonomy level it was admitted at (#12956)"
```

---

### Task 7: Grant settings API

**Files:**
- Modify:
  - `apps/api/src/routes/wisp.ts`: `settingsBody` at `:186-195`, the PATCH handler at `:314-327`, `WispGrantDto` and `toDto` at `:65-102`, the header comment at `:12`;
  - `apps/api/src/services/wisp/grants.ts`: `WispGrant` at `:53-71`, `toGrant` at `:134-150`, `updateGrantSettings` at `:571-640`;
  - `apps/api/src/routes/wispThreads.ts:169-339` (the thread payload's grant fields).
- Test: `apps/api/src/routes/wisp.test.ts`, `apps/api/src/services/wisp/grants.test.ts`, `apps/api/src/routes/wispThreads.test.ts`

**Interfaces:**
- Consumes: `ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS` (Task 1), the column (Task 3).
- Produces: `PATCH /wisp/grants/:id/settings { assessmentAutonomy?: 'record_only' | 'ask' }`; `WispGrantDto.assessmentAutonomy: AssessmentAutonomyLevel`; thread payload `grant.assessmentAutonomy`.

- [ ] **Step 1: Write the tests**

```ts
// routes/wisp.test.ts
it.each(['act_within_policy', 'full_auto', 'bogus'])('refuses %s with 400 and writes nothing', async (level) => {
  const res = await patchSettings({ assessmentAutonomy: level });
  expect(res.status).toBe(400);
  expect(h.updateGrantSettings).not.toHaveBeenCalled();
});
it('accepts record_only and returns it on the DTO', async () => {
  h.updateGrantSettings.mockResolvedValue(grant({ assessmentAutonomy: 'record_only' }));
  const res = await patchSettings({ assessmentAutonomy: 'record_only' });
  expect(res.status).toBe(200);
  expect((await res.json()).assessmentAutonomy).toBe('record_only');
});
// services/wisp/grants.test.ts
it('only the grantor may change the level', async () => {
  await expect(updateGrantSettings({ auth: partnerAdmin, grantId: G, patch: { assessmentAutonomy: 'record_only' } }))
    .rejects.toMatchObject({ code: 'forbidden' });
});
it('audits the change from and to', async () => {
  await updateGrantSettings({ auth: grantor, grantId: G, patch: { assessmentAutonomy: 'record_only' } });
  expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({
    details: expect.objectContaining({ from: expect.objectContaining({ assessmentAutonomy: 'ask' }), to: expect.objectContaining({ assessmentAutonomy: 'record_only' }) }),
  }));
});
// routes/wispThreads.test.ts
it('the thread payload carries the grant level', async () => { /* expect grant.assessmentAutonomy === 'ask' */ });
```

- [ ] **Step 2: Run tests and read which fail**

Run: `cd apps/api && npx vitest run src/routes/wisp.test.ts src/services/wisp/grants.test.ts src/routes/wispThreads.test.ts`
Expected: FAIL on the `record_only` accept, grantor-only, audit and payload cases. **The three refusal cases already pass today**, because `settingsBody` is a `strictObject` that rejects any unknown key (`routes/wisp.ts:186-195`). They stay as guards, and Step 4's mutation control proves they can fail.

- [ ] **Step 3: Implement**

- `settingsBody` adds `assessmentAutonomy: z.enum(ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS).optional()`, and its `.refine` names the field.
- `updateGrantSettings` applies the same grantor check it uses for `unattendedReads: false` (`grants.ts:606-608`), and adds the field to `set`, `from` and `to`.
- Both selectable levels are at or below the default pin `'ask'`, so neither direction needs a step-up.

- [ ] **Step 4: Run tests and a mutation control**

Run: the Step 2 command, plus `cd apps/api && npx vitest run src/routes/wisp.entitlement.contract.test.ts`. Expected: PASS.
Mutation control: temporarily widen the enum to `ASSESSMENT_AUTONOMY_LEVELS`; the `act_within_policy` and `full_auto` refusal cases must go red. Revert.

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/routes/wisp.ts apps/api/src/routes/wisp.test.ts apps/api/src/services/wisp/grants.ts apps/api/src/services/wisp/grants.test.ts apps/api/src/routes/wispThreads.ts apps/api/src/routes/wispThreads.test.ts
git commit -m "feat(wisp): the grantor sets Record only or Ask first; the unbuilt levels are refused (#12956)"
```

---

### Task 8: `createActionIntent` takes one `wispAssessment` input

**Files:**
- Modify `apps/api/src/services/actionIntents/intentService.ts`:
  - `CreateActionIntentInput` (`:211-444`);
  - pre-DB validation near the scope checks (`:1771-1785`);
  - the run load (`:2191-2207`): add `profile` and `grantId`;
  - key derivation (`:2496-2514`);
  - the insert (`:3090-3237`) and the steps it gates (`:2978-3052`, `:3342-3350`, `:3379-3402`, `:3413-3436`, `:3442-3447`, `:3467-3473`);
  - `runDeferredHumanFanout`'s CAS (`:3820-3824`).
- Create test: `apps/api/src/services/actionIntents/intentService.wispAssessment.test.ts` (same mocking setup as `intentService.scope.test.ts`)

**Interfaces:**
- Consumes: Task 1 constants; Task 2 columns and index.
- Produces:
  - `CreateActionIntentInput.wispAssessment?: { level: SelectableAssessmentAutonomyLevel; reason: string; ordinal: number; concernId: string | null }` (TRUSTED, INTERNAL-ONLY);
  - derived internally: `trigger = { kind: 'wisp_assessment', refId: run.id, key: wispAssessmentTriggerKey(concernId) }`, `idempotencyKey = wispProposalIdempotencyKey(run.id, ordinal)`, `assessment_autonomy = level`, `assessment_autonomy_reason = reason`, closed at insert iff `level === 'record_only'`;
  - new `ActionIntentError` codes `wisp_input_invalid` and `idempotency_key_reserved` (both faults in wave map C1b);
  - `runDeferredHumanFanout` CAS: `policy_decision_state = 'unattempted' AND status = 'pending_approval'`.

`createActionIntent` already honours a caller-supplied key for any principal (`explicitKey` at `:1057-1076`, `:2498`). This task does not use that path for Wisp. It derives the key itself so that it cannot disagree with `wispAssessment`.

- [ ] **Step 1: Write the failing tests**

```ts
const wisp = (o = {}) => ({ wispAssessment: { level: 'ask' as const, reason: 'grant_live:ask', ordinal: 0, concernId: C1, ...o }, scope: { deviceId: DEV } });
it('refuses wispAssessment from a run that is not an assessment under a grant', async () => {
  h.run = { ...h.run, profile: 'full', grantId: null };
  await expect(createActionIntent(agentAuth, { ...base, ...wisp() })).rejects.toMatchObject({ code: 'wisp_input_invalid' });
});
it.each([
  ['a human principal', userAuth, {}],
  ['a wisp_assessment trigger without wispAssessment', agentAuth, { trigger: { kind: 'wisp_assessment' } }],
  ['a trigger alongside wispAssessment', agentAuth, { ...wisp(), trigger: { kind: 'alert' } }],
  ['an explicit key alongside wispAssessment', agentAuth, { ...wisp(), idempotencyKey: 'k' }],
  ['a reason over 200 chars', agentAuth, wisp({ reason: 'x'.repeat(201) })],
])('refuses %s', async (_n, auth, extra) => {
  await expect(createActionIntent(auth, { ...base, ...wisp(), ...extra })).rejects.toMatchObject({ code: 'wisp_input_invalid' });
});
it('refuses a reserved key from any other caller', async () => {
  await expect(createActionIntent(mcpAuth, { ...mcpBase, idempotencyKey: 'wisp-proposal:R:0' })).rejects.toMatchObject({ code: 'idempotency_key_reserved' });
});
it('Ask: a scoped pending card, human_required, keyed by run and ordinal', async () => {
  const out = await createActionIntent(agentAuth, { ...base, ...wisp() });
  expect(out.status).toBe('pending_approval');
  expect(h.insertedIntent).toMatchObject({
    triggerKind: 'wisp_assessment', triggerRefId: RUN, triggerKey: `wisp_assessment:concern:${C1}`,
    assessmentAutonomy: 'ask', assessmentAutonomyReason: 'grant_live:ask',
    idempotencyKey: `wisp-proposal:${RUN}:0`, scopeDeviceId: DEV, policyDecisionState: 'human_required',
  });
  expect(h.lastOnConflictTarget).toEqual(['org_id', 'requesting_agent_run_id', 'idempotency_key']);
  expect(h.approvalInserts.length).toBeGreaterThan(0);
});
it('Record only: inserted closed, with no side effects', async () => {
  const out = await createActionIntent(agentAuth, { ...base, ...wisp({ level: 'record_only', reason: 'grant_live:record_only' }) });
  expect(out).toMatchObject({ status: 'cancelled', errorCode: 'wisp_record_only', approvalRequestIds: [] });
  expect(h.insertedIntent).toMatchObject({ status: 'cancelled', policyDecisionState: 'human_required', decidedVia: null, releaseBy: null });
  expect(h.insertedIntent.correlationId).toMatch(/^[0-9a-f-]{36}$/);
  expect(h.approvalInserts).toHaveLength(0);
  expect(h.outboxInserts).toHaveLength(0);
  expect(h.consumeProposalForIntent).not.toHaveBeenCalled();
  expect(h.evaluateScriptReviewerAutonomy).not.toHaveBeenCalled();
  expect(h.triggerPolicyDecisionAttempt).not.toHaveBeenCalled();
});
it('a conflict on the proposal identity returns the existing row, in any status', async () => {
  h.onConflictReturnsNothing = true;
  h.existingByIdentity = { id: 'first', status: 'cancelled', errorCode: 'wisp_refused:agent_policy_denied' };
  const out = await createActionIntent(agentAuth, { ...base, ...wisp() });
  expect(out).toMatchObject({ id: 'first', replayed: true, status: 'cancelled' });
  expect(h.approvalInserts).toHaveLength(0);
});
it('Record only still runs every check a card runs', async () => {
  h.agentGuardrailVerdict = { allowed: false };
  await expect(createActionIntent(agentAuth, { ...base, ...wisp({ level: 'record_only' }) })).rejects.toMatchObject({ code: 'agent_policy_denied' });
});
// runDeferredHumanFanout
it('never fans out a terminal intent, even one still unattempted', async () => {
  h.intentRow = { ...h.intentRow, status: 'cancelled', policyDecisionState: 'unattempted' };
  await runDeferredHumanFanout(INTENT);
  expect(paramsOf(h.lastUpdateWhere)).toContain('pending_approval');
  expect(h.approvalInserts).toHaveLength(0);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/api && npx vitest run src/services/actionIntents/intentService.wispAssessment.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

- **Pre-DB:** shape checks on `wispAssessment`, and the combinations refused in the test above. A caller-supplied key that starts with `WISP_PROPOSAL_IDEMPOTENCY_PREFIX` → `idempotency_key_reserved`.
- **After the run load:** with `wispAssessment`, require `run.profile === 'assessment' && run.grantId !== null`.
- **Key:** with `wispAssessment`, `deriveIntentIdempotencyKey` is bypassed for `wispProposalIdempotencyKey(run.id, ordinal)`.
- **Insert, Wisp branch:**
  - `onConflictDoNothing({ target: [orgId, requestingAgentRunId, idempotencyKey], where: eq(triggerKind, 'wisp_assessment') })`;
  - on no row returned, select by that triple and return it with `isNew: false`, with no identity-mismatch check: the first outcome for `(run, ordinal)` is final.
- **Insert, every other caller:** the existing live-index arbiter and replay branch (`:3233-3332`) are unchanged.
- **At `record_only`:**
  - insert with `status: 'cancelled'`, `errorCode: WISP_RECORD_ONLY_ERROR_CODE`, `decidedAt: new Date()`;
  - use `policyDecisionState: 'human_required'` instead of `resolvePolicyDecisionState`'s value;
  - skip the script-reviewer and ticket evaluators, the proposal claim, the operation reservation, the fan-out and both outbox inserts.
- **Audit:** the post-commit audit already reports a `cancelled` row with its `errorCode` (`:3622-3650`).
- **Comments:** add one at each skipped site naming wave map C1.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd apps/api && npx vitest run src/services/actionIntents/intentService.wispAssessment.test.ts src/services/actionIntents/intentService.test.ts src/services/actionIntents/intentService.scope.test.ts src/services/actionIntents/intentService.sweepAct.test.ts src/services/actionIntents/policyDecide.sweepFlagOff.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/services/actionIntents/intentService.ts apps/api/src/services/actionIntents/intentService.wispAssessment.test.ts
git commit -m "feat(api): createActionIntent takes one wispAssessment input; Record only is closed at insert; one row per proposal (#12956)"
```

---

### Task 9: Refused proposals, the refusal/fault split and the device target

**Files:**
- Create: `apps/api/src/services/actionIntents/closedProposal.ts` + `.test.ts`, `apps/api/src/services/wisp/proposalTarget.ts` + `.test.ts`
- Modify: `apps/api/src/__tests__/parkedFanout.contract.test.ts`. If `services/wisp/proposalTarget.ts` is discovered, classify it as EXEMPT: "reads the one device a proposal names, by id, pinned to the run's org, which a ceiling org never makes a holding org; selects no targets and runs nothing".

**Interfaces:**
- Produces:
  - `CLOSED_PROPOSAL_LIFECYCLE`: the lifecycle column values of wave map C1, also used by Task 8's branch.
  - `recordRefusedProposal(input: { agentAuth: AuthContext; run: { id: string; orgId: string; agentId: string }; partnerId: string; ordinal: number; toolName: string; input: Record<string, unknown>; reason: string; tier: number; refusal: WispProposalRefusalCode; level: AssessmentAutonomyLevel; levelReason: string; concernId: string | null; target: { deviceId: string; displayName: string } | null }): Promise<{ id: string; replayed: boolean }>`
  - `classifyCreateError(err: ActionIntentError): { kind: 'refusal'; code: WispProposalRefusalCode } | { kind: 'fault' }` (wave map C1b; an unknown code is a fault)
  - `REFUSAL_ERROR_CODES`, `FAULT_ERROR_CODES`: the two lists, exported for the coverage test.
  - `resolveProposalDeviceTarget` (wave map C5, verbatim signature)

- [ ] **Step 1: Write the failing tests**

```ts
// closedProposal.test.ts
it('writes one closed row with no executable payload', async () => {
  await recordRefusedProposal({ ...input, ordinal: 3, input: { action: 'restart', serviceName: 'x', deviceId: DEV }, refusal: 'agent_policy_denied' });
  expect(h.inserted).toMatchObject({
    status: 'cancelled', errorCode: 'wisp_refused:agent_policy_denied', policyDecisionState: 'human_required',
    arguments: { action: 'restart' }, effectDigest: null, result: null,
    triggerKind: 'wisp_assessment', triggerRefId: RUN, assessmentAutonomy: 'ask', assessmentAutonomyReason: 'grant_live:ask',
    source: 'ai_agent', originPrincipalKind: 'ai_agent', requestingAgentRunId: RUN,
    idempotencyKey: `wisp-proposal:${RUN}:3`,
  });
  expect(h.inserted.argumentDigest).toMatch(/^[0-9a-f]{64}$/);
  expect(h.inserted.correlationId).toMatch(/^[0-9a-f-]{36}$/);
  expect(h.lastOnConflictTarget).toEqual(['org_id', 'requesting_agent_run_id', 'idempotency_key']);
  expect(h.approvalInserts).toHaveLength(0);
  expect(h.outboxInserts).toHaveLength(0);
});
it('drops an action that is not a plain identifier', async () => {
  await recordRefusedProposal({ ...input, input: { action: '../x' } });
  expect(h.inserted.arguments).toEqual({});
});
it('returns the existing row when the identity already has one', async () => {
  h.onConflictReturnsNothing = true; h.existingByIdentity = { id: 'card-1', status: 'pending_approval' };
  expect(await recordRefusedProposal(input)).toEqual({ id: 'card-1', replayed: true });
});
it.each([
  ['agent_policy_denied', 'agent_policy_denied'], ['tool_blocked', 'tool_blocked'], ['coordinator_carrier_only', 'tool_blocked'],
  ['tool_not_tier3', 'not_tier3'], ['site_ceiling', 'outside_ceiling'], ['scope_device_invalid', 'target_not_in_org'],
  ['org_argument_mismatch', 'target_not_in_org'], ['topology_site_mismatch', 'target_not_in_org'],
  ['scope_argument_mismatch', 'scope_argument_mismatch'], ['effect_digest_unresolvable', 'effect_unpinnable'],
  ['proposal_not_runnable', 'script_not_runnable'],
])('%s is a refusal → %s', (code, out) => expect(classifyCreateError(new ActionIntentError('x', code))).toEqual({ kind: 'refusal', code: out }));
it.each(['fanout_failed', 'idempotency_race', 'idempotency_conflict', 'agent_run_invalid', 'agent_target_invalid',
  'org_resolution_failed', 'connection_unavailable', 'wisp_input_invalid', 'something_new'])('%s is a fault', (code) =>
  expect(classifyCreateError(new ActionIntentError('x', code))).toEqual({ kind: 'fault' }));
it('classifies every ActionIntentError code createActionIntent can throw', () => {
  // read intentService.ts, collect the code of every `new ActionIntent*Error(...)` (last quoted arg), plus the Tier error codes
  const found = collectThrownCodes(readFileSync(INTENT_SERVICE, 'utf8'));
  for (const code of found) expect([...REFUSAL_ERROR_CODES, ...FAULT_ERROR_CODES]).toContain(code);
});

// proposalTarget.test.ts
it('a tool without device args has no target', async () =>
  expect(await resolveProposalDeviceTarget({ toolName: 'manage_tickets', args: {}, orgId: ORG, ceiling })).toEqual({ kind: 'none' }));
it('a device tool outside the complete-target set is indirect', async () =>
  expect(await resolveProposalDeviceTarget({ toolName: INDIRECT_TOOL, args: { groupId: 'g' }, orgId: ORG, ceiling }))
    .toEqual({ kind: 'refused', code: 'target_indirect' }));
it('two devices, or none, is unresolved', async () => {
  expect(await resolveProposalDeviceTarget({ toolName: 'run_script', args: { deviceIds: [DEV, DEV2] }, orgId: ORG, ceiling }))
    .toEqual({ kind: 'refused', code: 'target_unresolved' });
});
it('a device in another org is refused', async () => {
  h.device = { id: DEV, orgId: OTHER_ORG, siteId: SITE };
  expect(await resolveProposalDeviceTarget({ toolName: 'manage_services', args: { deviceId: DEV }, orgId: ORG, ceiling }))
    .toEqual({ kind: 'refused', code: 'target_not_in_org' });
});
it('a device outside the grant site terms for that org is refused (defence in depth; unreachable while assessment excludes site-restricted orgs)', async () => {
  h.device = { id: DEV, orgId: ORG, siteId: SITE_B };
  const restricted = { ...ceiling, orgTerms: new Map([[ORG, { permissionKeys: new Set(['*:*']), siteIds: new Set([SITE_A]) }]]) };
  expect(await resolveProposalDeviceTarget({ toolName: 'manage_services', args: { deviceId: DEV }, orgId: ORG, ceiling: restricted }))
    .toEqual({ kind: 'refused', code: 'target_outside_reach' });
});
it('one device in org and reach is the target', async () => {
  h.device = { id: DEV, orgId: ORG, siteId: SITE_A, displayName: 'KIOSK-01', hostname: 'k01' };
  expect(await resolveProposalDeviceTarget({ toolName: 'manage_services', args: { deviceId: DEV }, orgId: ORG, ceiling }))
    .toEqual({ kind: 'device', deviceId: DEV, displayName: 'KIOSK-01' });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/api && npx vitest run src/services/actionIntents/closedProposal.test.ts src/services/wisp/proposalTarget.test.ts`
Expected: FAIL, modules not found.

- [ ] **Step 3: Implement**

`recordRefusedProposal`:
- runs in `runOutsideDbContext(() => withSystemDbAccessContext(...))`, like the finalizer's own reads (`assessmentFinalizer.ts:94-97`);
- inserts with `onConflictDoNothing` on `action_intents_wisp_proposal_uq`; on no row returned, selects and returns the existing row;
- sets `correlationId: randomUUID()`, and `scope_kind`/`scope_device_id` only from `target`;
- builds `target_summary` (display name or `'Target not resolved'`) and `impact_summary` (`` `Not sent for approval: ${refusal}` ``);
- writes one `recordActionIntentEvent` with outcome `cancelled` and `details.errorCode`.

`resolveProposalDeviceTarget` reads `aiTools.get(toolName)?.deviceArgs`, `DEVICE_COMPLETE_TARGET_TOOLS`, one device row under system context, and `ceilingSiteIdsForOrg(ceiling, orgId)`.

- [ ] **Step 4: Run tests to verify they pass**

Run: the Step 2 command and `cd apps/api && npx vitest run src/__tests__/parkedFanout.contract.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/services/actionIntents/closedProposal.ts apps/api/src/services/actionIntents/closedProposal.test.ts apps/api/src/services/wisp/proposalTarget.ts apps/api/src/services/wisp/proposalTarget.test.ts apps/api/src/__tests__/parkedFanout.contract.test.ts
git commit -m "feat(wisp): store refused proposals closed with their reason, never a fault; resolve the target device server-side (#12958)"
```

---

### Task 10: A released Wisp-origin intent earns no unverified evidence

This must land in the same PR as Task 11. Task 11 makes cards work, and without this task an approved and released card would hit the unconditional `verified` credit (`apps/api/src/jobs/intentReleaseWorker.ts:682-698`) before W02's watch exists.

**Files:**
- Modify: `apps/api/src/jobs/intentReleaseWorker.ts` (`watchReleasedIntent`, `:625-710`; the new arm goes after the sweep arm `:648-681` and before `:682`)
- Test: `apps/api/src/jobs/intentReleaseWorker.test.ts`, `apps/api/src/__tests__/integration/aiAgentOpEvidence.integration.test.ts`

**Interfaces:**
- Produces: the Wisp arm of wave map C1c: `anchor.triggerKind === 'wisp_assessment'` → return `null`, insert no evidence. The `executed` row written elsewhere (`recordIntentTerminalEvidence`) is unchanged. W02 puts the fix-watch inside this arm.

- [ ] **Step 1: Write the failing tests**

```ts
// intentReleaseWorker.test.ts, beside the sweep-arm cases
it('a wisp_assessment intent with no watch credits nothing', async () => {
  const watchId = await runWatchReleasedIntent(intent({ triggerKind: 'wisp_assessment' }), anchor({ triggerKind: 'wisp_assessment', alertId: null }));
  expect(watchId).toBeNull();
  expect(h.insertOpEvidence).not.toHaveBeenCalled();
});
it('every other no-watch origin still gets the fallback credit (unchanged)', async () => {
  await runWatchReleasedIntent(intent({ triggerKind: null }), anchor({ triggerKind: null, alertId: null }));
  expect(h.insertOpEvidence).toHaveBeenCalledWith([expect.objectContaining({ metric: 'verified' })], expect.anything());
});
```

Integration (`aiAgentOpEvidence.integration.test.ts`): release a `wisp_assessment` intent through `releaseApprovedIntent` on real Postgres and assert zero `ai_agent_op_evidence` rows with `metric = 'verified'` for its source id. Use the existing test helper for an approved agent intent.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/api && npx vitest run src/jobs/intentReleaseWorker.test.ts -t "wisp_assessment"`
Expected: FAIL, a `verified` row is inserted.

- [ ] **Step 3: Implement**

Add the arm with a comment that names spec §4.5, §8 decision 7, and the fact that every other origin keeps the fallback.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd apps/api && npx vitest run src/jobs/intentReleaseWorker.test.ts`; `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/aiAgentOpEvidence.integration.test.ts src/__tests__/integration/sweepIntentVerification.integration.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/jobs/intentReleaseWorker.ts apps/api/src/jobs/intentReleaseWorker.test.ts apps/api/src/__tests__/integration/aiAgentOpEvidence.integration.test.ts
git commit -m "fix(ai): a released Wisp-origin intent earns no unverified evidence (#12956)"
```

---

### Task 11: The finalizer turns every proposal into one record

**Files:**
- Modify `apps/api/src/services/aiAgents/assessmentFinalizer.ts`:
  - `applyProposals` (`:267-368`);
  - `applyUpdates` evidence preservation (`:190-199`);
  - `applyNudges` card id (`:241-246`);
  - the file header (`:19`).

  Export `ASSESSMENT_MAX_PROPOSAL_ROWS_PER_RUN = 10` next to `ASSESSMENT_MAX_RAISES_PER_RUN` (`:84`).
- Test: `apps/api/src/services/aiAgents/runFinalizers.assessment.test.ts`

**Interfaces:**
- Consumes:
  - `resolveAssessmentAutonomy`, `termsFromCeiling`, `readLiveAssessmentAutonomy` (Task 5);
  - `resolveProposalDeviceTarget`, `recordRefusedProposal`, `classifyCreateError` (Task 9);
  - `createActionIntent` with `wispAssessment` and `scope` (Task 8);
  - `canonicalPolicyKey`.
- Produces: for every ordinal below 10, exactly one of three outcomes: a pending card (in `ap.result.intentIds`), a Record-only row, or a refused row. The concern's raw `evidence.approvalIntentId` points at whichever row was written. A fault writes nothing.

Order for each proposal at ordinal `i`:
1. `i ≥ 10` → `assessmentSkipped.push('propose_overflow')`, no row.
2. Re-read the live level (`readLiveAssessmentAutonomy(grantId)`) and resolve with `admitted = ctx.run.policySnapshot.wispAssessmentAutonomy?.level ?? 'ask'`.
3. `i ≥ maxActionsPerRun` → refused `propose_cap`.
4. Then, in this order: concern, tier, blocked tool, unknown args, ceiling, standing instruction, target, create.
5. Every finalizer-side refusal on the way calls `recordRefusedProposal` with its C1a code.
6. If `createActionIntent` throws an `ActionIntentError`, run `classifyCreateError`: a refusal is recorded; a fault is rethrown to `item()`. Any non-`ActionIntentError` is rethrown.
7. A `no_eligible_approvers` cancel returned by `createActionIntent` is a real row: link it, and do not push it to `intentIds`.

- [ ] **Step 1: Write the failing tests**

Extend the existing mocks: `createActionIntent` (still mocked here, which is why Task 12 exists), plus `vi.mock('../actionIntents/closedProposal')`, `vi.mock('../wisp/proposalTarget')` and `readLiveAssessmentAutonomy`.

```ts
it('Ask: passes the server-resolved device scope and one wispAssessment input', async () => {
  target.mockResolvedValue({ kind: 'device', deviceId: DEV, displayName: 'K' });
  await finalize({ proposedActions: [restart({ concernId: C1 })] });
  expect(createActionIntent).toHaveBeenCalledWith(agentAuth, expect.objectContaining({
    scope: { deviceId: DEV },
    wispAssessment: { level: 'ask', reason: 'grant_live:ask', ordinal: 0, concernId: C1 },
  }));
  expect(createActionIntent.mock.calls[0][1]).not.toHaveProperty('trigger');
  expect(createActionIntent.mock.calls[0][1]).not.toHaveProperty('idempotencyKey');
});
it('Record only: a closed row linked from the concern, not counted as a card', async () => {
  live('record_only');
  createActionIntent.mockResolvedValue({ id: 'closed-1', status: 'cancelled', errorCode: 'wisp_record_only' });
  await finalize({ proposedActions: [restart({ concernId: C1 })] });
  expect(createActionIntent.mock.calls[0][1].wispAssessment.level).toBe('record_only');
  expect(concerns.updateConcern).toHaveBeenCalledWith(C1, { evidence: expect.objectContaining({ approvalIntentId: 'closed-1' }) });
  expect(result.intentIds).toEqual([]);
});
it('re-reads the live level before each proposal: a grant lowered between two proposals', async () => {
  admitted('ask');
  readLiveAssessmentAutonomy.mockResolvedValueOnce('ask').mockResolvedValueOnce('record_only');
  await finalize({ proposedActions: [restart(), restart()] });
  expect(createActionIntent.mock.calls.map((c) => c[1].wispAssessment.level)).toEqual(['ask', 'record_only']);
});
it('a grant raised mid-run stays at the admitted level', async () => {
  admitted('record_only'); live('ask');
  await finalize({ proposedActions: [restart()] });
  expect(createActionIntent.mock.calls[0][1].wispAssessment.level).toBe('record_only');
});
it.each([
  ['tier 1 (owner default: stored)', { toolName: 'query_devices' }, 'tier_not_proposable'],
  ['blocked tool', { toolName: 'tier_four_tool' }, 'tool_blocked'],
  ['standing refuse', 'standing', 'standing_instruction'],
  ['target in another org', 'target', 'target_not_in_org'],
])('%s is stored closed, not only logged', async (_n, setup, code) => {
  arrange(setup);
  await finalize({ proposedActions: [restart()] });
  expect(recordRefusedProposal).toHaveBeenCalledWith(expect.objectContaining({ refusal: code, ordinal: 0 }));
});
it('a creation refusal is stored with its mapped code and the run is not marked failed', async () => {
  createActionIntent.mockRejectedValue(new ActionIntentError('denied', 'agent_policy_denied'));
  expect(await finalize({ proposedActions: [restart()] })).toBeNull();
  expect(recordRefusedProposal).toHaveBeenCalledWith(expect.objectContaining({ refusal: 'agent_policy_denied' }));
});
it('a wrapped database fault stores nothing and fails the item', async () => {
  createActionIntent.mockRejectedValue(new ActionIntentError('Failed to create action intent (approval fan-out / outbox)', 'fanout_failed'));
  expect(await finalize({ proposedActions: [restart()] })).toBe('assessment_partially_applied');
  expect(recordRefusedProposal).not.toHaveBeenCalled();
});
it('ordinals 3–9 are propose_cap rows; 10 and up are only counted', async () => {
  await finalize({ proposedActions: Array.from({ length: 12 }, () => restart()) });
  expect(createActionIntent).toHaveBeenCalledTimes(3);
  expect(recordRefusedProposal.mock.calls.filter((c) => c[0].refusal === 'propose_cap').map((c) => c[0].ordinal)).toEqual([3, 4, 5, 6, 7, 8, 9]);
  expect(outcome.assessmentSkipped).toEqual(['propose_overflow', 'propose_overflow']);
});
it('update_concern keeps the raw proposal link even when the wire link is null', async () => {
  concerns.getConcernForCeiling.mockResolvedValue(concern({ approvalIntentId: null, evidence: { approvalIntentId: 'closed-1' } }));
  await finalize({ concernsUpdated: [{ concernId: C1, evidence: { note: 'n' } }] });
  expect(concerns.updateConcern).toHaveBeenCalledWith(C1, expect.objectContaining({ evidence: expect.objectContaining({ approvalIntentId: 'closed-1' }) }));
});
it('a nudge never carries a closed proposal as its card', async () => {
  concerns.getConcernForCeiling.mockResolvedValue(concern({ approvalIntentId: null, evidence: { approvalIntentId: 'closed-1' } }));
  await finalize({ nudges: [{ concernId: C1, nextStep: 'x', approvalIntentId: 'closed-1' }] });
  expect(notifyUser).toHaveBeenCalledWith(expect.objectContaining({ approvalIntentId: null }));
});
```

Mutation control: temporarily pass `level: 'ask'` whatever the resolver returns. The Record-only and lowered-between-proposals cases must go red. Revert before committing and note it in the commit body.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/api && npx vitest run src/services/aiAgents/runFinalizers.assessment.test.ts`
Expected: FAIL.

- [ ] **Step 2b: Write and run Task 12's integration test now, before Step 3**

Write Task 12's integration test file and run it while the finalizer is still unchanged. Its Ask case must fail (see Task 12).

- [ ] **Step 3: Implement**

`applyUpdates` reads the raw `c.evidence[APPROVAL_INTENT_KEY]` (a string) instead of `c.approvalIntentId`. `applyNudges` keeps its rule. After Task 15 the wire value is pending-only, and the ids this run adds to `intentIds` are pending only.

- [ ] **Step 4: Run tests to verify they pass**

Run: the Step 2 command and `cd apps/api && npx vitest run src/services/aiAgents/runFinalizers.sweepCaps.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/services/aiAgents/assessmentFinalizer.ts apps/api/src/services/aiAgents/runFinalizers.assessment.test.ts
git commit -m "fix(wisp): every assessment proposal becomes one record: a card, a Record-only row or a refusal (#12958)"
```

---

### Task 12: Real Postgres: an assessment proposal becomes a card

**Files:**
- Create: `apps/api/src/__tests__/integration/wispAssessmentProposal.integration.test.ts`

**Interfaces:**
- Consumes: `finalizeAssessment` (`apps/api/src/services/aiAgents/runFinalizers.ts`, which re-exports it), with the **real** `createActionIntent`, `recordRefusedProposal`, `resolveGrantCeiling`, `readLiveAssessmentAutonomy` and concern store.
- Mock only the model-facing and delivery seams: `notifyUser`, `rollupPartnerPicture`.
- Seed the way `aiAgentSweepFanout.integration.test.ts:115-300` does:
  - a partner, two orgs of that partner, sites and devices;
  - a `triage` agent policy (shadow);
  - a Wisp grant, revision and thread for a grantor who holds `approvals:decide` and reaches the assessed org with no site restriction;
  - an assessment run row (`profile 'assessment'`, `grant_id`, `policy_snapshot` with `wispAssessmentAutonomy`);
  - an open concern.

- [ ] **Step 1: Write the test** (see Task 11 Step 2b for when)

```ts
it('Ask: a device proposal from a real assessment is a pending, scoped card with approval rows', async () => {
  const { ctx, result } = await assessmentRun({ live: 'ask', proposals: [restartService(DEV_A, 'Spooler', CONCERN)] });
  expect(await finalizeAssessment(ctx, result)).toBeNull();
  const [intent] = await intentsForRun(ctx.run.id);
  expect(intent).toMatchObject({ status: 'pending_approval', triggerKind: 'wisp_assessment', assessmentAutonomy: 'ask', scopeDeviceId: DEV_A, policyDecisionState: 'human_required', idempotencyKey: `wisp-proposal:${ctx.run.id}:0` });
  expect(await approvalRowsFor(intent.id)).not.toHaveLength(0);
  expect((await concernRow(CONCERN)).evidence.approvalIntentId).toBe(intent.id);
});
it('Record only: the same proposal is one closed row and nothing else', async () => {
  const { ctx, result } = await assessmentRun({ live: 'record_only', proposals: [restartService(DEV_A, 'Spooler', CONCERN)] });
  await finalizeAssessment(ctx, result);
  const [intent] = await intentsForRun(ctx.run.id);
  expect(intent).toMatchObject({ status: 'cancelled', errorCode: 'wisp_record_only', policyDecisionState: 'human_required' });
  expect(await approvalRowsFor(intent.id)).toHaveLength(0);
  expect(await outboxRowsFor(intent.id)).toHaveLength(0);
  expect(await exposureRowsFor(intent.id)).toHaveLength(0);
});
it('a device in another org is a refused row, never a card', async () => {
  const { ctx, result } = await assessmentRun({ live: 'ask', proposals: [restartService(DEV_OTHER_ORG, 'Spooler')] });
  await finalizeAssessment(ctx, result);
  expect((await intentsForRun(ctx.run.id))[0]).toMatchObject({ status: 'cancelled', errorCode: 'wisp_refused:target_not_in_org' });
});
it('a ticket proposal is refused visibly (no ticket scope yet)', async () => {
  const { ctx, result } = await assessmentRun({ live: 'ask', proposals: [closeTicket(TICKET)] });
  await finalizeAssessment(ctx, result);
  expect((await intentsForRun(ctx.run.id))[0].errorCode).toBe('wisp_refused:agent_policy_denied');
});
it('finalizing the same run twice writes one row per ordinal', async () => {
  const run = await assessmentRun({ live: 'record_only', proposals: [restartService(DEV_A, 'Spooler'), restartService(DEV_A, 'W32Time')] });
  await finalizeAssessment(run.ctx, run.result);
  await finalizeAssessment(run.ctx, run.result);
  expect(await intentsForRun(run.ctx.run.id)).toHaveLength(2);
});
it('two concurrent finalizations of the same run write one row per ordinal', async () => {
  const run = await assessmentRun({ live: 'ask', proposals: [restartService(DEV_A, 'Spooler')] });
  await Promise.allSettled([finalizeAssessment(run.ctx, run.result), finalizeAssessment(run.ctx, run.result)]);
  expect(await intentsForRun(run.ctx.run.id)).toHaveLength(1);
});
```

No site-restricted case: an org reached only through a site restriction is skipped before any proposal is processed (`apps/api/src/services/wisp/assessment.ts:266`, `assessmentFinalizer.ts:519-520`). `target_outside_reach` is covered by Task 9's unit test (wave map C5).

- [ ] **Step 2: Run it before the finalizer change to see it fail**

Order: run it at Task 11 Step 2b. Tasks 8, 9 and 10 are committed by then, and the finalizer is unchanged.
Run: `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/wispAssessmentProposal.integration.test.ts`
Expected: FAIL. The Ask case finds no intent: the #12958 refusal (`agent_policy_denied`) is caught and logged. This proves the test can see the bug.

- [ ] **Step 3: Run it after Task 11**

Run: the Step 2 command. Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add apps/api/src/__tests__/integration/wispAssessmentProposal.integration.test.ts
git commit -m "test(wisp): a real assessment proposal becomes a card on real Postgres, one row per proposal (#12958)"
```

---

### Task 13: A closed proposal is inert on every path

**Files:**
- Create: `apps/api/src/__tests__/integration/closedProposalInert.integration.test.ts`, `apps/api/src/services/actionIntents/actionIntentStatusWriters.contract.test.ts`

**Interfaces:**
- Consumes: wave map C1's table (17 rows). Closed rows are seeded through the real Task 8 and Task 9 writers.

- [ ] **Step 1: Write the integration test**

**One fixture per path.** Each `it` seeds its own fresh closed row (Record only or refused, parameterized) and, where the path needs one, its own forged child row. It snapshots the counts of `approval_requests`, `intent_outbox` and `ai_unattended_exposure` rows for that intent **after seeding**. Then it calls exactly one path and asserts:
- `status`, `error_code`, `decided_at`, `decided_by_user_id`, `decided_via`, `release_by`, `policy_decision_state` and `status_changed_at` equal the seeded values;
- **zero additional** child rows (counts after = counts before).

Report-suspicious marks the forged approval row `reported`. That is a child-row change on the forged row, not on the intent, and is asserted as such.

Paths:
- `decideApprovalRequest` against a forged `approval_requests` row pointing at the closed intent (approve, and separately deny);
- the report-suspicious route handler (`routes/approvals.ts:1312`) for its own forged row;
- `denyIntentForProposal`;
- `cancelActionIntent`;
- `transitionIntent(id, from, to)` for every live `from` and every target;
- `releaseApprovedIntent(id)`;
- `processIntentReleaseJob({ intentId: id, eventType: 'intent_approved' })` and `processIntentReleaseJob({ intentId: id, eventType: 'intent_created' })` (job data type at `apps/api/src/jobs/intentReleaseWorker.ts:132`);
- `attemptPolicyDecision(id)` with `BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED` on, and separately with it off;
- `runDeferredHumanFanout(id)`;
- `revokeIntentsForSubject`, `cancelOpenFlowRunIntents([runId])`, `casIntentApprovedToExecuting`, `casIntentApprovedToCancelled`;
- `reapExpiredIntents()`, `reapStaleExecutingIntents()`, `closeOutUndecidedIntent(id)`;
- a kill-and-clear cycle followed by the release attempt.

Two more cases, each on its own fixture:
- **A cancellation or expiry wins the race and leaves `unattempted`.** Seed a pending agent intent (not Wisp) with `policy_decision_state = 'unattempted'`. Then either `cancelActionIntent` it, or push its deadline into the past and run `reapExpiredIntents()`. It is now `cancelled`/`expired` and still `unattempted`. Then run `attemptPolicyDecision(id)` with the flag off. Expect zero additional approval or outbox rows and an unchanged status and `error_code`. This proves Task 8's CAS fix and Task 14's trigger together: it is the C1 rows 5–6 case.
- **A pending non-Wisp redelivery produces exactly one fan-out.** Seed a pending agent intent, `unattempted`, with one eligible approver. Run `attemptPolicyDecision(id)` twice with the flag off (two `intent_created` deliveries). Expect exactly one set of approval rows and `policy_decision_state = 'human_required'`.

`bumpPlanRevisionInTx` and the task-dispatch claims need a task-linked intent, which a Wisp proposal never is (`action_intents_task_link_chk`). They are covered by Step 2's static test.

- [ ] **Step 2: Write the static writer inventory**

`actionIntentStatusWriters.contract.test.ts` reads every non-test `.ts` under `apps/api/src` (and `ee/`) and strips comments. It finds each `update(actionIntents)`, `` UPDATE ${actionIntents} `` and `UPDATE action_intents`, and each `transitionIntent(` call outside `intentService.ts`. It fails unless the set of `(file, enclosing function)` pairs equals a reviewed map; each map entry names its from-statuses and its row in wave map C1. Key the map by file and function name, never by line number: the line-keyed `SAFE_WRITE_SITES` precedent breaks on every edit. It also asserts that `runDeferredHumanFanout`'s update `where` names `pending_approval`.

- [ ] **Step 3: Run both, with a mutation control**

Run: `cd apps/api && npx vitest run src/services/actionIntents/actionIntentStatusWriters.contract.test.ts` — Expected: PASS against the reviewed map.
Run: `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/closedProposalInert.integration.test.ts` — Expected: PASS.
Mutation control: temporarily drop `status = 'pending_approval'` from `runDeferredHumanFanout`'s CAS. Task 14's trigger does not exist yet at this point, so the race case must go red. Revert. After Task 14, repeat with the CAS predicate removed and the trigger dropped (`DROP TRIGGER` in the test database); it must go red again. Then restore both.

- [ ] **Step 4: Commit**

```bash
git add apps/api/src/__tests__/integration/closedProposalInert.integration.test.ts apps/api/src/services/actionIntents/actionIntentStatusWriters.contract.test.ts
git commit -m "test(api): a closed proposal is inert on every decide, release, reap and cancel path (#12956)"
```

---

### Task 14: Terminal status is final in the database

Kept (decided). This is the only W01 change that reaches every intent origin.

**Files:**
- Create: `apps/api/migrations/2027-02-02-120200-action-intents-terminal-status-final.sql`, `apps/api/src/__tests__/integration/actionIntentsTerminalStatusFinal.integration.test.ts`

SQL:
1. System scope.
2. `CREATE OR REPLACE FUNCTION action_intents_terminal_status_final()`. When `OLD.status IN ('completed','failed','rejected','expired','cancelled')` and either `NEW.status IS DISTINCT FROM OLD.status` or `NEW.error_code IS DISTINCT FROM OLD.error_code`, it raises `'action_intents: a terminal status is final'` with `ERRCODE = 'integrity_constraint_violation'`. This follows the `flow_runs_immutable_guard` precedent (`2027-01-07-140000-flow-webhooks-tools-budgets.sql:170-172`).
3. `DROP TRIGGER IF EXISTS`, then `CREATE TRIGGER … BEFORE UPDATE ON action_intents FOR EACH ROW`.

The header cites wave map C1's enumeration. Only rows 5–6 can change a terminal row's status or `error_code`, and Task 8 closes them. It also states the rolling-deploy caveat below.

**Rolling-deploy caveat.** While old API or worker instances run beside new ones, an old instance still has the status-free deferred-fan-out CAS. On a terminal row that is still `unattempted`, it can create child approval cards until it is replaced. The trigger blocks its status and `error_code` rewrite: that transaction now fails and rolls back, cards included. But an old instance whose fan-out finds approvers writes no intent update, so its cards stand. Those cards cannot be decided (row 1 needs `pending_approval`); the approval reaper expires them.

- [ ] **Step 1: Write the failing test**

Each expected failure runs in its own transaction (`db.transaction`, or a fresh connection per case), never two in one:

```ts
it.each(['completed', 'failed', 'rejected', 'expired', 'cancelled'])('a %s row cannot change status', async (s) => {
  const id = await seedIntent({ status: s, errorCode: 'x' });
  await expect(inOwnTx((tx) => rawUpdate(tx, id, { status: 'pending_approval' }))).rejects.toThrow(/terminal status is final/);
});
it.each(['completed', 'failed', 'rejected', 'expired', 'cancelled'])('a %s row cannot change error_code', async (s) => {
  const id = await seedIntent({ status: s, errorCode: 'x' });
  await expect(inOwnTx((tx) => rawUpdate(tx, id, { errorCode: 'y' }))).rejects.toThrow(/terminal status is final/);
});
it('a terminal row may still have result nulled and its scope tombstoned', async () => {
  const id = await seedIntent({ status: 'completed', result: { a: 1 }, scopeDeviceId: DEV });
  await inOwnTx((tx) => rawUpdate(tx, id, { result: null }));
  await inOwnTx((tx) => rawUpdate(tx, id, { scopeDeviceId: null }));
});
it('live transitions are untouched', async () => {
  const id = await seedIntent({ status: 'pending_approval' });
  for (const s of ['approved', 'executing', 'completed'] as const) await inOwnTx((tx) => rawUpdate(tx, id, { status: s }));
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/actionIntentsTerminalStatusFinal.integration.test.ts`
Expected: FAIL on the first cases.

- [ ] **Step 3: Write the migration**

- [ ] **Step 4: Run it and the suites that rewrite intents**

Run:
- the Step 2 command;
- `cd apps/api && npx vitest run src/db/migrationRlsScope.test.ts`;
- `pnpm db:check-drift`;
- `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/intent src/__tests__/integration/agentIntentLifecycle.integration.test.ts src/__tests__/integration/aiOperator src/__tests__/integration/flowRunner src/__tests__/integration/closedProposalInert.integration.test.ts`. These are substring filters, so check the file count.

Expected: PASS. A red here names a writer the enumeration missed: stop, add it to wave map C1, and report it to the orchestrator.

- [ ] **Step 5: Commit**

```bash
git add apps/api/migrations/2027-02-02-120200-action-intents-terminal-status-final.sql apps/api/src/__tests__/integration/actionIntentsTerminalStatusFinal.integration.test.ts
git commit -m "feat(api): a terminal action intent's status and error code are final in the database (#12956)"
```

---

### Task 15: Concerns read their proposal's state

**Files:**
- Modify:
  - `packages/shared/src/types/wispConcerns.ts:122-147`: add `proposal: ConcernProposal | null`; change the `approvalIntentId` docstring to say it is set only while the intent is pending;
  - `apps/api/src/services/wisp/concerns.ts`: `toConcern` at `:588-607`, `selectWithRecipient` at `:645-657`;
  - `apps/api/src/services/wisp/activity.ts:336-357`.
- Test: `apps/api/src/services/wisp/concerns.test.ts`, `apps/api/src/services/wisp/activity.test.ts`, `apps/api/src/__tests__/integration/wispConcerns.integration.test.ts`

**Interfaces:**
- Consumes: `deriveConcernProposalState`, `parseWispClosedErrorCode` (Task 1).
- Produces: `Concern.proposal` (wave map C8); `Concern.approvalIntentId` non-null only when `proposal.state === 'awaiting_approval'`.

How `selectWithRecipient` fills the field:
- It collects the raw `evidence.approvalIntentId` values that are canonical UUIDs.
- In the same system context it runs one query: `select id, org_id, status, error_code, decided_via, decided_by_user_id, action_name, target_summary, status_changed_at, created_at from action_intents where id in (...)`.
- It keeps only rows whose `org_id` equals the concern's, and passes the match to `toConcern`.
- `decidedBy` is `'policy'` when `decided_via = 'policy'`, `'person'` when `decided_by_user_id` is set, else `null`.
- An intent that is missing, or in another org, gives `proposal: null` and `approvalIntentId: null`.

- [ ] **Step 1: Write the failing tests**

```ts
// concerns.test.ts
it.each([
  ['pending_approval', null, 'awaiting_approval', true],
  ['rejected', null, 'declined', false],
  ['expired', null, 'expired', false],
  ['cancelled', 'wisp_record_only', 'would_do', false],
  ['cancelled', 'wisp_refused:target_not_in_org', 'refused', false],
])('a %s intent → state %s; approval link only while pending', async (status, errorCode, state, linked) => {
  h.intents = [{ id: I1, orgId: ORG, status, errorCode, actionName: 'manage_services', targetSummary: 'KIOSK-01' }];
  const [c] = await listConcernsForCeiling(ceiling);
  expect(c.proposal?.state).toBe(state);
  expect(c.approvalIntentId).toBe(linked ? I1 : null);
});
it('an intent in another org is never shown', async () => {
  h.intents = [{ id: I1, orgId: OTHER_ORG, status: 'pending_approval' }];
  const [c] = await listConcernsForCeiling(ceiling);
  expect(c.proposal).toBeNull();
  expect(c.approvalIntentId).toBeNull();
});
it('a malformed evidence id is ignored without a query error', async () => {
  h.concernEvidence = { approvalIntentId: 'not-a-uuid' };
  expect((await listConcernsForCeiling(ceiling))[0].proposal).toBeNull();
});
// activity.test.ts
it('titles intent rows by state, never "Approval requested" for a closed proposal', async () => {
  h.intentRows = [{ id: I1, status: 'cancelled', errorCode: 'wisp_record_only', targetSummary: 'KIOSK-01' }];
  const [item] = await activityItems();
  expect(item.title).toBe('Wisp would do: KIOSK-01');
  expect(item.href ?? '').not.toMatch(/^\/approvals/);
});
```

Integration (`wispConcerns.integration.test.ts`): a concern linked to a `rejected` intent reports `approvalIntentId: null`, and `brief.ts` and `home.ts` no longer count it as an approval waiting.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/api && npx vitest run src/services/wisp/concerns.test.ts src/services/wisp/activity.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

Activity titles are server-built English, as today:
- `would_do` → `Wisp would do: <target>`;
- `refused` → `Not sent: <target>`;
- `awaiting_approval` → `Approval requested: <target>`;
- every other state → `Wisp proposal <state>: <target>`.

Pending rows keep `/approvals#intent-<id>`. A closed row links to its concern when the concern id can be parsed from `trigger_key`, and has no `href` otherwise. The activity query therefore also reads `error_code` and `trigger_key`. There is no new wire field, so `apps/web/src/components/wisp/wispActivity.ts:17-39` needs no change.

- [ ] **Step 4: Run tests to verify they pass**

Run:
- the Step 2 command;
- `cd apps/api && npx vitest run src/services/wisp/brief.test.ts src/services/wisp/home.test.ts src/services/wisp/allowPaused.contract.test.ts src/services/wisp/home.noModel.contract.test.ts`;
- `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/wispConcerns.integration.test.ts`.

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/shared/src/types/wispConcerns.ts apps/api/src/services/wisp/concerns.ts apps/api/src/services/wisp/concerns.test.ts apps/api/src/services/wisp/activity.ts apps/api/src/services/wisp/activity.test.ts apps/api/src/__tests__/integration/wispConcerns.integration.test.ts
git commit -m "fix(wisp): a concern shows its proposal's state; the approval link only while it waits (#12945)"
```

---

### Task 16: Concern card states on the web

**Files:**
- Modify: `apps/web/src/components/ai/WispConcernsPanel.tsx:280-291`, `apps/web/src/locales/{en,de-DE,es-419,fr-CA,fr-FR,it-IT,pt-BR,tr-TR}/ai.json`
- Test: `apps/web/src/components/ai/WispConcernsPanel.test.tsx`

**Interfaces:**
- Consumes: `Concern.proposal` (Task 15), `CONCERN_PROPOSAL_STATES`, `WISP_PROPOSAL_REFUSAL_CODES`.
- Produces:
  - `data-testid="wisp-concern-proposal-<concernId>"`, carrying `data-state="<state>"`;
  - the existing `wisp-concern-approval-<id>` link renders only for `awaiting_approval`;
  - locale keys `wispConcerns.proposal.{would_do,refused,awaiting_approval,accepted,done,failed,declined,expired,withdrawn}` with `{{target}}`, and `wispConcerns.proposal.refusal.<code>` for each of the 18 refusal codes.

- [ ] **Step 1: Write the failing tests**

```tsx
it.each(CONCERN_PROPOSAL_STATES)('renders the %s state', async (state) => {
  renderPanel([concern({ proposal: proposal({ state, targetSummary: 'KIOSK-01' }), approvalIntentId: state === 'awaiting_approval' ? I1 : null })]);
  expect(await screen.findByTestId(`wisp-concern-proposal-${C1}`)).toHaveAttribute('data-state', state);
  expect(screen.queryByTestId(`wisp-concern-approval-${C1}`) !== null).toBe(state === 'awaiting_approval');
});
it('shows the refusal reason', async () => {
  renderPanel([concern({ proposal: proposal({ state: 'refused', refusal: 'target_not_in_org' }) })]);
  expect(await screen.findByTestId(`wisp-concern-proposal-${C1}`)).toHaveTextContent(/organization/i);
});
it('treats a malformed proposal as none', async () => {
  renderPanel([concern({ proposal: { state: 'teleported' } as never })]);
  expect(screen.queryByTestId(`wisp-concern-proposal-${C1}`)).toBeNull();
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/web && npx vitest run src/components/ai/WispConcernsPanel.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement**

Add a local `isConcernProposal(v): v is ConcernProposal` guard (a known state and string ids). Add the keys to all 8 locale files: English text in `en`, translations in the others.

- [ ] **Step 4: Run tests to verify they pass**

Run:
- the Step 2 command;
- `cd apps/web && npx vitest run src/components/wisp/WispNeedsYou.test.tsx src/components/wisp/wispHome.test.ts`;
- the web typecheck;
- the locale parity test (find it with `rg -l "de-DE" apps/web/src --glob '*.test.*' | head`).

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/components/ai/WispConcernsPanel.tsx apps/web/src/components/ai/WispConcernsPanel.test.tsx apps/web/src/locales
git commit -m "feat(web): concern cards show what became of Wisp's proposal (#12956)"
```

---

### Task 17: The grant control

**Files:**
- Modify:
  - `apps/web/src/stores/aiStore.ts:84-87` (`assessmentAutonomy?: AssessmentAutonomyLevel`);
  - `apps/web/src/lib/wispGrant.ts:130-136` (parse it: one of the four, else `'ask'`);
  - `apps/web/src/components/ai/useWispGrantControls.tsx` (`WispGrantSettingsControls` at `:36-52`; a `setAssessmentAutonomy` beside `toggleSummaryRefine` at `:210-224`);
  - `apps/web/src/components/ai/WispGrantSettingsPanel.tsx` (a section after unattended reads, `:59-83`);
  - the 8 `ai.json` locale files.
- Create test: `apps/web/src/components/ai/WispGrantSettingsPanel.test.tsx`
- Test: `apps/web/src/lib/wispGrant.test.ts`

**Interfaces:**
- Consumes: `PATCH /wisp/grants/:id/settings { assessmentAutonomy }` (Task 7); `ASSESSMENT_AUTONOMY_LEVELS`, `ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS`.
- Produces:
  - a radio group, `data-testid="wisp-settings-autonomy"`, with one option per level (`data-testid="wisp-autonomy-<level>"`);
  - the unbuilt levels render `disabled`, with the "Not available yet" note;
  - the group autosaves with a toast (settings rule 7, as the two switches do);
  - locale keys `wisp.settings.autonomy.{title,description,record_only,ask,act_within_policy,full_auto,notAvailable,applies}` and `wisp.toast.autonomy{Saved,Failed}`.

- [ ] **Step 1: Write the failing tests**

```tsx
it('offers record_only and ask; shows the other two disabled', () => {
  renderPanel({ assessmentAutonomy: 'ask' });
  expect(screen.getByTestId('wisp-autonomy-ask')).toBeChecked();
  expect(screen.getByTestId('wisp-autonomy-act_within_policy')).toBeDisabled();
  expect(screen.getByTestId('wisp-autonomy-full_auto')).toBeDisabled();
});
it('saves a choice through runAction and updates the state', async () => {
  renderPanel({ assessmentAutonomy: 'ask' });
  await user.click(screen.getByTestId('wisp-autonomy-record_only'));
  expect(fetchWithAuth).toHaveBeenCalledWith(`/wisp/grants/${G}/settings`, expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ assessmentAutonomy: 'record_only' }) }));
  expect(updateWisp).toHaveBeenCalledWith({ assessmentAutonomy: 'record_only' });
});
it('keeps the old choice when the save fails', async () => { /* runAction throws ActionError(500) → still 'ask' */ });
// wispGrant.test.ts
it('parses assessmentAutonomy and defaults anything else to ask', () => {
  expect(toWispState(payload({ grant: { assessmentAutonomy: 'record_only' } }))!.assessmentAutonomy).toBe('record_only');
  expect(toWispState(payload({ grant: { assessmentAutonomy: 'warp' } }))!.assessmentAutonomy).toBe('ask');
});
```

(`toWispState` stands for the real exported name of the mapper in `apps/web/src/lib/wispGrant.ts`; use that name.)

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/web && npx vitest run src/components/ai/WispGrantSettingsPanel.test.tsx src/lib/wispGrant.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

The catch follows the repo's `runAction` pattern (`handleMutationError`, `useWispGrantControls.tsx:31-34`).

- [ ] **Step 4: Run tests to verify they pass**

Run: the Step 2 command; `cd apps/web && npx vitest run src/lib/__tests__/no-silent-mutations.test.ts src/lib/__tests__/settingsPageRegistry.test.ts`; the web typecheck.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/stores/aiStore.ts apps/web/src/lib/wispGrant.ts apps/web/src/lib/wispGrant.test.ts apps/web/src/components/ai/useWispGrantControls.tsx apps/web/src/components/ai/WispGrantSettingsPanel.tsx apps/web/src/components/ai/WispGrantSettingsPanel.test.tsx apps/web/src/locales
git commit -m "feat(web): choose Record only or Ask first for a Wisp grant (#12956)"
```

---

### Task 18: Digest "Open" lands on the proposals behind it (web)

This task needs PR #12957 merged first: that PR routes a digest's "Open" through `claimSamePageHashClick` and `WispPost`. The mobile digest is out of scope here: it still opens the bare thread, which is a W01 limit with a follow-up (wave map W01, "Known limit").

**Files:**
- Modify:
  - `apps/api/src/services/wisp/nudgeLinks.ts` (add `webReviewLink`);
  - `apps/api/src/services/wisp/nudgeDigest.ts:154-166` (the digest's web link);
  - `apps/api/src/services/wisp/notifyUser.ts:393-395`: accept a `link` override for `kind: 'digest'`, validated as relative like `checkIn.link` at `:252`;
  - `apps/web/src/components/wisp/wispThreadHash.ts` (parse `#review=`);
  - `apps/web/src/components/wisp/WispPost.tsx` (a digest's Open);
  - `apps/web/src/components/ai/WispConcernsPanel.tsx` (a review filter).
- Test: `apps/api/src/services/wisp/nudgeLinks.test.ts`, `apps/api/src/services/wisp/nudgeDigest.test.ts`, `apps/web/src/components/wisp/wispThreadHash.test.ts`, `apps/web/src/components/ai/WispConcernsPanel.test.tsx`

**Interfaces:**
- Produces:
  - `webReviewLink(threadId: string, concernIds: readonly string[]): string`. It returns `` `/ai/wisp/thread/${threadId}#review=${ids.join(',')}` `` with at most `DIGEST_REVIEW_MAX = 10` ids (owner default), in the digest's severity order. Every id must match the existing `ID_RE`; a bad id is dropped. The result is never over 500 characters (`wisp_thread_posts.link`, `apps/api/src/db/schema/wispThreadPosts.ts:53`).
  - web `parseReviewHash(hash: string): string[] | null`.
  - `WispConcernsPanel` prop `reviewConcernIds?: string[] | null`. The panel lists those concerns first, each with its proposal state (Task 16), under a "From this digest" heading, then links to the full needs-you list. The ids only filter what the server already returned for the grant; the server stays the authority on visibility.

The digest covers concerns, and a post stores no concern list (`nudgeDigest.ts:156-166` passes `concernId: null`), so the link carries the ids. Concern ids already travel in links (`#concern=<id>`, `nudgeLinks.ts`).

- [ ] **Step 1: Write the failing tests**

```ts
// nudgeLinks.test.ts
it('builds a review link of at most 10 valid ids', () => {
  const ids = Array.from({ length: 12 }, (_, i) => `00000000-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`);
  const link = webReviewLink(T, [...ids, '../x']);
  expect(link.startsWith(`/ai/wisp/thread/${T}#review=`)).toBe(true);
  expect(link.split('#review=')[1].split(',')).toHaveLength(10);
  expect(link).not.toContain('..');
  expect(link.length).toBeLessThanOrEqual(500);
});
// nudgeDigest.test.ts
it('the digest Open link names the concerns behind it', async () => {
  await runNudgeDigest(NOW);
  expect(notifyUser).toHaveBeenCalledWith(expect.objectContaining({ kind: 'digest', link: webReviewLink(THREAD, [HIGH, MED]) }));
});
```

```tsx
// wispThreadHash.test.ts
it('parses #review= ids and ignores anything malformed', () => {
  expect(parseReviewHash(`#review=${A},${B}`)).toEqual([A, B]);
  expect(parseReviewHash('#review=')).toBeNull();
  expect(parseReviewHash('#concern=x')).toBeNull();
});
// WispConcernsPanel.test.tsx
it('a review hash lists the digest concerns first with their proposal states', async () => {
  renderPanel([concern({ id: A }), concern({ id: B, proposal: proposal({ state: 'would_do' }) }), concern({ id: X })], { reviewConcernIds: [B, A] });
  const rows = await screen.findAllByTestId(/^wisp-concern-row-/);
  expect(rows.slice(0, 2).map((r) => r.dataset.testid)).toEqual([`wisp-concern-row-${B}`, `wisp-concern-row-${A}`]);
  expect(screen.getByTestId('wisp-concerns-review-heading')).toBeInTheDocument();
});
```

(Use the panel's real row test id if it differs from `wisp-concern-row-<id>`.)

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/api && npx vitest run src/services/wisp/nudgeLinks.test.ts src/services/wisp/nudgeDigest.test.ts`; `cd apps/web && npx vitest run src/components/wisp/wispThreadHash.test.ts src/components/ai/WispConcernsPanel.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement**

New locale keys `wispConcerns.review.{heading,seeAll}` go into all 8 files. The digest's mobile `deepLink` is unchanged.

- [ ] **Step 4: Run tests to verify they pass**

Run: the Step 2 commands, plus `cd apps/web && npx vitest run src/components/wisp/WispPost.test.tsx` and `cd apps/api && npx vitest run src/services/wisp/notifyUser.test.ts`.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/services/wisp/nudgeLinks.ts apps/api/src/services/wisp/nudgeLinks.test.ts apps/api/src/services/wisp/nudgeDigest.ts apps/api/src/services/wisp/nudgeDigest.test.ts apps/api/src/services/wisp/notifyUser.ts apps/web/src/components/wisp/wispThreadHash.ts apps/web/src/components/wisp/wispThreadHash.test.ts apps/web/src/components/wisp/WispPost.tsx apps/web/src/components/ai/WispConcernsPanel.tsx apps/web/src/components/ai/WispConcernsPanel.test.tsx apps/web/src/locales
git commit -m "feat(wisp): a digest's Open lands on the concerns and proposals behind it (#12956)"
```

---

### Task 19: Whole-wave verification and the PR text

- [ ] **Step 1: Re-check the migration order against the base branch**

Run:

```bash
git fetch origin
NEWEST_BASE=$(git ls-tree --name-only origin/main apps/api/migrations/ | grep -E '/[0-9]{4}-[^/]*\.sql$' | sort | tail -1)
git diff --name-only --diff-filter=A origin/main...HEAD -- 'apps/api/migrations/*.sql' | while read f; do
  [ "$(printf '%s\n%s\n' "$NEWEST_BASE" "$f" | sort | tail -1)" = "$f" ] && echo "ok $f" || echo "RENAME $f (base newest: $NEWEST_BASE)"; done
```

Expected: `ok` for each of the three W01 files. On `RENAME`, rename only our own unshipped file to sort after `$NEWEST_BASE`, then re-run the tests of Tasks 2, 3 and 14.

- [ ] **Step 2: Typecheck and lint**

Run: the API and web typechecks from Global Constraints; `pnpm lint`.
Expected: exit 0.

- [ ] **Step 3: Full unit suites**

Run: `pnpm --filter @breeze/api test --run`, `pnpm --filter @breeze/web test --run`, `pnpm --filter @breeze/shared test --run`.
Expected: PASS. `orgMerge.test.ts` and `parkedFanout.contract.test.ts` only go red in this full run.

- [ ] **Step 4: Contract and integration suites**

Run, with `pnpm test-stack up`:
- `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/tenant-export-policy.integration.test.ts src/__tests__/integration/tenantExportErasureRoundtrip.integration.test.ts src/__tests__/integration/remediationTriggerCheck.integration.test.ts src/__tests__/integration/actionIntentsImmutabilityTrigger.integration.test.ts src/__tests__/integration/wispGrantsAssessmentAutonomy.integration.test.ts src/__tests__/integration/aiAgentOpEvidence.integration.test.ts src/__tests__/integration/wispAssessmentProposal.integration.test.ts src/__tests__/integration/closedProposalInert.integration.test.ts src/__tests__/integration/actionIntentsTerminalStatusFinal.integration.test.ts src/__tests__/integration/wispConcerns.integration.test.ts src/__tests__/integration/aiAgentSweepFanout.integration.test.ts src/__tests__/integration/sweepIntentVerification.integration.test.ts src/__tests__/integration/agentIntentLifecycle.integration.test.ts`
- `DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage`
- `pnpm db:check-drift`

Then run `pnpm test-stack down`.
Expected: PASS. State in the PR what was left running (nothing).

- [ ] **Step 5: PR description**

Include:
- `Closes #12958`, `Closes #12945`, and the wave sub-issue per the feature-lifecycle skill.
- **Settings rule 9.**
  - Home: the Wisp grant settings panel.
  - Level: per grant (the grantor's delegation), capped by the revision pin.
  - Resolver: `resolveAssessmentAutonomy`.
  - Places "how much may Wisp do on its own" is configured: before, 2 (AI-agent policy; grant unattended reads); after, 2 (the same homes; the grant gains the level). No removal plan needed.
- The W01 limit: the mobile digest still opens the bare thread (follow-up issue).
- The rolling-deploy caveat from Task 14.
- A note that the CI integration job, not the unit job, runs the export-policy, evidence and inertness suites.
- If the PR is stacked, `gh workflow run CI --ref <branch>`. Tasks 10 and 11 must be in the same PR.
