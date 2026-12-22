---
spec: docs/superpowers/specs/ai-mcp/2026-11-21-ai-run-helpdesk-loop-design.md
wave_map: docs/superpowers/plans/ai-mcp/2026-11-21-ai-run-helpdesk-loop-w00-wave-map-and-contracts.md
wave: W01
---

# AI-run helpdesk loop W01: draft outcomes, reply class, approval measurements

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every AI ticket draft records how it ended (sent unedited, sent edited, discarded, superseded) with who and when, carries a reply class, and the impact page shows per-org, per-agent, per-class acceptance plus approval-card measurements for ticket-linked runs.

**Architecture:** Five nullable columns on `ticket_drafts` and one on `ticket_comments` (one migration). Every existing draft state writer stamps the outcome in the same statement that changes `state`. The triage proposal goes to schema version 2, adding `draftReplyClass` and `deviceWork`. The class rides the existing `manage_tickets` `draft` intent arguments into the row. The roll-up is a live, RLS-scoped read with no new table, served by a new `GET /ai/agents/impact/helpdesk` and drawn as a third band on `/ai-agents/impact`, beside the estimate and measured bands.

**Tech stack:** Hono/TypeScript API, Drizzle (queries only), hand-written SQL migration, Postgres RLS, Vitest, Astro + React islands, react-i18next.

