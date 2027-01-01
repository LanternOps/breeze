import { createHash } from 'node:crypto';
import * as Sentry from '@sentry/node';
import type { Context } from 'hono';
import { API_VERSION } from '../version';
import { pgErrorCode } from '../utils/pgErrors';
// TYPE-ONLY on purpose — erased at build time, so this adds no runtime import
// edge. See setConnectTimeoutClassifier below for why that matters.
import type { ConnectTimeoutDiagnosis } from './postgresConnectTimeout';
import {
  TUNNEL_HOST_ROUTE_LABEL,
  UNMATCHED_ROUTE_LABEL,
  safeMatchedRouteLabel,
} from './safeRequestLabel';
import {
  isRegisteredSentryEventCode,
  type SentryEventCode,
} from './sentryEventCodes';

// SQLSTATE 42501 (insufficient_privilege) is what forced row-level security
// raises when `breeze_app` writes a row that fails a policy's WITH CHECK clause
// (INSERT, or an UPDATE whose post-image violates the policy). Tagging it
// (rather than leaving it buried in the message) makes a spike of cross-tenant
// write denials filterable in Sentry — a breach attempt or an RLS regression.
//
// Scope note: this only catches WITH-CHECK *write* denials. RLS USING-clause
// denials on reads/updates/deletes silently *filter* rows (0 rows, no SQLSTATE)
// — that was the actual #1375 class (`users.last_login_at` froze) and it does
// NOT surface here. Those need their own guards (withSystemDbAccessContext +
// the contextless-write proxy guard from #1380); this tag is complementary.
const RLS_DENY_SQLSTATE = '42501';

let initialized = false;

/**
 * #3022 CONNECT_TIMEOUT classifier, injected at boot rather than imported.
 *
 * This module is imported by ~120 others, `db/index.ts` among them. A static
 * import back to the classifier therefore pulls it — and the event-loop monitor
 * behind it — into the module graph of everything that merely reports an error,
 * including the DB module itself. That measurably slowed module evaluation and
 * pushed `db/requestDatabasePool.test.ts` (a hard 15s budget on a dynamic
 * `import('./index')`) over its timeout. Inverting the dependency keeps
 * `services/sentry` a leaf, matching how the metrics recorders are wired
 * (`setBackupMetricsRecorder`, `setS1MetricsRecorder`, …).
 *
 * Unset means "not wired yet" — the tags are simply omitted, never guessed.
 */
type ConnectTimeoutClassifier = (err: unknown) => ConnectTimeoutDiagnosis | null;
let connectTimeoutClassifier: ConnectTimeoutClassifier | null = null;

export function setConnectTimeoutClassifier(classifier: ConnectTimeoutClassifier | null): void {
  connectTimeoutClassifier = classifier;
}

