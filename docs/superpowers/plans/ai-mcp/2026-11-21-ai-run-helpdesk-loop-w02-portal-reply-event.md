---
spec: docs/superpowers/specs/ai-mcp/2026-11-21-ai-run-helpdesk-loop-design.md
wave_map: docs/superpowers/plans/ai-mcp/2026-11-21-ai-run-helpdesk-loop-w00-wave-map-and-contracts.md
wave: W02
coordinates_with: docs/superpowers/plans/ticketing/2026-11-19-email-first-replies.md (W6, `ticket.customer_replied`)
---

# AI-run helpdesk loop W02: a portal reply raises the inbound comment event

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A customer's comment posted in the portal raises the same two signals an emailed customer reply raises today, so AI triage wakes and the staff-facing bus consumers see it, while the requester is never emailed their own words.

**Architecture:** The inbound email writer already does this in two writes (`services/inboundEmail/emailComments.ts:58-90`). First, a queue event `ticket.commented { isPublic: true, inbound: true }`, whose `inbound` flag makes the notify worker skip the requester echo (`jobs/ticketNotifyWorker.ts:962-975`). Second, a transactional `ticket_outbox` row, which the outbox publisher bridges onto the event bus (`jobs/ticketOutboxPublisher.ts:63`). The bus feeds AI triage (`eventSubscribers.ts:150`), webhooks (`:129`), automations (`:180`) and flow triggers (`:238`). W02 moves that pair into one exported helper, `announceCustomerComment`, in `ticketService.ts`. The inbound writer and the portal `POST /tickets/:id/comments` both call it. No migration, table, column or event type is added.

**Tech stack:** Hono/TypeScript API, Drizzle, BullMQ (ticket events), the `ticket_outbox` publisher, Vitest, Postgres RLS.

**Spec:** §4.2 last bullet, §8 "A portal reply raises the inbound ticket event (webhooks, automations, flows and AI triage see it) and does not email the customer their own text". W00 wave map row W02: staff email for customer replies is #12268 W6, not this feature.

## Global Constraints

- The emitted event is exactly `{ type: 'ticket.commented', payload: { commentId, isPublic: true, inbound: true } }`, the shape `emailComments.ts:58-65` emits, with `actorUserId: null`. `inbound: true` is what keeps the requester echo off (`ticketNotifyWorker.ts:972`). Do not change that guard.
- The outbox row goes through `writeTicketCommentedOutbox` (`ticketService.ts:455-469`). Its payload stays id-only: `commentId`, `isPublic`, `originPrincipalKind`, `originPrincipalId`.
- Both writes run on the ambient `db`, inside the portal request transaction that `portalAuthMiddleware` holds for this route. `POST /tickets/:id/comments` is not a self-managed route. The outbox row therefore commits or rolls back with the comment. An outbox failure fails the request (500), and no comment is left without its row.
- The queue event is enqueued before commit, as on every other comment path. That is safe here because the worker does nothing for an inbound `ticket.commented`. The race matters only for #12268 W6's new staff-mail event, which its own plan emits after commit.
- Not mirrored from the inbound pipeline, as decided for this wave:
  - `appendInboundComment`'s `tickets.updated_at` stamp (`inboundEmailService.ts:1126-1128`). There it is also the cross-org move fence; the portal route gets that from `lockTicketForWrite`, and `breeze_ticket_comments_touch_parent_feed` already restamps the ticket's feed position on insert (`2026-12-13-120000-tickets-partner-feed-xid.sql:69-84`).
  - `reopenResolvedTicket` (`inboundEmailService.ts:1141`). Reopening on a portal reply is a status rule for stage 4 (spec §4.6), not part of raising an event.
- Portal comment edit and delete raise no event, which matches staff edits (`ticketService.ts:3831`, `:3874`).
- No new file under `apps/api/src/services`.
- Tests: `cd apps/api && npx vitest run <path>`. Integration: `pnpm test-stack up`, then `cd apps/api && npx vitest run --config vitest.integration.config.ts <path>`, then `pnpm test-stack down`. Typecheck with the Task 3 command and read tsc's exit code.

## Review Focus