**Spec:** §4.2 bullets 1–4 and the approval-measurement bullet; §8 (no W01-specific contract, but §4.2's "`sent_edited` never counts"). Cross-wave names: W00 C1 (slot), C2, C3, C4.

## Global Constraints

- Migration file: `apps/api/migrations/2027-02-05-100000-ticket-draft-outcomes.sql` (W00 C1). Newest on main on 2026-11-24 (`dc757f346f`): `2027-01-30-140000-ai-tool-search-events.sql`. Before writing, re-run `git ls-tree --name-only origin/main apps/api/migrations/ | sort | tail -3` and rename to sort last if main moved.
- C2, verbatim, in `packages/shared/src/types/ticketTriage.ts`:
  `TICKET_REPLY_CLASSES = ['info_request', 'status_update', 'fix_confirmation', 'resolution_summary', 'other'] as const`; `UNATTENDED_ELIGIBLE_REPLY_CLASSES` = the first four.
- C3: new submissions are `version: 2`. `draftReplyClass` is kept only when `draftReply` is present, and an unknown or missing value becomes `'other'`. `deviceWork.goal` is 5..500 characters. A stored v1 proposal stays readable: readers accept `1 | 2` through `StoredTicketTriageProposal` (W00 C3).
- C4 columns: `ticket_drafts.reply_class`, `outcome`, `outcome_by`, `outcome_at`, `edit_similarity`; `ticket_comments.source_draft_id`. `outcome` values: `sent_unedited | sent_edited | discarded | superseded`, null = pending. `sent_edited` never counts as graduation evidence.
- Pre-W01 rows are excluded from rates by construction: every reply draft written after W01 has a non-null `reply_class` (default `'other'`), and every rate query filters `kind = 'reply' AND reply_class IS NOT NULL`.
- Edit test (builder's call, spec §11): `normalizeDraftText(s) = s.replace(/\r\n?/g, '\n').trim()`. Equal after normalising means `sent_unedited`. Anything else is `sent_edited`.
- Similarity (builder's call, spec §11): the Sørensen–Dice coefficient over multisets of lower-cased word bigrams of the normalised texts (unigrams when either side has fewer than 2 words), rounded to 3 decimals. Stored only for `sent_edited`. O(n), and no second copy of the text is stored.
- No new table. Roll-up and approval measurements are computed on read under the caller's request context. No `withSystemDbAccessContext` or `runOutsideDbContext` in the new service (same rule as `impactMeasured.ts:24-30`).
- A site-restricted caller (`auth.allowedSiteIds !== undefined`) gets the whole helpdesk band omitted as `site_restricted`, like the measured band (`impactMeasured.ts:126-140`).
- Draft writes stay inside the functions already registered in `services/ticketChildWriters.ts:289-293`. No new function may write `ticket_drafts` without a registry entry.
- Tests: `cd apps/api && npx vitest run <path>`; shared: `cd packages/shared && npx vitest run <path>`; web: `cd apps/web && npx vitest run <path>`. Never `pnpm --filter <pkg> test -- --run <path>`. Integration: `pnpm test-stack up`, then `cd apps/api && npx vitest run --config vitest.integration.config.ts <path>`, then `pnpm test-stack down`.
- Several test files contain NUL bytes (`outcomeTools.test.ts`, `ticketTriage.test.ts`). Grep them with `rg -a`.
- Typecheck: the CI commands in Task 9, with `NODE_OPTIONS=--max-old-space-size=12288`. Read tsc's own exit code and never pipe it to `tail`.
- "The agent's page" (spec §4.2) is read as `/ai-agents/impact` (`ImpactPage.tsx`), the page that already carries the impact figures. There is no per-agent detail page in the web app.
- New strings go in all 8 locales: `en de-DE es-419 fr-CA fr-FR it-IT pt-BR tr-TR`. Dynamic keys use `t(/* i18n-dynamic */ \`…${x}\`)`, never `t(cond ? a : b)`.

## Review Focus

1. **A technician sends the draft untouched, but the textarea round-trip adds CRLF or trailing whitespace.** `useTicketAiAssist.ts:246` always posts trimmed `content`. Expected: `sent_unedited`, with `edit_similarity` null. A false "edited" lowers the very rate this wave exists to measure. Pinned in Task 4 (pure) and Task 6 (service).
2. **A stored v1 proposal, and a v2 submission with a missing or invented class.** The v1 proposal must still render through `getLatestTicketProposal` and `mapTicketProposal`. The v2 submission must parse with `draftReplyClass: 'other'`, and a class sent without `draftReply` is dropped. Pinned in Tasks 1 and 2.
3. **A `draft` intent created before deploy, released after.** Its arguments carry no `replyClass`. Expected: it releases (no unknown-key refusal) and stores `'other'`. A `resolution_note` draft always stores null. Pinned in Task 5.
4. **Cross-tenant and partial-scope reads of the roll-up.** An org-A caller sees no org-B draft or card on real Postgres as `breeze_app`, and a site-restricted caller gets `omitted: 'site_restricted'`. Autonomy- or policy-decided intents never count as cards. Pinned in Task 7 (unit and integration).
5. **A sent comment whose source draft is later deleted** by org erasure, org merge, ticket merge or cross-org ticket move. Expected: `source_draft_id` becomes NULL and the delete never raises 23503. Pinned in Task 3 (integration).

Also exercised: a discard by a non-user actor (a service principal) records `outcome_by` NULL rather than being newly refused (Task 6), and the UTC-day bounds hold under a non-UTC session timezone (Task 7).

---

### Task 1: Reply classes and proposal v2 in `@breeze/shared`

**Files:**
- Modify: `packages/shared/src/types/ticketTriage.ts:44-61` (the `TicketTriageProposal` interface)
- Modify: `packages/shared/src/validators/ticketTriage.ts:59-87` (`ticketTriageProposalSchema`)
- Modify: `packages/shared/src/types/aiAgentRuns.ts:389` (`AiAgentRunTicketProposalDto`)
- Test: `packages/shared/src/validators/ticketTriage.test.ts`

**Interfaces:**
- Produces (C2, verbatim): `TICKET_REPLY_CLASSES`, `type TicketReplyClass`, `UNATTENDED_ELIGIBLE_REPLY_CLASSES`.
- Produces:
  ```ts
  export interface TicketTriageProposalBase { summary: string; fields?: …; device?: …; draftReply?: string; draftResolutionNote?: string; notes?: string[] } // today's v1 body, moved
  export interface TicketTriageProposalV1 extends TicketTriageProposalBase { version: 1 }
  export interface TicketTriageProposal extends TicketTriageProposalBase {
    version: 2;
    draftReplyClass?: TicketReplyClass;
    deviceWork?: { warranted: boolean; goal?: string };
  }
  /** What `ai_agent_runs.outcome.ticketProposal` may hold: rows written before W01 are v1. */
  export type StoredTicketTriageProposal = TicketTriageProposalV1 | TicketTriageProposal;
  export const TICKET_DEVICE_WORK_GOAL_MIN = 5;
  export const TICKET_DEVICE_WORK_GOAL_MAX = 500;
  ```
- `AiAgentRunTicketProposalDto` stops extending `TicketTriageProposal`. It becomes `extends TicketTriageProposalBase { version: 1 | 2; draftReplyClass?: TicketReplyClass; deviceWork?: { warranted: boolean; goal?: string }; intentIds?; draftsWritten?; skipped? }`. This is the read side.
- `ticketTriageProposalSchema: z.ZodType<TicketTriageProposal>` accepts `version: 2` only. The submit side never accepts 1: a run builds its tool from the current shape every time.

- [ ] **Step 1: Write the failing tests** (append to `ticketTriage.test.ts`; bump the file's existing fixtures at lines 8, 28 and 77 from `version: 1` to `version: 2`)

```ts
import { TICKET_REPLY_CLASSES, UNATTENDED_ELIGIBLE_REPLY_CLASSES } from '../types/ticketTriage';

describe('reply classes (W00 C2)', () => {
  it('is the closed list, with other never unattended', () => {
    expect(TICKET_REPLY_CLASSES).toEqual(['info_request', 'status_update', 'fix_confirmation', 'resolution_summary', 'other']);
    expect(UNATTENDED_ELIGIBLE_REPLY_CLASSES).toEqual(['info_request', 'status_update', 'fix_confirmation', 'resolution_summary']);
  });
});

describe('ticketTriageProposalSchema v2 (W00 C3)', () => {
  const base = { version: 2 as const, summary: 'Printer offline.' };
  it('rejects version 1 on submission', () => {
    expect(ticketTriageProposalSchema.safeParse({ ...base, version: 1 }).success).toBe(false);
  });
  it('keeps a valid class with a draft reply', () => {
    expect(ticketTriageProposalSchema.parse({ ...base, draftReply: 'Which printer?', draftReplyClass: 'info_request' }).draftReplyClass).toBe('info_request');
  });
  it('coerces a missing class to other when a draft reply is present', () => {
    expect(ticketTriageProposalSchema.parse({ ...base, draftReply: 'Hello' }).draftReplyClass).toBe('other');
  });
  it('coerces an invented class to other', () => {
    expect(ticketTriageProposalSchema.parse({ ...base, draftReply: 'Hello', draftReplyClass: 'apology' }).draftReplyClass).toBe('other');
  });
  it('drops a class sent without a draft reply', () => {
    expect(ticketTriageProposalSchema.parse({ ...base, draftReplyClass: 'status_update' })).not.toHaveProperty('draftReplyClass');
  });
  it('bounds deviceWork.goal to 5..500 after sanitising', () => {
    expect(ticketTriageProposalSchema.safeParse({ ...base, deviceWork: { warranted: true, goal: 'abc' } }).success).toBe(false);
    expect(ticketTriageProposalSchema.safeParse({ ...base, deviceWork: { warranted: true, goal: 'x'.repeat(501) } }).success).toBe(false);
    expect(ticketTriageProposalSchema.safeParse({ ...base, deviceWork: { warranted: true, goal: '‮abc‭' } }).success).toBe(false);
    expect(ticketTriageProposalSchema.parse({ ...base, deviceWork: { warranted: true, goal: 'Check the spooler service' } }).deviceWork)
      .toEqual({ warranted: true, goal: 'Check the spooler service' });
  });
  it('drops the goal when diagnosis is not warranted', () => {
    expect(ticketTriageProposalSchema.parse({ ...base, deviceWork: { warranted: false, goal: 'Check the spooler' } }).deviceWork)
      .toEqual({ warranted: false });
  });
  it('still rejects an unknown key inside deviceWork', () => {
    expect(ticketTriageProposalSchema.safeParse({ ...base, deviceWork: { warranted: true, deviceId: 'x' } }).success).toBe(false);
  });
});
```

- [ ] **Step 2: Run, expect failure**

Run: `cd packages/shared && npx vitest run src/validators/ticketTriage.test.ts`
Expected: FAIL. The constants are not exported, and the schema accepts only `version: 1`.

- [ ] **Step 3: Implement**

Types as above. Schema: `version: z.literal(2)`. `draftReplyClass: z.unknown().optional()`. `deviceWork: z.object({ warranted: z.boolean(), goal: sanitizedText(TICKET_DEVICE_WORK_GOAL_MIN, TICKET_DEVICE_WORK_GOAL_MAX, 'deviceWork.goal').optional() }).strict().optional()`. Then one `.transform` on the strict object:
- When `draftReply` is absent, delete `draftReplyClass`.
- Otherwise set it to the value when that value is in `TICKET_REPLY_CLASSES`, else `'other'`.
- When `deviceWork.warranted` is false, delete `deviceWork.goal`.

The class coerces rather than rejects (C3), so a model is never sent into a retry over a label.

- [ ] **Step 4: Run, expect pass**, plus `cd packages/shared && npx vitest run src/types/aiAgentRuns.test.ts` (its `version: 1` DTO fixture at line 84 must still type-check under `1 | 2`).

- [ ] **Step 5: Commit**

```bash
git add packages/shared/src/types/ticketTriage.ts packages/shared/src/validators/ticketTriage.ts packages/shared/src/validators/ticketTriage.test.ts packages/shared/src/types/aiAgentRuns.ts
git commit -m "feat(shared): ticket reply classes and triage proposal v2"
```

---

### Task 2: Triage run produces v2, and the class reaches the draft intent

**Files:**
- Modify: `apps/api/src/services/aiAgents/outcomeTools.ts:564-612` (`SUBMIT_TICKET_PROPOSAL_SHAPE`)
- Modify: `apps/api/src/services/aiAgents/runnerPrompt.ts:1284-1291` (`buildTriageTaskPrompt`'s proposal list)
- Modify: `apps/api/src/services/aiAgents/ticketTriageFindings.ts:370-378` (the draft-reply candidate)
- Modify: `apps/api/src/services/aiAgents/runLoopTypes.ts:152` (`TicketProposalOutcome = StoredTicketTriageProposal`)
- Modify: `apps/api/src/services/aiAgents/runTrace.ts:486-506` (`mapTicketProposal`)
- Test: `outcomeTools.test.ts` (describe at line 430), `runnerPrompt.test.ts`, `ticketTriageFindings.test.ts`, `runTrace.test.ts`, `runLoop.ticketTriage.test.ts`, all under `apps/api/src/services/aiAgents/`; `apps/api/src/services/aiTicketProposal.test.ts`

**Interfaces:**
- Consumes: Task 1 types.
- Produces: the `draft-reply` candidate's tool input becomes `{ action: 'draft', ticketId, kind: 'reply', content: proposal.draftReply, replyClass: proposal.draftReplyClass ?? 'other' }`. The idempotency key `triage:<runId>:draft-reply` is unchanged.
- `mapTicketProposal(proposal: StoredTicketTriageProposal, …)` returns `version` as stored, plus `draftReplyClass` and `deviceWork` only when the stored proposal is v2.

- [ ] **Step 1: Write the failing tests**

Bump the `version: 1` fixtures to `version: 2` in `ticketTriageFindings.test.ts:130`, `runLoop.ticketTriage.test.ts` (one site, `rg -a -n "version: 1"`) and the `submit_ticket_proposal` cases in `outcomeTools.test.ts`.

```ts
// ticketTriageFindings.test.ts
it('passes the proposal reply class into the draft intent', async () => {
  await persistTicketTriage(run(), proposal({ draftReply: 'Which printer?', draftReplyClass: 'info_request' }), agentAuth);
  const draftCall = createActionIntentMock.mock.calls.find(([, a]) => a.idempotencyKey.endsWith(':draft-reply'))!;
  expect(draftCall[1].input).toEqual({ action: 'draft', ticketId: TICKET_ID, kind: 'reply', content: 'Which printer?', replyClass: 'info_request' });
});

// outcomeTools.test.ts, inside describe('submit_ticket_proposal outcome tool (P2-4)')
it('validates a v2 submission and coerces a missing class', () => {
  const out = validateOutcomeToolInput('submit_ticket_proposal', { version: 2, summary: 's', draftReply: 'r' });
  expect(out).toMatchObject({ version: 2, draftReplyClass: 'other' });
});

// runnerPrompt.test.ts, beside the case at line 1250
it('triage prompt names every reply class and the deviceWork field', () => {
  const prompt = buildTriageTaskPrompt(triageCtx());
  for (const c of TICKET_REPLY_CLASSES) expect(prompt).toContain(c);
  expect(prompt).toContain('draftReplyClass');
  expect(prompt).toContain('deviceWork');
});

// runTrace.test.ts
it('maps a stored v1 proposal unchanged and adds no v2 fields', () => {
  const dto = mapTicketProposal({ version: 1, summary: 'Old.' }, [], [], undefined);
  expect(dto).toMatchObject({ version: 1, summary: 'Old.' });
  expect(dto).not.toHaveProperty('draftReplyClass');
});
it('maps a v2 proposal class and deviceWork', () => {
  const dto = mapTicketProposal({ version: 2, summary: 's', draftReply: 'r', draftReplyClass: 'status_update', deviceWork: { warranted: true, goal: 'Check spooler' } }, [], [], undefined);
  expect(dto).toMatchObject({ draftReplyClass: 'status_update', deviceWork: { warranted: true, goal: 'Check spooler' } });
});
```

In `aiTicketProposal.test.ts`, keep the existing `version: 1` stored-outcome cases (lines 28 and 46) as they are. They are now the regression guard that a v1 row still renders.

- [ ] **Step 2: Run, expect failure**

Run: `cd apps/api && npx vitest run src/services/aiAgents/outcomeTools.test.ts src/services/aiAgents/runnerPrompt.test.ts src/services/aiAgents/ticketTriageFindings.test.ts src/services/aiAgents/runTrace.test.ts src/services/aiAgents/runLoop.ticketTriage.test.ts src/services/aiTicketProposal.test.ts`
Expected: FAIL on the new cases (no `replyClass` in the input, the prompt is missing the fields, and the mapper drops the v2 fields).

- [ ] **Step 3: Implement**

- `SUBMIT_TICKET_PROPOSAL_SHAPE`: `version: z.literal(2).describe('Always 2.')`.
- Add `draftReplyClass: z.enum(TICKET_REPLY_CLASSES).optional()`, described as: "Required when you write draftReply. What the reply does: info_request asks the requester for information, status_update says where things stand, fix_confirmation asks whether a fix worked, resolution_summary says what was wrong and what was done, other is anything else."
- Add `deviceWork: z.object({ warranted: z.boolean(), goal: z.string().min(5).max(500).optional() }).strict().optional()`, described as: "Whether checking the requester's device would help, and your own one-sentence restatement of what to check. Never copy ticket text. It does not start anything by itself."
- In the prompt, add one line per field with the same wording, after the existing `draftReply` line (`runnerPrompt.ts:1284-1287`).
- Finder: add the `replyClass` key.
- Mapper: named-field projection, `...('draftReplyClass' in p && p.draftReplyClass ? { draftReplyClass: p.draftReplyClass } : {})`, and the same for `deviceWork`.

- [ ] **Step 4: Run, expect pass** (same command).

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/services/aiAgents/outcomeTools.ts apps/api/src/services/aiAgents/runnerPrompt.ts apps/api/src/services/aiAgents/ticketTriageFindings.ts apps/api/src/services/aiAgents/runLoopTypes.ts apps/api/src/services/aiAgents/runTrace.ts apps/api/src/services/aiAgents/*.test.ts apps/api/src/services/aiTicketProposal.test.ts
git commit -m "feat(ai-agents): triage proposal v2 carries the reply class into the draft intent"
```

---

### Task 3: Migration, Drizzle columns, export classification

**Files:**
- Create: `apps/api/migrations/2027-02-05-100000-ticket-draft-outcomes.sql`
- Modify: `apps/api/src/db/schema/ticketDrafts.ts` (columns, CHECKs in the table config)
- Modify: `apps/api/src/db/schema/portal.ts:490-524` (`ticketComments.sourceDraftId`)
- Modify: `apps/api/src/services/tenantExportPolicyRegistry.ts:1043` (`ticket_drafts` entry)
- Create: `apps/api/src/__tests__/integration/ticketDraftOutcomes.integration.test.ts`

**Interfaces:**
- Produces, on `ticketDrafts`:
  - `replyClass: text('reply_class').$type<TicketReplyClass>()`
  - `outcome: text('outcome').$type<TicketDraftOutcome>()`
  - `outcomeBy: uuid('outcome_by').references(() => users.id, { onDelete: 'set null' })`
  - `outcomeAt: timestamp('outcome_at', { withTimezone: true })`
  - `editSimilarity: real('edit_similarity')`
- Also exported from `ticketDrafts.ts`: `ticketDraftOutcomeEnum = ['sent_unedited', 'sent_edited', 'discarded', 'superseded'] as const` and `type TicketDraftOutcome`.
- Produces, on `ticketComments`: `sourceDraftId: uuid('source_draft_id')`. It takes no `.references()`: `ticketDrafts.ts` imports `tickets` from `portal.ts`, which is the same circular-import reason as `agentRunId` (`portal.ts:477-482`). The FK is SQL-only.

**Migration content** (idempotent, no `BEGIN`/`COMMIT`):

```sql
SELECT set_config('breeze.scope', 'system', true);

ALTER TABLE ticket_drafts ADD COLUMN IF NOT EXISTS reply_class text;
ALTER TABLE ticket_drafts ADD COLUMN IF NOT EXISTS outcome text;
ALTER TABLE ticket_drafts ADD COLUMN IF NOT EXISTS outcome_by uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE ticket_drafts ADD COLUMN IF NOT EXISTS outcome_at timestamptz;
ALTER TABLE ticket_drafts ADD COLUMN IF NOT EXISTS edit_similarity real;
ALTER TABLE ticket_comments ADD COLUMN IF NOT EXISTS source_draft_id uuid;
```

Constraints, each `DROP CONSTRAINT IF EXISTS` then `ADD`:

| Name | Rule |
|---|---|
| `ticket_drafts_reply_class_chk` | `reply_class IS NULL OR (kind = 'reply' AND reply_class IN (<C2 list>))` |
| `ticket_drafts_outcome_chk` | `outcome IS NULL OR outcome IN ('sent_unedited','sent_edited','discarded','superseded')` |
| `ticket_drafts_outcome_state_chk` | `outcome IS NULL OR (outcome IN ('sent_unedited','sent_edited') AND state = 'consumed') OR (outcome = 'discarded' AND state = 'discarded') OR (outcome = 'superseded' AND state = 'superseded')` |
| `ticket_drafts_outcome_at_chk` | `outcome_at IS NULL OR outcome IS NOT NULL` |
| `ticket_drafts_edit_similarity_chk` | `edit_similarity IS NULL OR (outcome = 'sent_edited' AND edit_similarity >= 0 AND edit_similarity <= 1)` |
| `ticket_comments_source_draft_fk` | `FOREIGN KEY (source_draft_id) REFERENCES ticket_drafts(id) ON DELETE SET NULL` |

Indexes:
- `CREATE UNIQUE INDEX IF NOT EXISTS ticket_comments_source_draft_uq ON ticket_comments (source_draft_id) WHERE source_draft_id IS NOT NULL`. One comment per draft. It also serves as the FK's index for draft deletes.
- `CREATE INDEX IF NOT EXISTS ticket_drafts_org_created_reply_idx ON ticket_drafts (org_id, created_at) WHERE kind = 'reply' AND reply_class IS NOT NULL`, for the roll-up.

Backfill, inside `DO $$ … GET DIAGNOSTICS … RAISE NOTICE` blocks that report row counts (README content rules). Only derivable rows are touched:
- `discarded` becomes outcome `discarded`, `outcome_at` NULL (the discard time was never recorded).
- `superseded` becomes outcome `superseded`, `outcome_at` = the successor's `created_at` (`superseded_by`). That is exactly when it was superseded.
- `consumed` is left NULL. Whether it was edited is not derivable (C4).
- `reply_class` is left NULL on every existing row, which keeps them out of rates.

A plain UPDATE, not a CHECK addition, carries the backfill. That is why `ticket_drafts_outcome_at_chk` allows `outcome` without `outcome_at`. Use `RAISE NOTICE`, not `WARNING`: these rows are not suspect data.

Partial indexes are SQL-only, the same precedent as `ticket_drafts_active_uq` (`ticketDrafts.ts:103-107`). Model the CHECKs in Drizzle with `check(...)` beside `consumedChk`, so `pnpm db:check-drift` matches.

**Registration (docs/agents/tenancy-rls.md):**

| List | Change |
|---|---|
| `CORE_TENANT_EXPORT_POLICY` (`tenantExportPolicyRegistry.ts:1043`) | add `reply_class`, `outcome`, `outcome_by`, `outcome_at` and `edit_similarity` to `ticket_drafts` `included`. They are scalars, none matches a sensitive name part, and none is json/bytea. |
| `CORE_ORG_CASCADE_DELETE_ORDER` | none. `ticket_drafts` is already listed (`tenantCascade.ts:1092`), and `ticket_comments` has no `org_id`. |
| `orgMergeRegistry.ts` | none. `ticket_drafts` stays `custom` (deleted on merge, `orgMergeRegistry.ts:423`), and the comment's `source_draft_id` is nulled by the FK. |
| Device / ticket-denormalised lists | none. No `device_id` column is added and no new ticket child table. |
| RLS | none. New columns inherit the `ticket_drafts` and `ticket_comments` policies. |

- [ ] **Step 1: Write the failing integration test** (`ticketDraftOutcomes.integration.test.ts`; reuse the seeding shape of `ticketDraftsRls.integration.test.ts:20-60`)

```ts
describe('ticket_drafts outcome constraints (breeze_app, org context)', () => {
  it('rejects a reply_class on a resolution_note draft (23514)', …);
  it('rejects an outcome that disagrees with state, e.g. discarded on an active row (23514)', …);
  it('rejects edit_similarity on a sent_unedited row and outside 0..1 (23514)', …);
  it('rejects a second comment pointing at the same draft (23505 on ticket_comments_source_draft_uq)', …);
});

describe('source_draft_id survives every draft delete path', () => {
  it('cascadeDeleteOrg erases an org whose sent comment points at a draft', async () => {
    // seed: ticket, draft (state consumed, outcome sent_unedited), comment with source_draft_id = draft
    await cascadeDeleteOrg(orgA.id /* …existing call shape from ticketDraftsRls.integration.test.ts:176 */);
    expect(await count(sql`SELECT count(*) FROM ticket_drafts WHERE org_id = ${orgA.id}`)).toBe(0);
  });
  it('executeOrgMerge drops the loser draft and nulls the survivor-side comment pointer', async () => {
    // after merge: the comment row exists, source_draft_id IS NULL
  });
  it('mergeTickets deletes the source ticket drafts and nulls the moved comments pointer', …);
  it('moveTicketOrg deletes the moved ticket drafts (ticketService.ts:4251) and nulls the comment pointer', …);
});

