/**
 * CONTRACT TEST — every caller-facing write to partner-wide state must consult
 * `canManagePartnerWidePolicies` (epic #2135).
 *
 * Why this file exists: the security review of 2026-08-16 (§1.1) found SIX
 * independent write sites that gated on `scope` and never on the CAPABILITY —
 * custom fields, the approval-assurance floor, update rings (route + AI tool),
 * AI prompt templates, alert templates, and partner service principals (which
 * mint partner-wide MACHINE CREDENTIALS). Human code review had caught 0 of
 * them across six separate PRs. That is exactly the failure profile the cascade
 * lists and RLS coverage already answer mechanically, so this answers it the
 * same way.
 *
 * The rule, and it is deliberately blunt:
 *
 *   A file under `src/routes/**` or `src/services/**` that mutates a
 *   PARTNER-AXIS table must mention `canManagePartnerWidePolicies` or carry a
 *   documented allowlist exemption.
 *
 * The walk originally covered routes + aiTools only; it was extended to all of
 * services/ on 2026-08-23 after BOTH real instances of this bug class
 * (partnerLlmConfig.ts, partnerStripe.ts) turned out to live in services the
 * walk never saw — the mutation sits in a service, the gate in its route, and
 * the guard read neither.
 *
 * "Partner-axis table" is derived from the live Drizzle schema, never
 * hand-listed: any table with a `partner_id` column whose `org_id` is absent or
 * NULLABLE can hold a row that belongs to the partner rather than to one org —
 * i.e. a row that pushes state into every org under the MSP, including orgs
 * created later. `org_id NOT NULL` tables cannot express that and are skipped.
 *
 * Scope is limited to routes + AI tools on purpose: those are the surfaces a
 * human or an agent can reach with a token. Workers, jobs, seeds and background
 * services run in a system context with no caller to gate, and enumerating them
 * would drown the signal.
 *
 * The check is textual (does the file mention the helper?), not semantic — it
 * cannot prove the gate is placed correctly, only that the author was made to
 * think about it. Per-route tests assert the 403 actually fires. A grep-level
 * guard that fires 6/6 is worth far more than a clever one that ships.
 *
 * Adding a file here: FIRST convince yourself the write genuinely cannot create
 * or modify a partner-owned row from a caller's request. Then add it to
 * ALLOWED_WITHOUT_CAPABILITY_CHECK with a reason. An entry with no reason is a
 * bug you have not found yet.
 *
 * Plain unit test — reads the Drizzle schema objects and the source tree. No
 * database, so it runs in the `test-api` job where a stale base still fails.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, resolve } from 'path';
import { getTableColumns, is } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';
import * as schema from '../db/schema';

const CAPABILITY_FN = 'canManagePartnerWidePolicies';
const API_SRC = resolve(__dirname, '..');

/**
 * Files that mutate a partner-axis table but legitimately do not need the
 * partner-wide capability gate. Every entry carries the reason it is exempt.
 */