const ALLOWED_TAG_NAMES = new Set([
  'method',
  'route_template',
  'pg_code',
  'rls_deny',
  'user_id',
  'scope',
  'org_id',
  // Sourced alert ownership: a bounded kind and the local workload row UUID.
  'ownerKind',
  'ownerRef',
  'partner_id',
  'psa_connection_id',
  'psa_provider',
  'stripe_reconcile_stage',
  // Restore-point ledger ingest (#4757): a closed set of literals written at
  // fixed call sites ('tenant_mismatch', 'write_failed', 'call_site'); never an id.
  'restore_point_ingest',
  // Autopay failures: local row UUIDs and bounded enum/phase labels only.
  'billing_notice_id',
  'billing_notice_kind',
  'autopay_method_id',
  'autopay_phase',
  'attempt_id',
  'schedule_id',
  'return_identity',
  // Which phase of Checkout-session revocation produced the alert —
  // 'request' (intent/sibling request), 'expire' (the sweep's provider call),
  // 'blocked' (terminal-unrepaired) or 'charged_repair' (the session was paid
  // after we asked for it to die). A closed four-value set of string literals
  // written at fixed call sites in stripeSessionRevocation.ts; it carries no
  // tenant, invoice or session identifier. Without the allowlist entry the
  // scrubber drops it and the alerts arrive indistinguishable from each other.
  'stripe_revocation_stage',
  // BREEZE-X: a `dbWriteExpectingRows` 0-row warning is only triageable if the
  // call site (`cas_label`) and the state the row was already in
  // (`prior_status`) survive the scrubber. Both are enum-ish and bounded by
  // construction — `cas_label` is a hardcoded string literal at each call
  // site, `prior_status` comes from a closed status set folded with the
  // stale-command reaper's `timedOutBy` marker (services/commandCasDiagnostics.ts)
  // and falls back to a sentinel for anything unrecognised. Neither carries a
  // tenant, device, or command identifier.
  'prior_status',
  'cas_label',
  // #5283: `metric_anomaly_stage_stalled` is only actionable if the operator
  // can see WHICH detection stage is stuck — a stalled `baseline` (the heavy
  // metric_rollups scan) and a stalled `incidents` (a small collapse over
  // metric_anomalies) have completely different causes and fixes. Closed
  // 5-value set (METRIC_ANOMALY_STAGES), written as string literals; carries no
  // tenant, device, or host identifier. `org_id` is separately allowlisted
  // above and is what scopes the alert to a tenant.
  'metric_anomaly_stage',
  // The stage at which the start-up policy pass failed ('connect', 'session',
  // 'lock', 'affinity', 'routines', 'list', 'call', 'config', 'start' or
  // 'unknown'). A closed set of string literals written in
  // db/policyPredicatePass.ts and at its launch in index.ts; carries no
  // tenant, table or host identifier. Without it the scrubbed event would not
  // say which step failed.
  'policy_pass_stage',
  // #3022: a Postgres CONNECT_TIMEOUT is already tagged `pg_code:CONNECT_TIMEOUT`,
  // but that alone says nothing about WHY — the driver reports the identical
  // error whether the handshake failed or this process was simply never
  // scheduled to run the socket callbacks. These two split that bucket in
  // Sentry. Both are closed sets by construction (see ConnectTimeoutCause and
  // bucketEventLoopLag); neither carries a tenant, device, or host identifier.
  'connect_timeout_cause',
  'event_loop_lag_bucket',
  // #3759: the device cascade warns in two situations an operator must be able
  // to tell apart — it could not read the caller's prior `lock_timeout` back
  // (so the bound stays in force instead of being restored), or the parent row
  // lock matched no row (so the cascade ran under the old child-first ordering,
  // the exact race the lock exists to close). `scrubEvent` deletes `message`,
  // `logentry` and `extra` from every event, so without this the warning
  // arrives as a contentless, ungroupable blank. Closed two-value set, written
  // as string literals at both call sites; carries no tenant or device id.
  'device_deletion_warning',
  // #3214: the pool-health watchdog's verdict is the ONLY part of its report
  // that can survive to Sentry — `scrubEvent` deletes `message`, `logentry` and
  // `extra` from every event, so an unallowlisted verdict would arrive as a
  // contentless, ungroupable blank. It is also the field that decides the
  // operator's action: `pool-degraded` means restart the API, and
  // `database-unreachable` means explicitly do not. Closed 5-value set
  // (DB_POOL_HEALTH_VERDICTS plus the `check-failed` self-report); carries no
  // tenant, device, or host identifier.
  'db_pool_health_verdict',
  // #6452: the Redis memory watchdog's used_memory/maxmemory ratio, rounded to
  // a whole percent. `scrubEvent` deletes `message`, `logentry` and `extra`
  // from every event, so without this the alert would say only "Redis memory
  // is high" with no number attached — the thing an operator actually needs to
  // decide how urgent raising REDIS_MAXMEMORY is. Bounded 0-100 (int), carries
  // no tenant, device, or host identifier.
  'redis_memory_ratio',
  // #3517: the global body-limit gate's 413s carry the carve-out RULE that
  // matched and its configured byte ceiling. `body_limit_rule` is the closed
  // `BodyLimitRule` union (middleware/bodyLimit.ts) and `body_limit_max_size` is
  // a hardcoded constant from that same table — neither is caller-controlled,
  // and neither contains a raw request path, tenant, device or host identifier.
  // Without them the event arrives contentless: `scrubEvent` deletes `message`,
  // `logentry` and `extra`, so the rule label is the only thing that makes the
  // cluster groupable and actionable.
  'body_limit_rule',
  'body_limit_max_size',
  // #4514: the AI session cap alarm fires when EVERY in-memory session is
  // mid-turn, so LRU can evict nothing and MAX_ACTIVE_SESSIONS is exceeded.
  // `scrubEvent` deletes `message`, so without this the event says only that it
  // happened — and a single-request blip is then byte-identical to a manager
  // wedged at several times its cap, which is exactly the distinction that
  // decides whether to page. Closed four-value set from
  // `bucketSessionOvershoot` (services/streamingSessionManager.ts); the raw
  // count would be unbounded cardinality, and the bucket carries no tenant,
  // device or session identifier.
  'ai_session_cap_bucket',
  // BREEZE-18: the required `captureMessage` discriminator. `scrubEvent`
  // deletes `message`, `logentry` and `extra` from every event, so before this
  // existed any captureMessage that happened not to carry one of the tags above
  // shipped a completely EMPTY event — Sentry grouped 11,466 of them into one
  // untriageable issue, 95% of its recent events carrying zero tags at all.
  // Every entry above it is the same lesson relearned per incident; this one
  // closes the class. Bounded by construction: the value is a string literal
  // from the closed SENTRY_EVENT_CODES registry (services/sentryEventCodes.ts),
  // type-enforced by `tsc` and re-checked at runtime, so it can never carry a
  // tenant, device, host or path.
  'event_code',
  // Set by the outbound event throttle (createEventThrottle) on the first event
  // it lets through after holding others back: a bucketed count ('1-9',
  // '10-99', '100-999', '1000+') of what Sentry did NOT receive for that
  // signature. Without it a throttled issue's event count reads as "rare" when
  // the condition is in fact constant. Four literal values, so bounded.
  'throttled_prior',
  // #3836/D4: a refused official-manifest asset (binarySync) is reported as an
  // exception whose descriptive message the scrubber deletes, so the production
  // issue could not say WHICH asset was refused — and the INTENDED case
  // (unsigned darwin artifacts, pending signed macOS releases) was therefore
  // indistinguishable from a real trust regression. `binary_component` is the
  // hardcoded component name from the only two call sites that can reach this
  // report: `registerFromOfficialManifest` is invoked with exactly "agent" and
  // "watchdog". The "backup", "helper" and "user-helper" components go through
  // registerLocalBinaries, which never refuses an asset and never reports here;
  // `release_asset_name` is a RELEASE ARTIFACT filename — a build output name
  // like `breeze-agent-windows-amd64.exe`, bounded by the release matrix and
  // carrying no tenant, device, org or host identifier; `manifest_refusal_reason`
  // is a closed set derived from the thrown error's CLASS (never its message
  // text, which is unbounded and interpolates the offending values).
  'binary_component',
  'release_asset_name',
  'manifest_refusal_reason',
  // #4262: binarySync's release fetches now run through the SSRF-guarded
  // helper, and all three of its catch sites deliberately FAIL OPEN — a
  // transient resolver blip must not take boot down. That makes the Sentry
  // event the only durable record that a refusal happened, and `scrubEvent`
  // deletes `message`, so without these two tags it arrives as a contentless
  // blank: the operator learns an exception occurred but not that the SSRF
  // guard fired, which is the difference between "GitHub had a bad day" and
  // "something is resolving api.github.com to an internal address".
  // `release_sync_failure_reason` is a closed 2-value set derived from the
  // error CLASS (never its message, which interpolates the offending host);
  // `release_sync_context` is one of four hardcoded call-site literals.
  // Neither carries a tenant, device, host or resolved IP — the addresses stay
  // in the server-side log line only.
  'release_sync_failure_reason',
  'release_sync_context',
  // #1379/BREEZE-9: `attachWorkerObservability` sets this tag on every worker —
  // twice, in fact: on the per-job isolation scope (so anything captured DURING
  // a job inherits it) and again on the `failed` listener. It is a closed set of
  // hardcoded worker-name literals passed to attachWorkerObservability; no
  // tenant, device or host identifier.
  //
  // Chronology matters here, because it explains a two-day-old regression rather
  // than an original defect. `3c92c07cd` (2026-07-25, #2786) added the
  // processFn patch that put `worker` on the per-job scope, and it WORKED:
  // `git show a50769487^:apps/api/src/services/sentry.ts` has no tag filtering
  // at all. Two days later `a50769487` (2026-07-27, #2843, security wave 7)
  // introduced this allowlist and silently dropped `worker` on the way out. So
  // the BREEZE-9 fix was live for two days and has been inert since — the
  // hardening regressed it, and nothing failed to say so.
  //
  // The diagnosis in jobs/workerObservability.ts is therefore correct but
  // incomplete, not wrong: the `failed` listener genuinely does fire outside job
  // execution, which is why the processFn patch was needed. This allowlist gap
  // is a second, later defect stacked on top of it.
  //
  // Its two neighbours there are deliberately NOT allowlisted: `jobName` is
  // bounded but redundant with `worker` for triage, and `jobId` is a BullMQ
  // per-job counter — unbounded by construction, exactly the high-cardinality
  // tag the captureMessage doc comment warns against.
  'worker',
  // oauth/log.ts: a closed set of ERROR_IDS constants. Its doc says Sentry
  // groups OAuth warnings by this tag; until it was listed here every one of
  // them collapsed into a single "Error: [redacted]" issue (BREEZE-4D).
  'errorId',
  // Set by fix/sentry-worker-job-failures (#3912), which deliberately does not
  // touch this file. Inert until that lands — an allowlist entry only ever
  // preserves a tag something else sets, so listing it early cannot leak
  // anything. `worker_failure_reason` is a closed set of hardcoded labels from
  // a classifier function (`desktop_stop_pending`,
  // `desktop_intent_already_released` today), never derived from job data; it
  // is what separates "the agent was offline for a second" from a real fault.
  'worker_failure_reason',
  // Also #3912. `patch_reconcile_stage` is a closed 4-value set
  // (recovered | stalled | enqueue_failed | sweep_failed) written as string
  // literals at four call sites in enqueueScanResults
  // (jobs/patchSchedulerWorker.ts) — without it those four captures are
  // distinguishable only by bundle line number, which changes every build.
  // `patch_reconcile_repeat` is a BUCKETED streak length (1 | 2-4 | 5-9 | 10+),
  // bucketed precisely so a long-running reconcile loop cannot turn a counter
  // into unbounded tag cardinality. Neither carries a tenant, device or job id.
  'patch_reconcile_stage',
  'patch_reconcile_repeat',
  // #9632: closest-wins patch scheduling. `patch_scheduler_stage` is a closed
  // 2-value set (closest_wins_resolve_failed | closest_wins_winner_unschedulable)
  // and `update_ring_stage` a closed 1-value set (device_count_failed), all
  // string literals at fixed call sites in jobs/patchSchedulerWorker.ts and
  // routes/updateRingsHelpers.ts. No policy, ring, tenant or device id: those
  // stay in the console line next to each capture.
  'patch_scheduler_stage',
  'update_ring_stage',
  // #4137: `dispatch-backup` is a one-shot (`attempts: 1`) because Phase 3 of
  // processDispatchBackup commits per-target child `backup_jobs` rows, so a
  // retry duplicates them. Two consequences of that trade are things an
  // operator must be able to see, and scrubEvent deletes message/logentry/extra
  // and rewrites the exception value to '[redacted]' — so this tag is the ONLY
  // part of either capture that reaches Sentry. Closed set of two string
  // literals written at their call sites in jobs/backupWorker.ts:
  // 'redelivery-refused' (a whole backup run was deliberately dropped rather
  // than duplicated) | 'undelivered-settle-failed' (the fast cleanup of
  // provably-unsent rows failed, so they wait on the stale reaper instead).
  // Carries no tenant, device or job identifier.
  'backup_dispatch_issue',
  // #8022: why a device command dispatch was refused, as the closed
  // `CommandDispatchRefusal` union (services/commandQueue.ts) — the dispatch
  // seam's refusal codes plus 'cancelled' — or the literal 'unclassified'.
  // The refusal's `error` text interpolates ids and never reaches Sentry, so
  // without this tag a refusal report carries no reason at all.
  // Carries no tenant, device or command identifier.
  'command_dispatch_refusal',
  // These were being passed to captureMessage and silently dropped — the same
  // defect as `worker`, found by auditing every tag key against this list
  // rather than trusting that a passed tag arrives.
  //
  // `mobile_device_id_source` is the TypeScript union `'signed-claim' | 'header'`
  // (middleware/mobileDeviceBlocked.ts) — it says whether the caller's device id
  // came from a signed token claim or a legacy header, which is what decides
  // whether the fleet needs re-registration or the token issuer is at fault.
  // `mobile_registration_reason` carries two disjoint closed unions from
  // routes/mobile.ts: 'displace-insert-conflict' | 'upsert-guard-matched-no-row'
  // on the conflict path, and 'foreign-blocked-row' |
  // 'unverified-installation-claim' on the fallback path. Both are declared
  // unions, never interpolated, and neither carries a user or device id.
  //
  // Both are named specifically rather than `source` / `reason`. The allowlist
  // is keyed by NAME, so a generic key would hand a free pass to any future
  // caller that reaches for the same obvious word with an unbounded value —
  // `reason` being the single most likely name for a raw error string.
  'mobile_device_id_source',
  'mobile_registration_reason',
  // `'agent' | 'reconcile'` (services/backupResultPersistence.ts) — which
  // ingestion path reported the result. Not redundant with `event_code`: the
  // same drop can arrive from either path and they fail for different reasons.
  'backup_result_source',
  // #3530: which command-result handler swallowed a failure after its command
  // row was already terminal. Closed set of literals from
  // services/commandResultHandlers.ts ('sensitive_data_result', 'cis_result',
  // 'discovery_mark_failed'); command/agent IDs stay out by design.
  'command_result_phase',
  // BREEZE-A/#3218: the derived `${file}.${fn}` attribution for a held DB
  // context. Structurally bounded — parseOpenerFrame builds it from a matched
  // stack frame's source basename and stripped function name, and deliberately
  // omits line numbers so an unrelated edit above the call site cannot fork the
  // issue. This is the ONLY attribution that reaches Sentry for a held context:
  // scrubEvent deletes `message`, so the label baked into the message text
  // (formatHeldContextWarning) never arrives either.
  //
  // Its sibling `dbContextLabel` is NOT allowlisted, deliberately. It is
  // caller-supplied `withDbAccessContext({ label })` typed as bare `string` and
  // threaded through helpers like agentWs's runWithAgentOrgDbAccess(label, …),
  // so proving every current and future path passes a hardcoded literal is a
  // real sweep, not a glance. Unproven means not allowlisted.
  'dbContextOpener',
  // #4343: which table a retention sweep left a backlog on. Without it every
  // `retention_backlog_remaining` event from all nine call sites collapses into
  // one issue reading "a retention job is behind" — scrubEvent deletes
  // `message`, so the table baked into the warning text never arrives either.
  //
  // Structurally bounded, and checked: every caller passes one of eight
  // hardcoded table literals (`agent_logs`, `device_change_log`,
  // `device_event_logs`, `device_ip_history`, `snmp_metrics`,
  // `device_reliability_history`, `user_risk_scores`, and mlOutputRetention's
  // three-literal `PrunedTable['table']` union). Per-run detail that is NOT
  // bounded — eventLogRetention's org id — is deliberately kept out of this tag
  // and goes only to the console line, which is not scrubbed.
  'retentionTarget',
  // The AI billing calls (services/aiCostTracker.ts) are deliberately
  // FAIL-OPEN, so the only thing separating "billing said no" from "billing
  // never answered" is this tag. Its value is either an HTTP status rendered
  // from `Response.status` (a 3-digit number) or one of two hardcoded literals
  // — `transport_error` (fetch rejected: DNS, socket, timeout) and `none` (the
  // failure happened before any request was made). Bounded by construction and
  // carrying no tenant, partner, URL or credential; `scrubEvent` deletes
  // `message` and `extra`, so without it a deduction that quietly dropped
  // platform-funded spend is indistinguishable from one that succeeded.
  'ai_billing_http_status',
  // #3922: how many `llm_egress_events` rows the in-process audit queue shed
  // during one DB outage. An integer produced by the recorder's own arithmetic
  // (`queue.length - LLM_EGRESS_QUEUE_LIMIT`) — no tenant, org, host or session
  // identifier can reach it. Allowlisted rather than left in the message text
  // because `scrubEvent` deletes `message`, and "the audit trail has gaps" is
  // not actionable without knowing whether that means five rows or fifty
  // thousand. Cardinality is bounded in practice by the throttle: at most one
  // event per outage.
  'llm_egress_dropped',
  // WHICH AI budget reservation TTL the expiry sweep fired on. A closed
  // two-literal union produced by the sweep's own arithmetic (`active_ttl` /
  // `indeterminate_ttl`) — no org, reservation or amount can reach it; those go
  // only to the console lines, which are not scrubbed. Allowlisted because
  // `scrubEvent` deletes `message`, and the two cases need different responses:
  // `active_ttl` means dispatches are dying before they settle, while
  // `indeterminate_ttl` means the provider's outcome never became known.
  'ai_budget_expiry_reason',
  // #4143: which CONTAINER produced the event. Since the api/worker role split
  // (#4086) a droplet in split mode runs two processes off the same image,
  // same DSN, same release — so an event from the worker was indistinguishable
  // from one served on the request path, and "is this the scheduler or the
  // API?" (the first question asked in both #3022 and #3214) could not be
  // answered from Sentry at all. Set once at init from `breezeRole()`, whose
  // return type is the closed union `'all' | 'api' | 'worker'`; anything else
  // in BREEZE_ROLE is folded to `all` by that function, so this tag is a
  // 3-value set by construction and carries no tenant, device or host.
  'breeze_role',
  // #4828: every `captureException` in the accounting sync path
  // (accountingInvoicePush.ts, accountingMappingService.ts) tagged `service`,
  // `invoiceId`/`mappingId`/`partnerId`/`remoteEntityId` — none of which were
  // allowlisted (the camelCase keys had no allowlisted equivalent at all, not
  // even a snake_case one, and `service` itself was never added). `scrubEvent`
  // deletes `message`/`extra`/`logentry`, so every one of these best-effort
  // failure reports has been arriving as a near-contentless event since the
  // pattern was introduced — on-call could see a sync failed but not which
  // invoice, mapping, or partner.
  //
  // `service` is the hardcoded module-name literal at each call site
  // (`'accountingInvoicePush' | 'accountingMappingService'` today) — a closed
  // set by construction, never interpolated, carrying no identifier.
  //
  // `invoice_id` and `accounting_mapping_id` follow the same precedent already
  // set by `org_id`/`partner_id`/`user_id` above: unbounded UUID primary keys,
  // allowed specifically for tenant/record-scoped triage, never raw message
  // text. `remote_entity_id` is the analogous id on the QuickBooks side (the
  // provider's own record id for the pushed invoice/customer/item) — also an
  // opaque identifier, not free text, and length-capped like every tag by
  // `isBoundedTagValue`.
  //
  // `breeze_entity_type` is the closed 2-value union `'org' | 'catalog_item'`
  // from `SyncMappedEntityInput` (accountingMappingService.ts) — which kind of
  // entity a sync failure was for; bounded by construction, carries no
  // identifier.
  //
  // `remote_sync_token` is QuickBooks' optimistic-concurrency version counter
  // for the pushed entity — a short numeric string (`'0'`, `'1'`, `'3'`, …),
  // not free text. It is specifically the value the "QuickBooks accepted the
  // sync but Breeze failed to record it — do not retry; contact support to
  // reconcile" failure path in accountingMappingService.ts hands off: manual
  // reconciliation needs to know which version Breeze last observed, not just
  // which record. No tenant, device, or host identifier.
  'service',
  'invoice_id',
  'accounting_mapping_id',
  'remote_entity_id',
  'breeze_entity_type',
  'remote_sync_token',
  // Phase D2 (QuickBooks payment push). The same defect as #4828 above, in the
  // payment path: every `captureException` in `accountingPaymentPush.ts`,
  // `accountingSyncWorker.ts` and `accountingReconcileWorker.ts` was tagging
  // camelCase keys with no allowlisted equivalent, so `buildSafeTags` dropped
  // all of them and `scrubEvent` had already deleted `message`/`extra`. The
  // call sites now write these; `sentry.test.ts` pins all three files against
  // this list so the next one cannot regress silently.
  //
  // Record-scoped opaque UUIDs, exactly the `invoice_id`/`accounting_mapping_id`
  // precedent above — never free text, and length-capped by `isBoundedTagValue`:
  // `invoice_payment_id` (the `invoice_payments` row a push/delete is for),
  // `accounting_connection_id` (which QuickBooks connection a reconcile run was
  // for — a partner can reconnect under a new id, so `partner_id` alone cannot
  // separate the runs) and `accounting_audit_resource_id` (the audit write's
  // subject; polymorphic per its `resourceType`, or the literal `'none'` when
  // the event has no resource, e.g. the unresolved-delete drop; the sentinel is
  // the literal `none`).
  'invoice_payment_id',
  'accounting_connection_id',
  'accounting_audit_resource_id',
  // #6082: `accounting_entity_id` is `SyncMappedEntityInput['breezeEntityId']`
  // (accountingSyncWorker.ts's `sync-mapping` terminal-failure path) — the same
  // record-scoped opaque UUID precedent as `invoice_id`/`accounting_mapping_id`
  // above, never free text, length-capped by `isBoundedTagValue`.
  'accounting_entity_id',
  // Closed sets by construction, each written as a string literal or read off a
  // typed union at the call site; none carries a tenant, device or host id:
  // `accounting_job_type` is the `AccountingSyncJobData['type']` union
  // (push-invoice | void-invoice | push-payment | delete-payment),
  // `accounting_error_code` is the AccountingInvoicePushErrorCode /
  // AccountingPaymentPushErrorCode union (never the error's message, which
  // interpolates provider text), `accounting_trigger` is the reconcile job's
  // trigger union (webhook | sweep | manual), `accounting_reconcile_phase` is
  // three literals in the sweep (its two passes plus sweep.reapPendingTenants),
  // and `accounting_audit_action` is the
  // `accounting.payment.*` audit actions — the push path's (pushed | deleted |
  // delete_unresolved | orphan_retained) plus the pull path's (pulled |
  // reversed | adopted | diverged | removed_remotely, #5126).
  'accounting_job_type',
  'accounting_error_code',
  'accounting_trigger',
  'accounting_reconcile_phase',
  'accounting_audit_action',
  // A small integer rendered as a string (or the literal `unknown` when the
  // stamp that would have produced it failed). It is what separates "a delete
  // just started failing" from "this one has been stuck for a day" on the
  // PAYMENT_DELETE_ALERT_EVERY_ATTEMPTS cadence — the whole reason that event
  // is throttled rather than raised every try. Bounded: a push row retires at
  // PAYMENT_PUSH_MAX_ATTEMPTS, and a delete row's counter only ever reaches the
  // low thousands before an operator has to intervene.
  'sync_attempts',
  // Intuit's numeric fault code off a failed QuickBooks call (`'5010'`,
  // `'6000'`, `'610'`, or the literal `none`). `scrubEvent` deletes
  // `message`/`extra`, so without it every QuickBooks rejection arrives as an
  // indistinguishable "the sync failed" — and the code is exactly what separates
  // a stale token (retry) from a business-validation refusal (an operator has to
  // fix something). A closed set by construction: Intuit's published fault
  // codes, parsed as `\d{1,6}` and never free text. The fault's `Message` and
  // `Detail` are deliberately NOT tagged — `Detail` names the offending
  // customer and amount, and it never leaves the server log.
  'qbo_fault_code',
  // #3860: which translation key `tApi` could not resolve. By convention keys
  // are hardcoded `ns:dotted.path` literals at the call site, which keeps the
  // set bounded — `tApi` types `key` as `string`, so this is a convention, not
  // a type-level guarantee: never build a key from tenant or user data. Carries
  // no tenant, device, or host id.
  'i18n_key',
  // PR #5695 review finding 1: `outcomeForFailure`'s `sentryWorthy` flag was
  // computed in run.ts and then dropped at the call site — every genuinely
  // unexpected Graph failure (graph_response_invalid, graph_request_timeout,
  // graph_transport_failed, graph_license_required, graph_not_found,
  // graph_response_too_large, the refusal codes) degraded silently to
  // `last_status='error'` with no alert. (#9394 later took graph_request_timeout
  // out of that set: it is retried on the BullMQ ladder and, if it outlasts it,
  // recorded on the row as `error` without a per-run Sentry event.) `m365_sync_domain` is the closed
  // `M365SyncDomain` union and `m365_sync_failure_code` is the closed
  // `M365SyncCallFailureCode` union — both string-literal unions from
  // services/m365Sync/types.ts / m365ControlPlane/readActionService.ts, never
  // interpolated. `org_id` (already allowlisted above) scopes the alert to a
  // tenant; neither new tag carries a vault ref, credential, or tenant secret.
  'm365_sync_domain',
  'm365_sync_failure_code',
  // W03 AI model registry (#7601, PR #7700 review S1/S2/S4): a billing-path
  // failure (unrecorded settlement, failed agent-run settlement, an
  // unreserved credit debit that did not land) is only recoverable if the
  // operator can find the row. `scrubEvent` deletes message/extra, so the ids
  // must ride as tags. Record-scoped opaque UUIDs, the same precedent as
  // `invoice_id` / `accounting_mapping_id` above — never free text:
  // `ai_reservation_id` = ai_budget_reservations.id, `ai_invocation_id` = the
  // first ai_invocations.id of the call (the debit's idempotency key suffix),
  // `ai_agent_run_id` = ai_agent_runs.id.
  'ai_reservation_id',
  'ai_invocation_id',
  'ai_agent_run_id',
  // #9451 / #7717: the keyed credit debit outbox. `ai_credit_debit_id` =
  // ai_credit_debits.id (opaque UUID, what /admin/ai-billing re-drives by);
  // `ai_credit_debit_source` is the enum 'compute' | 'invocation'. The two
  // counts are the sweep's operator-backlog alert: small integers.
  // (three counts: failed debits, dead settlements, stale undelivered debits)
  'ai_credit_debit_id',
  'ai_credit_debit_source',
  'ai_failed_credit_debits',
  'ai_dead_pending_settlements',
  'ai_stale_undelivered_credit_debits',
  // AI chargeback W10 (#7608): the UTC billing month ('YYYY-MM-01') of a
  // monthly close that failed or found expired usage — with `org_id`, the key
  // an operator needs to find the ai_usage_charge_runs slot. A date, one value
  // per month, written only by jobs/aiChargebackWorker.ts. Named specifically
  // rather than `period_start` for the same reason as the mobile pair above:
  // the allowlist is keyed by NAME.
  'ai_charge_period_start',
  // Tool Catalog W04 (#5219): the flow runner. Every flow capture carries the
  // run it is about, because `scrubEvent` deletes message/extra and a flow
  // failure with no ids cannot be found again. `flow_id` = flows.id and
  // `flow_run_id` = flow_runs.id are local row UUIDs (the `schedule_id` /
  // `attempt_id` precedent); `flow_site` is a hardcoded string literal at each
  // call site (e.g. 'reconciler.enqueue', 'runEvents.publish'), the
  // `cas_label` precedent. None carries free text, a device or host id.
  'flow_id',
  'flow_run_id',
  'flow_site',
  // A stored schedule that cannot be evaluated (`schedule_not_evaluable`): the
  // row cannot be found without them, because `scrubEvent` deletes the message.
  // `schedule_kind` and `schedule_fault` are the closed unions of
  // services/unevaluableScheduleReport.ts; `schedule_row_id` is that row's local
  // UUID (the `schedule_id` precedent). None carries stored text.
  'schedule_kind',
  'schedule_row_id',
  'schedule_fault',
]);
// Isolation diagnostics carry only local UUIDs and closed server labels. Keep the generic
// names unavailable to unrelated callers, and never admit report paths or agent prose.
const ISOLATION_DIAGNOSTIC_PHASES = new Set([
  'isolation_heartbeat_block', 'isolation_report_dropped', 'isolation_allowlist_fallback',
  'isolation_result_ignored', 'isolation_verify_tamper', 'isolation_secret_unavailable',
  'isolation_outcome_publish',
]);
const ISOLATION_DIAGNOSTIC_REASONS = new Set([
  'stdout_missing', 'stdout_oversize', 'stdout_not_json', 'identity_schema',
  'identity_mismatch', 'episode_mismatch', 'transport_timeout',
]);
const ISOLATION_UUID_TAGS = new Set(['deviceId', 'isolationId', 'incidentId', 'incidentActionId', 'commandId', 'agentId']);
const LOCAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isDiagnosticTag(key: string, value: unknown, tags: Record<string, unknown> | undefined): boolean {
  if (key === 'backup_job_id') return typeof value === 'string' && LOCAL_UUID.test(value);
  if (tags?.phase === 'assist_revisions') {
    return key === 'phase' || (key === 'deviceId' && typeof value === 'string' && LOCAL_UUID.test(value));
  }
  if (!(typeof tags?.phase === 'string' && ISOLATION_DIAGNOSTIC_PHASES.has(tags.phase))
    && !(typeof tags?.isolationId === 'string' && LOCAL_UUID.test(tags.isolationId))) return false;
  if (typeof value !== 'string') return false;
  if (ISOLATION_UUID_TAGS.has(key)) return LOCAL_UUID.test(value);
  if (key === 'phase') return ISOLATION_DIAGNOSTIC_PHASES.has(value);
  if (key === 'reason') return ISOLATION_DIAGNOSTIC_REASONS.has(value);
  if (key === 'source') return value === 'configuration' || value === 'builder';
  return false;
}
const UNSAFE_TAG_CHARACTERS = /[/?#\r\n]/;
const SAFE_STRUCTURAL_NAME = /^[A-Za-z_$<][A-Za-z0-9_.$<>:[\] ]{0,127}$/;

function isBoundedTagValue(value: unknown): value is string | number | boolean {
  if (!['string', 'number', 'boolean'].includes(typeof value)) return false;
  const serialized = String(value);
  return serialized.length <= 128 && !UNSAFE_TAG_CHARACTERS.test(serialized);
}

function isSafeRouteTemplateTag(value: unknown): value is string {
  if (value === UNMATCHED_ROUTE_LABEL || value === TUNNEL_HOST_ROUTE_LABEL) return true;
  if (typeof value !== 'string') return false;
  const c = { req: { routePath: value } } as unknown as Context;
  return safeMatchedRouteLabel(c) === value;
}

function pickAllowedTags(
  tags: Record<string, unknown> | undefined,
): Record<string, string | number | boolean> {
  const picked: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(tags ?? {})) {
    if (!ALLOWED_TAG_NAMES.has(key) && !isDiagnosticTag(key, value, tags)) continue;
    if (key === 'route_template') {
      if (isSafeRouteTemplateTag(value)) picked[key] = value;
      continue;
    }
    if (isBoundedTagValue(value)) picked[key] = value;
  }
  return picked;
}