describe('backfill (replayMigration)', () => {
  it('derives discarded and superseded, leaves consumed and reply_class null', async () => {
    // seed three rows with outcome forced NULL, replay the migration file, assert:
    // discarded -> outcome 'discarded', outcome_at NULL
    // superseded -> outcome 'superseded', outcome_at = successor.created_at
    // consumed -> outcome NULL; every row reply_class NULL
  });
});
```

Use the integration `replayMigration` helper that the README names for raw replays (`rg -n "export async function replayMigration" apps/api/src/__tests__/integration` for its path). For the merge and cascade call shapes, copy `ticketDraftsRls.integration.test.ts:175-260`.

- [ ] **Step 2: Run, expect failure**

Run: `pnpm test-stack up && cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/ticketDraftOutcomes.integration.test.ts`
Expected: FAIL. The columns do not exist.

- [ ] **Step 3: Implement** the migration, the Drizzle columns and CHECKs, `sourceDraftId` on `ticketComments` (with a comment naming the SQL-only FK and unique index), and the export-policy entry.

- [ ] **Step 4: Run, expect pass**, then the contract suites this touches:

```bash
cd apps/api && npx vitest run --config vitest.integration.config.ts \
  src/__tests__/integration/ticketDraftOutcomes.integration.test.ts \
  src/__tests__/integration/ticketDraftsRls.integration.test.ts \
  src/__tests__/integration/tenant-export-policy.integration.test.ts \
  src/__tests__/integration/tenantExportErasureRoundtrip.integration.test.ts \
  src/__tests__/integration/orgCascadeFkOnDelete.integration.test.ts \
  src/__tests__/integration/tenantCascade.integration.test.ts