const ALLOWED_WITHOUT_CAPABILITY_CHECK: Record<string, string> = {
  'routes/devices/groups.ts': 'legacy org-only API; refuses partner-owned groups (#10521 W2a)',
  'services/deviceGroupDelete.ts': 'data access; gate in routes/groups.ts',
  'services/fleetDesign/apply.ts': 'org-scoped fleet design; never touches org_id IS NULL rows',
  'services/groupMembership.ts': 'system-context evaluator; partner memberships derive from the device organization and eligible partner ownership',
  'services/partnerGroupEvaluation.ts': 'system-context evaluator; materializes partner-group memberships one eligible organization per fresh transaction',
  'services/orgGroupEvaluation.ts': 'system-context queue evaluator for organization groups only: returns before any write when the group has no org_id, and its one update sets evaluated_revision on that organization group',

  // --- flows W05 (#5220) ------------------------------------------------------
  'services/flows/webhook/deliveries.ts': 'W05 (#5220) webhook delivery log (flow_webhook_deliveries): append-only ingress bookkeeping, not partner-wide config. Its only writer is services/flows/webhook/ingest.ts behind the router-auth-exempt POST /api/v1/webhooks/flows/:flowId; there is no AuthContext to gate — every write runs in system context AFTER HMAC/token verification against the flow\'s own secret, and a failed verification writes no row. The partner-wide authority is gated where it is granted: minting/rotating a partner-wide flow\'s secret (services/flows/webhook/secret.ts, partner_wide_forbidden; test secret.test.ts) and enabling a partner-wide flow (services/flows/versions.ts canManagePartnerWidePolicies).',
  'services/wisp/nudgePreferences.ts': 'Wisp W06a: user-scoped row, RLS pins breeze_current_user_id — writes only wisp_nudge_preferences (user_id PK, the caller\'s own row inside their own partner; the policy ANDs breeze_current_user_id() with breeze_has_partner_access) and the worker digest/brief stamps in system context. The partner-wide urgent-capable writer lives in services/wisp/partnerNudgeSettings.ts and is gated on canManagePartnerWidePolicies',
  // --- business calendars (#8973 W4) ------------------------------------------
  'services/ticketRouting/repository.ts': 'data access only; every caller-facing write (routes/tickets/routingRules.ts and the manage_ticket_routing_rules AI tool) goes through services/ticketRouting/service.ts, which gates partner-wide rows on canManagePartnerWidePolicies (selected-access denial pinned in service.test.ts)',
  'services/serviceCatalogService.ts': 'data access only; every caller-facing write goes through routes/tickets/serviceCatalog.ts, which gates partner-wide rows on canManagePartnerWidePolicies via resolveWritePartner (denial pinned in serviceCatalog.test.ts)',
  'services/businessCalendars/repository.ts': 'data access only; every caller-facing write goes through services/businessCalendars/service.ts, which gates partner-wide rows on canManagePartnerWidePolicies (selected-access denial pinned in service.test.ts)',
  // Worker pauses only tighten operational state after an auth failure. Resume
  // follows a successful test in routes/psa.ts, behind partnerWideWriteBlocked
  // (canManagePartnerWidePolicies); neither operation edits ticketing config.
  'services/psaAlertTicketing/pause.ts': 'system auth-error pause; resume is called only by the capability-gated PSA connection test route to lift that pause',
  // Wisp W02 (#9908): worker/system path only — it only ever TIGHTENS a grant
  // (pause/expire) or lifts a pause it set itself; the caller-facing
  // create/refresh/revoke/settings gates live in services/wisp/grants.ts.
  'services/wisp/grantLifecycle.ts': 'worker/system path: only ever TIGHTENS a grant (pause/expire) or restores a pause it caused itself; the caller-facing create/refresh/revoke gates live in services/wisp/grants.ts',
  // Wisp W04 (#9910): a wisp_threads row is the conversation state of ONE
  // grant, not partner-wide configuration pushed into every org.
  'services/wisp/checkIns.ts': 'Wisp check-in timers (#10991) (wisp_check_ins): one grant\'s own reminders on its own thread, not partner-wide config; createCheckIn runs assertWithinCeiling and takes partner, grant and grantor from the ceiling after checking the thread is that grant\'s, cancelCheckIn is keyed by the grant, and the fire / reconcile functions run in system context on the row\'s own ids',
  'services/wisp/checkInRuns.ts': 'Wisp run check-ins W07 (#11496) (wisp_check_ins): status / run_id / cancel_reason compare-and-sets on one existing check-in row, by its own id, in system context, from the fire path (after fireCheckIn verified the grant, thread and grantor) or a settled run that row admitted; never creates a row and never touches partner-wide config',
  'services/wisp/checkInTurn.ts': 'Wisp check-in timers W04 (#10995) (wisp_check_ins): marks the caller\'s own fired check-ins consumed in the chat request context; the only caller is POST /ai/sessions/:id/messages (routes/ai.ts) under the requesting user\'s RLS context, and the UPDATE is keyed on the session\'s own grant and status = fired, so it only flips one grant\'s reminders, never partner-wide config',
  'services/wisp/concerns.ts': 'Wisp W05a triage facts (wisp_concerns / wisp_concern_recipients): per-subject concerns and per-grant recipient state, not partner-wide config; every write runs in system context on ids the caller already authorised (grant-owner routes, chat tools under auth.wispGrant after assertWithinCeiling, the assessment finalizer)',
  'services/wisp/threadLinks.ts': 'Wisp W08 (#9914) thread links (wisp_thread_links): one grant\'s own thread context, not partner-wide config; every add resolves the entity first (caller permission, live ceiling, token scope — services/wisp/entityRefs.ts) and every query is pinned to (partner_id, thread_id) of a thread the caller owns (loadOwnThread / the chat tool\'s own grant)',
  'services/wisp/threadPosts.ts': 'Wisp companion W02a (#10212) thread posts (wisp_thread_posts): one grant\'s own proactive output (brief / nudge / digest), not partner-wide config; the only caller is notifyUser, a worker path in system context that cross-checks thread, grant and grantor before it writes, and every row takes the thread\'s own partner and grant',
  'services/wisp/watches.ts': 'Wisp W05a standing checks (wisp_watches): one grant\'s own rows, not partner-wide config; createWatch runs assertWithinCeiling and stamps grant/owner from the ceiling, deleteWatch is keyed by the ceiling\'s grant, the scheduler functions run in system context',
  'services/wisp/threads.ts': 'per-grant conversation state (one row per wisp_grants id), not partner-wide config; writes run in system context on ids the caller already authorised (validateWispGrantForSession / the grant-owner thread routes), and setThreadFocus is keyed by the ceiling\'s own grant + partner after assertWithinCeiling',
  // --- network_monitors became dual-axis in #5291 W04 ------------------------
  // A partner-wide `network_monitors` row is ALWAYS a compiled artefact of a
  // `network_check` monitor definition — the compiler is its only writer, and
  // every caller-facing create/update/delete path below refuses one outright
  // rather than gating it. So none of these paths can reach a partner-owned row
  // at all, which is a stronger property than passing the capability gate.
  'routes/discovery.ts': 'asset-unlink delete is scoped `networkMonitors.orgId = <asset org>`, which can never match a partner-wide (org_id NULL) row',
  'services/discoveredAssetSiteMove.ts': 'site-move re-attach is scoped `networkMonitors.orgId = <asset org>` (the monitors were captured under the same predicate), which can never match a partner-wide (org_id NULL) row',
  // --- fix_memory (AI Suggested Fixes W1) -----------------------------------
  // Derived aggregate recomputed from fix_outcomes by background system-context
  // jobs (outcome watcher, sweeper, tenant-erasure rebuild). No caller chooses
  // an owner axis: owner is resolved from the fix's own current ownership.
  'services/fixMemory/store.ts': 'derived aggregate written only by background system-context recompute/rebuild from fix_outcomes; its only caller-facing write is retireFixMemory, and routes/fixMemory.ts gates partner-owned rows on canManagePartnerWidePolicies (org rows on canAccessOrg); no caller-chosen owner axis',
  'services/fixMemory/instructions.ts': 'Sole writer of fix_instructions; its only request-path caller, routes/fixMemory.ts, gates every write on canManagePartnerWidePolicies (403 pinned in fixMemory.test.ts).',
  // #5289 — the compiler's only write to monitor_definitions stamps the
  // compiled_* ids and hash back onto a definition its CALLER already loaded
  // and authorised. Every caller-facing write path (create/update/delete) runs
  // the gate in services/monitors/monitorService.ts before compiling, and the
  // compiler never takes an owner axis from a request.
  'services/monitors/conversion/networkChecks.ts': 'Network adoption is org-axis only: caller-visible pending org sources, org access and full governance checks precede ledger writes; partnerId is always null and compiler adoption verifies the definition org',
  'services/monitors/conversion/networkHistory.ts': 'network retirement and reversal require a visible org-owned source, reject site/device ceilings, and scope ledger and definition writes to that organization',
  'services/monitors/monitorCompiler.ts': 'stamps compiled_* provenance on a definition the caller already gated via monitorService',
  // Built-in default monitors: provisions each partner's OWN three monitors
  // once (no policy, no assignment), from createPartner()/the system-scope partner route/API boot —
  // no caller-supplied partner id, never reachable with a partner token's choice
  // of target.
  'services/monitors/builtInMonitors.ts': 'one-time per-partner provisioning of the partner\'s own built-in rows; callers are createPartner(), a requireScope(system) route, and the boot backfill',
  // --- tool_sources / tool_source_tools became dual-axis in #5216 -----------
  // Discovery is a BullMQ job, not a caller-facing write: it loads the source
  // row by id, copies that row's OWN owner axis onto the tools it upserts (the
  // constraint trigger tool_source_tools_owner_guard_trg rejects anything
  // else), and never reads an owner from a request. All FIVE caller-facing
  // mutating routes in routes/toolSources.ts run the
  // `existing.orgId === null && !canManagePartnerWidePolicies(auth)` gate
  // before touching a partner-wide row: PATCH /:id, DELETE /:id, PATCH
  // /:id/tools/:toolId, POST /:id/tools/bulk, and POST /:id/discover (the
  // one enqueue site a caller can reach — added in the same PR that added
  // this allowlist entry, after a review round found it missing).
  'services/deliverableAutoEvidence.ts': 'report_runs gained partner_id in #4247; this file writes a run only for a definition it loaded with `reports.orgId = <deliverable org>` (an org-owned row; a partner-owned report has org_id NULL and never matches), copies the owner axis off that row, and runs in system context for managed evidence — never a partner-owned run, no caller-chosen owner axis',
  // #8167 W03. dispatchEdrAction writes partner-axis rows only as VENDOR-OUTCOME
  // bookkeeping, under system context, keyed by ids off the row the caller was
  // authorized to act on: the connection flips to reauth_required when the
  // vendor rejected the key (what the sync job does), and the action's own
  // tenant records a licence denial. No caller-chosen value reaches either
  // row; the caller-facing config write (PATCH actionsEnabled) is gated in
  // routes/edr/connections.ts by requireEdrPartnerAdmin.
  // #6263 W03a. The publisher writes only a set's version/publish columns and
  // its rules' compile_error, for a set it re-locks FOR UPDATE under the
  // caller's RLS (read-only partner-wide/built-in rows are not lockable). Its
  // only callers are the mutating routes in routes/security/yara.ts, each of
  // which runs `set.orgId === null && !canManagePartnerWidePolicies(auth)`
  // (writeDenial) first; it refuses the built-in set outright.
  'services/yaraBuiltinPackStore.ts': 'boot-only system-scope upsert of THE built-in set (both owners NULL); never reachable from a route or a caller — routes 403 the built-in set (#6263 W03b)',
  'services/yaraRuleSetPublisher.ts': 'writes only version/publish columns + compile_error of a set the caller already passed routes/security/yara.ts writeDenial (canManagePartnerWidePolicies for partner-wide); re-locks FOR UPDATE under the caller RLS; refuses the built-in set',
  'services/edrProviders/actions.ts': 'vendor-outcome bookkeeping only (reauth_required on a rejected key, a licence denial on the acted-on tenant), system context, ids from the authorized row; no caller-chosen value',
  'services/toolSources/discovery.ts': 'background discovery copies the owner axis off the source row it was handed; every caller-facing write in routes/toolSources.ts (PATCH /:id, DELETE /:id, PATCH /:id/tools/:toolId, POST /:id/tools/bulk, POST /:id/discover) runs canManagePartnerWidePolicies() first',
  // --- `users` is dual-axis (shape 4) but these are AUTHENTICATION flows -----
  // They mutate the acting user's own credential/session columns (password
  // hash, MFA secret, passkeys, phone, email verification, last-login), never
  // partner-wide configuration. Authority here is "is this you", not "may you
  // administer the partner".
  'routes/auth/cfAccessRedirectLogin.ts': 'writes the authenticating user\'s own session/login columns',
  'routes/auth/invite.ts': 'user invitation lifecycle; org/partner membership is gated by USERS_INVITE',
  'services/userMoveToOrg.ts': 'the transaction behind routes/userMoveToOrg.ts (#12683 D6): one target\'s memberships, users row, refresh families and human API keys on the caller\'s own partner, never partner-wide config',
  'routes/userMembers/invite.ts': 'member invite and resend, moved out of routes/users.ts (#12683): writes the invitee\'s users row and one partner_users or organization_users membership, never partner-wide config. Callers gate it: routes/users.ts (USERS_INVITE + requireMfa + the full-partner router gate at partner scope) and routes/orgUsers.ts (requireScope(partner) + requireFullPartnerMembership + USERS_INVITE + requireMfa, re-checked under lock)',
  'routes/userMembers/manage.ts': 'member role change, removal and MFA reset, moved out of routes/users.ts (#12683): writes ONE target\'s membership row and account lifecycle state, never partner-wide config. Callers gate it as for routes/userMembers/invite.ts with USERS_WRITE/USERS_DELETE; every write also runs assertNoMembershipOutsideScope',
  'routes/auth/login.ts': 'writes last-login/lockout columns for the authenticating user',
  'routes/auth/mfa.ts': 'writes the acting user\'s own MFA enrolment',
  'routes/auth/passkeys.ts': 'writes the acting user\'s own passkey credentials',
  'routes/auth/password.ts': 'writes the acting user\'s own password hash',
  'routes/auth/ssoLinkCompletion.ts': 'SSO login completion (#4067): stamps the signing-in user\'s own last-login column',
  'routes/auth/phone.ts': 'writes the acting user\'s own phone factor',
  'routes/auth/totpFactor.ts': 'writes the acting user\'s own authenticator-app factor (#10650)',
  'routes/auth/verifyEmail.ts': 'writes the acting user\'s own email-verification state',
  'routes/system.ts': 'platform-admin/system bootstrap surface, gated on isPlatformAdmin',
  'routes/admin/abuse.ts': 'platform-admin abuse containment (suspend/flag), gated on isPlatformAdmin',

  // --- org provisioning: gated on the ORG axis, not the partner axis --------
  // Creating an organization under the partner is `organizations:write` plus
  // orgAccess handling tracked separately (security review §1.1 "adjacent
  // orgAccess gaps": orgs.ts:1345/1459, provisioning). It does not write a
  // partner-owned CONFIG row.
  'routes/agents/mtls.ts': 'agent enrolment touches organizations for cert/tenant bookkeeping, not partner config',
  'routes/partnerApi/provisioning.ts': 'service-principal org provisioning; authority comes from the principal\'s scopes',
  'services/aiToolsOrgs.ts': 'org CRUD tool; org-axis authority, no partner-owned row written',
  'routes/orgSettingsSections.ts': 'writes the settings of the one organization named in the path, under the scope, permission, MFA and caller organization scope of the organization PATCH in orgs.ts; no partner-owned row written',

  // --- integrations / connections owned by the partner but gated elsewhere ---
  'routes/accounting/index.ts': 'QBO/Xero connection lifecycle is gated by its own admin permission set',
  'routes/oauthInteraction.ts': 'records the end-user\'s own OAuth consent grant, not partner configuration',
  'services/mcpConnectionToolListMode.ts': 'the one write sets the display mode of the caller\'s OWN OAuth grants: account_id = the signed-in user is in the UPDATE itself (routes/lifecycle.ts PATCH /me/oauth-clients/:clientId/mcp-tool-list-mode, interactive session required); other users\' grants untouched is pinned in mcpToolListModeRoutes.integration.test.ts. The partner surface of this module is read-only',

  // --- known gaps, tracked; listed so the count cannot silently grow ---------
  // Corrected 2026-09 (site-ceiling gate review): this entry previously read
  // "read-oriented inventory surface; its policy writes delegate to
  // softwarePolicies routes" — false. POST /approve, /deny, /clear DIRECTLY
  // insert/update software_policies (Default Allowlist/Blocklist) and, via
  // ensureDefaultConfigPolicyLink, configurationPolicies/
  // configPolicyFeatureLinks/configPolicyAssignments (lines ~180-235,
  // 397-480, 518-635). It stays exempt from THIS gate for a real reason: both
  // resolveOrgId (writes) and every write call site pass a concrete orgId —
  // resolveOrgId never returns an org-less result, so this route can never
  // create or modify a partner-wide (org_id NULL) row. The write-authority gap
  // this route actually had — a site-restricted org user could still silently
  // mutate org-wide default policies — is closed by the ORTHOGONAL
  // site-ceiling gate (canMutateOrgWideGovernance) added directly to
  // /approve, /deny, /clear.
  // AI script authoring W04 (#5612): the ORG GRANT half of ai_script_policies.
  // Every write sets a concrete org_id (resolveTargetOrgId → auth.orgId or a
  // canAccessOrg-checked ?orgId), so this route can never create or modify a
  // partner-wide (org_id NULL) row; the partner CEILING row has its own route
  // (routes/partnerAiScriptPolicy.ts), gated on canManagePartnerWidePolicies.
  // Enabling the lane is additionally gated at the route: approvals:decide +
  // MFA + a resource-bound ai_script_lane_grant step-up.
  'routes/ai/scriptPolicy.ts': 'org GRANT writes only (org_id always set); partner ceiling gated at routes/partnerAiScriptPolicy.ts — canManagePartnerWidePolicies on the PUT',
  'routes/ai/dataPolicy.ts': 'org override writes only (org_id always set); partner default gated at routes/partnerAiDataPolicy.ts — canManagePartnerWidePolicies on the PUT',
  'services/softwareInventoryDefaultLists.ts': 'the Default Allowlist / Default Blocklist write (#7947): rows are selected and created with orgId = the one organization the caller resolved (resolveOrgId), never org_id NULL, so it can never create or modify a partner-wide row',
  'services/softwareKeepRemoving.ts': 'keep removing / stop removing (#8959 W4a): writes only the Default Blocklist of the one organization the route resolved (resolveOrgId), selected and found or created with orgId = that organization through writeInventoryDefaultLists, never org_id NULL, so it can never create or modify a partner-wide row; the route applies canMutateOrgWideGovernance',
  'services/softwareInventoryPolicy.ts': 'software_policies/configurationPolicies writes here (lifted from routes/softwareInventory.ts) are always org-scoped — resolveOrgId always resolves a concrete org id, so these writes can never create or modify a partner-wide (org_id NULL) row; the site-restricted-user gap is closed separately by canMutateOrgWideGovernance in the route (an AI caller must apply the same gate)',

  // ==========================================================================
  // services/** (walk extended 2026-08-23 — the aiProvider/stripeConnect gate
  // gaps both lived in services the original routes-only walk never saw).
  // Class key: system-context / self-user / org-axis writes have no caller to
  // gate; "gated at <file>" entries are caller-facing services whose EVERY
  // mutating route carries the capability check — the gate lives one layer up,
  // so a NEW ungated route caller of these services will NOT be caught here.
  // ==========================================================================

  // --- system context / background / bootstrap ------------------------------
  'services/abuseSignals/persistence.ts': 'abuse-sweep worker persistence (jobs/abuseSignalsSweep); no tenant request writes partner config',
  'services/abuseSignals/scriptContent.ts': 'abuse-sweep script-host cache, populated only by the system abuse pipeline',
  'services/partnerTrustFraudFlags.ts': 'system-only operator ledger of billing fraud flags (partner_billing_fraud_flags); written by the partner-trust-fraud-flags worker and the platform-admin restore route, never a tenant request',
  'services/inboundEmail/inboundEmailService.ts': 'inbound-mail worker queue state (jobs/inboundEmailWorker); no tenant caller',
  'services/inboundEmail/intake.ts': 'accepted incoming mail that is not finished (mail webhook, mailbox poll, inbound worker); system-only table, no tenant caller',
  'services/llm/llmConfigResolver.ts': 'runtime resolver; only write is the system-context version-CASed credential-error stamp',
  'services/llm/researchEval/runCase.ts': 'dev-only research-eval fixture seeding of a disposable partner/org/agent on a LOCAL database; the CLI refuses unless DATABASE_URL is loopback, RESEARCH_EVAL_ALLOW_WRITES=1 and NODE_ENV != production; never reachable from a request',
  'services/partnerCreate.ts': 'new-partner bootstrap seeds first roles/user/org before any partner capability can exist',
  'services/platformAdminBootstrap.ts': 'startup-only platform-admin bootstrap (index.ts boot path); no tenant route calls it',
  'routes/alerts/rules.ts': 'the only write left (#7626, PATCH /alerts/rules/:id/active) switches a built-in system anchor rule on/off; it refuses an org_id NULL rule with 410 before writing and scopes the UPDATE `alertRules.orgId = <rule org>`, which can never match a partner-wide row',
  'services/patchAlerts.ts': 'patch-job finalizer / reboot sweep creating derived alert artifacts (global built-in templates, org-owned rules) in system context — no tenant caller, same class as policyAlertBridge',
  'services/policyAlertBridge.ts': 'startup event subscriber creating derived alert artifacts in system context',
  'services/oemUpdates/alerts.ts': 'vendor update not-returned monitor and agent result ingest (#11065) creating derived alert artifacts in system context: a global built-in template (both owners NULL) and an org-owned rule for the device org; no tenant caller, no request-supplied owner axis',
  'services/remoteToolAlerts/alerts.ts': 'new remote access tool alerts (#11306), raised after the agent posture submit commits, creating derived alert artifacts in system context: a global built-in template (both owners NULL) and an org-owned rule for the device org; no tenant caller, no request-supplied owner axis',
  'services/builtInAlertRules.ts': 'shared insert-or-return-existing for the built-in anchor rules (#7650), called only by patchAlerts / policyAlertBridge / configComplianceAlertBridge / oemUpdates/alerts / remoteToolAlerts/alerts in system context; always writes an ORG-owned row (org_id = the caller-supplied device org, partner_id never set) — no tenant caller, no request-supplied owner axis',
  'services/configComplianceAlertBridge.ts': 'policy.violation/policy.compliant event subscriber (routed from policyAlertBridge, #6669) creating derived alert artifacts in system context: the one global built-in template (org_id AND partner_id NULL, never partner-owned) and org-owned alert_rules rows stamped with the DEVICE event org_id — no tenant caller, no request-supplied owner axis, same class as policyAlertBridge/patchAlerts',
  'services/stripeConnectService.ts': 'Stripe-signed webhook records provider-side disconnect status; no tenant caller',
  'services/autopay/setupReconciliation.ts': 'system setup reconciliation worker persists provider events; no tenant caller',
  'services/stripeFinancialEventPoller.ts': 'system reconciliation worker persists provider cursor/error state; no tenant caller',
  'services/stripeReversalState.ts': 'system poller and verified Stripe webhook own the provider-authoritative reversal inbox',
  'services/stripeCredentialArchive.ts': 'superseded-credential archive. Every write is made by a SYSTEM-context transition that is itself gated: the archive/erase writes come from savePartnerStripeKey and disconnectPartnerStripe (routes/stripeConnect/index.ts, capability-checked on every handler) and from the revocation sweep, which has no tenant caller at all. The table is never reachable from a request that has not already passed the gate, and its RLS policies additionally require breeze_current_scope() = system, so a partner-scoped write is refused by Postgres regardless.',
  'services/systemScriptLibrary.ts': 'startup-only system script library seed (index.ts boot path); writes is_system rows with org_id/partner_id NULL; no tenant route calls it',
  'services/tenantOffboarding.ts': 'offboarding/erasure lifecycle — the documented system-context exemption class',
  'services/unifi/unifiSyncService.ts': 'UniFi worker sync-run telemetry (jobs/unifiWorker); no tenant route calls the mutator',

  // --- self-user auth/profile columns (authority is "is this you") ----------
  'services/authLifecycle.ts': 'auth/session epoch columns for the acting user only',
  'services/avatarStorage.ts': 'acting user\'s own avatar columns via /me/avatar',
  'services/emailVerification.ts': 'verification-token lifecycle + the authenticating user\'s own columns',
  'services/officeAddin/officeAddinBindings.ts': 'per-user Entra bindings and revocation state, not partner config',
  'services/pendingEmail.ts': 'pending-email state and auth epochs for the acting user only',
  'services/recoveryCodeAuth.ts': 'atomically consumes one recovery code belonging to the authenticating user',

  'routes/userDashboardGroups.ts':
    "writes only the caller's OWN users row (id = auth.user.id in every UPDATE), one dashboard-preference key; never partner-wide config",
  'routes/userListPreferences.ts':
    "writes only the caller's OWN users row (id = auth.user.id in both UPDATEs), one display-preference key; never partner-wide config",
  // --- cross-user credential / account-lifecycle writes on `users` ----------
  // (RMM-QA-166.) Shape 4 again, but the write is per-USER, never partner-wide
  // configuration: these two services set only credential and account-lifecycle
  // columns (mfa_secret/mfa_method/mfa_recovery_codes/phone, password_hash,
  // status/disabled_reason) for ONE target user id, and they hold no partner
  // axis of their own. Same class as the cross-user `users` entries in the
  // routes block above (auth/invite.ts, admin/abuse.ts, system.ts): the
  // authority is "may you administer this USER", and it is carried by the
  // caller-facing routes — routes/users.ts (USERS_WRITE + requireMfa() +
  // getScopedUser tenant resolution) and routes/accessReviews.ts (which DOES
  // gate on canManagePartnerWidePolicies).
  //
  // Gating these on canManagePartnerWidePolicies would be actively WRONG, not
  // merely redundant: the helper is false for `organization` scope
  // unconditionally (partnerWideAccess.ts), and userRoutes carries no
  // requireScope, so an org-scope admin holding USERS_WRITE would lose the
  // ability to reset their own org user's MFA or to remove that user. Same
  // reasoning already recorded for timeSuggestionService.ts and orgArchive.ts.
  'services/mfaFactorReset.ts':
    "clears ONE target user's factor columns and user_passkeys rows; routes/users.ts gates reset with USERS_WRITE + requireMfa + tenant-scoped getScopedUser, and tombstone reinvite with USERS_INVITE + requireMfa + tenant-scoped email visibility. Neutralization callers enforce membership-removal authority. Never writes partner-wide config; gating here would block organization admins from resetting their own users",
  'services/pendingEmailCancellation.ts':
    "clears ONE target user's pending_email/pending_email_requested_at inside the caller's transaction, never partner-wide config. Each caller establishes its own authority first: password reset/change (routes/auth/password.ts, the acting user or a redeemed reset token), status change and membership removal (routes/users.ts, USERS_WRITE/USERS_DELETE + requireMfa + tenant-scoped user), partner suspension (routes/admin/abuse.ts, platform admin), access-review revocation (routes/accessReviews.ts, gated on canManagePartnerWidePolicies), terminal logout and MFA factor reset (services/terminalLogout.ts, services/mfaFactorReset.ts). Gating here would block organization admins and self-service password changes",
  'services/deliberateSignOut.ts':
    "sets users.signed_out_auth_epoch, a number that only goes up, on ONE row: the person who signs out, named by their own verified access token (routes/auth/signOut.ts, services/terminalLogout.ts). It ends that person's own remote desktops. Never partner-wide config; gating here would stop everyone else from signing out",
  'services/mfaAssurance.ts':
    "revokes Office bindings for exactly ONE factor-changing user id in the same transaction as that user's MFA epoch advance; the binding partner_id is only the RLS axis, never caller-selected partner-wide configuration. Self-service and scoped admin factor authority is established by each caller before this primitive",
  'services/userNeutralization.ts':
    "disables ONE orphaned user (status, disabled_reason, password_hash) after their LAST membership is removed, then delegates the factor wipe to mfaFactorReset; both callers are gated one layer up — routes/users.ts DELETE /:id by USERS_DELETE + requireMfa(), routes/accessReviews.ts by canManagePartnerWidePolicies itself. Per-user account lifecycle, never partner-wide config",

  // --- org-axis writes reached via org-gated routes -------------------------
  'services/contacts/compat.ts': 'updates one org\'s legacy billing-contact blob by org id',
  'services/autopay/billingPaymentSettings.ts': 'C4 settings mutators have one HTTP caller, routes/billingPaymentSettings.ts, which checks billing:manage plus canManagePartnerWidePolicies before partner writes; strict schemas reject owner/provenance writes and org attestation',
  'services/invoiceService.ts': 'org billing settings + time-entry billing status, org-axis authority',
  'services/contractHourBlockClose.ts': 'block-hours period close (#8181): flips one org\'s not_billed time entries to contract inside the system billing run / close-out sweep, filtered by the contract\'s org_id — same billing-status class as invoiceService.ts; no caller-facing route, never partner-wide config',
  'services/orgCurrencyService.ts': 'updates the selected organization\'s currency by org id',
  'services/orgImport/index.ts': 'org import creates org-axis rows across the resolved partner under system context; every HTTP entry point requires canManagePartnerWidePolicies, while mutating and CSV/PSA preview routes additionally require organizations:write and sites:write',
  'services/quickSupportOrg.ts': 'quick-support provisioning creates an org-axis container',
  'services/softwareDownloadPolicy.ts': 'writes one org\'s encrypted settings by org id',
  'services/softwarePolicyService.ts': 'flagged table is append-only policy audit evidence, not config',
  // #6960 / #8736. The generated software policy of a `security_agents` feature
  // link. Its owner axis is never caller-chosen: it is COPIED from the config
  // policy the link hangs off (partner-wide config policy → partner-owned row),
  // inside the link-write transaction. syncManagedSoftwarePolicy's only
  // request-path callers are services/configurationPolicy.ts addFeatureLink /
  // updateFeatureLink, reached for a security_agents link only from
  // routes/configurationPolicies/featureLinks.ts (POST + PATCH),
  // services/aiToolsConfigPolicy.ts (`manage_policy_feature_link`) and
  // services/configPolicyCopy.ts (Copy, #12309: an MSP-owned copy), which each
  // refuse a partner-wide config policy without canManagePartnerWidePolicies
  // BEFORE calling them. The monitor-family callers of add/updateFeatureLink
  // currently pass only `monitors` links. The caller set is pinned by
  // services/securityAgents/managedPolicyGenerator.callers.contract.test.ts. The other
  // caller, repairManagedSoftwarePolicies (softwareComplianceWorker), runs in
  // system context and only re-derives rows for links that already exist,
  // again copying the config policy's own axis.
  'services/securityAgents/managedPolicyGenerator.ts':
    'derived write: owner axis copied from the security_agents link\'s config policy, never caller-chosen; request-path callers (routes/configurationPolicies/featureLinks.ts POST/PATCH, services/aiToolsConfigPolicy.ts manage_policy_feature_link, services/configPolicyCopy.ts copyConfigPolicy for an MSP-owned copy) gate partner-wide config policies on canManagePartnerWidePolicies before addFeatureLink/updateFeatureLink reach it; the repair sweep runs in system context over existing links — verify those callers still gate when editing this file',
  'services/timeEntryService.ts': 'technician time/billing records, org/user-axis authority',
  // #4617 W02 customer approval: the gate holds/releases a ticket's own time
  // entries (awaiting_approval <-> not_billed/no_charge) under that ticket's
  // row lock, keyed by entry id on one ticket of one org — never partner-wide config.
  'services/ticketApproval/requests.ts': 'customer approval gate: holds one ticket\'s time entries on its approval request, ticket/org-axis authority — same billing-status class as timeEntryService.ts',
  'services/ticketApproval/decisions.ts': 'customer approval decisions: release, re-hold or write off one ticket\'s held time entries under the ticket lock, ticket/org-axis authority — same class as timeEntryService.ts',
  // W06 (#3900). time_suggestion_decisions carries partner_id purely so the
  // Shape-3 RLS policy has an axis to check; the ROW is per-technician —
  // every write is `user_id = actor.userId` and every read/delete is scoped to
  // the caller's own decisions. Gating it on canManagePartnerWidePolicies would
  // mean only a partner admin could dismiss their own suggestion, which is the
  // opposite of the intent. Same class as timeEntryService.ts above.
  'services/timeSuggestionService.ts': 'per-technician suggestion decisions keyed on user_id (partner_id is only the RLS axis); never partner-wide config',
  // Same class as quickSupportOrg.ts above: provisions the partner's hidden
  // unassigned-device holding org (an org-axis container). It writes no
  // partner-owned config row, and its callers (deploy-key minting) are
  // full-partner-admin surfaces gated at the route.
  'routes/agents/enrollmentDeployKey.ts': 'deploy-key enrollment (#8318 wave D-1): an agent with no user behind it, authenticated by the deploy key itself; claims one use of that key (partner_deploy_keys usage/last-use columns) and writes its `enrolled` ledger row, in system scope, for the key\'s own partner only. Managing keys is gated in services/deployKeys/manage.ts on canManagePartnerWidePolicies',
  'services/unassignedPool/parkedExpiry.ts': 'expired/purged holding-area ledger rows, written by the scheduled expiry and purge jobs (system) and by the expire-by-key incident action, whose route resolves the partner through canManagePartnerWidePolicies',
  'services/unassignedPool/poolOrg.ts': 'holding-org provisioning creates an org-axis container (same class as quickSupportOrg.ts)',
  // #8318 wave 1b — reinstall reattach. device_reattach_intents and
  // device_reattachments are partner-axis tables, but no row is partner-wide
  // config: each names two devices of one partner, and every write runs in
  // system scope behind its own authorization.
  'services/deviceReattach/requestIntent.ts': 'reattach intent creation and admin cancel (system scope): the §8 access rule (./access.ts canActorReattach) gates every request on canManagePartnerWidePolicies for full partner admins and on per-org access + devices:write/delete for technicians, re-read under the holding-area lock',
  'services/deviceReattach/stage.ts': 'phase 1 of the rebind (POST /agents/:id/rebind): the SOURCE agent stages hashes on the ONE intent naming it as source, in system scope, after the §6.4 revalidation re-reads the requester through the §8 access rule',
  'services/deviceReattach/confirm.ts': 'rebind-confirm (confirm-only token): settles the ONE intent the token matches, writes its ledger row and the parked source\'s `reattached` exit, in system scope, after the §6.4 revalidation re-reads the requester through the §8 access rule (canManagePartnerWidePolicies for full partner admins)',
  'services/deviceReattach/expirySweep.ts': 'the per-minute system job (jobs/deviceReattachIntentSweep.ts): expires open intents past their deadline and prunes terminal ones after 30 days; no caller, no partner-wide config',
  'services/deviceReattach/intentStore.ts': 'shared locked reads and state transitions of ONE intent (cancel/expire: discard the staged set, demote its pending certificate), called only by the reattach services and parked housekeeping, which hold the authorization',

  // --- caller-facing, gated at the route layer (verify the gate when editing
  //     these services or adding ANY new route caller) -----------------------
  'services/aiAgents/researchProvisioning.ts': 'system provisioner: inserts the one built-in research baseline per partner (kind research, no caller-chosen fields) the first time research is admitted; every caller-facing edit goes through agentService, which gates partner rows',
  'services/aiAgents/troubleshootProvisioning.ts': 'system provisioner: its only write is one INSERT, inside inSystemDbContext, of the built-in troubleshoot agent with no caller-chosen fields; the partner id comes from the wisp_grants row (ceiling.partnerId), never from a request, and a user PATCH goes through agentService, which gates partner rows. Pinned by the "stays a system-only provisioner" test below',
  'services/aiAgents/agentService.ts': 'gated centrally in services/aiAgents/access.ts (assertAgentWriteAllowed), called before every write',
  // P2-5 (#4192). The promote executor writes the ORG axis ONLY, by
  // construction: the clone it may insert pins `partnerId: null` +
  // `orgId`, and the one UPDATE targets the id of a row it read under
  // `eq(aiAgents.orgId, orgId)` + `.for('update')`. A partner baseline row
  // is READ (locked, as the ceiling) and never written. There is also no
  // caller to gate: it runs only as the effect of an already-approved
  // Tier-3 four-eyes intent, whose own release re-checks the requester's
  // ai_agents:write RBAC.
  'services/aiAgents/supervisedKeyGrant.ts': 'grants one supervised key on the ORG row only (clone pins partner_id NULL; the update targets a row read by org_id); the partner baseline is read-locked as the ceiling, never written',
  // P2-5 (#4192), Task 16. The mirror of the promote executor above, and
  // ORG-axis by the same construction: the one UPDATE targets the id of a
  // row read under `eq(aiAgents.orgId, orgId)` + `.for('update')`, and the
  // partner baseline is read ONLY for its `kind` (pinned through the
  // organization's own partner) and never written — narrowing a partner
  // ceiling is a partner-level decision no automated signal from one org
  // may make. There is no caller to gate and deliberately no RBAC check:
  // auto-demote is ALWAYS ON, fired by the release worker's terminal CAS
  // and the fix-watch phase-2 verdict, and it only ever REMOVES authority.
  'services/aiAgents/supervisedKeyDemote.ts': 'revokes one supervised key from the ORG row only (the update targets a row read by org_id); the partner baseline is read for its kind and never written; always-on automatic path with no caller to gate, and it only ever removes authority',
  'services/aiAgents/managedAutomation.ts': 'seeds/syncs one agent\'s own managed automation; the owner axis is copied verbatim from the ai_agents row, never chosen by the caller, and every entry point (createAgent/updateAgent/disableAgent) has already passed assertAgentWriteAllowed — which throws PartnerWideWriteDeniedError for a partner-owned agent',
  'services/aiAgents/scheduleService.ts': 'gated centrally in services/aiAgents/access.ts (assertAgentWriteAllowed → PartnerWideWriteDeniedError) before every create/update/delete; partner rows additionally require a partner-wide triage agent under auth.partnerId (P2-2, #4189)',
  'services/aiModels/connections.ts': 'createConnection is reached only through connectionRemap.ts (from anthropicConnectionWrites.ts, called only by routes/aiModels/connections.ts, which gates canManagePartnerWidePolicies). Partner-axis only, partner id is always the caller\'s own',
  'services/aiModels/discovery.ts': 'W03 Task 16 (#7601, spec §6): worker-only system-context discovery for ONE connection id from the ai-model-discovery queue (never request input) — upserts DISABLED connection offerings, ages discovery-owned rows, stamps the connection\'s last_discovered_at/discovery_error. Never enables, never touches assignments, never deletes. No route reaches it',
  'services/aiModels/registryCutoverStore.ts': 'per-partner registry gate (W03 Task 6A, W08 #7606): system-context write of the partner\'s own cutover row only, for the one partner id the resolver or a registry writer supplies — never request input',
  'services/aiModels/registryBootstrap.ts': 'W08 (#7606) registry bootstrap: system-context writes pinned to the one partner id the per-partner gate (ensurePartnerCutover) supplies, never request input — creates that partner\'s own offering(s) and partner-level default assignments once, inside the cutover-row transaction; never overwrites an existing row',
  'services/aiModels/offerings.ts': 'enableOffering is reached from offeringWrites.ts (gated at routes/aiModels/offerings.ts: BILLING_MANAGE + canManagePartnerWidePolicies) and the W02/W03 projection. Partner-axis only, every write pinned to input.partnerId',
  'services/aiModels/assignmentWrites.ts': 'partner rows gated at routes/aiModels/assignments.ts (BILLING_MANAGE + canManagePartnerWidePolicies + MFA); org rows are org-scoped overrides gated at routes/aiModels/orgAssignments.ts (ORGS_WRITE + canAccessOrg + MFA) and can never write a partner row (org_id set, offering_partner_id from the org)',
  'services/aiModels/offeringWrites.ts': 'gated at routes/aiModels/offerings.ts (BILLING_MANAGE + canManagePartnerWidePolicies + MFA); partner-axis only, every write pinned to input.partnerId from auth',
  'services/aiModels/gatewayConnections.ts': 'W06 (#7604) gateway connection + manual model writes: partner-axis registry writes pinned to input.partnerId from auth, reached only from routes/aiModels/connections.ts (BILLING_MANAGE + MFA + requirePartnerWide → canManagePartnerWidePolicies, shared.ts) and the env bootstrap (system scope, its own partner); never sets capabilities',
  'services/aiModels/envOpenAiBootstrapStore.ts': 'W06 (#7604) Task 15 env bootstrap: boot-time only (no route reaches it), system context under the partner registry lock, every write pinned to the partner id being bootstrapped from the partner list; creates/re-syncs the env-managed connection + its offering and re-points that partner\'s chat default once (MCP_LLM_PROVIDER=openai-compatible, refused on hosted)',
  'services/aiModels/contextWindowObservation.ts': 'W02 (#11396, spec §3.3): gateway-internal, best-effort write of ONLY the three context_window_observed* columns of the offering whose wire model the endpoint rejected, keyed by the (offeringId, partnerId) pinned on the dispatch grant by connectionFactory.openGatewayGrant from the resolved model — never request input. System context after runOutsideDbContext, atomic compare on id + partner_id + the connection\'s current config_version; never touches enablement, profile, override, prices or updated_at. No route reaches it',
  'services/aiModels/tokenLimitFieldStore.ts': '#13800: gateway-internal, best-effort write of ONLY the two token_limit_field* columns of the offering matching the grant\'s own connection id and wire model (never request input). System context after runOutsideDbContext, compare on the connection\'s current config_version; never touches enablement, prices, capabilities or updated_at. No route reaches it',
  'services/aiModels/offeringVerificationStore.ts':'W06 (#7604) Task 12: worker-only writer of a gateway offering\'s verification record (capabilities), run by the ai-model-discovery verify-offering job under system scope for the job\'s (offeringId, partnerId); the route that queues it (routes/aiModels/offerings.ts /verify) is gated BILLING_MANAGE + MFA + requirePartnerWide. Never enables, never takes caller-supplied capabilities',
  'services/aiModels/connectionSettings.ts':'gated at routes/aiModels/connections.ts (BILLING_MANAGE + canManagePartnerWidePolicies + MFA); partner-axis, pinned to input.partnerId from auth',
  'services/automationRuntime.ts': 'manual trigger gated at routes/automations.ts; webhook path requires the provisioned automation secret',
  // Tool Catalog W06 (#5221): the create_alert writer, moved verbatim out of
  // automationRuntime.ts and shared with the flow `create_alert` built-in.
  'services/alertCreation.ts': 'ORG-axis only by construction: ensureAutomationAlertRule(orgId: string) inserts the per-org template and rule with org_id = that org, target org, and never sets partner_id (pinned in alertCreation.test.ts). Callers pass the device\'s org (automationRuntime.ts) or the flow run\'s org (flow_runs.org_id NOT NULL, shape 1), so a partner-owned flow or automation never writes partner-wide alert config',
  'services/builtinDeploymentPackages.ts': 'ensureBuiltinPackage: routes/huntress.ts + routes/sentinelOne.ts behind requirePartnerManager; ensurePinnedBuiltinPackage: routes/softwareBuiltinPackages.ts behind canManagePartnerWidePolicies + devices.execute + MFA (#6958 D2); refreshPinnedBuiltinPackages: boot task, no caller',
  'services/partnerServicePrincipalKeys.ts': 'gated at routes/partnerServicePrincipals.ts capability check',
  'services/partnerStripe.ts': 'gated at routes/stripeConnect/index.ts — capability check on every handler (#3916)',
  'services/pax8SyncService.ts': 'every /pax8 route passes the global capability middleware in routes/pax8.ts',
  'services/policyEvaluationService.ts': 'partner-policy writes gated at routes/policyManagement/actions.ts; workers are system context',
  'services/scriptClone.ts': 'gated via resolveScriptCloneScope → resolveScriptCreateScope (services/scriptWrite.ts), which calls canManagePartnerWidePolicies before any partner-wide insert',
  // #6008 W01. The scanner is file-local; both gates are one import away.
  'routes/backup/providers.ts': 'every connection write calls requireProviderPartnerAdmin (routes/backup/providerAccess.ts), which calls canManagePartnerWidePolicies and returns 403 + PARTNER_WIDE_WRITE_DENIED_MESSAGE',
  // #8164 W01b — same shape as routes/backup/providers.ts. NOT routes/edr/tenants.ts:
  // it delegates to the service and mutates nothing itself.
  'routes/edr/connections.ts': 'every connection write calls requireEdrPartnerAdmin (routes/edr/access.ts), which calls canManagePartnerWidePolicies and returns 403 + PARTNER_WIDE_WRITE_DENIED_MESSAGE',
  // #8167 W03 PR-B — the push opt-in/out/test routes, same gate.
  'routes/edr/connectionPush.ts': 'every push write calls requireEdrPartnerAdmin (routes/edr/access.ts), which calls canManagePartnerWidePolicies and returns 403 + PARTNER_WIDE_WRITE_DENIED_MESSAGE (connectionPush.test.ts "selected-org partner user -> 403")',
  'services/backupProviders/mapping.ts': 'remapCustomer has one caller, PUT /backup/providers/customers/:id/mapping, which passes requireProviderPartnerAdmin (→ canManagePartnerWidePolicies) before it is reached',
  // #6008 W02. persistVendorSnapshot has exactly one caller, syncConnectionById
  // (jobs/backupProviderSync.ts), invoked only from the backup-provider-sync
  // BullMQ worker under system DB context with no caller and no auth context —
  // it takes a connection id from a job payload/advisory lock, not from a
  // request, and every backupProviderCustomers row it writes takes the
  // connection's OWN partner_id (never a caller-supplied one). The one
  // caller-facing write to this table, remapCustomer, is the entry above.
  'services/backupProviders/persist.ts': 'persistVendorSnapshot runs only inside the backup-provider-sync worker under system context, invoked from a job payload with no caller to gate; it writes each row under the syncing connection\'s own partner_id',
  // #8165 W01b. Mirrors the backup entries: the EDR mapping service is reached only through the gated route; the persist writers run only in the sync worker.
  'services/edrProviders/mapping.ts': 'remapEdrTenant has one caller, PUT /edr/tenants/:id/mapping, which passes requireEdrPartnerAdmin (→ canManagePartnerWidePolicies) before it is reached; autoMapEdrTenants runs only inside the edr-provider-sync worker under system context',
  'services/edrProviders/persist.ts': 'upsertTenants/persistInventory/persistDetections run only inside the edr-provider-sync worker under system context, invoked from a job payload with no caller to gate; every row they write takes the syncing connection\'s own partner_id',
  // #8170 W06.1: the installer-material door. Same shape as persist.ts and mapping.ts.
  'services/edrProviders/installerMaterial.ts': 'persistInstallerOutcomes runs only in the edr-provider-sync worker under system context (job payload, no caller), and writes only the installer_* columns of tenants that run loaded; clearTenantInstallerMaterial is called only from PATCH /edr/connections/:id and PUT /edr/tenants/:id/mapping, both after requireEdrPartnerAdmin (→ canManagePartnerWidePolicies), inside that request\'s transaction',
  // W01a (#5612). cutScriptVersion's only write to `scripts` is
  // `.set({ version, updatedAt })` on a row it just located by id and locked
  // FOR UPDATE — it never reads or writes org_id/partner_id, so it can neither
  // create a partner-wide row nor retarget an org row into one. It is a
  // transaction-internal helper that takes a `tx`, not a request: there is no
  // auth context for it to consult, and adding one would mean threading auth
  // through a function whose whole job is to snapshot a row the caller has
  // already authorized. Every caller is gated, verified by reading each:
  //   - routes/scripts.ts POST / (create), PUT /:id, POST /import/:id
  //     (org-clone) and POST /:id/clone: all four carry
  //     requirePermission(SCRIPTS_WRITE) + requireMfa(); the create path
  //     additionally runs resolveScriptCreateScope and the PUT/DELETE paths
  //     partnerWideScriptWriteError, both of which call
  //     canManagePartnerWidePolicies before a partner-wide row is written.
  //   - services/scriptWrite.ts insertScriptRow: its two callers are that
  //     POST / handler and the bundle importer, and it resolves scope through
  //     resolveScriptCreateScope itself.
  //   - services/scriptClone.ts: gated as its own entry above says.
  //   - services/scriptBundle/index.ts: reached only from
  //     routes/scriptBundle.ts POST /import — requirePermission(SCRIPTS_WRITE)
  //     + requireMfa(), and partnerAvailabilityError (→
  //     canManagePartnerWidePolicies) for availability 'partner'.
  //   - services/systemScriptLibrary.ts: boot-time library sync, run under
  //     runWithSystemDbAccess from index.ts with no request in scope.
  'services/scriptVersions.ts': 'bumps only scripts.version/updatedAt on a row the caller already located and authorized (never org_id/partner_id, so it cannot create or retarget a partner-wide row); a transaction-internal helper with no request auth to consult, and every caller is gated — routes/scripts.ts create/PUT/org-clone/clone behind scripts:write + MFA plus resolveScriptCreateScope / partnerWideScriptWriteError, scriptBundle behind routes/scriptBundle.ts POST /import (scripts:write + MFA + partnerAvailabilityError), systemScriptLibrary is boot-time system context',
  'services/tdSynnexDigitalBridge.ts': 'credential config/test gated at routes/catalog/distributors.ts partnerWideGate; search caches tokens',
  'services/tdSynnexEcExpress.ts': 'credential config/test gated at routes/catalog/distributors.ts partnerWideGate',
  'services/tdSynnexSftpSync.ts': 'credential config/test/sync gated at routes/catalog/distributors.ts partnerWideGate; worker is system context',
  'services/ticketConfigService.ts': 'gated by routes/ticketConfig.ts middleware; org/registration bootstrap paths are system-owned',
  'services/ticketMailbox/connectionService.ts': 'connect/retest/delete gated in routes/tickets/mailboxConnect.ts; polling is worker-owned',
  'services/ticketMailbox/consentSessionService.ts': 'consent start gated in routes/tickets/mailboxConnect.ts; callback consumes its signed session',
  'services/ticketMailbox/markIngestedGmailHandled.ts': 'inbound worker only: records/clears the mark-handled failure code on the same connection generation that ingested the message; the setting itself is written only by the gated PATCH in routes/tickets/mailboxConnect.ts',
  'services/unifi/unifiConnectionService.ts': 'every /unifi route passes the global capability middleware in routes/unifi/index.ts',
  'services/unifi/unifiKeyService.ts': 'key CRUD (#11808 W3) is called only by routes/unifi/keys.ts, mounted behind the global capability middleware in routes/unifi/index.ts; recordKeyResults is the system-context sync worker; get_unifi_status only reads (canManagePartnerWidePolicies in its handler)',

  // --- catalog/accounting data on their own permission sets (precedent:
  //     routes/softwareInstallMethods.ts + routes/accounting/index.ts above) --
  'services/accounting/accountingConnectionService.ts': 'QBO/Xero connection lifecycle, gated by its own admin permission set (recorded exemption)',
  'services/accounting/accountingTenantSelectionStore.ts': 'Xero W02 tenant selection: claims/deletes the partner\'s OWN pending_tenant accounting_connections row. Every caller route passes requireScope(partner,system) + requireAccountingPartnerAuthority (which calls canManagePartnerWidePolicies) + accounting:manage + MFA; the reaper runs in system context. Same recorded exemption as accountingConnectionService.ts',
  'services/accounting/accountingMappingService.ts': 'accounting_entity_mappings is integration external-ref data, not a partner-wide policy table; every write route in routes/accounting/index.ts passes requireScope(partner,system) + requireMfa() + requireMappingWrite (per-entity-type admin permission), and workers/erasure run under system context',
  'services/accounting/accountingInvoicePush.ts': 'same accounting_entity_mappings rows as accountingMappingService above, for the invoice entity type; the manual/bulk push routes pass requireScope(partner,system) + requireMfa() + INVOICES_WRITE, and the accounting-sync worker runs under system context',
  'services/accounting/accountingInvoiceLink.ts': 'the "link this invoice" answer to the same rows (#15344), called by the push route only: requireScope(partner,system) + requireMfa() + accounting:manage + INVOICES_WRITE. Every read and write carries the partner id, and the row is locked and re-checked first',
  'services/accounting/accountingInvoiceOutbox.ts': 'the invoice half of the same accounting_entity_mappings rows as accountingPaymentPush.ts below (#15344): what an issue or a void owes is written inside the invoiceService/quoteAcceptService transactions, which are already gated, and by the accounting-sync worker and its sweep under system context. The one call on a request path (oweInvoiceVoid after a manual push) sits behind the push route\'s requireScope(partner,system) + requireMfa() + INVOICES_WRITE. Every write carries the partner id',
  'services/accounting/accountingPaymentPull.ts': 'QBO-signed webhook / system-context CDC backstop writes payment mapping rows and invoice_payments; there is no tenant caller to gate — the connection is resolved by id or realm fingerprint and every write carries that connection\'s (integration_id, partner_id), enforced by the composite FK (mirrors the Stripe webhook precedent)',
  'services/accounting/accountingPaymentPush.ts': 'worker-driven outbound half of the same accounting_entity_mappings rows as accountingPaymentPull.ts above; there is no tenant caller to gate — the request helpers run inside invoiceService/stripeReconcile/stripeReversalState transactions that are already gated, the coordinator runs under system context from the accounting-sync worker, and every write carries the connection\'s (integration_id, partner_id) enforced by the composite FK',
  'services/catalogImageStorage.ts': 'catalog item images on the catalog permission set; partner-scope routes only',
  'services/catalogService.ts': 'catalog items/prices/bundles on the catalog permission set; partner-scope routes only',
  'services/pax8CatalogService.ts': 'pax8 catalog-item import on the catalog permission set; credentials live behind /pax8\'s global gate',

  // --- org lifecycle (org lifecycle wave 2, #4074) --------------------------
  'services/orgMerge.ts': 'org_merge_events writes run under system context from the merge engine; the HTTP surface is gated by routes/orgMerge.ts\'s requireScope(partner,system) + requireOrgWrite + MFA with partner ownership and a fresh raw partner-member selection check for both merge participants — not a partner-wide policy table. Every write is already scoped to orgs the caller could act on individually; gating on canManagePartnerWidePolicies would incorrectly block partner members with plain org-write access from merging orgs they already manage.',
  'services/orgArchive.ts': 'archive/restore writes run under system context from the org-lifecycle service; the HTTP surface is gated by routes/orgArchive.ts\'s requireScope(partner,system) + requireOrgWrite + MFA, partner ownership of the target, AND the caller\'s own partner_users.org_ids selection (partnerMemberMayReachOrg, fail-closed for org_access=none) — organizations is not a partner-wide policy table. Every write is scoped to one org the caller may manage; gating on canManagePartnerWidePolicies would incorrectly block partner members with plain org-write access from archiving or restoring an org they already manage.',
  // --- partner sending domains (spec 2026-09-17 W02) -----------------------
  'services/emailDomains/domainRelease.ts': 'releaseSendingDomainsForPartner has no caller-facing surface at all: it is invoked only by cascadeDeletePartner and finalizePartnerOffboarding, both of which run in system context on a partner already being destroyed, and it takes the partner id from those functions rather than from any request. It writes exactly two things — an outbox row and provider_domain_id = NULL — and creates no partner-owned configuration, so there is no partner-wide policy decision for canManagePartnerWidePolicies to gate.',
  'services/emailDomains/sendingDomainService.ts': 'the partner-wide gate for every caller-facing sending-domain write lives one layer up, in routes/partnerSendingDomains.ts, which calls canManagePartnerWidePolicies on all six mutating routes; this service takes the partner id from the verified auth context its route passed, never from request input, and its remaining callers are the platform-admin routes (already behind platformAdminMiddleware + requireMfa) and the sending-domains worker, which has no caller at all',
  // --- reports became dual-axis (org XOR partner) in #3198 W01 --------------
  // Partner-owned definitions are created/updated/deleted ONLY through
  // routes/reports/core.ts (and generated through runs.ts), both of which call
  // canManagePartnerWidePolicies. Every writer below is org-axis by
  // construction: it sets or matches a concrete, non-null org_id.
  'services/reportRunNow.ts': 'writes the run of a definition that its caller has already authorized, and that definition\'s lastGeneratedAt; it copies the owner axis off the loaded row and changes no configuration. routes/reports/runs.ts answers 404 for a partner-owned definition unless canManagePartnerWidePolicies(auth); the generate_report tool (services/aiToolsFleet.ts) loads org-owned definitions only (aiReportDefinitionAccess)',
  'routes/reports/recipientRestamp.ts': 'moves only the execution stamp of a definition whose recipients its caller has just changed; the update runs after resolveReportOwnerAuthority(auth, owner, \'write\') in routes/reports/helpers.ts, which refuses a partner-owned definition unless canManagePartnerWidePolicies(auth), and its callers (the recipient writers) refuse a partner-owned definition before any write',
  'routes/reports/recipients.ts': 'recipient writers refuse a partner-owned definition with 409 partner_owned_report before any write; the only reports write (legacy emailRecipients cleanup in /recipients/convert) is keyed on the resolved non-null org_id',
  'services/aiAgents/narrativeReport.ts': 'system-authored weekly AI narrative: inserts with org_id = run.org_id and updates WHERE org_id = run.org_id — never a partner-owned row, no caller-facing surface',
  'services/aiAgents/fleetDesignReport.ts': 'system-authored Fleet Design: inserts with org_id = run.org_id and updates WHERE org_id = run.org_id — never a partner-owned row, no caller-facing surface',
  'services/managedEvidenceDefinitions.ts': 'provisions the org\'s managed evidence definition with a concrete org_id (#5784); never partner-owned',
  'services/portal/reportsSelfService.ts': 'customer-portal self-service: inserts portal definitions with the portal org_id and updates a definition it loaded by org_id + portal_self_service; partner-owned rows are never portal-visible (spec 3.5)',
  'services/reportSeries/reconcile.ts': 'the multi-org report reconciler writes only ORG-owned series children: inserts carry a concrete org_id from the eligible target set, updates key on id + org_id + series_id, and reports_series_child_shape_chk forbids a partner-owned child. Its callers are services/reportSeries/store.ts (every entry point gated by canManagePartnerWidePolicies through requireSeriesPartner) and the schedule worker gate / repair sweep (system context, no caller)',
  'services/emailDomains/domainSync.ts': 'the sending-domain state machine runs only inside the sending-domains BullMQ worker, under system DB scope, with no caller and no auth context: it takes a domain id from a job payload, advances that ONE row between provider-observed statuses, and creates no partner-owned configuration. Every caller-facing create/update/delete of partner_sending_domains goes through routes/partnerSendingDomains.ts, which carries the canManagePartnerWidePolicies gate',
  'services/migrationWindows.ts': 'system sweep and admin-gated close: every caller-facing write of migration_windows / migration_window_orgs goes through routes/migrationWindows.ts, whose open and close routes carry the canManagePartnerWidePolicies gate (open is further owner-only and step-up bound); the remaining writer is the migration-window-sweep worker under system scope, with no caller',
  // Ticket import framework (#8313 W4, spec 2026-10-19 §5.5 "Write gate").
  // The six ticket_import_* tables are partner-axis with no org owner: the
  // whole feature is partner-wide, so the gate is at the routes, which all run
  // callerPartner() (routes/ticketImports/shared.ts → canManagePartnerWidePolicies)
  // before any service call; create, edit and mappings are further owner-only.
  'services/ticketImport/sourceStore.ts': 'called only from the gated routes/ticketImports (sources.ts, runs.ts), every one of which passes callerPartner() (canManagePartnerWidePolicies) first; create/edit/mappings are also owner-only',
  'services/ticketImport/runLedger.ts': 'the ticket-import worker\'s writes (run cursor and counters, the per-source ledger, issue rows) under a partner-scoped context with no caller, and the stalled-run sweep (system scope, fails runs with no sign of life, no caller); every caller-facing write of these tables is gated in routes/ticketImports (callerPartner → canManagePartnerWidePolicies)',
  'services/ticketImport/runStore.ts': 'called only from the gated routes/ticketImports/runs.ts (start, cancel, fail-on-enqueue), every one of which passes callerPartner() (canManagePartnerWidePolicies) first',
  // Partner Entitlements W1 (#9907). partner_entitlements rows are COMMERCIAL
  // facts, not partner-wide configuration: a partner must never write them, so
  // canManagePartnerWidePolicies (which a partner admin passes) is the wrong gate.
  'services/entitlements.ts': 'commercial entitlement facts written only in system context by the platform-admin route routes/admin/entitlements.ts (platformAdminMiddleware + requireMfa) and, from W2, the billing/licence writers; no partner-scoped caller ever reaches these write primitives',
  // Preview features per partner (#13604). Only a platform administrator switches a
  // preview on or off for a partner, so canManagePartnerWidePolicies is the wrong check.
  'services/partnerFeaturePreviews.ts': 'preview grants are written only in system context by the platform-admin routes in routes/admin/previewFeatures.ts (platformAdminMiddleware + requireMfa); no partner-scoped caller reaches these writes',
};

