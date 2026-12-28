---
title: Reattach a Reinstalled Machine to Its Existing Device Record
status: proposed
date: 2026-10-12
owner: Lennon Fiuza
area: installer-enrollment
tracking_issue: LanternOps/breeze#8318
related:
  - docs/superpowers/specs/installer-enrollment/2026-08-02-enrollment-idempotency-design.md
  - docs/agents/tenancy-rls.md
---

# Reattach a Reinstalled Machine to Its Existing Device Record

> Wave 0 of #8318. The direction and decisions D1–D4 were approved on #8318 with conditions;
> this spec folds them in. Nothing is implemented until this spec is reviewed.

**Revision 2 (2026-10-16): review changes.** Answers the #8529 review:

- **§6.4 stale callers:** today no agent write re-checks the agent id after authentication
  (F21). Wave 1b adds a fence and agent-id predicates, and the section lists every
  agent-credential write site. Revision 3 narrows both.
- **§6.3 and §3:** a second staged set is refused and cancels the intent. A human requests again.
  §3 now names the holder of a copy of the source's credentials.
- **§4.1 and §4.2:** the stamping race is restated (an insert that waits behind confirm stamps
  the new incarnation), and the null `incarnation_started_at` rule is defined.
- **§10:** at most two active keys per image, and revocation always expires what the key parked.
- **§4.3 and §4.4:** an org-access RESTRICTIVE policy narrows the partner-axis RLS of the intent
  table and the ledger.
- **§4.3, §6.4 and §8:** the source, the target and the intent are checked to be in one partner.
- **§5.1:** `device_hardware.tpm_*` is listed as surviving.
- **§9.3:** a hint-only reattach of a device a deploy key parked needs a full partner admin.
- **§13:** all eleven decisions are confirmed, and decision 10's eligibility rule is folded into
  §10.3 (F22).
- **Also fixed:** `rebind-confirm` is routed through `AGENT_AUTH_SKIP_ACTIONS`, which is the set
  for `/:id/<action>` routes. F13 now says the pool ledger refuses non-system reads as well as
  writes.

**Revision 3 (2026-10-19): the maintainer's answers to the two open questions** (#8529 review,
2026-10-18):

- **§6.4, the 1b stale-caller rules, are narrowed.** The shared advisory lock and the `agent_id`
  re-read that revision 2 put in every agent transaction are dropped, along with confirm's
  exclusive acquisition, the SECURITY DEFINER fence helper and the lock-ordering text that existed
  only for them. What stays:
  - the `agent_id` predicate on own-row `devices` updates, behind one helper on the agent auth
    context, with a contract test that fails when an update site bypasses it;
  - the incarnation check on command claim and result.

  Inserts keyed by `device_id` from a stale request are an accepted residual. The site inventory
  keeps only what 1b changes, and §1, §3, §5.2, §6.5, §11, §14 and F21 follow.
- **§10.3, F22 and §13 decision 10:** eligibility applies `billingStatusContradictsPayment` as a
  veto, not a requirement, as partner activation and the admin unsuspend route do.

## 1. Summary

When a machine is reformatted and the agent reinstalled, it comes back as a **new device**. It
loses its history, groups, policies and tickets, and the old record is left orphaned. #2764
deliberately left "continuity of the existing record" open. This spec closes that gap with a
**human-authorized reattach**: a technician confirms that a newly enrolled install is the machine
behind an existing record, and the new install takes over that record (same `devices.id`, org,
site and history) with fresh credentials.

Four pieces, shippable in this order (§11):

1. **An install incarnation boundary** (§5). Breeze has no notion of an install today: everything
   that executes on a device is keyed by `device_id`, so a new install that takes over a row would
   inherit the old install's queued commands, grants and secret-bearing state. Every reattach
   advances the device's incarnation, and the boundary cancels, revokes or rebinds that state.
2. **A bounded, two-phase rebind** (§6). The new install receives the target identity through a
   server-directed exchange whose staged credential **can only confirm**. Nothing changes until the
   confirm, which revalidates everything atomically and is idempotent across crashes, lost
   responses and expiry.
3. **Hardware hints and the manual reattach action** (§7–§8). The SMBIOS UUID and a normalized
   serial suggest candidates; a human decides, with MFA step-up. A terminal `reattached` exit
   leaves the holding area (D4).
4. Three **independent tracks**, none of which gates the manual reattach:
   - deploy-key enrollment into the partner holding area, with long-lived per-image keys (at
     most two active per image, for rotation) (§10, D2);
   - a partner switch that lets technicians limited to selected orgs triage the holding area into
     their own orgs (§9), a proposed change to #7397;
   - TPM endorsement-key collection, as a possession-proven continuity signal (§12, D3).

### Design constraints (from #8318, #2764, #914, #7397, #6050, #2621)

