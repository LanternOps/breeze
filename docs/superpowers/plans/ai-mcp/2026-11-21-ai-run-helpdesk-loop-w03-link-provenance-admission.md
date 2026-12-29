---
spec: docs/superpowers/specs/ai-mcp/2026-11-21-ai-run-helpdesk-loop-design.md
wave_map: docs/superpowers/plans/ai-mcp/2026-11-21-ai-run-helpdesk-loop-w00-wave-map-and-contracts.md
wave: W03
depends_on: []
---

# AI-run helpdesk loop W03: Device-Link Provenance, Requester Verification and Work-Run Admission Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every ticket records how its device was chosen and whether its requester is verified, a technician can confirm the device in one click, and a pure, exhaustively tested `resolveTicketWorkAdmission` decides whether a ticket may get a device work run.

**Architecture:** Four new columns on `tickets` (W00 C5) are written explicitly by every path that sets the device or the requester. A `BEFORE INSERT OR UPDATE` trigger on `tickets` is the backstop: it clears a confirmation when the device changes, downgrades a trusted source that a write did not restamp, and demotes a verified requester when the requester changes. Three new columns on `contacts` record how each contact was created and a one-time staff confirmation, which inbound email reads before it calls a requester verified (decided by Todd 2026-11-24). Admission is split into a pure `decideTicketWorkAdmission(facts)` with a fixed refusal precedence and a thin loader `resolveTicketWorkAdmission` with W00's signature. No production code calls admission in this wave.

**Tech Stack:** Hono/TypeScript API, Drizzle (queries only), hand-written SQL migration, Postgres RLS and triggers, Vitest, React (web), i18next.

**Spec:** `docs/superpowers/specs/ai-mcp/2026-11-21-ai-run-helpdesk-loop-design.md` §4.1 (authority and admission), §6, §8 (first two contracts), §9 calls 7 and 11. Cross-wave names: W00 C1, C5, C6, C7 (`ticketWorkRuns`, `MAX_TICKET_WORK_RUNS_PER_TICKET`).

## Global Constraints

- W00 C1 migration slot: `apps/api/migrations/2027-02-05-110000-ticket-link-provenance.sql`. The newest file on main on 2026-11-24 (`dc757f346f`) is `2027-01-30-140000-ai-tool-search-events.sql`. Check again before writing (`apps/api/migrations/README.md` Rule 3) and rename to sort last if main has moved.
- W00 C5 column names and value lists are used verbatim (Task 1 restates them as constants). Trusted link = source `technician` or `alert`, or any source with `device_link_confirmed_by` set. Changing `device_id` clears the confirmation in the same statement. Verified requester = `matched_contact` or `portal_user`.
- W00 C6 types (`TicketWorkGround`, `TicketWorkRefusal`) and `isVerifiedRequester` are used verbatim, in `apps/api/src/services/aiAgents/ticketWorkAdmission.ts`. `resolveTicketWorkAdmission`'s input has the optional `runId` (W00 C6), and `TicketWorkRefusal` includes `ticket_closed` (W00 C6).
- W00 C7: `MAX_TICKET_WORK_RUNS_PER_TICKET = 3`. The agent trigger field `ticketWorkRuns: boolean` defaults to false and is read from the org row only, like `ticketAutonomousWrites`. Both are defined here (W00 C7).
- `tickets.field_provenance` keeps its present meaning: who has authority over a field's value, which is what lets AI triage avoid overwriting a human (`services/ticketProvenance.ts`). It is not used for device trust. The two can disagree on purpose. A device set from an attended Wisp chat is stamped `field_provenance.deviceId = 'user'` (a person approved the value) and `device_link_source = 'ai'` (the AI chose it). This wave does not change any `field_provenance` write.
- A device link source is never derived from `actor.kind`. Attended-chat writes (`routes/ai.ts:771`, `aiToolsTicketing.ts:997`, `:1181`) run as a `kind: 'user'` actor. Every writer passes its source explicitly. A device set without a source becomes `unknown` (fail closed).
- `technician` is written only by the staff ticket routes, and only for an interactive session (`isInteractiveUserSession`, `middleware/auth.ts:100`). The same routes called with an API key write `api`. The confirm route requires `requireInteractiveSession()` (`middleware/auth.ts:114`).
- Verified requester values (`matched_contact`, `portal_user`) are written only at INSERT, by two callers: the portal create route and inbound email. The trigger rejects them on UPDATE.
- **Contact origin (decided by Todd 2026-11-24, W00 C5 and "Decided" (b)).** An email-created contact is not a verified requester until a staff member confirms it once. Contacts gain `created_via`, `requester_confirmed_by` and `requester_confirmed_at` (Task 2b). Every contact writer stamps `created_via` (Task 2c). Inbound email gives `matched_contact` only for a requester-trusted contact (Task 6). Staff confirm from the contact list or the ticket's requester (Task 6b). A confirmation never re-verifies a ticket that already exists.
- Facts behind it (VERIFIED 2026-11-24, `dc757f346f`): email intake creates a contact only on the mapped-domain path, when the sender's domain is an active `customer_email_domains` row for the partner with `autoCreateContact` on (`inboundEmailService.ts:607-626`, `resolveOrg.ts:24-42,134`), behind the sender-authentication gate. An unknown sender, the triage org and a staff forward create none (`inboundEmailService.ts:567-573,630-650`). `contacts` has no origin column today; the nearest signals are `created_by` (null for intake), `contact_external_links` (import identity) and the creation-time `caller_verification_destinations.source` (`crud.ts:561-566`, `callerVerification/types.ts:27`).
- An `exchange-internal` verdict (`senderAuth.source`, `services/inboundEmail/types.ts:46`) is not used as proof of the requester's identity. It never yields `matched_contact`.
- Tests: `cd apps/api && npx vitest run <path>`. Never use `pnpm --filter <pkg> test -- --run <path>`. Write each test first and watch it fail.
- Integration: `pnpm test-stack up`, then `cd apps/api && npx vitest run --config vitest.integration.config.ts <path>`, then `pnpm test-stack down`. Code under test connects as `breeze_app` (`__tests__/integration/setup.ts:35`).
- Typecheck: `cd apps/api && NODE_OPTIONS=--max-old-space-size=12288 npx tsc --noEmit -p tsconfig.json; echo "tsc exit $?"`. Never pipe tsc into `tail`.
- Builder's calls on writers W00 leaves open:
  - A device org move (`services/deviceOrgMove/moveDeviceOrgInTransaction.ts`) keeps the ticket's device stamps, because the device and its tickets move together and the link is still correct.
  - Nothing in W03 writes `requester_assignment`. That value is reserved for the wave that opens ground 3 (W00 C6).
- The "why no diagnosis" line is deferred to W04. Until W04 there is no way to turn the stage on, so the line could only ever say `stage_disabled`.

## Review Focus

1. **An attended Wisp chat or AI tool sets the device as a `kind: 'user'` actor.** The device must still be stamped `ai`, not `technician`. Pinned in Task 4 (chat ticket create, `manage_tickets create`) and Task 5 (`update_fields`, `link_device`), on real Postgres.
2. **A write changes `device_id` but does not restamp the source,** for example a raw SQL path, or a future writer that forgets. The trigger must not let a stale `technician` or `alert` stamp, or a stale confirmation, carry over to the new device. A technician who replaces one device with another must stay `technician`. Pinned in Task 2.
3. **A requester change leaves a verified value behind.** Cases: a staff edit, the device org-move trigger nulling `requester_contact_id`, deleting the contact (FK `SET NULL`), and an UPDATE that tries to set `matched_contact`. Each must end unverified. Pinned in Task 2.
4. **Inbound email classifies the requester.** An authenticated sender matching one existing requester-trusted contact gives `matched_contact`. A contact created by this email, or an earlier email, AI or unknown-origin contact that no staff member has confirmed, gives `created_contact`. A shared mailbox, an unauthenticated or quarantined sender, an `exchange-internal` verdict, a closed-thread continuation, a staff forward and the triage org all give `none`. A portal login with no contact gives `none`. Pinned in Task 6.
5. **Admission precedence and ground 3.** Several checks can fail at once, and the earliest refusal in the fixed order must win. Ground 3 must be evaluated before `no_device` and `device_link_untrusted`, because ground-3 tickets usually carry no device. With the current data source, ground 3 must not admit anything (W00 change request 1). Pinned in Task 10 (pure) and Task 11 (loader).

Also exercised: a confirm racing a device change (compare-and-set on the expected `deviceId`, Task 7), and the HTTP create and update schemas dropping or rejecting `deviceLinkSource` and `requesterVerification` (Task 4).

---

### Task 1: Shared vocabulary and `isTrustedDeviceLink`

**Files:**
- Create: `packages/shared/src/types/ticketLinkProvenance.ts`
- Create: `packages/shared/src/types/ticketLinkProvenance.test.ts`
- Modify: `packages/shared/src/types/index.ts` (beside `export * from './ticketTriage'`, line 931)

**Interfaces:**
- Produces:
  ```ts
  export const DEVICE_LINK_SOURCES = ['technician', 'alert', 'requester_assignment', 'ai', 'api', 'import', 'merge', 'unknown'] as const;
  export type DeviceLinkSource = (typeof DEVICE_LINK_SOURCES)[number];
  export const REQUESTER_VERIFICATIONS = ['matched_contact', 'portal_user', 'created_contact', 'staff_selected', 'none'] as const;
  export type RequesterVerification = (typeof REQUESTER_VERIFICATIONS)[number];
  export const VERIFIED_REQUESTER_VERIFICATIONS: readonly RequesterVerification[] = ['matched_contact', 'portal_user'];
  export function isTrustedDeviceLink(t: { deviceId: string | null; deviceLinkSource: string | null; deviceLinkConfirmedBy: string | null }): boolean;
  export function isVerifiedRequesterVerification(value: string | null | undefined): boolean;
  ```
  Both the API and the web use these, so the two sides cannot disagree about what counts as trusted.

- [ ] **Step 1: Write the failing test**

```ts
const D = '00000000-0000-4000-8000-00000000d001', U = '00000000-0000-4000-8000-00000000e001';
const link = (deviceLinkSource: string | null, deviceLinkConfirmedBy: string | null = null, deviceId: string | null = D) =>
  isTrustedDeviceLink({ deviceId, deviceLinkSource, deviceLinkConfirmedBy });

it.each(['technician', 'alert'])('a %s link is trusted', (s) => { expect(link(s)).toBe(true); });
it.each(['requester_assignment', 'ai', 'api', 'import', 'merge', 'unknown'])('an unconfirmed %s link is untrusted; a confirmed one is trusted', (s) => {
  expect(link(s)).toBe(false);
  expect(link(s, U)).toBe(true);
});
it('a legacy row (device, no source), an unknown string, and no device are untrusted', () => {
  expect(link(null)).toBe(false);
  expect(link('Technician')).toBe(false);
  expect(link('technician', U, null)).toBe(false);
});
it('only matched_contact and portal_user are verified; the lists are W00 C5 in order', () => {
  expect(REQUESTER_VERIFICATIONS.filter(isVerifiedRequesterVerification)).toEqual(['matched_contact', 'portal_user']);
  expect(isVerifiedRequesterVerification(null)).toBe(false);
  expect(DEVICE_LINK_SOURCES).toEqual(['technician', 'alert', 'requester_assignment', 'ai', 'api', 'import', 'merge', 'unknown']);
});
```

- [ ] **Step 2: Run, expect FAIL** (module not found). Run: `cd packages/shared && npx vitest run src/types/ticketLinkProvenance.test.ts`
- [ ] **Step 3: Implement** the file and the barrel export.
- [ ] **Step 4: Run, expect PASS** (same command).
- [ ] **Step 5: Commit**

```bash
git add packages/shared/src/types/ticketLinkProvenance.ts packages/shared/src/types/ticketLinkProvenance.test.ts packages/shared/src/types/index.ts
git commit -m "feat(shared): ticket device-link and requester-verification vocabulary"
```

---

### Task 2: Migration, Drizzle columns, the provenance trigger, export policy

**Files:**
- Create: `apps/api/migrations/2027-02-05-110000-ticket-link-provenance.sql`
- Modify: `apps/api/src/db/schema/portal.ts:282-404` (`tickets`: four columns after `mergedByUserId`, line 403)
- Modify: `apps/api/src/services/tenantExportPolicyRegistry.ts:1076` (`tickets` entry)
- Create: `apps/api/src/__tests__/integration/ticketLinkProvenance.integration.test.ts`

**Interfaces:**
- Produces: the columns, four CHECKs, the trigger `breeze_tickets_link_provenance`, and the backfill.
- Drizzle:
  ```ts
  deviceLinkSource: text('device_link_source').$type<DeviceLinkSource>(),
  deviceLinkConfirmedBy: uuid('device_link_confirmed_by').references(() => users.id, { onDelete: 'set null' }),
  deviceLinkConfirmedAt: timestamp('device_link_confirmed_at', { withTimezone: true }),
  requesterVerification: text('requester_verification').$type<RequesterVerification>(),
  ```