/**
 * Tables whose `partner_id` is NOT ownership, so a write to them is never a
 * partner-wide configuration write. Each entry needs a reason; keep this tiny.
 */
const NON_OWNERSHIP_PARTNER_ID_TABLES: Record<string, string> = {
  auditLogs:
    'append-only audit trail (#7696): partner_id is attribution on partner-scoped (org_id NULL) events, stamped by the writer from the request — no caller ever edits or "owns" an audit row, and UPDATE/DELETE are revoked + trigger-blocked',
};

/** Table export names whose rows can be partner-owned (org_id absent or nullable). */
function partnerAxisTableNames(): string[] {
  const names: string[] = [];
  for (const [exportName, value] of Object.entries(schema)) {
    if (exportName in NON_OWNERSHIP_PARTNER_ID_TABLES) continue;
    if (!value || typeof value !== 'object') continue;
    if (!is(value as never, PgTable)) continue;
    let columns: Record<string, { notNull: boolean }>;
    try {
      columns = getTableColumns(value as never) as unknown as Record<string, { notNull: boolean }>;
    } catch {
      continue;
    }
    const orgId = columns.orgId;
    const partnerId = columns.partnerId;
    if (partnerId && (!orgId || !orgId.notNull)) names.push(exportName);
  }
  return names.sort();
}