function rebuildSafeFrame(frame: Record<string, unknown>): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  if (
    typeof frame.function === 'string' &&
    SAFE_STRUCTURAL_NAME.test(frame.function)
  ) {
    safe.function = frame.function;
  }
  if (
    typeof frame.module === 'string' &&
    SAFE_STRUCTURAL_NAME.test(frame.module)
  ) {
    safe.module = frame.module;
  }
  for (const numericKey of ['lineno', 'colno'] as const) {
    const value = frame[numericKey];
    if (Number.isSafeInteger(value) && Number(value) >= 0) {
      safe[numericKey] = value;
    }
  }
  if (typeof frame.in_app === 'boolean') safe.in_app = frame.in_app;
  return safe;
}

function rebuildSafeException(
  exception: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!Array.isArray(exception?.values)) return undefined;

  const values = exception.values.map((rawValue) => {
    const value =
      rawValue && typeof rawValue === 'object'
        ? rawValue as Record<string, unknown>
        : {};
    const type =
      typeof value.type === 'string' && SAFE_STRUCTURAL_NAME.test(value.type)
        ? value.type
        : 'Error';
    const rebuilt: Record<string, unknown> = { type, value: '[redacted]' };
    const stacktrace =
      value.stacktrace && typeof value.stacktrace === 'object'
        ? value.stacktrace as Record<string, unknown>
        : undefined;
    if (Array.isArray(stacktrace?.frames)) {
      rebuilt.stacktrace = {
        frames: stacktrace.frames.map((frame) =>
          rebuildSafeFrame(
            frame && typeof frame === 'object'
              ? frame as Record<string, unknown>
              : {},
          ),
        ),
      };
    }
    return rebuilt;
  });

  return { values };
}

