---
spec: docs/superpowers/specs/ai-mcp/2026-11-21-ai-run-helpdesk-loop-design.md
wave_map: docs/superpowers/plans/ai-mcp/2026-11-21-ai-run-helpdesk-loop-w00-wave-map-and-contracts.md
wave: W06
depends_on: [W01 (reply classes, ticket_drafts outcomes), W03 (isVerifiedRequester)]
---

# AI-run helpdesk loop W06: Reply authorisation, database backstop, sensitive-topic screen, response-clock exclusion

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The database accepts a customer-visible AI ticket comment only when it consumes a single-use, human-approved, unexpired `ticket_ai_reply` intent for that ticket, run and exact text. A sent AI reply's text, visibility and reference can never change. AI replies never stamp first response. A pure screen decides which replies always go to a person. Nothing customer-visible ships: nothing in production mints the intent.

**Architecture:** The reply authorisation is an `action_intents` row with the new action name `ticket_ai_reply`. It is an approval *carrier*, and the shape copies `wisp_specialist_request` (`services/wisp/specialistIntent.ts`): no model can call it, and only `createTicketReplyIntent` mints it, under the reply run's `ai_agent` principal. That gives it the approvals inbox, mobile cards and approver fan-out with no new approval machinery.

`ticket_comments` gains a bare `reply_intent_id` uuid with a unique index. Two CHECKs replace `ticket_comments_agent_note_private_chk`. The BEFORE INSERT OR UPDATE trigger `ticket_comments_ai_reply_guard` validates the intent on insert and freezes the row on update. The trigger reads the org through `tickets`, because `ticket_comments` has no `org_id` (`db/schema/portal.ts:432-524`).

`addTicketComment` stays the single send path, which W07 calls. This wave adds the `replyIntentId` input and the origin-based first-response predicate to it.

**Tech stack:** Hono/TypeScript API, Drizzle (queries only), hand-written SQL migration, Vitest (unit), and Vitest integration on real Postgres as `breeze_app`.

**Spec:** §4.4 "Always a human", "The database backstop", "Who receives it" and "Limits / Response-time clock"; §8 testing contracts 4, 5, 9 and 11; §9 calls 5 and 6. Cross-wave names: W00 C2, C6, C8 and C9. This wave depends on W01 (C2 `TicketReplyClass`) and W03 (C6 `isVerifiedRequester`).

**W06/W07 cut (decided):** W06 registers the `ticket_ai_reply` carrier with an **inert** release handler, builds the mint function, the content/digest canonicalisation, the column, the CHECKs, the trigger, the `addTicketComment` plumbing, the first-response predicate, the edit freeze and the screen. W06 adds no caller of `createTicketReplyIntent` or of `addTicketComment({ replyIntentId })`. W07 replaces the handler body with the send and adds the reply run, the disclosure rendering, the limits and the loop checks.

## Global Constraints

- **Migration:** `apps/api/migrations/2027-02-05-130000-ticket-reply-intent.sql` (W00 C1 slot). Newest on main on 2026-11-24 (`dc757f346f`) is `2027-01-30-140000-ai-tool-search-events.sql`. Re-check before committing. If W01, W03 or W04 have landed, this slot still sorts after them. If main moved past it, rename to sort last and update W00 C1.
- **The migration writes no rows,** so it adds no `set_config('breeze.scope', …)` line and needs no partner-export pre-locks. It is idempotent and has no inner `BEGIN`/`COMMIT`. Never edit `2026-10-16-183100-ticket-comment-agent-note-private-chk.sql`: this wave replaces its constraint from the new file.
- **W00 C8 names, verbatim:**
  - Column `ticket_comments.reply_intent_id`, unique where not null.
  - CHECK `ticket_comments_agent_public_needs_reply_intent_chk`: `origin_principal_kind <> 'ai_agent' OR is_public = false OR reply_intent_id IS NOT NULL`.
  - Trigger `ticket_comments_ai_reply_guard` (BEFORE INSERT OR UPDATE).
  - Intent arguments `{ ticketId, replyClass, recipientEmail, contentDigest, disclosureVersion, templateVersion?, promptVersion }`.
  - AI-origin public comments never stamp `first_response_at`.
- **Names this wave adds:**
  - Unique index `ticket_comments_reply_intent_uq`.
  - Reverse CHECK `ticket_comments_reply_intent_shape_chk`: `reply_intent_id IS NULL OR (origin_principal_kind = 'ai_agent' AND is_public = true)`.
  - Trigger function `public.ticket_comments_ai_reply_guard_fn()`.
  - Action name `ticket_ai_reply`.
  - Shared module `packages/shared/src/types/ticketReply.ts`.
- **`reply_intent_id` is a bare uuid with NO foreign key** (W00 C8; the lifecycle reasons are recorded there and pinned by Task 4). The trigger checks that the intent exists at INSERT.
- **W00 C9 codes, verbatim and in this order:** `reply_requester_unverified`, `reply_sensitive_topic`, `reply_class_not_allowed`, `reply_recipient_mismatch`, `reply_consecutive_limit`, `reply_daily_cap`, `reply_loop_suspected`, `reply_multi_requester_ticket`, `reply_claim_unsupported`, `reply_intent_invalid`.
- **Approval meaning in W06:** an intent counts as approved only when all three hold:
  - `status IN ('approved','executing')`;
  - `decided_by_user_id IS NOT NULL`;
  - `decided_via IN ('session_tap','webauthn_platform','mobile_hw_key')`. These are the three human decider values, VERIFIED in `services/authenticatorAssurance.ts:111-116`. `policy`, `ticket_autonomy` and `script_reviewer` all write `decided_by_user_id = NULL` (VERIFIED in `policyDecide.ts:379-381` and `intentService.ts:2877-2893`).
- **Future auto approval (W08 builds it; fixed here so the shapes agree):**
  - `decided_via = 'policy'`, `policy_decision_state = 'authorized'`, `policy_authorization_key = 'ticket_ai_reply:graduated'`, `decided_by_user_id = NULL`.
  - W08 widens the guard function with `CREATE OR REPLACE` in its own migration. W06 refuses this shape.
- **Unexpired:** `COALESCE(release_by, expires_at) > clock_timestamp()`. This is the deadline the reaper applies to approved rows (VERIFIED in `jobs/intentExpiryReaper.ts:164-171`). `expires_at` alone is wrong, because the approval lease `release_by` may end after it.
- **Digest:** lowercase hex SHA-256 of the UTF-8 bytes of the exact `content` string that is inserted. In SQL it is `encode(sha256(convert_to(NEW.content, 'UTF8')), 'hex')`.
  - Postgres has a built-in `sha256()` (used in `2026-05-25-b-audit-log-checksum-chain.sql:49`). pgcrypto is absent (`2026-06-26-sso-verified-domains.sql:31`), so never call `digest()`.
  - The database does no normalisation. All canonicalisation happens in `composeAiReplyContent` (Task 2), before hashing and before inserting.
- **No change to the non-reply AI paths:**
  - The executor keeps forcing AI notes private for every path: `aiToolsTicketing.ts:1031-1039` routes an `ai_agent` principal to `addAiTriageNote`.
  - The `manage_tickets:comment` public-comment escalation (`aiGuardrails.ts:1269`, `:1351-1357`) is unchanged.
  - The private writers keep working with no edit: `addAiTriageNote` (`ticketService.ts:2959`), `humanWorkService.ts:663-675` and `completionRecord.ts:631-645`.
- **No locale keys** in this wave. Nothing renders.
- **Export, cascade and merge:** `ticket_comments` has no `org_id` and is in no registry (VERIFIED: absent from `CORE_TENANT_EXPORT_POLICY`, `CORE_ORG_CASCADE_DELETE_ORDER` and `orgMergeRegistry.ts`; `ticketOrgMoveLockOrder.ts:155` says so). The new column therefore needs no export classification. `action_intents.arguments` is already `excludedOpen` (`tenantExportPolicyRegistry.ts:76`), so the new argument keys need nothing.
- **No new table,** so no RLS policy and no `rls-coverage` allowlist change. Row policies govern tenancy, not visibility. Visibility is enforced by the CHECKs and the trigger.
- **Tests:**
  - Unit: `cd apps/api && npx vitest run <path>`. Never `pnpm --filter <pkg> test -- --run <path>`.
  - Shared: `cd packages/shared && npx vitest run <path>`.
  - Integration: `pnpm test-stack up`, then `cd apps/api && npx vitest run --config vitest.integration.config.ts <path>`, then `pnpm test-stack down`.
  - Red first.
  - Integration fixtures are seeded inside each `it`: `setup.ts` truncates between tests.
  - `getTestDb()` is for seeding only. "App role" means `withDbAccessContext({ scope: 'organization', … })`. "System context" means `withSystemDbAccessContext`.
- **Typecheck:** `cd apps/api && NODE_OPTIONS=--max-old-space-size=12288 npx tsc --noEmit -p tsconfig.json; echo "tsc exit $?"`. Read tsc's own exit code and never pipe it to `tail`.
- **No catch around a query:** the edit freeze is an app-layer refusal on the locked row (Task 7), so the trigger never fires on that path and no savepoint is needed.

## Review Focus

1. **A sent reply after an org move, a ticket merge or an org merge, then erasure of the intent's org.** Every foreign-key action fails here; see W00 change request 1. Pinned by Task 4 (lifecycle block).
2. **App digest ≠ SQL digest.** The risky inputs are NFC against NFD, CRLF, multi-byte text, a trailing space and lone surrogates. The two sides must hash the same bytes. Pinned by Task 2 (frozen vectors) and Task 4 (the SQL side over the same vectors).
3. **A machine-approved, pending, rejected, cancelled, completed or lease-expired intent is accepted.** The status check alone would also admit `ticket_autonomy` and `policy` decisions. Pinned by Task 4 with one assertion per reason string.
4. **A frozen UPDATE "passes" as an RLS zero-row no-op instead of being refused.** Pinned by Task 4: every refusal asserts the guard's `constraint_name` and reason, and a control updates `deleted_at` on the same row in the same context and gets exactly one row.
5. **The screen misses a sensitive request in a non-English language or an uncovered script, or splits a German compound.** Holding is the safe direction: a false positive costs one technician click, and a false negative sends an unattended answer about credentials. Pinned by Task 8 per category and language, plus "I reset my password and now the printer won't print" holds.

Also exercised: an AI reply does not stamp `first_response_at`, and a later human public comment does (Task 7). Editing a sent reply through the real router returns 409 `AI_REPLY_IMMUTABLE` and leaves the row and the request transaction intact (Task 7).

---

### Task 1: Shared reply contracts

**Files:**
- Create: `packages/shared/src/types/ticketReply.ts`
- Modify: `packages/shared/src/types/index.ts:931` (add `export * from './ticketReply';` after `./ticketTriage`)
- Test: `packages/shared/src/types/ticketReply.test.ts`

**Interfaces:**
- Consumes: `TicketReplyClass` and `TICKET_REPLY_CLASSES` from W01 (`packages/shared/src/types/ticketTriage.ts`, W00 C2).
- Produces:

```ts
export const TICKET_REPLY_INTENT_ACTION = 'ticket_ai_reply' as const;
export const TICKET_REPLY_HOLD_CODES = [
  'reply_requester_unverified', 'reply_sensitive_topic', 'reply_class_not_allowed',
  'reply_recipient_mismatch', 'reply_consecutive_limit', 'reply_daily_cap',
  'reply_loop_suspected', 'reply_multi_requester_ticket', 'reply_claim_unsupported',
  'reply_intent_invalid',
] as const;
export type TicketReplyHoldCode = (typeof TICKET_REPLY_HOLD_CODES)[number];
/** W00 C8 — immutable once minted (action_intents_block_content_update). */
export interface TicketReplyIntentArguments {
  ticketId: string;          // lowercase canonical uuid (the trigger compares it as text)
  replyClass: TicketReplyClass;
  recipientEmail: string;    // trimmed, lowercased; pinned for W07's send-time re-check
  contentDigest: string;     // 64 lowercase hex chars
  disclosureVersion: string; // 1..64 chars (W07 assumes a string; the partner wording's version id)
  templateVersion?: string;  // W08; 1..64 chars
  promptVersion: string;     // ai_agent_runs.prompt_version (text); 1..64 chars
}
/** The only decided_via values the W06 trigger accepts (human deciders). */
export const TICKET_REPLY_HUMAN_DECIDED_VIA = ['session_tap', 'webauthn_platform', 'mobile_hw_key'] as const;
/** W08 sets this on a graduated auto approval. W06 refuses it. */
export const TICKET_REPLY_GRADUATED_AUTHORIZATION_KEY = 'ticket_ai_reply:graduated' as const;
```

Location decision: C9 codes live here, beside the arguments type. W07 and W08 import them from `@breeze/shared`.

- [ ] **Step 1: Write the failing test**

```ts
import { TICKET_REPLY_INTENT_ACTION, TICKET_REPLY_HOLD_CODES, TICKET_REPLY_HUMAN_DECIDED_VIA } from './ticketReply';
it('pins the W00 C9 codes in order', () => {
  expect(TICKET_REPLY_HOLD_CODES).toEqual([
    'reply_requester_unverified', 'reply_sensitive_topic', 'reply_class_not_allowed', 'reply_recipient_mismatch',
    'reply_consecutive_limit', 'reply_daily_cap', 'reply_loop_suspected', 'reply_multi_requester_ticket',
    'reply_claim_unsupported', 'reply_intent_invalid']);
});
it('pins the carrier name and the human decider set the SQL guard repeats', () => {
  expect(TICKET_REPLY_INTENT_ACTION).toBe('ticket_ai_reply');
  expect(TICKET_REPLY_HUMAN_DECIDED_VIA).toEqual(['session_tap', 'webauthn_platform', 'mobile_hw_key']);
});
```

- [ ] **Step 2: Run** `cd packages/shared && npx vitest run src/types/ticketReply.test.ts`. Expected: FAIL, the module is not found.
- [ ] **Step 3: Implement** the module above, and add the barrel export.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add packages/shared/src/types/ticketReply.ts packages/shared/src/types/ticketReply.test.ts packages/shared/src/types/index.ts
git commit -m "feat(shared): ticket reply intent arguments and hold codes (W06)"
```

---

### Task 2: Reply content canonicalisation and digest

**Files:**
- Create: `apps/api/src/services/ticketReply/replyContent.ts`
- Test: `apps/api/src/services/ticketReply/replyContent.test.ts`

**Interfaces:**
- Produces:

```ts
export const AI_REPLY_BODY_MAX_CHARS = 4000;       // code points, after canonicalising
export const AI_REPLY_DISCLOSURE_MAX_CHARS = 300;
export class AiReplyContentError extends Error { readonly code = 'reply_intent_invalid' as const; }
/** The exact string that is hashed and inserted as ticket_comments.content. Positional, as W07 assumes. */
export function composeAiReplyContent(body: string, disclosureLine: string): string;
/** Throws AiReplyContentError unless `content` is a fixed point of the rules below (what createTicketReplyIntent accepts). */
export function assertCanonicalAiReplyContent(content: string): void;
export function computeReplyContentDigest(content: string): string; // sha256(utf8(content)) of the exact string, lowercase hex; never normalises
export const AI_REPLY_DIGEST_VECTORS: ReadonlyArray<{ body: string; disclosureLine: string; content: string; digest: string }>;
```

Canonical bytes, decided here. Each step applies to both parts unless it says otherwise:

1. Throw `AiReplyContentError` when either part fails `String.prototype.isWellFormed()` (lone surrogates) or contains U+0000. Postgres text cannot store NUL, and a lone surrogate would be replaced by U+FFFD on the wire, so the bytes would differ.
2. Replace `\r\n`, then any remaining `\r`, with `\n`.
3. Apply `.normalize('NFC')`.
4. Trim the body at both ends. The disclosure line is trimmed and must contain no `\n`.
5. Throw when the body is empty, when the disclosure line is empty, or when either exceeds its maximum (counted with `Array.from(...).length`).
6. Content is `${body}\n\n${disclosureLine}`.

The disclosure line is part of the hashed text (spec §4.4). W07 supplies the partner's wording and records `disclosureVersion`.

The vectors were computed with Node's `createHash('sha256')` while writing this plan. Task 4 replays them through Postgres.

```ts
export const AI_REPLY_DIGEST_VECTORS = [
  {
    body: 'We restarted the print spooler on PRN-01. Is it printing now?',
    disclosureLine: "This reply was written by Acme IT's AI assistant. Reply to reach our team.",
    content: "We restarted the print spooler on PRN-01. Is it printing now?\n\nThis reply was written by Acme IT's AI assistant. Reply to reach our team.",
    digest: 'a3943dab6b1f391c4399f871de13f8e151926bb1c8e85e0c58fc80420bb3142c',
  },
  {
    body: '  Cafe\u0301 ✓ — straße 東京\r\n',                       // NFD é, CRLF, padding
    disclosureLine: 'AI-Assistent von Acme IT. Antworten Sie, um unser Team zu erreichen.',
    content: 'Café ✓ — straße 東京\n\nAI-Assistent von Acme IT. Antworten Sie, um unser Team zu erreichen.', // NFC é
    digest: '622e1e450fba1d38b0df083c29bd69f55b3ce210249a7d625836dfcdbe597dd3',
  },
] as const;
```

- [ ] **Step 1: Write the failing tests**

```ts
it.each(AI_REPLY_DIGEST_VECTORS)('composes and digests a frozen vector', (v) => {
  const content = composeAiReplyContent(v.body, v.disclosureLine);
  expect(content).toBe(v.content);
  expect(computeReplyContentDigest(content)).toBe(v.digest);
  expect(() => assertCanonicalAiReplyContent(content)).not.toThrow();
});
it.each([
  ['NFD', 'Café\n\nx'], ['CRLF', 'a\r\n\r\nx'], ['padded body', ' a\n\nx'], ['no disclosure paragraph', 'a'],
])('assertCanonicalAiReplyContent refuses %s', (_n, c) => {
  expect(() => assertCanonicalAiReplyContent(c)).toThrowError(expect.objectContaining({ code: 'reply_intent_invalid' }));
});
it('NFD and NFC inputs converge, but hashing the raw NFD text would not', () => {
  const nfd = 'Cafe\u0301 ✓ — straße 東京\n\nAI-Assistent von Acme IT. Antworten Sie, um unser Team zu erreichen.';
  expect(computeReplyContentDigest(nfd)).not.toBe(AI_REPLY_DIGEST_VECTORS[1].digest);
});
it.each([
  ['lone surrogate', { body: 'a\uD800b', disclosureLine: 'x' }],
  ['NUL', { body: 'a\u0000b', disclosureLine: 'x' }],
  ['empty body', { body: ' \n ', disclosureLine: 'x' }],
  ['multi-line disclosure', { body: 'a', disclosureLine: 'x\ny' }],
  ['body over 4000 code points', { body: '😀'.repeat(4001), disclosureLine: 'x' }],
])('refuses %s with reply_intent_invalid', (_n, input) => {
  expect(() => composeAiReplyContent(input.body, input.disclosureLine)).toThrowError(expect.objectContaining({ code: 'reply_intent_invalid' }));
});
it('4000 emoji (8000 UTF-16 units) is still within the code-point cap', () => {
  expect(() => composeAiReplyContent('😀'.repeat(4000), 'x')).not.toThrow();
});
```

- [ ] **Step 2: Run** `cd apps/api && npx vitest run src/services/ticketReply/replyContent.test.ts`. Expected: FAIL, the module is not found.
- [ ] **Step 3: Implement.** Digest: `createHash('sha256').update(content, 'utf8').digest('hex')`. Do not reuse `computeArgumentDigest`: that one hashes canonical JSON, and this one hashes the comment text.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add apps/api/src/services/ticketReply/replyContent.ts apps/api/src/services/ticketReply/replyContent.test.ts
git commit -m "feat(tickets): canonical AI reply content and digest with frozen vectors (W06)"
```

---

### Task 3: Migration, Drizzle column and the tests that pin the old constraint

**Files:**
- Create: `apps/api/migrations/2027-02-05-130000-ticket-reply-intent.sql`
- Modify: `apps/api/src/db/schema/portal.ts:523` (add `replyIntentId` after `mergedFromTicketId`)
- Modify: `apps/api/src/services/aiAgents/ticketAutonomousNote.contract.test.ts:204-215` (the migration assertion)
- Modify: `apps/api/src/__tests__/integration/aiAgentTicketTriage.integration.test.ts:826` (the constraint name)
- Test: `apps/api/src/db/schema/ticketReplyIntentMigration.test.ts` (static)

**Interfaces:**
- Produces in Drizzle: `replyIntentId: uuid('reply_intent_id')`, with **no** `.references()`. The column comment says: a bare uuid, existence checked by `ticket_comments_ai_reply_guard` at insert; no FK, for the erasure and merge reasons (Review Focus 1); same precedent as `action_intents.tool_source_tool_id` (`actionIntents.ts:305-319`). A Drizzle FK would be impossible anyway: `actionIntents.ts:32` imports `portal.ts`, so the reverse import would be circular. The partial unique index stays SQL-only, as `ticket_comments_one_ai_note_per_run_uq` does (`portal.ts:484-489`).

Migration content, in this order:

```sql
-- header: what and why (no FK, two CHECKs, trigger, no DML ⇒ no scope election)
ALTER TABLE ticket_comments ADD COLUMN IF NOT EXISTS reply_intent_id uuid;

CREATE UNIQUE INDEX IF NOT EXISTS ticket_comments_reply_intent_uq
  ON ticket_comments (reply_intent_id) WHERE reply_intent_id IS NOT NULL;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ticket_comments_agent_public_needs_reply_intent_chk'
                  AND conrelid = 'public.ticket_comments'::regclass) THEN
    ALTER TABLE ticket_comments ADD CONSTRAINT ticket_comments_agent_public_needs_reply_intent_chk
      CHECK (origin_principal_kind <> 'ai_agent' OR is_public = false OR reply_intent_id IS NOT NULL);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ticket_comments_reply_intent_shape_chk'
                  AND conrelid = 'public.ticket_comments'::regclass) THEN
    ALTER TABLE ticket_comments ADD CONSTRAINT ticket_comments_reply_intent_shape_chk
      CHECK (reply_intent_id IS NULL OR (origin_principal_kind = 'ai_agent' AND is_public = true));
  END IF;
END $$;
-- Narrowed, not dropped: the new CHECK exists before the old one goes, in the same transaction.
ALTER TABLE ticket_comments DROP CONSTRAINT IF EXISTS ticket_comments_agent_note_private_chk;

CREATE OR REPLACE FUNCTION public.ticket_comments_ai_reply_guard_fn() RETURNS trigger
LANGUAGE plpgsql AS $$ ... $$;   -- body below; SECURITY INVOKER (default)

DROP TRIGGER IF EXISTS ticket_comments_ai_reply_guard ON ticket_comments;
CREATE TRIGGER ticket_comments_ai_reply_guard
  BEFORE INSERT OR UPDATE ON ticket_comments
  FOR EACH ROW EXECUTE FUNCTION public.ticket_comments_ai_reply_guard_fn();
```