pnpm --filter @breeze/api test --run src/db/autoMigrate.test.ts src/db/migrationRlsScope.test.ts
pnpm db:migrate && pnpm db:check-drift
```

- [ ] **Step 5: Commit**

```bash
git add apps/api/migrations/2027-02-05-100000-ticket-draft-outcomes.sql apps/api/src/db/schema/ticketDrafts.ts apps/api/src/db/schema/portal.ts apps/api/src/services/tenantExportPolicyRegistry.ts apps/api/src/__tests__/integration/ticketDraftOutcomes.integration.test.ts
git commit -m "feat(tickets): draft outcome, reply class and source-draft columns"
```

---

### Task 4: `classifyDraftSend` (pure)

**Files:**
- Create: `apps/api/src/services/ticketDraftOutcome.ts`
- Test: `apps/api/src/services/ticketDraftOutcome.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export function normalizeDraftText(s: string): string;
  /** Sørensen–Dice over lower-cased word bigrams (unigrams when either side has < 2 words), 3 decimals, 0..1. */
  export function draftEditSimilarity(draft: string, sent: string): number;
  export function classifyDraftSend(draft: string, sent: string):
    { outcome: 'sent_unedited'; editSimilarity: null } | { outcome: 'sent_edited'; editSimilarity: number };
  ```
- The file reads no table and does no write. `parkedFanout.contract.test.ts` and `unassignedPoolVisibility.contract.test.ts` only discover service files that read `devices` or name Quick Support, so neither needs an entry. Step 4 runs both to confirm.

- [ ] **Step 1: Write the failing test**

```ts
describe('classifyDraftSend', () => {
  it('treats trailing whitespace and CRLF as unedited', () => {
    expect(classifyDraftSend('Hi,\nwhich printer?', '  Hi,\r\nwhich printer?\n')).toEqual({ outcome: 'sent_unedited', editSimilarity: null });
  });
  it('treats a one-word change as edited, with a high but sub-1 similarity', () => {
    const r = classifyDraftSend('Please restart the print spooler now', 'Please do not restart the print spooler now');
    expect(r.outcome).toBe('sent_edited');
    expect(r.editSimilarity).toBeGreaterThan(0.5);
    expect(r.editSimilarity).toBeLessThan(1);
  });
  it('a case-only change is edited at similarity 1', () => {
    expect(classifyDraftSend('restart it', 'Restart it')).toEqual({ outcome: 'sent_edited', editSimilarity: 1 });
  });
  it('a full rewrite scores 0', () => {
    expect(classifyDraftSend('alpha beta gamma', 'delta epsilon zeta').editSimilarity).toBe(0);
  });
  it('single-word texts fall back to unigrams', () => {
    expect(draftEditSimilarity('Thanks', 'Thanks!')).toBe(0);
    expect(draftEditSimilarity('Thanks', 'thanks')).toBe(1);
  });
  it('rounds to 3 decimals', () => {
    const v = draftEditSimilarity('a b c d', 'a b c e');
    expect(Number(v.toFixed(3))).toBe(v);
  });
  it('is linear-time: 50k-character inputs finish fast', () => {
    const big = 'word '.repeat(10_000);
    const t0 = performance.now();
    draftEditSimilarity(big, big + 'tail');
    expect(performance.now() - t0).toBeLessThan(200);
  });
});
```

- [ ] **Step 2: Run, expect failure:** `cd apps/api && npx vitest run src/services/ticketDraftOutcome.test.ts` (the module is missing).
- [ ] **Step 3: Implement** per the signatures. Tokens come from `normalizeDraftText(s).toLowerCase().split(/\s+/u).filter(Boolean)`, counted in `Map<string, number>` multisets. Two empty texts score 1.
- [ ] **Step 4: Run, expect pass**, plus `cd apps/api && npx vitest run src/__tests__/parkedFanout.contract.test.ts src/__tests__/unassignedPoolVisibility.contract.test.ts`.
- [ ] **Step 5: Commit:** `git add apps/api/src/services/ticketDraftOutcome.ts apps/api/src/services/ticketDraftOutcome.test.ts && git commit -m "feat(tickets): classify an AI draft send as edited or unedited"`

---

### Task 5: The `draft` executor stores the class, and supersede records its outcome

**Files:**
- Modify: `apps/api/src/services/aiToolSchemas.ts:884` (manage_tickets zod schema, next to `kind`)
- Modify: `apps/api/src/services/aiToolsTicketing.ts:1504-1579` (`draft` action; `insertDraft` at 1528-1563)
- Test: `apps/api/src/services/aiToolsTicketing.aiExecutors.test.ts` (describe `draft`, line 350), `apps/api/src/services/aiToolSchemas.ticketOps.test.ts`

**Interfaces:**
- Produces: the manage_tickets zod schema gains `replyClass: z.enum(TICKET_REPLY_CLASSES).optional()`. It is not added to the registry `input_schema` in `aiToolsTicketing.ts:~843`: only the server-side triage finisher sets it, and "advertised ⊆ accepted" (`aiToolInputKeys.contract.test.ts`) holds either way.
- Insert: `replyClass: kind === 'reply' ? (input.replyClass ?? 'other') : null`.
- Supersede: `.set({ state: 'superseded', supersededBy: newDraftId, outcome: 'superseded', outcomeAt: new Date() })`, `outcomeBy` unset (no person decided).

- [ ] **Step 1: Write the failing tests**

```ts
// aiToolsTicketing.aiExecutors.test.ts, describe('draft (P2-4, #4191)')
it('stores the reply class on a reply draft', async () => {
  await getTool().handler({ action: 'draft', ticketId: TICKET_ID, kind: 'reply', content: 'Which printer?', replyClass: 'info_request' }, makeAgentAuth());
  expect(insertValuesMock).toHaveBeenCalledWith(expect.objectContaining({ kind: 'reply', replyClass: 'info_request' }));
});
it('a pre-W01 intent with no replyClass stores other', async () => {
  await getTool().handler({ action: 'draft', ticketId: TICKET_ID, kind: 'reply', content: 'Hello' }, makeAgentAuth());
  expect(insertValuesMock).toHaveBeenCalledWith(expect.objectContaining({ replyClass: 'other' }));
});
it('a resolution_note draft stores no class even when one is passed', async () => {
  await getTool().handler({ action: 'draft', ticketId: TICKET_ID, kind: 'resolution_note', content: 'Disk full.', replyClass: 'status_update' }, makeAgentAuth());
  expect(insertValuesMock).toHaveBeenCalledWith(expect.objectContaining({ replyClass: null }));
});
it('superseding a draft records outcome superseded with a time and no actor', async () => {
  // existing active row queued as in the file's supersede case
  expect(setMock).toHaveBeenCalledWith(expect.objectContaining({ state: 'superseded', outcome: 'superseded', outcomeAt: expect.any(Date) }));
  expect(setMock.mock.calls[0]![0]).not.toHaveProperty('outcomeBy');
});