function collectSourceFiles(): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (!full.endsWith('.ts')) continue;
      if (full.endsWith('.test.ts') || full.endsWith('.d.ts')) continue;
      files.push(full);
    }
  };
  walk(join(API_SRC, 'routes'));
  walk(join(API_SRC, 'services'));
  return files.sort();
}

/** Tables this file passes to `.insert()` / `.update()` / `.delete()`. */
function mutatedTables(source: string, tableNames: string[]): string[] {
  return tableNames.filter((table) =>
    new RegExp(`\\.(insert|update|delete)\\(\\s*${table}\\s*[,)]`).test(source)
  );
}

describe('partner-wide write coverage (security review 2026-08-16 §1.1)', () => {
  const tableNames = partnerAxisTableNames();

  it('derives a non-trivial partner-axis table set from the live schema', () => {
    // Guards the guard: if the derivation silently returns [] (a schema import
    // shape change, a Drizzle upgrade), every assertion below passes vacuously.
    expect(tableNames.length).toBeGreaterThan(30);
    expect(tableNames).toContain('customFieldDefinitions');
    expect(tableNames).toContain('partnerServicePrincipals');
    expect(tableNames).toContain('patchPolicies');
    expect(tableNames).toContain('authenticatorPolicies');
    expect(tableNames).toContain('alertTemplates');
    expect(tableNames).toContain('clientAiPromptTemplates');
  });

  // 30s, not the 5s default. Both cases below synchronously read every .ts
  // under src/routes and src/services (~1,100 files — see collectSourceFiles
  // above; the scan is deliberately NOT the whole of src). That is ~2s when
  // this file runs alone, but under a full-suite run it has been observed at
  // 13.6s — over the default, so the job fails on a TIMEOUT that says nothing
  // about partner-wide write safety. #3928 (80b498ece) grew the scan ~2.5x by
  // extending it from routes/** to services/**, which moved this from
  // comfortable to borderline.
  //
  // The timeout is the only thing raised here: the scan and its assertions are
  // unchanged, so a real violation still fails exactly as before.
  it('every caller-facing partner-axis write site consults the capability helper', () => {
    const violations: string[] = [];

    for (const file of collectSourceFiles()) {
      const source = readFileSync(file, 'utf8');
      const tables = mutatedTables(source, tableNames);
      if (tables.length === 0) continue;

      const rel = relative(API_SRC, file);
      if (rel in ALLOWED_WITHOUT_CAPABILITY_CHECK) continue;
      if (source.includes(CAPABILITY_FN)) continue;

      violations.push(`${rel} mutates ${tables.join(', ')} without calling ${CAPABILITY_FN}()`);
    }

    expect(
      violations,
      `Partner-wide write sites missing the ${CAPABILITY_FN}() gate.\n` +
        'Add the gate (403 + PARTNER_WIDE_WRITE_DENIED_MESSAGE), or, if the write genuinely ' +
        'cannot touch a partner-owned row, add the file to ALLOWED_WITHOUT_CAPABILITY_CHECK ' +
        'with a reason.\n' +
        violations.join('\n')
    ).toEqual([]);
  }, 30_000);

  // Same full-tree scan, same reasoning as above.
  it('the allowlist has no stale entries', () => {
    // A file that stopped mutating partner-axis tables (or moved) must leave the
    // allowlist, or the exemption silently outlives the code it excused.
    const stillMutating = new Set(
      collectSourceFiles()
        // Membership materializers write org-owned child rows of partner groups.
        // Their documented exemption remains live while those child writes exist,
        // even though they never mutate a partner-owned definition itself.
        .filter((file) => mutatedTables(readFileSync(file, 'utf8'),
          [...tableNames, 'deviceGroupMemberships', 'groupMembershipLog']).length > 0)
        .map((file) => relative(API_SRC, file))
    );

    const stale = Object.keys(ALLOWED_WITHOUT_CAPABILITY_CHECK).filter((rel) => !stillMutating.has(rel));
    expect(stale, `Remove these from ALLOWED_WITHOUT_CAPABILITY_CHECK: ${stale.join(', ')}`).toEqual([]);
  }, 30_000);

  // The exemption above holds only while these stay true, so they are asserted
  // rather than left to the reason string (#11084).
  it('services/aiAgents/troubleshootProvisioning.ts stays a system-only provisioner', () => {
    const rel = 'services/aiAgents/troubleshootProvisioning.ts';
    const source = readFileSync(join(API_SRC, rel), 'utf8');

    // One write, an INSERT, and it sits inside the system-scope callback.
    expect(source.match(/\.(insert|update|delete)\(\s*\w+/g)).toEqual(['.insert(aiAgents']);
    const systemScope = source.indexOf('return inSystemDbContext(');
    expect(systemScope).toBeGreaterThan(-1);
    const insertAt = source.indexOf('.insert(aiAgents');
    expect(insertAt).toBeGreaterThan(systemScope);
    expect(insertAt).toBeLessThan(source.indexOf("'troubleshootProvisioning.ensure'"));

    // The pattern above sees only builder calls. Raw SQL or an upsert would be a
    // second write, and an upsert could overwrite a partner's existing row.
    expect(source).not.toMatch(/\.execute\(|onConflictDoUpdate|\.set\(/);

    // No request-derived values reach this file: it never sees an auth context.
    expect(source).not.toMatch(/\bAuthContext\b|\bauth\.|from 'hono'/);

    // The only caller is the Wisp launcher, not a route, and it passes the
    // context's partner id, which the coordinator takes from the grant row.
    const callers = collectSourceFiles()
      .filter((file) => readFileSync(file, 'utf8').includes('ensureTroubleshootAgent('))
      .map((file) => relative(API_SRC, file));
    expect(callers.sort()).toEqual(['services/aiAgents/troubleshootProvisioning.ts', 'services/wisp/specialistLaunchers.ts']);
    expect(readFileSync(join(API_SRC, 'services/wisp/specialistLaunchers.ts'), 'utf8'))
      .toContain('ensureTroubleshootAgent(ctx.partnerId)');
    const coordinator = readFileSync(join(API_SRC, 'services/wisp/coordinator.ts'), 'utf8');
    expect(coordinator.match(/SPECIALIST_LAUNCHERS\[/g)).toHaveLength(1);
    expect(coordinator).toMatch(/SPECIALIST_LAUNCHERS\[input\.kind\]\(\{[^}]*partnerId: ceiling\.partnerId,/);
  }, 30_000);

  it('every allowlist entry documents why it is exempt', () => {
    const undocumented = Object.entries(ALLOWED_WITHOUT_CAPABILITY_CHECK)
      .filter(([, reason]) => reason.trim().length < 20)
      .map(([rel]) => rel);
    expect(undocumented).toEqual([]);
  });

  it.each(['routes/alertTemplates/templates.ts', 'routes/alertTemplates/rules.ts'])(
    '%s cannot mutate partner-axis tables after retirement',
    (rel) => {
      const source = readFileSync(join(API_SRC, rel), 'utf8');
      expect(mutatedTables(source, tableNames)).toEqual([]);
      expect(source).toContain('legacyAlertingGone');
    },
  );

  it('the surviving write sites from the 2026-08-16 review carry the gate', () => {
    // Named explicitly so a regression on any ONE of them is a clearly-labelled
    // failure rather than an anonymous line in the sweep above.
    const fixed = [
      'routes/customFields.ts',
      'routes/authenticator.ts',
      'routes/updateRings.ts',
      'services/aiToolsPolicyPrereqs.ts',
      'routes/clientAi/adminTemplates.ts',
      // Alert-template writes were retired; their absence is checked above.
      'routes/partnerServicePrincipals.ts',
    ];

    for (const rel of fixed) {
      const source = readFileSync(join(API_SRC, rel), 'utf8');
      expect(source.includes(CAPABILITY_FN), `${rel} lost its ${CAPABILITY_FN}() gate`).toBe(true);
    }
  });
});