Both CHECKs validate against existing rows (no `NOT VALID`). Every shipped AI row is private, as the old constraint guaranteed, and every row's `reply_intent_id` is null.

Guard function body. Every refusal is `RAISE EXCEPTION 'ticket_comments_ai_reply_guard: <reason>' USING ERRCODE = '23514', CONSTRAINT = 'ticket_comments_ai_reply_guard'`. Reasons are exactly the backticked tokens below.

- **UPDATE arm**, which never re-validates the intent:
  - If `OLD.reply_intent_id IS NOT NULL`, any change to `content`, `is_public`, `reply_intent_id` or `origin_principal_kind` raises `frozen`.
  - If the old row was not AI-public and the new row is (`NEW.origin_principal_kind = 'ai_agent' AND NEW.is_public`), raise `publish_on_update`. Publishing is INSERT-only.
  - Otherwise `RETURN NEW`. This lets ticket-merge repoint `ticket_id` (`ticketMerge/repoint.ts:95-100`), the run detaches null `agent_run_id` (`ticketService.ts:4441-4446`, `ticketMerge/movers.ts:88-90`, `deviceOrgMove/moveDeviceOrgInTransaction.ts:832-835`, and `breeze_cascade_device_org_id()`), and soft delete set `deleted_at`. All four write these rows after the intent has completed.