1. **A human authorizes every reattach.** Hardware identifiers are hints and never authorize
   adoption (#2764). A TPM proof upgrades the evidence the technician sees; it does not replace the
   decision.
2. **Nothing changes until confirm** (#8318). The new install cannot act as the target before the
   confirm, and a crash, lost response or expiry at any point leaves either the old state or the
   new one, never a mix. For the device row and for commands, that rests on two checks wave 1b
   adds (§6.4): the agent-id predicate on own-row `devices` updates and the incarnation check on
   claim and result. Today agent writes check the agent id only at authentication (F21); until 1b
   ships no other install can take over a row, so the gap cannot open. One residual is accepted:
   an insert keyed by `device_id` from a request authenticated just before confirm, at worst a
   stray metric or log row (§6.4).
3. **Preserved history is not executable authority** (#8318). Keeping the id keeps history, groups,
   policies, tickets and schedules as configuration. It must not keep work, grants or secrets
   intended for the previous installation.
4. **Never write an existing row at enrollment** (#2764). Enrollment still only creates rows.
   Reattach is a separate, later, human-authorized step.
5. **A decommissioned record is not adopted silently** (#914). Reattaching to a decommissioned
   target requires an explicit flag, audited and admitted against the partner's device capacity.
6. **The holding area is one-way and hidden** (#7397). A parked device leaves only through an
   explicit, partner-side, step-up-bound exit (who may act is §9); `reattached` is a second such exit beside
   `assigned`.
7. **No partner-wide key mints tenants** (#6050). The deploy key parks devices only; it never
   creates orgs or sites, never reveals candidate records and never carries assignment authority.
8. **Crash safety of credentials** (#2621). The agent never holds only credentials the server has
   not accepted; at every instant at least one credential set on disk authenticates.

## 2. Repo facts this design is built on (F1–F20 and the original citations verified 2026-10-12 against `origin/main` 3c05066d7; F21–F22 and every citation added in revisions 2–3 verified 2026-10-19 against `origin/main` 8f240ddbe)

Paths are under `apps/api/src/` unless they start with `agent/` or `apps/web/`; `migrations/` is `apps/api/migrations/`.

| # | Fact | Evidence |
|---|---|---|
| F1 | The only install identifier is `devices.agent_id` plus the token hashes. Agent auth looks the row up by `agent_id`; `agent_id` is regenerated on every enroll. There is no install epoch or generation, only `token_issued_at` columns. `ownership_epoch` is an org-move epoch (PAM). | `db/schema/devices.ts:18-37,250-253`; `middleware/agentAuth.ts:626-660`; `routes/agents/enrollment.ts:443` |
| F2 | A staged pending token authenticates fully, on REST, the agent WebSocket and helper auth (#2621 crash safety). It is promoted to current by `/rotate-token/confirm` **or implicitly by any heartbeat** that presents it. | `middleware/agentAuth.ts:178-190`; `routes/agentWs.ts:1004`; `middleware/helperAuth.ts:101`; `services/agentTokenPromotion.ts:60-88`; `routes/agents/heartbeatCredentialMaintenance.ts:74-111` |
| F3 | Token-authenticated re-enroll already rewrites an existing row in place: new `agent_id` and hashes, staged rotation cleared, `status='pending'`, `backup*ProtocolVersion` reset to null, old socket closed. It touches no commands, grants or recovery state, and publishes revocation only for the agent hashes, not watchdog/helper. | `routes/agents/enrollment.ts:827-871,863-865,1164-1170,1218-1231` |
| F4 | mTLS certificates carry no device identity (empty CSR). The binding is the serial in `device_mtls_certificates(org_id, device_id, …)` with one active row per device. A new certificate supersedes the old (`pending_revocation` → provider revoke). Binding mode defaults to `off`, and a device without certificate history passes as `legacy_identity`. | `services/cloudflareMtls.ts:143-153`; `db/schema/deviceMtlsCertificates.ts:37-81`; `services/deviceMtlsCertificateIssuance.ts:9-22`; `services/agentCertificateBinding.ts:46-49,92-94` |
| F5 | The WS lease re-check (keyed by `agentId`) re-validates status, suspension, holding-org membership and the socket's token hash, but **does not compare the row's `id`, `org_id` or partner** against the socket's cached context. The cached `AgentDbContext` holds `deviceId`, `orgId` and `partnerId` but no `siteId`. | `routes/agentWs.ts:944-962,987-1043` |
| F6 | `device_commands` has no credential or install column, and no `org_id` on purpose: it is system-scoped, cleared on erasure through `ASSOCIATED_SYSTEM_SCOPED_TABLES`, and carries `submitted_org_id` as provenance only. Pending commands are delivered by heartbeat, REST poll and live WS push for up to 168 h (the `standard` class; others 24 h or 15 min); secrets are decrypted at delivery. Results are accepted for `pending`/`sent` rows matched on `(id, device_id, target_role)`, and three kinds of terminal row are reopened by a late result: server timeouts, completed backup-queue acks and processing failures. | `db/schema/devices.ts:701-745,731-735`; `services/tenantCascade.ts:1058-1086`; `services/commandOfflinePolicy.ts:57-70`; `routes/agents/commands.ts:241,288,490-493`; `services/commandResultAcceptance.ts:54,121-148` |
| F7 | PAM actuations bind to `devices.agent_id = caller`, which shuts out old credentials but accepts whoever holds the row. Cleanup bypasses claim-time cancel checks. The agent's PAM ledger is keyed by actuation id, and each entry carries the deviceId and orgId it was written under. | `services/pamActuationResult.ts:86`; `services/pamReconciliationBinding.ts:75`; `services/commandClaimEligibility.ts:153-164`; `agent/internal/pamlifetime/store.go:44-45,121,352` |
| F8 | Diagnostic access grants (`diagnostic_access_grants`) bind to `device_id` + beneficiary. They expire on their own and are revoked on org move, org merge, a "reported as suspicious" decision or by hand; nothing revokes them on reinstall. | `db/schema/diagnosticAccess.ts:27-67`; `services/diagnosticAccess/deviceMove.ts:20-31`; `services/orgMergeCustomExecutors.ts:660-694`; `routes/approvals.ts:1329` |
| F9 | Recovery tokens, bare-metal recoveries and restore authorizations bind to `device_id`. An attested snapshot with producer-only trust restores without extra approval when `sourceDeviceId === target`; `server_verified` snapshots pass for any target; unattested ones always need authorization. The next backup continues the device's chain (`stampDispatchPinAndIdentity({ deviceId, configId })`). | `db/schema/recoveryTokens.ts:21-43`; `services/backupRestoreGate.ts:134-149`; `jobs/backupWorker.ts:1141,1551` |
| F10 | Rollback directives are signed over deviceId/orgId/version/expiry without an agentId. | `services/rollbackDirectiveSigning.ts:84-103` |
| F11 | Peripheral policy reconciliation skips a device whose stored digest is unchanged. The agent reports a digest only in a policy command's result, never its current state on heartbeat, so a new install behind an unchanged stored digest would never receive the policy (fail-open). | `services/peripheralPolicyState.ts:130-136,385`; `agent/internal/peripheral/types.go:86`; `jobs/peripheralJobs.ts:516` |
| F12 | Parked devices are confined to an allow-list (heartbeat, commands, rotate-token, uninstall-intent), command claims are narrowed to `self_uninstall`, and enqueue is refused. A classification test reads the real route table. The parked heartbeat reads only `agentVersion`, `role` and `watchdogState`, so it records no capabilities. | `middleware/agentAuthParked.ts:33-68`; `services/drainClaimAllowlist.ts:17`; `middleware/agentAuth.ts:1086`; `routes/agents/parkedRouteClassification.test.ts:13-17`; `routes/agents/heartbeatParked.ts:12-16` |
| F13 | Leaving the pool is one-way through `assignParkedDevice` (`via:'pool_assignment'`), with `possessionConfirmed`, step-up and full partner access. The move guard refuses moving any row **into** the pool. The ledger `device_pool_assignment_events` CHECKs `event_type IN ('enrolled','assigned','expired','purged')` plus a per-type shape CHECK, blocks UPDATE by trigger (DELETE stays granted for partner erasure) and refuses non-system reads and writes with a RESTRICTIVE policy. Every holding-area change takes a per-partner advisory lock first, then the device row, then the `partners` row. | `services/unassignedPool/assignParkedDevice.ts:5-19,292`; `migrations/2026-11-08-190100-unassigned-pool-org-guards.sql:81-112`; `migrations/2026-11-08-190200-device-pool-assignment-events.sql:36-50,77-91`; `migrations/2026-11-08-190300-device-pool-assignment-events-system-only.sql:39`; `services/unassignedPool/holdingAreaLock.ts:9-18` |
| F14 | **Deploy keys did not exist yet** (wave D-1 added them, §10 "Decided in wave D-1"). There was no table, hash or mint route. What exists around them: snapshot columns on the ledger, the partner switch `partners.deploy_key_enrollment_enabled`, the platform env flag, the incident route `POST /pre-assignment/deploy-keys/:id/expire-devices`, and fixed limits (a 14-day parked TTL, parked cap 50 per partner, `DEPLOY_KEY_RATE` 10/600 s per key and 25/600 s per partner; wave D-1 added the per-key ceilings: 365 days, 1000 uses, 20 parked). Pool enrollment is dark: `enrollment.ts` passes `{ preAssignment: false }`. | `services/unassignedPool/limits.ts:7-31`; `services/unassignedPool/enrollmentRateBuckets.ts:1-58`; `db/schema/orgs.ts:63`; `config/env.ts:172`; `routes/preAssignment.ts:357`; `routes/agents/enrollment.ts:1207` |
| F15 | Org enrollment keys already allow a 365-day TTL (`MAX_TTL_MINUTES = 525_600`) and up to 100 000 uses (or unlimited, `maxUsage: null`); keys are stored peppered-hashed. | `routes/enrollmentKeys.ts:750,764-777`; `services/enrollmentKeySecurity.ts:51-56` |
| F16 | The agent collects serial, manufacturer and model, but **no system UUID** on any OS; Linux `product_serial`/`sys_vendor` are not run through the placeholder cleaner. | `agent/internal/collectors/hardware.go:15-30,156-199`; `hardware_linux.go:35-41` |
| F17 | `possible_replacement_of_device_id` is set only on the #2764 collision path (hostname + org + site) and cleared by the offline detector. The banner offers "View old device" and "Decommission old device"; no adopt or reattach. | `routes/agents/enrollment.ts:461-488,900`; `jobs/offlineDetector.ts:721-732`; `apps/web/src/components/devices/PossibleReplacementBanner.tsx:170-187` |
| F18 | The #8320 identity assertion is a server-signed (Ed25519 deployment key), nonce-bound statement of `agentId, deviceId, orgId, siteId`, verified by the agent against pinned keys. It never changes the deviceId. | `services/agentIdentityAssertion.ts:28,83-135`; `agent/internal/heartbeat/identity_sync.go:140-176` |
| F19 | There is no TPM code. `services/attestation/*` serves the mobile authenticator only. | `routes/security/compliance.ts:191`; `services/authenticatorAttestation.ts:11-16` |
| F20 | Step-up grants are bound to an operation and, for resource-bound operations, a resource digest. They live in Redis and are consumed by `GETDEL`, outside the DB transaction, so a rollback after the consume does not restore the grant. The actor and session are locked (`lockActorAssurance`, `lockLiveUserSession`) inside the write transaction. | `services/mfaStepUpGrant.ts:567-577`; `services/stepUpActorAssurance.ts:19-32`; `services/unassignedPool/assignParkedDeviceSteps.ts:128`; `services/unassignedPool/incidentActions.ts:30-55` |
| F21 | Agent writes re-check nothing after authentication. Agent auth reads the row by `agent_id` once, in its own system-context read with no lock, before the request's DB work; the WS does the same at its handshake, then re-checks on a 30 s lease. After that, the REST `devices` updates filter on `devices.id` only, some with a status guard; the WS ones filter on `agent_id`. The command claim filters on `device_commands.device_id`, and result acceptance on `(id, device_id, target_role)`. Only the PAM result gate re-checks `devices.agent_id` inside its transaction. Inserts keyed by `device_id` run in the request, in separate or deferred transactions, or in queue workers, with no credential check. §6.4 lists the sites wave 1b changes. | `middleware/agentAuth.ts:627-662`; `routes/agents/heartbeat.ts:847-849,1570-1577`; `routes/agentWs.ts:1050-1109,1369-1379`; `services/commandDispatch.ts:476-486`; `routes/agents/commands.ts:506-531`; `services/pamActuationResult.ts:98-111` |
| F22 | The eligibility columns already exist on `partners`: `trust_state` (enum `probation`, `trusted`, `restricted`; default `trusted`), `deploy_key_enrollment_enabled` (default false), `payment_method_attached_at` and `billing_subscription_status`, a mirror of the Stripe subscription status. Both billing columns are written by the breeze-billing service, which an instance has only when `BREEZE_BILLING_URL` is set. The payment stamp is not trusted on its own: it was once backfilled for subscriptions that never captured. `billingStatusContradictsPayment` returns true only for a mirror in a non-entitled set (`incomplete`, `incomplete_expired`, `canceled`, `unpaid`, `paused`). It is a veto, not a requirement: a NULL or unknown mirror passes. Partner activation and the admin unsuspend route both use it that way. | `db/schema/orgs.ts:11,63,83,97,117`; `services/partnerActivation.ts:23-33,52-68,101-107,119-123,131-141`; `routes/admin/abuse.ts:23,467-471`; `config/validate.ts:1829` |

## 3. Threat model

| Actor | Can | Must not be able to |
|---|---|---|
| Holder of a leaked image deploy key | Park devices in the holding area, up to the key's sub-cap, the partner cap and the rate buckets | Create orgs/sites, see candidate records, assign or reattach, learn anything about existing devices, starve the partner's other keys (§10) |
| Device that forges hints (a known serial is printed on the chassis) | Appear as a candidate for an existing record | Reattach without a human, or receive anything before confirm |
| The old install, still alive | Keep working until confirm | Be displaced: any use of any of its credentials since the intent was requested, or within the quiet period, aborts the reattach (§6.5) |
| A request the old install authenticated just before confirm commits | Finish its request. An insert keyed by `device_id` (a metric, a log row) can still land after the commit: the accepted residual (§6.4) | Update the device row, claim work or deliver a result after the commit (§6.4) |
| Holder of the old install's credentials (copied disk image) | Nothing after confirm | Authenticate as the target after confirm; deliver results for the old install's work |
| Holder of a copy of the **source's** credentials (a cloned image of the new install, a stolen token) | Receive the rebind directive, as the source does. If it stages and confirms before the genuine install stages, the server cannot tell it from the source, as with any bearer credential | Replace a staged set the genuine install already sent, or confirm once the genuine install has staged: a second, different staged set cancels the intent (§6.3), and only a human can request the reattach again, with a new step-up. Cancelling intents this way is a denial of service; it is audited and shown to the technician as a sign the source's credentials were copied |
| A technician acting in haste | Confirm a wrong match | Do so without seeing the evidence level, typing the target's name for hint-only matches and passing step-up |
| Two technicians at once | Request reattaches | Have both succeed, or chain a device into two open intents (§6.5) |
| A partner technician limited to selected orgs | Reattach into an org they manage. Where the partner turned on technician triage (§9): see the holding area and assign or reattach parked devices into their orgs, except a hint-only reattach of a device a deploy key parked (§9.3) | Expire, purge or manage deploy keys; flip either switch; assign or reattach into or out of an org they lack; read intents or reattach records that touch an org they lack (§4.3, §8, §9) |
| A customer-org user | Nothing | Start or confirm a reattach |

What a reattach **asserts**: a partner user with access to the target's org (§8), holding the
device, decided that this install replaces that record. The evidence levels shown are `hint`
(hardware identifiers, self-reported) and `tpm_continuity` (the same endorsement key that the old
install proved possession of, §12). TOFU on the EK proves key continuity, not the same physical
TPM; cloned vTPMs share EKs. The UI says exactly that.

## 4. Data model

### 4.1 `devices` additions

`devices` is an org-cascade table, so every new column has an export classification.

| Column | Purpose | Export |
|---|---|---|
| `install_incarnation integer NOT NULL DEFAULT 1` | The current install's incarnation. Advanced by one at every reattach confirm, never otherwise. | `included` |
| `incarnation_started_at timestamptz` | When the current incarnation took over. Null for incarnation 1, the original install (see the null rule below). The restore check compares against it (§5.4). | `included` |
| `last_reattached_at timestamptz` | The "Reinstalled on" badge. | `included` |
| `rebind_protocol_version integer NOT NULL DEFAULT 0` | The agent's declared rebind capability. Written by enroll, the full heartbeat and the parked heartbeat (§6.2). Not reset at the boundary, since the new install reports it at enroll. | `included` |
| `possible_replacement_reason text`, `possible_replacement_detected_at timestamptz` | Why and when §7.3 flagged the source. | `included` |

Token-authenticated re-enroll (F3) **does not** advance the incarnation: it is the same install
proving its own credentials.

**The null rule.** Every device that was never reattached has `install_incarnation = 1` and a null
`incarnation_started_at`. That is the original install, and it is every device when this ships.

- A CHECK pins it: `(install_incarnation = 1) = (incarnation_started_at IS NULL)`. The first
  confirm moves the device to 2 and sets the timestamp, and nothing ever clears it.
- Incarnations are compared only as integers, never as timestamps. A null command stamp from
  before the trigger counts as 1, because no reattach existed before then (§4.2).
- The one time comparison, the restore check (§5.4), reads a null `incarnation_started_at` as "no
  earlier incarnation". So nothing is ever refused on a device that was never reattached, and its
  behavior is today's.

### 4.2 `device_commands.device_incarnation integer`

- **Stamping:** a `BEFORE INSERT` trigger stamps every new row from `devices.install_incarnation`
  (read `FOR KEY SHARE`). There are a dozen insert sites, and a trigger cannot be forgotten by the
  next one.
  - **It reads past RLS.** The trigger function is `SECURITY DEFINER`, so an inserter that cannot
    see the device row still stamps the right value, and a missing row raises instead of stamping
    null.
- **The race with a confirm.** Confirm runs at READ COMMITTED and holds the target row
  `FOR UPDATE` (§6.4), which conflicts with `FOR KEY SHARE`. There are two orders, and both are
  safe:
  - **The insert reads first.** It stamps `n`, and confirm waits for it to commit. The row then
    exists when the boundary runs, so §5.2 cancels it with every other non-terminal row.
  - **Confirm locks first.** The insert waits for confirm to commit, then reads the row's newest
    version (READ COMMITTED, the default) and stamps `n+1`. The command goes to the **new**
    install, not refused. That is correct: it was enqueued for the device, it was not in flight
    to the old install, and it is no different from a command enqueued a moment after confirm.
    A `REPEATABLE READ` or `SERIALIZABLE` inserter gets a serialization failure instead, which
    enqueues nothing.
- **Refusals:** claim and result acceptance refuse a row whose stamp differs from the device's
  current incarnation (§5.2).
- **Legacy rows:** rows from before the migration keep a null stamp, which counts as incarnation 1
  (§4.1, the null rule): before this ships no device has been reattached, so every such row
  belongs to the original install. A never-reattached device (incarnation 1) keeps accepting them;
  a reattached one refuses them, and §5.2 has already cancelled any that were open. Once the
  longest command TTL (168 h) has passed after the trigger ships, a follow-up migration backfills
  the remaining nulls, all terminal by then, with 1 and sets the column `NOT NULL`.
- **Tenancy:** `device_commands` stays system-scoped (F6). The new column is not named `org_id`,
  so the RLS and cascade auto-discovery still skip the table, and it needs no export
  classification.

### 4.3 `device_reattach_intents` (partner-axis, shape 3)

```
id uuid PK,
partner_id uuid NOT NULL → partners ON DELETE CASCADE,
source_device_id uuid NOT NULL → devices ON DELETE CASCADE,
target_device_id uuid NOT NULL → devices ON DELETE CASCADE,
state text NOT NULL CHECK (state IN ('requested','staged','confirmed','expired','cancelled')),
cancel_reason text,               -- 'target_alive' | 'source_changed' | 'target_changed' | 'restage_refused' | 'key_revoked' | 'admin' | …
evidence_level text NOT NULL CHECK (evidence_level IN ('hint','tpm_continuity')),
restore_decommissioned boolean NOT NULL DEFAULT false,
requested_by uuid → users ON DELETE SET NULL,
requested_at timestamptz NOT NULL DEFAULT now(),
expires_at timestamptz NOT NULL,  -- requested_at + 60 min; reset to staged_at + 15 min at staging
-- the versions the human authorized; confirm refuses if any moved
source_agent_id text NOT NULL, source_org_id uuid NOT NULL,
source_parked boolean NOT NULL,   -- set by trigger: source_org_id is the partner's holding org
target_agent_id text NOT NULL, target_incarnation integer NOT NULL, target_org_id uuid NOT NULL,
-- phase 1: hashes of credentials the AGENT generated; never copied into devices.* before confirm
staged_agent_id text,
staged_token_hash varchar(64), staged_watchdog_token_hash varchar(64), staged_helper_token_hash varchar(64),
confirmation_token_hash varchar(64),
staged_mtls_certificate_id uuid,  -- the target's pending_activation certificate row (no FK)
staged_at timestamptz, confirmed_at timestamptz,
UNIQUE partial (source_device_id) WHERE state IN ('requested','staged'),
UNIQUE partial (target_device_id) WHERE state IN ('requested','staged')
```

- **Policies: shape 3 (partner-axis), narrowed by org access.** Both go in the creating
  migration:
  - the permissive partner-axis policy, `breeze_has_partner_access(partner_id)` (true in system
    scope), registered in `PARTNER_TENANT_TABLES`;
  - the **org-access branch**: a `RESTRICTIVE` policy `FOR ALL`, ANDed with the first, with
    `USING` and `WITH CHECK` both `breeze_current_scope() = 'system' OR
    (breeze_has_org_access(target_org_id) AND (source_parked OR
    breeze_has_org_access(source_org_id)))`.
- **Why the second policy.** Partner-axis RLS alone admits every partner-scope user, including
  technicians limited to selected orgs, because every partner-scope context gets its partner in
  `accessible_partner_ids` (`computeAccessiblePartnerIds`, `middleware/auth.ts:523-530`).
  - **The org floor is in the database.** A technician reads or writes only intents whose target
    org, and real source org, are among their accessible orgs. CLAUDE.md allows no
    app-layer-only isolation.
  - **Parked sources.** They pass on `source_parked`, because the holding org is in no user's
    accessible orgs (`middleware/auth.ts:484-485,501-502`). Whether a technician may act on a
    parked source is the §9 switch, which the service checks.
  - **`source_parked` is derived, never written.** A `BEFORE INSERT OR UPDATE` trigger
    (`SECURITY DEFINER`, since the holding org is invisible to the writer) sets it from the
    `type` of `source_org_id`. The same trigger checks that both orgs' `partner_id` equals
    `partner_id`. A writer therefore cannot set the flag to pass the org floor.
  - **What partner users do not see.** Accessible orgs hold only `active` and `trial`, undeleted
    orgs (`middleware/auth.ts:476-505`). So an intent or ledger row that touches a suspended,
    churned or deleted org is invisible in a user context, like every other row of those orgs.
    The full-admin history view reads the ledger in system scope, scoped to `auth.partnerId`, as
    the holding-area ledger already does
    (`migrations/2026-11-08-190300-device-pool-assignment-events-system-only.sql:15-20`).
  - **Precedent.** `device_pool_assignment_events` already narrows its partner-axis policy with a
    RESTRICTIVE one (`migrations/2026-11-08-190300-device-pool-assignment-events-system-only.sql:22-43`).
    The table keeps its shape-3 registration, and partner isolation still holds if the
    restrictive policy is ever dropped.
  - **System-scope access.** These run in system scope:
    - the agent side: the §6.2 directive lookup in both beats, phase 1, confirm and the expiry
      sweep. Agent contexts have no partner access, so both policies would hide every intent
      from them;
    - the service's conflict and eligibility checks at creation: "open intent in either role"
      and "never target a retired source", a ledger read. In a technician's context they would
      miss rows the technician cannot see.
  - **Test.** A `deviceReattachIntentsRls` integration suite checks four things:
    - such a technician reads 0 rows of an intent whose target or real source org they lack;
    - forging one fails with 42501;
    - writing `source_parked = true` for a real org is overwritten by the trigger and then
      refused;
    - a cross-partner row is refused.
- **One partner.** `partner_id` must be the partner of both devices' orgs. It is checked at
  request, at staging and at confirm, which re-reads both orgs' `partner_id` under its locks and
  refuses with `partner_mismatch` (§6.4).
- **No `org_id` column:** device FKs cascade, so org erasure reaches it through its devices. The
  `users` FK is `ON DELETE SET NULL` (the `orgCascadeFkOnDelete` contract).
- **States:** `requested → staged → confirmed`. A `requested` or `staged` intent can also end
  `expired` (60 and 15 minutes, §6.5) or `cancelled`, with a `cancel_reason`. The three end
  states are terminal: nothing reopens an intent, and a second staged set never replaces the
  first (§6.3).
- **One open intent per device:** the indexes stop a device being the source of two intents or
  the target of two. The rule that a device is in at most one open intent **in either role** is
  checked at creation under the partner's holding-area lock (§6.5), which every creation takes.
- **Retention:** terminal intents are pruned after 30 days. Idempotent confirm replay does not
  depend on them (§4.4).

### 4.4 `device_reattachments` (append-only ledger, partner-axis)

One row per confirmed reattach. It is modelled exactly on `device_pool_assignment_events` (F13),
which is itself modelled on `org_merge_events`:

- **Columns:**
  - `partner_id`: a FK, `ON DELETE CASCADE`.
  - **Snapshots with no FK** (the record must outlive the devices, orgs and user):
    - source and target device ids, both orgs, whether the source was parked, and the actor;
    - the target's previous and new `agent_id` and incarnation;
    - the evidence level and the step-up reference.
  - The counts of what the boundary invalidated (§5).
  - `confirmation_token_hash` and the confirmed identity, which holds no secrets (§6.6).
- **Append-only:** a `BEFORE UPDATE` trigger blocks UPDATE. `DELETE` stays granted for the partner
  erasure sweep, and there are no device FKs, so a device purge or org erasure never fires a
  cascading `SET NULL` that the trigger would refuse.
- **Writes:** a RESTRICTIVE policy refuses writes outside system scope.
- **Reads:** the intent table's org-access branch (§4.3), over the snapshot org columns, so a
  technician limited to selected orgs reads only the reattaches that touch their orgs.
- **Tenancy:** with no `org_id` column, the table needs no org cascade, merge or export
  registration, only `PARTNER_TENANT_TABLES`. A `source_device_id` index serves the "never target
  a retired source" check (§6.5).

### 4.5 `device_pool_assignment_events`

Both CHECKs change (D4):

- `event_type_chk` gains `'reattached'`;
- `shape_chk` gains a `reattached` arm:
  - `from_org_id` is the holding org;
  - `to_org_id` is the target's org;
  - there is an acting user;
  - `parked_duration_seconds` is set;
  - `assignment_method` is null.

The parked source row is retired **in place** (§6.4): it is decommissioned with the `reattached`
exit, so no org-membership exception is needed. The change ships in wave 1b, which is the first
wave to write it.

## 5. The incarnation boundary (execution invalidation)

At confirm (§6.4), inside the same transaction, the target's incarnation goes from `n` to `n+1`
and every item below is handled. The rule is: **configuration survives, instances of work and
grants do not.** Org move (`moveDeviceOrgInTransaction`) already drops several kinds of
device-bound authority. The boundary starts from that set and adds what is specific to a new
install.

### 5.1 Survives (configuration and history)

- **History:** alerts, tickets, audit and metrics.
- **Membership:** groups, tags, custom fields, site and maintenance-window membership.
- **Configuration:** policy and automation **assignments**, patch approvals as policy, and
  scheduled patch jobs as schedules.
- **The TPM baseline:** `device_hardware.tpm_*` (`tpm_ek_pub_sha256`, `tpm_attested_at`, §12.2).
  It is the evidence the next reinstall is compared against, and the inventory writer cannot
  overwrite it; only the attestation route rewrites it.

Automations, policies and schedules select their targets when they fire, so they reach the new
install as fresh work, not as replays.

### 5.2 Commands

- **Cancel.** Every non-terminal `device_commands` row of the target (`pending`, `sent`) becomes
  `cancelled` with reason `superseded_by_reattach`. That covers:
  - scripts with decrypted secrets and `encryption_rotate_key`;
  - `pam_apply_v2`/`pam_cleanup_v2`;
  - diagnostic reads, restores and rollbacks;
  - watchdog-role commands.
- **Settle owners.** `propagateCancelledDeviceCommands` then settles the records that own those
  commands (`patch_jobs.devices_queued`, script executions, …), as decommission and org move do.
- **Refuse stale work.** Claim (heartbeat, REST poll, WS push) and **result acceptance** refuse a
  row whose `device_incarnation` differs from the device's current incarnation (§4.2; a null
  stamp counts as 1, §4.1), and from wave 1b also one that differs from the incarnation the caller
  authenticated under (§6.4, stale callers). This closes the late-result path of F6:
  - none of the three reopen paths (server timeout, completed backup-queue ack, processing
    failure) can reopen a row from an earlier incarnation;
  - a replayed agent outbox from the old install can no longer write a result.
- **Agent side.** The agent's own outbox and command journal gain the `deviceId` and `agentId` they
  were produced under, and drop entries from another identity before sending. This is belt and
  braces; the server checks above are the guarantee.

### 5.3 PAM

- **Non-terminal actuations of the target** (any `desired_state`) get `observed_state = 'failed'`,
  an existing terminal state, with reason `superseded_by_reinstall`, so the state enum needs no
  new value. Pending elevation requests are expired.
- **No cleanup command goes to the new install.** The elevated account lived on the old OS, which
  is gone.
- **Results and reconciliation** for those actuations are refused (they bind to the old
  `agent_id`, F7).
- **The source**, if it was parked, never ran PAM (F12).

### 5.4 Backup and recovery

- **Recovery state:** active `recovery_tokens` are revoked, in-flight `bare_metal_recoveries` are
  cancelled, and unused `backup_restore_authorizations` are invalidated.
- **In-flight backups:** running backup jobs are cancelled and open `backup_storage_sessions` are
  revoked. A session also needs agent credentials, so this is defence in depth.
- **The backup chain:** the active chain is closed, so the next backup is a full one. Snapshots and
  recovery keys are kept as history.
- **Restoring a snapshot taken before `incarnation_started_at`** loses the producer-only-trust free
  pass that `sourceDeviceId === target` gives today (F9). The old install produced it, not this
  one, so the restore goes through the existing approval (`backup_unattested_restore` step-up).
  `server_verified` snapshots are unchanged, since their trust does not depend on the producer.
  On a device never reattached, `incarnation_started_at` is null and no snapshot counts as
  earlier (§4.1), so its restores behave as today.
- **The `backup*ProtocolVersion` columns** are reset to null until the new install heartbeats, as
  F3 already does.

### 5.5 Grants, authorizations, sessions, directives

- **Diagnostic access grants:** active grants on the target are revoked (F8).
- **Caller verifications:** workstation grants keyed by `workstation_device_ref` are revoked, as
  `services/callerVerification/deviceMove.ts:17-28` does on a move.
- **Software remediation:** unused MFA-gated authorizations in `software_remediation_requests` for
  the target are invalidated.
- **Remote sessions:** live remote, terminal, tunnel and support sessions on the target are
  terminated.
- **Rollback directives:** `requested`/`in_progress` rows in `agent_rollback_directives` become
  `expired`, a state the CHECK already allows, so no constraint change is needed. Their signed
  payload gains `agentId` in a later protocol version (F10), out of scope here.
- **Capability columns:** the server assumes nothing about the new install until its first
  heartbeat. Script-secret, PAM, rollback and peripheral protocol versions go back to `0` (they are
  `NOT NULL DEFAULT 0`), and the backup protocol versions go to null, as F3 does.

### 5.6 AI and automation work in flight

- **AI action intents:** pending, approved or executing `action_intents` scoped to the target are
  detached (`scope_device_id = NULL`), as org move does (`moveDeviceOrgInTransaction.ts:738-742`).
- **AI operator tasks:** `ai_operator_tasks` / `ai_operator_task_targets` that name the target are
  detached from it and live tasks go to `stopping`, as org move does
  (`moveDeviceOrgInTransaction.ts:610-650`), with detach reason `device_reinstalled`.
- **Playbooks:** running `playbook_executions` on the target are cancelled.
- **Topology telemetry:** `topology_telemetry_arms` that use the target as collector are disarmed.
  The arm holds an SNMP credential plan made for the old install, so a human re-arms it.
- **Filesystem cleanup:** approved `device_filesystem_cleanup_runs` are cancelled. Their path plan
  was built from the old OS.
- **Patch work:** the target's pending `patch_job_results` and `patch_rollbacks` are cancelled.
  The job itself stays as a schedule (§5.1).

### 5.7 Install-specific state

- **Patch inventory:** `device_patches` is cleared, so the new install's inventory drives
  `install_patches` (no stale "missing patch" targets).
- **Deployments:** the target's `running` `deployment_devices` rows go back to `pending`. Their
  command was cancelled in §5.2, so the deployment runs again as fresh work on the new install.
- **CIS:** `queued`/`in_progress` `cis_remediation_actions` become `cancelled`. They answered
  findings on the old OS, and the new install's first scan raises its own findings, which need
  approval again.
- **Edition migration:** `editionMigrationDispatchedAt` is cleared.
- **Peripheral and config-policy observed state:** applied revision and digest are cleared, so
  reconciliation resends policy. This makes it fail-closed instead of F11's silent fail-open.
- **BitLocker escrow:** the new install's escrow supersedes the old keys as it does today. The old
  keys stay as history, labelled with the incarnation they belonged to.

### 5.8 Enforcement

- **Contract test.** It discovers every table that references `devices(id)` by FK
  (`information_schema`), plus a curated list of FK-less device references
  (`caller_verifications.workstation_device_ref`, `action_intents.scope_device_id`, …). It fails
  when one of them is not classified as `boundary handler`, `configuration` or `history`. Discovery
  by FK, not by the column name `device_id`, is what catches tables like
  `topology_telemetry_arms.collector_device_id`.
- **Org-move parity.** A test asserts that every device-bound invalidation in
  `moveDeviceOrgInTransaction` has a counterpart in the boundary, or is listed as move-only.
- **Integration test.** It seeds an item of every handled category on a target, confirms a
  reattach, and asserts that each item was cancelled, revoked or reset, and that none of them
  reaches the new install's first heartbeat.

## 6. The bounded rebind

### 6.1 Overview

```
human (step-up)            source agent (new install)                      server
  POST /devices/:src/reattach ───────────────────────────────────▶ intent: requested
                      heartbeat ◀── rebind { intentId, nonce } (signed)
       generate tokens + confirmation token, persist (fsync)
                      POST /agents/:id/rebind (source creds, hashes only) ─▶ intent: staged
                      ◀── staged agentId + pending_activation certificate  (target unchanged)
       persist the certificate with the staged set
                      POST /agents/:id/rebind-confirm (confirmation token) ─▶ atomic confirm (§6.4)
                      ◀── confirmed identity (no secrets)                   intent: confirmed
       swap identity, RestartSelf
                      heartbeat as target (incarnation n+1) ──────────────▶ target online
```

### 6.2 Delivery to the source

- **The heartbeat directive:** a source with `rebind_protocol_version ≥ 1` receives
  `rebind: { intentId, nonce, signature }` on every heartbeat while its intent is `requested` or
  `staged`, so a crashed agent picks it up again.
- **Parked sources:** parked heartbeats get the directive too. The parked beat reads no
  capabilities today (F12), so wave 1b makes it read and store `rebindProtocolVersion` (only that
  field). Enroll records it as well.
- **The signature:** made with the deployment key, like the #8320 assertion (F18), under a new
  domain `breeze-agent-rebind-v1` over `intentId, sourceAgentId, targetDeviceId, targetOrgId,
  targetSiteId, nonce, expiresAt`. The agent verifies it against its pinned keys before acting.
- **Old agents:** a source without the capability cannot be reattached, and the action says so.

### 6.3 Phase 1 — `POST /agents/:id/rebind` (source credentials)

- **The agent generates the secrets.** The agent, watchdog and helper tokens and the confirmation
  token (prefix `brz_rbc_`) are generated from `crypto/rand`, and persisted durably, **before** the
  first call. There is one staged set per intent: retries and re-delivered directives resend the
  same hashes and never generate a second set. Only the hashes go over the wire.
- **Access:** the route is added to the parked allow-list (F12) and classified in the route test.
- **What the server does:**
  1. It re-validates the intent, with the §6.4 checks except liveness, and stores the hashes on
     the intent.
  2. It assigns `staged_agent_id`, kept across retries.
  3. It issues the target's next mTLS certificate as a `pending_activation` row on the target, with
     `activation_expires_at` set to the intent's expiry. A retry issues a fresh pending certificate
     and revokes the previous one, because the provider's private key is never stored.
  4. It moves the intent to `staged`.
- **What it returns:** `staged_agent_id`, the target identity (`deviceId`, `orgId`, `siteId`) and
  the pending certificate.
- **What does not change:** nothing is written to the target's credentials. The staged hashes are
  not in `devices.pending_*`, so agent auth (F2) can never match them, and the source's own
  credentials stay valid.
- **Retries:** a phase 1 call with the **same** hashes on a `staged` intent is a lost-response
  retry. It gets the same `staged_agent_id` and a fresh pending certificate (step 3), and changes
  nothing else. A phase 1 call on a `confirmed`, `expired` or `cancelled` intent gets 409 with
  the state. Nothing reopens staging.
- **A second staged set is refused.** Different hashes on a `staged` intent are never accepted,
  whoever sends them:
  - **What happens:** in one transaction, the intent becomes `cancelled` with
    `cancel_reason = 'restage_refused'`, its staged agent, watchdog and helper hashes are
    discarded, and its pending certificate is revoked. The call gets `409 restage_refused`. The
    confirmation hash stays, so a confirm with the first set gets that typed answer (§6.4); it
    can no longer confirm anything.
  - **Recovery:** a human requests the reattach again. That is a new intent, with its own step-up
    (§8).
  - **Why:** different hashes mean either the genuine agent lost its persisted set (a disk
    restore, say) or a second holder of the source's credentials is staging (§3). The server
    cannot tell the two apart. Replacing the set would let anyone with a copy of the source's
    credentials swap out the genuine staged set and confirm first. Refusing costs the genuine
    agent one more request, made by a human.
  - **Signal:** the cancellation is audited, and the web dialog says that the source's
    credentials may have been copied.

### 6.4 Phase 2 — `POST /agents/:id/rebind-confirm` (confirmation token only)

**Routing and authentication.**

- **Routing:** `rebind-confirm` joins `AGENT_AUTH_SKIP_ACTIONS` (`routes/agents/index.ts:49`),
  the set for routes of the exact shape `/:id/<action>` that skip agent auth; otherwise the
  `/:id/*` mount would run agent auth on it.
- **Authentication:** the route's own middleware compares the `brz_rbc_…` token in constant time
  with the intent's `confirmation_token_hash` (or the ledger's, §4.4). The token reaches **this
  route only**, and agent auth never matches it.
- **Rate limits:** per source agent id and per IP.
- **mTLS binding:** the route accepts the source's active certificate or the target's
  pending/active one.

**Answers before any lock.**

- **Already confirmed:** a token that matches a confirmed intent, or a ledger row once the intent
  is pruned, gets the stored identity back, with no time limit. It holds no secrets.
- **Ended:** a token that matches an `expired` or `cancelled` intent gets 409 with the state and
  the `cancel_reason`, until the intent is pruned. Nothing reopens it.

**Locks.** Confirm follows the holding-area lock order (F13). The intent is read first without a
lock, to learn the device ids. Then:

1. the partner's holding-area advisory lock (`lockPartnerHoldingArea`), unconditionally;
2. the two device rows, `FOR UPDATE`, in ascending id order;
3. the intent row, `FOR UPDATE`. It is re-read and must still name the same devices;
4. the `partners` row, last, through `admitPartnerDeviceCapacity`, and only when
   `restore_decommissioned` is set.

Nothing that writes an intent takes a device lock after the intent's. Phase 1 takes both device
rows `FOR KEY SHARE`, in ascending id order, before the intent, so the FK of the pending
certificate it inserts on the target needs no new lock. There is no inversion. The target-revival
path does not write the intent at all (§6.5).

**Atomic revalidation**, any failure → 409 with a reason and the intent `cancelled`:

- **Authorization:**
  - the intent is `staged` and unexpired;
  - **one partner:** the source's org and the target's org both have `partner_id =
    intent.partner_id`, read in this transaction after the device locks (`partner_mismatch`
    otherwise). Request and phase 1 run the same check, but only this one is authoritative;
  - the requester is still an active partner user who satisfies the §8 access rule for both
    devices;
  - the step-up was already consumed at intent creation.
- **Target liveness:** the §6.5 rule, read under the device row lock. Also:
  - the target is not quarantined, suspended or ephemeral;
  - the target is decommissioned only if `restore_decommissioned`;
  - the target has never been the source of a confirmed reattach.
- **Row versions:**
  - `target.agent_id = target_agent_id`;
  - `target.install_incarnation = target_incarnation`;
  - `target.org_id = target_org_id`;
  - `source.agent_id = source_agent_id`;
  - `source.org_id = source_org_id`;
  - the source is not quarantined or decommissioned.

**Effects, in one transaction:**

1. **Target identity.** The target gets:
   - `agent_id = staged_agent_id`;
   - the staged hashes as **current** (agent, watchdog, helper), with every previous and pending
     hash cleared;
   - `install_incarnation + 1`, `incarnation_started_at = now()` and `last_reattached_at = now()`;
   - `status = 'pending'`. The first heartbeat makes it online, as after any enroll
     (`routes/agents/heartbeat.ts:988`).
2. **Certificates.** The staged certificate becomes `active`, and the target's previous one goes to
   `pending_revocation`. The target always has an active certificate, so `enforce` mode never sees
   history without one (`services/agentCertificateBinding.ts:96-101`).
3. **The boundary.** §5, against the target.
4. **The source.** It is retired through `decommissionDeviceInTransaction` with
   **`queueUninstall: false`**: the machine that would run the uninstall is the one becoming the
   target. Its token hashes are cleared. If it was parked, a `reattached` event goes into
   `device_pool_assignment_events`.
5. **Records.**
   - A `device_reattachments` ledger row.
   - Audit `device.reinstall.reattached` in both orgs, with the requester as actor.
   - The outbox event `device.reinstalled`.
6. **The intent.** It becomes `confirmed`.

**After commit:**

- **Revocation:** `publishAgentCredentialRevocation` for **every** hash of both rows, watchdog and
  helper included. F3's re-enroll publishes the agent hash only; that gap is fixed in the same
  wave.
- **The source's certificate** is revoked once the target certificate is first presented, or after
  24 h. Until then the agent can still reach the confirm route through an edge that gates on
  client certificates.
- **Live sockets:** the WS lease re-check compares the row's `id`, `org_id`, `site_id` and partner
  against the socket's cached context (F5), so any socket cached under either identity closes at
  its next re-check. `AgentDbContext` gains `siteId` for this. This is the gap #8318 asked to fold
  into this wave.

**Stale callers.** A request that the old install authenticated just before the commit still runs
after it.

*Today (F21) nothing re-checks the credential.* Agent auth reads the row by `agent_id` once, with
no lock, before the request's DB work begins (`middleware/agentAuth.ts:627-662`). After that:

- the REST `devices` updates filter on `devices.id` only, some with a status guard. The WS ones
  filter on `agent_id`;
- the command claim filters on `device_commands.device_id`;
- result acceptance filters on `(id, device_id, target_role)`.

*Wave 1b adds two things, both in place before `rebind-confirm` is reachable.*

1. **Own-row `devices` updates go through one helper.** `updateOwnDeviceRow(agent, set,
   extraWhere?)` takes the agent auth context and always applies `id = agent.deviceId AND
   agent_id = agent.agentId`, plus any extra predicate the caller keeps (a status guard, a
   throttle). It returns the updated rows, so callers keep their 0-row handling.
   - The context can be the REST `c.get('agent')`, the WS socket's cached identity, or the
     `renew-cert` bearer context.
   - Confirm changes the target's `agent_id`, so a stale update from the old install matches 0
     rows.
   - The source keeps its `agent_id`, but it is retired at confirm. A late update there touches
     only the retired row, and the main beat's terminal-status guard skips even that.
2. **The incarnation check on claim and result.** Agent auth (REST and the WS handshake) loads
   `install_incarnation` with the row it authenticates against. Claim and result acceptance take a row only when its stamp (null
   counts as 1, §4.1) equals both that value and the device's current `install_incarnation`, read
   in the same statement. So:
   - **Claims:** commands enqueued after confirm carry `n+1` and never reach a caller that
     authenticated under `n`. The old install's open rows were cancelled at confirm (§5.2).
   - **Results:** a late result from the old install is refused, reopen paths included, because
     the device's current incarnation is `n+1`.
   - **The server push** compares the stamp with the incarnation it reads in the claim, and
     pushes to the `agent_id` read in that same claim, not to one read before it.

**The accepted residual.** Everything else a stale request writes is a row keyed by `device_id`,
or by an id the request carries. That covers inventory, telemetry, logs, event logs, WS frames,
helper rows, and the separate and deferred transactions those requests open. Wave 1b adds no
check for it.

- **Where it lands.** A stale-credential insert after confirm lands on the same device row the
  operator just reattached. The worst case is a stray metric or log row for a device that was
  already silent for the 10-minute quiet period (§6.5).
- **How it ends.** Revocation closes the credential on the next auth round-trip: the REST
  lookup, the WS lease re-check, or the revocation broadcast.
- **Server-side work.** Work a stale request started (a helper AI turn, a queued job) runs
  against the device as it is when it runs. Anything it enqueues carries the new incarnation, so
  it reaches the new install, never the old one.
- **Why it is accepted.** A lock in every agent transaction would cost more at 10k agents than
  this residual is worth: one per heartbeat, plus the pgbouncer, lock-table and lock-ordering
  questions it brings.

**Contract test.** It is an AST scan in the style of
`apps/web/src/lib/__tests__/no-silent-mutations.test.ts`: TypeScript compiler API, call-local,
imports resolved through symbols.

- **What it collects:** every `update(devices)` call and every raw `UPDATE devices` statement in
  `apps/api/src`.
- **Which sites must use the helper:** those in a file reachable through imports from an agent
  entry point:
  - `routes/agents/**`, which is mounted under `agentAuthMiddleware`, as
    `__tests__/helpers/routeScan.ts:713-719` already assumes;
  - `routes/agentWs.ts`, `routes/helper/**` and `middleware/agentAuth.ts`.
- **When it fails:** a site in a reachable file is neither the helper's own statement nor
  allow-listed with a reason. The allowlist holds two kinds of entry:
  - **Non-agent paths in shared files:** the offline sweep, org move, enrollment's fresh-row
    path, and server-side certificate issuance from enroll and provisioning.
  - **The two agent paths that cannot use the helper.** Each carries the predicate itself:
    - the F3 re-enroll, which is not on the agent auth context;
    - `transitionDeviceOffline`, which it shares with the offline sweep.
- **Proof that it bites:** a fixture with a bare `update(devices)` in a file under
  `routes/agents/` must fail it.

**What wave 1b changes** on main (8f240ddbe).

*(a) Own-row `devices` updates that move behind the helper.*

| Site | Writes | Filter today |
|---|---|---|
| `middleware/agentAuth.ts:866-869`, every agent route, fire-and-forget | `last_seen_ip` | `id` |
| `routes/agents/heartbeat.ts:1570-1577`, main beat | liveness, inventory columns | `id`, not `decommissioned`/`quarantined` |
| `routes/agents/heartbeat.ts:847-849`, watchdog beat | watchdog columns | `id` only |
| `routes/agents/heartbeatParked.ts:116-119`, parked beat | liveness columns | `id`, non-terminal status |
| `services/agentTokenPromotion.ts:60-88`, from the beat (`heartbeatCredentialMaintenance.ts:97`), the parked beat (`heartbeatParked.ts:123`) and `/rotate-token/confirm` (`token.ts:434`) | pending hashes → current | `id`, presented hash = pending, current hash as read |
| `routes/agents/token.ts:229-244`, `/rotate-token` | `pending_*` hashes | `id`, current hash = presented |
| `routes/agents/uninstallIntent.ts:47-50` | `uninstall_intent_at` | `id` |
| `routes/agents/security.ts:143`, `PUT /management/posture` | `management_posture` | `id` |
| `routes/agents/inventory.ts:254-257`, `PUT /network` | `active_vpns` | `id` |
| `services/workloads/ingest.ts:278-281`, `PUT /workloads` | `hosts_workloads`, `workload_runtimes` | `id`, `org_id` |
| `routes/agents/logs.ts:273-282`, `POST /logs` | `last_log_at` | `id`, a throttle |
| `services/agentEditionAutoMigrate.ts:462,597`, detached from the beat (`heartbeat.ts:2013-2014`) | edition-migration claim | `id`, `org_id`, not decommissioned / `id` |
| `routes/agentWs.ts:1369-1379` (open, `heartbeat`) and `:3569-3587` (`update_status`) | status, `last_seen_at` | `agent_id`, non-terminal status |
| `middleware/agentAuth.ts:302` (`suspendAgentToken`), from the WS (`routes/agentWs.ts:4973`) | `agent_token_suspended_at` | `id`, not yet suspended |
| `routes/agents/mtls.ts:841-852`, `/renew-cert` with an expired certificate | `status = 'quarantined'` | `id` |
| `services/deviceMtlsCertificateIssuance.ts:120-130` (`activateIssuedCertificateCore`, from `/renew-cert`, `mtls.ts:1133-1144`) and `mtls.ts:1403-1415` (`/renew-cert/confirm`) | `mtls_cert_*` | `id` |
| Allow-listed, predicate added in place: `jobs/offlineDetector.ts:512-518` (`transitionDeviceOffline`, from WS close and error, `routes/agentWs.ts:4459-4517`) | status → offline | `id`, `org_id`, `online`, the observed `last_seen_at`; row read by `agent_id` |
| Allow-listed, predicate added in place: `routes/agents/enrollment.ts:828-871`, F3 re-enroll (token matched without a lock, `:498-510`) | new `agent_id` and hashes | `id`; it gains `agent_id` = the matched row's, and refuses rather than minting a row when that matches nothing |

*(b) Command sites that get the incarnation check.*

| Site | Writes | Filter today |
|---|---|---|
| `services/commandDispatch.ts:476-486`, the claim from the beat (`heartbeat.ts:616`, `:917`, `:1910`), the parked beat (`heartbeatParked.ts:141`) and the REST poll (`routes/agents/commands.ts:222`) | `device_commands` → `sent` | `id`, `device_id`, `pending`, `target_role` |
| `services/commandDispatch.ts:96-121,176-188` with `services/dispatchDeviceCommand.ts:185,312`, the server push | `device_commands` → `sent`, then a WS frame | `id`, `pending`, `deliver_by`; pushed to a `device.agentId` read before the claim |
| `routes/agents/commands.ts:506-531` (REST result), `routes/agentWs.ts:2375,2407,2614` (WS result), `services/commandResultProcessingFailure.ts:52-81` | result CAS and the lookups that share its condition | `id`, `device_id`, `target_role`, `commandAcceptsAgentResultCondition()` (`services/commandResultAcceptance.ts:121`); the check goes into that shared condition |

### 6.5 Liveness, competition, expiry

**Liveness.** The target is live if **any** of its credentials was used recently. The signals are:

- **`devices.last_seen_at`:** agent heartbeats;
- **`devices.watchdog_last_seen`:** watchdog beats. The watchdog claims watchdog-role commands,
  `heartbeat.ts:826-831`;
- **the agent WS presence lease;**
- **a new Redis marker `agent-cred-use:<deviceId>`:** written by agent auth, helper auth and the WS
  handshake on every successful authentication, at most once per 30 s per process. It covers the
  REST poll, which claims work without touching `last_seen_at` (`commands.ts:189-211`).

The target counts as silent only when the newest signal is older than
`min(intent.requested_at, now − 10 min)`. If Redis is unavailable, confirm refuses with
`liveness_unknown` (fail closed). The residual window, a request authenticated after the read and
before the commit, is handled by the stale-caller rules (§6.4). The agent-id predicate and the
incarnation check close it for the device row and for commands; what remains is the accepted
residual of inserts keyed by `device_id`.

**Target revival.** If the target turns out to be live, confirm cancels the intent with
`target_alive`, and the web dialog shows it. No heartbeat path writes the intent, which keeps the
lock order one-way. Test: the target heartbeats (and, separately, only the watchdog beats, and,
separately, only the REST poll runs) between phase 1 and confirm. Confirm answers 409, nothing is
written, and the source keeps working.

**Competing reattachments.**

- **At creation:** an intent is created under the partner's holding-area lock and refuses a device
  already in an open intent in either role, or a target that was ever the source of a confirmed
  reattach. The partial unique indexes are the backstop.
- **At confirm:** confirm locks both device rows.
- **Tests:**
  - two requests for one target → the second gets 409 at creation;
  - a device requested as a target while it is the source of an open intent → 409;
  - two confirms racing over the same pair → exactly one commits;
  - a confirm racing parked expiry → one wins, never both;
  - revoking the deploy key that parked a source with an open intent → the intent is `cancelled`
    (`key_revoked`) and the source expired, and a later confirm gets 409 `cancelled`;
  - phase 1 with a different staged set on a `staged` intent → `409 restage_refused`, the intent
    `cancelled`, its pending certificate revoked, and a confirm with the first set's token →
    409 `cancelled`; nothing is written to either device;
  - phase 1 retried with the same set → the same `staged_agent_id`, the intent stays `staged`;
  - phase 1 or confirm on an `expired` or `cancelled` intent → 409; the intent never reopens;
  - a confirm on an intent whose source org or target org does not carry the intent's partner
    (seeded directly) → `409 partner_mismatch`.

**Holding-area housekeeping.** Scheduled parked expiry and purge skip a device in an open intent.
They take the same advisory lock, so the check is race-free, and the intent's own expiry bounds the
delay. Deploy-key revocation (§10.3) does not skip: under the same lock it first cancels every open
intent whose source that key parked (`cancel_reason = 'key_revoked'`), then expires the devices.

**Expiry.**

- `requested` expires after 60 minutes if phase 1 never comes; parked agents heartbeat every 60 s.
- `staged` expires 15 minutes after `staged_at`.
- A sweep marks expired intents, discards their staged agent, watchdog and helper hashes and
  revokes the pending certificate. It keeps the confirmation hash for the typed `expired` answer
  (§6.4). A staged set is never activated after expiry, and an expired intent never reopens: the
  technician requests again.

**Source changes.** If the source's own credentials rotate, it moves org, or it is quarantined after
the intent, the version check fails at confirm.

### 6.6 Crash safety and idempotency (agent side)

The agent follows the #2621 and #2773 discipline (F2; `agent/internal/heartbeat/heartbeat.go:6266-6276`):

- **It persists before it calls.** The staged set is on disk before phase 1 and before confirm.
- **It never discards on a bare rejection.** The agent deletes a staged set only once its source
  credentials are proven current, by a 2xx on a call authenticated with them.
- **It probes when the source is rejected.** If the source credentials are rejected while a staged
  set exists, it probes with the staged set (a heartbeat as the target). A confirm whose response
  was lost then succeeds through the probe.

| Crash or loss | State after | Recovery |
|---|---|---|
| Before the first phase 1 call | Staged set on disk, or nothing | Server knows nothing; the next directive resends phase 1 with the same hashes |
| Phase 1 response lost | Intent `staged` with the agent's hashes; agent lacks `staged_agent_id` and certificate | Retry phase 1 with the same hashes: same `staged_agent_id`, fresh pending certificate; the intent stays `staged` |
| Staged set lost after phase 1 (a disk restore) | Intent `staged` with hashes the agent no longer holds | Phase 1 with a new set is refused: the intent is `cancelled` (`restage_refused`, §6.3) and a human requests again. The agent discards the new set once its source credentials are proven current |
| After phase 1, before confirm | Source creds + staged set + certificate | Retry confirm. On `expired` or `cancelled`: keep the staged set until the source credentials are proven current, then discard it. Recovery never reopens staging |
| Confirm committed, response lost | Target active with the agent's staged hashes; source creds dead | Retry confirm: answered `confirmed` from the intent or the ledger, at any later time. Or the source gets 401 → probe with the staged set → success → swap |
| Crash during the local swap | Old identity file + staged set | The swap is write-new-then-rename (`SaveEnrollment`, `atomicWriteFile`); on restart, confirm or probe, then finish |
| Server crash mid-confirm | Transaction rolled back | Retry confirm; the revalidation runs again |

After the swap the agent restarts through the updater path (`RestartSelf`), because several
components capture the device id at start. This is the same path #8320 uses.

## 7. Hardware hints

### 7.1 Agent

- **Windows:** `Win32_ComputerSystemProduct.UUID`. Not `HostID`/MachineGuid, which changes on
  reinstall.
- **Linux:** `/sys/class/dmi/id/product_uuid`, and run `product_serial`/`sys_vendor` through
  `cleanHardwareIdentityValue` (F16).
- **macOS:** `IOPlatformUUID`. Macs get the complete manual path with hints only (no TPM, §12).

`normalizeSystemUUID` rejects all-zero, all-F and known OEM placeholders. The value is sent at
enroll and in the hardware report.

### 7.2 API

- **Storage:** `device_hardware.system_uuid`, with partial indexes on `system_uuid` and on
  `(serial_number, manufacturer)`. Export: `included`.
- **Matching:** compares both the raw and the byte-swapped UUID forms (SMBIOS < 2.6).

### 7.3 Candidates

- **The service:** `services/reinstallCandidates.ts` ranks candidates **within the source's partner
  only**, by UUID, by serial + manufacturer, then by hostname.
- **Who qualifies as a target:** an older record whose newest §6.5 liveness signal is older than
  `source.enrolled_at`, that is not ephemeral, not parked, never the source of a confirmed
  reattach, and not in the source's dual-boot link group. Records with the same OS rank first.
- **What it writes:** it runs after enroll and after a hardware report, and writes **only on the
  source**: `possible_replacement_of_device_id` (F17), `possible_replacement_reason`
  (`hostname`|`hardware`|`tpm`) and `possible_replacement_detected_at`.
- **Notification:** an alert on the **target** (a real org; parked devices raise no alerts) and the
  event `device.reinstall_suspected`. For a parked source, the alert says only that a possible
  reinstall awaits partner review. It never names the parked device or its hostname (#7397).
- **No leaks:** a parked source never sees candidates, and the deploy key never reveals them (§10).
  - **Who sees parked candidates:** the people who see the holding area (§9). That is full
    partner admins always, and technicians limited to selected orgs where the partner turned on
    technician triage, for targets in their own orgs.
  - **Everyone else** sees only that a possible reinstall awaits partner review.

## 8. The reattach action

`POST /devices/:sourceId/reattach`

```json
{ "targetDeviceId": "…", "possessionConfirmed": true, "confirmTargetName": "…",
  "restoreDecommissioned": false, "acknowledgeOsChange": false, "stepUpGrant": "…" }
```

**Gates:**

- `requireInteractiveSession`, `requireMfa`, `devices:write` + `devices:delete`.
- **Only the partner reattaches.** A customer-org user never can. Among partner users:
  - **Full partner admins** (`org_access = 'all'`, `canManagePartnerWidePolicies`) may reattach any
    source to any target in the partner.
  - **Technicians limited to selected orgs** may reattach when the **target's org is one of
    theirs**, with `devices:write` + `devices:delete` there:
    - **Source in a real org:** that org must be one of theirs too, because its row is retired.
    - **Parked source:** allowed where the partner turned on technician triage (§9). A
      hint-only reattach of a source that a deploy key parked stays with full partner admins
      (403 `full_admin_required`, §9.3).
  - **Re-check:** confirm verifies again that the requester still satisfies this rule (§6.4).
- **One partner.** The source, the target and the requester's partner are the same partner. The
  intent records it as `partner_id`, and phase 1 and confirm check it again; confirm's check is
  the authoritative one (§4.3, §6.4).
- Step-up `device_reattach`, bound to `{ sourceDeviceId, targetDeviceId, targetAgentId,
  targetIncarnation, evidenceLevel, restoreDecommissioned }`:
  - It is consumed inside the intent's creating transaction, after the locks and every refusal
    check, following the `setDeployKeyEnrollmentSwitch` pattern, so a refusal never burns it.
  - The consume is a Redis `GETDEL` (F20): if the transaction fails after it, the grant is gone
    and the technician steps up again.

**Confirmation:**

- For `evidenceLevel = 'hint'`, `confirmTargetName` must equal the target's hostname: typed
  confirmation for the weaker evidence.
- The dialog shows the evidence honestly:
  - "Hardware identifiers reported by the device. Not verified."
  - for TPM: "Same TPM endorsement key the old install proved possession of. This proves key
    continuity, not the same physical TPM; cloned virtual TPMs share keys."
- It also says that the new install rebuilds the inventory, and that queued work, grants and
  sessions of the old install are cancelled (§5).

**Refusals (409, each with a code):**

- `target_alive` or `liveness_unknown` (§6.5);
- either side is quarantined or suspended;
- the target is ephemeral, or was the source of a confirmed reattach;
- either org is draining;
- the OS differs without `acknowledgeOsChange`;
- the source agent lacks `rebind_protocol_version`;
- either device is already in an open intent, in either role;
- the source and the target are not both in the requester's partner (`partner_mismatch`).

**Web:**

- **`AssignParkedDeviceDialog`:** gains **Reattach to X** beside "Assign as new", with a
  side-by-side comparison.
- **`PossibleReplacementBanner`:** gains **Reattach** for the same-org case.
- **The target:** shows a **Reinstalled on <date>** badge, and `device.reinstall` joins the
  activity feed allow-list.
- **Conventions:** every mutation goes through `runAction`, and every element the E2E tests touch
  has a `data-testid`.

### Decided in wave 2-2

Choices the sections above leave open, made when the API half of the action shipped:

- **The server decides the evidence level.** The body has no `evidenceLevel`; every request is
  `hint` until wave T2, so `confirmTargetName` is always required. It is compared trimmed and
  case-insensitively with the locked target row (400 `confirm_target_name_required` /
  `confirm_target_name_mismatch`), after the access rule, so it is no hostname oracle.
- **OS change.** `os_changed` (409) when the two rows' `os_type` differ and
  `acknowledgeOsChange` is not set.
- **Reachability before any lock.** Before its transaction the request reads the requester and
  where both devices are. A device that does not exist, is in another partner, or is outside the
  requester's reach answers one 404 `device_not_found`, the same body either way, and its row is
  never locked. Reach is: any org of the partner for a full partner admin; the live reachable orgs
  for a technician limited to selected orgs, except that a parked source still ends as 403
  `full_admin_required`. The check runs again under the row locks, where it is authoritative.
  `partner_mismatch` remains only for a device that moved partner during the request.
- **The target's install travels as an opaque version.** The candidates read never returns the
  target's `agent_id` or `install_incarnation`. It returns `targetVersion`, an HMAC-SHA256 over
  `targetDeviceId:agentId:installIncarnation` keyed by a key derived from the deployment's
  secret-encryption keyring (`getSecretDerivedKeyMaterials`, as the topology cursors are). The
  request carries it back and the service recomputes it from the locked target row, compared in
  constant time under every retained key, so key rotation does not strand an open dialog. A
  target that re-enrolled or was reattached since answers 409 `target_changed`.
- **The step-up binding.** `device_reattach` is bound to `{ sourceDeviceId, targetDeviceId,
  targetVersion, evidenceLevel, restoreDecommissioned }`, so through `targetVersion` it still
  covers the target's agent id and incarnation. After the refusals and the version check, the
  service locks the actor's assurance and live session, validates the grant, and only then
  consumes it (GETDEL). A grant bound to another pair or install answers 403 `STEP_UP_REQUIRED`
  and stays unspent; a missing grant answers the same, after every other refusal.
  - **Fail closed.** The step-up argument is required and explicit: `grant`, or `not_required`,
    which the route passes only when the deployment has two-factor authentication off (as the
    pre-assignment routes do). Anything else is refused. The only `step_up_grant_ref` ever
    recorded is a verified, consumed grant id.
  - **Lock order.** The `users` row (`lockActorAssurance`, FOR SHARE) and the session's refresh
    family come after the holding-area lock and both device rows, not first as
    `stepUpActorAssurance.ts` suggests. This is `assignParkedDevice`'s order. The grant can only be
    judged once the locked rows have passed every refusal, and every path that writes an intent
    takes the holding-area lock and device rows first (§6.4). Factor resets lock `users` alone and
    never a device row, so there is no cycle.
- **The answer is 202** with the `requested` intent; the rebind finishes asynchronously.
- **The candidates read** is `GET /devices/:id/reinstall-candidates`. It returns the detection's
  own ranking, every qualifying candidate instead of the best, with the comparison fields and the
  opaque `targetVersion`. Candidates are listed only to partner users, in orgs and sites they
  reach. An organization user, or a technician lacking a candidate's org, gets
  `reviewPending: true` and nothing else; `reviewPending` is true only when visibility hid a
  candidate. The source's open intent is shown only when its target is in an org the viewer
  reaches. A parked source is a 404 to anyone but a full partner admin until wave H.
- **The badge** reads `devices.last_reattached_at`, now a public device field. The audit actions
  `device.reinstall_suspected` and `device.reinstall.*` have activity-feed labels; the web feed's
  allow-list is wave 2-3.
- **Restoring a removed record** is not admitted against capacity at request; confirm does it
  (`device_limit_reached`, §6.4).

## 9. Holding-area triage by technicians limited to selected orgs

Today the holding area is a full-partner-admin surface: listing, assigning, the deploy-key switch
and `expire-devices` all require `canManagePartnerWidePolicies` (`routes/preAssignment.ts:1-25`,
`services/unassignedPool/assignParkedDevice.ts:22-23`). In an MSP that does not fit how the work is
split. A technician usually serves several customers (orgs) without access to all of them. The
machines they image land in the holding area, and they need to see what arrives and send it to
their customers without waiting for a full admin. This section proposes that change to #7397. It
is separable from reattach and ships as wave H (§11).

### 9.1 A partner switch

- **The column:** `partners.holding_area_technician_access boolean NOT NULL DEFAULT false`.
- **Who flips it:** full partner admins, with step-up, following the deploy-key switch
  (`setDeployKeyEnrollmentSwitch`).
- **Off:** today's rule. Partners that keep strict separation between customers leave it off.
- **On:** technicians limited to selected orgs get the rights in §9.2.
- **Settings rule 9:**
  - home: the holding-area settings, beside the deploy-key switch;
  - level: partner;
  - resolver: the column;
  - the concept is configured in 0 places today and 1 after.

### 9.2 What a technician limited to selected orgs can do with the switch on

- **See the holding area:** the parked-device list and each device's details (hostname, hardware
  identifiers, OS, enroll time, the image key that parked it, reattach candidates). The whole
  partner's park is visible, because recognizing their own machines is the point.
- **Assign as new** into an org they manage, with `devices:write` there, through the existing
  assignment (step-up, `possessionConfirmed`, capacity admission).
- **Reattach** a parked device to a target in an org they manage (§8), except a hint-only
  reattach of a device a deploy key parked (§9.3).

What stays with full partner admins:

- expiring and purging parked devices;
- `expire-devices` and every deploy-key action (§10);
- both partner switches;
- a hint-only reattach of a device a deploy key parked (§9.3).

### 9.3 Cost and controls

- **What it exposes:** before assignment, a parked machine's hostname and hardware can hint at
  which customer it belongs to. With the switch on, every technician of the partner sees them.
- **More people can admit a rogue device:** a device parked with a leaked image key is offered to
  more people who can assign or reattach it.
- **The controls:**
  - the switch is off by default;
  - every exit needs step-up and `possessionConfirmed`;
  - every parked device shows "Parked via image key X";
  - the actor is audited on every exit;
  - the destination is always limited to the technician's own orgs;
  - **a hint-only reattach of a device a deploy key parked needs a full partner admin.** That is
    the main route for adopting a rogue device: a leaked image key parks it, and forged hints make
    it look like a machine the partner already manages.
    - **How "parked by a deploy key" is read.** The device's `enrolled` ledger row carries a
      `deploy_key_id` (`migrations/2026-11-08-190200-device-pool-assignment-events.sql:28`,
      written by §10.6). That ledger is readable only in system scope (F13), so the check reads
      it there. It fails closed: a parked device with no `enrolled` row counts as key-parked.
    - **In practice this covers every parked device.** Deploy keys are the only way into the
      holding area (F14, §10.6). Until wave T2 adds TPM evidence, a technician limited to selected
      orgs cannot hint-only reattach any parked device; they can still assign it as new.

### 9.4 Enforcement

- **The access rule:** `resolvePartner` in `routes/preAssignment.ts` and the check inside
  `assignParkedDevice` both become "full partner admin, **or** switch on and the destination org
  in the actor's accessible orgs with `devices:write`". The service repeats it, as today.
- **The list route** reads the switch for technicians.
- **Contract tests:**
  - switch off: a technician limited to selected orgs gets 403 on every pre-assignment route,
    which is today's behavior;
  - switch on: the list works; assigning into their own org works, into another org gives 403;
    expire, purge, deploy-key actions and both switches give 403;
  - switch on: a hint-only reattach of a key-parked device by a technician gives 403
    `full_admin_required`; the same request from a full partner admin is accepted (lands with
    wave 2).

## 10. Deploy keys for the holding area (D2, independent track)

### 10.1 Table `partner_deploy_keys` (partner-axis, shape 3)

`id, partner_id, name, image_label, key_hash (peppered, as F15), created_by (SET NULL), created_at,
expires_at, max_usage, usage_count, max_parked, status ('active','revoked'), revoked_at,
revoked_by (SET NULL), rotated_from_id, last_used_at, last_used_ip, source_cidrs text[] (optional)`.

Mint and rotate take the partner's holding-area lock and refuse a third active key for the same
`(partner_id, image_label)`, with a contract test.

### 10.2 Limits proposed (the concrete ceiling #8318 asked for)

| Limit | Proposed | Why |
|---|---|---|
| Lifetime | **at most 365 days**; the admin picks a shorter one | Images are rebuilt on a 6–12-month cycle, and redistributing an image only to replace its key is costly; a year covers an annual rebuild. Org enrollment keys already allow 365 days (F15). |
| Uses | at most **1000 per key**; the admin picks fewer | An image enrolls a fleet; the current 50 would make a long-lived key useless. |
| Parked at once, per key (`max_parked`) | at most **20**, and never above the partner cap | A leaked key cannot fill the partner's holding area and starve its other keys. |
| Parked cap, `DEPLOY_KEY_RATE` | **unchanged** (50; 10 and 25 per 600 s) | #8318 condition. |
| Active keys per image | 2 (the current one and its rotation successor) | Rotation without breaking images already in the field. |

### 10.3 Terms (from #8318)

- **Parking only.** The key never creates orgs/sites, reveals no candidates and carries no
  assignment authority. The parked device's routes stay on the allow-list (F12).
- **At most two active keys per image**: the current one and its rotation successor, enforced
  (§10.1). Keys are revocable and rotatable from the UI.
- **Revocation always expires everything the key parked.** There is no option to skip it: revoke
  runs the existing `expire-devices` path (F14) for the key in the same request. A parked device
  in an open reattach intent is no exception: revocation cancels the intent first (§6.5).
- **Eligibility gate.** Verified or paid partner status is a gate for issuing **any** deploy key,
  not evidence that any enrollment is legitimate. The rule (§13 decision 10), using existing
  columns only (F22):
  - `partners.trust_state = 'trusted'` **and** `partners.deploy_key_enrollment_enabled`;
  - where billing is configured (the breeze-billing integration, `BREEZE_BILLING_URL`, which is
    what writes the payment column), also `partners.payment_method_attached_at IS NOT NULL`
    **and not** `billingStatusContradictsPayment(partners.billing_subscription_status)`
    (`services/partnerActivation.ts:119`). That is a veto, not a requirement, used exactly as
    partner activation (`:131-141`) and the admin unsuspend route (`routes/admin/abuse.ts:467-471`)
    use it. A NULL or unknown status mirror passes; only a non-entitled status (`incomplete`,
    `incomplete_expired`, `canceled`, `unpaid`, `paused`) blocks eligibility;
  - on a self-hosted instance with no billing, both payment clauses are skipped;
  - no new column.

  Mint and rotate check it, and so does every deploy-key enrollment (§10.6).

### 10.4 Certificates for parked devices

Edge certificates are optional: they exist only where Cloudflare mTLS is configured, and the
edge refuses agent traffic without one only after the WAF phase is enabled
(`docs/operations/cloudflare-mtls-setup.md`). A certificate authorizes nothing by itself, because
every agent route still needs a bearer token. It is a perimeter filter that keeps unauthenticated
traffic from reaching the API.

Where it is configured, every enroll issues one (`issueMtlsCertForDevice` in
`routes/agents/enrollment.ts`), and before wave D-1 a parked device could renew it (`/renew-cert`
skips agent auth, `middleware/agentAuthParked.ts`). The
image is effectively public, so the edge filter would be open to anyone holding the image.

Proposed:

- **Lifetime:** a pool-enrolled certificate lives no longer than the device's parked expiry.
- **Revocation:** it is revoked on expiry, purge or key revocation.
- **Renewal:** parked renewal is refused; assignment or reattach issues the device's real
  certificate.
- **Bound:** a leaked key yields at most `max_parked` live certificates at a time, which only reach
  routes that still require a bearer token, and the parked allow-list confines those.

The alternative, no certificate at pool enrollment, works only where the edge does not gate agent
routes on certificates. §13 decision 9 confirmed the bounded certificate.

### 10.5 Compensating controls for the long lifetime

- **Treat the key as public.** It is embedded in an image, so anyone holding a copy has it. The
  risk lives in what follows parking (§3), and the controls are aimed there.
- **Visibility.** Every parked device shows "Parked via image key X". Each key shows its use count,
  last use and source.
- **Anomaly alert.** The partner is alerted when a key's enrollments exceed its expected rate, or
  when the key's sub-cap or the partner cap is reached.
- **Expiry.** A warning goes out 30 days before a key expires.
- How the alerts above are delivered, and to whom, is in "Decided in wave D-2".
- **Optional source CIDRs.** These are for imaging that runs inside the partner's own network.
- **Hint-only reattach of a key-parked device** always needs the typed confirmation (§8) and a
  full partner admin (§9.3).

### 10.6 Enrollment branch

1. Resolve the deploy key and check `checkDeployKeyRateBuckets` **outside** any DB transaction
   (fail-closed).
2. Check `isDeployKeyEnrollmentEnabled` (env + partner switch) and the eligibility rule (§10.3).
3. Inside the transaction:
   - `getOrCreateUnassignedPoolOrg`;
   - `admitParkedEnrollment` in place of `admitPartnerDeviceCapacity`, extended with the key's
     `max_parked`;
   - claim one use with a compare-and-swap on `usage_count`;
   - write the `enrolled` ledger row with `deploy_key_id`.
4. Respond with `{ preAssignment: true }` and a certificate bounded as in §10.4.

Collision lookup stays scoped to the key's own org and site, so a pool enrollment can never see a
customer row. Install: `breeze-agent enroll <deploy-key>` for images and scripts.

### Decided in wave D-1

Where §10 was open or the code differed, wave D-1 (the API) settled it as follows. The web, the
key-management UI and the alerts of §10.5 are wave D-2.

- **No enrollment secret for a deploy key** (owner decision, 2026-11-27, in the review of wave
  D-1). The production
  secret gate of org-key enrollment (a per-key secret or `AGENT_ENROLLMENT_SECRET`) does not apply.
  The key is embedded in an image and treated as public (§10.5), so the global secret would ship
  inside every image and stop protecting org keys, and a per-key secret would sit next to the key
  and add nothing. The controls are the ones after parking: the allow-list, the caps, the rate
  buckets and a human assignment.
- **Key format.** `bdk_` followed by 64 hex characters (32 random bytes), stored as the peppered
  hash of the whole string (as org keys, F15); the plaintext is returned once, by mint and rotate.
  The prefix routes enrollment to the deploy-key branch before any org-key lookup, so the agent
  command and body stay as they are (`enrollmentKey`).
- **The table** `partner_deploy_keys` is partner-axis (shape 3) with the §10.1 columns
  (`source_cidrs cidr[]`), CHECKs for the §10.2 ceilings (365 days, 1000 uses, 20 parked), and the
  ledger's RLS pair: the permissive partner-axis policy plus a RESTRICTIVE system-only policy. RLS
  cannot tell a full partner admin from a technician limited to selected orgs, so every read and
  write runs in a system context scoped to the partner the route resolved. The ledger's
  `deploy_key_id` keeps no FK: it is a snapshot.
- **Routes** `GET|POST /pre-assignment/deploy-keys`, `POST .../:deployKeyId/rotate` and
  `POST .../:deployKeyId/revoke`, with the gates of the other pre-assignment routes (full partner
  admin, interactive MFA-assured session). Mint and rotate open a way to enroll and need step-up
  (`deploy_key_mint` bound to `{ partnerId, imageLabel }`, `deploy_key_rotate` bound to
  `{ partnerId, deployKeyId }`, both also bound to the key's limits: lifetime, `maxUsage`,
  `maxParked` and `sourceCidrs`, sorted, with an omitted rotate limit bound as inherited); revoke only closes one and needs none. "Active" for the two-keys
  rule is `status = 'active' AND expires_at > now()`, image labels compare case-insensitively, and
  the rule is checked under the holding-area lock. The label is free text, so a partner also holds
  at most 50 active keys across all its labels (`DEPLOY_KEY_MAX_ACTIVE_PER_PARTNER`, 409
  `PARTNER_ACTIVE_KEY_LIMIT_REACHED`, same lock). The list returns at most 500 rows, active keys
  first, so every key that still works is always listed. Rotate keeps the old key active (images in the
  field still carry it) until it is revoked. Revoke marks the key, then runs the §10.3 expiry for
  everything it parked; repeating it re-runs the expiry.
- **Eligibility** is checked at mint, at rotate and on every enrollment, and starts with the
  platform flag (owner decision, 2026-11-27): with `PRE_ASSIGNMENT_ENROLLMENT_ENABLED` off, mint
  and rotate are refused (`DEPLOY_KEY_NOT_ELIGIBLE`, reason `platform_disabled`) and the partner
  switch can be turned off but not on (409 `PRE_ASSIGNMENT_PLATFORM_DISABLED`), so no key or
  switch can be staged while the platform is dark and go live when the flag flips.
- **Order of the enrollment branch** (`routes/agents/enrollmentDeployKey.ts`), which differs from
  §10.6 in one place: enrollment never creates the holding org. Mint creates it (with
  `getOrCreateUnassignedPoolOrg`, before the key exists), and enrollment only reads it
  (`findUnassignedPoolOrg`, before the device transaction), refusing with
  `deploy_key_enrollment_unavailable` when it is missing, so a deploy key creates no org and no
  site. The order is: the per-IP limit, the platform flag, the key in a short system context, the partner
  switch, the key's state, the source CIDRs, the rate buckets outside any context, eligibility, the
  holding org, the tenant gate, then
  one transaction: the holding-area lock (with the partner cap), the key row `FOR UPDATE` and its
  state again, eligibility again, the per-key `max_parked` (live devices whose latest `enrolled`
  row names the key), the device write, the use claim (which stamps `last_used_at` and
  `last_used_ip`) and the `enrolled` row. Both switches come before the key's state, so while
  either is off every key, live or revoked, expired or exhausted, gets the same answer, no rate
  bucket is spent and no audit row is written. Refusals do not say which switch or clause failed:
  the agent gets `deploy_key_enrollment_unavailable` and, for eligibility, the audit row has the
  detail.
- **Scope of an enrollment.** The collision lookup is the holding org and site, without
  decommissioned rows, so an expired parked device cannot come back through its old token. An
  in-place re-enroll onto a parked row writes another `enrolled` row with the new key, so revoking
  either key expires the device. Not run for a deploy key: Quick Support, the deployment-invite
  match, the probation gate (eligibility already requires `trusted`), the licensed-device cap,
  reinstall detection, warranty sync and the `device.enrolled` event, whose partner-wide
  subscribers would see the parked device before assignment.
- **Certificates** (§10.4, decision 9). A pool enrollment's certificate lives
  `min(org policy, whole days left in the parked TTL)`, at least one day, so it can end up to a
  day before the parked TTL does. All three renewal routes
  refuse a holding-org device with `device_pending_assignment`, and the parked beat no longer
  signals `renewCert`. Expiry (and so key revocation) moves the device's certificates to
  `pending_revocation` and revokes them after commit; purge waits until they are revoked. Assignment
  cannot hand certificate material to the agent, so it requests a renewal instead
  (`devices.mtls_renewal_requested_serial`), which the next full beat signals. A certificate the
  server asked to replace is renewed even when it has already expired (it ended inside the window,
  or while the agent was offline) and the org's `expiredCertPolicy` is `quarantine`: the device
  recovers with no manual approve; only that serial is exempt. Where the edge WAF
  requires mTLS, a parked device that reaches its expiry cannot reach the API to collect
  `self_uninstall`, which follows from decision 9.
- **The agent.** A real agent enrolled with a deploy key keeps a 60-second parked beat, survives
  the refusals of the routes outside the allow-list and resumes without a restart when assigned.
  Its parked mode (pausing the loops that cannot succeed and re-sending the refused startup
  inventory on assignment) is wave D-1a, an agent change.

### Decided in wave D-2

Wave D-2 is the web and the alerts of §10.5. Most of what it needed was already settled, by this
spec, by #8318 or in the reviews of earlier waves. The first list names those points and where
each is settled. The second list is what this wave chose where nothing said; three of those are
product calls, marked open for review, and the conservative option was taken. The search covered
#8318 and its comments, the spec PR #8529, every wave PR of #8318, and #7397, #2764 and #914.
No GitHub Discussion is linked from any of them.

**Already settled.**

- **Who manages keys and who is alerted: full partner admins.** Deploy keys and both switches
  stay with full partner admins (§9.2, §13 decision 7,
  [#8529 comment](https://github.com/LanternOps/breeze/pull/8529#issuecomment-6199295707)). §10.5
  says only that "the partner is alerted"; the alert follows who can act on it. So the key tab has the audience of the
  pre-assignment routes. The alerts go to the same people: partner users with access to all orgs
  whose role grants `devices:write` and `organizations:write`. Technicians limited to selected
  orgs are not told, since they cannot revoke, rotate or expire.
- **Where the keys and the switch live: the holding-area page.** The #8318 plan (step 3) asks for
  "UI on the holding-area page". §9.1, approved with decision 7, puts the holding-area settings
  "beside the deploy-key switch". The wave D-1 PR (#12757) left "the settings home of the
  deploy-key switch and the keys" to this wave. #7397 made the Unassigned devices page the holding
  area, for full partner admins only. So they are a second tab, **Deploy keys**, on the Unassigned devices page
  (`/devices/unassigned#deploy-keys`), with the switch at its top. The page says it is the holding
  area and the tab says it holds the image-key settings, the words the agent's enrollment errors
  use (wave D-1a). Settings rule 9 for the switch:
  - home: the key tab of the holding area;
  - level: partner;
  - resolver: `partners.deploy_key_enrollment_enabled`;
  - the concept is configured in 0 places in the console before (API only) and 1 after.
- **"Above the expected rate" is the rate bucket** (based on §14, not stated word for word). §14
  (deploy-key availability) names the anomaly alert as the answer to a leaked key draining the
  buckets: 10 enrollments in 600 s per key, 25 per partner. §10.2 and the maintainer's condition
  on #8318 ([comment](https://github.com/LanternOps/breeze/issues/8318#issuecomment-6113796530))
  keep `DEPLOY_KEY_RATE` unchanged. The alert fires when a bucket refuses an enrollment, and adds
  no per-key rate setting. A refusal because Redis is unavailable (the buckets fail closed) is not an
  anomaly and raises nothing.
- **"The sub-cap or the partner cap is reached"** (§10.5) means the count gets there. The alert
  fires on the enrollment that brings the key's parked devices to its `max_parked`, or the
  partner's to its cap, and also on an enrollment either cap turns away. It is sent after commit.
  An enrollment that leaves both below their caps raises nothing.
- **The expiry warning is 30 days** before a key expires (§10.5). It is a daily job
  (`deploy-key-expiry-warning`, 09:43 UTC). It warns each active key once: a rotation is a new key
  with its own warning. Revoked and already expired keys are not warned, and nothing runs while
  the platform flag is off.
- **Mint and rotate need step-up bound to every limit; revoke needs none and always expires what
  the key parked** ("Decided in wave D-1", §10.3; review of #12757,
  [here](https://github.com/LanternOps/breeze/pull/12757#pullrequestreview-6104807681)). Mint,
  rotate and turning the switch on are refused while the platform flag is off
  ([review](https://github.com/LanternOps/breeze/pull/12757#pullrequestreview-6082570681)); turning
  it off and revoke always work. The page holds the key itself only while
  its dialog is open: the plaintext is returned once.
- **The ceilings** (§10.2, §13 decision 8, and the per-partner 50 from the review of #12757) are
  returned by the list, and the form cannot go past them. The list shows active keys first
  (#12757), and each key shows its use count, last use and source (§10.5 Visibility).
- **Web conventions from earlier waves** (reviews of
  [#11886](https://github.com/LanternOps/breeze/pull/11886#pullrequestreview-5907792447) and
  [#12641](https://github.com/LanternOps/breeze/pull/12641#issuecomment-7161249123)): mutations go
  through `runAction`, dialogs are the shared `Dialog`, keys match across the eight locales, and
  every interactive element has a `data-testid`. `docs/agents/ui-coherence.md` and
  `docs/agents/settings.md` apply as written.

**Chosen in this wave.**

- **Open for review: alerts are in-app only.** Each alert is a partner-wide notification (org
  NULL) linking to the key tab. There is no email in this wave; one can be added on the same
  recipients and deduplication. Why not alert rules: the alert engine's alerts are about a device
  in a customer org, and a parked device never raises one. The `agent.enroll` audit row stays the
  always-on record of every refusal.
- **Open for review: mint defaults.** §10.2 sets only the ceilings and says the admin picks a lower
  value. The form starts at 180 days, 100 enrollments and 10 parked at once, and the admin can
  raise each up to its ceiling.
- **Open for review: revoke asks once,** in the destructive confirm dialog, with no typed
  confirmation: revoke is the incident action and must stay quick. The spec asks for a typed
  confirmation only for a hint-only reattach (§8, §10.5). UI coherence rules 9 and 14 ask for a
  `ConfirmDialog` on what is destructive. The dialog says that every
  device the key still holds parked expires and is told to uninstall, with the count.
- **What the list returns.** `GET /pre-assignment/deploy-keys` also returns:
  - each key's `parkedCount` (live devices whose latest `enrolled` row names it, the per-key cap's
    own rule);
  - the partner's `holdingArea` count and cap;
  - `enrollment`: the switch, and whether mint and rotate would be accepted now, with the
    `DEPLOY_KEY_NOT_ELIGIBLE` reason;
  - the platform `limits`;
  - the resolved `partnerId` the step-up grants are bound to.

  Mint and rotate are disabled only for the reason the server would give, and say it.
- **Rotate** keeps the image label and starts from the old key's limits and source networks. The
  lifetime starts again. The page sends every limit, so the grant never binds one as inherited:
  what the admin saw is what is bound.
- **A revoke whose expiry did not finish** leaves a revoked key with parked devices. Its row then
  offers **Expire remaining devices**, which repeats the revoke.
- **The switch.** Turning it on needs step-up (`pre_assignment_enable`). Turning it off is the
  kill switch, immediate and unconfirmed. While the platform flag is off, the on button is disabled
  and says why.
- **Deduplication.** A cap or rate alert goes out at most once per UTC day per key, or per partner
  for the partner bucket and the partner cap. The day matches the 1440-minute cooldown of the
  reinstall alert of wave 2-1 (#10918). There are two layers, as in the hour-block alerts:
  - a Redis marker claimed before any database work, so a refusal storm costs one Redis call per
    request after the first; the marker is released if delivery fails;
  - the notification's dedupe key, which still holds when Redis is down.

  The enrollment route never waits for an alert, and an alert never fails an enrollment or a
  refusal.
- **Copy.** The console strings are in every locale. The notification text is English, as every
  server-written notification is.

## 11. Waves (reordered per #8318)

| Wave | Contents | Depends on |
|---|---|---|
| **0 — spec** | This document | — |
| **1a — incarnation boundary** | §4.1 incarnation columns; §4.2 stamping trigger and the claim/result refusals; the §5 handlers as a service; the §5.8 contract, parity and all-category integration tests (driven directly, no external trigger yet) | 0 |
| **1b — bounded rebind** | §4.3–§4.5 tables and CHECKs (the `reattached` exit, D4); `rebind_protocol_version` at enroll and in both beats; §6 protocol, server and agent: the signed directive, agent-generated staged set, pending certificate, `rebind-confirm`, idempotent replay and the #2773 discard rule; the liveness marker; the own-row `devices` update helper with its contract test, and the incarnation check on claim and result, both in place before `rebind-confirm` is reachable (§6.4); the intent table's org-access policy (§4.3); the WS lease identity comparison (F5); full-hash revocation on F3's re-enroll; the §6.5 tests | 1a |
| **2 — hints + manual reattach** | §7 agent and API; candidates; §8 action and step-up `device_reattach`; web; E2E | 1b |
| **H — technician triage** (independent) | §9: the partner switch, the access rule in the pre-assignment routes and `assignParkedDevice`, the list and assign UI for technicians, the contract tests. Reattach from a parked source by technicians lands with wave 2 | — |
| **D — deploy keys** (independent) | §10 table, routes, UI, enrollment branch, limits, parked certificates, controls | — |
| **T1 — TPM EK collection** (independent, early) | §12.1–§12.2: possession-proven EK baselines recorded before anyone reformats | — |
| **T2 — TPM evidence** | `tpm_continuity` evidence level in candidates and the dialog; the attestation routes join the parked allow-list, so a parked source can prove continuity; independent review of `MakeCredential` before merge | T1, 2 |
| **T3 — EK certificate validation** | Validate the EK certificate chain against TPM vendor roots, so a baseline can say "a TPM from a known vendor" and not only "the same key"; the wording of `tpm_continuity` and the coverage metric change only then (§12.2) | T2 |

Manual reattach (wave 2) does not depend on D or T: a source enrolled with an ordinary org key and
flagged by the #2764 collision path can be reattached from the banner.

## 12. TPM (D3, independent track)

### 12.1 Agent

- **Library and build:** `github.com/google/go-tpm`, pinned, with `CGO_ENABLED=0` verified on
  Windows, Linux and macOS builds.
- **Access:** TBS on Windows, `/dev/tpmrm0` on Linux.
- **What it reads and creates:** it reads the EK public key (RSA-2048 default template) and the EK
  certificate when present, and creates a restricted signing AK.
- **Simulator:** tests that use a simulator sit behind the `tpmsim` build tag (the simulator needs
  cgo).
- **Fallback:** without a TPM, or with TBS unavailable, the agent reports `tpmAvailable=false` and
  moves on.
- **Separate from #7433:** this does not deliver non-exportable agent keys.

**Decided in wave T1 (the agent part), where this section was open:**
- **Package and pin.** `agent/internal/tpmattest`, `github.com/google/go-tpm` v0.9.8. The
  agent builds with `CGO_ENABLED=0` for Windows, Linux and macOS (amd64 and arm64).
  `go-tpm-tools` enters `go.mod` only for the simulator tests.
- **Both keys are transient primaries in the endorsement hierarchy**: the EK from
  `tpm2.RSAEKTemplate`, and the AK as a restricted RSA-2048 signing key (RSASSA-SHA256, noDA).
  They are flushed after each attempt, so nothing persists in the TPM. On Linux the agent uses
  `/dev/tpmrm0` only, never the exclusive `/dev/tpm0`.
- **Off by default, switched by the server** (added in review of #11957). The API pushes
  `configUpdate.tpm_attestation_enabled` on every heartbeat (`TPM_ATTESTATION_ENABLED`, default
  `false`); an older API sends nothing and the switch stays off. While off, the agent touches no
  TPM: no probe, no keys, and `tpmAvailable` is omitted. Turning it on starts an attempt right
  away instead of waiting for the next hardware send.
- **When.** Attestation rides on the hardware send (startup, every 24 h, manual refresh). It runs
  once per process and again after 7 days, in the background with a 3-minute bound. A failure is
  retried at the next hardware send, never within the attempt: the two POSTs are sent once (a
  retried challenge spends the hourly budget, a retried completion finds its challenge consumed).
  The agent keeps no local state: the server refreshes the
  time for the same EK, and a reinstall attests on its first start. The route's loop deferral
  (a server `Retry-After`) is checked before any key is created.
- **Every TPM call runs under a deadline** (the probe 15 s, an attempt 3 minutes), in its own
  goroutine, because go-tpm's commands take no context. A TPM that hangs is abandoned: the
  hardware send goes on without `tpmAvailable`, and the one stuck call holds the TPM so no further
  TPM work starts, and no goroutines pile up, until it returns.
- **`tpmAvailable`** is sent with the hardware report: false for no TPM 2.0 (none, TPM 1.2, TBS
  not found, disabled or not running, or `Tbs.dll` missing). It is omitted when the probe cannot
  tell (a permission error, a hung TPM), so the server keeps what it had. On Windows `Tbs.dll` is
  loaded from System32 before go-tpm asks for it by name.
- **Tests.** The flow is tested against the TCG reference simulator (`-tags tpmsim`, cgo). A
  `-tags tpmreal` test runs it on the machine's own TPM.

### 12.2 API (collection)

- **Challenge:** `POST /agents/:id/attestation/challenge` validates the AK attributes (restricted,
  sign, fixedTPM, fixedParent, sensitiveDataOrigin). It then computes `MakeCredential(EKpub,
  AKname, secret)` and stores a single-use challenge (300 s).
- **Complete:** `POST /agents/:id/attestation/complete` checks the secret in constant time, then
  records `device_hardware.tpm_ek_pub_sha256` and `tpm_attested_at`. The export classifications
  are `excludedSensitive` and `included`. The inventory writer cannot overwrite either.
- **Never logged:** challenges, secrets and EKs.
- **Coverage metric:** the share of a partner's devices with a baseline, which is the share
  "ready for reinstall".

**Review gate.** `MakeCredential` (KDFa, RSA-OAEP with label `IDENTITY`, AES-CFB, HMAC) gets
Go-generated test vectors and an **independent review before merge** (#8318).

**Decided in wave T1 (the API part), where this section was open:**
- **The wire.** The challenge takes the EK's and the AK's `TPMT_PUBLIC` (base64) and answers
  `credentialBlob` and `encryptedSecret`: the buffers of `TPM2B_ID_OBJECT` and
  `TPM2B_ENCRYPTED_SECRET` without their size, as `TPM2_ActivateCredential` takes them. The secret
  is 32 random bytes; the seed is 32, the EK's OAEP digest size (Part 1 rev 1.83 B.10.3, as
  tpm2-tools and go-tpm's `tpm2.CreateCredential`), and derives the EK's AES-128 key (changed in
  review of #11956 from go-tpm's legacy 16-byte seed, which TPMs also accept).
- **The EK is checked against the RSA-2048 default template**: attributes `0x000300b2`, the
  `PolicySecret(TPM_RH_ENDORSEMENT)` policy, AES-128-CFB, a null scheme. The AK must be SHA-256
  named, restricted, sign, fixedTPM, fixedParent and sensitiveDataOrigin, and not decrypt, with no
  symmetric algorithm and an RSASSA or RSAPSS scheme over SHA-256. The EK certificate is not sent:
  TOFU needs none.
- **The baseline is the SHA-256 of the EK's DER SubjectPublicKeyInfo**, hex. It names the key, not
  its TPM encoding.
- **The challenge** lives in Redis, single use (`GETDEL`, consumed by a wrong answer too), bound to
  the device and agent that asked, with the secret kept as its SHA-256 and compared in constant
  time. A device may ask for 6 an hour. Both routes are main-agent only and closed to a parked
  device until T2. They self-manage their DB context (no Redis round-trip inside a held
  transaction): the completion opens one org-scoped transaction after the `GETDEL`. A wrong answer
  to the agent's own live challenge is audited as `device.tpm_attestation.failed`, a tampering
  signal; an unknown or expired challenge is not.
- **The first baseline is kept** (changed in review of #11956). T1 checks no EK certificate, so a
  completed activation shows possession of a key shaped like the default EK, not that it lives in
  a TPM. A different proven EK on the same row (a board swap, an fTPM reset, or a stolen agent
  token presenting a software key) therefore never replaces the baseline: it is held in
  `tpm_ek_mismatch_sha256` / `tpm_ek_mismatch_at` and audited (`device.tpm_baseline.mismatch`) for
  an operator's review. T2 adds the path that accepts a mismatch as the new baseline (a human
  action, audited), and a reattach compares against the baseline only. A first baseline is
  audited (`device.tpm_baseline.recorded`); a refresh of the baseline EK is not, and leaves a held
  mismatch in place. Both audit rows are written in the baseline's transaction, and that
  transaction locks the device row `FOR NO KEY UPDATE` first, so two concurrent first completions
  with different EKs serialize: one records the baseline, the other a mismatch.
- **A baseline is not proof of genuine hardware** (maintainer condition on this rule, #11956).
  Without an EK certificate check it proves only that the device holds that key. T2's reattach
  evidence and the `/devices/tpm-coverage` wording must not present it as a genuine TPM unless T2
  validates the EK certificate.
- **A server-side switch** gates the whole feature: `TPM_ATTESTATION_ENABLED` (API env, default
  `false`), pushed to agents on every heartbeat as `configUpdate.tpm_attestation_enabled`. While
  off, agents touch no TPM and both routes answer 403 `TPM_ATTESTATION_DISABLED`. It stays off
  until T2 needs baselines.
- **`tpm_available`** is a third column, reported by the hardware report (a non-boolean is dropped,
  never a 400). It tells "no TPM" from "not attested yet" for the metric.
- **Generic reads** never return either EK hash (`DEVICE_HARDWARE_READ_COLUMNS`): device detail,
  the hardware route and the AI device tool read every other column.
- **The coverage metric** is `GET /devices/tpm-coverage[?orgId=]`: `{ devices, attested, noTpm,
  notAttested, ekMismatch }` over the caller's device-list scope, decommissioned and parked
  devices left out. `ekMismatch` counts attested devices holding a mismatch for review.

**Decided in wave T2 (the API part), where this section was open:**
- **The evidence rule** (services/deviceReattach/evidence.ts, one function for every reader:
  detection, the candidates read, the request, phase 1 and confirm). `tpm_continuity` for a
  (source, target) pair only when the source has a baseline it proved at or after its CURRENT
  install started, neither device holds
  a key change for review, both baselines are the same key, and no other device of the partner
  carries that key, as its baseline or as a key change held for review (retired reattach sources
  not counted; ephemeral and removed rows counted). A key on a third record is a cloned VM
  template, not one machine; a held change is still a key proven there, so it counts before anyone
  reviews it (T2 review; index `device_hardware_tpm_ek_mismatch_sha256_idx`, 2027-01-29-170200). Anything short is `hint`, with a gap
  code (`source_no_key`, `source_key_changed`, `source_key_not_proven_by_install`,
  `target_no_key`, `target_key_changed`, `keys_differ`, `key_shared`) the candidates read returns,
  never a key.
- **When an install started.** `enrolled_at` is a row's first enrollment and never moves, but an
  in-place re-enroll (the agent presented the row's own token) puts a new install on the row and
  keeps its hardware row, baseline included. A new column `devices.install_enrolled_at`
  (2027-01-29-170100: nullable, default `now()` for new rows, set by the re-enroll UPDATE; NULL on
  older rows, read as `enrolled_at`) records it. The install's start is the latest of
  `enrolled_at`, `install_enrolled_at` and `incarnation_started_at` (a reattach confirm), and only
  a key proof made after it counts (found in the independent review of T2: without it, a stolen
  agent token re-enrolled from another machine inherited the previous install's proof).
- **The holder count is serialized** with every writer that sets a baseline or holds a key change
  by a per-key advisory
  lock (`lockTpmKey`), taken after the device row locks: a third device becoming a holder of the
  key waits for a request or confirm that is counting, and is counted by the next one.
- **What it says.** "The new install proved the same endorsement key this record proved": key
  continuity, not a genuine TPM (the #11956 condition). It replaces the typed hostname, nothing
  else: possession, the OS acknowledgement, the restore choice, the access rule and the step-up
  stay.
- **Detection.** A new evidence kind `tpm_ek`, ranked above the system UUID, records reason `tpm`.
  It is searched partner-wide and only when the key names exactly one other device; that holder is
  then judged by the §7.3 target rules like any match. A first baseline (`recorded`) runs the
  search (trigger `tpm_baseline`) only when another device of the partner already carries the key,
  so turning `TPM_ATTESTATION_ENABLED` on does not run a fleet-wide search; an accepted key change
  runs it too. Index `device_hardware_tpm_ek_pub_sha256_idx` (2027-01-29-170000, CONCURRENTLY).
- **The request** carries `expectedEvidenceLevel` (default `hint`, so older clients keep
  working), the level the candidates read showed and the step-up is bound to. The server computes
  the level under both row locks and records the weaker: shown `hint`, now `tpm_continuity` →
  proceeds as `hint`, with the typed name; shown `tpm_continuity`, now `hint` → 409
  `evidence_changed`, judged after the access rule and the target version (no oracle), before the
  grant (not spent).
- **Re-check.** `revalidateLockedIntent` re-reads the evidence of a `tpm_continuity` intent at
  phase 1 and at confirm and cancels with `evidence_changed`. Confirm's check is the authoritative
  one: confirm holds both device rows `FOR UPDATE`; phase 1 holds `FOR KEY SHARE`, which the tpm
  writers' `FOR NO KEY UPDATE` does not wait for. The invariant: every writer of the tpm_* columns
  locks the device row first, so device_hardware is read without a lock of its own. Confirm leaves
  device_hardware as it is: a `hint` reattach onto new hardware leaves the target with its old
  baseline, and the new install's first proof is held as a key change to review.
- **Parked sources.** `attestation/challenge` and `attestation/complete` join the parked allow-list
  (exact two-segment match), and the main agent's parked beat carries
  `configUpdate.tpm_attestation_enabled` only. No agent change was needed. The added exposure of a
  leaked deploy key (§9.3): its parked devices may also record a baseline. A planted software key
  matches no existing record's baseline, so it gains no continuity; it can at most make a real
  key look shared, which lowers evidence to `hint`.
- **Reviewing a held key change.** `GET /devices/:id/tpm-baseline` (devices:read, the device's org
  and site) returns `{ tpmAvailable, attested, attestedAt, mismatch: { heldAt, version } | null }`,
  never a hash; `version` is an HMAC over the device, the baseline and the held key.
  `POST /devices/:id/tpm-baseline/mismatch { action: accept | dismiss, version, stepUpGrant? }` has
  the §8 gates and the reattach access rule on that device (a parked device needs a full partner
  admin), decided by the user on 2026-11-21. Reach and site are judged unlocked first, as the
  reattach request does (§9.3 reachability): an out-of-reach id is a 404 and its row is never
  locked; they are judged again under the row lock. `accept` makes the held key the baseline
  (`tpm_attested_at` := when it was proven) and needs step-up `device_tpm_baseline_accept` bound to
  `{ deviceId, baselineVersion }`; `dismiss` keeps the baseline and needs none. Both refuse 409
  `mismatch_changed` for another hold and `reattach_in_progress` while the device is in an open
  intent (read in system scope), and are audited in their transaction
  (`device.tpm_baseline.mismatch_accepted` / `mismatch_dismissed`, no hash).
- **No EK certificate validation** in T2 (decided by the user on 2026-11-21): it is wave T3.

## 13. Decisions confirmed in review

The maintainer confirmed all eleven on 2026-10-15
([#8529 comment](https://github.com/LanternOps/breeze/pull/8529#issuecomment-6199295707)). Where
the same review refined one, the decision says so.

1. **Install incarnation scope. Confirmed.** A device-level `install_incarnation`, stamped on
   commands by a trigger, plus explicit handlers for the rest (§5). No per-table incarnation
   columns.
2. **PAM at the boundary. Confirmed.** Non-terminal actuations become `failed` with reason
   `superseded_by_reinstall`, and no cleanup is sent to the new install (§5.3).
3. **Pre-reattach snapshots. Confirmed.** They lose the producer-only free pass and go through the
   unattested-restore approval (§5.4).
4. **The staged set. Confirmed.** The agent generates its staged credentials and sends only
   hashes. They are staged on the intent, not in `devices.pending_*`, and confirmed with a
   separate, confirm-only credential (§6.3–§6.4). From the review: a second, different staged set
   is refused and cancels the intent (§6.3).
5. **Liveness. Confirmed.** A 10-minute quiet period over every credential signal, including a new
   Redis credential-use marker. It fails closed without Redis (§6.5).
6. **Who may reattach. Confirmed as written.** Only the partner, never a customer-org user. Full
   partner admins can reattach anything in the partner. Technicians limited to selected orgs can
   reattach into an org they manage, and from a parked source where technician triage is on (§8).
   From the review: source, target and intent are in one partner (§8), and a hint-only reattach
   of a key-parked source needs a full partner admin (§9.3).
7. **Technician triage of the holding area. Confirmed, as its own wave H.** This changes #7397: a
   partner switch, off by default, lets technicians limited to selected orgs see the holding area
   and assign or reattach parked devices into their own orgs. Expiry, purge, deploy keys and both
   switches stay with full partner admins (§9).
8. **Deploy-key ceilings. Confirmed.** 365 days, 1000 uses, 20 parked at once per key, 2 active
   keys per image (§10.2).
9. **Parked certificates** (only where mTLS is configured). **Confirmed:** bounded to the parked
   lifetime, with no renewal (§10.4).
10. **The eligibility predicate. Confirmed:** `partners.trust_state = 'trusted'` and
    `partners.deploy_key_enrollment_enabled`; where billing is configured, also
    `partners.payment_method_attached_at IS NOT NULL`, with `billingStatusContradictsPayment` as a
    veto, not a requirement (confirmed 2026-10-18); on a self-hosted instance with no billing the
    payment clauses are skipped; no new column (§10.3, F22).
11. **Intent TTLs. Confirmed:** 60 minutes `requested`, 15 minutes `staged` (§6.5).

## 14. Risks

- **Old agents.** An agent cannot be reattached until it upgrades to `rebind_protocol_version`.
  Machines that reinstall a pre-capability image still enroll as new devices.
- **TPM coverage.** EK continuity helps only if the old install recorded a baseline before the
  reformat, hence T1 early. EK changes (fTPM reset, board swap) fall back to hints.
- **Forgeable hints.** Hint-only matches stay forgeable, which is why a human, a typed
  confirmation and a step-up are required.
- **The boundary list must keep up.** A new device-referencing table holding work or grants that
  is not classified would carry over. The §5.8 contract test makes that a red suite.
- **A new own-row `devices` update outside the helper** would write past a confirm. The contract
  test (§6.4) makes that a red suite.
- **Late inserts from the old install.** A request authenticated just before confirm can still
  insert rows keyed by `device_id` after it. This is accepted (§6.4): at worst a stray metric or
  log row for a device that was silent for the 10-minute quiet period.
- **Deploy-key availability.** A leaked key can burn its uses (about 17 h at 10 per 600 s) and its
  sub-cap, so new installs from that image fail until the key is rotated. It cannot fill the
  partner cap or touch other keys, but it does take up to 40% of the partner-wide rate bucket
  while it runs. The anomaly alert and the two-key rotation are the answer.
- **Technician triage widens who sees the park.** With the §9 switch on, every technician of the
  partner sees parked hostnames and hardware before assignment. It is off by default, and every
  exit is step-up-bound and audited.
- **Data the parked source accumulated** stays on the retired row. The target's inventory is
  rebuilt by the new install, and the dialog says so.