1. **The customer is emailed their own portal text.** Expected: the event built by `announceCustomerComment` runs through the real `handleTicketEvent` and sends no email. Pinned in Task 1 (producer to consumer contract).
2. **The outbox insert under the portal's own RLS context.** `breeze_app`, organization scope, no user id: the `ticket_outbox` insert policy is `breeze_has_org_access(org_id)` (`2026-09-19-ai-agents-ticket-shadow.sql:112`). A mocked route test cannot show it passes. Pinned in Task 2 (real Postgres, through the mounted portal routes).
3. **Triage wakes on the real row.** The subscriber DB-verifies the comment as human, public, run-less and on this ticket and org (`ticketHelpdeskSubscriber.ts:211-234`) before admitting, under the dedupe key `ticket-commented:<commentId>`. Pinned in Task 2. A burst of portal comments stays bounded by `MAX_TRIAGE_RUNS_PER_TICKET = 5` (`:305`) and the existing per-agent caps; this wave adds no new admission path.
4. **A failed or refused post raises nothing.** The 404 paths, the merged-tombstone 409 (`routes/portal/tickets.ts:568-570`), the CSRF 403 and the "insert returned no row" 500 (`:596-601`) must neither emit nor write an outbox row. Pinned in Task 2.
5. **The inbound email path after the refactor.** It emits the same payload and writes the same outbox row. The one change is the event's `orgId`, which becomes the ticket's real org instead of the `''` placeholder (`emailComments.ts:11`). Nothing keys on it: `enqueueTicketEvent` mints a random `eventId` and keys the job on the type (`ticketEvents.ts:105-116`), and the worker's commented branch does nothing for an inbound event. The worker side with a real org id is already exercised by `inboundEmail/outbound.integration.test.ts:385-401`, which drives `handleTicketEvent` directly. Pinned for the writer in Task 1 (`emailComments.test.ts` and the contract test).

---

### Task 1: `announceCustomerComment`, used by the inbound writer

**Files:**
- Modify: `apps/api/src/services/ticketService.ts:455-469` (add the helper beside `writeTicketCommentedOutbox`)
- Modify: `apps/api/src/services/inboundEmail/emailComments.ts:54-90`
- Test: `apps/api/src/services/inboundEmail/emailComments.test.ts`, `apps/api/src/services/ticketEventsContract.test.ts`

**Interfaces:**
- Produces:
  ```ts
  /**
   * The two signals a customer-authored public comment raises: the queue event marked
   * inbound (the notify worker never echoes it back to the requester) and the
   * ticket.commented outbox row (AI triage, webhooks, automations, flows).
   * Runs on the ambient db, so the outbox row commits with the comment.
   */
  export async function announceCustomerComment(input: {
    ticketId: string;
    orgId: string;              // the ticket row's org, never a placeholder
    partnerId: string | null;
    commentId: string;
    originPrincipalKind: string;
    originPrincipalId: string | null;
  }): Promise<void>;
  ```
- Consumes: `emitTicketEvent` (`services/ticketEvents.ts:125`), `writeTicketCommentedOutbox` (`ticketService.ts:455`).
- `insertEmailAuthoredComment` keeps its own ticket-org read (`emailComments.ts:76-81`). It moves that read above the announce and calls `announceCustomerComment({ ticketId, orgId: ticket.orgId, partnerId: null, commentId: comment.id, originPrincipalKind: comment.originPrincipalKind, originPrincipalId: comment.originPrincipalId })`. `emitEvent: false` still skips both writes. The `EmailCommentInput.orgId` field and its "existing wart" comment become unused by the event: delete the field and update the two callers (`inboundEmailService.ts:1002`, `:1117`) and the Office add-in caller (`routes/officeAddin/tickets.ts:858`).

- [ ] **Step 1: Write the failing tests**