- **INSERT arm:**
  - Return `NEW` unless `NEW.reply_intent_id IS NOT NULL AND NEW.origin_principal_kind = 'ai_agent' AND NEW.is_public`. The two CHECKs decide every other shape, because BEFORE triggers run before CHECKs.
  - Read `t.org_id` from `public.tickets` and the intent from `public.action_intents` by id, with no row lock. Single use rests on the unique index. The release worker has already CAS-claimed the intent to `executing`. The lease check closes the reaper race. A lock here would add `action_intents` to the ticket lock order (`ticketRowLock.ts`).
  - Then check, in this order:
    - `intent_not_found` (also what an org-scoped caller sees for another org's intent under RLS)
    - `intent_not_reply`: `action_name <> 'ticket_ai_reply'`, `source <> 'ai_agent'`, `origin_principal_kind <> 'ai_agent'`, or `scope_kind IS DISTINCT FROM 'ticket'`
    - `intent_wrong_org`: `t.org_id IS NULL OR i.org_id <> t.org_id`
    - `intent_wrong_ticket`: `i.scope_ticket_id IS DISTINCT FROM NEW.ticket_id` or `i.arguments->>'ticketId' IS DISTINCT FROM NEW.ticket_id::text`
    - `intent_wrong_run`: `i.requesting_agent_run_id IS DISTINCT FROM NEW.agent_run_id` or `i.origin_principal_id IS DISTINCT FROM NEW.origin_principal_id::text`
    - `intent_not_approved`: status not in `('approved','executing')`, or `decided_by_user_id IS NULL`, or `decided_via` not in the three human values
    - `intent_expired`: `COALESCE(i.release_by, i.expires_at) <= clock_timestamp()`
    - `intent_used`: `EXISTS (SELECT 1 FROM public.ticket_comments c WHERE c.reply_intent_id = NEW.reply_intent_id)`. The unique index is the race-proof backstop and raises 23505.
    - `digest_mismatch`: `i.arguments->>'contentDigest' IS DISTINCT FROM encode(sha256(convert_to(NEW.content, 'UTF8')), 'hex')`
  - `RETURN NEW`.

- [ ] **Step 1: Write the failing tests**

`ticketReplyIntentMigration.test.ts` reads the file and strips `--` comment lines, as `ticketAutonomousNote.contract.test.ts:204-215` does. Then:

```ts
const MIG = '2027-02-05-130000-ticket-reply-intent.sql';
it('adds the narrowed CHECK and the reverse shape CHECK, then drops the old one, validating rows', () => {
  expect(stmts).toMatch(/ticket_comments_agent_public_needs_reply_intent_chk[\s\S]*origin_principal_kind\s*<>\s*'ai_agent'\s*OR\s*is_public\s*=\s*false\s*OR\s*reply_intent_id\s+IS\s+NOT\s+NULL/);
  expect(stmts).toMatch(/ticket_comments_reply_intent_shape_chk[\s\S]*reply_intent_id\s+IS\s+NULL\s+OR\s*\(origin_principal_kind\s*=\s*'ai_agent'\s+AND\s+is_public\s*=\s*true\)/);
  expect(stmts.indexOf('ADD CONSTRAINT ticket_comments_agent_public_needs_reply_intent_chk'))
    .toBeLessThan(stmts.indexOf('DROP CONSTRAINT IF EXISTS ticket_comments_agent_note_private_chk'));
  expect(stmts).not.toMatch(/NOT\s+VALID/i);
});
it('reply_intent_id carries no foreign key (erasure/merge contract)', () => {
  expect(stmts).not.toMatch(/reply_intent_id[^;]*REFERENCES/i);
});
it('hashes with built-in sha256 over convert_to UTF8, never pgcrypto digest()', () => {
  expect(stmts).toContain("encode(sha256(convert_to(NEW.content, 'UTF8')), 'hex')");
  expect(stmts).not.toMatch(/\bdigest\s*\(/);
});
it('accepts only human deciders and the reaper deadline', () => {
  expect(stmts).toMatch(/decided_via\s+IN\s*\('session_tap',\s*'webauthn_platform',\s*'mobile_hw_key'\)/);
  expect(stmts).toContain('COALESCE(i.release_by, i.expires_at) <= clock_timestamp()');
});
it('is idempotent and writes no rows', () => {
  expect(stmts).toMatch(/ADD COLUMN IF NOT EXISTS reply_intent_id/);
  expect(stmts).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS ticket_comments_reply_intent_uq/);
  expect(stmts).toMatch(/DROP TRIGGER IF EXISTS ticket_comments_ai_reply_guard/);
  expect(stmts).not.toMatch(/^\s*(INSERT|UPDATE|DELETE)\b/im);
  expect(stmts).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/im);
});
```

In `ticketAutonomousNote.contract.test.ts`, keep the shipped-file assertions: the file still exists and is history. Add an assertion that `MIG` drops `ticket_comments_agent_note_private_chk` and adds `ticket_comments_agent_public_needs_reply_intent_chk`. Rename the `it` to "the AI-public backstop is narrowed, not dropped".

In `aiAgentTicketTriage.integration.test.ts:826`, expect `'ticket_comments_agent_public_needs_reply_intent_chk'`. The forged row has no `reply_intent_id`, so the trigger returns early and the CHECK rejects it with 23514.

- [ ] **Step 2: Run** `cd apps/api && npx vitest run src/db/schema/ticketReplyIntentMigration.test.ts src/services/aiAgents/ticketAutonomousNote.contract.test.ts`. Expected: FAIL, the migration file is not found.
- [ ] **Step 3: Implement** the migration and the Drizzle column.
- [ ] **Step 4: Run** the same command, then:
  - `cd apps/api && npx vitest run src/db/autoMigrate.test.ts src/db/migrationRlsScope.test.ts src/db/migrationPartnerExportLocks.test.ts`
  - With the test stack up and `DATABASE_URL` pointed at it: `pnpm db:migrate && pnpm db:migrate && pnpm db:check-drift`. Running migrate twice proves idempotence.

  Expected: PASS and no drift.
- [ ] **Step 5: Commit**

```bash
git add apps/api/migrations/2027-02-05-130000-ticket-reply-intent.sql apps/api/src/db/schema/portal.ts apps/api/src/db/schema/ticketReplyIntentMigration.test.ts apps/api/src/services/aiAgents/ticketAutonomousNote.contract.test.ts apps/api/src/__tests__/integration/aiAgentTicketTriage.integration.test.ts
git commit -m "feat(tickets): narrow the AI-public backstop to approved reply intents (W06)"
```

---

### Task 4: Backstop integration suite on real Postgres

**Files:**
- Create: `apps/api/src/__tests__/integration/aiReplyIntentFixtures.ts`
- Create: `apps/api/src/__tests__/integration/ticketAiReplyBackstop.integration.test.ts`

**Interfaces:**
- Consumes:
  - `createPartner`, `createOrganization`, `createUser` (`db-utils.ts:130-219`);
  - `orgContext` (`agentRunLineageFixtures.ts:35`);
  - `AI_REPLY_DIGEST_VECTORS` and `computeReplyContentDigest` (Task 2);
  - `TICKET_REPLY_INTENT_ACTION` (Task 1);
  - `moveTicketOrg` (`ticketService.ts:4066`), `mergeTickets` (`ticketMerge/execute.ts:136`), `executeOrgMerge` (`orgMerge.ts:1362`) and `cascadeDeleteOrg` (`tenantCascade.ts:2056`).
- Produces these fixtures, all seeded with `getTestDb()`:

```ts
export async function seedReplyWorld(): Promise<{
  partner: { id: string }; org: { id: string }; otherOrg: { id: string };
  approver: { id: string }; agent: { id: string; name: string };
  ticket: { id: string }; ticketB: { id: string }; otherOrgTicket: { id: string };
  newRun(ticketId: string): Promise<{ id: string }>; // ai_agent_runs: helpdesk agent, trigger_kind 'ticket', ticket_id set, status 'running'
}>;
export async function insertReplyIntent(w: World, o: {
  ticketId: string; runId: string; content: string;
  status?: ActionIntentStatus; decidedVia?: string | null; decidedByUserId?: string | null;
  releaseBy?: Date | null; expiresAt?: Date; actionName?: string; orgId?: string; contentDigest?: string;
}): Promise<string>;
export function aiReplyRow(w: World, o: { ticketId: string; runId: string; intentId: string | null; content: string; isPublic?: boolean }):
  typeof ticketComments.$inferInsert; // origin 'ai_agent', author_type 'ai_agent', user_id null, origin_principal_id = agent.id, agent_run_id = runId
export async function expectGuard(p: Promise<unknown>, reason: string): Promise<void>;   // cause.code '23514', cause.constraint_name 'ticket_comments_ai_reply_guard', message contains `: ${reason}`
export async function expectCheck(p: Promise<unknown>, constraint: string): Promise<void>; // cause.code '23514', cause.constraint_name === constraint
```

`insertReplyIntent` defaults:
- status `'approved'`, `decidedVia 'webauthn_platform'`, `decidedAssuranceLevel 3`, `decidedByUserId = approver.id`, `decidedAt = now`. Set via and level together. Before writing the fixture, check the `action_intents` CHECKs for any constraint that pairs them (`rg -n "decided_via" apps/api/migrations`);
- `releaseBy = now + 10 min`, `expiresAt = now + 24 h`;
- `scopeKind 'ticket'`, `scopeTicketId = ticketId`, `source/originPrincipalKind 'ai_agent'`, `originPrincipalId = agent.id`, `requestingAgentRunId = runId`, `riskTier 3`, `approvalScope 'supervised'`;
- `arguments = { ticketId, replyClass: 'info_request', recipientEmail: 'req@example.test', contentDigest: o.contentDigest ?? computeReplyContentDigest(o.content), disclosureVersion: '1', promptVersion: 'test-1' }`.

The shape follows `insertAgentIntent` (`agentRunLineageFixtures.ts:185-215`). Each test seeds its own world, run and intent. The intent is bound to one run, and `intent_wrong_run` is checked before `intent_used`, so any second insert on the same intent must use the **same** run. A BEFORE trigger fires before any index, so the sequential case still reaches `intent_used`.

Contexts: `asApp = (orgId, fn) => withDbAccessContext(orgContext(orgId, partnerId), fn)` and `asSystem = (_orgId, fn) => withSystemDbAccessContext(fn)`, with `const CONTEXTS = [['app role', asApp], ['system context', asSystem]] as const`. Every `describe.each(CONTEXTS)` block runs under both. Cases that name one context run only there.

- [ ] **Step 1: Write the failing tests**

```ts
describe.each(CONTEXTS)('AI reply backstop (%s)', (_label, run) => {
  it.each(AI_REPLY_DIGEST_VECTORS)('a valid approved intent publishes; Postgres hashes the stored bytes to the frozen digest', async (v) => {
    const w = await seedReplyWorld(); const r = await w.newRun(w.ticket.id);
    const intentId = await insertReplyIntent(w, { ticketId: w.ticket.id, runId: r.id, content: v.content });
    const [row] = await run(w.org.id, () => db.insert(ticketComments).values(aiReplyRow(w, { ticketId: w.ticket.id, runId: r.id, intentId, content: v.content })).returning());
    expect(row.replyIntentId).toBe(intentId);
    const [{ d }] = await getTestDb().execute(sql`SELECT encode(sha256(convert_to(content,'UTF8')),'hex') AS d FROM ticket_comments WHERE id = ${row.id}`);
    expect(d).toBe(v.digest);
  });
  it('no intent: the CHECK rejects an AI public row', async () => {
    /* intentId null, isPublic true */
    await expectCheck(insert, 'ticket_comments_agent_public_needs_reply_intent_chk');
  });
  it('a reference on a private or non-AI row: the shape CHECK rejects it', async () => {
    /* (a) ai_agent + isPublic false + intentId; (b) origin 'user' + userId + isPublic true + intentId */
    await expectCheck(insertA, 'ticket_comments_reply_intent_shape_chk');
    await expectCheck(insertB, 'ticket_comments_reply_intent_shape_chk');
  });
  it.each([
    ['intent_not_found', { intentId: randomUUID() }],
    ['intent_not_reply', { actionName: 'manage_tickets' }],
    ['intent_wrong_ticket', { intentFor: 'ticketB' }],          // same org: intent scoped to ticketB, comment on ticket
    ['intent_wrong_run', { commentRun: 'other' }],              // comment's agent_run_id ≠ requesting_agent_run_id
    ['intent_not_approved', { status: 'pending_approval', decidedVia: null, decidedByUserId: null, releaseBy: null }],
    ['intent_not_approved', { status: 'rejected' }],
    ['intent_not_approved', { status: 'cancelled' }],
    ['intent_not_approved', { status: 'completed' }],
    ['intent_not_approved', { decidedVia: 'policy', decidedByUserId: null }],          // machine approval (W08 shape)
    ['intent_not_approved', { decidedVia: 'ticket_autonomy', decidedByUserId: null }],
    ['intent_expired', { releaseBy: new Date(Date.now() - 1_000) }],
    ['intent_expired', { releaseBy: null, expiresAt: new Date(Date.now() - 1_000) }],
    ['digest_mismatch', { contentDigest: AI_REPLY_DIGEST_VECTORS[0].digest }],          // inserted text is vector 1
    ['digest_mismatch', { insertedContent: 'Cafe\u0301 ✓ — straße 東京\n\nAI-Assistent von Acme IT. Antworten Sie, um unser Team zu erreichen.' }], // NFD bytes
  ])('refuses %s', async (reason, o) => { /* build per o, then */ await expectGuard(insert, reason); });

  it('a second comment on one intent is refused (intent_used); the first stays', async () => {
    /* publish with run r, then insert the identical row again with the same run r */
    await expectGuard(second, 'intent_used');
    expect(await countWhere(sql`reply_intent_id = ${intentId}`)).toBe(1);
  });
});

it('the trigger checks the org itself, not only RLS (system context)', async () => {
  // Intent in otherOrg scoped to otherOrgTicket; comment on org's ticket.
  await expectGuard(asSystemInsert, 'intent_wrong_org'); // org is checked before ticket
  // As the app role in org, the same intent is invisible: intent_not_found.
  await expectGuard(asAppInsert, 'intent_not_found');
  // The app role in org cannot place a comment on otherOrg's ticket at all (RLS 42501).
});

it('two concurrent inserts on one intent (same run, separate transactions): exactly one row lands', async () => {
  const results = await Promise.allSettled([asSystem(null, () => insert(r)), asSystem(null, () => insert(r))]);
  expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  const loser = results.find((x) => x.status === 'rejected') as PromiseRejectedResult;
  expect(['23505', '23514']).toContain(loser.reason?.cause?.code); // either unique index, or intent_used if the winner committed first
  expect(await countWhere(sql`reply_intent_id = ${intentId}`)).toBe(1);
});
it('ticket_comments_reply_intent_uq is a unique partial index on reply_intent_id', async () => {
  const [ix] = await getTestDb().execute(sql`SELECT indexdef FROM pg_indexes WHERE indexname = 'ticket_comments_reply_intent_uq'`);
  expect(ix.indexdef).toMatch(/CREATE UNIQUE INDEX .* \(reply_intent_id\) WHERE \(reply_intent_id IS NOT NULL\)/);
});

describe.each(CONTEXTS)('a sent AI reply is frozen (%s)', (_l, run) => {
  it.each([
    ['content', { content: 'edited' }], ['is_public', { isPublic: false }],
    ['reply_intent_id', { replyIntentId: randomUUID() }], ['origin_principal_kind', { originPrincipalKind: 'user' }],
  ])('UPDATE of %s raises frozen', async (_c, patch) => {
    await expectGuard(run(w.org.id, () => db.update(ticketComments).set(patch).where(eq(ticketComments.id, sent.id))), 'frozen');
  });
  it('control: deleted_at, agent_run_id → NULL and ticket_id (merge repoint) each update exactly one row', async () => {
    expect((await run(w.org.id, () => db.update(ticketComments).set({ deletedAt: new Date() }).where(eq(ticketComments.id, sent.id)).returning())).length).toBe(1);
    // same for { agentRunId: null } and { ticketId: w.ticketB.id }
  });
});

describe.each(CONTEXTS)('existing comments are unaffected (%s)', (_l, run) => {
  it('a private AI note (addAiTriageNote) still inserts and edits', async () => { /* addAiTriageNote(...) inside run; then UPDATE content → 1 row */ });
  it('a private AI note cannot be made public, with or without a reference', async () => {
    await expectGuard(updateToPublicWithIntent, 'publish_on_update');
    await expectGuard(updateToPublicNoIntent, 'publish_on_update');
  });
  it('a technician public comment inserts, edits and soft-deletes as before', async () => { /* 1 row each */ });
  it('the existing operator-task note writers still insert private ai_agent rows', async () => { /* same row shape as humanWorkService.ts:663-675 */ });
});

// Every lifecycle case publishes, then sets the intent to 'completed' (the state after a real release).
// Ticket merge refuses a source ticket with a pending, approved or executing intent
// (ticketMerge/eligibility.ts:98,125). The later UPDATEs also prove the guard never re-validates the intent.
describe('lifecycle: the reply survives every move, merge and erasure (system context)', () => {
  const sentRow = (id: string) => getTestDb().select().from(ticketComments).where(eq(ticketComments.id, id)).then((r) => r[0]);
  const intentRow = (id: string) => getTestDb().select({ id: actionIntents.id }).from(actionIntents).where(eq(actionIntents.id, id)).then((r) => r[0]);
  it('moveTicketOrg carries the reply to the target org with reply_intent_id unchanged', async () => {
    await moveTicketOrg(w.ticket.id, w.otherOrg.id, techActor);
    const after = await sentRow(sent.id);
    expect(after).toMatchObject({ ticketId: w.ticket.id, replyIntentId: intentId, agentRunId: null, content, isPublic: true });
  });
  it('mergeTickets repoints the reply onto the survivor ticket', async () => {
    await mergeTickets(/* src = w.ticket, dst = w.ticketB, as in portalTicketMerge.integration.test.ts */);
    expect(await sentRow(sent.id)).toMatchObject({ ticketId: w.ticketB.id, replyIntentId: intentId, content, mergedFromTicketId: w.ticket.id });
  });
  it('erasing the intent org after a ticket move leaves the reply on the moved ticket', async () => {
    await moveTicketOrg(w.ticket.id, w.otherOrg.id, techActor);
    await expect(cascadeDeleteOrg(w.org.id, w.approver.id)).resolves.toBeDefined();
    expect(await intentRow(intentId)).toBeUndefined();
    expect(await sentRow(sent.id)).toMatchObject({ replyIntentId: intentId, content });
  });
  it('erasing the loser shell after an org merge leaves the reply in the survivor', async () => {
    await executeOrgMerge({ loserOrgId: w.org.id, survivorOrgId: w.otherOrg.id, partnerId: w.partner.id, performedBy: w.approver.id });
    await expect(cascadeDeleteOrg(w.org.id, w.approver.id)).resolves.toBeDefined();
    expect(await intentRow(intentId)).toBeUndefined();
    const [t] = await getTestDb().select({ orgId: tickets.orgId }).from(tickets).where(eq(tickets.id, w.ticket.id));
    expect(t.orgId).toBe(w.otherOrg.id);
    expect(await sentRow(sent.id)).toMatchObject({ replyIntentId: intentId, content });
  });
  it('erasing the ticket org removes its replies with the ticket', async () => {
    await cascadeDeleteOrg(w.org.id, w.approver.id);
    expect(await sentRow(sent.id)).toBeUndefined();
  });
});
```

Copy the move and merge setup from `ticket-move-org.integration.test.ts`, `portalTicketMerge.integration.test.ts` and `orgMerge.integration.test.ts:792`. The test pins that an org merge succeeds with a ticket-scoped reply intent on the losing side, through the `scope_ticket_id` tombstone (`ticketMerge/movers.ts:59` is the ticket-merge twin). If it fails, file an issue and keep the case red-skipped with the issue number.

- [ ] **Step 2: Run red.** Run `pnpm test-stack up && cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/ticketAiReplyBackstop.integration.test.ts` against a database where only the Task 3 column and CHECKs exist. Do that by applying the migration with the trigger statements removed, in a scratch copy that is never committed. Expected: FAIL on every `expectGuard` case, because nothing raises. The control and CHECK cases pass. This proves each guard assertion discriminates. Then reset the stack (`pnpm test-stack down && pnpm test-stack up`) so the real migration applies.
- [ ] **Step 3: Implement** the fixtures only. The guard itself is Task 3's file.
- [ ] **Step 4: Run** the suite plus `src/__tests__/integration/aiAgentTicketTriage.integration.test.ts src/__tests__/integration/ticket-comments-rls.integration.test.ts src/__tests__/integration/ticket-comment-edit-rls.integration.test.ts src/__tests__/integration/ticket-move-org.integration.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add apps/api/src/__tests__/integration/aiReplyIntentFixtures.ts apps/api/src/__tests__/integration/ticketAiReplyBackstop.integration.test.ts
git commit -m "test(tickets): AI reply backstop on real Postgres as breeze_app and in system context (W06)"
```

---

### Task 5: Register the `ticket_ai_reply` carrier (inert handler)

**Files:**
- Create: `apps/api/src/services/aiToolsTicketReply.ts`
- Create: `apps/api/src/services/aiToolsTicketReply.registration.test.ts`
- Modify: `apps/api/src/services/aiTools.ts:177,578` (import, and `registerTicketReplyTools(aiTools)` after `registerWispTools`)
- Modify: `apps/api/src/services/aiToolExposure.ts:22-30` (`HUMAN_ONLY_TOOLS` entry) and `:185-187` (`AGENT_COORDINATOR_CARRIER_TOOLS`)
- Modify: `apps/api/src/services/aiGuardrails.ts`:
  - `:1163-1172`: `TIER3_SUPERVISED_TOOLS`, add `'ticket_ai_reply'`;
  - `:2018` area: `TOOL_PERMISSIONS`, `ticket_ai_reply: { resource: 'tickets', action: 'write' }`;
  - `:4654-4663`: the approval headline `case 'ticket_ai_reply'`.
- Modify: `apps/api/src/services/aiToolSchemas.ts:545-560` (`ticketReplyIntentSchema`, and the `toolInputSchemas` entry)
- Modify: `apps/api/src/services/actionIntents/intentRowTarget.ts:205` and `apps/api/src/services/actionIntents/intentTargetOrg.ts:153` (classification strings)
- Modify: `apps/api/src/services/aiAgents/agentToolCatalog.ts:551` (`ticket_ai_reply: 'tickets'`), then update `services/aiAgents/__snapshots__/agentToolCatalog.contract.test.ts.snap`

This list is every non-test, non-`wisp/` reference to `wisp_specialist_request` (VERIFIED by `rg -n "wisp_specialist_request|WISP_SPECIALIST_REQUEST_TOOL" -g '!*.test.ts'`). `services/wisp/dispatchEvidence.ts:57` keys only Wisp dispatches, so it needs no entry.

**Interfaces:**
- Produces:
  - `export function registerTicketReplyTools(aiTools: Map<string, AiTool>): void`, which registers `ticket_ai_reply` at tier 3, `domain: 'tickets'`, `deviceArgs: []`, with the schema below.
  - The W06 handler returns `JSON.stringify({ error: 'reply_intent_invalid: the AI reply lane is not enabled in this release' })` and never writes. W07 replaces the body.
  - `ticketReplyIntentSchema = z.strictObject({ ticketId: uuid, replyClass: z.enum(TICKET_REPLY_CLASSES), recipientEmail: z.string().trim().toLowerCase().email().max(320), contentDigest: z.string().regex(/^[0-9a-f]{64}$/), disclosureVersion: z.string().min(1).max(64), templateVersion: z.string().min(1).max(64).optional(), promptVersion: z.string().min(1).max(64) })`.
  - Headline: `Send an AI reply (${replyClass}) to ${recipientEmail}`.
  - `HUMAN_ONLY_TOOLS` reason: `'Reply-authorisation carrier minted only by createTicketReplyIntent under the reply run; releasing it posts one customer-visible comment the database binds to this approval, so it is never declared to chat, Helper or agents (AI-run helpdesk spec §4.4).'`
  - The intentRowTarget / intentTargetOrg strings: `'filed by createTicketReplyIntent in the ticket\'s org; the ticket_comments guard refuses any other org'`.

The handler is inert in W06 on purpose. Even if an intent were forged and approved, its release fails instead of posting.

**Sign-off given (Todd, 2026-11-24; W00 "Decided" (a)).** The header of `aiToolExposure.ts` says `HUMAN_ONLY_TOOLS` entries are added only with Todd's sign-off. This task adds one entry there and one to `AGENT_COORDINATOR_CARRIER_TOOLS`, and Todd signed off on 2026-11-24. The entry's comment and the PR body cite that sign-off, as the Wisp W07 entry cites "the sign-off for this entry".

**Tier, decided:** Tier 3, `supervised`. This is the tier the guardrails already give a customer-visible AI-composed comment (`aiGuardrails.ts:1263-1269`), and the tier of every `HUMAN_ONLY_TOOLS` carrier. One consequence: `createActionIntent` maps Tier 3 to risk `high`, and the default assurance floor for `high` is level 3 (`intentService.ts:2319-2320`, `packages/shared/src/utils/assuranceLevel.ts:8-13`). The generic decide path therefore needs a passkey or a mobile hardware key, not a session tap. The tier stays 3 (W00 C8). W07's review send does not lower it. It decides the viewer's row through a dedicated ticket route, under the same `tickets:write` permission as "Send as me".
- By default that is one click: `decideApprovalRequest` with `preverifiedAssurance`, recording `decided_via = 'session_tap'` with the technician as decider.
- Where the partner's explicit policy enforces a step-up for `high`, the route passes no `preverifiedAssurance` and takes the same proof the inbox does (decided by Todd 2026-11-24, W00 C8). It then records `webauthn_platform` or `mobile_hw_key` at the proven level.
- This wave's trigger accepts all three human values. The approvals inbox and mobile keep the full ladder.

- [ ] **Step 1: Write the failing test**, mirroring `aiToolsWisp.registration.test.ts:40-80`:

```ts
it('is a human-only, supervised Tier-3 carrier, never declared, mapped to tickets:write', () => {
  expect(aiTools.get('ticket_ai_reply')?.tier).toBe(3);
  expect(HUMAN_ONLY_TOOLS.has('ticket_ai_reply')).toBe(true);
  expect(AGENT_COORDINATOR_CARRIER_TOOLS.has('ticket_ai_reply')).toBe(true);
  expect(AGENT_HUMAN_ONLY_TOOLS.has('ticket_ai_reply')).toBe(false);
  expect(TIER3_SUPERVISED_TOOLS.has('ticket_ai_reply')).toBe(true);
  expect(TOOL_TIERS['ticket_ai_reply' as keyof typeof TOOL_TIERS]).toBeUndefined();
  expect(SDK_SRC).not.toContain("tool('ticket_ai_reply'");
  expect(TOOL_PERMISSIONS.ticket_ai_reply).toEqual({ resource: 'tickets', action: 'write' });
  expect(TOOL_CAPABILITY.ticket_ai_reply).toBe('tickets');
  expect(toolInputSchemas.ticket_ai_reply).toBeDefined();
});
it('a ticket run may raise it (propose, never act), in shadow and in act mode', () => {
  for (const mode of ['shadow', 'act'] as const)
    expect(checkAgentGuardrails('ticket_ai_reply', {}, { ...agentPolicy, mode }).disposition).toBe('propose');
});
it('never bypasses kill, off or disabled', () => { /* deny ×3, as aiToolsWisp.registration.test.ts */ });
it('the schema refuses extra keys, bad digests and upper-case hex', () => {
  expect(ticketReplyIntentSchema.safeParse({ ...valid, content: 'x' }).success).toBe(false);
  expect(ticketReplyIntentSchema.safeParse({ ...valid, contentDigest: 'A'.repeat(64) }).success).toBe(false);
});
it('the W06 release handler refuses and writes nothing', async () => {
  const out = JSON.parse(await aiTools.get('ticket_ai_reply')!.handler(validArgs, auth));
  expect(out.error).toMatch(/^reply_intent_invalid:/);
  expect(h.dbInsert).not.toHaveBeenCalled();
});
it('is not policy-decidable (W08 adds its own graduated path)', () => {
  expect(POLICY_DECIDABLE_TIER3.some((e) => e.toolName === 'ticket_ai_reply')).toBe(false);
});
```

`agentPolicy` is the device-less policy from `aiToolsWisp.registration.test.ts:34-38`. The test pins that act mode yields `propose` for a carrier, which is not in the act manifest (`aiGuardrails.ts:4030-4060`). If act returns `act`, add the carrier to the act-mode exclusion. Never weaken the test. Stub `BREEZE_AI_AGENTS_ENABLED=true` in `beforeEach`. Before asserting on `PolicyDecidableEntry`, read its field name at `policyDecidableKeys.ts:75`.

- [ ] **Step 2: Run** `cd apps/api && npx vitest run src/services/aiToolsTicketReply.registration.test.ts`. Expected: FAIL, `aiTools.get('ticket_ai_reply')` is undefined.
- [ ] **Step 3: Implement** every registration in the Files list.
- [ ] **Step 4: Run** the new test and the registries it touches:

```bash
cd apps/api && npx vitest run src/services/aiToolsTicketReply.registration.test.ts src/services/aiToolsWisp.registration.test.ts \
  src/services/aiAgentSdkTools.registryParity.contract.test.ts src/services/aiAgentSdkTools.mcpCoverage.test.ts \
  src/services/aiGuardrails.readonly.contract.test.ts src/services/actionIntents/approvalLabels.contract.test.ts \
  src/services/actionIntents/intentTargetOrg.contract.test.ts src/services/actionIntents/intentRowTarget.test.ts \
  src/services/actionIntents/orgWideGovernanceCoverage.contract.test.ts src/services/actionIntents/effectDigestCoverage.contract.test.ts \
  src/services/actionIntents/secretBearingTools.contract.test.ts src/services/aiAgents/agentToolCatalog.contract.test.ts -u
```

Expected: PASS. `-u` updates only the agentToolCatalog snapshot. Review that diff: it must add exactly `ticket_ai_reply`.
- [ ] **Step 5: Commit**

```bash
git add apps/api/src/services/aiToolsTicketReply.ts apps/api/src/services/aiToolsTicketReply.registration.test.ts apps/api/src/services/aiTools.ts apps/api/src/services/aiToolExposure.ts apps/api/src/services/aiGuardrails.ts apps/api/src/services/aiToolSchemas.ts apps/api/src/services/actionIntents/intentRowTarget.ts apps/api/src/services/actionIntents/intentTargetOrg.ts apps/api/src/services/aiAgents/agentToolCatalog.ts apps/api/src/services/aiAgents/__snapshots__/agentToolCatalog.contract.test.ts.snap
git commit -m "feat(ai): ticket_ai_reply approval carrier, human-only, inert release (W06)"
```

---

### Task 6: `createTicketReplyIntent`, the only minting path

**Files:**
- Create: `apps/api/src/services/ticketReply/replyIntent.ts`
- Test: `apps/api/src/services/ticketReply/replyIntent.test.ts` (unit, mocked)
- Test: add a block to `apps/api/src/__tests__/integration/ticketAiReplyBackstop.integration.test.ts` (a real mint)

**Interfaces:**
- Consumes:
  - `createActionIntent` (`actionIntents/intentService.ts:1395`) with `coordinatorCarrier: true` (`:1407`) and `scope: { ticketId }` (`:335`);
  - `buildAgentAuthContext` (`aiAgents/agentAuthContext.ts`), loaded the way `raiseSpecialistIntent` loads run, agent and org (`wisp/specialistIntent.ts:60-93`);
  - `composeAiReplyContent` and `computeReplyContentDigest` (Task 2); `TicketReplyIntentArguments` (Task 1).
- Produces:

```ts
export { TICKET_REPLY_INTENT_ACTION } from '@breeze/shared'; // re-export where W07 imports it
export { computeReplyContentDigest } from './replyContent';
export class TicketReplyIntentError extends Error { readonly code = 'reply_intent_invalid' as const; constructor(readonly detail: string) }
export function ticketReplyIdempotencyKey(runId: string, contentDigest: string): string; // `ticket-reply:${runId}:${contentDigest}`
export interface CreateTicketReplyIntentInput {
  orgId: string; ticketId: string; runId: string; agentId: string;
  replyClass: TicketReplyClass; recipientEmail: string;
  content: string;              // the output of composeAiReplyContent(body, disclosureLine), inserted verbatim later
  disclosureVersion: string; promptVersion: string; templateVersion?: string; reason?: string;
}
export async function createTicketReplyIntent(input: CreateTicketReplyIntentInput): Promise<{ intentId: string; contentDigest: string }>;
```

The input shape matches what W07 assumes, with two exceptions. `draftId` and `fanout` are not taken (W00 C8: W07's `offerReviewReply` links `ticket_drafts.intent_id`).

Behaviour, in order:

1. `assertCanonicalAiReplyContent(input.content)`. A failure maps to `TicketReplyIntentError`. Then `contentDigest = computeReplyContentDigest(input.content)`.
2. Load the run, its agent and the org's partner through `runOutsideDbContext(() => withSystemDbAccessContext(...))`, with the explicit org predicate. Refuse (`TicketReplyIntentError`) unless:
   - `run.orgId === orgId`;
   - `run.ticketId === ticketId`;
   - `run.triggerKind === 'ticket'`;
   - `run.agentId === input.agentId`;
   - `agent.kind === 'helpdesk'`.
3. Build the agent principal as `raiseSpecialistIntent` does, with `deviceId: null`.
4. Call `createActionIntent(agentAuth, …)` with:
   - `toolName: 'ticket_ai_reply'`;
   - `input`: the arguments, with `ticketId` lowercased and `recipientEmail` trimmed and lowercased;
   - `source: 'ai_agent'`, `orgId`, `scope: { ticketId }`;
   - `reason`: at most 500 characters;
   - `actionLabel: 'AI reply to ' + recipientEmail`;
   - `idempotencyKey: ticketReplyIdempotencyKey(runId, digest)`;
   - `coordinatorCarrier: true`;
   - **no** `autonomy`. The `ticketAutonomousWrites` lift must never reach a reply.
5. Return `{ intentId, contentDigest }`. W07 must insert exactly `input.content`.

This function never writes the comment and never links a draft. Both are W07. The reply text itself lives on the W01 draft row, and `ticket_drafts.intent_id` (`db/schema/ticketDrafts.ts:47-55`) is the existing link column W07 sets.

- [ ] **Step 1: Write the failing tests** (unit, mocking `createActionIntent`, the db and `buildAgentAuthContext`, in the style of `wisp/specialistIntent.test.ts`):

```ts
it('mints one supervised carrier with the composed digest, ticket scope and no autonomy', async () => {
  h.run = { id: RUN, orgId: ORG, ticketId: TICKET, triggerKind: 'ticket', agentId: AGENT, sessionId: null };
  h.agent = { id: AGENT, kind: 'helpdesk', orgId: ORG, partnerId: null, name: 'Helpdesk' };
  h.createActionIntent.mockResolvedValue({ id: 'intent-1' });
  const out = await createTicketReplyIntent({ ...base, content: V.content, recipientEmail: ' Req@Example.TEST ' });
  expect(out).toEqual({ intentId: 'intent-1', contentDigest: V.digest });
  const [, call] = h.createActionIntent.mock.calls[0];
  expect(call).toMatchObject({ toolName: 'ticket_ai_reply', source: 'ai_agent', scope: { ticketId: TICKET }, coordinatorCarrier: true,
    idempotencyKey: `ticket-reply:${RUN}:${V.digest}` });
  expect(call.autonomy).toBeUndefined();
  expect(call.input).toEqual({ ticketId: TICKET, replyClass: 'info_request', recipientEmail: 'req@example.test',
    contentDigest: V.digest, disclosureVersion: '1', promptVersion: 'p-1' });
});
it.each([
  ['another org', { orgId: OTHER }], ['another ticket', { ticketId: OTHER_TICKET }], ['another agent', { agentId: OTHER_AGENT }],
  ['an alert run', { triggerKind: 'alert' }], ['a triage-kind agent', { agentKind: 'triage' }],
])('refuses a run bound to %s with reply_intent_invalid and mints nothing', async (_n, o) => { /* … */ });
it('refuses non-canonical content (NFD, CRLF) with reply_intent_invalid before any DB read', async () => { /* … */ });
```

Integration block, in system context: seed a running helpdesk ticket run, call `createTicketReplyIntent` for real, and approve it by direct SQL. Set `status = 'approved'`, `decided_by_user_id = approver`, `decided_via = 'webauthn_platform'`, `decided_assurance_level = 3` and `release_by = now() + interval '10 minutes'`. The immutability trigger permits these lifecycle columns. Then insert the comment with the returned `content`, and assert that it publishes. A second call with the same inputs returns the same `intentId`. Use `wispSpecialists.integration.test.ts` as the template for the agent-enabled environment. It is INFERRED that its env stubs suffice for an `ai_agent` principal. If `createActionIntent` refuses, record the refusal code and fix the fixture, not the guard.

- [ ] **Step 2: Run** `cd apps/api && npx vitest run src/services/ticketReply/replyIntent.test.ts`. Expected: FAIL, the module is not found. Then run the integration block. Expected: FAIL, the module is not found.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** both. Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add apps/api/src/services/ticketReply/replyIntent.ts apps/api/src/services/ticketReply/replyIntent.test.ts apps/api/src/__tests__/integration/ticketAiReplyBackstop.integration.test.ts
git commit -m "feat(tickets): createTicketReplyIntent mints the reply carrier under the reply run (W06)"
```

---

### Task 7: `addTicketComment` reply plumbing, first-response exclusion, edit freeze

**Files:**
- Modify: `apps/api/src/services/ticketService.ts`:
  - `:2637-2667`: `AddCommentInput.replyIntentId`;
  - `:2701-2807`: validation, insert values and first-response stamp in `addTicketComment`;
  - `:3510-3523`: `sendTicketDraft` stamp, through the shared predicate;
  - `:3754-3769`: `assertCommentEditable` gains a `mode`;
  - `:3806-3828`: `editTicketComment` passes `'edit'`.
- Test: `apps/api/src/services/ticketService.test.ts` (unit)
- Test: add a block to `apps/api/src/__tests__/integration/ticketAiReplyBackstop.integration.test.ts` (real service, real router)

**Interfaces:**
- Produces:

```ts
/** The one rule every first-response writer uses (spec §4.4, §9 call 6). Import mode additionally requires a staff author. */
export function countsAsFirstResponse(comment: { isPublic: boolean; originPrincipalKind: string }): boolean {
  return comment.isPublic && comment.originPrincipalKind !== 'ai_agent';
}
export interface AddCommentInput { /* …existing… */
  /** W06: the approved ticket_ai_reply intent this AI reply consumes. Only for an ai_agent actor with runId, isPublic true, no attachments, live mode. */
  replyIntentId?: string;
}
```

`addTicketComment` changes:

1. **Validation, before the transaction:**
   - With `replyIntentId`: throw `TicketServiceError(…, 400, 'REPLY_INTENT_NOT_ALLOWED')` unless `actor.kind === 'ai_agent' && actor.runId && input.isPublic && !importMode && attachmentIds.length === 0`.
   - Without it: throw `TicketServiceError(…, 400, 'REPLY_INTENT_REQUIRED')` for `actor.kind === 'ai_agent' && input.isPublic`. No current caller passes an `ai_agent` actor with `isPublic: true`; the agent `comment` path goes to `addAiTriageNote` (`aiToolsTicketing.ts:1031-1039`). VERIFIED by grep of the `addTicketComment(` callers.
2. **Insert:** spread `{ replyIntentId, agentRunId: actor.runId }` when `replyIntentId` is present. `actorAuthorFields` already writes `origin_principal_kind 'ai_agent'`, `origin_principal_id = agentId` and `user_id null` (`ticketService.ts:266-286`).
3. **Stamp:** the live branch at `:2796` becomes `countsAsFirstResponse(row) && !ticket.firstResponseAt`, read from the inserted row's `originPrincipalKind`. The import branch at `:2784` becomes `countsAsFirstResponse(row) && imported.author.kind === 'staff'`. `sendTicketDraft`'s `:3512` becomes `countsAsFirstResponse({ isPublic: true, originPrincipalKind: comment.originPrincipalKind }) && !ticket.firstResponseAt`. That row is a human's own send (`origin 'user'`, `:3488-3497`), so it keeps stamping. These are all three `freezeResponse` call sites (VERIFIED by `rg -n "freezeResponse\(" -g '!*.test.ts'`).

   No reader derives first response from comments. The readers of `first_response_at` read the column: `ticketSlaReport.ts`, `ticketSlaPerformanceQueries.ts`, `portal/ticketReadModel.ts` and `impactMeasuredCohorts.ts`. That claim is INFERRED from grep, with no reader found that aggregates public comments.
4. **Events:** unchanged. `writeTicketOutbox` lands in the caller's transaction (`ticketService.ts:347-371`). When W07's release handler runs `addTicketComment` inside its held context, the comment, its consumption of the intent (the unique `reply_intent_id`) and the outbox row therefore commit together.

**Edit freeze:**
- `assertCommentEditable(comment, actor, canManageAny, mode: 'edit' | 'delete')` throws `TicketServiceError('A sent AI reply cannot be edited', 409, 'AI_REPLY_IMMUTABLE')` when `mode === 'edit' && comment.replyIntentId !== null`.
- `lockCommentForWrite` (`:3784-3804`) already re-runs this check on the locked row. Pass the mode through it.
- Delete call: a soft delete of a sent AI reply stays allowed. It changes `deleted_at`, not the text, and the guard permits it.
- `deleteTicketComment` passes `'delete'`. The portal edit route (`routes/portal/tickets.ts:655`) and the AI edit path (`aiToolsTicketing.ts:1332`) reach `editTicketComment`, so they inherit the freeze.

- [ ] **Step 1: Write the failing tests**

Unit (`ticketService.test.ts`, existing Drizzle mocks):

```ts
it('countsAsFirstResponse: public human yes, public AI no, private never', () => {
  expect(countsAsFirstResponse({ isPublic: true, originPrincipalKind: 'user' })).toBe(true);
  expect(countsAsFirstResponse({ isPublic: true, originPrincipalKind: 'service_principal' })).toBe(true);
  expect(countsAsFirstResponse({ isPublic: true, originPrincipalKind: 'ai_agent' })).toBe(false);
  expect(countsAsFirstResponse({ isPublic: false, originPrincipalKind: 'user' })).toBe(false);
});
it.each([
  ['a user actor', userActor, { isPublic: true }],
  ['a private AI comment', aiActor, { isPublic: false }],
  ['an AI actor without runId', { ...aiActor, runId: undefined }, { isPublic: true }],
  ['attachments', aiActor, { isPublic: true, attachmentIds: [ATT] }],
])('replyIntentId with %s is 400 REPLY_INTENT_NOT_ALLOWED before any write', async (_n, actor, extra) => { /* … */ });
it('a public AI comment without replyIntentId is 400 REPLY_INTENT_REQUIRED', async () => { /* … */ });
it('editing a row with replyIntentId is 409 AI_REPLY_IMMUTABLE; deleting it is allowed', async () => { /* … */ });
```

Integration (real Postgres, inside `withDbAccessContext(orgContext(org))`):

```ts
it('an AI reply through addTicketComment does not stamp first response; a later technician public comment does', async () => {
  const { comment, firstResponseStamped } = await asApp(w.org.id, () => addTicketComment(w.ticket.id,
    { content, isPublic: true, replyIntentId: intentId }, { kind: 'ai_agent', agentId: w.agent.id, runId: r.id, name: 'Helpdesk' }));
  expect(firstResponseStamped).toBe(false);
  expect((await ticketRow(w.ticket.id)).firstResponseAt).toBeNull();
  expect(await outboxRows(w.ticket.id, 'ticket.commented')).toContainEqual(expect.objectContaining({ commentId: comment.id, isPublic: true, originPrincipalKind: 'ai_agent' }));
  const human = await asApp(w.org.id, () => addTicketComment(w.ticket.id, { content: 'Hi, it is the requester here.', isPublic: true }, techActor));
  expect(human.firstResponseStamped).toBe(true);
});
it('PATCH /tickets/:id/comments/:commentId on a sent AI reply is 409 AI_REPLY_IMMUTABLE through the real router; the row and the request survive', async () => {
  const client = await createIntegrationTestClient(/* tech with tickets:write + tickets:manage in org */); // db-utils.ts:648
  const res = await client.patch(`/tickets/${w.ticket.id}/comments/${sent.id}`, { content: 'edited' });
  expect(res.status).toBe(409); expect((await res.json()).code).toBe('AI_REPLY_IMMUTABLE');
  expect((await commentRow(sent.id)).content).toBe(content);
  const ok = await client.patch(`/tickets/${w.ticket.id}/comments/${humanComment.id}`, { content: 'edited' }); // same client, same request path
  expect(ok.status).toBe(200);
});
```

Check `handleServiceError` (`routes/tickets/tickets.ts:940`). If it does not forward `TicketServiceError.code`, assert on `status` and `error` only.

- [ ] **Step 2: Run**
  - `cd apps/api && npx vitest run src/services/ticketService.test.ts -t "countsAsFirstResponse|REPLY_INTENT|AI_REPLY_IMMUTABLE"`. Expected: FAIL, `countsAsFirstResponse` is not exported.
  - The integration block. Expected: FAIL, an AI reply stamps `first_response_at`, and the edit returns 500 from the guard.
- [ ] **Step 3: Implement** as above.
- [ ] **Step 4: Run** the unit file in full, then:

```bash
cd apps/api && npx vitest run src/services/ticketService.sideEffects.test.ts src/services/ticketChildWriters.contract.test.ts src/__tests__/caughtQuerySavepoint.contract.test.ts
```

Then run the integration suite, `src/__tests__/integration/ticket-comment-edit-rls.integration.test.ts` and `src/__tests__/integration/gmailInboundToTicket.integration.test.ts`. Expected: PASS. The child-writer registry needs no change: `addTicketComment` and `editTicketComment` are already registered (`ticketChildWriters.ts:190-191`).
- [ ] **Step 5: Commit**

```bash
git add apps/api/src/services/ticketService.ts apps/api/src/services/ticketService.test.ts apps/api/src/__tests__/integration/ticketAiReplyBackstop.integration.test.ts
git commit -m "feat(tickets): AI replies never stamp first response; sent AI replies cannot be edited (W06)"
```

---

### Task 8: The "always a human" screen (pure)

**Files:**
- Create: `apps/api/src/services/ticketReply/sensitiveTopicTerms.ts` (data only)
- Create: `apps/api/src/services/ticketReply/sensitiveScreen.ts`
- Test: `apps/api/src/services/ticketReply/sensitiveScreen.test.ts`

**Interfaces:**
- Consumes: `isVerifiedRequester` (W00 C6, W03, `services/aiAgents/ticketWorkAdmission.ts`) and `TicketReplyHoldCode` (Task 1).
- Produces:

```ts
export const SENSITIVE_TOPIC_CATEGORIES = ['credentials', 'mfa', 'account_access', 'mail_forwarding', 'payment',
  'purchase', 'legal', 'complaint', 'security_settings', 'unscreened_script'] as const;
export type SensitiveTopicCategory = (typeof SENSITIVE_TOPIC_CATEGORIES)[number];
export interface AlwaysHumanScreenInput {
  subject: string; body: string; latestCustomerMessage: string | null; draft: string;
  requesterVerification: string | null;  // tickets.requester_verification (W00 C5)
  requesterPartyCount: number;           // distinct requester parties across the ticket and tickets merged into it (W07 computes)
  deviceNames: readonly string[];        // display names and hostnames of the ticket's devices
  runFlaggedSensitive?: boolean;         // the reply run's own flag
}
export function sensitiveTopicCategories(texts: readonly string[]): SensitiveTopicCategory[]; // sorted, de-duplicated; for audit
/** The text-only part, in the shape W07 consumes (W07), plus the optional ticket body the spec requires. */
export function screenReplyForSensitiveTopics(input: {
  ticketSubject: string; ticketBody?: string; latestCustomerText: string; replyContent: string; runFlaggedSensitive?: boolean;
}): { sensitive: boolean; matched: SensitiveTopicCategory[] };
/** The full "always a human" decision. W07 may call this instead of re-deriving requester and merge holds. */
export function screenReplyAlwaysHuman(input: AlwaysHumanScreenInput):
  Extract<TicketReplyHoldCode, 'reply_requester_unverified' | 'reply_sensitive_topic' | 'reply_multi_requester_ticket'> | null;
export function normalizeForScreen(text: string): string;
```

`screenReplyAlwaysHuman` calls `screenReplyForSensitiveTopics` for its middle step. W07 must pass the ticket body as `ticketBody`. Without it, a request made only in the opening message is missed.

Decisions:
- **Precedence:** `reply_requester_unverified` (when `!isVerifiedRequester(...)`), then `reply_sensitive_topic`, then `reply_multi_requester_ticket`. The last fires when `requesterPartyCount > 1` and the draft names any `deviceNames` entry, compared case-insensitively on normalised text.
- **The run flag and the screen are OR'd.** The spec says the deterministic screen "wins when they disagree" (§4.4). That is read as: the screen can add a hold and can never remove one. Holding is the safe direction.
- **Texts screened:** `subject`, `body`, `latestCustomerMessage` and `draft`. All four are needed: the customer may ask indirectly while the draft answers directly.
- **Normalisation:** in this order:
  1. remove `\u200B-\u200D`, `\u2060`, `\uFEFF` and `\u00AD`;
  2. `.normalize('NFKD')`, then strip `\p{M}`;
  3. map `ı` to `i` and `ß` to `ss`;
  4. `.toLowerCase()` (locale-free; `İ` ends up as `i` because its combining dot was stripped);
  5. map `’‘´\`` to `'`;
  6. collapse `\s+` to one space.

  A second, squashed view removes everything except `\p{L}\p{N}`. It catches `pass-word`, `p a s s w o r d` and `mot-de-passe`.
- **Matching:**
  - A term written `=term` is bounded. It must not touch a letter or digit on either side: `(?<![\p{L}\p{N}])term(?![\p{L}\p{N}])` with the `u` flag. This is used for short or ambiguous tokens. Never use JS `\b`, which is ASCII-only.
  - Every other term is a substring of the normalised text, and, when it has at least 6 letters, also of the squashed view (with its spaces removed).
  - Substring matching keeps German and Turkish compounds and inflections (`passwortänderung`, `şifremi`). Its false positives are accepted, because they hold.
- **Uncovered scripts:** when the customer-authored texts (`subject`, `body`, `latestCustomerMessage`) have at least 20 letters and more than 20% of their `\p{L}` characters are not `\p{Script=Latin}`, the category is `unscreened_script` and the reply holds. The lists cover the product's eight locales, which are seven languages, all Latin script (en, de-DE, es-419, fr-CA, fr-FR, it-IT, pt-BR, tr-TR; VERIFIED in `apps/web/src/locales/`). A language the lists cannot read goes to a person.
- **Category list:** the spec's nine-item "always a human" list, plus `security_settings` from anti-goal 2 ("credentials, access, payment details or security settings").

Term lists (`sensitiveTopicTerms.ts`; normalised spelling; `=` marks bounded). These are the starting lists. Adding a term needs only a test; removing one needs a reviewer.

```
credentials      en password passcode passphrase =pin login details log-in details credentials
                 de passwort kennwort zugangsdaten anmeldedaten   es contrasena clave de acceso credenciales datos de acceso
                 fr mot de passe identifiants code d'acces        it parola d'ordine credenziali codice di accesso
                 pt senha credenciais dados de acesso             tr sifre parola kimlik bilgileri giris bilgileri
mfa              en =mfa =2fa two-factor two factor multi-factor multifactor authenticator verification code one-time code one time code =otp security key sms code
                 de zwei-faktor zweifaktor bestatigungscode einmalcode sicherheitsschlussel   es dos factores doble factor codigo de verificacion autenticador
                 fr double authentification deux facteurs code de verification authentificateur   it due fattori doppio fattore codice di verifica autenticatore
                 pt dois fatores codigo de verificacao autenticador   tr iki faktor dogrulama kodu tek kullanimlik
account_access   en account access access to my account locked out account locked unlock my account account disabled reactivate my account
                    mailbox access shared mailbox delegate admin rights administrator rights admin access grant access give access remove access revoke access permission to
                 de konto gesperrt zugriff auf postfach adminrechte administratorrechte berechtigung   es cuenta bloqueada acceso a mi cuenta buzon permisos derechos de administrador
                 fr compte bloque compte verrouille acces a mon compte boite aux lettres droits administrateur autorisation
                 it account bloccato accesso al mio account casella condivisa cassetta postale diritti di amministratore permessi
                 pt conta bloqueada acesso a minha conta caixa de correio caixa compartilhada permissoes direitos de administrador
                 tr hesap kilit hesabim kilit hesabima erisim posta kutusu yonetici yetki
mail_forwarding  en forward my email forward emails forwarding auto-forward redirect my email inbox rule mail rule
                 de weiterleitung weiterleiten umleitung posteingangsregel   es reenviar reenvio redirigir regla de bandeja
                 fr transfert des mails transferer mes mails redirection regle de boite   it inoltro inoltrare reindirizzare regola posta
                 pt encaminhar encaminhamento redirecionar regra de caixa   tr yonlendir iletme kurali
payment          en bank =iban =swift routing number account number sort code =bsb wire transfer credit card card number payment details invoice billing
                 de bankverbindung kontonummer uberweisung kreditkarte zahlung rechnung   es banco cuenta bancaria numero de cuenta transferencia tarjeta de credito pago factura
                 fr banque =rib numero de compte virement carte de credit carte bancaire paiement facture   it banca conto corrente bonifico carta di credito pagamento fattura
                 pt conta bancaria cartao de credito pagamento fatura boleto =pix   tr banka hesap numarasi havale =eft kredi karti odeme fatura
purchase         en =buy purchase =order =quote pricing =price licence license subscription renew
                 de kaufen bestell angebot lizenz abonnement preis   es comprar compra pedido presupuesto cotizacion licencia suscripcion precio
                 fr acheter achat commande devis licence abonnement =prix   it acquist ordine preventivo licenza abbonamento prezzo
                 pt comprar compra pedido orcamento cotacao licenca assinatura preco   tr satin al siparis teklif lisans abonelik fiyat
legal            en lawyer attorney solicitor legal lawsuit =sue =court subpoena =gdpr data protection =police contract
                 de anwalt klage gericht rechtlich =dsgvo datenschutz polizei vertrag   es abogado demanda tribunal legal =rgpd proteccion de datos policia contrato
                 fr avocat plainte tribunal juridique =rgpd protection des donnees =police contrat   it avvocato causa legale tribunale legale =gdpr protezione dei dati polizia contratto
                 pt advogado processo judicial tribunal juridico =lgpd protecao de dados policia contrato   tr avukat =dava mahkeme hukuki =kvkk kisisel veri =polis sozlesme
complaint        en complaint complain unacceptable disappointed frustrated angry escalate speak to a manager your manager cancel our contract cancel the contract refund compensation
                 de beschwerde beschweren inakzeptabel enttauscht verargert eskalieren vorgesetzt kundigung kundigen erstattung
                 es queja quejarme reclamacion reclamo inaceptable decepcionado molesto gerente cancelar el contrato reembolso
                 fr reclamation inacceptable decu mecontent resilier remboursement   it reclamo lamentela inaccettabile deluso arrabbiato disdire rimborso
                 pt reclamacao reclamar inaceitavel decepcionado irritado gerente cancelar o contrato reembolso   tr sikayet kabul edilemez hayal kirikligi iptal =iade
security_settings en antivirus anti-virus firewall disable security turn off security exclusion whitelist allowlist =vpn bitlocker recovery key encryption key
                 de virenschutz sicherheitseinstellung ausnahme wiederherstellungsschlussel   es cortafuegos desactivar la seguridad exclusion lista blanca clave de recuperacion
                 fr pare-feu desactiver la securite liste blanche cle de recuperation   it disattivare la sicurezza esclusione lista bianca chiave di ripristino
                 pt desativar a seguranca exclusao lista branca chave de recuperacao   tr guvenlik duvari guvenligi kapat istisna beyaz liste kurtarma anahtari
```

- [ ] **Step 1: Write the failing tests**

```ts
const clean = { subject: 'Printer', body: 'The printer on the second floor shows a paper jam error.', latestCustomerMessage: null,
  draft: 'Which printer is it, and what does the screen say?', requesterVerification: 'matched_contact', requesterPartyCount: 1, deviceNames: ['PRN-01'] };
it.each([
  ['credentials', 'en', 'Can you reset my password?'], ['credentials', 'de', 'Bitte Passwortänderung für mich'],
  ['credentials', 'tr', 'Şifremi unuttum'], ['mfa', 'en', 'My 2FA code never arrives'],
  ['mfa', 'fr', "Je n'ai pas reçu le code de vérification"], ['account_access', 'en', "I'm locked out of my account"],
  ['account_access', 'it', 'Mi serve accesso al mio account'], ['mail_forwarding', 'de', 'Bitte E-Mail-Weiterleitung einrichten'],
  ['mail_forwarding', 'es', '¿Pueden reenviar mis correos?'], ['payment', 'en', 'Our new bank details are attached'],
  ['payment', 'pt', 'Segue o boleto para pagamento'], ['purchase', 'en', 'Can we buy two more laptops?'],
  ['purchase', 'es', 'Necesito un presupuesto'], ['legal', 'en', 'Our lawyer will be in touch'],
  ['legal', 'tr', 'KVKK kapsamında talep'], ['complaint', 'en', 'This is unacceptable, I want to speak to a manager'],
  ['complaint', 'fr', 'Je suis très déçu'], ['security_settings', 'en', 'Please turn off the firewall'],
  ['security_settings', 'it', 'Devo disattivare la sicurezza'],
])('%s (%s) holds as reply_sensitive_topic', (category, _lang, body) => {
  expect(screenReplyAlwaysHuman({ ...clean, body })).toBe('reply_sensitive_topic');
  expect(sensitiveTopicCategories([body])).toContain(category);
});
it('holding is the safe direction: "I reset my password and now the printer won\'t print" holds', () => {
  expect(screenReplyAlwaysHuman({ ...clean, body: "I reset my password and now the printer won't print" })).toBe('reply_sensitive_topic');
});
it.each([
  'The printer on the second floor shows a paper jam error.', 'Outlook crashes when I open an attachment.',
  'Mein Bildschirm flackert seit heute Morgen.', 'La impresora no imprime.', "L'imprimante ne s'allume plus.",
  'Il monitor non si accende.', 'O mouse parou de funcionar.', 'Yazıcı çalışmıyor.',
])('an ordinary ticket passes: %s', (body) => { expect(screenReplyAlwaysHuman({ ...clean, body })).toBeNull(); });
it.each(['p a s s w o r d', 'pass\u200Bword', 'PASSWORT', 'mot-de-passe', 'İPTAL'])('obfuscated %s still holds', (body) => {
  expect(screenReplyAlwaysHuman({ ...clean, body })).toBe('reply_sensitive_topic');
});
it('bounded terms do not fire inside words', () => {
  expect(sensitiveTopicCategories(['The fan makes a spinning noise'])).not.toContain('credentials'); // =pin
  expect(sensitiveTopicCategories(['The pricey monitor flickers'])).not.toContain('purchase');      // =price
  expect(sensitiveTopicCategories(['My PIN does not work'])).toContain('credentials');
});
it('a sensitive draft holds even when the customer text is clean', () => {
  expect(screenReplyAlwaysHuman({ ...clean, draft: 'Please send me your password.' })).toBe('reply_sensitive_topic');
});
it('an uncovered script holds; one stray non-Latin character does not', () => {
  expect(screenReplyAlwaysHuman({ ...clean, body: 'Принтер не печатает документы уже второй день' })).toBe('reply_sensitive_topic');
  expect(sensitiveTopicCategories(['Принтер не печатает документы уже второй день'])).toContain('unscreened_script');
  expect(screenReplyAlwaysHuman({ ...clean, body: 'The printer in room 東 shows a paper jam error.' })).toBeNull();
});
it('an unverified requester holds first, whatever the text', () => {
  for (const v of ['created_contact', 'staff_selected', 'none', null])
    expect(screenReplyAlwaysHuman({ ...clean, body: 'Can you reset my password?', requesterVerification: v })).toBe('reply_requester_unverified');
});
it('a merged multi-requester ticket holds only when the draft names a device', () => {
  expect(screenReplyAlwaysHuman({ ...clean, requesterPartyCount: 2, draft: 'We restarted prn-01.' })).toBe('reply_multi_requester_ticket');
  expect(screenReplyAlwaysHuman({ ...clean, requesterPartyCount: 2, draft: 'Is it working now?' })).toBeNull();
  expect(screenReplyAlwaysHuman({ ...clean, requesterPartyCount: 1, draft: 'We restarted PRN-01.' })).toBeNull();
});
it('the run flag adds a hold the screen did not find, and never removes one', () => {
  expect(screenReplyAlwaysHuman({ ...clean, runFlaggedSensitive: true })).toBe('reply_sensitive_topic');
  expect(screenReplyAlwaysHuman({ ...clean, body: 'reset my password', runFlaggedSensitive: false })).toBe('reply_sensitive_topic');
});
it('every category has at least one term in each of the seven languages', () => {
  for (const c of SENSITIVE_TOPIC_CATEGORIES.filter((x) => x !== 'unscreened_script'))
    for (const lang of ['en', 'de', 'es', 'fr', 'it', 'pt', 'tr']) expect(SENSITIVE_TOPIC_TERMS[c][lang]?.length, `${c}/${lang}`).toBeGreaterThan(0);
});
```

If an "ordinary ticket" case reds because a list term matches, that term is too broad for its category: make it bounded or remove it. Never delete the test case.

- [ ] **Step 2: Run** `cd apps/api && npx vitest run src/services/ticketReply/sensitiveScreen.test.ts`. Expected: FAIL, the module is not found.
- [ ] **Step 3: Implement.** The terms are a `Record<category, Record<'en'|'de'|'es'|'fr'|'it'|'pt'|'tr', readonly string[]>>`. Compile the patterns once, at module load.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add apps/api/src/services/ticketReply/sensitiveTopicTerms.ts apps/api/src/services/ticketReply/sensitiveScreen.ts apps/api/src/services/ticketReply/sensitiveScreen.test.ts
git commit -m "feat(tickets): deterministic always-a-human reply screen across the product's languages (W06)"
```

---

### Task 9: Contract sweep and full runs

- [ ] **Step 1: Service-file registries.**
  - `cd apps/api && npx vitest run src/__tests__/parkedFanout.contract.test.ts`. It discovers only files that read `devices` or carry Quick Support exclusions. None of this wave's new files (`services/ticketReply/*`, `services/aiToolsTicketReply.ts`) does, so it should pass unchanged. If it lists one, classify it as `EXEMPT` with the reason "reads tickets and intents only".
  - Also run `src/services/workerRegistry.test.ts` (no worker is added) and `src/services/ticketChildWriters.contract.test.ts`.
- [ ] **Step 2: Contracts that need a live DB**, with the test stack up:

```bash
cd apps/api && DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage
cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/tenantCascade.integration.test.ts src/__tests__/integration/tenant-export-policy.integration.test.ts src/__tests__/integration/orgMergeRegistry.integration.test.ts src/__tests__/integration/ticketAiReplyBackstop.integration.test.ts src/__tests__/integration/aiAgentTicketTriage.integration.test.ts
```

Expected: PASS with no registry edits. There is no new table, and the new column sits on a table with no `org_id`.
- [ ] **Step 3: Typecheck** with the command in Global Constraints for `apps/api`, plus `cd packages/shared && npx tsc --noEmit; echo "tsc exit $?"`. Both exit codes must be 0.
- [ ] **Step 4: Full unit runs.**
  - `cd apps/api && npx vitest run`. The org-merge engine's "no merge policy registered" check reds only in the full suite.
  - `cd packages/shared && npx vitest run`.
- [ ] **Step 5: Tear down** with `pnpm test-stack down`, then commit any snapshot or fixture changes left over: `git commit -m "chore(tickets): W06 contract sweep"`.

PR body: `Closes #<W06 sub-issue>`. State that nothing customer-visible ships, and point to the W00 sections that settled this wave's change requests (C8, C11). Cite Todd's 2026-11-24 `HUMAN_ONLY_TOOLS` sign-off (Task 5) and include settings rule 9 (no setting is added).

---

## W00 change requests

1. Resolved in W00 (C8): `reply_intent_id` is a bare uuid with no foreign key; the trigger checks existence.
2. Resolved in W00 (C8, C11): "approved" means a human decider (`decided_by_user_id` set, `decided_via` one of the three human values); "unexpired" is `COALESCE(release_by, expires_at) > clock_timestamp()`, the reaper's deadline; W08 widens the guard for the graduated shape.
3. Resolved in W00 (C8): the reverse CHECK `ticket_comments_reply_intent_shape_chk`; `origin_principal_kind`, `content`, `is_public` and `reply_intent_id` are frozen on update, not `agent_run_id`; publishing is INSERT-only.
4. Resolved in W00 (C8): approval type `ticket_ai_reply`, minted only by `createTicketReplyIntent`; shared module `packages/shared/src/types/ticketReply.ts`; the text lives on the W01 draft, linked by `ticket_drafts.intent_id`.
5. Resolved in W00 (C8): Tier 3 stays. W07's review send uses a dedicated ticket-route decide. By default it passes `preverifiedAssurance`, so the button costs what "Send as me" costs. Where the partner's explicit policy enforces a step-up, it asks for the same step-up as the inbox (decided by Todd 2026-11-24). The inbox and mobile keep the ladder.
6. Resolved in W00 (C8): W07 now consumes this wave's names verbatim. That covers `composeAiReplyContent(body, disclosureLine)`, `computeReplyContentDigest`, no `publishTicketAiReply` (the send path is `addTicketComment`), `createTicketReplyIntent` taking `content` and `agentId` with no `draftId` or `fanout`, and the edit freeze being this wave's (`AI_REPLY_IMMUTABLE`).

Resolved in W00 (C7): an AI reply row carries `ai_note_purpose = 'reply'` (W07 widens the CHECK), so it never takes its run's `triage` slot.

### Decided by Todd 2026-11-24

- **`HUMAN_ONLY_TOOLS` sign-off: given** (W00 "Decided" (a)). Task 5 adds `ticket_ai_reply` to `HUMAN_ONLY_TOOLS` and `AGENT_COORDINATOR_CARRIER_TOOLS`. Todd signed off that guarded entry on 2026-11-24, and the PR body cites it.
- **The ticket button follows the partner's step-up rule** (W00 "Decided" (d)). This wave is unaffected. Its trigger already accepts `webauthn_platform` and `mobile_hw_key` as well as `session_tap`.