// aiToolSchemas.ticketOps.test.ts
it('manage_tickets accepts a known replyClass and refuses an unknown one', () => {
  expect(validateToolInput('manage_tickets', { action: 'draft', ticketId: UUID, kind: 'reply', content: 'x', replyClass: 'fix_confirmation' }).success).toBe(true);
  expect(validateToolInput('manage_tickets', { action: 'draft', ticketId: UUID, kind: 'reply', content: 'x', replyClass: 'nope' }).success).toBe(false);
  expect(validateToolInput('manage_tickets', { action: 'draft', ticketId: UUID, kind: 'reply', content: 'x' }).success).toBe(true);
});
```

- [ ] **Step 2: Run, expect failure**

Run: `cd apps/api && npx vitest run src/services/aiToolsTicketing.aiExecutors.test.ts src/services/aiToolSchemas.ticketOps.test.ts`
Expected: FAIL. `replyClass` is refused as an unknown argument and never stored.

- [ ] **Step 3: Implement** as in Interfaces. Leave the retry-on-unique-violation path (`:1565-1578`) unchanged. It calls the same `insertDraft`.

- [ ] **Step 4: Run, expect pass**, plus the tool contracts this file is subject to:

```bash
cd apps/api && npx vitest run src/services/aiToolInputKeys.contract.test.ts src/services/aiTools.descriptionBudget.contract.test.ts src/services/aiTools.userOwnedRelease.contract.test.ts src/services/aiToolsTicketing.schema.test.ts src/services/ticketChildWriters.contract.test.ts src/jobs/intentReleaseLegacyArgs.test.ts
```

- [ ] **Step 5: Commit:** `git add apps/api/src/services/aiToolSchemas.ts apps/api/src/services/aiToolsTicketing.ts apps/api/src/services/aiToolsTicketing.aiExecutors.test.ts apps/api/src/services/aiToolSchemas.ticketOps.test.ts && git commit -m "feat(ai-tools): draft executor stores the reply class; supersede records its outcome"`

---

### Task 6: Send, apply and discard record the outcome

**Files:**
- Modify: `apps/api/src/services/ticketService.ts:3411-3440` (`ActiveTicketDraftRow`, `listActiveTicketDrafts`: add `replyClass`)
- Modify: `apps/api/src/services/ticketService.ts:3459-3552` (`sendTicketDraft`)
- Modify: `apps/api/src/services/ticketService.ts:1612-1645` and the call site at `:1839-1848`, `:1935-1937` (`lockAndValidateResolutionDraft`, `consumeResolutionDraft`)
- Modify: `apps/api/src/services/ticketService.ts:3560-3585` (`discardTicketDraft`)
- Modify: `apps/api/src/routes/tickets/aiDrafts.ts:88` (pass the actor to discard)
- Test: `apps/api/src/services/ticketService.test.ts` (describes at 1594 and 1668), `apps/api/src/routes/tickets/aiDrafts.test.ts` (describes at 140 and 217), `apps/api/src/__tests__/integration/ticketDraftOutcomes.integration.test.ts`

**Interfaces:**
- Consumes: Task 4 `classifyDraftSend`.
- `export async function discardTicketDraft(ticketId: string, draftId: string, actor: TicketActor): Promise<{ id: string }>`. The CAS sets `{ state: 'discarded', outcome: 'discarded', outcomeBy: actor.kind === 'user' ? actor.userId : null, outcomeAt: now }`. A non-user actor is recorded with a NULL actor, not refused, so no caller that works today starts failing.
- `sendTicketDraft`: the comment insert gains `sourceDraftId: draft.id`. The consume CAS sets `{ state: 'consumed', consumedBy, consumedAt: now, outcome, outcomeBy: consumedBy, outcomeAt: now, editSimilarity }` from `classifyDraftSend(draft.content, body)`. Everything else is unchanged: identity, first-response stamping, event, outbox, audit.
- `consumeResolutionDraft(draftId: string, consumedBy: string, draftContent: string, appliedNote: string)`, where `appliedNote` is the `resolutionNote` that `changeTicketStatus` actually writes (`:1846`). The same outcome fields come from `classifyDraftSend(draftContent, appliedNote)`. `lockAndValidateResolutionDraft` already returns `content`.
- `ActiveTicketDraftRow.replyClass: TicketReplyClass | null`.
- Outcome loss, by design: ticket merge (`ticketMerge/repoint.ts:194`, `movers.ts:60`), cross-org ticket move (`ticketService.ts:4251`) and org merge delete draft rows. Their outcomes leave with them, and the rates count only rows that still exist. This is stated in the PR.

- [ ] **Step 1: Write the failing tests**

```ts
// ticketService.test.ts, describe('sendTicketDraft …')
it('an untouched draft re-posted with CRLF and trailing space records sent_unedited and the source draft', async () => {
  queueTicketAndDraft({ content: 'Hi,\nwhich printer?' });
  await sendTicketDraft('t-1', 'draft-1', 'Hi,\r\nwhich printer? ', actor);
  expect(valuesMock.mock.calls[0]![0]).toMatchObject({ sourceDraftId: 'draft-1' });
  expect(setMock.mock.calls[0]![0]).toMatchObject({ state: 'consumed', outcome: 'sent_unedited', outcomeBy: 'u-1', outcomeAt: expect.any(Date), editSimilarity: null });
});
it('an edited send records sent_edited with a similarity in 0..1', async () => {
  queueTicketAndDraft({ content: 'Draft body' });
  await sendTicketDraft('t-1', 'draft-1', 'Edited body', actor);
  const set = setMock.mock.calls[0]![0];
  expect(set.outcome).toBe('sent_edited');
  expect(set.editSimilarity).toBeGreaterThanOrEqual(0);
  expect(set.editSimilarity).toBeLessThan(1);
});
it('a send with no content override is sent_unedited', …);