function setCallerTags(
  scope: { setTag: (key: string, value: string | number | boolean) => unknown },
  tags: Record<string, string> | undefined,
): void {
  for (const [key, value] of Object.entries(tags ?? {})) {
    if (
      (ALLOWED_TAG_NAMES.has(key) || isDiagnosticTag(key, value, tags)) &&
      key !== 'route_template' &&
      isBoundedTagValue(value)
    ) {
      scope.setTag(key, value);
    }
  }
}

/** Rebuild safe event surfaces before an event leaves the process. Exported for test. */
export function scrubEvent<T extends Record<string, any>>(event: T): T {
  const mutableEvent = event as Record<string, any>;
  mutableEvent.request =
    typeof mutableEvent.request?.method === 'string'
      ? { method: mutableEvent.request.method }
      : undefined;
  delete mutableEvent.transaction;
  delete mutableEvent.breadcrumbs;
  delete mutableEvent.contexts;
  mutableEvent.tags = pickAllowedTags(mutableEvent.tags);
  delete mutableEvent.message;
  delete mutableEvent.logentry;
  delete mutableEvent.extra;
  mutableEvent.exception = rebuildSafeException(mutableEvent.exception);
  mutableEvent.user =
    typeof mutableEvent.user?.id === 'string' &&
    isBoundedTagValue(mutableEvent.user.id)
      ? { id: mutableEvent.user.id }
      : undefined;
  return event;
}

