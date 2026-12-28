---
spec: docs/superpowers/specs/ai-mcp/2026-11-21-ai-run-helpdesk-loop-design.md
wave_map: docs/superpowers/plans/ai-mcp/2026-11-21-ai-run-helpdesk-loop-w00-wave-map-and-contracts.md
wave: W07
depends_on: [W01, W03, W04, W06, "#12268 W1 (soft: see Task 5)"]
---

# AI-run helpdesk loop W07: `review` mode, sent as the AI — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When an org sets its helpdesk agent's `ticketReplyMode` to `review`, an AI reply draft becomes a "Send as AI assistant" card on the ticket and on mobile, one click by default (W00 C8). The approval publishes a customer-visible comment that:
- is authored by the AI agent and records the approving technician;
- says plainly, in the email and in the portal, that the MSP's AI assistant wrote it;
- goes only to the verified requester's authenticated address;
- is refused, and held as an ordinary draft, by every limit and loop check.

**Architecture:**
- **The reply run.** It is the triage run (a mode of triage, not a new profile; spec §11 leaves this to the builder). Its `reply` draft carries W01's `reply_class`.
- **The offer.** In `review` mode a small offer step mints W06's `ticket_ai_reply` carrier with `createTicketReplyIntent` and links the draft to it through `ticket_drafts.intent_id`. W06 builds that carrier as a human-only, supervised Tier-3 intent that is fanned out to approvers.
- **Approval (W00 C8, amended by Todd 2026-11-24).** "Send as AI assistant" on the ticket decides the viewer's approval row through a dedicated ticket route, under the same `tickets:write` permission as "Send as me", with no second approver. By default it is one click: `decideApprovalRequest` with `preverifiedAssurance`, recording `decided_via = 'session_tap'` with the technician as decider. Where the partner's own policy enforces a step-up floor for the row's tier, the button asks for the same step-up the approvals inbox asks for, and the decision is recorded at the proven level. Mobile and the approvals inbox decide the same card through the standard decide path and its assurance ladder, unchanged. The release then reaches the carrier's handler, which W07 fills in (W06 shipped it inert).
- **The release.** In one transaction the handler locks the draft, then the ticket, then the org reply-cap lock. It runs the ordered gate `evaluateAiReplyRelease`. A pass publishes with `addTicketComment({ replyIntentId, sourceDraftId, aiNotePurpose: 'reply' })`, the single send path W06 prepared, which the W06 trigger checks. A hold fails the intent with a C9 code and leaves the draft active.
- **The email.** The notify worker recognises the AI reply by the intent id on the `ticket.commented` payload. It sends to the intent's pinned recipient, never to the lane default, and adds the locked disclosure block.

**Tech Stack:** Hono/TypeScript API, Drizzle (queries only), hand-written SQL migration, BullMQ, Microsoft Graph mail, Astro + React islands (web), Astro portal, Expo (mobile), Vitest, Postgres RLS.

**Spec:** §4.4 (modes `draft`/`review`, "How it is sent", "Who receives it", "Who it is from", "Limits"), §5, §6, §8. Cross-wave names: W00 C2, C5, C6, C7 (`ticketReplyMode`), C8, C9, C10.

## Global Constraints

- **W00 C7.** `ticketReplyMode: 'draft' | 'review'`, default `'draft'`, **org-row-only**: the partner baseline's value is never read, in either direction. This is the same rule as `ticketAutonomousWrites` (`effectivePolicy.ts:192-198,286`). `auto` is not a value.
- **W00 C10.**
  - The limits are `MAX_CONSECUTIVE_AI_REPLIES = 2`, `AI_REPLIES_PER_REQUESTER_PER_DAY = 6` and `AI_REPLIES_PER_ORG_PER_DAY = 200`.
  - They count committed AI replies, under locks taken inside the publishing transaction, so a rolled-back send never consumes a slot.
  - Decision: count in Postgres, not Redis. `rateLimiter` asserts that it runs outside a held DB context (`services/rate-limit.ts:123`), and the release is one transaction.
- **W00 C9.** Codes come from `TICKET_REPLY_HOLD_CODES` (`packages/shared/src/types/ticketReply.ts`, W06 Task 1), plus the three this plan appends (W00 C9).
  - A hold fails the intent with that code and leaves the draft `active`, so "Send as me" still works.
  - Every hold is decided **before** the comment insert. Once the row exists it is public and frozen (W06 trigger).
- **W06 content contract, verbatim.**
  - The inserted `content` is exactly `composeAiReplyContent(body, disclosureLine)` (positional), and its digest is `computeReplyContentDigest(content)` (`services/ticketReply/replyContent.ts`, W06 Task 2). Never re-implement the canonicalisation.
  - The disclosure line is the last paragraph of the content. `disclosureVersion` is a string of 1..64 characters (W00 C8); Task 3 produces it.
  - `AI_REPLY_BODY_MAX_CHARS = 4000` and `AI_REPLY_DISCLOSURE_MAX_CHARS = 300` are W06's limits. Do not redefine them.
- **The pinned recipient (spec §9.9).**
  - It is the lower-cased `tickets.submitter_email` of a verified requester: `isVerifiedRequester` (W03 Task, W00 C6), meaning `matched_contact` or `portal_user`.
  - It is pinned in `recipientEmail` and re-checked at release and again in the worker.
  - If the address the outbound lane would use differs, that is `reply_recipient_mismatch`.
- **Content limits.** Requester only: no Cc, no new recipients, no attachments, and no link except the ticket's portal link.
- **Effective mode falls back to `draft`.** A tripped agent circuit, the AI kill switch, an agent set to `off`, or a mode switched back all make the effective mode `draft` (spec §6). An offered intent is then held at release.
- **Nothing unattended.** Every reply is approved by a person with a human `decided_via` (W06: `session_tap | webauthn_platform | mobile_hw_key`). W08 owns `auto`.
- **The partner's step-up rule wins (decided by Todd 2026-11-24, W00 C8 and "Decided" (d)).**
  - One click is the default.
  - When the partner's stored authenticator policy is an explicit choice that enforces the row's tier (`resolveEffectivePolicy(...).source === 'explicit'` and `isEnforcing`, `authenticatorPolicy.ts:133-177`), `sendDraftAsAi` does not pass `preverifiedAssurance`. The route then needs the same proof the inbox approve takes, or it answers the inbox's 403 `step_up_required`.
  - A partner on the platform default keeps one click.
  - "Send as me" is unchanged and stays one click.
- **Test commands.**
  - API unit: `cd apps/api && npx vitest run <path>`. Never `pnpm --filter <pkg> test -- --run`.
  - Integration: `pnpm test-stack up`, then `cd apps/api && npx vitest run --config vitest.integration.config.ts <path>`, then `pnpm test-stack down`.
  - Web: `cd apps/web && npx vitest run <path>`. Portal: `cd apps/portal && npx vitest run <path>`. Mobile: `cd apps/mobile && npx vitest run <path>`. Shared: `cd packages/shared && npx vitest run <path>`.
- **API typecheck.** `cd apps/api && NODE_OPTIONS=--max-old-space-size=12288 npx tsc --noEmit; echo exit=$?`. Check the exit code; never pipe it to `tail`.
- **No catch inside the release transaction.** A failed write must roll back the publish.
- **Locales.** New web strings go in all 8 locales (`en de-DE es-419 fr-CA fr-FR it-IT pt-BR tr-TR`). Never write `t(cond ? a : b)`. The portal has no i18n (`TicketDetails.tsx` hardcodes "Your IT team"), so its label is hardcoded English like its neighbours.
- **Public repo.** Fixtures use `support@example.com` and `requester@example.com`.

## Review Focus

1. **A connected Microsoft 365 mailbox before #12268 W1 Task 3 ships.**
   - The rule: the Graph lane must send only to the pinned recipient. Until #12268 W1 lets it set recipients, an AI reply on that lane holds (`reply_channel_unpinned`).
   - Required: a hold with `reply_channel_unpinned` before any comment exists, and a worker that refuses the Graph lane for an AI reply in that state.
   - Pinned by Task 5 (`holds on a connected mailbox while recipients are not pinned`) and Task 10 (`graph lane refused for an AI reply when unpinned`).
2. **A recipient that differs from the verified requester's address.**
   - The rule: the recipient must equal the verified requester's address, else hold.
   - Required: an AI reply holds with `reply_recipient_mismatch`. If the difference appears only after publish, the worker withholds the email.
   - Pinned by Task 6 (`reply-to mismatch holds`) and Task 10 (`recipient changed after publish withholds the email`).
3. **An edit, then a stale approval of the old text.**
   - The scenario: a technician edits the card while a mobile approver still holds the originally offered intent.
   - Required: the edit cancels the old intent before minting the new one, and a late approval of the old intent publishes nothing.
   - Pinned by Task 9 (`edited send cancels the offered intent`) and Task 13 (real Postgres).
4. **Automatic mail.**
   - The cases: an `Auto-Submitted: auto-generated` notice, an X-Loop gateway, `Precedence: bulk`, our own outbound marker, or an inbound row from before this wave that has no stored facts.
   - Required: none of them ever gets an AI reply.
   - Pinned by Task 4 (`loop facts round-trip`) and Task 6 (`each loop signal holds`, `missing facts hold`).
5. **Two approvals racing on one ticket, and the org cap.**
   - The cases: two releases on the same ticket, a third reply after two AI replies, and reply 201 for the org within 24 h.
   - Required: each is refused, and a customer message resets the consecutive count.
   - Pinned by Task 13 (concurrent releases on real Postgres).

Also pinned:
- An intent from org A cannot publish on org B's ticket (Task 13).
- An AI reply wakes no triage run and is not a human comment (Task 13).
- An AI reply does not stamp `first_response_at`. W06 owns the rule; Task 13 re-asserts it end to end.

## Upstream interfaces consumed (from the sibling plans; INFERRED until they merge)

- **W01** (`2026-11-21-…-w01-draft-outcomes.md`):
  - `classifyDraftSend(draft, sent)` and `ticket_drafts.{reply_class, outcome, outcome_by, outcome_at, edit_similarity}` (`services/ticketDraftOutcome.ts`, W01 Task 4).
  - `ticket_comments.source_draft_id`, unique where not null.
  - `sendTicketDraft`'s consume CAS shape. W07 copies it for the AI send.
- **W03:** `isVerifiedRequester(ticket)` (`services/aiAgents/ticketWorkAdmission.ts`) and `tickets.requester_verification`.
- **W04:**
  - `ticket_comments.ai_note_purpose`, constrained by `ticket_comments_ai_note_purpose_chk` to `('triage','findings','result')`.
  - The unique index `ticket_comments_one_ai_note_per_run_purpose_uq` on `(agent_run_id, COALESCE(ai_note_purpose,'triage'))`.
  - An AI reply carries the triage run's `agent_run_id`, so without a `reply` purpose it collides with that run's triage note. This wave adds `reply` (Task 4 migration; W00 C7).
- **W06** (`services/ticketReply/replyIntent.ts`, `replyContent.ts`, `sensitiveTopicScreen.ts`, `services/aiToolsTicketReply.ts`; `packages/shared/src/types/ticketReply.ts`):
  - `TICKET_REPLY_INTENT_ACTION = 'ticket_ai_reply'`, `TicketReplyIntentArguments`, `TICKET_REPLY_HOLD_CODES`, `TicketReplyHoldCode`, `TICKET_REPLY_HUMAN_DECIDED_VIA`.
  - `composeAiReplyContent(body, disclosureLine)` and `computeReplyContentDigest(content)`.
  - `createTicketReplyIntent({ orgId, ticketId, runId, agentId, replyClass, recipientEmail, content, disclosureVersion, promptVersion, templateVersion?, reason? }) → { intentId, contentDigest }`. The caller composes `content` first and later inserts exactly that string. It is idempotent on `ticket-reply:${runId}:${contentDigest}`.
  - `addTicketComment(ticketId, { content, isPublic: true, replyIntentId }, aiActor)`.
  - `screenReplyAlwaysHuman(input: AlwaysHumanScreenInput) → 'reply_requester_unverified' | 'reply_sensitive_topic' | 'reply_multi_requester_ticket' | null`. W07 computes its `requesterPartyCount` and `deviceNames`.
  - `registerTicketReplyTools`, whose release handler W07 replaces.
  - Edit freeze `AI_REPLY_IMMUTABLE` and first-response exclusion `countsAsFirstResponse`. These are W06's; W07 only asserts them end to end.