// describe('discardTicketDraft …')
it('records discarded with the user and time', async () => {
  dbMocks.selectResult.mockResolvedValueOnce([{ id: 'draft-1', state: 'active' }]);
  dbMocks.updateReturning.mockResolvedValueOnce([{ id: 'draft-1' }]);
  await discardTicketDraft('t-1', 'draft-1', actor);
  expect(setMock).toHaveBeenCalledWith(expect.objectContaining({ state: 'discarded', outcome: 'discarded', outcomeBy: 'u-1', outcomeAt: expect.any(Date) }));
});
it('a non-user actor discards with outcomeBy null, not a 403', async () => {
  …; await discardTicketDraft('t-1', 'draft-1', { kind: 'service_principal', principalId: 'sp-1', keyId: 'k-1', name: 'PSA sync' });
  expect(setMock).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'discarded', outcomeBy: null }));
});

// resolve path: changeTicketStatus describe that already covers aiDraftId
it('applying the AI resolution note unchanged records sent_unedited; an edited note records sent_edited', …);

// aiDrafts.test.ts, describe('POST …/discard')
it('passes the session actor to discardTicketDraft', async () => {
  …; expect(discardTicketDraftMock).toHaveBeenCalledWith(TICKET_ID, DRAFT_ID, expect.objectContaining({ kind: 'user' }));
});
```

Integration (append to `ticketDraftOutcomes.integration.test.ts`; run through the service on real Postgres as `breeze_app` in an org context):

```ts
it('send, discard and supersede each leave a non-null outcome, and the sent comment names its draft', …);
it('an AI-draft send stamps the same first_response_at as before W01 (no behaviour change)', …);
```

- [ ] **Step 2: Run, expect failure**

```bash
cd apps/api && npx vitest run src/services/ticketService.test.ts src/routes/tickets/aiDrafts.test.ts
cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/ticketDraftOutcomes.integration.test.ts
```

Expected: FAIL. There are no outcome fields, no `sourceDraftId`, and discard takes no actor. Use no `-t` filter: `-t` matches the full test name case-sensitively and would skip some of the new cases.

- [ ] **Step 3: Implement** as in Interfaces. Compute `now` once per function so `consumedAt` equals `outcomeAt`.

- [ ] **Step 4: Run, expect pass**, plus:

```bash
cd apps/api && npx vitest run src/services/ticketService.test.ts src/routes/tickets/aiDrafts.test.ts src/services/ticketChildWriters.contract.test.ts src/services/ticketService.sideEffects.test.ts src/services/ticketEventsContract.test.ts
cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/ticketDraftOutcomes.integration.test.ts src/__tests__/integration/aiAgentTicketTriage.integration.test.ts src/__tests__/integration/ticketChildLockOrder.integration.test.ts
```

Bump the `version: 1` fixture in `aiAgentTicketTriage.integration.test.ts:230` to `version: 2` here (it feeds `persistTicketTriage`).

- [ ] **Step 5: Commit:** `git add apps/api/src/services/ticketService.ts apps/api/src/services/ticketService.test.ts apps/api/src/routes/tickets/aiDrafts.ts apps/api/src/routes/tickets/aiDrafts.test.ts apps/api/src/__tests__/integration/ticketDraftOutcomes.integration.test.ts apps/api/src/__tests__/integration/aiAgentTicketTriage.integration.test.ts && git commit -m "feat(tickets): record who sent, edited or discarded each AI draft"`

---

### Task 7: Helpdesk impact service and route

**Files:**
- Create: `packages/shared/src/types/aiAgentImpactHelpdesk.ts`; export it from `packages/shared/src/types/index.ts` (beside `aiAgentImpactMeasured`, line 933)
- Create: `apps/api/src/services/aiAgents/impactHelpdesk.ts`
- Modify: `apps/api/src/routes/aiAgents.ts` (new route after `/impact/measured`, `:1927-1951`, before `/:id`)
- Test: `apps/api/src/services/aiAgents/impactHelpdesk.test.ts`, `apps/api/src/routes/aiAgents.test.ts`, and Create `apps/api/src/__tests__/integration/impactHelpdesk.integration.test.ts`

**Interfaces:**

```ts
// packages/shared/src/types/aiAgentImpactHelpdesk.ts
export const AI_AGENT_HELPDESK_IMPACT_ROW_LIMIT = 100;
export interface AiAgentDraftOutcomeRow {
  orgId: string; agentId: string | null; agentName: string | null; replyClass: TicketReplyClass;
  sentUnedited: number; sentEdited: number; discarded: number; superseded: number; pending: number;
  /** sentUnedited / (sentUnedited + sentEdited + discarded); null when that sum is 0. Superseded and pending are excluded. */
  acceptanceRate: number | null;
  medianEditSimilarity: number | null;
}
export interface AiAgentApprovalMeasureRow {
  orgId: string; agentId: string; agentName: string | null; profile: string;
  ticketLinkedRuns: number; ticketsWithRuns: number; cards: number;
  cardsPerRun: number | null; cardsPerTicket: number | null;
  decidedByPerson: number; medianMinutesToDecision: number | null; p90MinutesToDecision: number | null;
  expiredUndecided: number; pendingNow: number;
}
export interface AiAgentImpactHelpdeskDto {
  schemaVersion: 1; window: AiAgentImpactWindow; from: string; through: string;
  omitted: 'site_restricted' | null;
  draftOutcomes: AiAgentDraftOutcomeRow[]; draftOutcomesTruncated: boolean;
  approvals: AiAgentApprovalMeasureRow[]; approvalsTruncated: boolean;
}

// apps/api/src/services/aiAgents/impactHelpdesk.ts
export class HelpdeskImpactOrgAccessDeniedError extends Error {}
export async function loadHelpdeskImpact(auth: AuthContext, input: { window: AiAgentImpactWindow; orgId?: string }): Promise<AiAgentImpactHelpdeskDto>;
export function foldDraftOutcomeRows(raw: Array<Record<string, unknown>>): { rows: AiAgentDraftOutcomeRow[]; truncated: boolean };
export function foldApprovalRows(raw: Array<Record<string, unknown>>): { rows: AiAgentApprovalMeasureRow[]; truncated: boolean };
```

Route: `GET /ai/agents/impact/helpdesk?window=7|30|90[&orgId]`. It uses `scopes`, `requireAiRead` and `zValidator('query', impactMeasuredQuerySchema)`, the same strict query surface as `/impact/measured`, reused rather than copied. The org check and the system-scope 400 match `:1937-1945` exactly.

Window: `through = lastCompleteUtcDay()`, `from = shiftUtcDay(through, -(window - 1))`. Bounds are `(<day>::date)::timestamp AT TIME ZONE 'UTC'`, half-open, the explicit `::timestamp` being load-bearing (`impactRollup.ts:32-46`). Org set: `[input.orgId]` or `auth.accessibleOrgIds ?? []`, plus `auth.orgCondition(...)` on every table, under RLS.

Draft-outcome query (the predicates are the contract; the shape is a `GROUP BY` with `count(*) FILTER (…)`):

```sql
FROM ticket_drafts d
LEFT JOIN ai_agent_runs r ON r.id = d.run_id AND r.org_id = d.org_id
LEFT JOIN ai_agents a ON a.id = r.agent_id
WHERE d.org_id = ANY(:orgIds) AND d.kind = 'reply' AND d.reply_class IS NOT NULL
  AND d.created_at >= :from AND d.created_at < :through + 1 day