/**
 * #3077: the same rebuild for TRANSACTION events, which `beforeSend` never sees.
 *
 * `@sentry/core` dispatches the two hooks by event type — `beforeSend` for error
 * events, `beforeSendTransaction` for transactions — so `scrubEvent` above ran on
 * exactly half the outbound traffic. Meanwhile `requestDataIntegration()` is a
 * default node integration whose `processEvent` fires on EVERY event type and
 * copies the request header bag verbatim into `event.request.headers`; the SDK's
 * own `SENSITIVE_KEY_SNIPPETS` deny list (which would have caught `x-api-key`)
 * is only applied on the span-attribute path, not to the event body. So a
 * sampled transaction on an api-key route shipped a live `brz_` credential with
 * no error involved at all — and `.env.example` ships
 * `SENTRY_TRACES_SAMPLE_RATE=0.1`, so sampling is on for anyone who copies it.
 *
 * This deliberately does NOT reuse `scrubEvent`: that one deletes `contexts`,
 * and a transaction event without `contexts.trace` is invalid — reusing it would
 * silently disable tracing rather than secure it. Instead `contexts` is narrowed
 * to `trace` alone, which is the field the event format requires and the only one
 * carrying no host or tenant detail (`nodeContextIntegration` fills the rest with
 * server metadata).
 *
 * `event.spans[].data` is left alone: those attributes already pass through the
 * SDK's `filterKeyValueData` + `SENSITIVE_KEY_SNIPPETS` in
 * `httpHeadersToSpanAttributes`, so header values arrive pre-redacted there.
 */