- Export policy: append `device_link_source`, `device_link_confirmed_by`, `device_link_confirmed_at`, `requester_verification` to the `tickets` `included` list. None of the names matches `SUSPICIOUS_NAME_PARTS` (`tenantExportPolicy.ts:42`), and none is a json, jsonb or bytea column. `tickets` is already registered in `CORE_ORG_CASCADE_DELETE_ORDER` and `orgMergeRegistry.ts`, and a new column needs no change there. No new table, so no RLS policy, cascade, merge or allowlist entry is added.

The migration, in order (idempotent, no inner transaction):

1. `SELECT set_config('breeze.scope', 'system', true);`
2. `ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS` for each of the four columns. `device_link_confirmed_by` is `uuid REFERENCES public.users(id) ON DELETE SET NULL`, a plain FK like `merged_by_user_id`.
3. Four CHECKs. Each is added `NOT VALID` inside a `DO $$ … IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = …)` guard, then `VALIDATE`d after the backfill:
   - `tickets_device_link_source_chk`: `device_link_source IS NULL OR device_link_source IN (<C5 list>)`.
   - `tickets_requester_verification_chk`: `requester_verification IS NULL OR requester_verification IN (<C5 list>)`.
   - `tickets_device_link_needs_device_chk`: `device_id IS NOT NULL OR (device_link_source IS NULL AND device_link_confirmed_by IS NULL AND device_link_confirmed_at IS NULL)`.
   - `tickets_device_link_confirmed_at_chk`: `device_link_confirmed_by IS NULL OR device_link_confirmed_at IS NOT NULL`. This is one-way on purpose: deleting the user nulls only `confirmed_by`, and that confirmation then stops counting.
4. Backfill, devices only, inside `DO $$ … GET DIAGNOSTICS n = ROW_COUNT; RAISE NOTICE 'ticket link provenance backfill: % rows', n; END $$`:
   ```sql
   UPDATE public.tickets t
      SET device_link_source = CASE
            WHEN t.source = 'alert' AND NOT (t.field_provenance ? 'deviceId')
             AND NOT EXISTS (SELECT 1 FROM public.tickets m WHERE m.merged_into_ticket_id = t.id) THEN 'alert'
            ELSE 'unknown' END
    WHERE t.device_id IS NOT NULL AND t.device_link_source IS NULL;
   ```
   The `NOT EXISTS` term exists because a merge survivor may have taken the merged source's device (`ticketMerge/execute.ts:311`), and the merge stamps no `field_provenance`.
   `requester_verification` is left NULL on existing rows, and NULL reads as unverified. Builder's call, stricter than W00's "alert where the ticket source is an alert": an alert ticket whose device a person or the AI later changed carries a `deviceId` key in `field_provenance`, because both `updateTicketFields` and `link_device` stamp one, so it becomes `unknown`. Every UPDATE restamps `partner_feed_xid` through `breeze_tickets_partner_feed_xid`, so Partner API feed consumers receive each backfilled ticket once more. The feed does not show the new columns, so the content is unchanged. This one-time re-delivery is accepted, as `2027-01-02-190200-ticket-sla-deadlines-backfill.sql` accepted it. Say so in the file header.
5. `ALTER TABLE … VALIDATE CONSTRAINT` for all four.
6. The trigger function and trigger. `DROP TRIGGER IF EXISTS` first, then `CREATE`. The function is `SECURITY INVOKER` with `SET search_path = pg_catalog, public`. The body is given in full because the signature does not determine it:

```sql
CREATE OR REPLACE FUNCTION public.breeze_tickets_link_provenance()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE reattested boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.device_id IS NULL THEN
      NEW.device_link_source := NULL; NEW.device_link_confirmed_by := NULL; NEW.device_link_confirmed_at := NULL;
    ELSIF NEW.device_link_source IS NULL THEN
      NEW.device_link_source := 'unknown';
    END IF;
    NEW.requester_verification := COALESCE(NEW.requester_verification, 'none');
    RETURN NEW;
  END IF;

  -- Device link: the source and the confirmation describe THIS device_id only.
  IF NEW.device_id IS NULL THEN
    NEW.device_link_source := NULL; NEW.device_link_confirmed_by := NULL; NEW.device_link_confirmed_at := NULL;
  ELSIF NEW.device_id IS DISTINCT FROM OLD.device_id THEN
    reattested := NEW.device_link_confirmed_by IS NOT NULL
      AND NEW.device_link_confirmed_at IS DISTINCT FROM OLD.device_link_confirmed_at;
    IF NOT reattested THEN
      NEW.device_link_confirmed_by := NULL; NEW.device_link_confirmed_at := NULL;
      IF NEW.device_link_source IS NOT DISTINCT FROM OLD.device_link_source
         AND (NEW.device_link_source IS NULL OR NEW.device_link_source IN ('technician', 'alert')) THEN
        NEW.device_link_source := 'unknown';
      END IF;
    END IF;
  ELSIF OLD.device_link_source IS NOT NULL AND NEW.device_link_source IS DISTINCT FROM OLD.device_link_source THEN
    RAISE EXCEPTION 'tickets.device_link_source changes only together with device_id'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'tickets_device_link_source_with_device';
  END IF;

  -- Requester: verified values are written at INSERT only; any change of person demotes them.
  IF NEW.requester_verification IS DISTINCT FROM OLD.requester_verification
     AND NEW.requester_verification IN ('matched_contact', 'portal_user') THEN
    RAISE EXCEPTION 'tickets.requester_verification may be set to a verified value only at insert'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'tickets_requester_verification_insert_only';
  END IF;
  IF (NEW.requester_contact_id IS DISTINCT FROM OLD.requester_contact_id
      OR NEW.submitted_by IS DISTINCT FROM OLD.submitted_by
      OR NEW.submitter_email IS DISTINCT FROM OLD.submitter_email)
     AND NEW.requester_verification IS NOT DISTINCT FROM OLD.requester_verification
     AND NEW.requester_verification IN ('matched_contact', 'portal_user', 'created_contact') THEN
    NEW.requester_verification := 'none';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER breeze_tickets_link_provenance BEFORE INSERT OR UPDATE ON public.tickets
  FOR EACH ROW EXECUTE FUNCTION public.breeze_tickets_link_provenance();
```

What the trigger allows, and why: a technician who replaces the device restamps `device_link_confirmed_at` (Task 3, `deviceLinkStampFor`), so their new device is kept as `technician`. An `ai` or `api` write stamps its own source, keeps it, and loses the old confirmation. A write that forgets the source downgrades `technician` or `alert` to `unknown`. A `NULL` to non-null source change with the device unchanged is allowed, which is the legacy-row backfill.

- [ ] **Step 1: Write the failing integration tests**

The fixture uses `createPartner`, `createOrganization`, `createUser` and `createDevice` (`__tests__/integration/db-utils.ts:130-330`). It adds a `ticket(values)` helper that inserts under `withSystemDbAccessContext`, and an `update(id, set)` helper that runs `db.update(tickets)` under an org-scoped `withDbAccessContext`, the `ticketCreateCallerContexts.integration.test.ts` pattern. That second helper is how the trigger is exercised as `breeze_app` through RLS. Cases (one `it` each):

```ts
it('insert: a device with no source stamps unknown; no device clears every stamp; no verification stamps none', ...);
it('changing device_id without restamping drops the confirmation and downgrades technician to unknown', ...);
//   seed { D1, 'technician', U, T0 }; update { deviceId: D2 } -> { 'unknown', null, null }
it('an alert link moved to another device by an unstamped write becomes unknown', ...);
it('an ai write that stamps its own source keeps ai and loses the old confirmation', ...);
it('a technician re-attesting a new device keeps technician and the new confirmation', ...);
//   update { deviceId: D2, 'technician', U2, T1 } -> kept as written
it('clearing the device clears every stamp (device-deletion detach statement)', ...);
it('changing the source without changing the device is refused with 23514; confirming alone is allowed', ...);
it('setting matched_contact or portal_user on UPDATE is refused with 23514', ...);
it('a requester edit that does not restamp demotes matched_contact to none', ...);
it('deleting the requester contact demotes matched_contact to none (FK SET NULL fires the trigger)', ...);
it('the device org-move trigger nulling requester_contact_id demotes portal_user to none', ...);
it('deleting the confirming user leaves an unconfirmed, untrusted link', ...);
it('the migration replays cleanly and backfills alert/unknown', ...);
//   seed legacy rows with session_replication_role = replica on the admin connection (no trigger), then
//   replayMigration(...): alert + no deviceId key -> 'alert'; alert + {deviceId:'user'} -> 'unknown';
//   alert that a tombstone was merged into -> 'unknown';
//   manual with device -> 'unknown'; no device -> NULL; requester_verification stays NULL
```

- [ ] **Step 2: Run, expect FAIL** (the columns do not exist)

Run:
```bash
pnpm test-stack up
cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/ticketLinkProvenance.integration.test.ts
```