GROUP BY d.org_id, r.agent_id, a.name, d.reply_class
-- counts: outcome = each value, outcome IS NULL as pending;
-- percentile_cont(0.5) WITHIN GROUP (ORDER BY edit_similarity) FILTER (WHERE outcome = 'sent_edited')
ORDER BY count(*) DESC, d.org_id, r.agent_id NULLS LAST, d.reply_class
LIMIT 101   -- 101st row => truncated
```

A draft with no run (a chat-written draft) groups under `agentId: null`. An agent row the caller cannot read under RLS (a partner-level agent seen from an org token) yields `agentName: null`, and the UI shows the generic "Helpdesk agent".

Approval query:

```sql
FROM ai_agent_runs r
LEFT JOIN ai_agents a ON a.id = r.agent_id
LEFT JOIN action_intents i ON i.requesting_agent_run_id = r.id AND i.org_id = r.org_id
  AND i.policy_decision_state = 'human_required'
  AND COALESCE(i.decided_via, '') NOT IN ('ticket_autonomy', 'policy')
WHERE r.org_id = ANY(:orgIds) AND r.trigger_kind = 'ticket'
  AND r.queued_at >= :from AND r.queued_at < :through + 1 day
GROUP BY r.org_id, r.agent_id, a.name, r.profile
-- ticketLinkedRuns = count(DISTINCT r.id); ticketsWithRuns = count(DISTINCT r.ticket_id);
-- cards = count(i.id); decidedByPerson = count(i.id) FILTER (WHERE i.decided_by_user_id IS NOT NULL);
-- minutes = extract(epoch FROM i.decided_at - i.created_at) / 60, percentiles over decidedByPerson rows only;
-- expiredUndecided = count(i.id) FILTER (WHERE i.status = 'expired' AND i.decided_at IS NULL);
-- pendingNow = count(i.id) FILTER (WHERE i.status = 'pending_approval')
LIMIT 101
```

These are the definitions §4.7 is judged against, each a one-line call:
- A **card** is an intent a person was asked to decide: `human_required` and not decided by autonomy or policy.
- A **ticket-linked run** is keyed on the run's trigger (`trigger_kind = 'ticket'`), not on the intent's `scope_kind`, because W04 cards are device-scoped.
- **Time to decision** counts human decisions only.
- **Expired undecided** is `expired` with no `decided_at`. Its time is `status_changed_at`; W01 reports the count only.
- `cardsPerRun = cards / ticketLinkedRuns` and `cardsPerTicket = cards / ticketsWithRuns`, rounded to 2 decimals, null on 0.

- [ ] **Step 1: Write the failing tests**

```ts
// impactHelpdesk.test.ts
describe('foldDraftOutcomeRows', () => {
  it('computes acceptance over unedited + edited + discarded only', () => {
    const { rows } = foldDraftOutcomeRows([{ org_id: 'o', agent_id: 'a', agent_name: 'Helpdesk', reply_class: 'info_request',
      sent_unedited: 6, sent_edited: 2, discarded: 2, superseded: 9, pending: 4, median_edit_similarity: 0.812 }]);
    expect(rows[0]).toMatchObject({ acceptanceRate: 0.6, superseded: 9, pending: 4, medianEditSimilarity: 0.812 });
  });
  it('acceptance is null with no decided draft', () => {
    expect(foldDraftOutcomeRows([{ …, sent_unedited: 0, sent_edited: 0, discarded: 0, superseded: 3, pending: 1 }]).rows[0]!.acceptanceRate).toBeNull();
  });
  it('flags truncation at the 101st row and returns 100', () => {
    const r = foldDraftOutcomeRows(Array.from({ length: 101 }, (_, i) => ({ …, agent_id: `a${i}` })));
    expect(r.rows).toHaveLength(100); expect(r.truncated).toBe(true);
  });
});
describe('foldApprovalRows', () => {
  it('divides cards by runs and by tickets, null on zero', …);
});
describe('loadHelpdeskImpact', () => {
  it('omits the whole band for a site-restricted caller without querying', async () => {
    const dto = await loadHelpdeskImpact(authWith({ allowedSiteIds: ['s-1'] }), { window: 30 });
    expect(dto).toMatchObject({ omitted: 'site_restricted', draftOutcomes: [], approvals: [] });
    expect(executeMock).not.toHaveBeenCalled();
  });
  it('throws HelpdeskImpactOrgAccessDeniedError for an inaccessible orgId', …);
});
it('never escalates to a system context (source check)', () => {
  const src = readFileSync(join(__dirname, 'impactHelpdesk.ts'), 'utf8');
  expect(src).not.toMatch(/withSystemDbAccessContext|runOutsideDbContext/);
});