export function scrubTransactionEvent<T extends Record<string, any>>(event: T): T {
  const mutableEvent = event as Record<string, any>;
  // Same allowlist rebuild as scrubEvent: drops headers, url, query_string and
  // the request body in one move rather than denying known-bad header names.
  mutableEvent.request =
    typeof mutableEvent.request?.method === 'string'
      ? { method: mutableEvent.request.method }
      : undefined;
  delete mutableEvent.extra;
  delete mutableEvent.breadcrumbs;
  const trace = mutableEvent.contexts?.trace;
  mutableEvent.contexts = trace ? { trace } : undefined;
  mutableEvent.tags = pickAllowedTags(mutableEvent.tags);
  mutableEvent.user =
    typeof mutableEvent.user?.id === 'string' &&
    isBoundedTagValue(mutableEvent.user.id)
      ? { id: mutableEvent.user.id }
      : undefined;
  return event;
}

/**
 * The `breeze_role` tag value (#4143).
 *
 * Deliberately re-derived from `process.env.BREEZE_ROLE` here instead of
 * importing `breezeRole()` from `config/env`. This module is imported by ~120
 * others including `db/index.ts` (see setConnectTimeoutClassifier above for the
 * incident that established the rule), and `config/env` is not a leaf: it reads
 * ~40 `process.env` values into module-scope `export const`s, so importing it
 * from here would both grow this module's graph and pull that env SNAPSHOT
 * forward to whenever anything first reports an error.
 *
 * The duplication is intentional and pinned: `sentry.breezeRole.test.ts`
 * asserts this function agrees with `breezeRole()` over every input class,
 * including the unrecognised-value fallback, so the two cannot drift apart
 * silently. Unlike `breezeRole()` this one does NOT warn on an unrecognised
 * value — that warning is the config layer's job and is already emitted once
 * at boot; repeating it from the Sentry layer would add nothing.
 */
export function sentryBreezeRoleTag(): 'all' | 'api' | 'worker' {
  const raw = (process.env.BREEZE_ROLE ?? '').trim().toLowerCase();
  if (raw === 'api' || raw === 'worker') return raw;
  return 'all';
}

/**
 * Group key for the outbound event throttle. Built from the SCRUBBED event:
 * exception values are all '[redacted]', so the throw site (type plus the
 * full stack, transaction and route) and the bounded discriminator tags are what tell two
 * failures apart. Exported for test.
 */
export function eventThrottleSignature(event: Record<string, any>): string {
  const fingerprint = Array.isArray(event.fingerprint) ? event.fingerprint.filter((p: unknown) => p !== '{{ default }}') : [];
  if (fingerprint.length) return `fp:${fingerprint.join('|')}`;
  const tags = event.tags ?? {};
  const parts: string[] = [
    String(event.level ?? 'error'), String(tags.event_code ?? ''), String(tags.worker ?? ''), String(tags.errorId ?? ''),
    String(event.transaction ?? ''), String(tags.route_template ?? ''),
  ];
  for (const value of Array.isArray(event.exception?.values) ? event.exception.values : []) {
    // ALL frames, not just the innermost: a PostgresError / DrizzleQueryError has the
    // same innermost frames for every DB failure in the process, so the callers are
    // what separate unrelated errors. Still stable for a true storm (same stack).
    const frames: Record<string, unknown>[] = Array.isArray(value?.stacktrace?.frames) ? value.stacktrace.frames : [];
    parts.push(
      String(value?.type ?? ''),
      normalizeThrottleMessage(value?.value),
      ...frames.map(f => `${f.function ?? '?'}:${f.lineno ?? ''}:${f.colno ?? ''}`),
    );
  }
  // Hash so the key stays small however long the stack or transaction name is.
  return createHash('sha1').update(parts.join('\u0000')).digest('hex');
}

/** Collapse ids so a storm with varying values still shares one key. */
function normalizeThrottleMessage(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/"[^"]*"|'[^']*'/g, '?')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '?')
    .replace(/\d+/g, '?');
}

/**
 * Process-wide safety net under every error event, after scrubbing. Call sites
 * are expected to bound themselves (see sentryThrottle.ts), but one that does
 * not — a worker capturing a permanent failure on a 2 s tick — burned the
 * monthly error quota in days (BREEZE-4B/4C, ~85k events in 60 h, with the SDK
 * backing off another ~90k/day client side). The SDK's Dedupe integration only
 * drops an event identical to the one immediately before it, so two loops that
 * interleave defeat it.
 *
 * Token bucket per signature: `burst` events immediately, then one per
 * `refillMs`. Per-process, like throttledReporter; the server log keeps the
 * unthrottled signal. Exported for test.
 *
 * The first event let through after others were held back carries a
 * `throttled_prior` tag (see ALLOWED_TAG_NAMES), so the issue still shows that
 * the condition is hotter than its event count.
 *
 * With a `budget`, an event must pass both limits, and only an event that does
 * is charged, to both. One the budget refuses costs its signature nothing and is
 * counted in `throttled_prior`, so an error first seen while the budget is empty
 * still has its whole burst when the budget has room again.
 *
 * Only the `maxKeys` most recently seen signatures are tracked. One that is
 * evicted starts over, with a full burst and no count.
 */