## Settings (Rule 9 block for the PR)

| Concept | Home | Level | Resolver | Places configured, before → after |
|---|---|---|---|---|
| AI reply mode | Settings → AI Agents → helpdesk agent → "What it does" (`WhatItDoesStep.tsx`), beside "Autonomous ticket writes" | Org row only. Disabled, not hidden, on a partner row. This is a stated exception to "partner default → org override": a partner value never applies, the same as `ticketAutonomousWrites` | `resolveTicketReplyMode(orgId)` (Task 1), on top of `mergeAgentPolicies` | 1 → 1. AI ticket autonomy is configured on the agent row before and after. `ticketAutonomousWrites` keeps its meaning and is not reused |
| AI reply disclosure wording | Settings → Ticketing → Email (`AiReplyDisclosureCard`), above `InboundEmailCard` | Partner only, with no org override (it is the MSP's voice). The card says so | `resolveAiReplyDisclosure(partner, locale)` | 0 → 1. A new concept, so there is nothing to remove |

## Registration (tenancy-rls.md)

| List | Change | Why |
|---|---|---|
| `ticket_email_inbound.loop_headers` (Task 4) | RLS is already covered by the `PARTNER_TENANT_TABLES` row `['ticket_email_inbound', 'partner_id']` (`rls-coverage.integration.test.ts:372`). The table has no `org_id`, so it is absent from `CORE_ORG_CASCADE_DELETE_ORDER`, `orgMergeRegistry.ts` and `CORE_TENANT_EXPORT_POLICY` (VERIFIED: no entry names the table). Re-grep at implementation time: `rg -n "ticket_email_inbound" apps/api/src/services/tenant*.ts apps/api/src/services/orgMerge*.ts` | jsonb column on a partner-axis table |
| `ticket_comments_ai_note_purpose_chk` (Task 4) | widened to add `'reply'` | `ticket_comments` has no `org_id` and is in no export list (W04 VERIFIED) |
| `ticket_drafts.edited_body` (Task 4 migration, used in Task 9) | add `edited_body` to `ticket_drafts`' `included` list in `CORE_TENANT_EXPORT_POLICY` (`services/tenantExportPolicyRegistry.ts`). It is plain customer-facing text, like `content`. `ticket_drafts` is already in `CORE_ORG_CASCADE_DELETE_ORDER` and has a `custom` merge policy (`orgMergeRegistry.ts:423`), so neither list changes | column on an org-cascade table; `tenant-export-policy.integration.test.ts` |
| New tables | none | — |
| `services/ticketChildWriters.ts` `TICKET_CHILD_WRITERS` | add `releaseTicketReply` and `offerReviewReply` (they write `ticket_drafts`) as `ticket-first` writers in draft→ticket order | `ticketChildWriters.contract.test.ts` |
| `__tests__/parkedFanout.contract.test.ts` | run it. Task 6 reads device names for a ticket's merge set. If the contract discovers the file, classify it `EXEMPT` with the reason "single-ticket read keyed by the merge set's own device ids; selects no fleet" | contract discovery |
| `caughtQuerySavepoint`, `dbTransactionPromiseAll`, `processLocalCaches` contracts | run them; add no new caches and no `Promise.all` around savepoints | contract discovery |

---

### Task 0: Preflight

- [ ] **Step 1: Verify that upstream has merged.** Each line must print a match. Stop and report if one does not.

```bash
# from the repo root
rg -n "edit_similarity|source_draft_id" apps/api/src/db/schema/ticketDrafts.ts apps/api/src/db/schema/portal.ts  # W01
rg -n "requester_verification" apps/api/src/db/schema/portal.ts                                                  # W03
rg -n "ai_note_purpose" apps/api/src/db/schema/portal.ts                                                         # W04
rg -n "TICKET_REPLY_INTENT_ACTION|createTicketReplyIntent|screenReplyAlwaysHuman|registerTicketReplyTools" apps/api/src packages/shared/src  # W06
```

- [ ] **Step 2: Record which #12268 W1 tasks have merged.** Run `rg -n "requesterReplyAddress|GraphRecipientMismatchError|reply_to_address" apps/api/src` and record the result in the PR body. Task 5 handles both states.
- [ ] **Step 3: Choose the migration name.** Run `ls apps/api/migrations/*.sql | tail -3`. The W00 C1 slot is `2027-02-05-135000-ticket-reply-review-send.sql`. If main is already past `2027-02-05-135000`, rename the file to sort after the newest one.

---

### Task 1: `ticketReplyMode`, org-row-only

**Files:**
- Modify: `packages/shared/src/validators/aiAgents.ts:197-222` (`triggersFields`, and the `aiAgentTriggersSchema` default)
- Modify: `packages/shared/src/types/aiAgents.ts:579` (`AiAgentTriggers.ticketReplyMode`, with a docstring modelled on `ticketAutonomousWrites`) and `:1100` (preview `triggers.ticketReplyMode`)
- Modify: `apps/api/src/services/aiAgents/effectivePolicy.ts:192-198` (no-org fast path) and `:286` (general merge)
- Modify: `apps/api/src/services/aiAgents/agentPreview.ts:138`
- Create: `apps/api/src/services/aiAgents/ticketReplyMode.ts`
- Test: `packages/shared/src/validators/aiAgents.test.ts`, `apps/api/src/services/aiAgents/effectivePolicy.test.ts`, `apps/api/src/services/aiAgents/ticketReplyMode.test.ts`

**Interfaces:**
- Produces: `triggersFields.ticketReplyMode: z.enum(['draft', 'review'])`. The transform defaults it to `'draft'`.
- Produces: in `mergeAgentPolicies`, `effective.triggers.ticketReplyMode = org?.triggers.ticketReplyMode === 'review' ? 'review' : 'draft'`. The no-org path always gives `'draft'`.
- Produces: `export async function resolveTicketReplyMode(orgId: string): Promise<{ mode: 'draft' | 'review'; agentId: string | null; reason: 'ok' | 'mode_draft' | 'agent_off' | 'circuit_open' | 'kill_switch' | 'no_agent' }>`.
  - It reads `resolveEffectiveAgentSystem(orgId, 'helpdesk')`, `isCircuitOpen(orgId, agentId)` (`agentCircuit.ts:319`) and `readAiKillState()`.
  - Any error gives `{ mode: 'draft' }`; it never throws.
  - It joins a held system context, or opens one, as `graduationService.ts:159` does.

- [ ] **Step 1: Write the failing tests**

```ts
// effectivePolicy.test.ts
it('ticketReplyMode: a partner baseline of review never applies', () => {
  const partner = policy({ triggers: { ...base.triggers, ticketReplyMode: 'review' } });
  expect(mergeAgentPolicies(partner, null).effective.triggers.ticketReplyMode).toBe('draft');
  expect(mergeAgentPolicies(partner, policy({})).effective.triggers.ticketReplyMode).toBe('draft');
});
it('ticketReplyMode: only the org row turns review on', () => {
  const org = policy({ triggers: { ...base.triggers, ticketReplyMode: 'review' } });
  expect(mergeAgentPolicies(policy({}), org).effective.triggers.ticketReplyMode).toBe('review');
});
// aiAgents.test.ts (shared)
it('rejects auto as a ticketReplyMode value and defaults to draft', () => {
  expect(aiAgentTriggersPatchSchema.safeParse({ ticketReplyMode: 'auto' }).success).toBe(false);
  expect(aiAgentTriggersSchema.parse({}).ticketReplyMode).toBe('draft');
});
// ticketReplyMode.test.ts
it.each([
  ['circuit_open', { circuitOpen: true }], ['kill_switch', { killed: true }],
  ['agent_off', { mode: 'off' }], ['mode_draft', { replyMode: 'draft' }],
])('resolves draft when %s', async (reason, over) => {
  arrange(over);
  expect(await resolveTicketReplyMode(ORG)).toEqual({ mode: 'draft', agentId: AGENT, reason });
});
it('resolves draft, not a throw, when the policy read fails', async () => {
  h.resolveEffectiveAgentSystem.mockRejectedValueOnce(new Error('db down'));
  expect((await resolveTicketReplyMode(ORG)).mode).toBe('draft');
});
```

- [ ] **Step 2: Run, expect FAIL.** `cd packages/shared && npx vitest run src/validators/aiAgents.test.ts`; `cd apps/api && npx vitest run src/services/aiAgents/effectivePolicy.test.ts src/services/aiAgents/ticketReplyMode.test.ts`
- [ ] **Step 3: Implement.** Put `ticketReplyMode` beside `ticketAutonomousWrites` in both merge branches, with a comment citing W00 C7.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit:** `git add <every path in this task's Files list> && git commit -m "feat(ai-agents): org-row-only ticketReplyMode (draft | review)"`

---

### Task 2: Reply mode control on the agent page

**Files:**
- Modify: `apps/web/src/components/settings/aiAgents/agentDraft.ts:168,217,332` (field, load, save)
- Modify: `apps/web/src/components/settings/aiAgents/steps/WhatItDoesStep.tsx:94-111`. Add a two-option radio under the autonomous-writes checkbox, with `disabled={draft.ownerScope !== 'organization'}` and test ids `ai-agent-ticket-reply-mode-draft` / `-review`.
- Modify: `apps/web/src/components/settings/aiAgents/AgentSummaryCard.tsx:154`
- Modify: `apps/web/src/locales/*/settings.json` (8 files): `aiAgentsPage.fields.{ticketReplyMode,ticketReplyModeDraft,ticketReplyModeReview,ticketReplyModeHint}`, `aiAgentsPage.summary.runsWhen.ticketReplyReview`
- Test: `agentDraft.test.ts`, `steps/WhatItDoesStep.test.tsx` (create it if absent), `AgentSummaryCard.test.tsx`

English copy:
- Label: "Customer replies".
- Options: "Draft for a technician to send" and "Send as the AI assistant after a technician approves".
- Hint: "Org only. A technician approves every reply. The customer is told an AI assistant wrote it."

- [ ] **Step 1: Write the failing tests:**
  - `agentDraft` round-trips `ticketReplyMode: 'review'` into the PATCH body.
  - On a partner-scope draft the radio is disabled.
  - Choosing review calls `patch({ ticketReplyMode: 'review' })`.
  - The summary shows the review line.
- [ ] **Step 2: Run, expect FAIL.** `cd apps/web && npx vitest run src/components/settings/aiAgents/agentDraft.test.ts src/components/settings/aiAgents/steps/WhatItDoesStep.test.tsx src/components/settings/aiAgents/AgentSummaryCard.test.tsx`
- [ ] **Step 3: Implement.** The form's existing Save is unchanged.
- [ ] **Step 4: Run, expect PASS.** Add `cd apps/web && npx vitest run src/locales`.
- [ ] **Step 5: Commit:** `git add <every path in this task's Files list> && git commit -m "feat(web): reply mode control on the helpdesk agent"`

---

### Task 3: The disclosure line: partner wording behind a locked prefix

**Files:**
- Create: `packages/shared/src/validators/aiReplyDisclosure.ts` (+ `.test.ts`), exported from the validators barrel
- Modify: `apps/api/src/routes/orgs.ts:1043-1047`: `ticketing: z.object({ inbound: …, aiReplies: aiReplyDisclosureSettingsSchema.optional() })`. When `line` changes, the PATCH handler increments `ticketing.aiReplies.revision` server-side. The client never sends `revision`.
- Modify: `apps/api/src/services/ticketConfigService.ts` (return `aiReplies` for the card)
- Create: `apps/api/src/services/ticketReply/disclosure.ts` (+ test)
- Create: `apps/web/src/components/settings/AiReplyDisclosureCard.tsx` (+ test), mounted in `TicketingSettingsTabs.tsx:144-150` above `InboundEmailCard`
- Modify: `apps/web/src/locales/*/settings.json` (8 files): `ticketing.aiReplyDisclosure.{title,description,label,placeholder,orgNote,save,lockedPrefix}`

**Interfaces:**
- Produces: `aiReplyDisclosureSettingsSchema = z.object({ line: z.string().trim().min(20).max(250).refine(plainSentence).nullable().optional() }).strict()`.
  - `plainSentence` refuses a newline, any `http(s)://` or `www.`, and `{{`.
  - `null` or an absent value means the default.
- Produces: `AI_REPLY_DISCLOSURE_DEFAULTS: Record<SupportedLocale, { prefix: string; line: string }>` for all 8 locales.
  - In `en`, prefix is `AI assistant` and line is `{partner_name} uses an AI assistant to answer routine requests. Reply to this message to reach our team.`
  - `AI_REPLY_DISCLOSURE_DEFAULT_VERSION = 1`. A contract test pins the defaults' sha256 beside it, so editing a default fails until the version is bumped.
- Produces: `resolveAiReplyDisclosure(partner: { name: string; settings: unknown }, locale: SupportedLocale): { disclosureLine: string; disclosureVersion: string }`.
  - `disclosureLine` is `${prefix} · ${line}`, with `{partner_name}` substituted. It is at most 300 code points (W06's `AI_REPLY_DISCLOSURE_MAX_CHARS`). Partner names longer than that are cut.
  - `disclosureVersion` is `String(AI_REPLY_DISCLOSURE_DEFAULT_VERSION)` for the default, otherwise `String(1000 + revision)`. It is a string because W06's `TicketReplyIntentArguments.disclosureVersion` is one (W00 C8).
- Decision: the partner words the sentence, and the code owns the prefix and its position.
  - A partner who writes "Thanks!" still ships "AI assistant · Thanks!". The locked `AI assistant` prefix is the disclosure.
  - The locale comes from `resolveRecipientLocale({ orgId, partnerId })` (`services/recipientLocale.ts:46`). Requesters are not users, so the org's language decides, then the partner's.

- [ ] **Step 1: Write the failing tests**

```ts
it('rejects blank, short, URL, newline and template tokens', () => {
  for (const line of ['', 'x', 'see https://example.com for help today', 'two\nlines of disclosure text', 'Hi {{ticket_number}} from our team'])
    expect(aiReplyDisclosureSettingsSchema.safeParse({ line }).success).toBe(false);
});
it('always carries the locked prefix, whatever the partner wrote', () => {
  const d = resolveAiReplyDisclosure({ name: 'Acme IT', settings: { ticketing: { aiReplies: { line: 'Thanks for writing in to the team!', revision: 3 } } } }, 'en');
  expect(d).toEqual({ disclosureLine: 'AI assistant · Thanks for writing in to the team!', disclosureVersion: '1003' });
});
it('default line names the partner and is version 1', () => {
  expect(resolveAiReplyDisclosure({ name: 'Acme IT', settings: {} }, 'en')).toEqual({
    disclosureLine: 'AI assistant · Acme IT uses an AI assistant to answer routine requests. Reply to this message to reach our team.',
    disclosureVersion: '1' });
});
it('has a default for every supported locale, and the defaults hash is pinned', () => {
  expect(Object.keys(AI_REPLY_DISCLOSURE_DEFAULTS).sort()).toEqual([...SUPPORTED_LOCALES].sort());
  expect(sha256(canonicalJson(AI_REPLY_DISCLOSURE_DEFAULTS))).toBe(PINNED_DEFAULTS_HASH); // bump AI_REPLY_DISCLOSURE_DEFAULT_VERSION when this changes
});
it('the composed content round-trips W06 vectors', () => {
  const d = resolveAiReplyDisclosure({ name: 'Acme IT', settings: {} }, 'en');
  expect(composeAiReplyContent('Which printer?', d.disclosureLine).endsWith(d.disclosureLine)).toBe(true);
});
// routes/orgs.test.ts
it('inbound save preserves ticketing.aiReplies; a line change bumps revision server-side', async () => { /* */ });
```

- [ ] **Step 2: Run, expect FAIL.** `cd packages/shared && npx vitest run src/validators/aiReplyDisclosure.test.ts`; `cd apps/api && npx vitest run src/services/ticketReply/disclosure.test.ts src/routes/orgs.test.ts -t "aiReplies"`
- [ ] **Step 3: Implement.** The card has:
  - one input, with the locked prefix shown read-only before it;
  - a page Save through `runAction` (`PATCH /partners/me` with `ticketing.aiReplies`);
  - the note "Applies to every organization";
  - test ids `ai-reply-disclosure-card`, `ai-reply-disclosure-line` and `ai-reply-disclosure-save`.

  It renders only when `canManagePartnerTicketing`.
- [ ] **Step 4: Run, expect PASS.** Add `cd apps/web && npx vitest run src/components/settings/AiReplyDisclosureCard.test.tsx src/components/settings/TicketingSettingsTabs.test.tsx src/lib/__tests__/no-silent-mutations.test.ts`.
- [ ] **Step 5: Commit:** `git add <every path in this task's Files list> && git commit -m "feat(ticketing): partner-worded AI reply disclosure with a locked prefix"`

---

### Task 4: Migration: keep loop facts at intake, add a `reply` note purpose

`ticket_email_inbound.raw` is provider-shaped: Mailgun stores the form body and Graph stores two ids (`types.ts`, `outboundMarker` docstring), so the loop checks cannot be re-run from it. Decision: persist the normalized loop signals at intake, as one versioned jsonb column on the inbound row.

**Files:**
- Create: `apps/api/migrations/2027-02-05-135000-ticket-reply-review-send.sql`
- Modify: `apps/api/src/db/schema/emailInbound.ts` (`loopHeaders: jsonb('loop_headers').$type<InboundLoopFacts | null>()`)
- Create: `apps/api/src/services/inboundEmail/loopFacts.ts` (+ test)
- Modify: `apps/api/src/services/inboundEmail/inboundEmailService.ts:70-84` (`logInbound`) and `:115-129` (`logInboundFailedDurable`): write `loopHeaders: loopFactsOf(n)`
- Modify: `packages/shared/src/types/ticketWork.ts` (`AI_NOTE_PURPOSES` gains `'reply'`) and the Drizzle CHECK mirror, if W04 modelled one
- Test: `apps/api/src/services/inboundEmail/inboundEmailService.test.ts`, `apps/api/src/db/migrationRlsScope.test.ts`

```sql
SELECT set_config('breeze.scope', 'system', true);
ALTER TABLE ticket_email_inbound ADD COLUMN IF NOT EXISTS loop_headers jsonb;
COMMENT ON COLUMN ticket_email_inbound.loop_headers IS 'W07: normalized loop signals {v:1,...}; NULL = ingested before W07 (treated as unknown).';
ALTER TABLE ticket_comments DROP CONSTRAINT IF EXISTS ticket_comments_ai_note_purpose_chk;
ALTER TABLE ticket_comments ADD CONSTRAINT ticket_comments_ai_note_purpose_chk
  CHECK (ai_note_purpose IS NULL OR (ai_note_purpose IN ('triage', 'findings', 'result', 'reply') AND origin_principal_kind = 'ai_agent'));
ALTER TABLE ticket_drafts ADD COLUMN IF NOT EXISTS edited_body text; -- Task 9
```

**Interfaces:**
- Produces: `export interface InboundLoopFacts { v: 1; autoSubmitted: string | null; precedence: string | null; xLoop: string | null; returnPath: string | null; outboundMarker: string | null; messageId: string | null; from: string }`. Each string is capped at 256 characters.
- Produces: `loopFactsOf(n: NormalizedInboundEmail): InboundLoopFacts`.
- Produces: `aiReplyLoopReason(facts: InboundLoopFacts | null, inboundDomain: string | undefined): string | null`.
  - `null` facts give `'facts_missing'`.
  - Otherwise it returns the first rule that fires among `ticketCreationLoopReason`, `ownOutboundReason` and `autoresponseSuppressionReason` (`loopPrevention.ts:146,220,13`), evaluated on `{ ...facts, provider: 'mailgun', to: '', subject: '', text: '' }`. These are the autoresponder's own rules, reused unchanged.
- Produces: `loadLatestCustomerInbound(tx: DbTx, ticketId: string): Promise<{ fromAddress: string | null; text: string | null; facts: InboundLoopFacts | null } | null>`.
  - It returns the newest `ticket_email_inbound` row for the ticket with `parse_status IN ('created','matched')`, plus that message's comment text, for W06's `latestCustomerMessage`.
  - It returns `null` when the ticket has no inbound mail (portal or technician tickets).

- [ ] **Step 1: Write the failing tests**

```ts
it('loop facts round-trip through both insert sites', async () => {
  await processInboundEmail(msg({ autoSubmitted: 'auto-generated', xLoop: 'gw', precedence: 'bulk' }));
  expect(insertedRow('ticket_email_inbound').loopHeaders).toEqual(expect.objectContaining({ v: 1, autoSubmitted: 'auto-generated', xLoop: 'gw', precedence: 'bulk' }));
  forceWorkFailure(); await processInboundEmail(msg({ outboundMarker: '1' }));
  expect(lastFailedRow().loopHeaders.outboundMarker).toBe('1');
});
it.each([
  [{ autoSubmitted: 'auto-generated' }, 'auto-submitted'], [{ precedence: 'list' }, 'precedence'],
  [{ xLoop: 'gw' }, 'x-loop'], [{ outboundMarker: '1' }, 'outbound-marker'],
  [{ from: 'no-reply@example.com' }, 'system-sender'], [{ returnPath: '<>' }, 'null-return-path'],
])('aiReplyLoopReason %o -> %s', (over, reason) => {
  expect(aiReplyLoopReason({ ...clean, ...over }, 'tickets.example.com')).toBe(reason);
});
it('missing facts are a loop reason, never a pass', () => {
  expect(aiReplyLoopReason(null, undefined)).toBe('facts_missing');
});
it('caps stored header text at 256 chars', () => {
  expect(loopFactsOf(msg({ xLoop: 'x'.repeat(5000) })).xLoop).toHaveLength(256);
});
```

- [ ] **Step 2: Run, expect FAIL.** `cd apps/api && npx vitest run src/services/inboundEmail/loopFacts.test.ts src/services/inboundEmail/inboundEmailService.test.ts`
- [ ] **Step 3: Implement.** Then run `pnpm db:migrate && pnpm db:check-drift`, and `cd apps/api && npx vitest run src/db/migrationRlsScope.test.ts`.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit:** `git add <every path in this task's Files list> && git commit -m "feat(inbound-email): keep normalized loop signals; reply note purpose"`

---

### Task 5: One recipient seam, and the Graph pin flag

The AI gate and the notify worker must agree on which address the lane would actually send to. Today that is `ticket.submitterEmail` (`ticketNotifyWorker.ts:550,627`). #12268 W1 Task 1 changes it to the stored Reply-To, and W1 Task 3 adds the Graph recipient replace. This task gives each of those facts a single source, so this wave works whether or not W1 has merged.

**Files:**
- Create: `apps/api/src/services/ticketMailbox/customerReplyRecipient.ts` (+ test)
- Modify: `apps/api/src/jobs/ticketNotifyWorker.ts:550,627` (use `customerReplyRecipient`)
- Modify: `apps/api/src/services/ticketMailbox/graphReplySender.ts` (add `GRAPH_REPLY_RECIPIENTS_PINNED`)
- Test: `customerReplyRecipient.test.ts`, `graphReplySender.test.ts`, `src/jobs/ticketNotifyWorker.graphFork.test.ts`

**Interfaces:**
- Produces: `customerReplyRecipient(ticket: { id: string; submitterEmail: string | null }): Promise<string | null>`.
  - If #12268 W1 Task 1 has merged, it returns `requesterReplyAddress(ticket)`. Otherwise it returns `ticket.submitterEmail`. The result is lower-cased.
  - If W1 merges later, it changes only this function (W00 C10). Whichever of this wave and #12268 W1 lands first owns the function.
- Produces: `export const GRAPH_REPLY_RECIPIENTS_PINNED: boolean`. It is `true` only if #12268 W1 Task 3 has merged, meaning `sendThreadedReply` takes `opts.to` and checks the PATCH echo. Otherwise it is `false`.
- Produces: `aiReplyChannelHold(ticket): Promise<'reply_channel_unpinned' | null>`. It returns `'reply_channel_unpinned'` when `resolveOutboundMailbox(ticket.id, ticket.partnerId)` is non-null and `!GRAPH_REPLY_RECIPIENTS_PINNED`.

- [ ] **Step 1: Write the failing tests**

```ts
it('holds on a connected mailbox while recipients are not pinned', async () => {
  h.resolveOutboundMailbox.mockResolvedValue({ tenantId: 't', mailbox: 'support@example.com', originalMessageId: 'm1' });
  setPinned(false); expect(await aiReplyChannelHold(TICKET)).toBe('reply_channel_unpinned');
  setPinned(true);  expect(await aiReplyChannelHold(TICKET)).toBeNull();
});
it('the pinned flag is truthful: when true, the PATCH carries exactly one To and no Cc/Bcc', async () => {
  if (!GRAPH_REPLY_RECIPIENTS_PINNED) return expect(GRAPH_REPLY_RECIPIENTS_PINNED).toBe(false);
  await sendThreadedReply(T, 'm1', '<p>x</p>', { to: 'requester@example.com' } as never);
  const patch = JSON.parse(fetchCalls().find((c) => c.method === 'PATCH')!.body);
  expect(patch.toRecipients).toEqual([{ emailAddress: { address: 'requester@example.com' } }]);
  expect(patch.ccRecipients).toEqual([]); expect(patch.bccRecipients).toEqual([]);
});
it('customerReplyRecipient lower-cases and is what the worker sends to on both lanes', async () => { /* graphFork + platform */ });
```

The second test is the control on the flag: setting the flag to `true` without the W1 code makes it fail.

- [ ] **Step 2: Run, expect FAIL.** `cd apps/api && npx vitest run src/services/ticketMailbox/customerReplyRecipient.test.ts src/services/ticketMailbox/graphReplySender.test.ts src/jobs/ticketNotifyWorker.graphFork.test.ts`
- [ ] **Step 3: Implement.** The worker change is a pure refactor: the existing graphFork and leak tests stay green unchanged.
- [ ] **Step 4: Run, expect PASS.** Add `src/jobs/ticketNotifyWorker.leak.test.ts src/jobs/ticketNotifyWorker.test.ts`.
- [ ] **Step 5: Commit:** `git add <every path in this task's Files list> && git commit -m "refactor(ticketing): single customer-reply recipient seam; Graph pin flag"`

---

### Task 6: The release gate `evaluateAiReplyRelease`

**Files:**
- Create: `apps/api/src/services/ticketReply/releaseGate.ts` (+ `releaseGate.test.ts`)
- Create: `apps/api/src/services/ticketReply/replyLimits.ts` (+ test): the C10 constants and the two count queries
- Modify: `packages/shared/src/types/ticketReply.ts`: append the W00 C9 codes to `TICKET_REPLY_HOLD_CODES`, and extend W06's order-pinning test with them

**Interfaces:**
- Produces: `export const MAX_CONSECUTIVE_AI_REPLIES = 2; export const AI_REPLIES_PER_REQUESTER_PER_DAY = 6; export const AI_REPLIES_PER_ORG_PER_DAY = 200;`
- Produces:

```ts
export type ReleaseGateResult = { ok: true; recipient: string } | { ok: false; hold: TicketReplyHoldCode; detail: string };
export async function evaluateAiReplyRelease(tx: DbTx, input: {
  intent: { id: string; orgId: string; status: string; decidedByUserId: string | null; decidedVia: string | null; arguments: TicketReplyIntentArguments; createdAt: Date };
  ticket: LockedTicketRow; draft: { id: string; content: string; replyClass: TicketReplyClass | null; state: string; intentId: string | null };
  body: string; content: string;
}): Promise<ReleaseGateResult>;
```

The checks run in this order, and the first failure wins. Cheap, permanent refusals come first and the counted limits last, so a count never masks a refusal.

1. **`reply_intent_invalid`** when any of these holds:
   - `draft.intentId !== intent.id`, or the draft is not `active`;
   - `computeReplyContentDigest(content) !== arguments.contentDigest`;
   - `arguments.ticketId !== ticket.id`, or `intent.orgId !== ticket.orgId`;
   - the decider is not human (`decidedVia ∉ TICKET_REPLY_HUMAN_DECIDED_VIA`);
   - the approver no longer holds `tickets:write` on the ticket's org and site. Resolve this with the permission check `getScopedTicketOr404` uses, rebuilt for `decidedByUserId`.

   The W06 trigger re-checks the database side on insert. This app-side copy exists so the outcome is a clean hold, not a 23514.
2. **`reply_mode_inactive`** (W00 C9) when `resolveTicketReplyMode(ticket.orgId).mode !== 'review'`, or when its `agentId` is not the run's agent.
3. **`reply_class_not_allowed`** when `replyClass` is null or `other`. Decision: review cards exist only for `UNATTENDED_ELIGIBLE_REPLY_CLASSES`, and `other` stays a technician draft, as the spec table says.
4. **The W06 screen.** Call `screenReplyAlwaysHuman({ subject, body: ticket.description, latestCustomerMessage, draft: body, requesterVerification, requesterPartyCount, deviceNames })`. W07 supplies two of its inputs:
   - `requesterPartyCount` is the number of distinct lower-cased `submitter_email` values across the ticket and every ticket with `merged_into_ticket_id = ticket.id`;
   - `deviceNames` is the display names and hostnames of every device linked to that set.

   The screen returns `reply_requester_unverified`, `reply_sensitive_topic` or `reply_multi_requester_ticket`.
5. **`reply_requester_unverified`**, also when the newest customer inbound row's lower-cased `fromAddress` differs from the requester. That covers the case where a Cc'd participant's message triggered the run.
6. **`reply_recipient_mismatch`** when `arguments.recipientEmail !== lower(ticket.submitterEmail)`, or when `await customerReplyRecipient(ticket) !== arguments.recipientEmail`.
7. **`reply_channel_unpinned`** (W00 C9) when `aiReplyChannelHold(ticket)` returns it.
8. **`reply_content_disallowed`** (W00 C9) when the content contains any `http(s)://` URL other than the ticket's portal link (`resolveCommentNotificationPortalHref`), or any `data:` URI. Length is already enforced by `composeAiReplyContent`.
9. **`reply_loop_suspected`** when the ticket has inbound mail and `aiReplyLoopReason(latest.facts, inboundDomain)` is non-null.
10. **`reply_consecutive_limit`** when at least `MAX_CONSECUTIVE_AI_REPLIES` live rows with `reply_intent_id IS NOT NULL` are newer than the newest live public comment with `origin_principal_kind = 'user'` on the ticket (or than ticket creation, if there is none). The ticket row lock held by the caller serialises this count.
11. **`reply_daily_cap`**. The caller holds `pg_advisory_xact_lock(hashtext('ticket_ai_reply_cap'), hashtext(org_id))`. Count live AI replies on the org's tickets in the last 24 h and hold at ≥ 200. Count those whose ticket has the same lower-cased `submitter_email` and hold at ≥ 6.

`reply_claim_unsupported` is not checked in `review`: a person reads the free text (spec §4.4). W08 enforces it for assembled text.

- [ ] **Step 1: Write the failing tests** (Drizzle mocked; one case per code, plus the order)

```ts
it.each(HOLD_CASES)('%s holds', async (code, arrange) => {
  arrange(); expect(await evaluateAiReplyRelease(tx, input())).toMatchObject({ ok: false, hold: code });
});
it('reply-to mismatch holds', async () => {
  h.customerReplyRecipient.mockResolvedValue('webform-relay@example.com');
  expect((await evaluateAiReplyRelease(tx, input())).hold).toBe('reply_recipient_mismatch');
});
it('a Cc participant as the newest inbound sender holds as unverified', async () => {
  h.loadLatestCustomerInbound.mockResolvedValue({ fromAddress: 'colleague@example.com', text: 'any update?', facts: clean });
  expect((await evaluateAiReplyRelease(tx, input())).hold).toBe('reply_requester_unverified');
});
it('a machine decider is reply_intent_invalid', async () => {
  expect((await evaluateAiReplyRelease(tx, input({ decidedVia: 'policy', decidedByUserId: null }))).hold).toBe('reply_intent_invalid');
});
it('class other is never a review send', async () => {
  expect((await evaluateAiReplyRelease(tx, input({ replyClass: 'other' }))).hold).toBe('reply_class_not_allowed');
});
it('passes the merge set to the W06 screen', async () => {
  await evaluateAiReplyRelease(tx, input());
  expect(h.screenReplyAlwaysHuman).toHaveBeenCalledWith(expect.objectContaining({ requesterPartyCount: 2, deviceNames: ['PRN-01', 'prn-01.example.local'] }));
});
it('earlier refusals win over counted limits', async () => {
  arrangeSensitive(); arrangeCapsFull();
  expect((await evaluateAiReplyRelease(tx, input())).hold).toBe('reply_sensitive_topic');
});
it('passes and returns the pinned recipient', async () => {
  expect(await evaluateAiReplyRelease(tx, input())).toEqual({ ok: true, recipient: 'requester@example.com' });
});
```

`replyLimits.test.ts` compiles each count with `PgDialect` and asserts three things: the org predicate goes through `tickets.org_id`, the window is `now() - interval '24 hours'`, and `deleted_at IS NULL`.

- [ ] **Step 2: Run, expect FAIL.** `cd apps/api && npx vitest run src/services/ticketReply/releaseGate.test.ts src/services/ticketReply/replyLimits.test.ts`; `cd packages/shared && npx vitest run src/types/ticketReply.test.ts`
- [ ] **Step 3: Implement.** Write the pure helpers first (classes, URL scan), then the reads. Every read takes `tx` and pins the org explicitly, because this runs in system scope.
- [ ] **Step 4: Run, expect PASS.** Then run `src/__tests__/parkedFanout.contract.test.ts` and classify the new file if the contract discovers it.
- [ ] **Step 5: Commit:** `git add <every path in this task's Files list> && git commit -m "feat(ticketing): ordered release gate for AI replies (C9 holds, C10 limits)"`

---

### Task 7: Prompt version, and offering a review card when a reply draft lands

**Files:**
- Create: `apps/api/src/services/aiAgents/ticketTriagePromptVersion.ts` (+ `.contract.test.ts`)
- Modify: `apps/api/src/services/aiAgents/ticketHelpdeskSubscriber.ts` (`admitTriageRun`, `:347`): pass `task: { promptVersion: TICKET_TRIAGE_PROMPT_VERSION }`, or whichever input `runService.ts:2178` reads, so that triage runs record `ai_agent_runs.prompt_version`. That column is null for triage today (`db/schema/aiAgents.ts:230-234`), and W06's `promptVersion` is defined as that column.
- Create: `apps/api/src/services/ticketReply/offerReviewReply.ts` (+ test)
- Modify: `apps/api/src/services/aiToolsTicketing.ts:1563-1573`. After `insertDraft()` returns for `kind === 'reply'`, outside its transaction, call `await runOutsideDbContext(() => offerReviewReply({ draftId: draft.id }))`. Wrap the call in a try/catch that only logs and captures, so a failed offer leaves an ordinary draft.
- Modify: `apps/api/src/services/aiToolsTicketing.ts:1544-1548`. The supersede branch also cancels the superseded draft's offered intent (`transitionIntent(intentId, 'pending_approval', 'cancelled')`, `intentService.ts:3822`).
- Modify: `apps/api/src/services/aiAgents/ticketTriageFindings.ts:370-378` (the `draft-reply` slot). Extract the draft insert from `aiToolsTicketing.ts:1527-1561` into `insertTicketDraft(tx, { orgId, ticketId, runId, kind, content, replyClass })`. The supersede-first order and the 23505 retry move with it, and the tool's draft action calls the extracted function.
- Why one approval needs this change: in shadow mode a draft row exists only after a person approves the `manage_tickets:draft` intent (`ticketTriageFindings.ts` header: "the draft row … happens later, when the minted intent actually RELEASES … after a human decides"). Review mode on top of that would cost two approvals per reply, against spec §4.7.
- **Decision:** when `resolveTicketReplyMode(run.orgId).mode === 'review'` and the proposal carries a `draftReply`, the slot does not mint a `manage_tickets:draft` intent. It writes the draft row directly with `insertTicketDraft`, inside `inSystemDbContext` with the org pinned, then calls `offerReviewReply`. The draft is internal, so the reply intent stays the only approval.
- In `draft` mode, the slot keeps today's draft intent unchanged.

**Interfaces:**
- Produces: `TICKET_TRIAGE_PROMPT_VERSION: string` (`triage-<n>`). The contract test pins `sha256(<the triage profile's system prompt text>)` beside it, so changing the prompt fails until the version is bumped. This keeps C11's `prompt_version` truthful.
- Produces: `offerReviewReply(input: { draftId: string }): Promise<{ offered: true; intentId: string } | { offered: false; reason: 'mode_draft' | 'no_prompt_version' | TicketReplyHoldCode }>`. In order:
  1. Load the draft, its run and its ticket in system scope.
  2. `resolveTicketReplyMode`. Anything other than `review` gives `mode_draft`.
  3. A null `run.promptVersion` (a run admitted before this wave) gives `no_prompt_version`.
  4. Resolve the disclosure (Task 3), then run gate checks 3–9 against `content = composeAiReplyContent(draft.content, disclosureLine)`. On a hold, mint nothing. Record the hold in the audit row `ticket.ai_reply.not_offered` with `{ draftId, hold }`, and do not add a column for it. The card reads the hold through `replyState.lastHold` (Task 9).
  5. Call `createTicketReplyIntent({ orgId, ticketId, runId: draft.runId, agentId: run.agentId, replyClass, recipientEmail, content, disclosureVersion, promptVersion: run.promptVersion, reason: 'AI reply ready for review' })`.
  6. Set `ticket_drafts.intent_id = intentId`. Lock the draft row, then the ticket, in the #3778 order.

  It is idempotent per draft: if `intent_id` already names a pending intent, that intent is returned.

- [ ] **Step 1: Write the failing tests:**
  - `offers an intent in review mode and links the draft`;
  - `draft mode offers nothing`;
  - `a run without prompt_version is not offered`;
  - `a sensitive draft is not offered and audits why`;
  - `a second call for the same draft returns the same intent`;
  - `superseding a draft cancels its offered intent`;
  - `an offer failure leaves the draft and the tool result unchanged`;
  - `review mode: the triage draft-reply slot writes the draft directly and offers it, minting no manage_tickets:draft intent`;
  - `draft mode: the slot still mints the manage_tickets:draft intent`;
  - `triage admission stamps TICKET_TRIAGE_PROMPT_VERSION`;
  - the prompt-hash contract test.
- [ ] **Step 2: Run, expect FAIL.** `cd apps/api && npx vitest run src/services/ticketReply/offerReviewReply.test.ts src/services/aiToolsTicketing.test.ts src/services/aiAgents/ticketHelpdeskSubscriber.test.ts src/services/aiAgents/ticketTriagePromptVersion.contract.test.ts`
- [ ] **Step 3: Implement.** Register `offerReviewReply` in `services/ticketChildWriters.ts`.
- [ ] **Step 4: Run, expect PASS.** Add `src/services/ticketChildWriters.contract.test.ts`.
- [ ] **Step 5: Commit:** `git add <every path in this task's Files list> && git commit -m "feat(ticketing): offer a review card for an AI reply draft"`

---

### Task 7a: A reply run after the findings

Triage is admitted today on three events: ticket create, a human public comment, and resolve (`ticketHelpdeskSubscriber.ts:432,491,550`). W04's findings and result notes are AI-origin, so none of them wakes it. Without a new lane, only the first triage pass ever drafts a reply. That pass has no findings, so in practice only `info_request` would occur and the other three classes would be unreachable.

**Files:**
- Modify: `apps/api/src/services/aiAgents/ticketHelpdeskSubscriber.ts`. Export `admitTriageAfterWork(input: { orgId: string; ticketId: string; workRunId: string; purpose: 'findings' | 'result' }): Promise<{ admitted: boolean; reason?: string }>`.
- Modify: W04's `apps/api/src/services/aiAgents/ticketWorkNotes.ts`. In `postTicketWorkFindingsNote(runId)` and `postTicketWorkResultNote(intentId)`, after the system context that wrote the note returns with `posted: true`, call `admitTriageAfterWork`. The call goes outside that context, inside its own try/catch, so a failure never undoes the note.
- Test: `ticketHelpdeskSubscriber.test.ts`, `ticketWorkNotes.test.ts`

**Interfaces:**
- `admitTriageAfterWork` runs only when `resolveTicketReplyMode(orgId).mode === 'review'`. In `draft` mode a technician reads the notes directly.
- Its dedupe key is `ticket-after-work:<workRunId>:<purpose>`, so each note purpose wakes triage at most once. A work run has one `findings` note and at most one `result` note, so it wakes triage at most twice (W00 C7).
- It calls the existing `admitTriageRun(orgId, ticketId, key, 'skip')`. The loop guard is skipped because an AI note is this lane's trigger. The bound comes from the dedupe key plus the existing per-ticket triage ceiling (`triageRunCeilingReached`, `:307`).
- The run sees the findings note the way triage sees any ticket note. It never sees raw device output (spec §6).

- [ ] **Step 1: Write the failing tests:**
  - `a findings note wakes one triage run in review mode`;
  - `the same work run and purpose never wakes a second run`;
  - `draft mode wakes nothing`;
  - `the triage ceiling still applies`;
  - `a wake failure does not fail the note`.
- [ ] **Step 2: Run, expect FAIL.** `cd apps/api && npx vitest run src/services/aiAgents/ticketHelpdeskSubscriber.test.ts -t "after work"`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.** Also run the whole subscriber file.
- [ ] **Step 5: Commit:** `git add apps/api/src/services/aiAgents/ticketHelpdeskSubscriber.ts apps/api/src/services/aiAgents/ticketHelpdeskSubscriber.test.ts apps/api/src/services/aiAgents/ticketWorkNotes.ts apps/api/src/services/aiAgents/ticketWorkNotes.test.ts && git commit -m "feat(ai-agents): findings and result notes wake one reply-drafting triage run in review mode"`

---

### Task 8: The `ticket_ai_reply` release handler, the only publisher

**Files:**
- Create: `apps/api/src/services/ticketReply/releaseReply.ts` (+ test)
- Modify: `apps/api/src/services/aiToolsTicketReply.ts`: replace W06's inert handler body with `releaseTicketReply(context.actionIntentId)`. The release worker always passes the context bag (`intentReleaseWorker.ts:1640-1660`).
- Modify: `apps/api/src/services/ticketService.ts`:
  - `AddCommentInput` gains `sourceDraftId?: string` and `aiNotePurpose?: 'reply'`. Both are accepted only together with `replyIntentId`, under W06's same validation.
  - The emit at `:2895-2902` adds `aiReplyIntentId: input.replyIntentId` to the payload when that field is set.
- Modify: `apps/api/src/services/ticketEvents.ts:51` (`ticket.commented` payload gains `aiReplyIntentId?: string`)
- Modify: `apps/api/src/jobs/intentReleaseWorker.ts:2495` (`classifyIntentReleaseFailure`). For `ticket_ai_reply`, a handler error whose prefix before `:` is a `TicketReplyHoldCode` becomes the intent's `error_code`.
- Test: `releaseReply.test.ts`, `src/jobs/intentReleaseWorker.test.ts`, `src/services/ticketEventsContract.test.ts`, `src/services/ticketService.test.ts`

**Interfaces:**
- Produces: `releaseTicketReply(intentId: string): Promise<string>`. It returns the handler's JSON string.
  - The worker has already moved the intent `approved → executing`. Its CAS is what makes the function idempotent under redelivery and under a double approval from mobile and web.
  - The function opens one `withSystemDbAccessContext` transaction and runs these steps in order:
    1. `SELECT … FOR UPDATE` the draft whose `intent_id = intentId`. Then `lockTicketForWrite(tx, ticketId)` (draft → ticket, the #3778 order). Then the org cap advisory lock.
    2. Rebuild the disclosure for `arguments.disclosureVersion`. If the partner has since changed the wording, the version differs, the digest fails, and the result is `reply_intent_invalid` with detail `disclosure_changed`. Then compute `content = composeAiReplyContent(draft.editedBody ?? draft.content, disclosureLine)`. `editedBody` is defined in Task 9.
    3. Run `evaluateAiReplyRelease`. On a hold: commit nothing else, write the audit row `ticket.ai_reply.held` with `{ intentId, hold, replyClass }`, and return `JSON.stringify({ error: \`${hold}: ${detail}\` })`. The draft stays active.
    4. On a pass, call `addTicketComment(ticketId, { content, isPublic: true, replyIntentId: intentId, sourceDraftId: draft.id, aiNotePurpose: 'reply' }, { kind: 'ai_agent', agentId, runId: draft.runId, name: agentName })`. It joins this transaction as a savepoint, and its outbox row lands in the same transaction (W06 Task 7 note 4).
    5. Consume the draft with W01's CAS shape: `state: 'consumed'`, `consumedBy: decidedByUserId`, and `outcome`, `outcomeBy`, `outcomeAt` and `editSimilarity` from `classifyDraftSend(draft.content, body)`.
    6. Write the audit row `ticket.ai_reply.sent`. The actor is the run (`actorType: 'ai_agent'`, `initiatedBy: 'ai'`, as `addAiTriageNote` does at `ticketService.ts:3027-3037`). Details are `{ intentId, commentId, runId, agentId, replyClass, mode: 'review', approvedBy, promptVersion, disclosureVersion, templateVersion: null }`. This row, together with the intent listed on the run's page, is the action-ledger entry (spec §6).
    7. Return `JSON.stringify({ sent: true, commentId })`.

- [ ] **Step 1: Write the failing tests**

```ts
it('a hold returns the code, writes no comment and leaves the draft active', async () => {
  h.gate.mockResolvedValue({ ok: false, hold: 'reply_loop_suspected', detail: 'x-loop' });
  expect(JSON.parse(await releaseTicketReply(I)).error).toMatch(/^reply_loop_suspected:/);
  expect(h.addTicketComment).not.toHaveBeenCalled(); expect(h.draftUpdate).not.toHaveBeenCalled();
});
it('publishes through addTicketComment with the intent, source draft and reply purpose', async () => {
  await releaseTicketReply(I);
  expect(h.addTicketComment).toHaveBeenCalledWith(TICKET, expect.objectContaining({ isPublic: true, replyIntentId: I, sourceDraftId: D, aiNotePurpose: 'reply', content: V.content }), expect.objectContaining({ kind: 'ai_agent', runId: RUN }));
});
it('records sent_unedited vs sent_edited with the approver as outcome_by', async () => { /* both */ });
it('takes draft, then ticket, then the cap lock, in that order', async () => { expect(h.order).toEqual(['draft', 'ticket', 'cap']); });
it('a changed partner disclosure invalidates an approved but unreleased intent', async () => { /* disclosure_changed */ });
// ticketService.test.ts
it('the ticket.commented event for an AI reply carries aiReplyIntentId', async () => { /* emit payload */ });
it('aiNotePurpose or sourceDraftId without replyIntentId is 400 REPLY_INTENT_NOT_ALLOWED', async () => { /* */ });
// intentReleaseWorker.test.ts
it('ticket_ai_reply hold prefix becomes error_code', () => {
  expect(classifyIntentReleaseFailure('ticket_ai_reply', 'reply_daily_cap: org cap')).toMatchObject({ errorCode: 'reply_daily_cap' });
});
```

- [ ] **Step 2: Run, expect FAIL.** `cd apps/api && npx vitest run src/services/ticketReply/releaseReply.test.ts src/services/ticketService.test.ts -t "AI reply|aiNotePurpose" src/jobs/intentReleaseWorker.test.ts -t "ticket_ai_reply" src/services/ticketEventsContract.test.ts`
- [ ] **Step 3: Implement.** Register the writer in `ticketChildWriters.ts`. Replace W06's `the W06 release handler refuses and writes nothing` test in `aiToolsTicketReply.registration.test.ts` with `the release handler delegates to releaseTicketReply`. Invert the assertion; do not delete it.
- [ ] **Step 4: Run, expect PASS.** Add `src/services/ticketChildWriters.contract.test.ts src/jobs/intentReleaseWorker.durable.contract.test.ts src/services/aiToolsTicketReply.registration.test.ts`.
- [ ] **Step 5: Commit:** `git add <every path in this task's Files list> && git commit -m "feat(ticketing): release path for reviewed AI replies"`

---

### Task 9: "Send as AI assistant" on the ticket

**Files:**
- Modify: `apps/api/src/routes/tickets/aiDrafts.ts`. The list at `:29-46` returns `replyState` for each reply draft. Add `POST /:id/ai-drafts/:draftId/send-as-ai` after `:48-71`, with the "Send as me" gates (`requireScope('organization','partner','system')`, `requirePermission(TICKETS_WRITE)`, `getScopedTicketOr404`) plus `requireInteractiveSession()` (`middleware/auth.ts:114`).
- Create: `apps/api/src/services/ticketReply/sendAsAi.ts` (+ test)
- Create: `apps/api/src/services/approvals/preverifiedAssurance.contract.test.ts`. It pins the callers that pass `preverifiedAssurance` to `decideApprovalRequest` to exactly `services/approvals/batchDecide.ts` and `services/ticketReply/sendAsAi.ts`, and asserts that `sendAsAi.ts` passes it only after checking `actionName === TICKET_REPLY_INTENT_ACTION` and only on the not-enforcing branch
- Migration addition (same Task 4 file): `ALTER TABLE ticket_drafts ADD COLUMN IF NOT EXISTS edited_body text;`. `ticket_drafts` is in `CORE_ORG_CASCADE_DELETE_ORDER`, so add `edited_body` to its `CORE_TENANT_EXPORT_POLICY` `included` list (`tenantExportPolicyRegistry.ts`).
- Modify: `apps/web/src/components/tickets/ticketWorkbenchTypes.ts:38` (`TicketAiDraft.replyState`)
- Modify: `apps/web/src/components/tickets/useTicketAiAssist.ts:240` (`sendAiDraftAsAi`, through `runAction`, with the step-up retry). It reuses `getApprovalAssertion` (`stores/authenticator.ts:331`) and `isStepUpRequired` / `isNoApproverDeviceError` (`lib/intentApprovals.ts:98,83`).
- Modify: `apps/web/src/components/tickets/TicketComposerZone.tsx:136-175` (the review-mode card)
- Modify: `apps/web/src/locales/*/tickets.json` (8 files): `ticketWorkbench.aiDraft.{sendAsAi,sendingAsAi,reviewHint,recipient,notApprover,heldTitle,hold.<each code>,stepUpHint,stepUpNeedsDevice}`
- Test: `sendAsAi.test.ts`, `aiDrafts.test.ts`, `TicketComposerZone.test.tsx`, `useTicketAiAssist.test.ts`

**Interfaces:**
- Produces: `replyState: { mode: 'draft' | 'review'; offeredIntentId: string | null; viewerApprovalRequestId: string | null; recipient: string | null; disclosureLine: string | null; lastHold: TicketReplyHoldCode | null }`.
  - `viewerApprovalRequestId` is the caller's own pending `approval_requests` row for the offered intent. The fan-out pool is the tool RBAC `tickets:write` plus target access (`intentService.ts:1157`), the same permission "Send as me" needs. Null means the viewer was not in that pool when the card was offered. The button is then disabled with the `notApprover` hint, and "Send as me" stays available (W00 "Decided" (d), unchanged from 2026-11-21).
  - `lastHold` is the newest failed `ticket_ai_reply` intent's `error_code` for this draft, or else the newest `ticket.ai_reply.not_offered` audit hold for it.
- Produces: `sendDraftAsAi(auth: AuthContext, ticketId: string, draftId: string, editedBody: string | undefined, ceremony: { proof?: ApprovalProof; stepUpGrantId?: string } = {}): Promise<{ sent: false; pending: true; intentId: string } | { sent: false; hold: TicketReplyHoldCode } | { sent: false; stepUpRequired: true; requiredLevel: AssuranceLevel; approvalRequestId: string }>`. It needs an interactive human session.
  - **Floor first (W00 C8, decided by Todd 2026-11-24).** Load `loadPartnerPolicy(auth.partnerId ?? null)` (`services/authenticatorPolicy.ts:37`). The partner enforces when `resolveEffectivePolicy(stored, approverAssuranceDefaultEnforceFrom()).source === 'explicit'` and `isEnforcing(stored, new Date(), row.riskTier)` (`:133-177`; `config/env.ts:170`).
  - **The decide, not enforcing, with no proof and no grant.** Call `decideApprovalRequest({ auth, id: viewerApprovalRequestId, status: 'approved', preverifiedAssurance })` (`services/approvals/decideApprovalRequest.ts:531`).
    - `preverifiedAssurance` is `resolveApprovalAssurance(row.riskTier)` (`services/authenticatorAssurance.ts:199`) with `requiredLevel = requiredAssurance(row.riskTier, stored?.floorOverrides ?? null)` and `graceDowngrade: true` when L1 is below it, so the decision's audit records the level it was taken at.
    - On every decided send, `sendDraftAsAi` writes the audit row `ticket.ai_reply.send_as_ai` with `{ intentId, ceremony: 'one_click' | 'step_up' }`, so the audit names the rule that applied (W00 C8).
    - Where the partner has not chosen to enforce step-up, this is a one-click human approval at the same permission as "Send as me". Every authorisation gate still runs, including `isAgentIntentDecideAuthorized` (`tickets:write`).
    - The precedent is the batch decide (`batchDecide.ts:325`).
    - Pass it only after checking that the row's linked intent is a `ticket_ai_reply`.
    - The result is `decided_by_user_id = <technician>`, `decided_via = 'session_tap'`, level 1: a human decision, which W06's trigger accepts.
  - **The decide, enforcing, or with a proof or a grant.** Call `decideApprovalRequest({ auth, id: viewerApprovalRequestId, status: 'approved', proof, stepUpGrantId })` with no `preverifiedAssurance`, the input `/approvals/:id/approve` builds (`routes/approvals.ts:945-1020`).
    - No proof: the decide core returns 403 `step_up_required` with `requiredLevel` before its CAS (`decideApprovalRequest.ts:1334-1346`). `sendDraftAsAi` returns `{ stepUpRequired: true, requiredLevel, approvalRequestId: viewerApprovalRequestId }`. Nothing is decided or sent.
    - A valid proof: approved at the proven level (L3 for `high`), `decided_via` the proof's factor, technician as decider.
    - A bad proof: the decide core's 401 `assertion_failed` passes through.
    - The sole-operator step-up applies when a requester decides their own intent (`decideApprovalRequest.ts:1386-1391`); an agent-run intent has no requesting user (`intentService.ts:2884`), so no new rule is needed.
    - There is no second approver.
  - **Unedited** (`editedBody` absent or equal to the offered text, `draft.edited_body ?? draft.content`): decide the viewer's approval row for the offered intent as above. Then return the release outcome. Comparing with the offered text means a step-up retry after an edit decides the new intent; it does not cancel and mint again.
  - **Edited**, in one transaction: lock the draft; cancel the offered intent with `cancelActionIntent(auth, intentId)` (an approver may cancel, `intentService.ts:3644-3660`); write `ticket_drafts.edited_body = editedBody` and clear `intent_id`.
  - **Edited**, after commit: `createTicketReplyIntent({ …, content: composeAiReplyContent(editedBody, disclosureLine) })`. It is a new digest, so it is a new intent. Then set `intent_id` and decide the viewer's row on the new intent as above.
  - **Step-up (W00 "Decided" (d)).** One click unless the partner's explicit policy enforces the row's tier. Then the ticket button asks for the same step-up the approvals inbox asks for. An edited send under that policy takes two requests. The first saves the edit, re-offers the reply and answers `step_up_required` with the new intent's `approvalRequestId`. The retry signs that row and decides it. "Send as me" never asks.
  - **DB context.** This is the trap recorded at `routes/aiAgents.ts:905-921`. `createActionIntent`'s fan-out inserts `approval_requests` rows owned by other users. Inside the requester's org-scoped request transaction, that insert dies with 42501.
    - The route therefore checks access with `getScopedTicketOr404` under the request context, then calls `runOutsideDbContext(() => sendDraftAsAi(...))`.
    - Inside, each step opens its own context: the draft lock, cancel and `edited_body` write in one `withSystemDbAccessContext` transaction with the org pinned; then `createTicketReplyIntent`, which is contextless by design; then the decide, under `withDbAccessContext(dbAccessContextFromAuth(auth))`, the way `routes/approvals.ts` calls it.
  - **No waiting.** The release runs through the normal outbox and worker path. The route returns `{ sent: false, pending: true, intentId }` at once, and the card refreshes when the ticket's `ticket.commented` event or its next poll arrives. Holding the request connection while waiting for the worker is refused.
- Route body: `{ editedBody?, proof?, stepUpGrantId? }`. `proof` and `stepUpGrantId` are parsed as `/approvals/:id/approve` parses them (`routes/approvals.ts:947-964`): a malformed value is 400. There is no re-auth field, because a `high` row tops out at L3 and only L4 needs re-auth.
- Route responses:
  - 200 `{ data: … }` for a pending send or a hold. A hold is an outcome, not an error: the card shows it and keeps "Send as me".
  - 403 `{ error: 'step_up_required', requiredLevel, approvalRequestId }`: the inbox decide's response, plus the row to sign.
  - 401 `{ error: 'assertion_failed' }` for a bad proof, as the inbox returns.
  - 409 when the draft is no longer active.
- Card, in review mode:
  - The primary button is "Send as AI assistant" (`data-testid="ticket-ai-draft-reply-send-as-ai"`), and "Send as me" becomes secondary.
  - It shows "To: <recipient>", the read-only disclosure line (`…-disclosure`) and the hint "Sent as the AI assistant, approved by you".
  - A held reply shows `…-hold` with the translated code.
  - Editing happens in the existing textarea.
  - **Step-up branch.** The first POST goes without a proof, outside `runAction`, with a `// runaction-exempt:` marker. This is the `decideIntentApproval` pattern (`lib/intentApprovals.ts:285-301,420`), so the 403 is not toasted as a failure. On `step_up_required`, run `getApprovalAssertion('/mobile/approvals', approvalRequestId)`, the call `decideIntentApproval` makes (`lib/intentApprovals.ts:386`). Then POST once more through `runAction` with `proof`.
    - No approver device (`isNoApproverDeviceError`): POST nothing more and show `stepUpNeedsDevice` (`…-step-up-needs-device`). The draft stays and "Send as me" stays.
    - A cancelled ceremony sends nothing.
    - Builder's call: the button does not spend a cached step-up grant. The route accepts one, for parity with the inbox.

- [ ] **Step 1: Write the failing tests**

```ts
it('not enforcing: unedited send decides the viewer\'s row with one click, session_tap L1 through preverifiedAssurance', async () => {
  h.policy = { source: 'explicit', enforcing: false };
  await sendDraftAsAi(techAuth, T, D, undefined);
  expect(h.decideApprovalRequest).toHaveBeenCalledWith(expect.objectContaining({ auth: techAuth, id: VIEWER_ROW, status: 'approved',
    preverifiedAssurance: expect.objectContaining({ decidedVia: 'session_tap', decidedAssuranceLevel: 1, requiredLevel: 3, graceDowngrade: true }) }));
});
it('a partner on the platform default keeps one click', async () => {
  h.policy = { source: 'platform_default', enforcing: true };
  await sendDraftAsAi(techAuth, T, D, undefined);
  expect(h.decideApprovalRequest).toHaveBeenCalledWith(expect.objectContaining({ preverifiedAssurance: expect.anything() }));
  expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'ticket.ai_reply.send_as_ai', details: expect.objectContaining({ ceremony: 'one_click' }) }));
});
it('enforcing, no proof: step_up_required with the row to sign, and nothing sent', async () => {
  h.policy = { source: 'explicit', enforcing: true };
  h.decideApprovalRequest.mockResolvedValue({ httpStatus: 403, body: { error: 'step_up_required', requiredLevel: 3 } });
  await expect(sendDraftAsAi(techAuth, T, D, undefined)).resolves.toEqual({ sent: false, stepUpRequired: true, requiredLevel: 3, approvalRequestId: VIEWER_ROW });
  expect(h.decideApprovalRequest.mock.calls[0][0]).not.toHaveProperty('preverifiedAssurance');
  expect(h.releaseTicketReply).not.toHaveBeenCalled();
});
it('enforcing, with proof: sent, decided at the proven level with the technician as decider', async () => {
  h.policy = { source: 'explicit', enforcing: true };
  await sendDraftAsAi(techAuth, T, D, undefined, { proof: L3_PROOF });
  expect(h.decideApprovalRequest).toHaveBeenCalledWith(expect.objectContaining({ auth: techAuth, id: VIEWER_ROW, proof: L3_PROOF }));
  expect(h.decideApprovalRequest.mock.calls[0][0]).not.toHaveProperty('preverifiedAssurance');
  expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ ceremony: 'step_up' }) }));
});
it('edited send under an enforcing partner: the first call re-offers and returns the new row; the proof retry decides it without a second cancel or mint', async () => {
  h.policy = { source: 'explicit', enforcing: true };
  await sendDraftAsAi(techAuth, T, D, 'Edited text for the requester.');
  await sendDraftAsAi(techAuth, T, D, 'Edited text for the requester.', { proof: L3_PROOF });
  expect(h.order).toEqual(['cancel:' + OFFERED, 'mint']);
  expect(h.decideApprovalRequest.mock.calls.map((c) => c[0].id)).toEqual([NEW_VIEWER_ROW, NEW_VIEWER_ROW]);
});
it('edited send cancels the offered intent before minting a new digest', async () => {
  await sendDraftAsAi(techAuth, T, D, 'Edited text for the requester.');
  expect(h.order).toEqual(['cancel:' + OFFERED, 'mint']);
  expect(h.createTicketReplyIntent).toHaveBeenCalledWith(expect.objectContaining({ content: composeAiReplyContent('Edited text for the requester.', DISCLOSURE) }));
});
it('a non-approver cannot send as AI', async () => { /* replyState.viewerApprovalRequestId null → 403 */ });
it('an offer-time hold returns 200 with the hold; a release-time hold reaches the card through replyState.lastHold', async () => { /* route + list */ });
it('the route answers 403 step_up_required with approvalRequestId, and 400 for a malformed proof', async () => { /* aiDrafts.test.ts */ });
it('refuses preverifiedAssurance for a row whose intent is not ticket_ai_reply', async () => { /* */ });
// preverifiedAssurance.contract.test.ts
it('only batchDecide.ts and ticketReply/sendAsAi.ts pass preverifiedAssurance', () => { /* source scan */ });
it('the route mints and decides outside the request context', async () => { expect(h.runOutsideDbContext).toHaveBeenCalled(); });
// TicketComposerZone.test.tsx
it('review mode shows Send as AI assistant with recipient and disclosure; draft mode does not', () => { /* testids */ });
// useTicketAiAssist.test.ts
it('step_up_required runs the approval ceremony on the returned row and posts once more with the proof', async () => { /* 2 POSTs, getApprovalAssertion(VIEWER_ROW) */ });
it('no approver device: no second POST, the needs-device hint shows and Send as me stays', async () => { /* */ });
```

- [ ] **Step 2: Run, expect FAIL.** `cd apps/api && npx vitest run src/services/ticketReply/sendAsAi.test.ts src/routes/tickets/aiDrafts.test.ts src/services/approvals/preverifiedAssurance.contract.test.ts`; `cd apps/web && npx vitest run src/components/tickets/TicketComposerZone.test.tsx src/components/tickets/useTicketAiAssist.test.ts src/lib/__tests__/no-silent-mutations.test.ts`
- [ ] **Step 3: Implement.** The web caller uses the CLAUDE.md `runAction` catch pattern; only the first, proofless attempt carries the `runaction-exempt` marker. If the drafts fetch parses fields explicitly, add `replyState` there: a fetch-mocked test passes even when the parser drops the field.
- [ ] **Step 4: Run, expect PASS.** Then make `sendDraftAsAi` pass `preverifiedAssurance` on the enforcing branch too, confirm `enforcing, no proof` goes red, and restore it.
- [ ] **Step 5: Commit:** `git add <every path in this task's Files list> && git commit -m "feat(tickets): send as the AI assistant in review mode, with the partner's step-up when it enforces one"`

---

### Task 10: The notify worker sends an AI reply to the pinned address, with the disclosure

**Files:**
- Modify: `apps/api/src/jobs/ticketNotifyWorker.ts`:
  - `:962-977`: branch on `event.payload.aiReplyIntentId`;
  - `:526-637`: add a sibling of `collectRequesterEmail`;
  - `:1137-1146`: the Graph call passes `to` for AI payloads.
- Create: `apps/api/src/jobs/ticketAiReplyMail.ts` (+ test). This keeps the worker from growing.
- Test: `ticketNotifyWorker.leak.test.ts`, `ticketNotifyWorker.graphFork.test.ts`, `ticketAiReplyMail.test.ts`

**Interfaces:**
- Produces: `collectAiReplyEmail(event: Extract<TicketEvent,{type:'ticket.commented'}>): Promise<EmailPayload[]>`.
  - Load the intent: `action_intents` where `id = aiReplyIntentId`, `org_id = event.orgId`, `action_name = 'ticket_ai_reply'` and `status IN ('executing', 'completed')`, and `arguments->>'ticketId' = event.ticketId`. `executing` is accepted because the event is queued while the release is still executing; a slow terminalize must not lose the email. If it is missing, throw so BullMQ retries, as it does for an uncommitted comment. After the last attempt, capture the error and send nothing.
  - Load the ticket. Set `to = arguments.recipientEmail`.
  - Re-check `customerReplyRecipient(ticket) === to`. On a mismatch, send no email, then:
    - write the audit row `ticket.ai_reply.email_withheld` with `{ intentId, reason: 'recipient_changed' }`;
    - create an in-app notification for the assignee: "An AI reply is in the portal but was not emailed";
    - capture to Sentry;
    - return `[]`.
  - Do the same when a Graph mailbox is connected and `!GRAPH_REPLY_RECIPIENTS_PINNED`, with reason `channel_unpinned`.
  - Compose with `composeLaidOutRequesterMail` (`:275`):
    - **Notice mode** (reply text off): pass `bodyBeforeCta: aiReplyDisclosureEmailHtml(disclosureLine)` (`renderPartnerEmail.ts:47`). This is a locked, escaped block, "**AI assistant** · …", that a custom partner template cannot remove.
    - **Text mode:** the appended content already ends with the disclosure line, so no second block is added.
  - The payload carries `aiReply: true`.
- The leak invariant still holds. The notice-mode path reads `action_intents`, never `ticket_comments`, so the structural check at `ticketNotifyWorker.leak.test.ts:194` stays true. Add an AI-reply branch to that test.
- `sendEmailPayloads`: an `aiReply` payload on the Graph lane calls `sendThreadedReply(target, id, html, { to: payload.to })`. That signature exists only once W1 Task 3 has merged. Until then the withhold above means an AI payload never reaches the Graph lane, and `if (payload.aiReply && !GRAPH_REPLY_RECIPIENTS_PINNED) throw` stays as a last line of defence.

- [ ] **Step 1: Write the failing tests**

```ts
it('sends an AI reply to the pinned recipient, not the lane default', async () => {
  arrangeIntent({ recipientEmail: 'requester@example.com' }); h.customerReplyRecipient.mockResolvedValue('requester@example.com');
  await handleTicketEvent(aiCommented());
  expect(sendEmailMock).toHaveBeenCalledWith(expect.objectContaining({ to: 'requester@example.com' }));
});
it('notice mode carries the locked disclosure block and never queries ticket_comments', async () => {
  await handleTicketEvent(aiCommented());
  expect(lastHtml()).toContain('AI assistant'); expect(queriedTables()).not.toContain('ticket_comments');
});
it('a custom partner template cannot drop the disclosure block', async () => { /* custom html without CTA token */ });
it('recipient changed after publish withholds the email', async () => {
  h.customerReplyRecipient.mockResolvedValue('other@example.com');
  await handleTicketEvent(aiCommented());
  expect(sendEmailMock).not.toHaveBeenCalled();
  expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'ticket.ai_reply.email_withheld' }));
});
it('graph lane refused for an AI reply when unpinned', async () => { /* withheld; sendThreadedReply not called */ });
it('an intent from another org is not honoured', async () => { /* org predicate; nothing sent */ });
```

- [ ] **Step 2: Run, expect FAIL.** `cd apps/api && npx vitest run src/jobs/ticketAiReplyMail.test.ts src/jobs/ticketNotifyWorker.leak.test.ts src/jobs/ticketNotifyWorker.graphFork.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.** Add `src/jobs/ticketNotifyWorker.test.ts`.
- [ ] **Step 5: Commit:** `git add <every path in this task's Files list> && git commit -m "feat(ticketing): AI reply mail goes to the pinned requester with the disclosure"`

---

### Task 11: The portal and the staff feed name the AI author

**Files:**
- Modify: `apps/api/src/routes/portal/tickets.ts:429-452`. Select `isAiReply: sql<boolean>\`${ticketComments.originPrincipalKind} = 'ai_agent' AND ${ticketComments.replyIntentId} IS NOT NULL\``.
- Modify: `apps/portal/src/lib/api.ts:388-410` (`TicketComment.isAiReply?: boolean`)
- Modify: `apps/portal/src/components/portal/TicketDetails.tsx:416-433`. When `c.isAiReply` is set, the author reads "AI assistant" with the badge "Replies reach your IT team" (`data-testid="ticket-comment-ai-badge"`), and no "Your IT team" badge. Hardcoded English, like its neighbours.
- Modify: the staff ticket-detail comment read in `apps/api/src/services/ticketService.ts` (the select behind the ticket detail route). Add `replyApprovedByName` by joining `action_intents.decided_by_user_id → users.name` on `reply_intent_id`.
- Modify: `apps/web/src/components/tickets/ticketConfig.ts:66` (`replyApprovedByName?: string | null`)
- Modify: `apps/web/src/components/tickets/TicketFeed.tsx`: the badge "AI assistant · approved by {name}" (`data-testid="ticket-feed-ai-reply-badge"`)
- Modify: `tickets.json` locales (8 files): `ticketFeed.aiReplyBadge`, `ticketFeed.aiReplyApprovedBy`
- Test: `routes/portal/tickets.test.ts`, `TicketDetails.test.tsx`, `TicketFeed.test.tsx`

- [ ] **Step 1: Write the failing tests:**
  - `portal labels an AI reply and drops "Your IT team"`;
  - `a technician comment keeps "Your IT team"`;
  - `staff feed shows approved by`.
- [ ] **Step 2: Run, expect FAIL.** `cd apps/api && npx vitest run src/routes/portal/tickets.test.ts -t "AI reply"`; `cd apps/portal && npx vitest run src/components/portal/TicketDetails.test.tsx`; `cd apps/web && npx vitest run src/components/tickets/TicketFeed.test.tsx`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit:** `git add <every path in this task's Files list> && git commit -m "feat(portal,tickets): show an AI-authored reply as the AI assistant"`

---

### Task 12: Mobile approves or denies a reply card

**Files:**
- Modify: `apps/api/src/routes/approvals.ts`: add `GET /:id/ticket-reply` after `GET /:id` (`:811-845`), behind the same `resolveRowLiveAuthorization`
- Create: `apps/api/src/services/ticketReply/approvalDetail.ts` (+ test)
- Create: `apps/mobile/src/screens/approvals/components/TicketReplyDetails.tsx`, `apps/mobile/src/screens/approvals/ticketReplyCopy.ts` (+ test)
- Modify: `apps/mobile/src/services/approvals.ts:101` (`isTicketReplyApproval` keyed on `actionToolName === 'ticket_ai_reply'`, and `fetchTicketReplyDetail`)
- Modify: `apps/mobile/src/screens/approvals/ApprovalScreen.tsx:470-476,495`

**Interfaces:**
- Produces: `ticketReplyApprovalDetail(intentId: string, orgId: string): Promise<{ readable: true; content: string; recipient: string; ticketNumber: string | null; replyClass: TicketReplyClass } | { readable: false }>`.
  - It re-composes the linked draft's body (`edited_body ?? content`) with the disclosure.
  - It returns `readable: false` unless `computeReplyContentDigest(content) === arguments.contentDigest`, so the approver sees exactly the bytes that will be published.
- The approval row's `actionArguments` carry only the digest, so the text comes from this endpoint.
- Mobile shows the text read-only with "To: …". Approve stays disabled while `!readable`, as with `isOperatorPlanReadable` (`ApprovalScreen.tsx:495`).
- There is no edit on mobile. The copy says "Edit on the web to change the text." Approval uses the existing decide route and its unchanged assurance ladder. The card is Tier 3, so the mobile hardware-key proof supplies L3. Only the ticket button uses the W00 C8 ticket path, which is one click unless the partner's explicit policy enforces a step-up.

- [ ] **Step 1: Write the failing tests:**
  - `detail is unreadable when the draft no longer matches the digest`;
  - `detail 404s for a row the user cannot decide`;
  - mobile: `approve is disabled while unreadable`;
  - mobile: `renders recipient and text, no edit control`;
  - `the generic decide of a ticket_ai_reply row keeps the Tier-3 ladder` (`approvals.test.ts`). Under the default policy a plain session tap is `step_up_required`, and a `mobile_hw_key` L3 proof approves. This pins that W00 C8's ticket path did not lower the generic rule.
- [ ] **Step 2: Run, expect FAIL.** `cd apps/api && npx vitest run src/services/ticketReply/approvalDetail.test.ts src/routes/approvals.test.ts -t "ticket-reply"`; `cd apps/mobile && npx vitest run src/screens/approvals/ticketReplyCopy.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.** Add `cd apps/mobile && npm run typecheck`.
- [ ] **Step 5: Commit:** `git add <every path in this task's Files list> && git commit -m "feat(mobile): approve AI reply cards"`

---

### Task 13: Real-Postgres proof (the spec §8 contracts for W07)

**Files:**
- Create: `apps/api/src/__tests__/integration/ticketAiReplyReviewSend.integration.test.ts`. Seed with W06's `seedReplyWorld` helpers.

Each case runs the real offer, decide and release path as the app role, with only the mailer mocked.

| Spec §8 contract | Test name |
|---|---|
| A `review` send records AI origin and the approver; the email and the portal show the disclosure | `review send: ai_agent origin, approver on intent, disclosure in content and email, purpose reply` |
| A third consecutive AI reply is refused; a customer message resets the count | `third consecutive reply holds reply_consecutive_limit; a portal reply resets the count` |
| An inbound automatic reply never triggers an AI reply | `auto-generated inbound and pre-W07 inbound both hold reply_loop_suspected` |
| An email from an unknown or unauthenticated sender, or from a Cc'd participant, never produces an AI reply | `created_contact requester and Cc sender both hold; no comment row` |
| An authorisation from one org cannot publish on another org's ticket | `org A intent on org B ticket: reply_intent_invalid, zero comments` |
| An AI reply does not stamp first response | `review send leaves first_response_at null` |
| (review focus 3) | `edited send cancels the offered intent; approving the old intent later publishes nothing` |
| W00 C8 approval ceremony, one click | `send-as-ai is one click for a partner on the platform default: the technician's send records decided_via session_tap and decided_by_user_id = technician, and the reply publishes` |
| W00 C8 approval ceremony, partner step-up (decided 2026-11-24) | `send-as-ai under an explicit partner policy enforcing high, without a proof: 403 step_up_required, the intent stays pending, zero comments`. The with-proof branch is pinned by Task 9's unit test and by Task 12's `mobile_hw_key` L3 approve on the same ladder. |
| (review focus 5) | `two concurrent releases on one ticket: one sends; org cap 200 holds the 201st` |
| An AI reply is not a human comment and wakes no triage run | `handleTicketCommentedEvent on an AI reply admits no run; it counts as agent activity for the loop guard` |
| An AI reply and the run's triage note coexist | `triage note and reply on one run: both rows, distinct purposes` |
| Task 9 through the real router (a mocked test cannot see the 42501) | `POST /tickets/:id/ai-drafts/:draftId/send-as-ai, edited, as an org technician: 200 pending, the new intent has fan-out rows, and the release publishes` |
| One approval per reply (spec §4.7) | `review mode: a triage pass produces a draft and an offered intent with zero manage_tickets:draft intents` |

For review focus 5, seed 200 AI comments through fixtures, then run `Promise.all` of two `releaseTicketReply` calls on separate connections.

- [ ] **Step 1: Write the suite.** It fails until Tasks 4–10 are in. If a case passes early, check that its fixture reaches the path: assert the intent's `error_code` or `status`, not only "no comment".
- [ ] **Step 2: Run.** `pnpm test-stack up`, then `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/ticketAiReplyReviewSend.integration.test.ts src/__tests__/integration/ticketAiReplyBackstop.integration.test.ts`
- [ ] **Step 3: Fix failures** in the owning task's files.
- [ ] **Step 4: Run, expect PASS.** Then `pnpm test-stack down`.
- [ ] **Step 5: Commit:** `git add <every path in this task's Files list> && git commit -m "test(ticketing): real-Postgres proof for reviewed AI replies"`

---

### Task 14: Contract suites, typecheck, docs

- [ ] **Step 1: Run the contract suites.**
  - `cd apps/api && npx vitest run src/__tests__/parkedFanout.contract.test.ts src/__tests__/caughtQuerySavepoint.contract.test.ts src/__tests__/dbTransactionPromiseAll.contract.test.ts src/__tests__/processLocalCaches.contract.test.ts src/services/ticketChildWriters.contract.test.ts src/db/migrationRlsScope.test.ts`
  - The integration export-policy suites, for `ticket_drafts.edited_body`.
  - `DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage`.
- [ ] **Step 2: Typecheck.** API (12 GB heap, check the exit code), `cd packages/shared && npm run typecheck`, `cd apps/mobile && npm run typecheck`.
- [ ] **Step 3: Docs.** Use the `update-breeze-docs` skill.
  - `apps/docs` AI Agents page, "Customer replies" section: review mode, what the customer sees, the holds in plain words, and the limits.
  - The ticketing email page: the disclosure card.
- [ ] **Step 4: Commit:** `git add apps/docs && git commit -m "docs(ai-agents): reviewed AI replies"`

**PR body:**
- The Rule 9 block above.
- The #12268 W1 state recorded in Task 0.
- "Customer-visible, opt-in per org (default draft)".
- Label `category:ai-agents`.
- It must pass **Integration Tests**.

---

## W00 change requests

- CR-1: resolved in W00 (C7, C8). Note purposes are `triage | findings | result | reply`, and this wave widens the CHECK. `promptVersion` is `ai_agent_runs.prompt_version`, stamped from `TICKET_TRIAGE_PROMPT_VERSION`.
- CR-2: resolved in W00 (C1, C4). The slot is `2027-02-05-135000-ticket-reply-review-send.sql`. It holds `loop_headers`, the purpose CHECK and `ticket_drafts.edited_body`.
- CR-3: resolved in W00 (C9). `reply_mode_inactive`, `reply_channel_unpinned` and `reply_content_disallowed` are appended.
- CR-4: resolved in W00 (C4, C8). `ticket_drafts.edited_body` is defined in C4, because the release is asynchronous. The `ticket.commented` payload gains `aiReplyIntentId?: string`.
- CR-5: resolved in W00 (C10), as coordination. There is one recipient function, `customerReplyRecipient(ticket)`, shared with #12268; whichever lands first owns it.
- CR-6: resolved in W00 (C7). The reply run is the triage run. In `review` mode it writes the reply draft directly, and each findings or result note wakes triage at most once.
- The tier question W06 raised (its CR-5) is resolved in W00 (C8). Tier 3 stays, and Task 9's dedicated ticket-route decide makes the send one click, unless the partner's explicit policy enforces a step-up (decided by Todd 2026-11-24).

## Not verified

- W01, W03, W04 and W06 exist only as plans. Every name under "Upstream interfaces consumed" is INFERRED from those plans, not from code.
- `decideApprovalRequest`'s call shape (`{ auth, id, status, proof?, stepUpGrantId?, preverifiedAssurance? }`) and the Tier-3 assurance behaviour are VERIFIED in W00 C8 (`decideApprovalRequest.ts:480-541,804-821,1247-1356`; `batchDecide.ts:317-326`). The generic decide asks for L3 on a Tier-3 row under the default policy, which is why Task 9 uses the dedicated path.
- The step-up branch is VERIFIED at `dc757f346f` (2026-11-24):
  - Without `preverifiedAssurance`, the decide applies the partner floor: an enforcing partner gets 403 `step_up_required` unless a proof meets it (`authenticatorAssurance.ts:249-310`; `decideApprovalRequest.ts:1334-1346`).
  - `resolveEffectivePolicy` tells an explicit policy from the platform default by `source` (`authenticatorPolicy.ts:99,133-155`). The platform default enforces `high` from 2026-11-05 (`config/env.ts:158`).
  - The sole-operator step-up applies to a requester deciding their own intent (`decideApprovalRequest.ts:1386-1391`); agent intents have no requesting user (`intentService.ts:2884`).
  - The challenge is bound to the approval row id (`routes/approvals.ts:872-939`).
  - The web ceremony helpers are `getApprovalAssertion` (`stores/authenticator.ts:331`) and the `decideIntentApproval` retry pattern (`lib/intentApprovals.ts:285-301,386,420`).
  - INFERRED: `/mobile/approvals/:id/assertion-challenge` serves the same challenge as `/approvals/:id/assertion-challenge`. The web uses that base path today (`intentApprovals.ts:386`), but this plan did not read the mobile mount.
- `releaseApprovedIntent`'s internals beyond the context bag (`intentReleaseWorker.ts:1137,1640-1660`) and the shape of `classifyIntentReleaseFailure` (`:2495`) were not read in full.