// aiAgents.test.ts, beside the /impact/measured cases
it('GET /impact/helpdesk 400s a system caller with no orgId and 403s an inaccessible orgId', …);
it('GET /impact/helpdesk rejects an extra query key (strict schema)', …);
```

Also in Step 1, write the real-Postgres case in `apps/api/src/__tests__/integration/impactHelpdesk.integration.test.ts`. It calls `loadHelpdeskImpact` under `withDbAccessContext` as `breeze_app`, with the same harness as `impactMeasuredSignals.integration.test.ts`.

The window ends at the last complete UTC day, so a row with a default `now()` timestamp falls outside it and counts as zero. Every seeded row is therefore backdated to `through` minus 2 days at 12:00 UTC: `ticket_drafts.created_at`, `ai_agent_runs.queued_at`, and `action_intents.created_at`. The decided intent's `decided_at` is `created_at + interval '30 minutes'`.

```ts
describe('loadHelpdeskImpact on real RLS', () => {
  it('org A sees only org A drafts and cards, with the expected counts', async () => {
    // seed org A: helpdesk agent, two ticket-trigger triage runs on two tickets,
    //   reply drafts: info_request x3 (2 sent_unedited, 1 discarded), other x1 (sent_edited 0.5), one pre-W01 row (reply_class NULL, consumed)
    //   intents on run 1: one human_required pending, one human_required decided by a user after 30 min,
    //   one decided_via 'ticket_autonomy' (must not count), one expired with decided_at NULL
    // seed org B with the same shape
    const dto = await withDbAccessContext(orgAContext, () => loadHelpdeskImpact(orgAAuth, { window: 30 }));
    expect(dto.draftOutcomes.every((r) => r.orgId === orgA.id)).toBe(true);
    expect(dto.draftOutcomes.find((r) => r.replyClass === 'info_request')).toMatchObject({ sentUnedited: 2, discarded: 1, acceptanceRate: 0.667 });
    expect(dto.approvals[0]).toMatchObject({ ticketLinkedRuns: 2, ticketsWithRuns: 2, cards: 3, decidedByPerson: 1, medianMinutesToDecision: 30, expiredUndecided: 1, pendingNow: 1 });
  });
  it('a row created just before UTC midnight lands in the same window under TimeZone America/New_York', async () => {
    // SET LOCAL TIME ZONE 'America/New_York' inside the context, seed at <through>T23:59:30Z, assert counted
  });
});
```

(`acceptanceRate` rounds to 3 decimals in `foldDraftOutcomeRows`; state that in its doc comment.)

- [ ] **Step 2: Run, expect failure** (the module and route are missing):

```bash
cd apps/api && npx vitest run src/services/aiAgents/impactHelpdesk.test.ts src/routes/aiAgents.test.ts
cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/impactHelpdesk.integration.test.ts
```

No `-t` filter: the fold and source-check cases do not contain "helpdesk" in their names.

- [ ] **Step 3: Implement** per the interfaces. Number columns come back from postgres.js as strings, so fold through one `toNumber` helper, as `impactMeasuredSignals.ts` does.
- [ ] **Step 4: Run, expect pass** (both commands from Step 2), plus `cd packages/shared && npx vitest run src/types` and `cd apps/api && npx vitest run src/__tests__/parkedFanout.contract.test.ts src/__tests__/unassignedPoolVisibility.contract.test.ts`. The new file reads no `devices` table and names no Quick Support literal, so it must not be discovered; if it is, classify it.
- [ ] **Step 5: Commit:** `git add packages/shared/src/types/aiAgentImpactHelpdesk.ts packages/shared/src/types/index.ts apps/api/src/services/aiAgents/impactHelpdesk.ts apps/api/src/services/aiAgents/impactHelpdesk.test.ts apps/api/src/routes/aiAgents.ts apps/api/src/routes/aiAgents.test.ts apps/api/src/__tests__/integration/impactHelpdesk.integration.test.ts && git commit -m "feat(ai-agents): helpdesk impact read: draft acceptance by class and approval-card measures"`

---

### Task 8: Web: class label on the draft card, helpdesk band on the impact page

**Files:**
- Modify: `apps/web/src/components/tickets/ticketWorkbenchTypes.ts:38-44` (`TicketAiDraft.replyClass: TicketReplyClass | null`)
- Modify: `apps/web/src/components/tickets/TicketComposerZone.tsx:140-144` (label next to the kind)
- Create: `apps/web/src/components/aiAgents/ImpactHelpdeskBand.tsx`
- Modify: `apps/web/src/components/aiAgents/ImpactPage.tsx:670-673` (render `<ImpactHelpdeskBand window={windowDays} />` after `ImpactMeasuredBand`)
- Modify: `apps/web/src/locales/{en,de-DE,es-419,fr-CA,fr-FR,it-IT,pt-BR,tr-TR}/tickets.json` (`ticketWorkbench.aiDraft.replyClass.*`) and `…/settings.json` (`aiAgentsPage.impact.helpdesk.*`)
- Test: `apps/web/src/components/aiAgents/ImpactHelpdeskBand.test.tsx`, `apps/web/src/components/tickets/TicketWorkbench.test.tsx`

**Interfaces:**
- `ImpactHelpdeskBand({ window }: { window: AiAgentImpactWindow })` fetches `/ai/agents/impact/helpdesk?window=<n>` with `fetchWithAuth` (which adds `orgId`), and renders the DTO as-is, with no field-picking parser, so no new field is ever dropped. It is a read, so no `runAction`.
- Test ids: `ai-impact-helpdesk-band`, `ai-impact-helpdesk-loading`, `ai-impact-helpdesk-error`, `ai-impact-helpdesk-omitted`, `ai-impact-helpdesk-empty`, `ai-impact-helpdesk-draft-row`, `ai-impact-helpdesk-approval-row`, `ai-impact-helpdesk-truncated`; on the ticket, `ticket-ai-draft-reply-class`.
- Copy (en):

| Key | Text |
|---|---|
| `replyClass.info_request` | Asks for information |
| `replyClass.status_update` | Status update |
| `replyClass.fix_confirmation` | Asks whether the fix worked |
| `replyClass.resolution_summary` | Resolution summary |
| `replyClass.other` | Other |
| `helpdesk.title` | Helpdesk drafts and approvals |
| `helpdesk.draftsHeading` | AI reply drafts by type |
| `helpdesk.acceptance` | Sent unchanged |
| `helpdesk.acceptanceHint` | Share of drafts a technician decided on that were sent without changes. Edited sends are counted separately. |
| `helpdesk.sentEdited` / `.discarded` / `.superseded` / `.pending` | Sent after edits / Discarded / Replaced by a newer draft / Not decided yet |
| `helpdesk.approvalsHeading` | Approvals on ticket runs |
| `helpdesk.cardsPerTicket` / `.minutesToDecision` / `.expiredUndecided` | Approvals per ticket / Median minutes to a decision / Expired without a decision |
| `helpdesk.agentFallback` | Helpdesk agent |
| `helpdesk.omittedSiteRestricted` | Hidden because your access is limited to some sites. |
| `helpdesk.empty` | No AI drafts or ticket approvals in this period. |
| `helpdesk.truncated` | Showing the 100 busiest rows. |

The reply-class label is a template key: `t(/* i18n-dynamic */ \`ticketWorkbench.aiDraft.replyClass.${draft.replyClass}\`)`, rendered only when `replyClass` is non-null. The band uses the same pattern for its class column.

- [ ] **Step 1: Write the failing tests**

```tsx
// ImpactHelpdeskBand.test.tsx (copy ImpactMeasuredBand.test.tsx's fetch mock)
it('renders one draft row per class with the acceptance percentage', async () => {
  mockFetch({ data: dto({ draftOutcomes: [row({ replyClass: 'info_request', acceptanceRate: 0.6 })] }) });
  render(<ImpactHelpdeskBand window={30} />);
  expect(await screen.findAllByTestId('ai-impact-helpdesk-draft-row')).toHaveLength(1);
  expect(screen.getByTestId('ai-impact-helpdesk-draft-row').textContent).toContain('60');
});
it('shows the site-restricted state, not an empty table', …);
it('shows the empty state when both lists are empty', …);
it('shows the truncation note', …);
it('falls back to the generic agent name when agentName is null', …);

// TicketWorkbench.test.tsx, with an ai-drafts mock carrying replyClass
it('labels a reply draft with its class', async () => {
  // drafts: [{ id: 'd-1', kind: 'reply', content: 'x', createdAt: '…', runId: null, replyClass: 'fix_confirmation' }]
  expect(await screen.findByTestId('ticket-ai-draft-reply-class')).toHaveTextContent('Asks whether the fix worked');
});
```

- [ ] **Step 2: Run, expect failure:** `cd apps/web && npx vitest run src/components/aiAgents/ImpactHelpdeskBand.test.tsx src/components/tickets/TicketWorkbench.test.tsx`
- [ ] **Step 3: Implement**, and add every key to all 8 locales with real translations (not English copies; `translationCoverage.test.ts` caps duplicates).
- [ ] **Step 4: Run, expect pass**, plus `cd apps/web && npx vitest run src/lib/i18n src/locales src/components/aiAgents/ImpactPage.test.tsx`.
- [ ] **Step 5: Commit:** `git add apps/web/src/components/aiAgents/ImpactHelpdeskBand.tsx apps/web/src/components/aiAgents/ImpactHelpdeskBand.test.tsx apps/web/src/components/aiAgents/ImpactPage.tsx apps/web/src/components/tickets apps/web/src/locales && git commit -m "feat(web): reply class on AI drafts; helpdesk drafts and approvals band on the impact page"`

---

### Task 9: Whole-wave verification

- [ ] Typecheck the way the CI `typecheck` job does (`.github/workflows/ci.yml:550-600`), with `NODE_OPTIONS=--max-old-space-size=12288` exported. Read each exit code, and never pipe to `tail`.
  - `pnpm exec tsc --build apps/api/tsconfig.tests.json; echo "exit $?"`
  - `pnpm --filter @breeze/shared typecheck; echo "exit $?"`
  - `(cd apps/web && pnpm exec astro check); echo "exit $?"`
- [ ] Full API unit suite once (`pnpm --filter @breeze/api test --run`). `orgMerge.test.ts` reds only in a full run.
- [ ] Integration contract suites (`pnpm test-stack up` first):

```bash
cd apps/api && npx vitest run --config vitest.integration.config.ts \
  src/__tests__/integration/ticketDraftOutcomes.integration.test.ts \
  src/__tests__/integration/impactHelpdesk.integration.test.ts \
  src/__tests__/integration/ticketDraftsRls.integration.test.ts \
  src/__tests__/integration/aiAgentTicketTriage.integration.test.ts \
  src/__tests__/integration/aiAgentImpact.integration.test.ts \
  src/__tests__/integration/tenant-export-policy.integration.test.ts \
  src/__tests__/integration/tenantExportErasureRoundtrip.integration.test.ts \
  src/__tests__/integration/tenantCascade.integration.test.ts \
  src/__tests__/integration/orgCascadeFkOnDelete.integration.test.ts \
  src/__tests__/integration/orgMergeRegistry.integration.test.ts
DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage
pnpm test-stack down
```

- [ ] PR body: the outcome-loss paths (Task 6), "no new table; roll-up is live", the export-policy columns, `Refs` the feature issue, and `Closes #<W01 sub-issue>` once registered.

---

## W00 change requests

1. Resolved in W00 (C3): submissions are v2; stored proposals are read as `StoredTicketTriageProposal`, and the run DTO carries `version: 1 | 2`.
2. Resolved in W00 (C3): a class submitted without a draft reply is dropped.
3. Resolved in W00 (C4): backfilled `discarded` rows have no `outcome_at`; backfilled `superseded` rows take the replacing draft's `created_at`.
4. Resolved in W00 (C4): an applied resolution note records `sent_*` with `reply_class` NULL.