export function createEventThrottle(options: { burst: number; refillMs: number; maxKeys?: number; budget?: EventBudget }) {
  const maxKeys = options.maxKeys ?? 1000;
  const buckets = new Map<string, { tokens: number; updatedAt: number; suppressed: number }>();
  return <T extends Record<string, any>>(event: T): T | null => {
    const key = eventThrottleSignature(event);
    const now = Date.now();
    let bucket = buckets.get(key);
    if (bucket) {
      const refill = Math.floor((now - bucket.updatedAt) / options.refillMs);
      if (refill > 0) {
        bucket.tokens = Math.min(options.burst, bucket.tokens + refill);
        bucket.updatedAt += refill * options.refillMs;
      }
      // A full bucket earns nothing, so its next refill counts from this event.
      if (bucket.tokens === options.burst) bucket.updatedAt = now;
      buckets.delete(key);
    } else {
      bucket = { tokens: options.burst, updatedAt: now, suppressed: 0 };
      if (buckets.size >= maxKeys) buckets.delete(buckets.keys().next().value!);
    }
    // Re-insert so Map order tracks recency for eviction.
    buckets.set(key, bucket);
    // The budget comes last: tryCharge() spends, so nothing may refuse after it.
    if (bucket.tokens <= 0 || (options.budget && !options.budget.tryCharge())) {
      bucket.suppressed += 1;
      return null;
    }
    bucket.tokens -= 1;
    if (bucket.suppressed > 0) {
      (event as Record<string, any>).tags = { ...event.tags, throttled_prior: throttledPriorBucket(bucket.suppressed) };
      bucket.suppressed = 0;
    }
    return event;
  };
}

function throttledPriorBucket(count: number): string {
  if (count < 10) return '1-9';
  if (count < 100) return '10-99';
  if (count < 1000) return '100-999';
  return '1000+';
}

const DAY_MS = 24 * 60 * 60_000;
const EVENT_BUDGET_WARN_INTERVAL_MS = 60 * 60_000;

/**
 * Hard ceiling on what one process sends in a day, under the per-signature
 * throttle. That throttle bounds each failure but not their number: an outage
 * that breaks many code paths at once is thousands of signatures it has never
 * seen, each entitled to a full burst. This is the only bound that holds
 * whatever the events look like, which makes it the one that protects the
 * quota — and so the visibility of the NEXT incident.
 *
 * Sliding window, not a token bucket: a bucket that starts full and refills
 * through the day lets almost twice `perDay` out in its first 24 hours. Here a
 * send frees its place exactly 24 hours later, so no 24-hour period holds more
 * than `perDay`. The cost is that a process that spends it all at once sends
 * nothing more until the next day.
 *
 * A refusal is logged, at most hourly, with the count. Exported for test.
 */
export function createEventBudget(options: { perDay: number }) {
  // Send times inside the last 24 h, oldest first. Never longer than `perDay`.
  const sentAt: number[] = [];
  let dropped = 0;
  let lastWarnedAt: number | null = null;
  return {
    /** Takes one place in the window, or returns false when there is none. */
    tryCharge(): boolean {
      const now = Date.now();
      while (sentAt.length > 0 && now - sentAt[0]! >= DAY_MS) sentAt.shift();
      const accepted = sentAt.length < options.perDay;
      if (accepted) sentAt.push(now);
      else dropped += 1;
      // Checked on accepted events too, so the tail of an outage is still counted
      // when nothing was refused after the last warning's hour was up.
      if (dropped > 0 && (lastWarnedAt === null || now - lastWarnedAt >= EVENT_BUDGET_WARN_INTERVAL_MS)) {
        console.warn(
          `[sentry] this process reached its error-event budget (${options.perDay} in 24 hours); `
            + `${dropped} event(s) not sent since the last warning.`,
        );
        lastWarnedAt = now;
        dropped = 0;
      }
      return accepted;
    },
  };
}

type EventBudget = ReturnType<typeof createEventBudget>;

// Sized against the failure that drained the quota again after the storm fix
// above (BREEZE-18, 4D, 4E, 51; December 2026): no storm, just conditions that
// never clear. At the earlier one event per 5 minutes, each standing signature
// could cost 288 events a day PER PROCESS, and a few dozen of them across the
// fleet's containers had spent the month's quota by 11 December, leaving error
// reporting dark until the period reset on the 19th. A condition that has not
// changed in six hours is not news; the first burst and the `throttled_prior`
// tag carry what matters, and four events a day keep "last seen" honest.
const EVENT_THROTTLE_BURST = 5;
const EVENT_THROTTLE_REFILL_MS = 6 * 60 * 60_000;
// Per process, and a deployment runs several: the ceiling for the whole fleet
// is this times the number of API and worker containers.
const EVENT_BUDGET_PER_DAY = 100;

function parseSampleRate(raw: string | undefined): number {
  if (!raw) return 0;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 0;
  return Math.max(0, Math.min(parsed, 1));
}

// The span name when the sampler runs is the method and raw path without the
// query, not the route template.
const HEARTBEAT_SPAN_NAME = /^POST \/api\/v1\/agents\/[^/]+\/heartbeat$/;

export function initSentry(): void {
  if (initialized) {
    return;
  }

  const dsn = process.env.SENTRY_DSN?.trim();
  if (!dsn) {
    return;
  }

  const tracesSampleRate = parseSampleRate(process.env.SENTRY_TRACES_SAMPLE_RATE);
  const throttleEvent = createEventThrottle({
    burst: EVENT_THROTTLE_BURST,
    refillMs: EVENT_THROTTLE_REFILL_MS,
    budget: createEventBudget({ perDay: EVENT_BUDGET_PER_DAY }),
  });

  Sentry.init({
    dsn,
    environment: process.env.SENTRY_ENVIRONMENT ?? process.env.NODE_ENV ?? 'development',
    // Track the deployed version (API_VERSION <- APP_VERSION <- BREEZE_VERSION),
    // which is already correct on every deploy. The old SENTRY_RELEASE env was
    // hand-maintained and went stale on the droplets (pinned at 0.64.1 while the
    // fleet ran 0.69.0), mistagging every event — so we no longer read it.
    release: API_VERSION,
    // One heartbeat per device per minute would use up the paid span quota.
    tracesSampler: ({ name, inheritOrSampleWith }) =>
      HEARTBEAT_SPAN_NAME.test(name) ? 0 : inheritOrSampleWith(tracesSampleRate),
    profilesSampleRate: parseSampleRate(process.env.SENTRY_PROFILES_SAMPLE_RATE),
    beforeSend: (event) => throttleEvent(scrubEvent(event)),
    beforeSendTransaction: (event) => scrubTransactionEvent(event)
  });

  // #4143. Set on the global scope so EVERY event inherits it — including the
  // per-job isolation scopes `attachWorkerObservability` forks, and the
  // process-level unhandledRejection/uncaughtException reports that belong to
  // no request. Without it the two containers a split-mode droplet runs are
  // indistinguishable in Sentry: same DSN, same release, same environment.
  //
  // Allowlisted in ALLOWED_TAG_NAMES above — `scrubEvent` rebuilds `tags` from
  // that list on the way out, so an unallowlisted tag set here would be
  // silently dropped rather than merely unused (the exact `worker`-tag
  // regression documented there).
  Sentry.setTag('breeze_role', sentryBreezeRoleTag());

  initialized = true;
}

export function isSentryEnabled(): boolean {
  return initialized;
}