- [ ] **Step 3: Implement** the migration, the Drizzle columns (import `DeviceLinkSource` and `RequesterVerification` from `@breeze/shared`) and the export-policy entry. Add a comment above the columns that names the trigger and the CHECKs (SQL-only, the file's existing convention).

- [ ] **Step 4: Run, expect PASS.** Then prove the trigger tests are not vacuous. Temporarily delete the `IF NOT reattested` branch, re-run, and confirm the first downgrade case goes red. Restore it.

Also run:
```bash
pnpm db:migrate && pnpm db:check-drift
cd apps/api && npx vitest run src/db/autoMigrate.test.ts src/db/migrationRlsScope.test.ts src/db/migrationPartnerExportLocks.test.ts
cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/tenant-export-policy.integration.test.ts src/__tests__/integration/tenantExportErasureRoundtrip.integration.test.ts
```
Expected: PASS. Drift is clean. `migrationPartnerExportLocks.test.ts` passes because `tickets` carries no partner-export trigger (checked: no `breeze_partner_export_*` declaration names `tickets`).

- [ ] **Step 5: Commit**

```bash
git add apps/api/migrations/2027-02-05-110000-ticket-link-provenance.sql apps/api/src/db/schema/portal.ts apps/api/src/services/tenantExportPolicyRegistry.ts apps/api/src/__tests__/integration/ticketLinkProvenance.integration.test.ts
git commit -m "feat(tickets): device-link source, confirmation and requester verification columns with a provenance trigger"
```

---

### Task 2b: Contact origin and requester-confirmation columns

**Files:**
- Create: `packages/shared/src/types/contactOrigin.ts` and `contactOrigin.test.ts`; export it from `packages/shared/src/types/index.ts` beside `ticketLinkProvenance`
- Modify: the Task 2 migration file (a second section after the trigger; same slot)
- Modify: `apps/api/src/db/schema/contacts.ts:40-66` (three columns after `createdBy`; the `users` FK is SQL-only, with a comment, because the file imports only `organizations` and `sites`)
- Modify: `apps/api/src/services/tenantExportPolicyRegistry.ts:359` (`contacts` entry)
- Modify: `apps/api/src/__tests__/integration/ticketLinkProvenance.integration.test.ts` (a `describe('contact origin')` block)

**Interfaces:**
```ts
export const CONTACT_CREATED_VIA = ['staff', 'import', 'portal', 'email', 'ai', 'unknown'] as const;
export type ContactCreatedVia = (typeof CONTACT_CREATED_VIA)[number];
export const REQUESTER_TRUSTED_ORIGINS: readonly ContactCreatedVia[] = ['staff', 'import', 'portal'];
/** W00 C5: trusted origin, or confirmed once by staff. */
export function isRequesterTrustedContact(c: { createdVia: string | null; requesterConfirmedBy: string | null }): boolean;
```
Drizzle: `createdVia: text('created_via').$type<ContactCreatedVia>().notNull().default('unknown')`, `requesterConfirmedBy: uuid('requester_confirmed_by')`, `requesterConfirmedAt: timestamp('requester_confirmed_at', { withTimezone: true })`.

Export policy: append `created_via`, `requester_confirmed_by`, `requester_confirmed_at` to the `contacts` `included` list. None is json, jsonb or bytea; check the names against `SUSPICIOUS_NAME_PARTS` (`tenantExportPolicy.ts:42`). `contacts` is already in `CORE_ORG_CASCADE_DELETE_ORDER` and `orgMergeRegistry.ts:792`; a new column needs no change there.

Migration section, in order (system scope is already elected at the top of the file):
1. `ALTER TABLE public.contacts ADD COLUMN IF NOT EXISTS created_via text NOT NULL DEFAULT 'unknown'`, `requester_confirmed_by uuid REFERENCES public.users(id) ON DELETE SET NULL`, `requester_confirmed_at timestamptz`.
2. Two CHECKs, `NOT VALID` inside the Task 2 `pg_constraint` guard, validated after the backfill: `contacts_created_via_chk` (`created_via IN (<the list>)`) and `contacts_requester_confirmed_at_chk` (`requester_confirmed_by IS NULL OR requester_confirmed_at IS NOT NULL`).
3. Backfill `WHERE created_via = 'unknown'`, first match wins, with the Task 2 `ROW_COUNT` notice:
   - a `contact_external_links` row for the contact → `import`;
   - else the contact's oldest `caller_verification_destinations` row with `set_at` within one minute of `contacts.created_at`, which is the row the creating call wrote (`crud.ts:561-566`): `technician` → `staff`, `import` → `import`, `inbound_email` → `email`, `ai_tool` → `ai`, `portal_self_service` → `portal`;
   - else `roles` holds `site` or the billing role, which only the compat projection creates (`compat.ts:161,387`) → `staff`;
   - else `created_by IS NOT NULL` → `staff`;
   - else it stays `unknown`.
   Builder's call, listed for Todd (W00 "Decided" (b)): `unknown` and `email` contacts are unverified until confirmed. `contacts` has no trigger (`2026-08-19-contacts.sql` creates none), so the backfill re-delivers no feed rows.
4. `VALIDATE CONSTRAINT` for both.

- [ ] **Step 1: Write the failing tests**

```ts
// contactOrigin.test.ts
it.each(['staff', 'import', 'portal'])('a %s contact is requester-trusted', (o) => {
  expect(isRequesterTrustedContact({ createdVia: o, requesterConfirmedBy: null })).toBe(true);
});
it.each(['email', 'ai', 'unknown', null])('a %s contact is trusted only once confirmed', (o) => {
  expect(isRequesterTrustedContact({ createdVia: o, requesterConfirmedBy: null })).toBe(false);
  expect(isRequesterTrustedContact({ createdVia: o, requesterConfirmedBy: '00000000-0000-4000-8000-00000000e001' })).toBe(true);
});
// ticketLinkProvenance.integration.test.ts, describe('contact origin')
it('created_via defaults to unknown and refuses a value outside the list with 23514', ...);
it('a confirmation without a time is refused; deleting the confirming user leaves the contact unconfirmed', ...);
it('the backfill derives import, staff, email, ai and portal from existing signals and leaves the rest unknown', ...);
```

- [ ] **Step 2: Run, expect FAIL.** `cd packages/shared && npx vitest run src/types/contactOrigin.test.ts`, then the Task 2 integration command.
- [ ] **Step 3: Implement** the shared file, the migration section, the Drizzle columns and the export-policy entry.
- [ ] **Step 4: Run, expect PASS,** plus the Task 2 Step 4 drift, migration and export-policy commands.
- [ ] **Step 5: Commit**

```bash
git add packages/shared/src/types/contactOrigin.ts packages/shared/src/types/contactOrigin.test.ts packages/shared/src/types/index.ts apps/api/migrations/2027-02-05-110000-ticket-link-provenance.sql apps/api/src/db/schema/contacts.ts apps/api/src/services/tenantExportPolicyRegistry.ts apps/api/src/__tests__/integration/ticketLinkProvenance.integration.test.ts
git commit -m "feat(contacts): record how a contact was created and a one-time requester confirmation"
```

---

### Task 2c: Every contact writer stamps `created_via`

**Files:**
- Modify: `apps/api/src/services/contacts/crud.ts:508-547` (`CreateContactInput.createdVia: ContactCreatedVia`, required)
- Modify: `apps/api/src/services/contacts/loginLink.ts:106,162` (`LinkLoginToContactInput.createdVia`, required, passed to `createContact`)
- Modify: `apps/api/src/services/contacts/compat.ts:161,387` (both insert paths take `createdVia` as a required parameter) and `apps/api/src/services/contacts/import.ts:875` (`'import'`)
- Modify: every caller in the table below
- Create: `apps/api/src/__tests__/contactCreatedViaWriters.contract.test.ts`

Writers found by `grep -rnE "insert\((schema\.)?contacts\b" apps/api/src ee` and the callers of each (2026-11-24). This is a list, not a judgement; the compiler and the contract test re-derive it.

| Insert site | Caller → `created_via` |
|---|---|
| `crud.ts:539` `createContact` | `routes/orgContacts.ts:302` → `staff`; `routes/reports/recipients.ts:367` → `staff`; `services/aiToolsOrgs.ts:525` → `ai`; `services/aiOperator/contactResolution.ts:290,366` → `ai`; `services/inboundEmail/resolveOrg.ts:134` → `email`; `services/ticketImport/importPeople.ts:101` → `import`; `services/contacts/loginLink.ts:162` → its caller's value |
| via `linkLoginToContact` (`loginLink.ts:106`) | `routes/orgPortalUsers.ts:484` (staff invite) → `staff`; `services/officeAddin/addinContacts.ts:54` (technician-confirmed sender) → `staff`; `services/portalAccessRequests.ts:421`, `services/portalIdentityAccounts.ts:95`, `services/portalSelfRegistration/complete.ts:92`, `services/clientAiExchange.ts:298` → `portal` |
| `import.ts:875` `createImportedContact` | `commitContactImport` (`routes/orgContacts.ts:236`) → `import` |
| `compat.ts:161` site-contact row | `syncSiteContactRow` from `routes/orgs.ts:3408,3529` → `staff`, from `routes/partnerApi/provisioning.ts:492` → `import`; `replaceSiteContact` from `crud.ts:333` → `staff` |
| `compat.ts:387` billing-contact row | `syncBillingContactRow` from `routes/orgs.ts:2299,2938` → `staff`; `mergeBillingContact` from `services/invoiceService.ts:1451` → `staff` |

Builder's call: AI-created contacts are `ai` and need a staff confirmation before they count, like `email`.

- [ ] **Step 1: Write the failing tests**
  - `resolveEmailRequester.test.ts`: `a contact created by inbound email is stamped email` (`createContact` called with `objectContaining({ createdVia: 'email' })`).
  - `loginLink.test.ts`: `the caller's createdVia reaches the created contact; an existing contact keeps its own`.
  - The contract test reads non-test `.ts` under `apps/api/src` and `ee/` with the Task 12 walker. Every `insert(contacts)` must sit in exactly `crud.ts`, `import.ts` and `compat.ts`, and every `.values({…})` there must name `createdVia`. A new insert site fails until it is added here.
- [ ] **Step 2: Run, expect FAIL.** `cd apps/api && npx vitest run src/services/inboundEmail/resolveEmailRequester.test.ts src/services/contacts src/__tests__/contactCreatedViaWriters.contract.test.ts`
- [ ] **Step 3: Implement.** Make the field required, then follow the typecheck errors to each caller in the table.
- [ ] **Step 4: Run, expect PASS,** and the API typecheck. Then remove `createdVia` from `import.ts:875`, confirm the contract test goes red, and restore it.
- [ ] **Step 5: Commit:** `git add apps/api/src/services apps/api/src/routes apps/api/src/__tests__/contactCreatedViaWriters.contract.test.ts && git commit -m "feat(contacts): every contact writer records how the contact was created"`

---

### Task 3: Stamp helpers

**Files:**
- Create: `apps/api/src/services/ticketLinkProvenance.ts`
- Create: `apps/api/src/services/ticketLinkProvenance.test.ts`

**Interfaces:**
- Consumes: Task 1 types; `import type { TicketActor }` (`ticketService.ts:147`); `isInteractiveUserSession` (`middleware/auth.ts:100`). The file imports nothing else at runtime from `ticketService.ts`, which imports it (Task 4), so there is no runtime cycle.
- Produces:
  ```ts
  export type DeviceLinkStamp = { deviceLinkSource: DeviceLinkSource; deviceLinkConfirmedBy: string | null; deviceLinkConfirmedAt: Date | null };
  /** The column values a writer stamps beside a non-null device_id. */
  export function deviceLinkStampFor(source: DeviceLinkSource, confirmingUserId: string | null, now: Date): DeviceLinkStamp;
  /** The source a staff ticket route stamps: technician for an interactive session, api for an API key or MCP token. */
  export function staffRouteDeviceLinkSource(auth: Pick<AuthContext, 'principal'>): 'technician' | 'api';
  /** Requester verification for a create that carries no explicit value. */
  export function derivedRequesterVerification(actorKind: TicketActor['kind'], named: { submittedBy: string | null; requesterContactId: string | null }): 'staff_selected' | 'none';
  ```
- Rules:
  - `deviceLinkStampFor('technician', userId, now)` returns `{ 'technician', userId, now }`. With a null user it throws `Error('A technician device link needs the confirming user')`. That case is unreachable: `technician` comes only from staff routes, whose actor is always a `user`. Callers pass `actorUserFk(actor)` (`ticketService.ts:175`).
  - Every other source returns `{ source, null, null }`.
  - `derivedRequesterVerification` returns `staff_selected` only for a `user` actor that names a login or a contact, and `none` for everything else. It never returns a verified value.

- [ ] **Step 1: Write the failing test**

```ts
const NOW = new Date('2027-02-01T10:00:00Z');

it('technician stamps the confirming user and time; without a user it throws', () => {
  expect(deviceLinkStampFor('technician', 'u-1', NOW)).toEqual({ deviceLinkSource: 'technician', deviceLinkConfirmedBy: 'u-1', deviceLinkConfirmedAt: NOW });
  expect(() => deviceLinkStampFor('technician', null, NOW)).toThrow('A technician device link needs the confirming user');
});
it.each(['alert', 'ai', 'api', 'import', 'merge', 'unknown', 'requester_assignment'] as const)('%s carries no confirmation, even with a user', (s) => {
  expect(deviceLinkStampFor(s, 'u-1', NOW)).toEqual({ deviceLinkSource: s, deviceLinkConfirmedBy: null, deviceLinkConfirmedAt: null });
});
it('a staff route is technician only for an interactive session', () => {
  expect(staffRouteDeviceLinkSource({ principal: { kind: 'user_session' } } as never)).toBe('technician');
  expect(staffRouteDeviceLinkSource({ principal: { kind: 'api_key' } } as never)).toBe('api');
});
it('derived requester verification is staff_selected only for staff naming a person', () => {
  expect(derivedRequesterVerification('user', { submittedBy: 'p-1', requesterContactId: null })).toBe('staff_selected');
  expect(derivedRequesterVerification('user', { submittedBy: null, requesterContactId: 'c-1' })).toBe('staff_selected');
  expect(derivedRequesterVerification('user', { submittedBy: null, requesterContactId: null })).toBe('none');
  for (const k of ['ai_agent', 'service_principal', 'system', 'portal_user'] as const) {
    expect(derivedRequesterVerification(k, { submittedBy: null, requesterContactId: 'c-1' })).toBe('none');
  }
});
```

The `principal.kind` literals (`user_session`, `api_key`) are the ones in the `AuthContext` union (`middleware/auth.ts:60,69`).

- [ ] **Step 2: Run, expect FAIL.** Run: `cd apps/api && npx vitest run src/services/ticketLinkProvenance.test.ts`
- [ ] **Step 3: Implement.** The file reads no `devices` rows, so `parkedFanout.contract.test.ts` does not discover it.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit**

```bash
git add apps/api/src/services/ticketLinkProvenance.ts apps/api/src/services/ticketLinkProvenance.test.ts
git commit -m "feat(tickets): device-link stamp and requester-verification helpers"
```

---

### Task 4: `createTicket` and its device-bearing callers stamp provenance

**Files:**
- Modify: `apps/api/src/services/ticketService.ts:1007-1050` (`BaseCreateTicketInput`), `:1419-1464` (insert values), `:3695-3706` (`createTicketFromAlert`)
- Modify: `apps/api/src/routes/tickets/tickets.ts:483` (staff create)
- Modify: `apps/api/src/routes/ai.ts:771-773` (ticket from a chat session)
- Modify: `apps/api/src/services/aiToolsTicketing.ts:997-1009` (`manage_tickets create`)
- Modify: `apps/api/src/routes/partnerApi/ticketWrites.ts:315`
- Modify: `apps/api/src/routes/portal/tickets.ts:312-326`
- Test: `apps/api/src/__tests__/integration/ticketLinkProvenance.integration.test.ts` (writer describe); `packages/shared/src/validators/tickets.test.ts`; `apps/api/src/routes/partnerApi/ticketWrites.test.ts`

**Interfaces:**
- `BaseCreateTicketInput` gains two fields. Both are service-internal and are on no HTTP schema:
  ```ts
  /** How deviceId was chosen. Absent with a deviceId stamps 'unknown'. Import mode always stamps 'import'. */
  deviceLinkSource?: DeviceLinkSource;
  /** Only the portal route ('portal_user') and inbound email (Task 6) pass this. Absent → derivedRequesterVerification. */
  requesterVerification?: RequesterVerification;
  ```
- The insert carries `...(deviceId ? deviceLinkStampFor(importMode ? 'import' : input.deviceLinkSource ?? 'unknown', actorUserFk(actor), createdAt) : {})` and `requesterVerification: input.requesterVerification ?? derivedRequesterVerification(actor.kind, { submittedBy: resolvedSubmittedBy, requesterContactId: resolvedRequesterContactId })`.
- Readers: the staff detail route and `manage_tickets get` (`findTicketWithAccess`, `aiToolsTicketing.ts:305-316`) return the whole row, so both gain the new columns. That is intended: they hold no secret, and W04 uses them to explain a refusal. The portal and the Partner API project explicit columns, and Task 7 keeps the new ones out of both.
- Callers:

| Caller | `deviceLinkSource` | `requesterVerification` |
|---|---|---|
| `routes/tickets/tickets.ts:483` (staff create) | `staffRouteDeviceLinkSource(auth)` | derived |
| `routes/ai.ts:771` (chat session ticket) | `'ai'` | derived (`none`; no requester named) |
| `aiToolsTicketing.ts:997` (`manage_tickets create`) | `'ai'` | derived |
| `createTicketFromAlert` (`ticketService.ts:3695`, also `create_from_alert`) | `'alert'` | derived |
| `routes/partnerApi/ticketWrites.ts:315` | `'api'` | derived (`none`; the actor is a service principal) |
| `routes/portal/tickets.ts:312` | none (the portal sends no device) | `'portal_user'` |
| import (`importWriter.ts:1010`) | forced `'import'` by import mode (the import sends no device today) | derived (`none`) |
| every other caller (`officeAddin`, `ticketConfigService` review queue, `trustPage`, `plannedWorkTicket`, `humanWorkService`, `vulnerabilities`) | sends no device | derived |

- [ ] **Step 1: Write the failing tests**

In the integration file, `describe('writers stamp the device link and requester')`. Each case calls the real function or route on real Postgres and reads the row back:

```ts
it('staff create with a device in an interactive session: technician, confirmed by that user', ...);
it('staff create through an API key: api, unconfirmed', ...);
it('a ticket created from a Wisp chat session carries ai even though the actor is a user', ...);   // POST /ai/sessions/:id/ticket
it('manage_tickets create from an attended chat stamps ai', ...);                                  // executeTool as a user_session auth
it('create from an alert stamps alert', ...);
it('a Partner API create with a deviceId stamps api and requester none', ...);
it('a portal create stamps portal_user', ...);
it('a staff create naming a requester contact stamps staff_selected; none named stamps none', ...);
it('createTicket with a deviceId and no source stamps unknown', ...);
```

In `packages/shared/src/validators/tickets.test.ts`, parse `{ ...validCreate, deviceLinkSource: 'technician', requesterVerification: 'matched_contact' }` with the staff create and update schemas, and expect neither key in the output. In `routes/partnerApi/ticketWrites.test.ts`, expect `partnerCreateTicketSchema.safeParse({ ...valid, deviceLinkSource: 'technician' }).success` to be `false` (the schema is `.strict()`, line 114), and the same for `partnerUpdateTicketSchema`.

- [ ] **Step 2: Run, expect FAIL**

Run: `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/ticketLinkProvenance.integration.test.ts -t "writers stamp"`, then `cd packages/shared && npx vitest run src/validators/tickets.test.ts`, then `cd apps/api && npx vitest run src/routes/partnerApi/ticketWrites.test.ts`.

The validator and strict-schema cases may already pass, because zod strips unknown keys. Keep them as pins: they turn red if a later change adds the keys to a schema.

- [ ] **Step 3: Implement** per the table. Do not touch `fieldProvenance` at `ticketService.ts:1449`.
- [ ] **Step 4: Run, expect PASS.** Also run `cd apps/api && npx vitest run src/services/ticketService.importMode.test.ts src/services/ticketService.sideEffects.test.ts src/routes/ai.ticket.test.ts src/routes/portal/tickets.test.ts src/routes/tickets/tickets.test.ts src/services/aiToolsTicketing.test.ts src/services/aiToolsTicketing.outputShape.test.ts`. Update any assertion that pins the exact insert object.
- [ ] **Step 5: Commit**

```bash
git add apps/api/src/services/ticketService.ts apps/api/src/routes/tickets/tickets.ts apps/api/src/routes/ai.ts apps/api/src/services/aiToolsTicketing.ts apps/api/src/routes/partnerApi/ticketWrites.ts apps/api/src/routes/portal/tickets.ts apps/api/src/__tests__/integration/ticketLinkProvenance.integration.test.ts packages/shared/src/validators/tickets.test.ts apps/api/src/routes/partnerApi/ticketWrites.test.ts
git commit -m "feat(tickets): every ticket create records how its device and requester were chosen"
```

---

### Task 5: Device updates — `updateTicketFields`, `link_device`, merge survivor, requester edits

**Files:**
- Modify: `apps/api/src/services/ticketService.ts:2176-2181` (signature), `:2411-2445` (patch)
- Modify: `apps/api/src/routes/tickets/tickets.ts:770` (PATCH)
- Modify: `apps/api/src/routes/partnerApi/ticketWrites.ts:360`
- Modify: `apps/api/src/services/aiToolsTicketing.ts:1181` (`update_fields`, attended), `:1486-1494` (`link_device`)
- Modify: `apps/api/src/services/ticketMerge/execute.ts:308-312` (survivor)
- Test: integration file (describe `device updates`), `apps/api/src/services/ticketImport/importWriter.test.ts` (the `MERGE_SURVIVOR_FIELDS` pin)

**Interfaces:**
- `updateTicketFields(ticketId, fields, actor, mode = LIVE_TICKET_WRITE, opts: { deviceLinkSource?: DeviceLinkSource } = {})`. When `changed` includes `deviceId` and the new value is non-null, the patch gets `deviceLinkStampFor(opts.deviceLinkSource ?? 'unknown', actorUserFk(actor), now)`. A null device needs nothing, because the trigger clears the stamps. Only a change to the person, meaning `requester_contact_id`, `submitted_by` or `submitter_email` (the trigger's three columns), touches verification. With a `user` actor, that change stamps `requesterVerification: 'staff_selected'`. With any other actor, the patch leaves verification alone and the trigger demotes a verified value. A `submitterName`-only edit (part of `requesterChanged`, `ticketService.ts:2328-2335`) leaves verification untouched. Without that exception, fixing a typo in a portal user's name would unverify the ticket permanently, because verified values are INSERT-only.
- Callers: the PATCH route passes `{ deviceLinkSource: staffRouteDeviceLinkSource(auth) }`. Partner API passes `'api'`. Attended `update_fields` passes `'ai'`. `aiToolsTicketBulk.ts:114`, the triage-suggestion apply route (`tickets.ts:653`) and the import writer (`importWriter.ts:1043`) never set a device and pass nothing.
- `link_device` adds `deviceLinkSource: 'ai'` to its `.set` and keeps the existing `fieldProvenance` stamp at line 1490.
- Merge survivor: set the device only when the survivor has none and the source has one, as `{ deviceId: src.deviceId, deviceLinkSource: 'merge' }`. Otherwise leave `deviceId` out of the `.set`, so the survivor keeps its own stamps. `importWriter.test.ts` pins the survivor set-list against `execute.ts` (`importWriter.ts:254-263`), so update that pin as well. `MERGE_SURVIVOR_FIELDS` itself stays `['tags']`. The tombstone's `deviceId: null` (`:289`) and `moveTicketOrg`'s `deviceId: null` (`:4389`) need no change, because the trigger clears the stamps.

- [ ] **Step 1: Write the failing tests** (integration, real Postgres)

```ts
it('PATCH deviceId in an interactive session: technician + confirmed; replacing it again stays technician', ...);
it('PATCH deviceId through an API key: api, no confirmation', ...);
it('Partner API update of deviceId: api', ...);
it('attended manage_tickets update_fields deviceId: ai, and field_provenance.deviceId is still user', ...);
it('link_device: ai, confirmation null', ...);
it('a staff requester edit on a portal_user ticket stamps staff_selected', ...);
it('a submitterName-only edit keeps portal_user', ...);
it('merge: a device-less survivor takes the source device as merge; a survivor with a device keeps its own stamps', ...);
it('move-org clears device and stamps, and demotes the requester', ...);   // moveTicketOrg real call
```

- [ ] **Step 2: Run, expect FAIL.** Run: `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/ticketLinkProvenance.integration.test.ts -t "device updates"`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.** Then run `cd apps/api && npx vitest run src/services/ticketImport/importWriter.test.ts src/services/aiToolsTicketing.test.ts src/services/aiToolsTicketing.deviceScope.test.ts src/services/aiToolsTicketing.siteScope.test.ts src/services/aiTools.userOwnedRelease.contract.test.ts src/routes/tickets/tickets.test.ts src/routes/partnerApi/ticketWrites.test.ts src/routes/devices/cascadeDelete.test.ts src/routes/devices/moveOrg.test.ts`. `aiTools.userOwnedRelease.contract.test.ts` keys `SAFE_WRITE_SITES` by line number, and `aiToolsTicketing.ts` lines move here. The two device tests pin exact detach and move statements, which this task does not change. Also run `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/ticketMerge.integration.test.ts src/__tests__/integration/ticket-move-org.integration.test.ts`.
- [ ] **Step 5: Commit**

```bash
git add apps/api/src/services/ticketService.ts apps/api/src/routes/tickets/tickets.ts apps/api/src/routes/partnerApi/ticketWrites.ts apps/api/src/services/aiToolsTicketing.ts apps/api/src/services/ticketMerge/execute.ts apps/api/src/services/ticketImport/importWriter.test.ts apps/api/src/__tests__/integration/ticketLinkProvenance.integration.test.ts
git commit -m "feat(tickets): device updates, link_device and merge stamp the device-link source"
```

---

### Task 6: Inbound email records how the requester was matched

**Files:**
- Modify: `apps/api/src/services/inboundEmail/resolveOrg.ts:68-70` (`EmailRequesterResolution`), `:114-138` (`resolveEmailRequester`)
- Modify: `apps/api/src/services/inboundEmail/inboundEmailService.ts:581-597` (portal-login sender), `:606-626` (domain match), `:898-939` (`EmailTicketRequester`, `createFromEmail`)
- Test: `apps/api/src/services/inboundEmail/resolveEmailRequester.test.ts`, `apps/api/src/services/inboundEmail/inboundEmailService.test.ts`, and a new pure test `apps/api/src/services/inboundEmail/requesterVerification.test.ts`
- Create: `apps/api/src/services/inboundEmail/requesterVerification.ts`

**Interfaces:**
- `EmailRequesterResolution` adds two fields to `kind: 'contact'`: `{ kind: 'contact'; contactId: string; created: boolean; trustedOrigin: boolean }`. `created` is true only on the `createContact` branch (`:134`), where `trustedOrigin` is false. On the single-match branch, `resolveEmailRequester` reads the matched row's `created_via` and `requester_confirmed_by` in the same transaction (the row is already pinned by `matchContactByEmail`, `crud.ts:480-506`) and sets `trustedOrigin = isRequesterTrustedContact(row)` (Task 2b). `services/officeAddin/addinContacts.ts` names `resolveEmailRequester` only in a comment; it creates through `linkLoginToContact` (Task 2c). VERIFIED 2026-11-24 by grep.
- `EmailTicketRequester` becomes:
  ```ts
  | { kind: 'portal'; portalUserId: string; hasContact: boolean }
  | { kind: 'contact'; contactId: string; created: boolean; trustedOrigin: boolean }
  | null
  ```
- Pure, in `requesterVerification.ts`:
  ```ts
  export function inboundRequesterVerification(input: {
    requester: EmailTicketRequester;
    senderAuthSource: SenderAuth['source'];
  }): 'matched_contact' | 'created_contact' | 'none';
  ```
  Rules, in order:
  1. `requester === null` → `none`. This covers closed-continuation (`:531`), staff-forward (`:571`), triage (`:646`) and a domain match without `autoCreateContact`.
  2. `{ kind: 'contact', created: true }` → `created_contact`.
  3. `senderAuthSource === 'exchange-internal'` → `none`.
  4. `{ kind: 'contact', trustedOrigin: false }` → `created_contact`. This is an earlier email, AI or unknown-origin contact that no staff member has confirmed (W00 C5).
  5. `{ kind: 'portal', hasContact: false }` → `none`.
  6. Otherwise → `matched_contact`. A portal login with a contact keeps W00's rule whatever the contact's origin (builder's call, W00 "Decided" (b)).

  Every path that reaches `createFromEmail` has already passed the sender gate (`:429-468`), so an unauthenticated sender never gets here. It is quarantined or dropped instead.
- `createFromEmail` passes `requesterVerification: inboundRequesterVerification({ requester, senderAuthSource: n.senderAuth?.source })` to `createTicket`.

- [ ] **Step 1: Write the failing tests**

```ts
// requesterVerification.test.ts
const v = (requester: EmailTicketRequester, senderAuthSource?: SenderAuth['source']) =>
  inboundRequesterVerification({ requester, senderAuthSource });
const trusted = { kind: 'contact', contactId: 'c', created: false, trustedOrigin: true } as const;
it('an existing requester-trusted contact matched by an authenticated sender is matched_contact', () => {
  expect(v(trusted)).toBe('matched_contact');
  expect(v(trusted, 'exchange-online')).toBe('matched_contact');
  expect(v(trusted, 'trusted-arc-sealer')).toBe('matched_contact');
});
it('a contact created by this email is created_contact, never verified', () => {
  expect(v({ kind: 'contact', contactId: 'c', created: true, trustedOrigin: false })).toBe('created_contact');
});
it('an existing contact of untrusted origin is created_contact until confirmed', () => {
  expect(v({ ...trusted, trustedOrigin: false })).toBe('created_contact');
  expect(v({ ...trusted, trustedOrigin: false }, 'exchange-internal')).toBe('none');
});
it('an exchange-internal verdict never verifies', () => {
  expect(v(trusted, 'exchange-internal')).toBe('none');
  expect(v({ kind: 'portal', portalUserId: 'p', hasContact: true }, 'exchange-internal')).toBe('none');
});
it('a portal login matches only when it has a contact', () => {
  expect(v({ kind: 'portal', portalUserId: 'p', hasContact: true })).toBe('matched_contact');
  expect(v({ kind: 'portal', portalUserId: 'p', hasContact: false })).toBe('none');
});
it('no requester is none', () => { expect(v(null)).toBe('none'); });
```

In `resolveEmailRequester.test.ts`: the no-match branch returns `{ kind: 'contact', contactId, created: true, trustedOrigin: false }`. The single-match branch returns `created: false`, with `trustedOrigin` true for a `staff` row, false for an unconfirmed `email` row, and true for a confirmed `email` row. In `inboundEmailService.test.ts`, for each of the domain-match, portal-sender, closed-continuation, staff-forward and triage paths, assert the `requesterVerification` passed to the mocked `createTicket`.

Real Postgres, in `apps/api/src/__tests__/integration/inboundEmailContactRequester.integration.test.ts`. Reuse its fixture, which stubs the autoresponder and runs the pipeline under `withSystemDbAccessContext` as the worker does:

```ts
it('a verified sender matching one staff-created contact files a matched_contact ticket', ...);
it('a first email from a new address files created_contact, and so does its next new ticket while the contact is unconfirmed', ...);
it('two contacts on one address (shared mailbox) file none', ...);
it('an unverified sender is quarantined: no ticket at all', ...);
it('an exchange-internal verdict files none even for an existing contact', ...);
it('a reply to a closed ticket opens a none continuation', ...);
```

- [ ] **Step 2: Run, expect FAIL.** Run: `cd apps/api && npx vitest run src/services/inboundEmail/requesterVerification.test.ts src/services/inboundEmail/resolveEmailRequester.test.ts src/services/inboundEmail/inboundEmailService.test.ts`, then `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/inboundEmailContactRequester.integration.test.ts`.
- [ ] **Step 3: Implement.** At `:585`, build the portal requester with `hasContact: sender.contactId !== null`. At `:618`, carry `created` and `trustedOrigin` through.
- [ ] **Step 4: Run, expect PASS,** and also `src/services/officeAddin`. Then delete rule 3 in `inboundRequesterVerification`, confirm the integration `exchange-internal` case goes red, and restore it.
- [ ] **Step 5: Commit**

```bash
git add apps/api/src/services/inboundEmail apps/api/src/services/officeAddin apps/api/src/__tests__/integration/inboundEmailContactRequester.integration.test.ts
git commit -m "feat(inbound-email): record whether the ticket requester was matched, created or unverified"
```

---

### Task 6b: Staff confirm a contact as a requester, once

**Files:**
- Create: `apps/api/src/services/contacts/requesterConfirm.ts` (+ test)
- Modify: `apps/api/src/routes/orgContacts.ts` (two routes after `PATCH /contacts/:contactId`, `:323`); `apps/api/src/services/contacts/crud.ts` (`contactColumns()` adds `createdVia`, `requesterConfirmedBy`, `requesterConfirmedAt`)
- Modify: the staff ticket-detail read in `apps/api/src/services/ticketService.ts` (the select behind the ticket detail route): `requesterContactTrust: { createdVia: ContactCreatedVia; confirmed: boolean } | null`, joined on `requester_contact_id`
- Modify: `apps/web/src/components/settings/ContactsCard.tsx` (badge, row button, bulk button) and `apps/web/src/components/tickets/TicketRequesterBlock.tsx:171-180` (chip and button)
- Modify: `apps/web/src/locales/<locale>/settings.json`: `contacts.requesterConfirm.{badge,confirm,confirmSelected,confirmed,hint}`; and `apps/web/src/locales/<locale>/tickets.json`: `requester.contactConfirm.{badge,confirm,hint}`. All 8 locales in `apps/web/src/locales`: `en de-DE es-419 fr-CA fr-FR it-IT pt-BR tr-TR`.
- Create: `apps/api/src/__tests__/integration/contactRequesterConfirm.integration.test.ts`, `apps/web/src/components/settings/ContactsCard.requesterConfirm.test.tsx`, `apps/web/src/components/tickets/TicketRequesterBlock.test.tsx` (none exists today).

**Interfaces:**
```ts
export async function confirmContactsAsRequester(
  exec: ContactExecutor,
  input: { orgId: string; contactIds: string[] },
  actor: { userId: string },
): Promise<{ confirmed: string[]; alreadyConfirmed: string[]; notFound: string[] }>;
```
- One compare-and-set `UPDATE`: set `requester_confirmed_by` and `requester_confirmed_at = now()` where `org_id` matches, `id = ANY(contactIds)` and `requester_confirmed_by IS NULL`. Audit `contact.requester_confirmed` per row with `{ contactId, createdVia }`. It never touches `tickets`.
- Routes: `POST /orgs/contacts/:contactId/confirm-requester`, and `POST /orgs/organizations/:id/contacts/confirm-requester` with `{ contactIds: uuid[] }` (1..100). Gates: those of `PATCH /contacts/:contactId` (`requireScope('organization','partner','system')`, `requireOrgWrite` = `orgs:write`, `requireMfa()`, `orgContacts.ts:323-328`), plus `requireInteractiveSession()` (`middleware/auth.ts:114`), because a confirmation is a person vouching. Each contact also passes `canReachContactSite` (`:111`); one that fails is reported as `notFound`. 200 `{ data: { confirmed, alreadyConfirmed, notFound } }`.
- **No retroactive change.** Confirming does not change `requester_verification` on any existing ticket; the Task 2 trigger refuses verified values on UPDATE. The hint says "Applies to new tickets from this contact."
- Web, both through `runAction`:
  - Contacts list: an "Unconfirmed" badge (`data-testid="contact-requester-unconfirmed"`) and "Confirm" (`contact-requester-confirm`) when `!isRequesterTrustedContact(contact)`. Selecting rows offers "Confirm selected" (`contacts-requester-confirm-selected`).
  - Ticket requester: when `requesterContactTrust` is unconfirmed, a chip (`ticket-requester-unconfirmed`) and "Confirm contact" (`ticket-requester-confirm`). A success refetches the ticket.

- [ ] **Step 1: Write the failing tests**

```ts
// requesterConfirm.test.ts
it('confirms once: a second confirm reports alreadyConfirmed and keeps the first stamp', ...);
it('a contact in another org is notFound, and nothing is written', ...);
it('confirming never updates tickets', ...);                 // no update on `tickets` in the mocked executor
// orgContacts.test.ts
it('confirm-requester needs orgs:write, MFA and an interactive session; an API key is refused', ...);
it('a site-restricted caller cannot confirm a contact on a site they cannot reach', ...);
// contactRequesterConfirm.integration.test.ts (real Postgres, inbound pipeline fixture from Task 6)
it('after a confirm, the same sender\'s next new ticket is matched_contact; the earlier ticket stays created_contact', ...);
// ContactsCard.requesterConfirm.test.tsx
it('shows Unconfirmed and Confirm only for email, ai and unknown contacts that are not confirmed', ...);
// TicketRequesterBlock.test.tsx
it('the requester chip confirms through runAction and refetches the ticket', ...);
```

- [ ] **Step 2: Run, expect FAIL.** `cd apps/api && npx vitest run src/services/contacts/requesterConfirm.test.ts src/routes/orgContacts.test.ts`; `cd apps/web && npx vitest run src/components/settings/ContactsCard.requesterConfirm.test.tsx src/components/tickets src/lib/__tests__/no-silent-mutations.test.ts src/locales`; then the integration file.
- [ ] **Step 3: Implement.** If the web contacts or ticket fetch parses fields explicitly, add the new fields there: a fetch-mocked test passes even when a parser drops them.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit:** `git add <every path in this task's Files list> && git commit -m "feat(contacts): staff confirm an email-created contact as a requester"`

---

### Task 7: Confirm-device action (service and route)

**Files:**
- Create: `apps/api/src/services/ticketDeviceConfirm.ts` (`confirmTicketDevice`; imports `ticketService.ts` one way, as `ticketMerge/execute.ts` does)
- Create: `apps/api/src/routes/tickets/deviceLink.ts`
- Create: `apps/api/src/routes/tickets/deviceLink.test.ts`
- Modify: `apps/api/src/routes/tickets/index.ts:21-46` (mount before `ticketsApiRoutes`)
- Modify: `apps/api/src/routes/tickets/tickets.ts:529-544,597` (detail decoration: `deviceLinkConfirmedByName`)
- Modify: `packages/shared/src/validators/tickets.ts` (`confirmTicketDeviceSchema`)
- Modify: `apps/api/src/__tests__/parkedFanout.contract.test.ts:224` (EXEMPT entry)
- Test: integration file (describe `confirm device`)

**Interfaces:**
- `confirmTicketDeviceSchema = z.object({ deviceId: z.string().guid() }).strict()`.
- ```ts
  export async function confirmTicketDevice(ticketId: string, input: { deviceId: string }, actor: TicketActor):
    Promise<{ id: string; deviceId: string; deviceLinkConfirmedBy: string; deviceLinkConfirmedAt: Date }>;
  ```
  Steps:
  1. `humanUserId(actor, 'Confirming a ticket device')`, so a machine actor gets 403.
  2. `lockTicketForWrite(db, ticketId)` (`ticketRowLock.ts:84`), then `assertTicketNotMerged`, which answers 409 `TICKET_MERGED` through `handleServiceError`.
  3. If `ticket.deviceId !== input.deviceId`, throw `TicketServiceError('The ticket device changed', 409, 'TICKET_DEVICE_CHANGED')`. This also covers a ticket with no device.
  4. Run `UPDATE tickets SET device_link_confirmed_by = userId, device_link_confirmed_at = now WHERE id = ticketId AND device_id = input.deviceId`. The `device_id` term is the compare-and-set.
  5. Insert an internal system feed row, `Confirmed device <name>`, with `newValue: deviceId`. The name is read from `devices` the way `updateTicketFields` reads it (`ticketService.ts:2199-2209`).
  6. Write the audit row `ticket.device_confirm` with `details: { deviceId, deviceLinkSource }`.

  It emits no ticket event and writes no outbox row, so a confirm wakes no triage. There is no AI tool action for it.

  W00 C5: this is the one function that confirms an already-linked device. W04's Diagnose route and W05's "Try again" call it, and no later wave writes `device_link_confirmed_by/at` another way. The only other stamp is this wave's own `deviceLinkStampFor('technician', …)` in the same statement as a staff device set (Task 5), which the trigger needs to recognise a re-attestation. Task 12 pins both.
- Route: `POST /tickets/:id/device/confirm`. Middleware: `requireScope('organization', 'partner', 'system')`, `requirePermission(PERMISSIONS.TICKETS_WRITE.resource, PERMISSIONS.TICKETS_WRITE.action)`, `requireInteractiveSession()`, then `zValidator` for param and json. The handler checks the org-scope `orgId` guard, then `getScopedTicketOr404`, which also applies the site axis to the current device. It calls `confirmTicketDevice(id, body, actorFrom(c))` and returns `{ data }`. Errors go through `handleServiceError`.
- Detail: alias `users` as `confirmer` (`alias` from `drizzle-orm/pg-core`), left join it on `tickets.deviceLinkConfirmedBy`, and return `deviceLinkConfirmedByName`. The other new columns already ride on `...ticket`. The portal (explicit select, `routes/portal/tickets.ts:371`) and the Partner API (`toPartnerTicketRecord`, `routes/partnerApi/tickets.ts:218`) do not export the new columns. Add a one-line comment at each saying so.
- parkedFanout EXEMPT: `'services/ticketDeviceConfirm.ts': 'reads one device by id for the confirm feed line, after the ticket row (and so its org) is locked; selects no targets'`.

- [ ] **Step 1: Write the failing tests**

`deviceLink.test.ts` follows the route-test pattern of `moveOrg.test.ts`, with one `it` per case:
- An interactive session gets 200, and `confirmTicketDevice` is called with `('t1', { deviceId: D }, actor)`.
- An API key or MCP principal gets 403 before any lookup (`getScopedTicketOr404` is not called).
- A caller without `tickets:write` gets 403.
- `TICKET_DEVICE_CHANGED` maps to 409, and a tombstone maps to 409 `TICKET_MERGED`.
- A body with extra keys (`{ deviceId, deviceLinkSource }`) gets 400.

Integration, in `ticketLinkProvenance.integration.test.ts`, one `it` per case:
- A confirm sets `confirmed_by` and `confirmed_at`, keeps the source, and makes the link trusted.
- A stale `deviceId` gets 409 and writes nothing.
- A device change after a confirm clears it again.
- A merged tombstone is refused.

- [ ] **Step 2: Run, expect FAIL.** Run: `cd apps/api && npx vitest run src/routes/tickets/deviceLink.test.ts`, then the integration file with `-t "confirm device"`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS,** plus `cd apps/api && npx vitest run src/__tests__/parkedFanout.contract.test.ts src/__tests__/writeRoutePermissionGate.contract.test.ts src/__tests__/routerAuthGate.contract.test.ts src/routes/tickets/tickets.test.ts`.
- [ ] **Step 5: Commit**

```bash
git add apps/api/src/services/ticketDeviceConfirm.ts apps/api/src/routes/tickets/deviceLink.ts apps/api/src/routes/tickets/deviceLink.test.ts apps/api/src/routes/tickets/index.ts apps/api/src/routes/tickets/tickets.ts packages/shared/src/validators/tickets.ts apps/api/src/__tests__/parkedFanout.contract.test.ts apps/api/src/__tests__/integration/ticketLinkProvenance.integration.test.ts
git commit -m "feat(tickets): technician confirm-device action"
```

---

### Task 8: Confirm device on the ticket (web)

**Files:**
- Create: `apps/web/src/components/tickets/TicketDeviceLinkTrust.tsx`
- Create: `apps/web/src/components/tickets/TicketDeviceLinkTrust.test.tsx`
- Modify: `apps/web/src/components/tickets/ticketConfig.ts:83-103` (`TicketDetail`)
- Modify: `apps/web/src/components/tickets/TicketEndpointPanel.tsx:37-80` (render it under the device header when `deviceId` is set)
- Modify: `apps/web/src/components/tickets/TicketSituationColumn.tsx:65-77` and `apps/web/src/components/tickets/TicketWorkbench.tsx` (pass `onConfirmDevice` through `mutate`, lines 384-404)
- Modify: `apps/web/src/locales/{en,de-DE,es-419,fr-CA,fr-FR,it-IT,pt-BR,tr-TR}/tickets.json` (`ticketFocus.endpoint.link.*`)

**Interfaces:**
- `TicketDetail` gains `deviceLinkSource?: DeviceLinkSource | null`, `deviceLinkConfirmedBy?: string | null`, `deviceLinkConfirmedAt?: string | null`, `deviceLinkConfirmedByName?: string | null` and `requesterVerification?: RequesterVerification | null`. All are optional, so older payloads and fixtures still compile.
- `TicketDeviceLinkTrust({ ticket, readOnly, onConfirm }: { ticket: Pick<TicketDetail, 'deviceId' | 'deviceLinkSource' | 'deviceLinkConfirmedBy' | 'deviceLinkConfirmedAt' | 'deviceLinkConfirmedByName'>; readOnly: boolean; onConfirm: (deviceId: string) => void })`. What it shows:
  - A `technician` source or a confirmation: "Confirmed by {{name}}" with a relative time (`formatTimeAgo`).
  - An `alert` source: "From the alert".
  - Anything else: the unconfirmed line for its source, plus a **Confirm device** button. The button is shown when `!readOnly && can('tickets', 'write')` and calls `onConfirm(ticket.deviceId)`.
  - `data-testid`s: `ticket-device-link-trust`, `ticket-device-link-confirm`.
- The workbench wires `onConfirmDevice = (deviceId) => mutate('/device/confirm', { deviceId }, t('…link.confirmedToast'), t('…link.confirmFailed'))`. `runAction` shows the 409 `TICKET_DEVICE_CHANGED` message through `friendly` → `t('…link.changed')`.
- Locale keys under `ticketFocus.endpoint.link`, with English copy. Every locale gets a translation, not the English.

| Key | en |
|---|---|
| `confirmedBy` | `Confirmed by {{name}} {{ago}}` |
| `fromAlert` | `From the alert` |
| `unconfirmedAi` | `Chosen by AI. Not confirmed.` |
| `unconfirmedApi` | `Set by an integration. Not confirmed.` |
| `unconfirmedOther` | `Not confirmed.` |
| `confirm` | `Confirm device` |
| `confirmedToast` | `Device confirmed` |
| `confirmFailed` | `The device could not be confirmed.` |
| `changed` | `The device changed. Check it again before confirming.` |

`unconfirmedOther` covers `import`, `merge`, `unknown`, `requester_assignment` and a NULL source. Use one key per state, with no `t(cond ? a : b)`: `keyUsage.test.ts` fails on a ternary inside `t()`.

- [ ] **Step 1: Write the failing test**

```tsx
it('an AI-chosen device shows the unconfirmed line and a confirm button that posts the device id', async () => {
  const onConfirm = vi.fn();
  render(<TicketDeviceLinkTrust ticket={{ deviceId: D, deviceLinkSource: 'ai', deviceLinkConfirmedBy: null, deviceLinkConfirmedAt: null, deviceLinkConfirmedByName: null }} readOnly={false} onConfirm={onConfirm} />);
  expect(screen.getByTestId('ticket-device-link-trust')).toHaveTextContent('Chosen by AI. Not confirmed.');
  await userEvent.click(screen.getByTestId('ticket-device-link-confirm'));
  expect(onConfirm).toHaveBeenCalledWith(D);
});
it('a confirmed link names the technician and has no button', ...);
it('an alert link shows From the alert and has no button', ...);
it('a legacy row (no source) is unconfirmed', ...);
it('read-only (merged) or no tickets:write shows no button', ...);
```

Mock `usePermissions` the way `TicketEndpointPanel.test.tsx` does.

- [ ] **Step 2: Run, expect FAIL.** Run: `cd apps/web && npx vitest run src/components/tickets/TicketDeviceLinkTrust.test.tsx`
- [ ] **Step 3: Implement,** then add the keys to all 8 locale files.
- [ ] **Step 4: Run, expect PASS,** plus `cd apps/web && npx vitest run src/components/tickets/TicketEndpointPanel.test.tsx src/components/tickets/TicketWorkbench.test.tsx src/lib/__tests__/no-silent-mutations.test.ts src/lib/i18n/keyUsage.test.ts src/locales`.
- [ ] **Step 5: Commit**

```bash
git add apps/web/src/components/tickets apps/web/src/locales
git commit -m "feat(web): show how a ticket's device was chosen and let a technician confirm it"
```

---

### Task 9: `ticketWorkRuns` trigger field (org row only)

**Files:**
- Modify: `packages/shared/src/types/aiAgents.ts:579` (beside `ticketAutonomousWrites`)
- Modify: `packages/shared/src/validators/aiAgents.ts:202,216-221`
- Modify: `apps/api/src/services/aiAgents/effectivePolicy.ts:194,286`
- Test: `apps/api/src/services/aiAgents/effectivePolicy.test.ts`, `packages/shared/src/validators/aiAgents.test.ts`

**Interfaces:**
- `AiAgentTriggers.ticketWorkRuns?: boolean`. Its docstring says: the W03/W04 stage gate for ticket work runs, a binary safety gate read from the org row only, never from the partner baseline, with the same rule as `ticketAutonomousWrites`.
- The validator adds `ticketWorkRuns: z.boolean()` to `triggersFields`, with default `false` in `aiAgentTriggersSchema`'s transform.
- The merge, `!org` branch: `ticketWorkRuns: undefined`. General branch: `ticketWorkRuns: org.triggers.ticketWorkRuns === true ? true : undefined`.
- There is no web UI in this wave. W04 adds the setting to the agent page. The policy snapshot version is not bumped, for the reason given on `ticketAutonomousWrites` (`types/aiAgents.ts:572-577`).

- [ ] **Step 1: Write the failing tests**

```ts
it('ticketWorkRuns is read from the org row only', () => {
  const on = policy({ triggers: { ...base.triggers, ticketWorkRuns: true } });
  expect(mergeAgentPolicies(on, null).effective.triggers.ticketWorkRuns).toBeUndefined();
  expect(mergeAgentPolicies(on, policy({})).effective.triggers.ticketWorkRuns).toBeUndefined();
  expect(mergeAgentPolicies(policy({}), on).effective.triggers.ticketWorkRuns).toBe(true);
  expect(aiAgentTriggersSchema.parse({}).ticketWorkRuns).toBe(false);
});
```

Use the file's existing `policy(...)` and `base` builders (the `ticketAutonomousWrites` cases show their shape).

- [ ] **Step 2: Run, expect FAIL.** Run: `cd apps/api && npx vitest run src/services/aiAgents/effectivePolicy.test.ts src/services/aiAgents/effectivePolicy.ceiling.contract.test.ts`, then `cd packages/shared && npx vitest run src/validators/aiAgents.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.** Also run `cd apps/web && npx vitest run src/components/settings/aiAgents/agentDraft.test.ts src/components/settings/AiAgentsPage.test.tsx`. These build trigger objects by key, so update any exhaustive key list there.
- [ ] **Step 5: Commit**

```bash
git add packages/shared/src/types/aiAgents.ts packages/shared/src/validators/aiAgents.ts packages/shared/src/validators/aiAgents.test.ts apps/api/src/services/aiAgents/effectivePolicy.ts apps/api/src/services/aiAgents/effectivePolicy.test.ts apps/web/src/components/settings
git commit -m "feat(ai-agents): org-row-only ticketWorkRuns stage gate"
```

---

### Task 10: The pure admission decision and `isVerifiedRequester`

**Files:**
- Create: `apps/api/src/services/aiAgents/ticketWorkAdmission.ts`
- Create: `apps/api/src/services/aiAgents/ticketWorkAdmission.test.ts`

**Interfaces:**
- Produces, beside W00 C6's types:
  ```ts
  export const MAX_TICKET_WORK_RUNS_PER_TICKET = 3;
  export const TICKET_WORK_PROFILE = 'ticket_work' as const;
  /** Refusal precedence; the first failing check wins. */
  export const TICKET_WORK_REFUSAL_ORDER: readonly TicketWorkRefusal[] = [
    'ticket_closed', 'agent_off', 'stage_disabled', 'no_device', 'device_out_of_scope', 'device_decommissioned',
    'device_link_untrusted', 'no_ground', 'run_active', 'ticket_run_ceiling',
  ];
  export interface TicketWorkFacts {
    agent: { enabled: boolean; mode: AiAgentMode; ticketWorkRuns: boolean; scope: Pick<AiAgentTriggers, 'siteIds' | 'deviceTags' | 'deviceGroupIds'> } | null;
    ticket: { orgId: string; status: string; source: string; deviceId: string | null; deviceLinkSource: string | null; deviceLinkConfirmedBy: string | null; requesterVerification: string | null };
    /** The candidate device (ticketWorkCandidateDeviceId), or null when it is missing. */
    device: { id: string; orgId: string; siteId: string | null; status: string; isEphemeral: boolean; tags: string[]; groupIds: string[] } | null;
    /** attestedBy was given and is an active staff user of the ticket's partner. */
    attestorValid: boolean;
    /** Ground 3's source: devices assigned to the requester, and whether that record can be trusted. */
    requesterAssignment: { trusted: boolean; deviceIds: string[] };
    /** ticket_work runs for this ticket, excluding input.runId. */
    runs: { active: number; total: number };
  }
  export type TicketWorkAdmission =
    | { admit: true; ground: TicketWorkGround; deviceId: string }
    | { admit: false; reason: TicketWorkRefusal };
  export function isVerifiedRequester(ticket: { requesterVerification: string | null }): boolean; // W00 C6
  export function ticketWorkCandidateDeviceId(f: Pick<TicketWorkFacts, 'ticket' | 'requesterAssignment'>): string | null;
  export function decideTicketWorkAdmission(f: TicketWorkFacts): TicketWorkAdmission;
  ```
- `ticketWorkCandidateDeviceId` returns `ticket.deviceId` when it is set. Otherwise it returns the single assigned device, if the requester is verified, the assignment is trusted and there is exactly one distinct device. Otherwise it returns null.
- `decideTicketWorkAdmission` runs the checks in `TICKET_WORK_REFUSAL_ORDER`:
  0. `ticket_closed`: `ticket.status === 'resolved' || ticket.status === 'closed'` (W00 C6). A ticket that left the loop admits nothing, whatever else holds.
  1. `agent_off`: `agent === null || !agent.enabled || agent.mode === 'off'`.
  2. `stage_disabled`: `!agent.ticketWorkRuns`.
  3. `no_device`: the candidate is null.
  4. `device_out_of_scope`: the device is missing, `device.id !== candidate`, `device.orgId !== ticket.orgId`, `device.isEphemeral`, or it fails the agent's scope. Scope is judged exactly as `evaluateAgentTriggerFilters` (`runService.ts:755-768`): an absent list means unrestricted, and a present list means only those values. `siteIds` needs `device.siteId` in the list, `deviceTags` needs a shared tag, and `deviceGroupIds` needs a shared group, with an empty list denying.
  5. `device_decommissioned`: `device.status === 'decommissioned'`, checked only after every scope check passed.
  6. Grounds, first match wins:
     - `alert`: `ticket.source === 'alert' && ticket.deviceLinkSource === 'alert' && ticket.deviceId === candidate`.
     - `technician_attestation`: `ticket.deviceId === candidate && (deviceLinkSource === 'technician' || deviceLinkConfirmedBy !== null || attestorValid)`.
     - `requester_single_device`: `isVerifiedRequester(ticket) && requesterAssignment.trusted && distinct(deviceIds).length === 1 && deviceIds[0] === candidate`.
     - No ground matched: `device_link_untrusted` when `!isTrustedDeviceLink(ticket)`, else `no_ground`. `no_ground` is reachable only when the link is trusted by C5 but no ground applies, which is a `device_link_source = 'alert'` on a non-alert ticket.
  7. `run_active`: `runs.active > 0`. Active is `queued` or `running` only (W00 C6): a run never leaves `awaiting_approval`, so counting it would block the ticket for good. This is an advisory pre-check; W04's in-lock check in `createAndEnqueueAgentRun` is the binding one.
  8. `ticket_run_ceiling`: `runs.total >= MAX_TICKET_WORK_RUNS_PER_TICKET`.

  Builder's call on the order: policy, then device, then ground, then capacity. A technician is told about the device before being told to confirm it, because confirming a decommissioned device would not help.

- [ ] **Step 1: Write the failing tests** (table-driven; every ground and every refusal has a case)

```ts
const ORG = 'org-1', D = 'dev-1', D2 = 'dev-2', U = 'user-1';
const admitFacts = (): TicketWorkFacts => ({
  agent: { enabled: true, mode: 'shadow', ticketWorkRuns: true, scope: {} },
  ticket: { orgId: ORG, status: 'open', source: 'manual', deviceId: D, deviceLinkSource: 'technician', deviceLinkConfirmedBy: U, requesterVerification: 'none' },
  device: { id: D, orgId: ORG, siteId: 's-1', status: 'online', isEphemeral: false, tags: ['lab'], groupIds: ['g-1'] },
  attestorValid: false,
  requesterAssignment: { trusted: false, deviceIds: [] },
  runs: { active: 0, total: 0 },
});
const decide = (patch: (f: TicketWorkFacts) => void) => { const f = admitFacts(); patch(f); return decideTicketWorkAdmission(f); };

describe('grounds', () => {
  it('alert: an alert ticket whose device came from the alert', () => {
    expect(decide((f) => { f.ticket.source = 'alert'; f.ticket.deviceLinkSource = 'alert'; f.ticket.deviceLinkConfirmedBy = null; }))
      .toEqual({ admit: true, ground: 'alert', deviceId: D });
  });
  it.each([
    ['source technician', (f: TicketWorkFacts) => { f.ticket.deviceLinkConfirmedBy = null; }],
    ['an AI link a technician confirmed', (f: TicketWorkFacts) => { f.ticket.deviceLinkSource = 'ai'; }],
    ['an AI link attested now (diagnose button)', (f: TicketWorkFacts) => { f.ticket.deviceLinkSource = 'ai'; f.ticket.deviceLinkConfirmedBy = null; f.attestorValid = true; }],
  ])('technician_attestation: %s', (_n, p) => {
    expect(decide(p)).toEqual({ admit: true, ground: 'technician_attestation', deviceId: D });
  });
  it.each(['matched_contact', 'portal_user'])('requester_single_device: %s requester, no device on the ticket, one trusted assignment', (rv) => {
    expect(decide((f) => { f.ticket.deviceId = null; f.ticket.deviceLinkSource = null; f.ticket.deviceLinkConfirmedBy = null;
      f.ticket.requesterVerification = rv; f.requesterAssignment = { trusted: true, deviceIds: [D, D] }; }))
      .toEqual({ admit: true, ground: 'requester_single_device', deviceId: D });
  });
  it('requester_single_device also admits an untrusted AI link that names the assigned device', () => {
    expect(decide((f) => { f.ticket.deviceLinkSource = 'ai'; f.ticket.deviceLinkConfirmedBy = null;
      f.ticket.requesterVerification = 'portal_user'; f.requesterAssignment = { trusted: true, deviceIds: [D] }; }))
      .toEqual({ admit: true, ground: 'requester_single_device', deviceId: D });
  });
  it('the same assignment is not a ground while its source is untrusted (W00 C6)', () => {
    expect(decide((f) => { f.ticket.deviceId = null; f.ticket.deviceLinkSource = null; f.ticket.deviceLinkConfirmedBy = null;
      f.ticket.requesterVerification = 'portal_user'; f.requesterAssignment = { trusted: false, deviceIds: [D] }; }))
      .toEqual({ admit: false, reason: 'no_device' });
  });
});

describe('refusals', () => {
  it.each<[TicketWorkRefusal, (f: TicketWorkFacts) => void]>([
    ['ticket_closed', (f) => { f.ticket.status = 'resolved'; }],
    ['ticket_closed', (f) => { f.ticket.status = 'closed'; f.agent = null; }],
    ['agent_off', (f) => { f.agent = null; }],
    ['agent_off', (f) => { f.agent!.mode = 'off'; }],
    ['agent_off', (f) => { f.agent!.enabled = false; }],
    ['stage_disabled', (f) => { f.agent!.ticketWorkRuns = false; }],
    ['no_device', (f) => { f.ticket.deviceId = null; f.ticket.deviceLinkSource = null; f.ticket.deviceLinkConfirmedBy = null; }],
    ['no_device', (f) => { f.ticket.deviceId = null; f.ticket.deviceLinkSource = null; f.ticket.deviceLinkConfirmedBy = null;
      f.ticket.requesterVerification = 'matched_contact'; f.requesterAssignment = { trusted: true, deviceIds: [D, D2] }; }],
    ['no_device', (f) => { f.ticket.deviceId = null; f.ticket.deviceLinkSource = null; f.ticket.deviceLinkConfirmedBy = null;
      f.ticket.requesterVerification = 'created_contact'; f.requesterAssignment = { trusted: true, deviceIds: [D] }; }],
    ['device_out_of_scope', (f) => { f.device = null; }],
    ['device_out_of_scope', (f) => { f.device!.orgId = 'org-2'; }],
    ['device_out_of_scope', (f) => { f.device!.isEphemeral = true; }],
    ['device_out_of_scope', (f) => { f.agent!.scope = { siteIds: ['s-9'] }; }],
    ['device_out_of_scope', (f) => { f.agent!.scope = { deviceTags: ['prod'] }; }],
    ['device_out_of_scope', (f) => { f.agent!.scope = { deviceGroupIds: [] }; }],
    ['device_decommissioned', (f) => { f.device!.status = 'decommissioned'; }],
    ['device_link_untrusted', (f) => { f.ticket.deviceLinkSource = 'ai'; f.ticket.deviceLinkConfirmedBy = null; }],
    ['device_link_untrusted', (f) => { f.ticket.deviceLinkSource = null; f.ticket.deviceLinkConfirmedBy = null; }],
    ['device_link_untrusted', (f) => { f.ticket.source = 'email'; f.ticket.deviceLinkSource = 'unknown'; f.ticket.deviceLinkConfirmedBy = null; f.ticket.requesterVerification = 'created_contact'; }],
    ['no_ground', (f) => { f.ticket.deviceLinkSource = 'alert'; f.ticket.deviceLinkConfirmedBy = null; }],     // source 'manual'
    ['run_active', (f) => { f.runs = { active: 1, total: 1 }; }],
    ['ticket_run_ceiling', (f) => { f.runs = { active: 0, total: 3 }; }],
  ])('%s', (reason, p) => { expect(decide(p)).toEqual({ admit: false, reason }); });

  it('scope lists are absent = unrestricted, present = only these', () => {
    expect(decide((f) => { f.agent!.scope = { siteIds: ['s-1'], deviceTags: ['lab'], deviceGroupIds: ['g-1'] }; }).admit).toBe(true);
  });
  it('two runs is under the ceiling', () => { expect(decide((f) => { f.runs = { active: 0, total: 2 }; }).admit).toBe(true); });
  it('the order lists each of the ten refusals once, ticket_closed first', () => {
    expect(new Set(TICKET_WORK_REFUSAL_ORDER).size).toBe(10);
    expect(TICKET_WORK_REFUSAL_ORDER[0]).toBe('ticket_closed');
  });
  it('a decommissioned device outside the agent scope reports out of scope', () => {
    expect(decide((f) => { f.device!.status = 'decommissioned'; f.agent!.scope = { siteIds: ['s-9'] }; })).toEqual({ admit: false, reason: 'device_out_of_scope' });
  });
});

describe('precedence', () => {
  it('the earliest failing check wins', () => {
    const all = (f: TicketWorkFacts) => { f.ticket.deviceLinkSource = 'ai'; f.ticket.deviceLinkConfirmedBy = null; f.device!.status = 'decommissioned'; f.runs = { active: 1, total: 5 }; };
    expect(decide((f) => { all(f); f.agent!.ticketWorkRuns = false; })).toEqual({ admit: false, reason: 'stage_disabled' });
    expect(decide(all)).toEqual({ admit: false, reason: 'device_decommissioned' });
    expect(decide((f) => { all(f); f.device!.status = 'online'; })).toEqual({ admit: false, reason: 'device_link_untrusted' });
    expect(decide((f) => { f.runs = { active: 1, total: 5 }; })).toEqual({ admit: false, reason: 'run_active' });
  });
});

describe('isVerifiedRequester', () => {
  it.each([['matched_contact', true], ['portal_user', true], ['created_contact', false], ['staff_selected', false], ['none', false], [null, false]] as const)
    ('%s → %s', (v, out) => { expect(isVerifiedRequester({ requesterVerification: v })).toBe(out); });
});
```

- [ ] **Step 2: Run, expect FAIL.** Run: `cd apps/api && npx vitest run src/services/aiAgents/ticketWorkAdmission.test.ts`
- [ ] **Step 3: Implement** the pure part only. Task 11 adds the loader to this file. Add a compile-time exhaustiveness check that `TICKET_WORK_REFUSAL_ORDER` and `TicketWorkRefusal` agree (`satisfies` plus a mapped-type assertion).
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit**

```bash
git add apps/api/src/services/aiAgents/ticketWorkAdmission.ts apps/api/src/services/aiAgents/ticketWorkAdmission.test.ts
git commit -m "feat(ai-agents): pure ticket work-run admission decision with fixed refusal precedence"
```

---

### Task 11: The admission loader and the ground-3 assignment read

**Files:**
- Modify: `apps/api/src/services/aiAgents/ticketWorkAdmission.ts`, `apps/api/src/services/aiAgents/ticketWorkAdmission.test.ts` (count-query cases)
- Modify: `apps/api/src/__tests__/parkedFanout.contract.test.ts:224` (EXEMPT)
- Create: `apps/api/src/__tests__/integration/ticketWorkAdmission.integration.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export function resolveTicketWorkAdmission(input: { orgId: string; ticketId: string; attestedBy?: string; runId?: string }): Promise<TicketWorkAdmission>;
  /** Distinct devices with an active checkout to any login of the ticket's requester, in the ticket's org. */
  export function loadRequesterCheckoutDeviceIds(orgId: string, requester: { requesterContactId: string | null; submittedBy: string | null }): Promise<string[]>;
  /** False until a staff-recorded assignment source exists (W00 C6). Ground 3 stays closed while false. */
  export const REQUESTER_CHECKOUT_IS_STAFF_RECORDED = false;
  ```
- Context: every read runs in system scope with an explicit `org_id` predicate on every table. If system scope is already held (W04's worker), it runs in place. Otherwise it runs as `runOutsideDbContext(() => withSystemDbAccessContext(...))`, the same skip `resolveEffectiveAgentSystem` uses (`effectivePolicy.ts:464-482`). It wraps no read in a `catch`. A read failure propagates to the caller, so an admission can never fail open.
- Loader steps:
  1. Load the ticket (including `status`) by `id` and `org_id`, with `deleted_at IS NULL`. If none is found, throw `TicketServiceError('Ticket not found', 404)`. A merged tombstone has no device, so it is refused with `no_device`. A `resolved` or `closed` ticket is refused with `ticket_closed`.
  2. `resolveEffectiveAgentSystem(orgId, 'helpdesk')`. Null gives `agent: null`. Otherwise `{ enabled, mode, ticketWorkRuns: effective.triggers.ticketWorkRuns === true, scope: { siteIds, deviceTags, deviceGroupIds } }`, with the three lists copied as-is (`undefined` preserved).
  3. Requester assignment: `{ trusted: REQUESTER_CHECKOUT_IS_STAFF_RECORDED, deviceIds: isVerifiedRequester(ticket) ? await loadRequesterCheckoutDeviceIds(...) : [] }`. The chain: the requester's logins are `tickets.submitted_by` plus every `portal_users.id` with `contact_id = tickets.requester_contact_id AND org_id = orgId`. `portal_users.contact_id` is not unique (`2026-08-19-contacts.sql:242`), so take them all. Then take `asset_checkouts` rows with `org_id = orgId AND checked_in_at IS NULL AND checked_out_to IN (logins)`, joined to `devices` on `devices.id = asset_checkouts.device_id AND devices.org_id = orgId`, and return the distinct `device_id`s.
  4. `candidate = ticketWorkCandidateDeviceId(...)`. When there is a candidate, read its `devices` row (`id`, `org_id`, `site_id`, `status`, `is_ephemeral`, `tags`) with `org_id = orgId`. A device in another org comes back missing, which the pure function refuses as `device_out_of_scope`, just as it refuses an org mismatch. Then read its `device_group_memberships.group_id`s, pinned to `org_id = orgId`.
  5. `attestorValid`: when `attestedBy` is given, a `users` row with `id = attestedBy`, `status = 'active'` (`user_status` enum, `schema/users.ts:15`), `partner_id = ticket.partner_id`, and `org_id IS NULL OR org_id = ticket.org_id`. The last term rejects an org-scoped user of another org. A machine actor never reaches here, because W04's diagnose route authorizes the session and passes the session user. W04 must also persist the attestation through `confirmTicketDevice`, so that the re-checks, which pass no `attestedBy`, still admit.
  6. Runs: count `ai_agent_runs` with `org_id = orgId AND ticket_id = ticketId AND id IS DISTINCT FROM runId`, filtered by ``sql`${aiAgentRuns.profile} = ${TICKET_WORK_PROFILE}` ``. The SQL form is needed because `'ticket_work'` joins `AI_AGENT_RUN_PROFILES` only in W04. W04 switches it to a typed `eq`. `active` counts statuses `queued` and `running` only (W00 C6; `awaiting_approval` is settled, because nothing moves a run out of it). `total` counts all statuses, the same way the triage ceiling counts (`ticketHelpdeskSubscriber.ts:306-316`).
  7. `return decideTicketWorkAdmission(facts)`.
- `runId` is for the re-checks before a card executes and before write-back. It excludes that run from both counts. The caller must also check that the returned `deviceId` equals the device frozen on the run. W04 owns that comparison.
- parkedFanout EXEMPT: `'services/aiAgents/ticketWorkAdmission.ts': 'reads the one device a ticket names (or its requester's single checkout) and compares its org with the ticket org, refusing any other; a parked device sits in the holding org and cannot match; selects no targets'`.

- [ ] **Step 1: Write the failing integration tests**

The fixture has a partner baseline helpdesk agent and an org row with `triggers.ticketWorkRuns: true`, inserted under system context the way `aiAgentTicketTriage.integration.test.ts` seeds agents. Set `process.env.BREEZE_AI_AGENTS_ENABLED = 'true'` in `beforeAll`, as that file does at line 83. Without it, `resolveEffectiveAgentInner` forces `enabled: false` and every case refuses with `agent_off`. It also has a site, two devices, a portal user linked to a contact, and a checkout.

```ts
it('a technician-set device admits with technician_attestation', ...);
it('an AI-linked device is device_link_untrusted; after confirmTicketDevice it admits', ...);          // spec §8 contract 1
it('an alert ticket admits with ground alert', ...);
it('an email ticket from an unknown sender (triage org, requester none) never admits', ...);           // spec §8 contract 2
it('the partner baseline alone cannot turn the stage on', ...);                                        // org row without ticketWorkRuns → stage_disabled
it('agent mode off → agent_off; no helpdesk agent at all → agent_off', ...);
it('a device in another org named by a raw write → device_out_of_scope', ...);
it('a decommissioned device → device_decommissioned', ...);
it('a site-restricted agent and a device outside it → device_out_of_scope', ...);
it('a verified requester with one active checkout and no device: the chain finds it, and ground 3 still refuses (no_device)', ...);
//   expect(await loadRequesterCheckoutDeviceIds(org, { requesterContactId: C, submittedBy: null })).toEqual([D]);
//   expect(await resolveTicketWorkAdmission(...)).toEqual({ admit: false, reason: 'no_device' });
it('the chain covers every login of the contact and ignores checked-in rows and other orgs', ...);
it('runs of other profiles (triage) on the same ticket count toward neither run_active nor the ceiling', ...);
it('attestedBy of a suspended user or another partner does not attest', ...);
it('called from an org-scoped request context it reads under system scope and returns the same answer', ...);
it('an unknown ticket id or a ticket of another org throws 404', ...);
it('a resolved or closed ticket → ticket_closed', ...);
```

`ai_agent_runs_profile_chk` (`2026-09-25-ai-agents-ticket-triage.sql:265`) rejects `'ticket_work'` until W04 widens it, so no row with that profile can be inserted in this wave. Pin the two run-count terms in the unit file instead. Export the count query builder as `ticketWorkRunCountQuery(orgId, ticketId, runId?)`, compile it with `new PgDialect().sqlToQuery(...)`, and assert three things: the params contain `'ticket_work'`, the ticket id and the org id; the `runId` exclusion is present only when given; and the active branch lists exactly `queued` and `running`. W04 adds the row-backed `run_active` and `ticket_run_ceiling` cases once the profile exists.

- [ ] **Step 2: Run, expect FAIL.** Run: `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/ticketWorkAdmission.integration.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.** Then flip `REQUESTER_CHECKOUT_IS_STAFF_RECORDED` to `true` locally, confirm the ground-3 case admits with `requester_single_device`, and restore it. This proves the chain is wired and the refusal is caused by the flag. Run `cd apps/api && npx vitest run src/__tests__/parkedFanout.contract.test.ts src/__tests__/dbTransactionPromiseAll.contract.test.ts src/__tests__/caughtQuerySavepoint.contract.test.ts` and `pnpm -F @breeze/api test:integration-suite-coverage`.
- [ ] **Step 5: Commit**

```bash
git add apps/api/src/services/aiAgents/ticketWorkAdmission.ts apps/api/src/__tests__/parkedFanout.contract.test.ts apps/api/src/__tests__/integration/ticketWorkAdmission.integration.test.ts
git commit -m "feat(ai-agents): resolveTicketWorkAdmission loader with requester checkout chain (ground 3 held closed)"
```

---

### Task 12: Writer contract for trusted values

**Files:**
- Create: `apps/api/src/__tests__/ticketLinkTrustWriters.contract.test.ts`

This contract catches a new path that mints trust. It reads every non-test `.ts` file under `apps/api/src` and `ee/` with comments stripped, using the `parkedFanout.contract.test.ts` walker. It excludes the definition file `services/ticketLinkProvenance.ts`, `packages/shared` and the migrations. Each pattern may match only in its listed files, and each listed file must contain a match, so a stale entry fails:

| Pattern | Allowed in |
|---|---|
| `/deviceLinkSource\s*:\s*'technician'/` | nowhere: `technician` reaches a writer only through `staffRouteDeviceLinkSource` |
| `/deviceLinkSource\s*:\s*'alert'/` | `services/ticketService.ts` (`createTicketFromAlert`) |
| `/deviceLinkStampFor\(\s*'(technician\|alert)'/` | nowhere |
| `/device_link_source\s*(=\|IN)\s*\(?\s*'(technician\|alert)'/` (raw SQL in TS) | nowhere |
| `/\bstaffRouteDeviceLinkSource\(/` | `routes/tickets/tickets.ts` |
| `/requesterVerification\s*:\s*'(matched_contact\|portal_user)'/` | `routes/portal/tickets.ts` |
| `/return\s+'matched_contact'/` | `services/inboundEmail/requesterVerification.ts` |
| `/\.set\(\s*\{[^}]*\bdeviceLinkConfirmedBy\s*:\|SET\s+device_link_confirmed_by\s*=\s*(?!NULL\b)/is` (a write of a non-null confirmation, through Drizzle `.set` or raw SQL; the schema column and the `TicketWorkFacts` type are not writes and do not match) | `services/ticketDeviceConfirm.ts` (W00 C5: the one confirm writer). Staff device sets reach the column only by spreading `deviceLinkStampFor(...)`, defined in the excluded `services/ticketLinkProvenance.ts`. Step 1's red check adds a stray `.set({ deviceLinkConfirmedBy: userId })` to `routes/ai.ts` as well |
| `/\.(set\|values)\(\s*\{[^}]*\brequesterConfirmedBy\s*:\|SET\s+requester_confirmed_by\s*=\s*(?!NULL\b)/is` (a write of a non-null contact confirmation; the schema column does not match) | `services/contacts/requesterConfirm.ts` (W00 C5: the one confirmation writer, Task 6b) |

A bare `'portal_user'` is not checked, because it is also a `TicketActor` kind.

- [ ] **Step 1: Write the test,** then add a stray `deviceLinkSource: 'technician'` to `routes/ai.ts` and confirm it goes red. Do the same with a stray `.set({ deviceLinkConfirmedBy: userId })`. Revert both stray lines.
- [ ] **Step 2: Run, expect PASS.** Run: `cd apps/api && npx vitest run src/__tests__/ticketLinkTrustWriters.contract.test.ts`
- [ ] **Step 3: Commit**

```bash
git add apps/api/src/__tests__/ticketLinkTrustWriters.contract.test.ts
git commit -m "test(tickets): contract pinning which files may write a trusted device link or a verified requester"
```

---

### Task 13: Wave verification

**Files:** none changed.

- [ ] **Step 1: Unit suites**

```bash
cd packages/shared && npx vitest run src/types/ticketLinkProvenance.test.ts src/types/contactOrigin.test.ts src/validators/tickets.test.ts src/validators/aiAgents.test.ts
cd apps/api && npx vitest run src/services/ticketLinkProvenance.test.ts src/services/aiAgents/ticketWorkAdmission.test.ts src/services/aiAgents/effectivePolicy.test.ts src/services/inboundEmail src/services/officeAddin src/services/contacts src/routes/orgContacts.test.ts src/__tests__/contactCreatedViaWriters.contract.test.ts src/routes/tickets/deviceLink.test.ts src/routes/tickets/tickets.test.ts src/routes/partnerApi/ticketWrites.test.ts src/routes/portal/tickets.test.ts src/routes/ai.ticket.test.ts src/services/aiToolsTicketing.test.ts src/services/ticketImport/importWriter.test.ts
cd apps/web && npx vitest run src/components/tickets src/components/settings/aiAgents src/components/settings/ContactsCard src/lib/__tests__/no-silent-mutations.test.ts src/locales
```

- [ ] **Step 2: Contract suites**

```bash
cd apps/api && npx vitest run src/__tests__/parkedFanout.contract.test.ts src/__tests__/ticketLinkTrustWriters.contract.test.ts src/__tests__/writeRoutePermissionGate.contract.test.ts src/__tests__/routerAuthGate.contract.test.ts src/__tests__/dbTransactionPromiseAll.contract.test.ts src/__tests__/caughtQuerySavepoint.contract.test.ts src/services/aiTools.userOwnedRelease.contract.test.ts src/services/ticketProvenance.test.ts src/services/aiAgents/effectivePolicy.ceiling.contract.test.ts src/db/autoMigrate.test.ts src/db/migrationRlsScope.test.ts src/db/migrationPartnerExportLocks.test.ts
pnpm -F @breeze/api test:integration-suite-coverage
```

- [ ] **Step 3: Integration (real Postgres as `breeze_app`)**

```bash
pnpm test-stack up
cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/ticketLinkProvenance.integration.test.ts src/__tests__/integration/ticketWorkAdmission.integration.test.ts src/__tests__/integration/inboundEmailContactRequester.integration.test.ts src/__tests__/integration/contactRequesterConfirm.integration.test.ts src/__tests__/integration/ticketMerge.integration.test.ts src/__tests__/integration/ticket-move-org.integration.test.ts src/__tests__/integration/deviceMoveOrgTicketScopeTombstone.integration.test.ts src/__tests__/integration/partnerApiTickets.integration.test.ts src/__tests__/integration/partnerApiTicketsFeed.integration.test.ts src/__tests__/integration/tenant-export-policy.integration.test.ts src/__tests__/integration/tenantExportErasureRoundtrip.integration.test.ts src/__tests__/integration/tenantCascade.integration.test.ts src/__tests__/integration/orgMergeRegistry.integration.test.ts
DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage
pnpm test-stack down
```

`orgMergeRegistry` and `tenantCascade` should not change, because no table was added. Run them anyway: the trigger fires during an org merge's re-point UPDATE, and the merge must still succeed. A merge that re-points `requester_contact_id` demotes a verified requester to `none`, which fails closed and is accepted.

- [ ] **Step 4: Typecheck and lint**

```bash
cd apps/api && NODE_OPTIONS=--max-old-space-size=12288 npx tsc --noEmit -p tsconfig.json; echo "tsc exit $?"
cd apps/web && npx tsc --noEmit; echo "tsc exit $?"
cd packages/shared && npx tsc --noEmit; echo "tsc exit $?"
```

- [ ] **Step 5: Full API unit run.** Run `cd apps/api && npx vitest run`. The full run is needed because `orgMerge.test.ts` and several suites mock `tickets` rows by shape, and they turn red only there.

---

## W00 change requests

1. Resolved in W00 (C6) and spec §4.1 ground 3 and G2: ground 3 is built and held closed by `REQUESTER_CHECKOUT_IS_STAFF_RECORDED = false` until a staff-asserted assignment exists; automatic diagnosis at launch is alert tickets only.
2. Resolved in W00 (C6): the input has `runId?`; a re-check passes it and compares `deviceId` with the run's frozen device.
3. Resolved in W00 (C7): `ticketWorkRuns` and `MAX_TICKET_WORK_RUNS_PER_TICKET` are defined here.
4. Resolved in W00 (C5): items (a) to (d) are recorded there, plus `confirmTicketDevice` as the one confirm writer for later waves.
5. Resolved (no W00 change): W04 Task 9 writes the "why no diagnosis" line from the refusal reason (`diagnosisLineFor`).

Also applied from W00 C6: `ticket_closed` is the first refusal, and `run_active` counts `queued` and `running` only (Tasks 10 and 11).

### Decided by Todd 2026-11-24

6. **A contact auto-created by an earlier email** (W00 "Decided" (b)). Todd chose the stricter reading: an email-created contact is not a verified requester until a staff member confirms it once. Tasks 2b, 2c, 6 and 6b build it. Builder's calls listed in W00: the backfill defaults to `unknown` (unverified), `ai` contacts are unverified, a directory binding is not a confirmation, the portal-login branch is unchanged, and there is no "unconfirm" action in this wave.