```ts
// ticketEventsContract.test.ts, beside 'addTicketComment (public): …'
it('announceCustomerComment: the emitted event feeds handleTicketEvent and no email is sent', async () => {
  await announceCustomerComment({ ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1', commentId: 'c-9', originPrincipalKind: 'user', originPrincipalId: null });
  const [event] = hoisted.emitCaptured as TicketEvent[];
  expect(event).toMatchObject({ type: 'ticket.commented', orgId: 'o-1', actorUserId: null, payload: { commentId: 'c-9', isPublic: true, inbound: true } });
  hoisted.selectQueue.push([{ id: 't-1', orgId: 'o-1', internalNumber: 'T-1', ticketNumber: 'K-1', subject: 'Printer', submitterEmail: 'enduser@example.com' }]);
  await handleTicketEvent(event);
  expect(hoisted.sendEmailMock).not.toHaveBeenCalled();
});
it('announceCustomerComment writes one id-only ticket.commented outbox row', async () => {
  await announceCustomerComment({ ticketId: 't-1', orgId: 'o-1', partnerId: null, commentId: 'c-9', originPrincipalKind: 'user', originPrincipalId: null });
  expect(hoisted.insertValuesMock).toHaveBeenCalledWith({
    orgId: 'o-1', ticketId: 't-1', eventType: 'ticket.commented',
    payload: { commentId: 'c-9', isPublic: true, originPrincipalKind: 'user', originPrincipalId: null },
  });
});

// emailComments.test.ts: replace the module mock at line 24 with
// vi.mock('../ticketService', () => ({ announceCustomerComment: announceMock }))
it('announces with the ticket row org, not the caller placeholder', async () => {
  // ticket row select resolves { orgId: 'org-real' }
  await insertEmailAuthoredComment({ ticketId: 't-1', authorName: 'A', content: 'hi' });
  expect(announceMock).toHaveBeenCalledWith(expect.objectContaining({ ticketId: 't-1', orgId: 'org-real', commentId: 'comment-1' }));
});
it('emitEvent:false announces nothing', async () => {
  await insertEmailAuthoredComment({ ticketId: 't-1', authorName: 'A', content: 'x', emitEvent: false });
  expect(announceMock).not.toHaveBeenCalled();
});
```

Keep the file's existing assertions on the inserted comment row, and move its line-67 payload assertion into the contract test above.

- [ ] **Step 2: Run, expect failure**

Run: `cd apps/api && npx vitest run src/services/ticketEventsContract.test.ts src/services/inboundEmail/emailComments.test.ts`
Expected: FAIL. `announceCustomerComment` is not exported.

- [ ] **Step 3: Implement** per Interfaces. The helper calls `emitTicketEvent` first and `writeTicketCommentedOutbox` second, the same order as today.

- [ ] **Step 4: Run, expect pass**, plus the suites that pin this seam:

```bash
cd apps/api && npx vitest run src/services/ticketEventsContract.test.ts src/services/inboundEmail src/jobs/ticketNotifyWorker.test.ts src/jobs/ticketNotifyWorker.leak.test.ts src/services/ticketService.sideEffects.test.ts src/routes/officeAddin
```

