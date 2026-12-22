---
tracking_issue: LanternOps/breeze#13963
---

# One Conversation, Phase 1: Start Chat and Ticket Reply Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A technician starts a conversation with a person from any device menu, keeps replying while moving around the console, hears about every reply on every channel, and the ticket-less Windows chat is retired.

**Architecture:**
- **A started chat is a ticket.** `POST /devices/:id/assist-requests` creates, in one transaction, a ticket (source `assist`, assigned to the caller), its Breeze Assist request (entry point `technician`) and the first public comment. Every thread reader shows a neutral "Sam started this request" line.
- **Live is a claim, owned by a session.** Presence stays in Redis and gains a claim id per client, explicit takeover and one live ticket per technician. The console's claim and heartbeat move from the ticket page to a store that outlives page changes.
- **One dock.** Breeze AI and Help become tools of one shell; a third tool, Ticket reply, carries one ticket's public thread and composer, built from the ticket page's own components in a compact mode. Page and dock are two views of one session store.
- **One internal event.** `ticket.requester_replied` is written to the ticket outbox with the message and bridged to the notify worker only. It produces a bell row, a console toast and a phone push; it never reaches webhooks, automations or the Partner API.
- **Who wrote what, once.** `ticket_comments` gains `channel` and `author_role`; one SQL projection derives them for older rows and is the only reader.

**Tech Stack:** Hono/TypeScript, PostgreSQL with hand-written migrations, Drizzle (queries only), Redis, BullMQ, Vitest (`apps/api`); Astro + React, zustand (`apps/web`, `apps/portal`); React Native / Expo, Redux (`apps/mobile`); Tauri v2, Rust, React (`apps/helper`); Go (`agent`); zod and the prompt catalog (`packages/shared`).

**Spec:** `docs/superpowers/specs/ticketing/2026-12-13-conversation-phase-1-start-chat-and-ticket-reply-design.md` (approved by the owner 2026-12-13). Its frame: `docs/superpowers/specs/ticketing/2026-12-13-one-conversation-one-workspace-design.md`. Every § below points into the phase 1 spec.

**Entry conditions:**
- The owner released this feature for dispatch on 2026-12-13, with the waves implemented by Codex under a Claude wave worker (see Execution split and parallelism).
- At each wave start, `git fetch` and re-check every `file:line` here. They were taken from main at `92efa2d80f` (2026-12-13).
- Migration slots: W01 `2027-02-18-100000`, `-100010`, `-100100`; W03 `2027-02-18-120000`. If a newer migration is on main at wave start, move the slot after it before the first push.

## Global Constraints

- **Rigor:** high for every wave (a new write route with permission and tenancy checks, a concurrency protocol, migrations, and code that ships to customer machines). Red test first; one independent review round per wave. W01 and W09 also get a security read before merge.
- **No message text outside the thread.** A push, a bell row, a toast, an operating-system notification and a log line carry who and which ticket, never what was written.
- **The person's identity stays on the server.** No console or phone response carries a principal key or SID. `recipientRef` is opaque and is re-read at submit.
- **Breeze Assist never opens itself.** Only a tray click, a menu item, a notification click or a manual launch shows its window.
- **Tenancy:** the start runs on the request path under the caller's database context, never a system context. The ticket's organization is the device's.
- **Web:** every mutation goes through `runAction`; transient state lives in `window.location.hash`. The carried reply is the stated exception to rule 12 (it is session state, not page state).
- **Locales:** `en, de-DE, es-419, fr-FR, fr-CA, it-IT, pt-BR, tr-TR`. Every new string lands in all eight, translated, in the wave that adds it: `apps/web/src/locales/<locale>/`, `apps/helper/src/locales/<locale>.json`, and for notification strings `packages/shared/src/promptCatalog/catalog/common.json` with the agent's copy byte-identical. The phone app has no locale system; its copy lives in `*Copy.ts` modules.
- **Copy:** no em dashes in new strings. The assistant is "Breeze AI", never "AI chat".
- **`packages/shared` belongs to the API waves.** A console, phone or Assist wave that needs a shared file that is not yet on main copies it verbatim from the API branch (`git show origin/<branch>:<path>`). The phone app does not depend on `@breeze/shared`; it declares the unions locally with the values below.
- **Migrations:** hand-written, idempotent, no inner `BEGIN`/`COMMIT`, sorted after the newest on main, run once as a role that is not a superuser; then `pnpm db:check-drift`.
- **Public repository:** neutral wording in PRs and issues; no tenant names, hostnames or security detail.
- **Stacks:** tear down what you bring up (`pnpm wt-stack down`, `pnpm test-stack down`) and say what is left running.

**Enum values (exact):**

| Concept | Values |
|---|---|
| Comment channel | `assist` \| `email` \| `portal` \| `console` |
| Author role | `requester` \| `participant` \| `technician` \| `ai_assistant` \| `system` |
| Request entry point | `form` \| `chat` \| `technician` |
| Start refusal | `requests_off` \| `messaging_off` \| `agent_unsupported` \| `no_recipient` \| `recipient_changed` \| `no_permission` \| `rate_limited` |
| Presence refusal | `presence_held` \| `live_elsewhere` \| `presence_moved` \| `presence_taken` |
| Presence client | `web` \| `mobile` |
| Dock tool | `ai` \| `help` \| `ticketReply` |
| New internal event | `ticket.requester_replied` |
| New push reason | `requester_reply` |
| Chat refusal | `chat_retired` |

**Limits (exact):**

| Limit | Value |
|---|---|
| First message | 1 to 10,000 characters |
| Subject | at most 120 characters |
| Eligible account | used Breeze Assist on the device in the last 30 days |
| Ended sign-in records kept | 31 days |
| Live | renew every 20 s; expires after 45 s; released after 25 s hidden; thread refresh every 3 s |
| Unassigned fallback | bell row for at most 25 ticket managers; no push |
| Console toast | one per ticket per 60 s |
| Compact thread | the last 20 public messages, 20 more per "Show earlier" |

**Names in the interface (exact):** Start chat · Send and join · Ticket reply · Join live · Take over live · Continue live here · Leave live · Keep reply open · Unread replies · Waiting for technician · A person replies · "Sam started this request" · "IT sent you a message" · OS account · Breeze Assist.

## Review Focus

Inputs the spec implies but does not spell out, most likely first. Each has a test in the task named.