export function captureException(
  err: unknown,
  c?: Context,
  tags?: Record<string, string>,
  /**
   * `fingerprint`: group a bursty call site's events under fixed, BOUNDED
   * values (literals and a SQLSTATE, never an id or a message) — #7600 W02.
   */
  options?: { fingerprint?: readonly string[] },
): void {
  // Classify BEFORE the init guard. The classifier is no longer only a tag
  // source: it also feeds the rolling CONNECT_TIMEOUT rate that the #3214
  // pool-health watchdog alerts on. Left below the guard, that counter was blind
  // on every instance without a DSN — the self-hosted default — because
  // `app.onError` was then its only feed, and every worker, scheduler,
  // unhandledRejection and agent-WS path contributed nothing. That is precisely
  // the profile of the original incident (see the note below: the loudest
  // signature was the patch scheduler, not any route), so a watchdog fed only by
  // the request path would have reported the pool healthy right through it.
  //
  // Guarded, because this now runs on instances where nothing else in this
  // function does: a classifier fault must cost two tags, never the report.
  let diagnosis: ConnectTimeoutDiagnosis | null = null;
  try {
    diagnosis = connectTimeoutClassifier?.(err) ?? null;
  } catch {
    // Classification is diagnostic only — never let it displace the report.
  }

  if (!initialized) {
    return;
  }

  Sentry.withScope((scope) => {
    setCallerTags(scope, tags);
    if (options?.fingerprint) scope.setFingerprint([...options.fingerprint]);
    if (c) {
      scope.setTag('method', c.req.method);
      scope.setTag('route_template', safeMatchedRouteLabel(c));
    }

    // Surface the Postgres SQLSTATE (unwrapping Drizzle's `.cause` chain) as a
    // tag so DB errors are filterable. 42501 specifically flags an RLS WITH-CHECK
    // *write* denial (see RLS_DENY_SQLSTATE above for the scope caveat), so a
    // cross-tenant breach attempt — or a regression that strands an insert on
    // the bare `db` with no access context — shows up as a `rls_deny` spike
    // instead of an anonymous 500. Best-effort: tagging never throws
    // (pgErrorCode returns undefined rather than throwing for non-pg errors) and
    // missing/non-pg errors are simply left untagged.
    const sqlState = pgErrorCode(err);
    if (sqlState) {
      scope.setTag('pg_code', sqlState);
      if (sqlState === RLS_DENY_SQLSTATE) {
        scope.setTag('rls_deny', true);
      }
    }

    // #3022. Classified HERE rather than in the HTTP error handler because a
    // CONNECT_TIMEOUT is just as likely to surface from a BullMQ worker as from
    // a request — in the original incident the loudest signature in Sentry was
    // the patch scheduler, not any route. captureException is the one chokepoint
    // every path already goes through, so covering it here covers all of them.
    // The classification itself now happens above the `initialized` guard (see
    // there for why); this only applies its result.
    if (diagnosis) {
      scope.setTag('connect_timeout_cause', diagnosis.cause);
      scope.setTag('event_loop_lag_bucket', diagnosis.lagBucket);
    }

    Sentry.captureException(err);
  });
}

/**
 * Options bag for `captureMessage`.
 *
 * WHY AN OPTIONS OBJECT (BREEZE-18): `eventCode` had to become REQUIRED, which
 * changes the arity of every call however it is added, so there was no
 * "cheaper" positional variant to prefer. Given a free choice, the object wins
 * on the three things that outlive this change:
 *   - the required field sits adjacent to `message` and is self-labelling at
 *     the call site, instead of being an unlabelled literal in slot 2 or 5;
 *   - the four optional fields stop being order-dependent — a dozen call sites
 *     previously padded `undefined` into `extra` purely to reach `tags`;
 *   - the next optional knob (a `fingerprint`, a sampling hint) is added
 *     without touching a single existing caller.
 * `captureException` keeps its positional shape deliberately: it has no
 * required discriminator, and churning it would buy nothing.
 *
 * `tags` is the ONLY channel that reaches Sentry from here. Anything you want to
 * GROUP BY must be a bounded, allowlisted tag: `scrubEvent` deletes `message`,
 * `logentry` and `extra` from every outbound event, so a discriminator that is
 * not an allowlisted tag does not exist as far as triage is concerned. Console
 * output is the place for unbounded detail.
 *
 * Keep tag values low-cardinality (a handler name, not an id) — high-cardinality
 * tags inflate Sentry's index without making anything more triageable.
 */
export interface CaptureMessageOptions {
  /**
   * REQUIRED, and applied as the `event_code` tag by `captureMessage` itself
   * rather than threaded through `tags` — a caller cannot forget it, misspell
   * the tag name, or have it silently dropped by the allowlist. Must be a
   * hardcoded literal from SENTRY_EVENT_CODES; never interpolate an id.
   */
  eventCode: SentryEventCode;
  level?: 'info' | 'warning' | 'error';
  tags?: Record<string, string>;
  /** Group every event of this call site under fixed, BOUNDED literals (never an id), as `captureException` does. */
  fingerprint?: readonly string[];
}

// There is deliberately NO `extra` field. The old one was dead twice over: this
// function never called `scope.setExtras`, so nothing was attached to the
// event, and `scrubEvent` deletes `extra` from every outbound event anyway.
// Sixteen call sites were nonetheless building payloads for it — several
// capturing stack traces — that went nowhere. A type advertising a capability
// it does not have is the same failure this PR is about, so the field is gone
// rather than documented. If you want a diagnostic locally, `console.warn` it
// at the call site (most already do); if you want it in Sentry, it has to be a
// bounded, allowlisted TAG.

export function captureMessage(message: string, options: CaptureMessageOptions): void {
  if (!initialized) {
    return;
  }

  const { eventCode, level = 'warning', tags, fingerprint } = options;

  Sentry.withScope((scope) => {
    scope.setLevel(level);
    setCallerTags(scope, tags);
    if (fingerprint) scope.setFingerprint([...fingerprint]);
    // Set AFTER the caller's tags so a `tags: { event_code: ... }` bag can never
    // override the call site's own code, and guarded so an unregistered value
    // arriving from untyped JS degrades to a named sentinel rather than an
    // unbounded tag or (worse) the contentless event this exists to prevent.
    scope.setTag(
      'event_code',
      isRegisteredSentryEventCode(eventCode) ? eventCode : 'unregistered_event_code',
    );
    Sentry.captureMessage(message);
  });
}

/**
 * Attach the authenticated tenant/user to the active Sentry isolation scope
 * (#1379 B2). Every event captured later in the same scope — route throws,
 * contextless-write warnings, RLS-deny tags — inherits these, so triage on a
 * multi-tenant RMM stops being guesswork. Only non-secret identifiers are
 * tagged (no token, no password, no mfaSecret).
 *
 * IMPORTANT: these module-level setters write to whatever isolation scope is
 * currently active. Call this function only from INSIDE a
 * `withSentryRequestScope` callback so the writes are confined to that
 * request's scope rather than the global scope. Calling it at module level
 * or outside an isolation scope can mis-attribute tags across concurrent
 * requests.
 */
export function setSentryRequestContext(ctx: {
  userId: string;
  scope: 'system' | 'partner' | 'organization';
  orgId: string | null;
  partnerId: string | null;
}): void {
  if (!initialized) {
    return;
  }
  Sentry.setUser({ id: ctx.userId });
  Sentry.setTag('user_id', ctx.userId);
  Sentry.setTag('scope', ctx.scope);
  Sentry.setTag('org_id', ctx.orgId ?? 'none');
  Sentry.setTag('partner_id', ctx.partnerId ?? 'none');
}

/**
 * Run the rest of a request inside a dedicated Sentry isolation scope, tagged
 * with the tenant (#1379 B2). Using an EXPLICIT isolation scope (rather than
 * relying on httpIntegration to fork one per request) guarantees the tags set
 * by setSentryRequestContext stay confined to THIS request even under
 * concurrency — Sentry.init() installs the AsyncLocalStorage async-context
 * strategy that makes withIsolationScope request-local. Passthrough (no scope)
 * when Sentry is disabled.
 */
export function withSentryRequestScope<T>(
  ctx: {
    userId: string;
    scope: 'system' | 'partner' | 'organization';
    orgId: string | null;
    partnerId: string | null;
  },
  run: () => T
): T {
  if (!initialized) {
    return run();
  }
  return Sentry.withIsolationScope(() => {
    setSentryRequestContext(ctx);
    return run();
  });
}

export async function flushSentry(timeoutMs = 2000): Promise<void> {
  if (!initialized) {
    return;
  }

  await Sentry.flush(timeoutMs);
}