`ticketService.sideEffects.test.ts` forbids direct side-effect calls inside the five Partner API writers only. `announceCustomerComment` is not one of them and is never called from them.

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/services/ticketService.ts apps/api/src/services/inboundEmail/emailComments.ts apps/api/src/services/inboundEmail/emailComments.test.ts apps/api/src/services/inboundEmail/inboundEmailService.ts apps/api/src/routes/officeAddin/tickets.ts apps/api/src/services/ticketEventsContract.test.ts
git commit -m "refactor(tickets): one helper raises a customer comment's inbound event and outbox row"
```

---

### Task 2: The portal comment route announces the reply

**Files:**
- Modify: `apps/api/src/routes/portal/tickets.ts:26` (import), `:517-618` (`POST /tickets/:id/comments`)
- Test: `apps/api/src/routes/portal/tickets.test.ts` (module mock at `:42-55`, describe at `:837`)
- Create: `apps/api/src/__tests__/integration/portalReplyEvent.integration.test.ts`. Copy the harness of `portalTicketMerge.integration.test.ts:17-110` (`portalUser`, `login`, `ticket`, mounted `portalRoutes`).

**Interfaces:**
- Consumes: Task 1 `announceCustomerComment`; for the integration case, `handleTicketCommentedEvent` (`services/aiAgents/ticketHelpdeskSubscriber.ts:491`) and the `ticket_outbox` table.
- After the insert returns a row and before `writePortalAudit` (`:604`):
  ```ts
  await announceCustomerComment({
    ticketId: ticket.id,
    orgId: locked.orgId,              // the locked row, already checked === auth.user.orgId
    partnerId: locked.partnerId ?? null,
    commentId: comment.id,
    // The portal insert never sets these, so the stored values are the column
    // defaults (portal.ts:462): 'user' and null. Not added to .returning(): that
    // projection is the response body.
    originPrincipalKind: 'user',
    originPrincipalId: null,
  });
  ```
- The response body and status are unchanged.

- [ ] **Step 1: Write the failing tests** (add `announceCustomerComment: announceCustomerCommentMock` to the hoisted `ticketService` mock)

```ts
describe('POST /tickets/:id/comments', () => {
  it('announces the new comment as an inbound customer reply on the locked ticket', async () => {
    const res = await app.request(`/tickets/${TICKET_ID}/comments`, { method: 'POST', headers: portalJsonHeaders, body: JSON.stringify({ content: 'Still happening' }) });
    expect(res.status).toBe(201);
    expect(announceCustomerCommentMock).toHaveBeenCalledTimes(1);
    expect(announceCustomerCommentMock).toHaveBeenCalledWith({
      ticketId: TICKET_ID, orgId: 'o-1', partnerId: 'p-1', commentId: COMMENT_FIXTURE.id,
      originPrincipalKind: 'user', originPrincipalId: null,
    });
  });
  it('announces nothing when the locked ticket is soft-deleted (404)', …);           // reuse the case at :911
  it('announces nothing on a merged tombstone (409 TICKET_MERGED)', async () => {
    // isMergedTombstone reads mergedIntoTicketId (services/ticketMerge/errors.ts:65-67; lockedTicketColumns, ticketRowLock.ts:65-73)
    lockTicketForWriteMock.mockResolvedValueOnce({ id: TICKET_ID, orgId: 'o-1', partnerId: 'p-1', status: 'open', deletedAt: null, workKind: 'support', mergedIntoTicketId: 'other' } as never);
    const res = await app.request(…);
    expect(res.status).toBe(409);
    expect(announceCustomerCommentMock).not.toHaveBeenCalled();
  });
  it('announces nothing when the insert returns no row (500)', …);
  it('a failed announce fails the request instead of answering 201', async () => {
    announceCustomerCommentMock.mockRejectedValueOnce(new Error('outbox insert failed'));
    const res = await app.request(…);
    expect(res.status).toBe(500);
  });
});
```

Also in Step 1, before any route change, write the real-Postgres file. Mock exactly two edges:
- `services/ticketEvents`: partially mock its `emitTicketEvent` export (`vi.mock('../../services/ticketEvents', async (orig) => ({ ...(await orig()), emitTicketEvent: emitTicketEventMock }))`), the same seam `emailComments.test.ts:23` uses. Do not mock `enqueueTicketEvent`: `emitTicketEvent` calls it inside the same module (`ticketEvents.ts:125-127`), where a module mock never intercepts.
- `services/aiAgents/runService`: mock `createAndEnqueueAgentRun`, to observe admission without starting a run.

```ts
describe('portal reply raises the inbound comment signals (real RLS)', () => {
  runDb('writes one ticket.commented outbox row and emits the inbound event', async () => {
    const s = await seed();   // partner, org, portal user, a ticket submitted by that user
    const res = await s.srv.request(`/portal/tickets/${s.ticketId}/comments`, {
      method: 'POST', headers: { Authorization: `Bearer ${s.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Still broken after the restart' }),
    });
    expect(res.status).toBe(201);
    const { comment } = await res.json();
    const rows = await all(sql`SELECT org_id, event_type, payload FROM ticket_outbox WHERE ticket_id = ${s.ticketId}::uuid`);
    expect(rows).toEqual([{ org_id: s.org.id, event_type: 'ticket.commented',
      payload: { commentId: comment.id, isPublic: true, originPrincipalKind: 'user', originPrincipalId: null } }]);
    expect(emitTicketEventMock).toHaveBeenCalledWith(expect.objectContaining({
      type: 'ticket.commented', ticketId: s.ticketId, orgId: s.org.id, payload: { commentId: comment.id, isPublic: true, inbound: true },
    }));
  }, T);

  runDb('the outbox payload, delivered as a bus event, passes triage verification and admits once', async () => {
    const s = await seed();
    const { comment } = await (await postComment(s, 'Printer shows error 49')).json();
    await handleTicketCommentedEvent({ id: 'evt-1', type: 'ticket.commented', orgId: s.org.id,
      payload: { ticketId: s.ticketId, commentId: comment.id, isPublic: true, originPrincipalKind: 'user', originPrincipalId: null } } as BreezeEvent);
    expect(createAndEnqueueAgentRunMock).toHaveBeenCalledWith(expect.objectContaining({
      orgId: s.org.id, triggerKind: 'ticket', profile: 'triage', dedupeKey: `ticket-commented:${comment.id}`,
    }));
  }, T);

  runDb('a reply to another org\'s ticket writes no comment and no outbox row', async () => {
    // second org's ticket id, first org's token -> 404, zero rows in ticket_outbox for that ticket
  }, T);
});
```

The asserted fields (`orgId`, `triggerKind`, `profile`, `dedupeKey`) are the ones `admitTriageRun` passes today (`ticketHelpdeskSubscriber.ts:397-411`). The subscriber needs the ticket's filter context and an enabled agent row only inside `createAndEnqueueAgentRun`, which is mocked here. If `admitTriageRun` reads something else first (the per-ticket ceiling count, the loop guard), seed what it reads rather than mocking it, because the point of this case is the real DB verification.

- [ ] **Step 2: Run, expect failure**

```bash
cd apps/api && npx vitest run src/routes/portal/tickets.test.ts
pnpm test-stack up && cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/portalReplyEvent.integration.test.ts
```

Expected:
- The new unit cases and the first integration case FAIL: the route never calls the helper, so there is no outbox row and no emit.
- The second integration case calls the subscriber directly on the row the portal wrote, so it may already pass. It pins the verification half, not this change.
- The cross-org case is a guard and passes before and after.

Use no `-t` filter.

- [ ] **Step 3: Implement** per Interfaces. Do not catch the helper's error. Hono answers an unhandled throw with a 500, and the request transaction rolls the comment back with it.

- [ ] **Step 4: Run, expect pass:** both Step 2 commands, plus `cd apps/api && npx vitest run src/routes/portal` and `npx vitest run --config vitest.integration.config.ts src/__tests__/integration/portalTicketMerge.integration.test.ts`. A 42501 on `ticket_outbox` means the portal context cannot insert there. Stop and report it rather than escalating to a system context.

- [ ] **Step 5: Commit:** `git add apps/api/src/routes/portal/tickets.ts apps/api/src/routes/portal/tickets.test.ts apps/api/src/__tests__/integration/portalReplyEvent.integration.test.ts && git commit -m "fix(portal): a customer's portal reply raises the inbound comment event"`

---

### Task 3: Verification

- [ ] Typecheck as CI does (`.github/workflows/ci.yml:550-590`): `NODE_OPTIONS=--max-old-space-size=12288 pnpm exec tsc --build apps/api/tsconfig.tests.json; echo "exit $?"`. Expect exit 0.
- [ ] `cd apps/api && npx vitest run src/routes/portal src/services/inboundEmail src/services/ticketEventsContract.test.ts src/jobs/ticketNotifyWorker.test.ts src/jobs/ticketNotifyWorker.leak.test.ts src/jobs/ticketOutboxPublisher.test.ts src/services/aiAgents/ticketHelpdeskSubscriber.test.ts src/services/ticketChildWriters.contract.test.ts`
- [ ] Integration: Task 2's file, plus `src/services/inboundEmail/outbound.integration.test.ts` (included by `vitest.integration.config.ts:104`), and `ticketChildLockOrder.integration.test.ts`. Then `pnpm test-stack down`.
- [ ] PR body: state that staff email for customer replies is #12268 W6, and that portal replies do not reopen resolved tickets in this wave.

## Coordination with #12268 W6

The email-first plan's W6 edits this same handler to emit `ticket.customer_replied` (`2026-11-19-email-first-replies.md:303-314`).

- **If W02 lands first:** W6 should leave `announceCustomerComment` in place and add its new emit beside it in the portal route and beside the helper call in `inboundEmailService.ts`. It must not add a second outbox write: the `ticket.commented` row already exists. W6's event keeps its own timing (its plan emits after commit), so it stays outside the helper, which runs inside the transaction.
- **If W6 lands first:** rebase onto it. Keep its `ticket.customer_replied` emit exactly where it put it. Add the `announceCustomerComment` call before W6's emit. Rerun W6's `portal comment on unassigned ticket mails the queue, not the requester` test unchanged, and extend this wave's Task 2 cases to assert both calls happen once each.
- Either way the requester-echo guard (`isPublic && !inbound`) is untouched, and both plans keep "never call `collectRequesterEmail`" for a customer reply.

## W00 change requests

1. Resolved in W00 (wave map, W02 row) and in spec §4.2 and §8: this wave raises the inbound event and outbox row (webhooks, automations, flows, AI triage) and never emails the requester their own text; staff email for customer replies is #12268 W6.