1. **An internal-note draft meets the public-only composer.** The dock's composer sends public replies; a stored internal draft for that ticket must never appear in it. Test in W05-5.
2. **A technician answers by email from their own mailbox.** The inbound pipeline treats all mail as the customer's. That reply must not notify technicians as "a person replied". Test in W03-5.
3. **Send and join is pressed twice, or retried after a timeout.** One ticket, not two. Tests in W01-7 (nonce replay) and W06-3 (the button and the nonce).
4. **A browser tab that was open before the deploy keeps renewing live.** It sends no claim. It must keep working until it reloads and must never renew or release a newer claim. Tests in W02-7.
5. **The account changes between opening the dialog and sending** (the device was re-enrolled or moved, or the person's sign-in ended for good). Nothing is created and the typed message is kept. Tests in W01-7, W01-10 and W06-3.

---

## Wave W01: Start a request for a person (API)

Spec §5 "What Send does", "Policy and permission"; §9; §12. `apps/api` and `packages/shared`. No dependency.

Facts taken from main (re-check at wave start):
- `ticket_comments` has no `org_id` and is deliberately absent from every export registry (`2027-02-11-100500` header; `tenantExportPolicyRegistry.assistCommentNonce.test.ts:15-16`). The two new columns need no export classification.
- There are 31 `insert(ticketComments)` sites. `ticket_comments.author_type` is a free `varchar(50)` (`db/schema/portal.ts:456`).
- The surfaces disagree today about who wrote a message: Breeze Assist treats only `assist` rows as the person's (`services/assistRequests/thread.ts:53`); the portal shows an `email` row without `senderPortalUserId` as the IT team (`apps/portal/src/components/portal/TicketDetails.tsx:416`); Outlook add-in public links are stored as `email` (`routes/officeAddin/tickets.ts:861`). One projection settles it (W01-3).
- Assist's thread always puts the ticket description in slot 0 as the person's message and truncation assumes it is row 0 (`thread.ts:53-55`, `:70`). The console does the same (`apps/web/src/components/tickets/TicketConversation.tsx:50-58`).
- `tickets` has no creator column. The opening comment is found by `ticket_comments.client_nonce = assist_requests.client_nonce` (unique per ticket: `ticket_comments_client_nonce_uq`).
- `helper_principal_tokens` rows are pruned 7 days after they end (`jobs/helperPrincipalTokenRetention.ts:18`: `coalesce(revoked_at, expires_at) < now() - interval '7 days'`).
- The retired chat is gated by `PERMISSIONS.ENDPOINT_MESSAGES_SEND`, `requireMfa()` and a human session (`routes/endpointMessages/conversations.ts:47-55`).
- `addTicketComment` queues `ticket.commented` outside the outer transaction; the start flow inserts directly and emits after commit, as `services/assistRequests/reply.ts:59-73` does.
- `assist_requests.entry_point` is `varchar(10)`; `'technician'` is exactly 10 characters.
- Unit: `cd apps/api && scripts/dev/heavy -- npx vitest run <file>`. Integration: `pnpm test-stack up`, then `cd apps/api && npx vitest run --config vitest.integration.config.ts <file>`, one run at a time, then `pnpm test-stack down`.

### Task W01-1: Shared names

**Files:** Modify `packages/shared/src/validators/tickets.ts`, `packages/shared/src/validators/assistRequests.ts`. Test: `packages/shared/src/validators/assistRequests.test.ts`.

**Produces:**
```ts
// validators/tickets.ts
export const TICKET_COMMENT_CHANNELS = ['assist', 'email', 'portal', 'console'] as const;
export const TICKET_AUTHOR_ROLES = ['requester', 'participant', 'technician', 'ai_assistant', 'system'] as const;
export const ticketCommentChannelSchema, ticketAuthorRoleSchema; export type TicketCommentChannel, TicketAuthorRole;
// validators/assistRequests.ts
export const ASSIST_REQUEST_ENTRY_POINTS = ['form', 'chat', 'technician'] as const; export type AssistRequestEntryPoint;
export const ASSIST_START_REFUSALS = ['requests_off', 'messaging_off', 'agent_unsupported', 'no_recipient', 'recipient_changed', 'no_permission', 'rate_limited'] as const;
export type AssistStartRefusal;
export const assistRequestStartSchema; // { recipientRef: string 1..512, subject: assistText(120), message: assistText(10_000).min(1), clientNonce: uuid }
export type AssistRecipient = { ref: string; displayName: string; signedInNow?: true; openRequests: { ticketId: string; number: string; subject: string }[] };
export type AssistRecipientsResponse = { available: boolean; reason?: AssistStartRefusal; recipients: AssistRecipient[] };
export type AssistRequestStartResult = { ticketId: string; ticketNumber: string; requestId: string; commentId: string; created: boolean };
export const ASSIST_START_CHAT_MIN_AGENT_VERSION = '0.132.0'; // the release that first carried Requests
export function agentSupportsAssistStart(agentVersion: string | null | undefined): boolean; // fails closed
// AssistRequestThread.request gains: startedBy?: { name: string } | null
```
`assistRequestCreateSchema` (the person's own create) stays `['form', 'chat']`.

- [ ] Test "start schema keeps the request limits": a 10,001-character message fails, an empty message fails, a 121-character subject fails; `assistRequestCreateSchema` rejects `entryPoint: 'technician'`.
- [ ] Test: `agentSupportsAssistStart` is `false` for `null`, `'dev'`, `'0.131.9'`; `true` for `'0.132.0'` and `'0.133.0'`.
- [ ] Implement.

### Task W01-2: Migrations and schema

**Files:** Create `apps/api/migrations/2027-02-18-100000-ticket-comment-channel-author-role.sql`, `2027-02-18-100010-ticket-comment-channel-author-role-validate.sql`, `2027-02-18-100100-assist-requests-technician-entry-point.sql` (they must sort after the newest on main; found: `2027-02-17-121000-config-policy-automation-triggers.sql`). Modify `apps/api/src/db/schema/portal.ts` (`ticketComments`), `apps/api/src/db/schema/assistRequests.ts`. Test: `apps/api/src/db/schema/ticketEnums.test.ts`.

- [ ] Test "comment channel and role lists match the migration CHECK": every value of the two constants appears in the first SQL file, and no other value does; the entry-point CHECK in the third file lists exactly `ASSIST_REQUEST_ENTRY_POINTS`.
- [ ] First file: `ADD COLUMN IF NOT EXISTS channel varchar(16)`, `author_role varchar(16)`; constraints `ticket_comments_channel_chk` (`channel IS NULL OR channel IN (…)`) and `ticket_comments_author_role_chk`, added `NOT VALID` if absent. Second file: `VALIDATE` both (the `2027-02-11-100500` / `100520` precedent). Third: drop and re-add `assist_requests_entry_point_chk` with `'technician'`. All idempotent, no inner `BEGIN`/`COMMIT`, no rows written, no backfill.
- [ ] Run `apps/api/src/db/autoMigrate.test.ts`, `apps/api/src/db/migrationRlsScope.test.ts`, `pnpm db:check-drift`. Run the three files once as a role that is not a superuser.

### Task W01-3: One projection of channel and author role

**Files:** Create `apps/api/src/services/ticketCommentProvenance.ts`, `apps/api/src/__tests__/integration/ticketCommentProvenance.integration.test.ts`.

**Produces** (SQL only, so every reader shares it):
```ts
export function commentChannelSql(c: typeof ticketComments): SQL<TicketCommentChannel>;
export function commentAuthorRoleSql(c: typeof ticketComments, t: typeof tickets): SQL<TicketAuthorRole>;
```
Each is `COALESCE(<stored column>, <derivation for rows written before this phase>)`:

| Row written before this phase | channel | role |
|---|---|---|
| `author_type = 'assist'` | `assist` | `requester` |
| `'portal'`, written by the ticket's requester | `portal` | `requester` |
| `'portal'`, written by another portal user | `portal` | `participant` |
| `'email'` whose sender is the requester | `email` | `requester` |
| `'email'` with another sender | `email` | `participant` |
| `'email'` with no sender (an Outlook add-in public link) | `email` | `technician` |
| an AI-authored row | `console` | `ai_assistant` |
| a system-authored row (`isSystemAuthoredComment`, `ticketService.ts:4017`) | `console` | `system` |
| `originalAuthorKind = 'requester'` (carried by a merge) | as its type | `requester` |
| any other staff row | `console` | `technician` |

- [ ] Integration test "rows written before this phase derive like the table": one fixture row per line of the table, each asserting both values; one row with stored values that differ from its derivation, asserting the stored values win.
- [ ] Implement.

### Task W01-4: Every writer sets both

**Files:** Modify the 31 `insert(ticketComments)` sites (find them with `rg -n "insert\(ticketComments\)" apps/api/src ee`), `apps/api/src/services/inboundEmail/emailComments.ts`, `apps/api/src/routes/officeAddin/tickets.ts`, `apps/api/src/services/ticketChildWriters.contract.test.ts`. Not `routes/portal/tickets.ts` (W01-9 owns it, insert included).

**Produces:** `insertEmailAuthoredComment` takes `authorRole: TicketAuthorRole`.

- [ ] Contract test "every ticket_comments insert sets channel and authorRole": scan each `insert(ticketComments).values(` body in `apps/api/src` and `ee` for both keys; fail naming the file and line.
- [ ] Set them: a staff reply or note written in Breeze is `console` / `technician`; an AI reply `console` / `ai_assistant`; a status or system row `console` / `system`; an Assist reply `assist` / `requester`; inbound email `email` with `requester` when the sender is the ticket's requester and `participant` otherwise; an Outlook add-in public link `email` / `technician`.
- [ ] Run the contract test and the unit tests of each touched file.

### Task W01-5: No response target for a technician-started ticket

**Files:** Modify `apps/api/src/services/ticketService.ts`. Test: `apps/api/src/services/ticketService.workKind.test.ts`, `apps/api/src/services/ticketService.test.ts`.

**Consumes:** `createTicket(input, actor, mode?, pendingAudit?)` (`:1244`); SLA target resolution (`:1153`); `slaRestampAllowed` (`:1184`); `countsAsFirstResponse` (`:2824`); the first-response stamps in `addTicketComment` (`:3007`) and `sendTicketDraft` (`:3784`).
**Produces:** `createTicket` input `responseTarget?: 'none'` (service-internal, not on any route schema); `isTechnicianStartedTicket(tx, ticketId): Promise<boolean>` (true when the ticket's `assist_requests` row has `entry_point = 'technician'`).

- [ ] Test "responseTarget none": `responseSlaMinutes` is `null`, `responseDueAt` is `null`, the resolution target is what the policy gives, and `fieldProvenance.responseSlaMinutes === 'user'` (so a later priority or category change does not put a response target back).
- [ ] Test "a technician-started ticket never stamps firstResponseAt": a public staff comment and a sent draft leave it `null`.
- [ ] Test: an ordinary Assist ticket (entry point `form`) still stamps `firstResponseAt` on the first public staff comment.
- [ ] Implement.

### Task W01-6: Who can be written to

**Files:** Create `apps/api/src/services/assistRequests/recipients.ts` + `.test.ts`. Modify `apps/api/src/jobs/helperPrincipalTokenRetention.ts` (and its test).

**Consumes:** `helper_principal_tokens` (`principalKey`, `displayUsername`, `expiresAt`, `revokedAt`, `revokeReason`; the device's agent id and ownership epoch); `getSecretDerivedKeyMaterials(domain)` (`services/secretCrypto.ts:291`).
**Produces:**
```ts
export const ASSIST_RECIPIENT_WINDOW_DAYS = 30;
export async function listAssistRecipients(device: DeviceRow): Promise<(AssistRecipient & { principalKey: string })[]>;
export function assistRecipientRef(device: DeviceRow, principalKey: string): string; // HMAC, domain 'assist-recipient:v1', over deviceId, agentId, ownershipEpoch, principalKey
export async function resolveAssistRecipient(device: DeviceRow, ref: string): Promise<{ principalKey: string; ownerKind: OwnerKind; displayName: string } | null>;
```

- [ ] Test "eligible within 30 days under the current binding": an account whose newest credential ended 29 days ago is listed; 31 days ago is not; a credential for another agent id or ownership epoch is not; one revoked with reason `device_moved` or `reenrolled` is not, even when the account has an older `session_ended` row.
- [ ] Test: an account with a credential that is neither revoked nor expired is listed first with `signedInNow: true`; the others follow by name; `signedInNow` is absent, not `false`, on the rest.
- [ ] Test: `openRequests` lists that account's open requests on this device and nobody else's; one shared OS account is one recipient.
- [ ] Test: `resolveAssistRecipient` returns `null` for a ref computed under a different ownership epoch, and never returns the principal key to a caller through `listAssistRecipients`' wire type (the route strips it).
- [ ] Retention: change the interval to `31 days`, with the test asserting the SQL carries `interval '31 days'`.
- [ ] Implement.

### Task W01-7: Create the ticket, the request and the first message

**Files:** Create `apps/api/src/services/assistRequests/start.ts` + `.test.ts`. Modify `apps/api/src/services/ticketChildWriters.ts`.

**Consumes:** `insertAssistRequest(device, principal, input, continuationOfTicketId?)` (`create.ts:15`); `lockRequestNonce` (`create.ts:46`); `createTicket` with `responseTarget: 'none'` (W01-5); `noteAssistStaffActivity(tx, ticketId)` (`activity.ts:5`); `actorAuthorFields` (`ticketService.ts:276`); `writeTicketCommentedOutbox` (`:471`); W01-6.
**Produces:**
```ts
export async function startTechnicianAssistRequest(
  caller: AuthContext, device: DeviceRow, input: z.infer<typeof assistRequestStartSchema>,
): Promise<AssistRequestStartResult | { code: 'recipient_changed' | 'nonce_conflict' }>;
```

- [ ] Test: one transaction creates a ticket (source `assist`, the device's organization, linked to the device, assigned to the caller, the subject, description = the message), its request (`entryPoint: 'technician'`, `wantsPerson: false`, the recipient's owner key and kind, the device's agent id and ownership epoch, `clientNonce`), and one public comment by the caller (`client_nonce` = the request's nonce, `channel: 'console'`, `authorRole: 'technician'`).
- [ ] Test: the request is unread for the person afterwards (`staff_activity_seq > read_seq`), so Breeze Assist badges and notifies.
- [ ] Test: a ref that no longer resolves returns `recipient_changed` and inserts nothing.
- [ ] Test: the same caller repeating the nonce gets the first result with `created: false` and no second ticket; another caller with that nonce gets `nonce_conflict`.
- [ ] Test: a failure after the ticket insert rolls all three back, and no event is queued for a rolled-back start.
- [ ] Test: the caller gets no "assigned to you" notification for their own start.
- [ ] Implement inside one `withDbTransaction`, under the caller's database context; events are emitted after commit. Register the writer in `ticketChildWriters.ts`.

### Task W01-8: The two device routes

**Files:** Create `apps/api/src/routes/devices/assistStart.ts` + `.test.ts`. Modify `apps/api/src/routes/devices/index.ts`.

**Consumes:** `getDeviceWithOrgCheck` (`routes/devices/helpers.ts:211`); `canAccessSite` (`permissions.ts:386`); `hasPermission` (`:344`); `requestRefusal(device, partnerId, settings, principal)` (`services/assistRequests/availability.ts:28`); `deviceSignsInPerPerson` (`:53`); `buildHelperConfigUpdate(deviceId, orgId, opts)` (`services/helperSettings.ts:413`, read `.endpointMessaging?.enabled === true` as `endpointMessaging/chat.ts:106` does); `spendFromBucket` (`middleware/rateLimitBudget`).
**Produces:** `GET /devices/:id/assist-recipients` → `AssistRecipientsResponse`; `POST /devices/:id/assist-requests` (body `assistRequestStartSchema`) → `AssistRequestStartResult`, 201 when created, 200 on a replay.

- [ ] Test: a caller who cannot see the device gets 404 from both.
- [ ] Test: GET answers 200 `{ available: false, reason, recipients: [] }` with the first reason that applies, in this order: `no_permission` (lacks `ENDPOINT_MESSAGES_SEND` or ticket write), `requests_off`, `messaging_off`, `agent_unsupported` (`!deviceSignsInPerPerson(device) || !agentSupportsAssistStart(device.agentVersion)`), `no_recipient`.
- [ ] Test: POST needs `ENDPOINT_MESSAGES_SEND`, ticket write, MFA and a human session (an API key or agent credential is refused); it re-checks the same four server reasons and answers 409 with the code.
- [ ] Test: POST answers 409 `recipient_changed`, 409 `nonce_conflict`, 429 `rate_limited` (per caller), 201 / 200.
- [ ] Test: the wire `recipients` carry no principal key or SID.
- [ ] Run `apps/api/src/__tests__/writeRoutePermissionGate.contract.test.ts`.
- [ ] Implement.

### Task W01-9: Every reader shows the same author, and the neutral opening

**Files:** Modify `apps/api/src/services/assistRequests/thread.ts`, `list.ts`, `family.ts`, `apps/api/src/routes/tickets/assistProjection.ts`, `apps/api/src/routes/tickets/tickets.ts`, `apps/api/src/routes/portal/tickets.ts`. Test: `apps/api/src/services/assistRequests/thread.test.ts`, `apps/api/src/routes/tickets/tickets.test.ts`, the portal route test.

**Produces:**
- Breeze Assist thread: `request.startedBy: { name: string } | null` (the name through `assistStaffName`). For a technician-started request there is no slot-0 description row; the first message is the technician's comment, `from: 'staff'`. A requester's email or portal reply is `from: 'you'`.
- Ticket detail: each comment carries `channel` and `authorRole`; `assist.entryPoint` is `AssistRequestEntryPoint`; `assist.startedBy: { name: string } | null`.
- Portal ticket detail: `startedBy: { name: string } | null`; comments carry `authorRole`; the portal's own comment insert sets `portal` with `requester` or `participant`.

- [ ] Test (`thread.test.ts`): for `technician`, no row has `from: 'you'` until the person replies, and `request.startedBy.name === 'Sam'`; truncating a long thread keeps the newest messages and the `startedBy` line (the slicing at `:70` no longer assumes row 0 is the opening).
- [ ] Test: for `form`, the output is unchanged except that a requester's email reply is `from: 'you'`.
- [ ] Test: after a merge, and on a continued request, `startedBy` is still set on the surviving thread.
- [ ] Test (`tickets.test.ts`): comments carry the derived `channel` and `authorRole`; `assist.startedBy` is set for `technician` and `null` otherwise.
- [ ] Test (portal): `startedBy` is set; a comment by a second portal user of the organization is `participant`.
- [ ] Implement with W01-3's two functions; no reader derives a role by itself.

### Task W01-10: End to end under the application role

**Files:** Create `apps/api/src/__tests__/integration/assistStart.integration.test.ts`.

- [ ] As `breeze_app` with a technician's context: start a request; the ticket, request and comment exist in the device's organization; a technician of another organization sees none of them; `firstResponseAt` is still `null` after a second staff reply; the recipient is re-read at submit (re-enroll the device between GET and POST → `recipient_changed`).
- [ ] Run it alone on a fresh test stack.

**W01 parallel groups:** A = W01-1, W01-2 in parallel. B = W01-3, then W01-4 and W01-9 in parallel. C = W01-5 and W01-6 in parallel, then W01-7, then W01-8. Then W01-10. Sonnet: W01-1, W01-2, W01-4 (with an Opus read of its diff: a wrong role mislabels who wrote a message). Opus: the rest.

## Wave W02: Live claims (API)

Spec §7, §12. `apps/api`. No dependency, except W02-9 which lands after W01.

Facts taken from main (re-check at wave start):
- `setAssistPresence(ticketId, userId, name, mode: 'join' | 'renew')` (`services/assistRequests/presence.ts:57`), `clearAssistPresence(ticketId, userId)` (`:92`), `readAssistPresence(ticketId): Promise<{ name } | null>` (`:100`, the Assist-facing read). A join by another user replaces the holder silently; leave checks only the user id (`:52-53`, `:81-98`). Expiry 45 s (`:6`).
- The console sends no claim today and maps an unknown 409 to "not an Assist ticket" (`apps/web/src/components/tickets/useAssistLive.ts:205-208`). So the server keeps answering today's clients as today until W05 lands (W02-7).
- Redis is a single node (`services/redis.ts:153`). The Lua touches a key built from a value; that would not work on a cluster.

**Contract produced by this wave**

| Call | Answer |
|---|---|
| `PUT /tickets/:id/assist-presence?client=web\|mobile` | Join. 200 `{ claimId, live: { name }, previous: { name } \| null, expiresInMs }`. `&takeover=1` replaces another technician. `&switch=1` first releases this technician's claim on another ticket. 409 `{ error: 'presence_held', live: { name } }` when another technician holds it; 409 `{ error: 'live_elsewhere', ticket: { id, number } }` when this technician is live on another ticket |
| `PUT …?renew=1&claim=<id>` | Renew. 409 `presence_moved` when this technician's claim was replaced from another client; 409 `presence_taken` with `live.name` when another technician took over |
| `DELETE …?claim=<id>` | Leave. 204 always; a claim that is not the current one changes nothing |
| Any of the three without `client` and without `claim` | Today's behaviour, for clients built before this phase (W02-7) |

```ts
type PresenceClient = 'web' | 'mobile';
type PresenceOp =
  | { mode: 'join'; takeover: boolean; switchTicket: boolean; client: PresenceClient | null }
  | { mode: 'renew'; claimId: string | null };
type PresenceOk = { claimId: string | null; live: { name: string }; previous: { name: string } | null; expiresInMs: number };
type PresenceRefusal =
  | { code: 'presence_held' | 'presence_taken' | 'presence_moved'; live: { name: string } }
  | { code: 'live_elsewhere'; ticketId: string };
export function setAssistPresence(ticketId: string, userId: string, name: string, op: PresenceOp): Promise<PresenceOk | PresenceRefusal | null>; // null: Redis unavailable, as today
export function clearAssistPresence(ticketId: string, userId: string, claimId: string | null): Promise<void>;
export function readAssistPresence(ticketId: string): Promise<{ name: string } | null>;                 // unchanged
export function readAssistPresenceHolder(ticketId: string): Promise<{ userId: string; name: string } | null>; // for W03
```
Stored value: `{ userId, name, claimId, client }`. Second key: `assist:presence:user:<userId>` → the ticket id, same expiry, renewed with the claim.

**Files (whole wave):** Modify `apps/api/src/services/assistRequests/presence.ts` + `.test.ts`, `apps/api/src/routes/tickets/assistPresence.ts` + `.test.ts`, `apps/api/src/__tests__/integration/assistPresence.integration.test.ts`, and for W02-9 `apps/api/src/routes/tickets/assistProjection.ts`. The semantics are tested against real Redis in the integration file; `presence.test.ts` keeps only the fail-soft cases (W02-10).

### Task W02-1: A claim per client
- [ ] Integration test: a join with `client=web` returns a `claimId`; a renew with that claim extends the expiry; a renew with another claim id answers `presence_moved` and does not extend it.
- [ ] Implement the value shape and the Lua.

### Task W02-2: Take over is explicit
- [ ] Integration test: with Sam live, Alex's plain join answers `presence_held` with `live.name === 'Sam'` and Sam still holds; Alex's join with `takeover` succeeds with `previous.name === 'Sam'`; Sam's next renew answers `presence_taken` with `live.name === 'Alex'`.
- [ ] Implement.

### Task W02-3: Continue live here
- [ ] Integration test: Sam joins from `web`, then from `mobile`: the second join succeeds with a new claim and `previous === null`; the web claim's renew answers `presence_moved`.
- [ ] Implement.

### Task W02-4: One live ticket per technician
- [ ] Integration test: Sam live on `t1` joins `t2` → `live_elsewhere` with `ticketId === t1`, and `t1` is untouched; with `switchTicket` the join succeeds and `t1` has no holder.
- [ ] Integration test: a user key that points at a ticket Sam no longer holds (expired, or taken over) is ignored and removed.
- [ ] Implement.

### Task W02-5: Leave
- [ ] Integration test: a leave with a claim that is not current keeps the holder and both keys; the current claim deletes both.
- [ ] Implement.

### Task W02-6: The two reads
- [ ] Test: `readAssistPresence` returns `{ name }` for a value with a claim and for one without; `apps/api/src/services/assistRequests/thread.test.ts` passes unchanged.
- [ ] Test: `readAssistPresenceHolder` returns `{ userId, name }`, and `null` when nobody is live or Redis is unavailable.
- [ ] Implement.

### Task W02-7: Clients built before this phase
- [ ] Integration test: a join with no `client` replaces any holder silently and stores a value with no claim, as today.
- [ ] Integration test: a renew or leave with no claim succeeds only when the stored value has no claim and the same user holds it; against a value that has a claim it answers `presence_taken` (a code those clients already handle) and changes nothing.
- [ ] Implement. This path is removed in a later release (W10 records it).

### Task W02-8: The route
- [ ] Test (`assistPresence.test.ts`): the query is `{ renew, takeover, switch, claim, client }`, each validated; the 409 bodies match the table; `live_elsewhere` resolves the other ticket's number through `getScopedTicketOr404`, and when that ticket is outside the caller's access the answer names no ticket (`ticket: null`); `not_assist_ticket` and `ticket_closed` are unchanged.
- [ ] Run `apps/api/src/__tests__/assistPresenceDbContext.test.ts` and `selfManagedDbContextRoutes.test.ts`.
- [ ] Implement.

### Task W02-9: The ticket says who is live (after W01 is merged)
**Produces:** ticket detail `assist.live: { name: string; self: boolean } | null`.
- [ ] Test (`routes/tickets/tickets.test.ts`): `null` when nobody is live; `{ name: 'Sam', self: false }` for Alex; `{ name: 'Sam', self: true }` for Sam; `null` when Redis is unavailable, with the ticket still returned.
- [ ] Implement in `assistProjection.ts`, reading presence outside any transaction.

### Task W02-10: Unit test scope
- [ ] Reduce `presence.test.ts`'s fake Redis to the fail-soft cases: no Redis and a Redis error both give `null` from the writers and readers and never throw.

**W02 parallel groups:** one chain, W02-1 to W02-8 in order, then W02-10; W02-9 when W01 is on main. Sonnet: W02-10. Opus: the rest (concurrency).

## Wave W03: A person replied (API)

Spec §8, §10 (the server refusal), §11 (the version gate), §12. `apps/api` and `packages/shared`. Depends on W01 (`author_role`) and W02 (`readAssistPresenceHolder`).

Facts taken from main (re-check at wave start):
- A ticket event reaches the notify worker through the `ticket-events` queue (`enqueueTicketEvent`, `services/ticketEvents.ts:107`; `handleTicketEvent`, `jobs/ticketNotifyWorker.ts:971`, exhaustive `never` default at `:1097`). The outbox publisher (`jobs/ticketOutboxPublisher.ts`) bridges only the new-assignee notification today (`assigneeNotificationFromOutboxRow`, `:217`) and publishes the types in `TICKET_OUTBOX_EVENT_BUS_TYPES` (`:61`) to the public event bus.
- The outbox event list is a database CHECK (`ticket_outbox_event_type_check`).
- `ticketNotifyWorker.ts` is 1,375 lines; the new recipient logic gets its own file.
- `ticket_push_preferences` is user-scoped (no `org_id`), so no cascade or export registration applies to its new column.
- List filters in this repo are `'true' | 'false'` strings (`packages/shared/src/validators/tickets.ts:297-305`).
- `notification.created` on the bell stream carries only `{ notificationId }` (`services/userNotifications.ts:124`), so the toast text must be the row's title.
- Run a test from `apps/api` with `scripts/dev/heavy -- npx vitest run <file>`; shared tests from `packages/shared` the same way.

### Task W03-1: Migration and schema

**Files:** Create `apps/api/migrations/2027-02-18-120000-ticket-requester-replied.sql` (must sort after W01's file and after the newest on main; found newest: `2027-02-17-121000-config-policy-automation-triggers.sql`). Modify `apps/api/src/db/schema/ticketOutbox.ts`, `apps/api/src/db/schema/ticketPushPreferences.ts`. Test: `apps/api/src/db/schema/ticketOutbox.test.ts`.

- [ ] Test: the outbox event list has 8 values including `'ticket.requester_replied'`, and the CHECK pin reads the new migration file.
- [ ] Migration, idempotent, no rows written: drop and re-add `ticket_outbox_event_type_check` with the new value (`NOT VALID`, then `VALIDATE`, under `SET LOCAL lock_timeout`); `ALTER TABLE ticket_push_preferences ADD COLUMN IF NOT EXISTS replies_enabled boolean NOT NULL DEFAULT true`.
- [ ] Update both Drizzle schemas. Run `pnpm db:check-drift`.

### Task W03-2: "A person replies" preference

**Files:** Modify `packages/shared/src/validators/ticketPushPreferences.ts`, `apps/api/src/routes/users.ts`, `apps/api/src/services/ticketPush.ts` (`loadTicketPushPrefs`, `:126`). Test: `packages/shared/src/validators/ticketPushPreferences.test.ts`, `apps/api/src/routes/users.test.ts`.

**Produces:** `repliesEnabled: boolean` (default `true`) in `ticketPushPreferencesSchema`, its defaults and the update refine.

- [ ] Test: `resolveTicketPushPrefs(null).repliesEnabled === true`; an update of `{ repliesEnabled: false }` alone is accepted.
- [ ] Test: `PATCH` with `{ repliesEnabled: false }` answers `settings.repliesEnabled === false`.
- [ ] Implement.

### Task W03-3: The phone reports its version; the reason is gated on it

**Files:** Create `packages/shared/src/utils/mobilePushReasons.ts` + `.test.ts`. Modify `apps/api/src/routes/mobile.ts` (`registerPushTokenSchema`, `:470`; the write at `:577`). Test: `apps/api/src/routes/mobile.test.ts`.

**Consumes:** `semverCompare` (`packages/shared/src/utils/semverCompare.ts:8`); `mobile_devices.app_version` (`db/schema/mobile.ts:16`), null on every row today because the app sends `{ token, platform }` only.
**Produces:**
```ts
export const REQUESTER_REPLY_PUSH_MIN_APP_VERSION = '999.0.0'; // gated off; W08-2 sets it with the store version
export function appSupportsRequesterReplyPush(appVersion: string | null | undefined): boolean // fails closed
```
`registerPushTokenSchema` gains `appVersion: z.string().max(50).optional()`, stored on the device row at every registration.

- [ ] Test: `appSupportsRequesterReplyPush` is `false` for `null`, `''`, `'dev'` and any version below the constant, `true` at the constant and above (write the cases relative to the constant, not to a literal).
- [ ] Test: registering with `appVersion: '1.1.0'` writes `appVersion: '1.1.0'`; registering without it leaves the column unchanged.
- [ ] Implement.

### Task W03-4: The event writer, and the Assist path

**Files:** Modify `apps/api/src/services/ticketService.ts`, `apps/api/src/services/assistRequests/reply.ts`. Test: `apps/api/src/services/assistRequests/reply.test.ts`.

**Consumes:** private `writeTicketOutbox(orgId, ticketId, eventType, payload)` (`ticketService.ts:379`); `writeReply` in `reply.ts` (the comment insert is at `:163`); W02's `readAssistPresenceHolder`.
**Produces:**
```ts
export async function writeRequesterRepliedOutbox(input: {
  orgId: string; ticketId: string; commentId: string | null; previousTicketId: string | null;
  channel: 'assist' | 'email' | 'portal'; liveUserId: string | null;
}): Promise<void>
```

- [ ] Test: a reply on an open request writes exactly one `ticket.requester_replied` row with `{ commentId, previousTicketId: null, channel: 'assist' }`; an attachment-only reply does the same.
- [ ] Test: a reply to a closed request writes the row on the NEW ticket with `previousTicketId` = the old ticket, and `commentId: null` when there are no attachments; with attachments it still writes exactly one row.
- [ ] Test: `liveUserId` is the presence holder read before the transaction opens; when presence is unreadable it is `null` and the reply still succeeds.
- [ ] Implement in `writeReply`, not in `insertReplyComment` (the continuation-with-attachments path calls that twice). Never read Redis while the transaction is held.

### Task W03-5: Email and portal paths

**Files:** Modify `apps/api/src/services/inboundEmail/emailComments.ts` (`insertEmailAuthoredComment`, `:38`), `apps/api/src/services/inboundEmail/inboundEmailService.ts` (`appendInboundComment`, `:1151`), `apps/api/src/routes/portal/tickets.ts`. Test: `apps/api/src/services/inboundEmail/emailComments.test.ts`, `inboundEmailService.test.ts`, `apps/api/src/__tests__/integration/portalReplyEvent.integration.test.ts`.

**Produces:** `insertEmailAuthoredComment` takes `announceRequesterReply?: boolean` (default `false`).

- [ ] Test: `announceRequesterReply: true` writes the row with `channel: 'email'`, `liveUserId: null`; the default does not; `emitEvent: false` (the carrier comment for a new ticket's attachments, `inboundEmailService.ts:1019`) does not.
- [ ] Test: only `appendInboundComment` passes `true`. The Office add-in's public link (`routes/officeAddin/tickets.ts:861`) writes no row.
- [ ] Test: an inbound email whose sender address belongs to an active user of the ticket's partner writes no row (a technician answering from their mailbox is not a person replying).
- [ ] Test: mail held for review writes no row until it is released.
- [ ] Test (integration): a portal comment writes `ticket.commented` and `ticket.requester_replied`, in that order (`portalReplyEvent.integration.test.ts:146` asserts the exact list).
- [ ] Implement. The portal route calls the writer after `announceCustomerComment` (`ticketService.ts:502`), never inside it.

### Task W03-6: From the outbox to the notify worker, and nowhere else

**Files:** Modify `apps/api/src/jobs/ticketOutboxPublisher.ts`, `apps/api/src/services/ticketEvents.ts`. Test: `apps/api/src/jobs/ticketOutboxPublisher.test.ts`, `apps/api/src/routes/webhookEventOptions.contract.test.ts`.

**Produces:** `TicketEvent` variant `{ type: 'ticket.requester_replied'; payload: { commentId: string | null; previousTicketId: string | null; channel: 'assist' | 'email' | 'portal'; liveUserId: string | null } }`; `requesterReplyNotificationFromOutboxRow(row): TicketEventInput | null` with `eventId: 'ticket-outbox-<row id>'`.

- [ ] Test: a claimed `ticket.requester_replied` row enqueues exactly one job with `eventId: 'ticket-outbox-9'`, never calls `publishEvent`, and is marked published.
- [ ] Test: `TICKET_OUTBOX_EVENT_BUS_TYPES` and the webhook `EVENT_TYPES` do not contain `'ticket.requester_replied'`.
- [ ] Implement in `publishClaimedRows` (`:257`). Fix the file's "five of six" header comment.

### Task W03-7: Recipients

**Files:** Create `apps/api/src/jobs/ticketRequesterReplyNotify.ts` + `.test.ts`.

**Consumes:** `loadUserCandidate` (`services/ticketPush.ts:112`), `assertSamePartner` (`:139`), `isEligibleTicketRecipient(c, partnerId, orgId, deviceId)` (`:181`); `resolveUsersWithPermissionForOrg(orgId, perm): Promise<string[]>` (`services/usersWithPermission.ts:107`); `PERMISSIONS.TICKETS_MANAGE` (`packages/shared/src/constants/permissions.ts:67`); `createNotification(input): Promise<string | null>` (`services/userNotifications.ts:64`; `null` means the dedupe key already existed); W02's `readAssistPresenceHolder`.
**Produces:**
```ts
export const REQUESTER_REPLY_FALLBACK_CAP = 25;
export function requesterReplyDedupePrefix(ticketId: string): string // `ticket:${ticketId}:reply:`
export async function collectRequesterReplyNotifications(event, eventId: string): Promise<{ pushes: PendingPush[] }>
```
Bell row: type ticket, title `"<author> replied on <ticket number>"` (`"A person replied on <number>"` when the author has no name), `message: null`, dedupe key `requesterReplyDedupePrefix(ticketId) + eventId + ':' + userId`, metadata `{ reason: 'requester_reply', ticketId, commentId }` and nothing else. The console builds the link from the metadata (W07-4).

- [ ] Test: recipients are the assignee and `payload.liveUserId`, deduplicated.
- [ ] Test: a technician who holds presence on the ticket at delivery gets no row and no push.
- [ ] Test: with no eligible assignee or live technician, the recipient is the author of the last public staff comment that has a `userId`.
- [ ] Test: for `previousTicketId` set and nobody on the new ticket, the two rules run on the previous ticket; each person is re-authorised against the NEW ticket's organization and device.
- [ ] Test: with nobody, the first 25 eligible `TICKETS_MANAGE` holders (sorted by id) get a bell row and `pushes` is empty; a 26th holder gets nothing.
- [ ] Test: a recipient who fails re-authorisation (other partner, inactive, no ticket read, no access to the organization or the device's site) gets nothing.
- [ ] Test: the title and metadata never contain the comment's text.
- [ ] Implement.

### Task W03-8: The worker branch and the push

**Files:** Modify `apps/api/src/jobs/ticketNotifyWorker.ts`, `apps/api/src/services/ticketPush.ts`, `apps/api/src/services/expoPush.ts`. Test: `apps/api/src/jobs/ticketNotifyWorker.test.ts`, `apps/api/src/jobs/ticketNotifyWorker.leak.test.ts`, `apps/api/src/services/ticketPush.test.ts`, `apps/api/src/services/ticketPush.sql.test.ts`.

**Consumes:** `userPushTargetsQuery` (`ticketPush.ts:201`), `admitPush` (`:251`), `resolvePushJobs` (`:282`, groups tokens per user); `buildTicketPush` (`expoPush.ts:273`).
**Produces:** `PendingPush.minAppVersion?: string`; `buildTicketPush` reason `'requester_reply'` with `authorName` and `commentId?`; push data `{ type: 'ticket', reason: 'requester_reply', ticketId, commentId? }`; collapse id `ticket:<ticketId>:reply`.

- [ ] Test: the worker routes `ticket.requester_replied` to `collectRequesterReplyNotifications`; a replayed event (every `createNotification` returns `null`) sends no push.
- [ ] Test: `repliesEnabled: false` still writes the bell row and sends no push.
- [ ] Test: `resolvePushJobs` with `minAppVersion` drops a device whose `app_version` is null or lower and keeps one at or above it, per device, not per user; `ticketPush.sql.test.ts` sees `app_version` in the select.
- [ ] Test: the push title and body name the author and the ticket number and nothing from the comment (leak test; its `../services/redis` mock needs `getRedis`).
- [ ] Test: throttle and quiet hours apply as for the other ticket pushes.
- [ ] Implement.

### Task W03-9: Filters, the unread count, and marking read

**Files:** Create `apps/api/src/routes/tickets/replyNotifications.ts` + `.test.ts`. Modify `packages/shared/src/validators/tickets.ts`, `apps/api/src/routes/tickets/tickets.ts`, `apps/api/src/routes/tickets/index.ts`. Test: `apps/api/src/routes/tickets/tickets.test.ts`.

**Consumes:** `markNotificationsReadByDedupeKeyPrefix(userIds, prefix, exceptKeys)` (`userNotifications.ts:176`); W01's `author_role` projection.
**Produces:** `listTicketsQuerySchema` gains `unreadReplies` and `waitingForTechnician` (`'true' | 'false'`); every list row gains `unreadReplies: number`; `POST /tickets/:id/reply-notifications/read` → `{ marked: number }`.

- [ ] Test: `unreadReplies=true` returns only tickets with an unread notification for the caller whose dedupe key starts `ticket:<id>:reply:`; another user's unread row does not count.
- [ ] Test: `waitingForTechnician=true` returns open tickets whose last public, non-deleted comment is from the customer's side (role `requester` or `participant`; for rows with a null role, the W01 projection), and excludes a ticket whose last public comment is a technician's or the AI's.
- [ ] Test: each row carries `unreadReplies`, `0` when none; the count is loaded in one query for the page, not per row.
- [ ] Test: the read endpoint marks only the caller's rows for that ticket, answers `{ marked: 2 }`, needs ticket read, and answers 404 for a ticket outside the caller's access.
- [ ] Implement.

### Task W03-10: No new ticket-less chat

**Files:** Modify `packages/shared/src/validators/endpointChat.ts`, `apps/api/src/services/endpointMessaging/chat.ts` (`openEndpointChat`, `:190`; idempotent replay at `:211-224`), `apps/api/src/routes/endpointMessages/conversations.ts` (the list). Test: `apps/api/src/routes/endpointMessages/conversations.test.ts`.

**Produces:** `ENDPOINT_CHAT_RETIRED_CODE = 'chat_retired'`; a new open answers `409 { error: 'chat_retired' }`; each conversation in the list gains `hasText: boolean`.

- [ ] Test: opening a new chat answers 409 `chat_retired` and queues no `CHAT_OPEN` command.
- [ ] Test: a replay of an existing conversation's open still answers 200; sending and closing an open conversation are unchanged.
- [ ] Test: a listed conversation has `hasText: true` while any of its messages still has its text and `false` once the 90-day clear has emptied them; the flag is computed in the list query, not per row.
- [ ] Implement the refusal after the replay check.

**W03 parallel groups:** A = W03-1, W03-3, W03-10 in parallel, then W03-2. B = W03-4 (owns `ticketService.ts`), then W03-5. C = W03-6 and W03-7 in parallel, then W03-8 (after W03-2). D = W03-9 after W03-7. Sonnet: W03-1, W03-2, W03-3, W03-6, W03-10. Opus: W03-4, W03-5, W03-7, W03-8, W03-9.

## Wave W04: The dock shell (console)

Spec §6 "The shell", §14 (rule 14). `apps/web` and `docs/agents/ui-coherence.md`. No dependency on the API waves. Paths below are under `apps/web/src/`.

Facts taken from main (re-check at wave start):
- `AiChatSidebar` and `HelpPanel` are separate `client:load transition:persist` islands in `layouts/DashboardLayout.astro:72-73`, sharing only `RIGHT_DOCK_PANEL_CLASS` and `RIGHT_DOCK_BACKDROP_CLASS` (`components/layout/rightDockPanel.ts:14,21`).
- Each store closes the other through an async dynamic import (`stores/helpStore.ts:52`, `stores/aiStore.ts:928,940`), so for one tick both are open.
- `AiChatSidebar` renders nothing without `ai_sessions:use` (`:321`); its frame is at `:400`, backdrop `:673`, shortcut Cmd+Shift+A at `:161`. `HelpPanel`: frame `:78`, backdrop `:170`, shortcut Cmd+Shift+H at `:44`, its own close button at `:116`.
- Below `lg` the panel is the same fixed panel with a `bg-black/30` backdrop. The shared `Drawer` returns `null` when closed (`components/shared/Drawer.tsx:117`), which would reload the Help frame and drop the AI pane; the dock does not use it (see Plan calls).
- Run a test with `scripts/dev/heavy -- pnpm --filter @breeze/web test --run <exact file paths>`. The path filter is a substring match: always give full file paths.

### Task W04-1: The dock registry

**Files:** Create `stores/dockStore.ts`, `stores/dockStore.test.ts`.

**Produces** (the module imports no other store):
```ts
export type DockTool = 'ai' | 'help' | 'ticketReply';
export const useDockStore: UseBoundStore<StoreApi<{ active: DockTool | null }>>;
export function registerDockTool(tool: DockTool, handlers: { close: () => void }): () => void; // returns unregister
export function claimDock(tool: DockTool): void;   // closes every other registered tool synchronously, then sets active
export function releaseDock(tool: DockTool): void; // clears active only if it is this tool
```

- [ ] Test: with `ai` registered, `claimDock('help')` calls the `ai` handler's `close` before it returns, and `active === 'help'`.
- [ ] Test: `releaseDock('ai')` while `active === 'help'` leaves `active === 'help'`.
- [ ] Implement.

### Task W04-2: Breeze AI and Help claim the dock

**Files:** Modify `stores/aiStore.ts`, `stores/helpStore.ts`. Test: `stores/helpStore.test.ts`, `stores/aiStore.handoff.test.ts`.

- [ ] Test: opening Help while Breeze AI is open leaves `useAiStore.getState().isOpen === false` in the same tick; and the reverse.
- [ ] Implement: `open`/`toggle` call `claimDock`, `close` calls `releaseDock`; each store registers its `close` once at module load. Remove the dynamic imports.

### Task W04-3: One frame

**Files:** Create `components/layout/DockShell.tsx`, `components/layout/DockShell.test.tsx`. Modify the comment in `components/layout/rightDockPanel.ts`.

**Produces:** `DockShell` (no props). One frame (`data-testid="right-dock"`) and one backdrop (`data-testid="right-dock-backdrop"`). Each tool has a slot that stays mounted and is `hidden` when it is not the active tool.

- [ ] Test (ported from `AiChatSidebar.test.tsx:51-116` and `HelpPanel.test.tsx:81-145`): closed, the frame is `inert` with `pointer-events-none`; `shadow-2xl` only when open; the frame carries `fixed top-16 bottom-0 right-0 max-w-full`; the backdrop has `lg:hidden` and no `inset-0`; clicking it closes the active tool.
- [ ] Test: with Breeze AI open then Help opened, both slots are in the DOM and only Help's is visible.
- [ ] Test: without `ai_sessions:use`, the frame stays closed even when `useAiStore.getState().isOpen` is `true`, and the AI slot is not rendered.
- [ ] Test: below `lg` (backdrop shown), Escape closes the active tool and focus returns to the header button that opened it; at `lg` and above Escape does nothing new.
- [ ] Implement. The tool switch, if any is drawn, is `aria-pressed` buttons, never `role="tablist"` (`no-handwritten-tablist`); no `fixed inset-0` (`no-fixed-inset-overlay`).

### Task W04-4: `AiChatSidebar` becomes content

**Files:** Modify `components/ai/AiChatSidebar.tsx`. Test: `components/ai/AiChatSidebar.test.tsx`.

- [ ] Delete the frame and backdrop assertions at `AiChatSidebar.test.tsx:51-116` (they moved in W04-3); every other test in the file passes unchanged.
- [ ] Remove the frame and backdrop. `data-testid="ai-chat-sidebar"` stays on the content root (`e2e-tests` `AiChatPage.ts:16` uses it). The shortcut stays.

### Task W04-5: `HelpPanel` becomes content

**Files:** Modify `components/help/HelpPanel.tsx`. Test: `components/help/HelpPanel.test.tsx`.

- [ ] Delete `HelpPanel.test.tsx:81-145`; the shortcut, pt-BR and hydration tests pass unchanged.
- [ ] Remove the frame and backdrop. Keep the close button and its `aria-label`.

### Task W04-6: One island in the layout

**Files:** Create `layouts/dockShellMount.test.ts`. Modify `layouts/DashboardLayout.astro`.

- [ ] Test (reads the file as text): exactly one `<DockShell client:load transition:persist />`, and no `AiChatSidebar` or `HelpPanel` island.
- [ ] Implement.

### Task W04-7: Rule 14 gains the dock

**Files:** Modify `docs/agents/ui-coherence.md` (repo root).

- [ ] After the "A full page when…" bullet of rule 14, insert:

  > - The **dock** for a tool that follows the user across pages (Breeze AI, Help, Ticket reply). One dock below the header, one tool visible at a time. On wide screens it sits beside the page, which stays usable; on narrow screens it opens over the page behind a backdrop, and Escape or the backdrop closes it. A docked part of a record links to its record and yields to it when that record is open. The dock never owns a work queue, a second editor for something already on screen, or an action available only there.

- [ ] Append to that rule's *Test:* "Can the user finish the work on the record, leave and return without losing a draft, and see only one editor for the same thing?" In section 7's table, add `DockShell` to the rule 14 row.

**W04 parallel groups:** W04-1 → W04-2 → W04-3, then W04-4 and W04-5 in parallel, then W04-6. W04-7 any time. Sonnet: W04-6, W04-7. Check for the whole wave: `scripts/dev/heavy -- pnpm --filter @breeze/web test --run src/components/layout/DockShell.test.tsx src/components/ai/AiChatSidebar.test.tsx src/components/help/HelpPanel.test.tsx src/stores/dockStore.test.ts src/stores/helpStore.test.ts src/stores/aiStore.handoff.test.ts src/layouts/dockShellMount.test.ts src/lib/__tests__/shellChromeMotion.test.ts`, then open Breeze AI and Help by button and shortcut on a worktree stack at 1440 and 390 wide.

## Wave W05: The shared session and Ticket reply (console)

Spec §6 "Ticket reply", "When it appears", "The shared session"; §7. `apps/web`. Depends on W04 (the shell) and W02 (the presence contract; built against it with `fetchWithAuth` mocked).

Facts taken from main (re-check at wave start):
- `useAssistLive({ ticketId, ticket, reloadFeed, reloadTicket }): AssistLive` (`components/tickets/useAssistLive.ts:110`; constants `:11-19`; `AssistLiveEnd` `:24`) releases live on unmount and on ticket switch (`:322-329`). `useAssistLive.test.ts:138,157` and `TicketWorkbench.assistLive.test.tsx:218` pin that and are rewritten here on purpose.
- Drafts are in memory only (`lib/ticketComposerDrafts.ts:31-45`), a module with no imports that `stores/auth.ts:285` clears directly. A draft carries its mode (`TicketComposer.tsx:77`).
- `TicketWorkbench.tsx`: record context `:96`, the ticket read `:197` (the whole `GET /tickets/:id`; there is no thread-only read), live hook `:294`, upload and send `:660-684`, `live={canEdit ? assistLive : null}` `:893`.
- `aiStore.pageContext` is null while a ticket loads and can clear the AI session on an organization mismatch; it is not how the dock learns which ticket is on screen.
- `TicketAssistInfo.entryPoint` is `'form' | 'chat'` (`components/tickets/ticketConfig.ts:64`).

### Task W05-1: Drafts survive a reload

**Files:** Modify `lib/ticketComposerDrafts.ts`. Test: `lib/ticketComposerDrafts.test.ts`.

- [ ] Test: a draft set, then the module reset and re-imported, is read back from `sessionStorage`; `clearTicketComposerDrafts()` removes the storage key; a storage that throws leaves the in-memory draft working.
- [ ] Implement the mirror. The module still imports nothing.

### Task W05-2: The live manager

**Files:** Create `lib/assistLiveSession.ts`, `lib/assistLiveSession.test.ts`. Modify `components/tickets/useAssistLive.ts` (constants and `AssistLiveEnd` move to the new module and are re-exported).

**Produces** (plain module, no React):
```ts
export type AssistLiveEnd = /* today's values */ | 'presence_moved' | 'scope_changed' | 'ticket_merged' | 'ticket_continued';
export type JoinResult =
  | { ok: true; claimId: string; holderName: string; tookOverFrom: string | null }
  | { ok: false; code: 'presence_held'; holderName: string }
  | { ok: false; code: 'live_elsewhere'; ticket: { id: string; number: string } | null }
  | { ok: false; code: 'not_assist_ticket' | 'ticket_closed' | 'unavailable' | 'error' };
export function joinAssistLive(ticketId: string, opts?: { takeover?: boolean; switchTicket?: boolean }): Promise<JoinResult>;
export function createAssistLiveSession(a: { ticketId: string; claimId: string; onEnd: (end: AssistLiveEnd, name?: string) => void; onRefresh: () => void }): { leave(): Promise<void>; dispose(): void };
```

- [ ] Port all 25 cases of `useAssistLive.test.ts` to `assistLiveSession.test.ts` with fake timers (20,000 ms heartbeat, 3,000 ms refresh, 25,000 ms hidden, 45,000 ms expiry, every existing end reason).
- [ ] Test: renew calls `PUT /tickets/t1/assist-presence?renew=1&claim=c1`; leave calls `DELETE …?claim=c1`.
- [ ] Test: a renew answering `presence_moved` ends with `'presence_moved'` and sends no DELETE; `presence_taken` with `live.name: 'Alex'` ends with `'presence_taken'` and the name.
- [ ] Test: `pagehide` sends a keepalive DELETE carrying the claim.
- [ ] Test: `joinAssistLive` always sends `client=web`, maps `{ takeover: true }` to `&takeover=1` and `{ switchTicket: true }` to `&switch=1`, and maps each 409 body to its `JoinResult`.
- [ ] Implement. The heartbeat and automatic leaves carry `// runaction-exempt:` markers as `useAssistLive.ts:295` does.

### Task W05-3: The ticket session store

**Files:** Create `stores/ticketSessionStore.ts`, `stores/ticketSessionStore.test.ts`. Modify `stores/auth.ts` (nothing imported; the store registers a logout hook), `lib/__tests__/no-silent-mutations.test.ts` (`TARGET_GLOBS`).

**Consumes:** W05-2; `claimDock`/`releaseDock`/`useDockStore` (W04-1); `registerLogoutHook` (`stores/logoutHooks.ts:25`); `getOrgScope` (`hooks/useOrgScope.ts:65`); `runAction`, `ActionError` (`lib/runAction.ts:114,6`).
**Produces:**
```ts
export type CarriedTicket = { ticketId: string; orgId: string; number: string; subject: string; deviceId: string | null; deviceHostname: string | null; osAccount: string | null };
export type SessionLive = { ticketId: string | null; claimId: string | null;
  phase: 'idle' | 'joining' | 'live' | 'held' | 'elsewhere' | 'ended';
  holderName: string | null; tookOverFrom: string | null; end: AssistLiveEnd | null;
  elsewhere: { id: string; number: string } | null };
export const useTicketSessionStore: /* zustand */ {
  carried: CarriedTicket | null; pageTicketId: string | null;
  attachments: Record<string, PendingAttachment[]>; pendingSends: Record<string, PendingSend[]>;
  scrollAnchor: Record<string, string | null>;
  live: SessionLive; thread: { ticket: TicketDetail | null; loading: boolean; error: string | null }; unread: number;
  carry(ticket: CarriedTicket, opts?: { open?: boolean; joinLive?: boolean }): void;
  putAway(): void;
  join(ticketId: string, opts?: { takeover?: boolean; switchTicket?: boolean }): Promise<void>;
  leave(): Promise<void>;
  send(ticketId: string, content: string, isPublic: boolean): Promise<void>;
  upload(ticketId: string, file: File): Promise<void>;
  refresh(): Promise<void>;
  registerPage(ticketId: string, reload: () => void): () => void;
};
```

- [ ] Test: `join` answered `presence_held` gives `live.phase === 'held'` and `holderName === 'Sam'`; `join(id, { takeover: true })` then gives `'live'` and `tookOverFrom === 'Sam'`.
- [ ] Test: `join` answered `live_elsewhere` gives `phase === 'elsewhere'` with that ticket (or `elsewhere: null` when the server names none); `join(id, { switchTicket: true })` joins.
- [ ] Test: live on `t1`, `carry(t2)` does not leave `t1` by itself (the tool asks; W05-8); `putAway()` while live leaves first.
- [ ] Test: an organization scope change that excludes the carried ticket leaves live (one DELETE with the claim) and calls `putAway`; the logout hook resets the store and leaves live.
- [ ] Test: a new message found by `refresh()` while the dock shows another tool raises `unread` and changes neither `useDockStore.getState().active` nor `document.activeElement`.
- [ ] Test: `send` and `upload` go through `runAction`; a failed send stays in `pendingSends` with its error and the draft is kept.
- [ ] Test: an upload that had not finished at reload is gone from `attachments` and `thread` carries the "attach again" notice key.
- [ ] Implement. `refresh()` reads the whole ticket (`GET /tickets/:id`) and, when a page is registered for that ticket, calls its `reload` instead of fetching twice.

### Task W05-4: Compact thread

**Files:** Modify `components/tickets/TicketFeed.tsx`, `components/tickets/TicketConversation.tsx`. Test: `components/tickets/TicketFeed.test.tsx`, `components/tickets/TicketConversation.test.tsx`.

**Produces:** `compact?: boolean` on both.

- [ ] Test: with `compact`, internal notes and system rows are not rendered, and no edit or delete control renders.
- [ ] Test: with `compact` and 40 public messages, the last 20 show with a "Show earlier" control that reveals 20 more (the window is cut on the client; there is no paged read).
- [ ] Test: without `compact`, the rendered output for the existing fixtures is unchanged.
- [ ] Implement.

### Task W05-5: Compact composer

**Files:** Modify `components/tickets/TicketComposer.tsx`, `components/tickets/TicketComposerZone.tsx`. Test: `components/tickets/TicketComposer.test.tsx`, `components/tickets/TicketComposerZone.test.tsx`.

**Produces:** `compact?: boolean` on `TicketComposer`.

- [ ] Test: with `compact`, only public reply exists: no mode switch, canned responses, Log time, AI draft or `toolbarExtra`.
- [ ] Test: with `compact` and a stored draft whose mode is internal, the editor is empty and the internal draft is still stored (an internal note is never shown where it would be sent as public).
- [ ] Test: attachment chips and pending sends come from `useTicketSessionStore`, so unmounting and remounting the composer shows them again.
- [ ] Test: `TicketComposerZone` on a Breeze Assist ticket shows **Keep reply open** (`data-testid="ticket-keep-reply-open"`), which calls `carry(ticket, { open: true })` and does not join live.
- [ ] Implement.

### Task W05-6: Which ticket is on screen

**Files:** Create `components/tickets/useTicketOnScreen.ts`, `components/tickets/useTicketOnScreen.test.ts`.

**Produces:** `useTicketOnScreen(ticketId: string, reload: () => void): void`, a layout effect over `registerPage`.

- [ ] Test: mounting sets `pageTicketId`; unmounting clears it.
- [ ] Test: unmounting while live on that ticket carries it; the dock opens only when `useDockStore.getState().active === null`, otherwise only `carried` changes.
- [ ] Test: it registers from the `ticketId` prop before the ticket has loaded (no flash of a second composer).
- [ ] Implement.

### Task W05-7: The ticket page uses the session

**Files:** Modify `components/tickets/TicketWorkbench.tsx`, `components/tickets/useAssistLive.ts`, `components/tickets/ticketConfig.ts`. Test: `components/tickets/TicketWorkbench.assistLive.test.tsx`, `components/tickets/useAssistLive.test.ts`.

**Produces:** `useAssistLive` keeps its signature and becomes a view over `useTicketSessionStore`; `AssistLive` gains `heldBy: string | null`, `takeOver(): Promise<void>`, `elsewhere: { id: string; number: string } | null`, `switchHere(): Promise<void>`, `keepOpen(): void`, `carried: boolean`. `TicketAssistInfo.entryPoint` gains `'technician'`.

- [ ] Rewrite `TicketWorkbench.assistLive.test.tsx`: switching to another ticket sends no DELETE and leaves the claim; unmounting the workbench keeps the claim; Leave live sends the DELETE with the claim.
- [ ] Test: upload and send (`:660-684`) call the store's `upload` and `send`.
- [ ] Reduce `useAssistLive.test.ts` to the view: it reflects store state and calls store actions (the timer cases moved in W05-2).
- [ ] Implement, with `useTicketOnScreen(ticketId, reloadTicket)`.

### Task W05-8: Ticket reply

**Files:** Create `components/tickets/TicketReplyTool.tsx`, `components/tickets/TicketReplyTool.test.tsx`. Modify `components/layout/DockShell.tsx` (the third slot).

**Consumes:** `EntityLink` (`components/shared/EntityLink.tsx:72`); `ConfirmDialog`; W05-3 to W05-5.

- [ ] Test: it shows the number and subject as one link to the ticket, the organization, the device link and the OS account, the live line, the compact thread, the compact composer and Open ticket.
- [ ] Test: the live line is "● Live" with Leave live; "Sam is live" with Take over live (one-line confirm before it joins with `takeover`); Join live otherwise; for `elsewhere`, the other ticket named with "Leave it and join here".
- [ ] Test: when `pageTicketId === carried.ticketId` the tool renders nothing for it; when `pageTicketId` is another ticket the dock is closed and only the header button remains.
- [ ] Test: × while live opens a `ConfirmDialog` (leave live, or cancel); × while not live puts the reply away at once.
- [ ] Test: carrying a second ticket while one is carried asks to leave the current one, and the first ticket's draft is still stored afterwards.
- [ ] Test: a carried ticket that became closed, merged or continued shows the matching line with a link to the surviving ticket, and live has ended.
- [ ] Test: loading, error with Retry, and "no permission" states render (rule 15).
- [ ] Implement.

### Task W05-9: The header button

**Files:** Modify `components/layout/Header.tsx`. Test: `components/layout/Header.test.tsx`.

- [ ] Test: `data-testid="ticket-reply-toggle"` exists only while a reply is carried; it shows a live dot when live and an unread dot when `unread > 0`; clicking it claims the dock for `ticketReply`. `Header.test.tsx:49-50` mocks the stores as plain functions and needs the new one.
- [ ] Implement.

### Task W05-10: Copy in eight locales

**Files:** Modify `locales/*/tickets.json`, `locales/*/common.json` (en, de-DE, es-419, fr-FR, fr-CA, it-IT, pt-BR, tr-TR).

- [ ] Every `AssistLiveEnd` value has an `ended.<value>` key (`keyUsage.test.ts` checks only the prefix of a dynamic key, so a missing leaf would render as a raw key): add a test that lists the union's values and asserts each key exists in `en`.
- [ ] Add the keys used by W05-5 and W05-8 in all eight locales, translated (`translationCoverage.test.ts` caps values left in English). No "AI chat" wording (`aiVocabulary`).
- [ ] Run `localeParity.test.ts`, `translationCoverage.test.ts`, `humanizedKeyRegression`, `keyUsage.test.ts`.

**W05 parallel groups:** A = W05-1, W05-2, W05-4 in parallel. Then W05-3. Then B = W05-5; C = W05-6 → W05-7; D = W05-8 → W05-9, the three in parallel. W05-10 last. Sonnet: W05-1, W05-4, W05-10. Opus: the rest. Check for the whole wave on a worktree stack: acceptance steps 1 to 3 and 5 by hand at 1440 and 390 wide.

## Wave W06: Start chat, and the Chat tab goes (console)

Spec §5, §10 (first, third and fourth rows), §14. `apps/web`. Depends on W05 (`useTicketSessionStore.carry`) for W06-3; W06-6 to W06-8 depend on nothing. Built against W01's contract with `fetchWithAuth` mocked. Paths are under `apps/web/src/`.

Facts taken from main (re-check at wave start):
- No single device action registry is in use. `components/devices/list/deviceActions.ts` (`buildDeviceActions` `:245`, `RowOnlyDeviceActionId` `:40`, `DEVICE_ACTION_PERMISSIONS` `:68`) is imported only by tests. The menus that ship are hand-written: `components/devices/DeviceList.tsx:3870-4080`, `components/devices/DeviceCard.tsx:468-570`, and `components/devices/DeviceActions.tsx` (phone sheet near `:990`, desktop menu `:1400`, a `compact` layout at `:753`).
- `OrgDevicesTab.tsx:311` renders `DeviceList` without `onAction`, so Start chat must work inside `DeviceList` itself.
- Clicking a menu item unmounts the menu, so the dialog's state lives in the host, not in the item.
- `SendMessageDialog` (`components/endpointMessages/SendMessageDialog.tsx:73`, props `{ open, onClose, targets, devices }` `:30`) is the model for a device dialog that uses `runAction`.
- `showToast` has `action: { label, onClick }` and no link field (`components/shared/Toast.tsx:16`, `:77`).
- `DeviceDetails.tsx`: `Tab` union `:113-146`, `VALID_TABS` `:253`, `tabFromHash` `:302`, `canChat` `:477-481`, the chat tab entry `:755-765`, the panel `:1240`.
- `lib/endpointChat.ts`: `listConversations` `:109`, `getConversation` `:116`, `sendChatMessage` `:148`, `closeConversation` `:165`, `createConversationPoller` `:199`, `mergeMessages` `:97`, `isLiveStatus` `:92`. The chat read API is gated on `endpoint_messages:read` (`apps/api/src/routes/endpointMessages/conversations.ts:90`).
- `CreateTicketPage` prefills only `#orgId` (`:36`); it cannot prefill a device.
- No e2e spec clicks the Chat tab.

### Task W06-1: Copy in eight locales

**Files:** Modify `locales/*/devices.json`, `locales/*/tickets.json`.

- [ ] Add, translated in all eight locales: `devices:startChat.{menuLabel,title,who,signedInNow,sharedAccount,openRequests,openTicket,firstMessage,subject,explain,explainOffline,send,noAccount,createTicket,sendMessage,accountsChanged,loadFailed,retry,retryJoin,created}`, `devices:startChat.reasons.{requests_off,messaging_off,agent_unsupported,no_recipient,no_permission,rate_limited}`, `tickets:deviceTicketsTab.earlierChats.{title,empty,readOnly,ended}`.
- [ ] English values fixed by the spec: `menuLabel` "Start chat"; `send` "Send and join"; `explain` "{{name}} gets a notification on {{device}} and this opens as a request in Breeze Assist. A ticket is created and assigned to you."; `explainOffline` "{{device}} is offline. {{name}} will see this when it is next online."; `sharedAccount` "This request belongs to that account."
- [ ] Run `src/lib/i18n/localeParity.test.ts`, `translationCoverage.test.ts`.

### Task W06-2: The client for the two routes

**Files:** Create `lib/assistRecipients.ts`, `lib/assistRecipients.test.ts`. Modify `lib/__tests__/no-silent-mutations.test.ts` (`TARGET_GLOBS`).

**Produces:**
```ts
export function getAssistRecipients(deviceId: string): Promise<AssistRecipientsResponse>;
export function startAssistRequest(deviceId: string, body: { recipientRef: string; subject: string; message: string; clientNonce: string }):
  Promise<{ ok: true; result: AssistRequestStartResult } | { ok: false; reason: AssistStartRefusal | 'nonce_conflict' }>;
```

- [ ] Test: GET parses `available`, `reason`, `recipients`. POST goes through `runAction` with no success toast of its own, sends the `clientNonce` it was given, and maps each 409 and the 429 to its reason.
- [ ] Implement.

### Task W06-3: `StartChatDialog`

**Files:** Create `components/devices/startChat/StartChatDialog.tsx`, `StartChatDialog.test.tsx`.

**Consumes:** `shared/Dialog` (`DialogProps`, `shared/Dialog.tsx:142`); `EntityLink`; W06-2; `useTicketSessionStore.getState().carry(ticket, { open: true, joinLive: true })` (W05-3); `navigateTo` (`lib/navigation.ts:64`).
**Produces:** `StartChatDialog({ open, onClose, device }: { open: boolean; onClose: () => void; device: { id: string; name: string; status: string; orgId: string; orgName: string; siteId: string | null; siteName: string | null } })`.

- [ ] Test: the header links the organization, site and device. One eligible account is preselected; with two, none is, and Send and join is disabled until one is chosen. A shared account shows the shared-account line.
- [ ] Test: choosing an account lists its open requests, each with Open ticket; Send and join stays enabled.
- [ ] Test: the subject fills from the message's first line (at most 120 characters) until the subject is edited by hand; a 10,001-character message is refused in the form.
- [ ] Test: for an offline device the explanation is the offline sentence.
- [ ] Test: Send and join is disabled while a send is in flight; a retry after a network error sends the same `clientNonce`; reopening the dialog makes a new one.
- [ ] Test: `recipient_changed` reloads the accounts, keeps the typed message and subject, and shows the accounts-changed line.
- [ ] Test: a good send closes the dialog, shows one toast naming the ticket with an "Open ticket" action, and calls `carry(…, { open: true, joinLive: true })`; the page's URL and hash are unchanged.
- [ ] Test: the ticket was created but the join failed → the dock still opens on that ticket and its live line offers Retry join; no second ticket is created.
- [ ] Test (rule 15): loading; no eligible account (the reason, a Create ticket link to `/tickets/new#orgId=<id>`, and Send message where `endpoint_messages:send` allows); load error with Retry; no permission.
- [ ] Implement.

### Task W06-4: One hook for every host

**Files:** Create `components/devices/startChat/useStartChat.tsx`, `useStartChat.test.tsx`.

**Produces:**
```ts
export const START_CHAT_ACTION_ID = 'start-chat';            // data-testid "device-action-start-chat"
export function useStartChat(): {
  open(device: StartChatDevice): void;
  dialog: ReactNode;                                           // the host renders this once, outside its menu
  gateFor(deviceId: string): { loading: boolean; disabledReason?: string }; // asks the server when the menu opens, not before
};
```

- [ ] Test: the dialog stays open after the menu that opened it unmounts.
- [ ] Test: `gateFor` fetches recipients once per device per menu open; `available: false` with `requests_off`, `messaging_off`, `agent_unsupported` or `no_permission` gives the translated reason as `disabledReason`; `no_recipient` leaves the action enabled (the dialog explains it).
- [ ] Implement.

### Task W06-5: Every device menu offers it

**Files:** Create `components/devices/startChat/startChatHosts.contract.test.tsx`. Modify `components/devices/DeviceList.tsx`, `components/devices/DeviceCard.tsx`, `components/devices/DeviceActions.tsx`, `components/devices/list/deviceActions.ts` + `deviceActions.test.ts`.

- [ ] Contract test, part 1: render each host (the `DeviceList` row menu, `DeviceCard`, `DeviceActions` desktop and phone layouts), open its menu, and expect `device-action-start-chat`; a disabled item carries the reason as its `title`.
- [ ] Contract test, part 2 (source scan): every file under `components/` that renders a device menu item for `run-script` also imports from `devices/startChat/`. A new device menu that forgets Start chat fails here.
- [ ] Test: selecting several devices offers no Start chat (it is not a bulk action).
- [ ] Add `START_CHAT_ACTION_ID` to `deviceActions.ts` as a row-only action with its permissions, and the item to each host through `useStartChat`.

### Task W06-6: The Chat tab is removed

**Files:** Create `components/devices/DeviceDetails.chatRedirect.test.tsx`. Modify `components/devices/DeviceDetails.tsx`. Delete `components/devices/DeviceDetails.chatTab.test.tsx`.

- [ ] Test: `tabFromHash('chat')` and `tabFromHash('chat/abc')` return `'tickets'`; the tab list has no chat entry; landing on `#chat/abc` rewrites the hash to `#tickets` with `replaceState`, keeping `abc` for W06-7 to open.
- [ ] Remove the tab, `canChat` and the panel mount.

### Task W06-7: Earlier chats, read-only

**Files:** Create `components/endpointMessages/EarlierChats.tsx`, `EarlierChats.test.tsx`. Modify `components/tickets/DeviceTicketsTab.tsx`, `lib/endpointChat.ts` + `endpointChat.test.ts`. Delete `components/endpointMessages/DeviceChatPanel.tsx`, `DeviceChatPanel.test.tsx`.

**Consumes:** W03-10's `hasText: boolean` on each conversation of the list.
**Produces:** `EarlierChats({ deviceId, orgId })`.

- [ ] Test: it renders nothing when the caller lacks `endpoint_messages:read`, when the list is empty, or when no conversation has `hasText`.
- [ ] Test: otherwise it lists the chats and shows a chosen transcript read-only; a chat that is still live (`isLiveStatus`) keeps Send and End, and nothing can start a new one.
- [ ] Test: a send answered `chat_retired` shows "Use Start chat".
- [ ] Remove `openConversation` and `deviceChatCapability` from `lib/endpointChat.ts`; keep list, get, send, close, the poller and `mergeMessages`.

### Task W06-8: The policy editor loses "allow replies"

**Files:** Modify `components/configurationPolicies/featureTabs/HelperTab.tsx` + `HelperTab.test.tsx`.

- [ ] Test: no `helper-allow-user-reply` control; a stored `{ enabled: true, allowUserReply: false }` saves back byte-for-byte when another field changes; a new policy saves `{ enabled: false }` with no `allowUserReply` key.
- [ ] Implement.

### Task W06-9: Remove dead copy

**Files:** Modify `locales/*/` (the `endpointChat.*` keys no longer used and `policies:…helperTab.allowUserReply*`).

- [ ] Run `keyUsage.test.ts`, `localeParity.test.ts`.

**W06 parallel groups:** W06-1 first. Then three groups in parallel: A = W06-2 → W06-3 → W06-4 → W06-5; B = W06-6 → W06-7; C = W06-8. W06-9 last. Sonnet: W06-1, W06-8, W06-9. Opus: the rest. PR statement (rules 3, 6, 9, settings rule 9): Start chat defined once in `startChat/` and offered by four hosts, guarded by the contract test; the three hand-written device menus are existing rule 3 debt and are not merged here; outbound contact has one home before and after; `allowUserReply` goes from 1 place to 0.

## Wave W07: Hearing about a reply, and who wrote what (console and portal)

Spec §7 (Take over, Continue here), §8 (toast, filters), §9. `apps/web`, `apps/portal`. Depends on W05 (the session store and `TicketComposerZone`); built against W01 to W03 contracts.

Facts taken from main (re-check at wave start):
- `NotificationCenter.tsx`: `buildHref` `:186` (a ticket row links to `/tickets`, `:205`), `normalizeNotification` `:236` (drops all metadata except `outcome`, `:259-273`), `ringForArrivals` `:321`, the stream handler `:371` (the event carries only an id, `:373`).
- `ticketsPageHash.ts`: `parseHash` `:55` treats any part it does not know as the focused ticket (`:66-68`); `QueueHash` `:86`; `hashFor` `:95` takes positional arguments and has 25 callers, all in `TicketsPage.tsx`.
- `TicketQueueFilters` is not built on `components/filters/` (existing rule 6 debt; stated in the PR, not fixed here).
- The API reads list flags as `'true'`; the hash writes `=1`.
- The console has no editor for ticket push preferences; only the phone app does. The "A person replies" switch is phone-only (W08-10).
- `TicketComposer` already draws a recipient line (`:437-452`, test id `ticket-composer-recipient`).
- The live copy lives under `tickets:ticketWorkbench.assistLive` (`locales/en/tickets.json:749`).

### Task W07-1: Copy and types

**Files:** Modify `locales/*/common.json`, `locales/*/tickets.json`, `components/tickets/ticketConfig.ts`.

- [ ] Add in all eight locales: `common:layout.notifications.replyToast.open`; `tickets:ticketsPage.{unreadReplies,waitingForTechnician}`; `tickets:ticketQueueList.unreadReplies_{one,other}`; `tickets:ticketFeed.channel.{assist,email,portal}`; `tickets:ticketFeed.startedRequest` ("{{name}} started this request"); `tickets:ticketComposer.replyVia.{assist,email}` ("Reply to {{name}} · via Breeze Assist" / "· via email"); `tickets:ticketWorkbench.assistLive.{heldBy,takeOver,continueHere,liveElsewhere,leaveOtherAndJoin}` and `.takeOverConfirm.{title,message,confirm}`.
- [ ] `ticketConfig.ts`: `TicketSummary.unreadReplies?: number`; `TicketComment.channel?: TicketCommentChannel | null`, `authorRole?: TicketAuthorRole | null`; `TicketAssistInfo.startedBy?: { name: string } | null`, `live?: { name: string; self: boolean } | null`.
- [ ] Run the locale tests.

### Task W07-2: The hash learns two filters and a message

**Files:** Modify `components/tickets/ticketsPageHash.ts` + `ticketsPageHash.test.ts`, `components/tickets/TicketsPage.tsx`.

**Produces:** `QueueHash` gains `unreadReplies: boolean`, `waitingForTechnician: boolean`, `comment: string | null`. `hashFor(q: Partial<QueueHash> & { selection: string | null }): string`.

- [ ] Test: `unreadReplies=1`, `waitingForTechnician=1` and `comment=<id>` round-trip; none of them is ever read as the focused ticket; the defaults write nothing; `#T-2026-0001` still parses as before.
- [ ] Convert the 25 callers in `TicketsPage.tsx` to the object form; `TicketsPage.test.tsx` passes unchanged.

### Task W07-3: The two filters and the unread mark

**Files:** Modify `components/tickets/TicketQueueFilters.tsx` + test, `components/tickets/TicketQueueList.tsx` + test, `components/tickets/TicketsPage.tsx` + test.

- [ ] Test: two controls, "Unread replies" and "Waiting for technician"; each writes the hash, sends `unreadReplies=true` / `waitingForTechnician=true` to the API, counts as an active filter and is cleared by Clear filters.
- [ ] Test: a row with `unreadReplies > 0` shows `ticket-row-unread-<id>` with the count in its accessible name; `0` shows nothing.
- [ ] Test: with "Unread replies" on and no results, the empty state says so and offers to clear the filter.
- [ ] Implement.

### Task W07-4: The toast

**Files:** Create `components/layout/replyToast.ts`, `replyToast.test.ts`, `components/layout/NotificationCenter.replyToast.test.tsx`. Modify `components/layout/NotificationCenter.tsx`.

**Consumes:** W03-7's bell row (title, metadata `{ reason: 'requester_reply', ticketId, commentId }`); `useTicketSessionStore` (`carried`, `pageTicketId`); `hashFor` (W07-2).
**Produces:**
```ts
export const REPLY_TOAST_BURST_MS = 60_000;
export function replyToastsFor(arrivals: Notification[], ctx: { carriedTicketId: string | null; pageTicketId: string | null; lastToastAt: Map<string, number>; now: number }): { ticketId: string; title: string; href: string }[];
```

- [ ] Test: one toast per ticket per 60 seconds; none for the carried ticket or the ticket on screen; none for rows that were already there on the first load; a row of another kind never toasts here.
- [ ] Test: `normalizeNotification` keeps `reason`, `ticketId` and `commentId`; `buildHref` for such a row is `/tickets#<ticketId>&comment=<commentId>` (no `comment` part when there is none), and other ticket rows keep `/tickets`.
- [ ] Test (component): a stream nudge that brings a reply row shows a toast whose text is the row's title and whose action opens the href; the dock's active tool and the focused element do not change.
- [ ] Implement in `ringForArrivals`.

### Task W07-5: Opening a thread marks its replies read

**Files:** Modify `stores/ticketSessionStore.ts` + test, `components/tickets/TicketWorkbench.tsx`.

- [ ] Test: showing a ticket's thread on the page or in the dock while the document is visible calls `POST /tickets/<id>/reply-notifications/read` once per new reply, sets that row's `unreadReplies` to `0` and the session's `unread` to `0`; a hidden document does not call it.
- [ ] Implement; the call carries a `// runaction-exempt:` marker (it is not a user mutation and must not toast).

### Task W07-6: Who wrote it, and how it came

**Files:** Modify `components/tickets/TicketFeed.tsx` + test, `components/tickets/TicketConversation.tsx` + test.

- [ ] Test: a message shows "Dana · Email · 10:38"; `console` and a null channel show no channel; the channel is text beside the time, with no colour of its own.
- [ ] Test: a ticket with `assist.startedBy` opens with "Sam started this request" and Sam's message as Sam's; the requester card for the description is not drawn. Without `startedBy` the opening is unchanged.
- [ ] Test: `comment=<id>` in the hash scrolls to that message and marks it once; an id that is not in the thread does nothing.
- [ ] Test: the same holds in `compact` mode (the dock).
- [ ] Implement.

### Task W07-7: "Reply to Dana · via Breeze Assist"

**Files:** Modify `components/tickets/TicketComposer.tsx` + test.

- [ ] Test: on a Breeze Assist ticket the recipient line reads "Reply to Dana · via Breeze Assist"; on an email ticket "· via email"; it is text, not a control; internal-note mode shows no such line. Update the existing `ticket-composer-recipient` assertions.
- [ ] Implement.

### Task W07-8: Take over, Continue here, live elsewhere, on the ticket

**Files:** Modify `components/tickets/TicketComposerZone.tsx` + test.

**Consumes:** `AssistLive` from W05-7 (`heldBy`, `takeOver`, `elsewhere`, `switchHere`); `assist.live` (W02-9); `ConfirmDialog`.

- [ ] Test: with `assist.live = { name: 'Sam', self: false }` the line reads "Sam is live" with Take over live; choosing it opens a one-line confirm, and only confirming calls `takeOver()`.
- [ ] Test: with `self: true` and no local claim it offers Continue live here, which joins without a confirm.
- [ ] Test: `elsewhere` names the other ticket as a link and offers "Leave it and join here" (`switchHere()`).
- [ ] Test: the previous holder's page shows "Alex joined live" (the existing `presence_taken` end) and keeps its draft.
- [ ] Implement.

### Task W07-9: The portal shows the same opening

**Files:** Modify `apps/portal/src/components/portal/TicketDetails.tsx` (the opening near `:416`) and its test (create one beside it if none exists), the portal's locale files.

- [ ] Test: a ticket with `startedBy` opens with "Sam started this request" and Sam's message as the IT team's; without it the opening is unchanged; a comment with role `participant` shows its author's name, not "You".
- [ ] Implement, reading `startedBy` and `authorRole` from the portal API (W01-9).

**W07 parallel groups:** W07-1 first. Then in parallel: A = W07-2 → W07-3; B = W07-4 → W07-5; C = W07-6; D = W07-7 → W07-8; E = W07-9. Sonnet: W07-1, W07-2, W07-9. Opus: the rest. PR statement: the "A person replies" switch has no console home (the phone app is its one home, 0 → 1); `TicketQueueFilters` is still outside the shared filter components (existing debt).

## Wave W08: Phone

Spec §11, §7, §8. `apps/mobile` only. Depends on W01 (recipients, start, `assist` fields), W02 (presence contract) and W03 (push reason, filters, preference) being merged; it builds against their contracts with `./api` mocked.

Facts taken from main (re-check at wave start):
- Vitest here is node-only and collects `src/**/*.test.ts` (`apps/mobile/vitest.config.ts:27`). A `.tsx` file cannot be tested, so every decision lives in a pure `.ts` module with its own test; screens are wiring and are checked by typecheck and by hand.
- The app does not depend on `@breeze/shared` (`services/ticketPushPrefs.ts:9`). Channel, role and refusal unions are declared locally and kept equal to the shared ones by the values in "Enum values".
- There is no locale system. Copy lives in `*Copy.ts` modules. No em dashes in new copy.
- `TicketDetailScreen.tsx` is 1,231 lines. New logic goes in the new hook and component, not in the screen.
- Run a test with `scripts/dev/heavy -- pnpm --filter breeze-mobile test <path>` (the script is already `vitest run`; no `--` before the path).

### Task W08-1: The push parser and route learn `requester_reply`

**Files:** Modify `src/services/notifications.ts`, `src/navigation/pushRouting.ts`, `src/navigation/navigationRef.ts`, `src/navigation/MainNavigator.tsx`, `src/navigation/PushTapRouter.tsx`. Test: `src/services/notifications.test.ts`, `src/navigation/pushRouting.test.ts`, `src/navigation/navigationRef.test.ts`.

**Consumes:** `parseTicketData(data): TicketPushData | null` (`notifications.ts:319`, rejects unknown reasons at `:324`); `resolvePushRoute` (`pushRouting.ts:27`); `navigateToTicket(ticketId, options: TicketOpenOptions = {})` (`navigationRef.ts:52`); `TicketDetailParams` (`MainNavigator.tsx:60`).
**Produces:** `TicketPushData.reason` gains `'requester_reply'` and `commentId?: string`. The ticket route becomes `{ kind: 'ticket', ticketId, commentId?, composeMode?: 'reply' }`. `TicketOpenOptions.commentId?`, `TicketDetailParams.commentId?`. Absent keys are omitted, never set to `undefined`.

- [ ] Test "parseTicketData accepts requester_reply with commentId": `{ type:'ticket', reason:'requester_reply', ticketId:'t1', commentId:'c1' }` parses with both ids; a non-string `commentId` is dropped; `reason:'bogus'` is still `null`.
- [ ] Test "requester_reply routes with commentId and reply mode": the route equals `{ kind:'ticket', ticketId:'t1', commentId:'c1', composeMode:'reply' }`; an `assigned` push still equals exactly `{ kind:'ticket', ticketId:'t1' }`.
- [ ] Test "navigateToTicket threads commentId": params carry `commentId`; a plain open's param keys stay `['ticketId']` (`navigationRef.test.ts:172-178`).
- [ ] Implement: widen the reason union, pass the fields through. A reply tap opens the ticket in public reply mode without raising the keyboard and never joins live.

### Task W08-2: The app reports its version, and the gate opens with it

**Files:** Modify `src/services/notifications.ts`, `src/services/api.ts`, `apps/mobile/app.json`, `apps/mobile/package.json`, `apps/mobile/STORE_SUBMISSION.md`, `packages/shared/src/utils/mobilePushReasons.ts` (the one constant). Test: `src/services/notifications.test.ts`, `src/config/appJson.test.ts`.

**Consumes:** `registerPushToken(token, platform)` (`api.ts:1326`), which posts `{ token, platform }`.
**Produces:** `registerPushToken(token: string, platform: 'ios' | 'android', appVersion?: string)` posting `{ token, platform, appVersion }`, with the version read from `Constants.expoConfig?.version`. W03-3 stores it.

- [ ] Test: with `expo-constants` mocked to version `'1.0.8'` (the file already mocks it at `:19`), the calls at `:75`, `:92` and `:272` expect `('APNS-TOKEN', 'ios', '1.0.8')`.
- [ ] Implement the third argument.
- [ ] In the same PR, and only once W08-1 is in it: set the store version to the next unused patch (`1.0.7` → `1.0.8` as of main; re-check at wave start and before merge) in `apps/mobile/app.json`, `apps/mobile/package.json` and `apps/mobile/STORE_SUBMISSION.md`, as the release skill's store-version step does, and set `REQUESTER_REPLY_PUSH_MIN_APP_VERSION` in `packages/shared/src/utils/mobilePushReasons.ts` to the same value.
- [ ] Test (`src/config/appJson.test.ts`): the app's `expo.version` is at or above the constant read from that shared file's text, so a build that reports a version always knows the reason.

### Task W08-3: Presence service

**Files:** Create `src/services/assistPresence.ts`, `src/services/assistPresence.test.ts`. Modify `src/services/api.ts`.

**Consumes:** `coreRequest<T>` (`api.ts:629`); `ApiError { code?, statusCode? }` (`api.ts:181`, built at `:595`). The W02 contract.
**Produces:**
```ts
type PresenceResult =
  | { ok: true; claimId: string; liveName: string; previousName: string | null; expiresInMs: number }
  | { ok: false; code: 'presence_held'; liveName: string }
  | { ok: false; code: 'live_elsewhere'; ticketId: string | null; ticketNumber: string | null }
  | { ok: false; code: 'presence_moved' | 'presence_taken' | 'ticket_closed' | 'not_assist_ticket' | 'unavailable' | 'error'; liveName?: string };
joinPresence(ticketId: string, opts?: { takeover?: boolean; switchTicket?: boolean }): Promise<PresenceResult>
renewPresence(ticketId: string, claimId: string): Promise<PresenceResult>
leavePresence(ticketId: string, claimId: string): Promise<void>
```
`ApiError` gains `body?: Record<string, unknown>` so a 409's detail (holder name, other ticket) reaches the caller.

- [ ] Test: join calls `PUT /tickets/t1/assist-presence?client=mobile`; with `takeover` it adds `&takeover=1`; with `switchTicket` it adds `&switch=1`; renew calls `?renew=1&claim=c1`; leave calls `DELETE …?claim=c1`.
- [ ] Test: a 409 with body `{ code:'presence_held', live:{ name:'Sam' } }` maps to `{ ok:false, code:'presence_held', liveName:'Sam' }`; a 409 `live_elsewhere` maps `ticket.id` and `ticket.number` (both `null` when the body's `ticket` is `null`); a 503 maps to `unavailable`.
- [ ] Implement.

### Task W08-4: Live controller

**Files:** Create `src/screens/tickets/assistLive.ts`, `src/screens/tickets/assistLive.test.ts`.

**Consumes:** Task W08-3. The dependency-injection precedent `createSessionRevalidator(deps)` (`sessionRevalidation.ts:47`).
**Produces:**
```ts
const LIVE_HEARTBEAT_MS = 20_000; const LIVE_REFRESH_MS = 3_000; const LIVE_TTL_MS = 45_000;
type LiveState =
  | { kind: 'idle' } | { kind: 'joining' } | { kind: 'live'; claimId: string }
  | { kind: 'held'; name: string; self: boolean }
  | { kind: 'elsewhere'; ticketId: string | null; ticketNumber: string | null }
  | { kind: 'ended'; reason: 'left' | 'away' | 'moved' | 'taken' | 'closed' | 'unavailable'; name?: string };
createLiveSession(deps: { api: typeof import('../../services/assistPresence'); ticketId: string;
  setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout; now: () => number;
  onChange: (s: LiveState) => void; onRefresh: () => void }): {
  join(): Promise<void>; takeOver(): Promise<void>; continueHere(): Promise<void>; switchHere(): Promise<void>;
  leave(): Promise<void>; onBackground(): Promise<void>; dispose(): void; readonly state: LiveState };
liveBarCopy(state: LiveState, holder: { name: string; self: boolean } | null): { line: string; action: 'join' | 'take_over' | 'continue_here' | 'leave' | 'switch' | null; actionLabel: string | null }
```

- [ ] Test "a new session never joins": after `createLiveSession`, the api's `joinPresence` has zero calls (a push tap never joins live).
- [ ] Test "heartbeats with the claim": after `join()` resolves with `claimId:'c1'`, advancing 20,000 ms calls `renewPresence('t1','c1')` once.
- [ ] Test "refreshes only while live": `onRefresh` fires every 3,000 ms while `live`, and not after `leave()`.
- [ ] Test "background leaves": `onBackground()` calls `leavePresence('t1','c1')` and the state is `{ kind:'ended', reason:'away' }`.
- [ ] Test "moved and taken": a renew answering `presence_moved` ends with `reason:'moved'`; `presence_taken` with `liveName:'Alex'` ends with `reason:'taken', name:'Alex'`.
- [ ] Test "held and elsewhere": a join answering `presence_held` gives `{ kind:'held', name:'Sam', self:false }`; `live_elsewhere` gives `{ kind:'elsewhere', ticketNumber:'T-1001', … }`; `takeOver()` joins with `takeover`, `switchHere()` with `switchTicket`.
- [ ] Test `liveBarCopy`: idle with no holder → action `join`, label "Join live"; holder `{ self:true }` → `continue_here`, "Continue live here"; holder `{ name:'Sam', self:false }` → line "Sam is live", action `take_over`, "Take over live"; live → line "Live", action `leave`, "Leave live".
- [ ] Implement.

### Task W08-5: Thread copy

**Files:** Create `src/screens/tickets/assistThreadCopy.ts`, `src/screens/tickets/assistThreadCopy.test.ts`. Modify `src/services/tickets.ts` (types only).

**Consumes:** `TicketComment` (`tickets.ts:57`), `TicketDetail` (`tickets.ts:86`, has no `assist` field today although the API returns one).
**Produces:** `TicketDetail.assist?: { entryPoint: 'form' | 'chat' | 'technician'; startedBy: { name: string } | null; live: { name: string; self: boolean } | null; … }`; `TicketComment.channel?: 'assist' | 'email' | 'portal' | 'console' | null`, `authorRole?: 'requester' | 'participant' | 'technician' | 'ai_assistant' | 'system' | null`.
`openingLine(ticket): string | null`, `channelLabel(channel): string | null`, `commentMeta(c: TicketComment, now: number): string`.

- [ ] Test: `openingLine` is "Sam started this request" when `assist.startedBy` is `{ name: 'Sam' }`, and `null` when it is `null` or the ticket has no `assist`.
- [ ] Test: `channelLabel('email')` is "Email", `'assist'` is "Breeze Assist", `'portal'` is "Portal", `'console'` and `null` give `null`.
- [ ] Test: `commentMeta` gives "Dana · Email · 2m"; with no channel, "Dana · 2m". No string in the module contains an em dash.
- [ ] Implement.

### Task W08-6: Ticket screen wiring

**Files:** Create `src/screens/tickets/useTicketLive.ts`, `src/screens/tickets/components/AssistLiveBar.tsx`. Modify `src/screens/tickets/TicketDetailScreen.tsx`.

**Consumes:** W08-4, W08-5; `initialCommentMode` (`commentMode.ts:58`), `DEFAULT_COMMENT_MODE = 'internal'` (`:42`); AppState as injected at `RootNavigator.tsx:235`.

- [ ] `useTicketLive(ticket)` owns one `createLiveSession`, calls `onBackground()` when AppState becomes `background` (not `inactive`, which iOS reports for a pulled-down notification shade), and disposes on unmount and on ticket change.
- [ ] The 3-second refresh uses a `refreshThread()` that does not bump `loadGeneration` (`TicketDetailScreen.tsx:273`); otherwise it cancels the reload after a send and shows "Comment added, but the ticket could not be refreshed" (`:481-486`).
- [ ] `AssistLiveBar` renders `liveBarCopy` for a ticket with `assist`; nothing for other tickets.
- [ ] Joining, taking over or continuing switches the composer to public reply. Internal note stays the default otherwise.
- [ ] The opening line and `commentMeta` render in the thread. `commentId` in the params scrolls to that message.
- [ ] Opening the screen in the foreground calls the W03 read endpoint (`markRepliesRead`, Task W08-9).
- [ ] Check: `scripts/dev/heavy -- pnpm --filter breeze-mobile typecheck`; by hand on a simulator against a worktree stack: join, reply, background the app, see "Sam has left" in Assist.

### Task W08-7: Start chat service and form logic

**Files:** Create `src/services/assistStart.ts` + `.test.ts`, `src/screens/devices/startChatForm.ts` + `.test.ts`.

**Produces:**
```ts
type AssistStartRefusal = 'requests_off' | 'messaging_off' | 'agent_unsupported' | 'no_recipient' | 'recipient_changed' | 'no_permission' | 'rate_limited';
type AssistRecipient = { ref: string; displayName: string; signedInNow?: boolean; openRequests: { ticketId: string; number: string; subject: string }[] };
getAssistRecipients(deviceId: string): Promise<{ available: boolean; reason?: AssistStartRefusal; recipients: AssistRecipient[] }>
startAssistRequest(deviceId: string, body: { recipientRef: string; subject: string; message: string; clientNonce: string }): Promise<{ ok: true; ticketId: string; ticketNumber: string } | { ok: false; reason: AssistStartRefusal }>
orderRecipients(r: AssistRecipient[]): AssistRecipient[]      // signed-in first, then by name
initialRecipient(r: AssistRecipient[]): string | null         // the ref when exactly one, else null
subjectFromMessage(message: string): string                   // first line, trimmed, at most 120 characters
explanationSentence(a: { name: string; hostname: string; offline: boolean }): string
refusalCopy(reason: AssistStartRefusal): string
canSend(a: { recipientRef: string | null; message: string; sending: boolean }): boolean
```

- [ ] Test: `orderRecipients` puts `signedInNow` first; `initialRecipient` returns the ref for one account and `null` for two.
- [ ] Test: `explanationSentence({ name:'Dana', hostname:'DESK-014', offline:true })` is "DESK-014 is offline. Dana will see this when it is next online."; online: "Dana gets a notification on DESK-014 and this opens as a request in Breeze Assist. A ticket is created and assigned to you."
- [ ] Test: a retry after a network error sends the same `clientNonce`; `recipient_changed` returns `{ ok:false, reason:'recipient_changed' }` and the caller's message is untouched.
- [ ] Test: `refusalCopy` has a distinct sentence for each of the seven reasons; `canSend` is false with no recipient, an empty message or while sending.
- [ ] Implement.

### Task W08-8: Start chat sheet on the device screen

**Files:** Create `src/screens/devices/StartChatSheet.tsx`. Modify `src/screens/devices/DeviceDetailScreen.tsx`.

**Consumes:** Task W08-7; the sheet pattern in `screens/tickets/components/ContactPickerSheet.tsx:45` (Modal, scrim `rgba(0,0,0,0.55)`, `radii.xl`); the Actions block at `DeviceDetailScreen.tsx:453`.

- [ ] "Start chat" in Actions. Disabled with `refusalCopy(reason)` beneath it when recipients answer `available:false`.
- [ ] The sheet shows Who (none preselected when several), the chosen account's open requests each with Open ticket, the message, the explanation, and Send and join.
- [ ] No eligible account: the explanation and a plain "Create ticket" link to the existing screen. It cannot prefill the device (`CreateTicket` takes no params, `MainNavigator.tsx:68`); that is accepted for this phase.
- [ ] Send and join calls `navigateToTicket(ticketId, { composeMode:'reply', focusComposer:true })`; the ticket screen then joins live.
- [ ] `recipient_changed` reloads the accounts and keeps the typed message.
- [ ] Check: typecheck, and by hand on a simulator.

### Task W08-9: Tickets filters and the unread mark

**Files:** Modify `src/services/tickets.ts`, `src/store/ticketsSlice.ts`, `src/screens/tickets/TicketsScreen.tsx`, `src/screens/tickets/ticketCopy.ts`, `src/navigation/PushTapRouter.tsx`. Test: `src/services/tickets.test.ts`, `src/store/ticketsSlice.test.ts`, `src/screens/tickets/ticketCopy.test.ts`.

**Consumes:** `buildTicketListQuery` (`tickets.ts:130`); `matchesCurrentFilters` (`ticketsSlice.ts:56`); `fetchTickets` (`:39`).
**Produces:** `ListTicketsParams.replies?: 'unread' | 'waiting'` mapping to `unreadReplies=true` / `waitingForTechnician=true`; `TicketSummary.unreadReplies?: number`; slice state `replies: null | 'unread' | 'waiting'`, actions `setReplies`, `markRepliesRead(ticketId)`, selector `selectTicketListParams`; `markTicketRepliesRead(ticketId): Promise<void>` calling `POST /tickets/:id/reply-notifications/read`.

- [ ] Test: `buildTicketListQuery({ replies:'unread' })` contains `unreadReplies=true`; `'waiting'` contains `waitingForTechnician=true`; neither by default.
- [ ] Test: a list response fetched under a different `replies` value is dropped by `matchesCurrentFilters`; `markRepliesRead('t1')` sets that row's `unreadReplies` to `0`.
- [ ] Test: empty-state copy per filter ("No unread replies.", "Nothing is waiting for a technician.").
- [ ] Implement the chips row and an unread dot on rows. `PushTapRouter.tsx:127` refetches with `selectTicketListParams`, not with queue and assignee only.

### Task W08-10: "A person replies" preference

**Files:** Modify `src/services/ticketPushPrefs.ts`, `src/store/notificationPrefsSlice.ts`, `src/screens/chat/components/SettingsSheet.tsx`. Test: `src/services/ticketPushPrefs.test.ts`, `src/store/notificationPrefsSlice.test.ts`.

**Consumes:** `TicketPushPreferences`, `UpdateTicketPushPreferences` (`ticketPushPrefs.ts:18`, `:28`); `TicketPushPreferenceRows` (`SettingsSheet.tsx:814`).
**Produces:** `repliesEnabled: boolean` (default `true`) in both types.

- [ ] Test: `normalize({})` gives `repliesEnabled: true`; the patch type accepts `{ repliesEnabled: false }`. Update the `toEqual` literals at `ticketPushPrefs.test.ts:24, :43, :56` and `notificationPrefsSlice.test.ts:10, :29, :41, :91, :106, :119, :183, :199`.
- [ ] Implement a "A person replies" toggle row after `SettingsSheet.tsx:842`.

**W08 parallel groups** (file-disjoint): A = W08-1, W08-2, W08-9 (they share `PushTapRouter.tsx` and the list; one worker, in order). B = W08-3 to W08-6 (in order; owns the `api.ts` change to `ApiError`; Task W08-2's `registerPushToken` edit to the same file lands first). C = W08-7, W08-8. D = Task W08-10. Sonnet: W08-1, W08-2, W08-5, W08-9, W08-10. Opus: W08-3, W08-4, W08-6, W08-8.

## Wave W09: Breeze Assist and the agent

Spec §5 "On the person's computer", §10 (fifth row), §13, §15 (step 8 and the lab legs). `apps/helper`, `agent`, plus small `packages/shared` and `apps/api` parts. Depends on W01 (`request.startedBy`, the request being unread). Ships to customer machines: every task is Opus-reviewed, and the wave gets the lab legs below before release.

Facts taken from main (re-check at wave start):
- Staff activity already reaches Breeze Assist: the agent forwards only a revision digest (`agent/internal/heartbeat/assist_revisions.go:132`, `ipc.TypeAssistRequestsChanged`, `agent/internal/ipc/message.go:837`); Assist then fetches `/unread` (`apps/api/src/services/assistRequests/unread.ts:9`), badges the tray (`requests_unread.rs:996`) and raises one notice per fetch, "{partner} replied to your request." (`requests_unread.rs:388` `plan_notices`, `notify.rs:114` `show_notice`). A click opens the Requests list (`notify.rs:172`), not a request. So a technician-started request already arrives, badges and notifies on today's agent and Assist; this wave adds the wording and the direct jump. The agent needs no change for that.
- A notice cannot carry a request id: tests pin `Notice` to bare variants (`notify.rs:306-317`). The target lives in a separate slot.
- The first fetch for a scope raises no notice (`requests_unread.rs:384-405`), and notices are suppressed while the main window is focused (`:669`).
- Windows reports a notification click only while the toast is on screen, so the tray needs the target too.
- `requestsStore.open(id)` (`apps/helper/src/requests/requestsStore.ts:787`) shows a thread and fetches it.
- `gen/schemas/capabilities.json` is generated and compared by a test (`lib.rs:4151`); regenerate it through the build.
- `.helper-chat-panel` (`FilesTab.tsx:61`) belongs to the assistant; only the `styles.css` block from `:2116` is the ticket-less chat's.
- The API's chat command lists stay this release so a chat open on an older agent can finish: `routes/agents/commands.ts:137-138`, `partnerTrust.ts:38,69-70`, `tenantWorkEligibility.ts:58`, `commandTypes.ts:199-201`, `commandMinVersion.ts:41`.
- The agent's chat store is in memory, so upgrading an agent ends any chat open on that device. "Can finish" applies to devices that stay on an older agent.
- Commands: `cd apps/helper && npx vitest run <file>`; `cd apps/helper/src-tauri && scripts/dev/heavy -- cargo test --locked --lib <filter>`; `cd agent && go test -race ./internal/<pkg>/...`.

### Task W09-1: Notice strings in the catalog

**Files:** Modify `packages/shared/src/promptCatalog/catalog/common.json`, `agent/internal/promptcatalog/catalog/common.json` (a byte copy). Test: `packages/shared/src/promptCatalog/promptCatalog.test.ts`, `agent/internal/promptcatalog/promptcatalog_test.go`.

- [ ] Test "carries the technician-started notice strings": `notify.requestStarted.title` ("IT sent you a message") and `notify.requestStarted.body` ("Open it to read and reply.") exist in all eight locales with no placeholders; `TestEmbeddedCatalogMatchesSharedSource` passes.
- [ ] Add the keys, translated; copy the file to the agent.

### Task W09-2: `/unread` marks a request the person has never seen

**Files:** Modify `packages/shared/src/validators/assistRequests.ts`, `apps/api/src/services/assistRequests/unread.ts` + `unread.test.ts`.

**Produces:** each `/unread` entry gains `started?: true`, set when `entry_point = 'technician' AND read_seq = 0`.

- [ ] Test "flags a never-read technician-started request, and not a read one": after the person reads it, `started` is absent; a `form` request never has it.
- [ ] Implement (one key in the existing `jsonb_build_object`). An older Breeze Assist reads entries by key and ignores it.

### Task W09-3: The plan knows a started request and where to land

**Files:** Modify `apps/helper/src-tauri/src/requests_unread.rs`, `requests_unread_tests.rs`.

**Produces:** `Shown.open_target: Option<String>`; `requests_unread::open_target() -> Option<String>`; `Effects { publish: bool, notice: Option<Notice> }` (no longer `Copy`).

- [ ] Test `a_started_request_raises_the_started_notice_and_targets_it`.
- [ ] Test `two_started_requests_raise_one_started_notice_and_target_none` (the click then opens the list).
- [ ] Test `a_started_request_and_a_reply_raise_one_notice` (the started one), so a fetch never raises two.
- [ ] Test `an_api_without_started_raises_the_reply_notice` (an older server).
- [ ] Test `the_target_clears_when_read_or_unavailable`.
- [ ] Update every `Effects { … }` and `Shown { … }` literal in the tests. Implement.

### Task W09-4: The notice and its click

**Files:** Modify `apps/helper/src-tauri/src/notify.rs`.

**Produces:** `Notice::RequestStarted` (bare, `notice_id` 3); `pub(crate) const OPEN_REQUEST_EVENT: &str = "open-request"` with payload `{ requestId: string }`.

- [ ] Test `started_notice_text_comes_from_the_catalog`: the title and body are the catalog strings; nothing from the server is in the notification (update `the_notice_call_passes_only_the_partner_name`).
- [ ] Test `a_click_on_the_started_notice_opens_that_request`: with a target it emits `open-request`; with none it emits `show-requests`.
- [ ] Test: the file still contains exactly one `show_window(`, reached only from a click (Breeze Assist never opens itself).
- [ ] Implement.

### Task W09-5: The tray lands on it too

**Files:** Modify `apps/helper/src-tauri/src/lib.rs` (the tray left-click arm and the `"my_requests" =>` arm), `requests_unread_tests.rs`.

- [ ] Test `the_tray_opens_the_target_request` (source scan of both arms for `OPEN_REQUEST_EVENT`, falling back to today's behaviour with no target).
- [ ] Implement.

### Task W09-6: The window opens that request

**Files:** Modify `apps/helper/src/components/shell/AppShell.tsx` + `AppShell.test.tsx`.

- [ ] Test "open-request opens that request's thread": the Requests tab is selected and `open(id)` is called; a payload that is not a UUID is ignored.
- [ ] Implement.

### Task W09-7: "Sam started this request" in Breeze Assist

**Files:** Create `apps/helper/src/requests/RequestThread.opening.test.tsx`. Modify `apps/helper/src/requests/RequestThread.tsx` (`:119-150`), `apps/helper/src/requests/requestsStore.ts` (`RequestThreadView`, `:58`), `apps/helper/src/requests/testFixtures.ts`, `apps/helper/src/locales/*.json` (eight).

**Produces:** locale key `requests.thread.startedBy` ("{name} started this request · {time} · {number}"); `RequestThreadView.startedBy?: { name: string } | null`.

- [ ] Test: a thread with `startedBy` opens with "Sam started this request", shows Sam's message as staff, and never shows "You sent this request"; a thread without it is unchanged; the name is rendered as text, never as markup.
- [ ] Run `src/requests/RequestThread.opening.test.tsx src/i18n/i18n.test.ts`. Implement.

### Task W09-8: Remove the chat window (TypeScript)

**Files:** Delete `apps/helper/src/components/EndpointChat.tsx`, `EndpointChat.test.tsx`. Modify `apps/helper/src/main.tsx` (`:13`, `:26`, `:75-77`), `apps/helper/src/styles.css` (the block from `:2116`), `apps/helper/src/locales/*.json` (its keys).

- [ ] Run `npx vitest run src/i18n src/components`; the assistant's chat panel styles still apply (`FilesTab` renders as before).

### Task W09-9: Remove the chat window (Rust)

**Files:** Delete `apps/helper/src-tauri/src/ipc/chat.rs`, `apps/helper/src-tauri/capabilities/endpoint-chat.json`. Modify `src/lib.rs` (`:1071-1130`, `:2132-2224`, `:2342-2344`, `:2483`, `:2500-2518`, `:2587`, `:2634` and the tests at `:3341`, `:3940-3961`, `:4095-4187`), `src/tray_menu.rs` (`:31`, `:44-45`, `:98`, `:106-116` and tests), `src/ipc/client.rs` (`:20-21`, `:123-124`, `:250`, `:295`, `:455-466`, `:535-572`, `:764-835`, `:941-987` and tests), `src/ipc/desktop.rs` (`:414-432`, `:763-850` and tests), `src/ipc/message.rs:92`, `src/ipc/mod.rs:7`, `src/notify.rs` (the `include_str!` of the deleted capability, `:278`), `src/screen_capture/tests.rs:415`, `src/this_computer.rs:421`; regenerate `gen/schemas/capabilities.json`.

- [ ] Test `auth_request_does_not_advertise_chat` (`ipc/client.rs`).
- [ ] Test `no_endpoint_chat_command_or_window_remains` (`lib.rs`): scans `generate_handler!` and the tray ids.
- [ ] `tray_tooltip(config, unread_chat)` loses its second argument at its three callers (`lib.rs:2155`, `:2465`, `:2588`).
- [ ] Run `cargo test --locked --lib`. This task lands before W09-3 to W09-5 (they share `lib.rs` and `notify.rs`).

### Task W09-10: Remove the chat commands from the agent

**Files:** Delete `agent/internal/heartbeat/handlers_chat.go`, `chat_store.go`, `chat_events.go` and their tests, `chat_review_test.go`, `agent/internal/ipc/chat.go`, `chat_test.go`, `agent/internal/sessionbroker/broker_chat_test.go`. Modify `agent/internal/heartbeat/heartbeat.go` (`:535-537`, `:2176-2181`, `:7911`), `agent/internal/sessionbroker/broker.go` (`:3249-3252`, `:3764-3774`, `:4052-4053`), `session.go:832-833`, `agent/internal/ipc/message.go:290-292`, `agent/internal/heartbeat/handlers_test.go:107` (`allCommandTypes`), `agent/internal/sessionbroker/linux_desktop_inbound_test.go:58`, the comment at `agent/internal/heartbeat/message_events.go:104`.

- [ ] Test `TestChatCommandsAreNotRegistered`: `dispatchCommand` returns false for `chat_open`, `chat_message`, `chat_close`.
- [ ] Test `TestAssistAdvertisingChatGetsNoExtraScope` (an older Breeze Assist that still advertises chat gains nothing).
- [ ] Run `go test -race ./internal/heartbeat/... ./internal/sessionbroker/... ./internal/ipc/...`.

### Task W09-11: The server stops sending chat commands to agents that dropped them

**Files:** Modify `packages/shared/src/validators/endpointChat.ts` + test, `apps/api/src/services/endpointMessaging/chat.ts` + `chat.test.ts` (W03-10 edits the same file; this task lands after it).

**Produces:** `ENDPOINT_CHAT_RETIRED_AGENT_VERSION = '0.133.0'` (the release that carries W09-10; re-checked at the release cut by the release skill's agent-version step). `agentSupportsEndpointChat(v)` is false at or above it.

- [ ] Test "the retired version and later are unsupported".
- [ ] Test "a message to a retired agent closes the chat": `sendMessage` to a device at or above the version dispatches no `chat_message`, closes the conversation and answers `agent_unsupported` (today only `open` checks the version, `chat.ts:229`).
- [ ] Run `apps/api/src/services/commandMinVersion.test.ts`. Implement.

**W09 parallel groups:** A (Go) = W09-10. B (shared and API) = W09-1, W09-11, and W09-2 once W01 is on main. C (Rust, one chain) = W09-9 → W09-3 → W09-4 → W09-5, after W09-1. D (TypeScript) = W09-6, W09-7, W09-8 in parallel. Sonnet: W09-8, W09-10, W09-11. Opus: the rest.

**Order across waves:** W09-8 to W09-11 merge only after W06 and W03-10 are on main, so the console never offers a chat that Breeze Assist can no longer show.

**Lab legs (before release; results go in the release sweep document):**
1. Windows 11, macOS and a Linux desktop on this wave's agent and Breeze Assist, window closed: Start chat from the console. Within one check-in the tray badges and one "IT sent you a message" notice appears; the lock screen shows no request text; clicking the notice opens that request, which begins "Sam started this request" with Sam's message as staff; Breeze Assist takes no focus by itself. On Windows, after the toast has gone to the Action Center, a tray left-click opens that request.
2. Two technician-started requests before the person looks: one notice; its click opens the Requests list.
3. Upgrade in place, Windows and macOS: install the previous release, start a request, upgrade through the normal auto-update, start another. Both arrive and badge; no chat window and no "Open chat" tray item remain; the agent log shows no chat command registered; no new permission prompt on macOS.
4. A device left on the previous release: the request arrives and badges; the notice is "{partner} replied to your request." and its click opens the Requests list.
5. A device on an older agent with a ticket-less chat open when the server is upgraded: messages and close work until the chat ends or expires; a new chat is refused.

## Wave W10: Documentation, release notes and the hand-over

Depends on every wave above.

### Task W10-1: Technical documentation

**Files:** Modify under `apps/docs/src/content/docs/`: the Breeze Assist requests page (a technician can start a request; what the person sees), the tickets pages (Ticket reply in the dock, Take over live, the two filters, reply notifications), the endpoint messaging page (the ticket-less chat is retired; Send message is unchanged), the mobile app page (reply push, Start chat, live on the phone).

- [ ] Use the `update-breeze-docs` skill in diff mode over this feature's merged PRs. No internal hostnames, tenant names or security detail.

### Task W10-2: Release notes and the release to-do

**Files:** Modify `docs/release-notes/next-release-draft.md`.

- [ ] Operator-visible entries: the device Chat tab is replaced by Start chat; opening a new ticket-less chat is refused; Breeze Assist and the agent drop the Windows chat window; "Allow replies" is gone from the policy editor and stored values are ignored; ended Breeze Assist sign-in records are kept 31 days (was 7); no new environment variables; three migrations plus one, none rewriting a large table.
- [ ] Release to-do entries: (1) `ENDPOINT_CHAT_RETIRED_AGENT_VERSION` equals the tag being cut; (2) `REQUESTER_REPLY_PUSH_MIN_APP_VERSION` equals the store version of the phone build in this release (W08-2 set both); (3) the W09 lab legs and the upgrade-in-place legs are recorded; (4) W03-10, W06 and W09 ship in the same release.
- [ ] Later-release entries: delete the chat routes, tables, validators and the API's chat command lists once the 13-month record retention has emptied the tables; remove the claimless presence path (W02-7) one release after W05 ships.

### Task W10-3: Whole-feature acceptance

- [ ] On a worktree stack at the merged head (`pnpm wt-stack up`, torn down after): spec §15 steps 1 to 7 and 9 in the console at 1440 and 390 wide, and on the phone simulator for step 4. Record each step's result; a step that cannot be run is named with what it needs.
- [ ] Run the full API, web and shared suites and the integration contract suites (`docs/agents/testing.md`).

### Task W10-4: Follow-ups filed, not built

- [ ] File one issue each (search `--state all` first): the AI runner prompt should read the author role from the shared projection (`runnerPrompt.ts:2154` treats every email row as the requester); Create ticket cannot be prefilled with a device; the three hand-written device menus should become one registry (rule 3); `TicketQueueFilters` should use the shared filter components (rule 6).

**W10:** Sonnet for W10-1, W10-2 and W10-4; the orchestrator runs W10-3.

## Wave order and dependencies

| Wave | Needs | Can start |
|---|---|---|
| W01 Start a request (API) | nothing | at once |
| W02 Live claims (API) | nothing; W02-9 needs W01 on main | at once |
| W03 A person replied (API) | W01 (`author_role`) and W02 (`readAssistPresenceHolder`) for W03-4 to W03-9 | W03-1, -2, -3, -10 at once |
| W04 Dock shell (console) | nothing | at once |
| W05 Session and Ticket reply (console) | W04; W02's contract | after W04 |
| W06 Start chat (console) | W05 for W06-3 to W06-5; W01's contract | W06-6 to W06-8 at once |
| W07 Reply toast, filters, authorship (console, portal) | W05; contracts of W01 to W03 | after W05 |
| W08 Phone | contracts of W01 to W03; W03-3 on main before W08-2 | after W03-3 |
| W09 Breeze Assist and agent | W01 for W09-2 and W09-7; W06 and W03-10 on main before W09-8 to W09-11 merge | W09-1, -3 to -6 at once |
| W10 Docs and hand-over | all | last |

Release rule: W03-10, W06 and W09 ship in the same release. The feature parent stays open until a release carries it.

## Execution split and parallelism

- **Batches.** 1: W01, W02, W04. 2: W03, W05, W09. 3: W06, W07, W08. 4: W10. Each wave is one sub-issue and one PR based on `main` and targeting `main`, never stacked.
- **Building against a contract.** The contract tables and `Produces` blocks in W01 to W03 are the oracle. Console, phone and Assist waves mock `fetchWithAuth` (or `./api`) against them before the API merges, and copy unmerged shared files verbatim.
- **In-wave fan-out.** Each wave ends with its parallel groups. The worker runs a group's tasks as concurrent subagents in one worktree; concurrent subagents never `git commit`; the worker commits once per group.
- **Who writes the code.** Each wave has one Claude wave worker (Opus) that delegates implementation to Codex (`gpt-6.3-astra`, effort `medium`; see `docs/agents/model-routing.md`), one parallel group per `codex exec` run, tests first. The worker keeps what that routing keeps with Claude: reading every diff before it is committed, the visual check of console and phone screens, the one independent review round, and the install, commit, push and PR (the Codex sandbox has no network). The tenancy and contract decisions are made in this plan; Codex executes them and does not revisit them. The Sonnet / Opus marks on tasks now say how closely the worker reads the diff: Opus-marked tasks get a line-by-line read and their tests run by the worker itself.
- **Whole-wave check.** The part of a wave that lands last runs that wave's full check; W10-3 runs the feature's.

## Plan calls (differences from the spec, for review)

1. **Export classification does not apply.** `ticket_comments` has no `org_id` and is outside the export registries; `ticket_push_preferences` is user-scoped. Spec §12 asked for a classification on both.
2. **The presence contract gains three things:** `client=web|mobile` on join, `switch=1` to leave another ticket and join this one (the spec only said the console offers to leave it; a phone or second tab does not hold that claim), and `assist.live: { name, self }` on the ticket so "Sam is live" and Continue live here can be shown before a join.
3. **Clients built before this phase keep working** (W02-7): a request with no `client` and no claim behaves as today. Without this, live breaks on main between the API wave and the console wave, and for any tab left open across a deploy. Removed one release after W05 ships.
4. **Narrow screens.** The dock keeps today's overlay with a backdrop and gains Escape and focus return; it does not use the shared `Drawer`, which unmounts its contents and would reload Help and drop the Breeze AI pane. The rule 14 text says this.
5. **No Breeze Assist version constant for the direct jump.** `/unread` gains `started`, which older builds ignore; nothing needs gating. Spec §13 named a constant.
6. **Ended sign-in records are kept 31 days, up from 7,** so the approved 30-day eligibility window can be read from them.
7. **Who was live "at that moment"** is captured only on the Breeze Assist path, read before the transaction opens. Email and portal replies carry none; the worker reads presence at delivery to skip a technician who is live.
8. **List filters** are `=true` on the API (the repository's convention) and `=1` in the console hash.
9. **The "A person replies" switch exists only on the phone.** The console has no editor for ticket push preferences.
10. **The push gate starts closed** (`999.0.0`). W08-2 sets it and the phone's store version in one PR, so the gate is true by construction.
11. **The portal shows the neutral opening too** (W07-9). The spec listed the console, dock, phone and Breeze Assist.
12. **Mail from the partner's own users is not "a person replied"** (W03-5).
13. **System rows use channel `console`,** so every writer sets both columns.
14. **A technician-started ticket's description holds the first message** (lists, search and email templates keep working); every thread reader hides it behind the neutral line.
15. **"Earlier chats" needs `hasText` from the server** (W03-10) and is shown to users with `endpoint_messages:read`.
16. **Create ticket from the dialog cannot prefill the device** (the create page takes only an organization). Filed as a follow-up.

## Self-review record

- **Spec coverage:** §5 → W01-5 to W01-8, W06-1 to W06-5, W08-7, W08-8, W09; §6 → W04, W05; §7 → W02, W05-2, W05-3, W07-8, W08-3 to W08-6; §8 → W03-1 to W03-9, W07-3 to W07-5, W08-1, W08-9, W08-10; §9 → W01-2 to W01-4, W01-9, W07-6, W07-7, W07-9, W08-5, W09-7; §10 → W03-10, W06-6, W06-7, W09-8 to W09-11, W10-2; §11 → W08; §12 → W01 to W03; §13 → W01-1, W03-3, W08-2, W09-11; §14 → W04-7 and the PR statements in W06 and W07; §15 → W09 lab legs, W10-3. `allowUserReply` "ignored by the server": only the retired chat read it (`chatReplies.ts:59`); nothing new reads it.
- **Names checked across waves:** `startedBy: { name }` (Assist thread, ticket detail, portal, phone, console); `assist.live: { name, self }`; `claimId`; `client`; `switch`; `unreadReplies` / `waitingForTechnician`; `POST /tickets/:id/reply-notifications/read`; `carry(ticket, { open, joinLive })`; `REQUESTER_REPLY_PUSH_MIN_APP_VERSION`; `ENDPOINT_CHAT_RETIRED_AGENT_VERSION`; `ASSIST_START_CHAT_MIN_AGENT_VERSION`.
- **Not verified by the research (re-check in the wave):** what the existing mobile push parser does on iOS when the app is killed; whether `createNotification` takes a link field (the console builds the link from metadata either way); the exact `author_type` strings for AI and system rows (W01-3 states behaviour, the builder reads the values).

## Shipped contract (2026-12-14, after every wave merged)

What shipped differs from the tasks above in these places. Build against these, not the older names in the tasks.

- **W11 was added** (#13986, PR #14002): the ticket detail returns `assist.live: { name, self } | null`; list rows do not carry it.
- **Live-claim refusals carry `code`, not `error`:** HTTP 409 on `PUT` / `DELETE /tickets/:id/assist-presence` returns `{ code }` with `presence_held`, `presence_moved`, `presence_taken`, `live_elsewhere` (plus `ticket: { id, number } | null`), `ticket_closed` or `not_assist_ticket`. Start chat refusals on `/devices/:id/assist-requests` carry `error`; opening a ticket-less chat answers 409 `{ error: 'chat_retired' }`.
- **Four migrations, not three:** `2027-02-18-100000-ticket-comment-channel-author-role.sql`, `2027-02-18-100010-ticket-comment-channel-author-role-validate.sql` and `2027-02-18-100100-assist-requests-technician-entry-point.sql` (W01), and `2027-02-18-150000-ticket-requester-replied.sql` (W03). None rewrites a table.
- **The bell row for a reply links to the message:** `/tickets#<number>&comment=<id>`. The ticket list's unread badge appears on the next list load, not live (follow-up #14032).
- **The neutral opening is shown everywhere:** a technician-started ticket shows "<name> started this request" and the opening message once in the console, the dock, the portal and Breeze Assist.
- **Push gate:** `REQUESTER_REPLY_PUSH_MIN_APP_VERSION` is `1.0.8` (`packages/shared/src/utils/mobilePushReasons.ts`), equal to the phone's store version in `apps/mobile/app.json`.
- **Agent gate:** `ENDPOINT_CHAT_RETIRED_AGENT_VERSION` is `0.133.0` (`packages/shared/src/validators/endpointChat.ts`); it must equal the tag that ships W09.
- **Follow-ups filed from W10-4:** #14028 (runner prompt author role), #14029 (Create ticket device prefill), #14030 (one device action registry), #14031 (ticket queue filters on the shared components), #14032 (live unread badge), #14033 (reply push throttle budget), #14034 (a reason for a device that cannot be reached).
