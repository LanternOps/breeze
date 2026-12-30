/**
 * The closed set of `captureMessage` event codes (BREEZE-18).
 *
 * WHY THIS EXISTS: `scrubEvent` (services/sentry.ts) deletes `message`,
 * `logentry` and `extra` from every outbound event and rebuilds `tags` through
 * an allowlist. A `captureMessage` call that carried no allowlisted tag
 * therefore shipped a completely EMPTY event — no message, no tags, no
 * stacktrace — and Sentry grouped every one of them into a single issue.
 * Measured in production on 2026-08-23: BREEZE-18 held 11,466 occurrences
 * across 27 users (the org's top issue), and 2,610 of its most recent 2,738
 * events (95%) carried zero tags and were untriageable.
 *
 * Every allowlist entry added before this file — `cas_label`, `prior_status`,
 * `db_pool_health_verdict`, `body_limit_rule`, … — was the same problem being
 * rediscovered one incident at a time. `event_code` fixes it once, for every
 * call site, by construction: `captureMessage` requires one and applies it as a
 * tag itself, so no caller can ship a contentless event even by forgetting.
 *
 * RULES for adding a code:
 *   - Add it here first. The type is derived from this array, so a call site
 *     using an unregistered code fails `tsc` — the set cannot drift open.
 *   - It must be a HARDCODED string literal at the call site. Never
 *     interpolate an id, tenant, device, hostname or path into it: the whole
 *     point is a low-cardinality dimension Sentry can group and alert on.
 *     `sentryEventCodes.test.ts` scans the source and fails on interpolation.
 *   - One code per distinct condition, not per module. Two branches an
 *     operator would act on differently deserve two codes.
 *   - snake_case, and short enough to stay under the 128-char bounded-tag
 *     ceiling `isBoundedTagValue` enforces.
 */
export const SENTRY_EVENT_CODES = [
  'pax8_order_execution_result',
  // --- middleware -------------------------------------------------------
  /** A request was refused by a body-size limit (global gate or route rule). */
  'body_limit_rejected',
  /** A mobile caller's device id resolved to no `mobile_devices` row. */
  'mobile_device_unresolved',

  // --- AI agent ---------------------------------------------------------
  /** The Agent SDK reported `session_writes_lost` for a transcript it was resuming; the session is rebuilt fresh (#11818). */
  'ai_sdk_session_writes_lost',
  /**
   * The one read-only proof read reserved for a held Wisp restart was
   * refused before it was sent (a send that throws is reported through
   * `captureException` instead). Not retried, so the watch is left without
   * proof (#12956 W03a).
   */
  'wisp_proof_read_not_sent',
  /**
   * The proof read was sent but no agent answer was recorded for it (a server
   * timeout or cancellation). Not retried; the watch is left without proof.
   */
  'wisp_proof_read_not_answered',

  // --- background workers -----------------------------------------------
  /**
   * A metric-anomaly detection stage has been skipped (advisory-lock contention
   * or a `lock_timeout`/`statement_timeout` trip) on N consecutive ticks for the
   * same org. One skip is expected and self-healing; a run of them is a silent,
   * indefinite detection outage for that org, which is exactly the shape of the
   * incident #5283 fixed — invisible until Postgres was inspected by hand.
   */
  'metric_anomaly_stage_stalled',
  /**
   * offlineDetector's detect-offline sweep skipped a device row whose id/orgId
   * failed the v4 UUID check (or whose lastSeenAt was unparseable) instead of
   * failing the whole sweep. Unreachable through the API (routes only mint v4
   * UUIDs), but the row is skipped again every ~30s until fixed by hand — a
   * silent, indefinite gap in offline detection for that one device (#5867).
   */
  'offline_detector_invalid_device_row',
  /**
   * The maintenance-reboot sweep decided a device should reboot inside its
   * maintenance window and the dispatch was refused. Not a throw: the sweep
   * logs it and moves on, and the device is re-evaluated on a later sweep. The
   * refusal class (`CommandDispatchRefusal`, services/commandQueue.ts) rides
   * as the `command_dispatch_refusal` tag (#8022).
   */
  'maintenance_reboot_dispatch_refused',

  // --- database / pool --------------------------------------------------
  /** Pool-health watchdog published a non-healthy verdict. */
  'db_pool_health_degraded',
  /** Pool-health watchdog itself threw while evaluating. */
  'db_pool_health_check_failed',
  // #6048 — a pooled connection wedged in active/ClientRead mid-prologue. Its own
  // code, not folded into db_pool_health_degraded: the two have different causes,
  // different evidence and different operator actions.
  'db_wedged_client_read_backends',
  // The REPAIR path failing is its own alert: the detector's count staying high
  // says something is wedged, this says we cannot clear it.
  'db_wedged_backend_reclaim_failed',
  /** A `withDbAccessContext` transaction was held past the warn threshold. */
  'db_context_held_too_long',
  /** A write reached Postgres with no DB access context set (#1380 guard). */
  'db_contextless_write',
  /** Slow work ran INSIDE a held DB access context (#1105 tripwire). */
  'db_operation_inside_held_context',
  // #6452 — Redis memory watchdog. Redis runs `noeviction` by contract, so a
  // full instance fails writes loudly; these give advance warning instead.
  /** Redis used_memory crossed the configured warn ratio of maxmemory. */
  'redis_memory_high',
  /** Redis memory watchdog itself threw while evaluating (e.g. Redis down). */
  'redis_memory_check_failed',
  /** Redis lost this process's job schedulers and they were registered again (#13592). */
  'job_schedulers_restored',
  /** A compare-and-set write that expected rows affected zero (BREEZE-X). */
  'db_write_expecting_rows_zero',

  // --- process health ---------------------------------------------------
  /** The event loop was starved past the configured threshold (#3022). */
  'event_loop_starvation',

  // --- jobs -------------------------------------------------------------
  /** NVD pagination stopped before the feed's reported total (#2470). */
  'nvd_pagination_truncated',
  /** NVD pagination finished without the feed ever reporting a total. */
  'nvd_pagination_no_total',
  /** A queued NVD re-import by CVE id failed; the CVE stays queued (#14475). */
  'nvd_reimport_failed',
  /** A CVE feed sync skipped an abnormal share of its entries. */
  'cve_feed_high_skip_rate',
  /** The FX provider returned rows the sync could not use. */
  'exchange_rate_rows_rejected',
  /**
   * One or more durable AI budget reservations reached their TTL
   * without settling, so the expiry sweep reclaimed the capacity they were
   * holding. A reservation takes the organization's ENTIRE remaining cap, so
   * each of these is a window in which that tenant could not use AI at all —
   * either dispatches are dying before they settle (`active_ttl`) or provider
   * outcomes stayed unknown for a full day (`indeterminate_ttl`).
   */
  'ai_budget_reservation_expired',

  // --- pam ---------------------------------------------------------------
  /**
   * Boot-time scan found stored PAM rules pinned to a risk tier no tool can
   * resolve to any more, so they can never match (#3128). Usually the tail of
   * a tool tier re-classification shipping in the same release.
   */
  'pam_rule_risk_tier_unreachable',

  // --- software / catalog -----------------------------------------------
  /** A software version was stored with an undetermined installer type. */
  'software_version_installer_type_unknown',
  /** A software upload discarded a malformed `supportedOs` field. */
  'software_upload_malformed_supported_os',
  /** The catalog-polish fact guard caught the model inventing a numeric spec. */
  'catalog_polish_fact_over_claim',
  /**
   * A software-inventory ingest exhausted all `retryOnTransientLockError`
   * attempts on 55P03 (#5181). This is the `lock_timeout` bound from #3925
   * doing its job under contention, not a fault: the agent re-sends the report
   * on its next inventory push. Reported at warning level with a retryable 503
   * to the agent so it stops arriving as an anonymous error-level
   * `PostgresError`. A sustained stream for one region means real contention on
   * `device_vulnerabilities` / `software_inventory` — look at the overlapping
   * `correlateOrg` pass, not at the ingest.
   */
  'software_inventory_lock_timeout_exhausted',

  // --- device filters ---------------------------------------------------
  /**
   * A device-filter preview was cancelled by `withFilterStatementTimeout`'s
   * 500ms `statement_timeout` (57014) — the ReDoS/pathological-query bound
   * doing its job (#5181). The caller gets a 422 telling them to narrow the
   * filter; this is the operator-side record. A repeated stream from one org
   * usually means a missing index on a newly filterable column, not an attack.
   *
   * TRIAGE CAVEAT: 57014 is `query_canceled` generally, not `statement_timeout`
   * specifically — `pg_cancel_backend()` and hot-standby recovery conflicts
   * raise it too, and the route cannot tell them apart without matching
   * `lc_messages`-localized text. If these appear alongside an incident
   * involving manual query cancellation or a replica promotion, rule that out
   * before concluding a filter is slow. Throttled to one event per minute per
   * process; the unthrottled per-occurrence lines (with the org id) are in the
   * server log.
   */
  'filter_preview_statement_timeout',

  // --- mobile -----------------------------------------------------------
  /** Push registration lost a race and the phone gets no notifications. */
  'mobile_push_registration_conflict',
  /** Push registration fell back to a push-derived device id (#2913). */
  'mobile_push_registration_fallback',

  // --- integrations -----------------------------------------------------
  /** QuickBooks home-currency capture lost its compare-and-set (benign race). */
  'accounting_home_currency_cas_lost',
  /** The Intuit webhook route was reached with QBO_WEBHOOK_VERIFIER_TOKEN unset. */
  'accounting_webhook_verifier_token_missing',
  /** The Xero webhook route was reached with XERO_WEBHOOK_KEY unset. */
  'accounting_webhook_signing_key_missing',
  /** Inbound mail arrived with no usable provider sender-auth verdict. */
  'inbound_email_sender_auth_unverified',
  /** Inbound mail lost the message-id claim race and duplicated a ticket. */
  'inbound_email_claim_race_lost',
  /** W07 (#4176): a published AI reply's email was withheld (recipient changed, or an unpinned M365 lane). */
  'ticket_ai_reply_email_withheld',
  /** W07 (#4176): an AI reply event named an intent for another ticket; no email. */
  'ticket_ai_reply_intent_mismatch',
  /**
   * The email-domain provider reported a domain state this build does not know.
   * It is treated as `pending` (which cannot send), so mail is safe — but an
   * unmapped state means a real provider status is invisible to partners until
   * the mapping is added.
   */
  'sending_domain_provider_state_unknown',
  'sending_domain_adoption_refused',
  /** No usable platform LLM key is configured on this deployment. */
  'llm_platform_key_missing',
  /** The LLM egress audit queue shed rows — the audit trail has gaps (#3922). */
  'llm_egress_audit_queue_shed',

  // --- ai spend / billing -----------------------------------------------
  /** The billing service's AI-credit check failed; the gate fell open. */
  'ai_billing_credits_check_failed',
  /**
   * A platform-funded AI deduction did not land — that spend went unbilled.
   * Emitted only by the legacy UNKEYED deduct, deleted in #9451 (compute now
   * debits keyed: `ai_credit_debit_rejected` / `_retries_exhausted`). Kept
   * registered so historical events and alert rules keep resolving.
   */
  'ai_billing_credits_deduct_failed',
  /**
   * #7717 item 3: the sweep found platform credit debits stamped failed
   * (terminal 4xx incl. auth after a billing-key rotation, or retries
   * exhausted) and/or dead pending settlements. Neither is retried on its own;
   * an operator re-drives / replays them at /api/v1/admin/ai-billing. At most
   * hourly per process; tags carry the two counts.
   */
  'ai_billing_operator_backlog',
  /** An org reached the AI billing path with no partner row to bill. */
  'ai_billing_org_partner_missing',
  /**
   * AI model registry W03 (#7601): the billing service refused a KEYED credit
   * debit with a 4xx (bad input, key reused with another amount, auth). The
   * reservation is stamped credits_debit_failed_at for an operator; the sweep
   * does not retry it (listFailedCreditDebits / clearCreditDebitFailure).
   */
  'ai_credit_debit_rejected',
  /** W03 (#7601): a keyed credit debit stayed unconfirmed (5xx / transport) through every retry. */
  'ai_credit_debit_retries_exhausted',
  /**
   * AI model registry W11 (#7609): a settlement's prompt variant did not match
   * its row's surface / prompt profile, so it was recorded as the base prompt
   * (the settlement itself never fails on provenance). Any occurrence skews the
   * prompt-variant comparison; post-deploy gate G3 expects zero.
   */
  'ai_prompt_variant_mismatch',
  /**
   * W03 (#7601, PR #7700 finding 5): a deferred (pending) AI settlement failed
   * every replay attempt and was stamped pending_settlement_dead_at. Its spend
   * is unrecorded until an operator acts (listDeadPendingSettlements).
   */
  'ai_settlement_replay_dead',
  /**
   * W03 (#7601, PR #7700 review S1): a settlement blocked twice on the org lock
   * AND its pending_settlement write failed (or another one already held the
   * slot). The spend is recorded nowhere; the reservation is left
   * indeterminate. Tags carry org_id + ai_reservation_id for reconciliation.
   */
  'ai_settlement_unrecorded',
  /**
   * W03 (#7601, W05 spike): an Agent SDK cumulative modelUsage component went
   * DOWN against the session's snapshot (the CLI's counters restarted, or a
   * glitch). The snapshot is re-baselined to the current reading and the turn
   * bills its own result.usage capped by modelUsage, unconfirmed (#7700
   * review finding 3).
   */
  'ai_usage_snapshot_regressed',
  /**
   * #7773: the pricing decision for an unbound BYOK refusal-fallback key could
   * not be read or attested while SETTLING against a reservation (lock
   * timeout, connection error). The key billed the bound rate instead; if the
   * turn had already attested an offering rate, the ledger now disagrees with
   * that attestation (or a retry hits a fingerprint conflict). Tags carry
   * org_id + ai_reservation_id.
   */
  'ai_unbound_byok_rate_lookup_failed',
  /**
   * Execution plane W04 (#5715): the sandbox backend's create circuit opened
   * after 5 consecutive failures — no analysis run can start in this region
   * until it closes.
   */
  'ai_workspace_breaker_open',
  /** A rejected partner AI key could not be stamped (config moved under us). */
  'ai_partner_key_error_stamp_stale',
  /**
   * AI model registry W08 (#7606): a partner without a registry row was
   * bootstrapped onto the one Anthropic connection it already owned (only a
   * deployment that skipped the W03 cutover release); its legacy model
   * settings were never migrated.
   */
  'ai_registry_bootstrap_existing_connection',
  /**
   * Every in-memory AI session was mid-turn when the LRU cap was reached, so
   * nothing could be evicted and MAX_ACTIVE_SESSIONS was exceeded. Throttled by
   * the caller; a sustained stream means real capacity exhaustion.
   */
  'ai_session_cap_all_in_flight',
  /**
   * AI chargeback (#7608): one or more orgs' monthly close threw during the
   * daily sweep. Each failure is also a captureException tagged org_id +
   * ai_charge_period_start; the next daily sweep retries the month.
   */
  'ai_chargeback_close_failed',
  /**
   * AI chargeback (#7608): an org's close found chargeable usage that aged
   * past the 92-day lookback without ever being closed. It will never be
   * billed; tags carry org_id + ai_charge_period_start.
   */
  'ai_chargeback_usage_expired',
  /** A crossed AI budget rung (#4388) resolved to zero notifiable recipients. */
  'ai_budget_alert_no_recipients',
  /** An AI budget alert event never became visible before its retries ran out. */
  'ai_budget_alert_event_not_visible',

  // --- ai agent tool registry -------------------------------------------
  /**
   * `createBreezeMcpServer`'s `onlyTools` (verdict/sweep tool pinning)
   * contained a name that matched no registered tool — always a programming
   * error (a typo in a hardcoded profile allowlist, or a tool renamed
   * without updating it), never request input (#4447). Thrown in test/dev;
   * in production the run degrades to the matched subset rather than
   * failing, so this is the only signal an operator gets.
   */
  'ai_agent_onlytools_unknown_name',
  /**
   * An in-process SDK MCP server handed to `unknownToolArgsHooks` was not built
   * by `createArgCheckedSdkMcpServer` (or is a copy of one), so unknown tool
   * arguments on it are stripped by the SDK instead of refused (#11861).
   * Always a wiring bug; expected never to fire.
   */
  'ai_tool_arg_guard_unrecorded_server',
  /**
   * An AI chat tool call reached our handler without the SDK's tool_use id
   * (`_meta['claudecode/toolUseId']`), so its result was paired by tool name
   * instead (#7931). Reported once per session. Expected never to fire; if it
   * does, the SDK/CLI stopped sending the id and same-name parallel calls can
   * be mis-paired again.
   */
  'ai_tool_use_id_missing',

  // --- backup -----------------------------------------------------------
  /** A backup result matched no job row (deleted, or invisible under RLS). */
  'backup_result_job_not_found',
  /** A backup result's reported org disagreed with the job row's org. */
  'backup_result_org_divergence',
  /** Snapshots are unattributable because two orgs share a destination. */
  'backup_snapshot_ambiguous_destination',
  /**
   * The stale-backup reaper's signal-recording window keeps closing before it
   * outlives the stall limit, so the stall rule cannot fail a running backup
   * (#11766, jobs/backupSignalRecording.ts). Usually recurring pool-acquire or
   * context-setup timeouts on an otherwise healthy database.
   */
  'backup_signal_window_reset_repeatedly',

  // --- filesystem analysis results (#8024) ------------------------------
  /** A `filesystem_analysis` result reported `completed` but its stdout was
   *  empty or not a JSON object, so no snapshot was written and the Disk
   *  Cleanup tab shows nothing. The agent always marshals an object on success,
   *  so a run of these is a producer or transport defect. */
  'filesystem_analysis_result_unparseable',
  /** A `filesystem_analysis` result arrived for a device id with no `devices`
   *  row (deleted mid-scan, or invisible under RLS); the result was dropped. */
  'filesystem_analysis_result_unknown_device',
  /** A `filesystem_analysis` result whose command id is already the volume's
   *  applied receipt reached the snapshot write again. The terminal
   *  compare-and-set runs first in the same transaction and should stop a
   *  replay, so an occurrence is unexpected: a bypassed guard or a stale
   *  receipt. */
  'filesystem_analysis_result_duplicate',

  // --- tenant erasure -----------------------------------------------------
  /**
   * An org-erasure attempt was refused because a backup snapshot for that org
   * still carries an active legal hold — either at the erasure's initial
   * precondition check or at a later re-check immediately before the
   * `backup_snapshots` delete step itself. Nothing was deleted; the requester
   * (or the recovery sweep, for a sweep-driven attempt) has to be told
   * explicitly, since a BullMQ "skipped" result is not a job failure and
   * would otherwise raise no alert on its own.
   */
  'tenant_erasure_refused_legal_hold',
  /** An unresolved isolation prevents erasing its recovery records. */
  'tenant_erasure_refused_isolation',
  /** An AI sandbox could not be destroyed during erasure; its row is kept and the erasure stopped partway. */
  'tenant_erasure_refused_sandbox_pending',
  /** Forced credential suspension leaves isolation recovery to expiry and the offline code. */
  'network_isolation_forced_token_suspension',
  /**
   * #10919: an isolate or release command reached delivery that is not the row
   * the isolation service issued (the episode's command_id / release_command_id).
   * Cancelled at claim; nothing a running service produces, so each one is worth a look.
   */
  'network_isolation_command_unbound',
  /**
   * Helper screenshot files could not be removed after their rows were
   * deleted (org erasure, device purge, site delete) or by the orphan sweep
   * (#8117). The rows are already gone, so the bytes are customer data with no
   * owner left on disk until the next orphan sweep succeeds.
   */
  'screenshot_file_removal_failed',
  /**
   * Patch compliance report files could not be removed after their rows were
   * deleted (org erasure) or by the retention job's orphan sweep. The bytes
   * stay on disk with no row until a later sweep succeeds.
   */
  'patch_report_file_removal_failed',

  // --- agent binary serving ---------------------------------------------
  /** No promoted `agent_versions` row, so downloads fall back to the
   *  env-resolved release and may fail client-side checksums (#3499). */
  'agent_promoted_version_missing',

  // --- device lifecycle -------------------------------------------------
  /** The device cascade could not read the caller's prior `lock_timeout`. */
  'device_deletion_lock_timeout_unreadable',
  /** The device cascade ran without holding the parent `devices` row lock. */
  'device_deletion_parent_lock_missing',
  /** Auto edition migration (#4072) dispatched its script to at least one stranded device this process lifetime. */
  'agent_edition_auto_migration_dispatched',
  /** Auto edition migration (#5016): an org's canary device was dispatched and has not come back on the target edition, so the rest of the org is held. */
  'agent_edition_auto_migration_canary_unresolved',

  // --- restore checkpoint ledger (#4757) --------------------------------
  /** An agent reported a restore-point status this API does not know (agent/API version skew); the ledger row stays `requested`. */
  'restore_point_outcome_unknown_status',
  /** An agent reported a restore-point outcome (other than skipped_disabled) for a request id the ledger has no row for. */
  'restore_point_outcome_unrequested',

  // --- mcp transport ----------------------------------------------------
  /** A principal presented an `Mcp-Session-Id` owned by someone else (MED-1). */
  'mcp_session_principal_mismatch',
  /** Unknown/expired `Mcp-Session-Id` rate spiked — suspect session-store loss (#3744). */
  'mcp_session_unknown_rate_high',
  /** SEP-2243 header/body mismatch rate spiked on stateless MCP — suspect a body-rewriting gateway or request smuggling (B-W03 #6157). */
  'mcp_header_mismatch_rate_high',
  /** A legacy MCP session's negotiated-extension side key could not be written; that session gets no MCP Apps for its lifetime (B-W05 #6159). */
  'mcp_session_ext_write_failed',
  /** A Tasks-declaring tools/call filed an intent but the owned reload returned nothing; the client got pending_approval (B-W06 #6160). */
  'mcp_task_reload_missing',

  // --- retention --------------------------------------------------------
  /**
   * A retention sweep hit its batch cap with rows still eligible (#4343). If
   * this repeats nightly for one table, that table is growing faster than its
   * job can prune it — raise the job's batch-size / max-batches knobs.
   */
  'retention_backlog_remaining',
  /**
   * #8208: PAM_EVIDENCE_RETENTION_DAYS is not a positive integer (the job
   * falls back to the 400-day default) or is below the 30-day floor (clamped
   * to 30). Fix the env value; evidence is never deleted sooner than the floor.
   */
  'pam_evidence_retention_config',
  /**
   * #8855: a nightly AI tool output retention run finished with orgs that
   * failed or were skipped, or transcript deletes that failed, so expired tool
   * outputs (or SDK transcripts) remain. Per-org errors are in the worker log
   * (`[AiToolOutputRetention]`).
   */
  'ai_tool_output_retention_incomplete',
  /**
   * #9050: the nightly SDK transcript sweep found orphaned transcripts it could
   * not delete on this container's disk (`[AiTranscriptSweeper]` log has ids).
   */
  'ai_transcript_sweep_incomplete',
  /**
   * #4342 W4: a nightly AI transcript retention run (report or enforce) had
   * orgs that failed or carried an unusable window, or transcript deletes that
   * failed, so its counts or its stubbing are incomplete. Per-org errors are in
   * the worker log (`[AiTranscriptRetention]`).
   */
  'ai_transcript_retention_incomplete',

  // --- server-side i18n (#3860) -----------------------------------------
  /** `tApi` was asked for a key no bundle defines — the raw key string is
   *  what shipped in the email/PDF/notification. Code↔en drift; the parity
   *  suite only checks en↔translations. */
  'i18n_missing_key',
  /** A `{{var}}` in the resolved string had no value supplied — rendered as
   *  an empty slot. */
  'i18n_missing_interpolation',
  /** `resolveRecipientLocale` was given ids but no tier resolved and no
   *  partner row was readable — the recipient got English. A steady stream
   *  for one partner means misconfiguration or an RLS-invisible row. */
  'recipient_locale_unresolved',

  // --- command dispatch tenancy (#5264) ---------------------------------
  /** A background caller asked to dispatch a device command under an org the
   *  device is no longer in — the device moved tenants between the decision
   *  and the dispatch. The command was REFUSED before any `device_commands`
   *  row existed, so this is a blocked attempt, not a leak. Any occurrence
   *  is worth a look: either a real org move raced a queued act/task (benign
   *  but should be rare), or a caller is threading the wrong org. */
  'command_dispatch_cross_tenant_refused',

  // --- remote desktop teardown ----------------------
  /** `POST /remote/sessions/:id/end` marked the session terminal and revoked
   *  the viewer token, but the `stop_desktop` never reached the agent (the
   *  relay reported `offline`/`expired`/`owner_mismatch`/`indeterminate`).
   *  The Flow-B WebRTC media/input path is peer-to-peer, so an undelivered
   *  stop means the operator may still hold screen and input until the
   *  revocation lease expires. Usually the device genuinely went away; a run
   *  of these against online devices is a delivery fault. */
  'remote_desktop_stop_undelivered',
  /** The `stop_desktop` dispatch itself faulted — the relay returned
   *  `infrastructure_error`, or the call threw. Distinct from
   *  `remote_desktop_stop_undelivered` because the actionable target is the
   *  relay (Redis/BullMQ), not the device. */
  'remote_desktop_stop_dispatch_failed',

  // --- quotes / payments --------------------------------------------------
  /** A public quote accept gave up waiting on the Stripe Checkout mint
   *  (ACCEPT_CHECKOUT_TIMEOUT_MS) and sent the customer to the invoice page.
   *  A run of these means Stripe (or the partner's account) is slow. */
  'quote_accept_checkout_timeout',
  /** #8603: a partner's stored `timezone` is not a zone Intl knows, so invoice
   *  line work dates were computed in UTC instead (assembly never blocks on
   *  it). Fix the partner's timezone setting; near-midnight lines may be a day off. */
  'invoice_work_date_invalid_timezone',

  // --- legacy automation → flow conversion (#5221 W06) -------------------
  /** `publishEvent` got a publisher-supplied `occurredAt` more than 60 s in the
   *  future. Reported only (Decision 6 residual (b)): such an instant can land
   *  after a conversion's `switch_at` and be attempted by both engines, where
   *  the occurrence claim then dedupes it. A run of these is a publisher clock
   *  or a bug in the publisher's timestamp. */
  'event_occurred_at_future',
  /** A converted automation's event had no usable `metadata.timestamp`; both
   *  engines fall back to "legacy prefers it" (claims dedupe). */
  'flow_conversion_event_instant_missing',
  /** A converted automation's event id cannot be an occurrence key (not a
   *  uuid): legacy admits it without a claim and a switched flow does not
   *  attempt it, so exactly one engine runs it. */
  'flow_conversion_event_key_unbuildable',

  // --- portal directory deprovisioning (portal registration W8 #11385) ----
  /** An enforced directory run was held whole for MSP approval (D8a/D8c): a
   *  threshold or the chain's first enforcement. Leavers keep access until the
   *  MSP applies or dismisses it in the org's Portal tab. Counts only. */
  'portal_directory_held',

  // --- portal Entra SCIM provisioning (portal registration W9 #11386) ------
  /** The Redis session purge after a SCIM deactivate failed. The auth epoch
   *  bump already makes both session stores refuse those sessions; this is
   *  cleanup, with no retry (W9 plan OD3). Ids only, in the log. */
  'portal_scim_purge_failed',

  // --- trust center serving set (#9087) ----------------------------------
  /** A serving-set reconcile lost the epoch check three times in a row and
   *  applied without removing members (a stale member lingers until the next
   *  reconcile). Frequent events mean writers are contending for the epoch. */
  'trust_serving_reconcile_fallback',

  // --- audit chain anchor ------------------------------------------------
  /** A chain that held rows at its last anchor is now empty. Retention can
   *  do this for an org with no activity in its window, so it is not raised
   *  as tamper, but an operator should confirm it. */
  'audit_chain_emptied',

  // --- AI workspace reaper -------------------------------------------------
  /** The reaper gave up destroying a sandbox after its attempt ceiling; the
   *  provider deadline still stops it. */
  'workspace_destroy_abandoned',

  // --- stored schedules ----------------------------------------------------
  /** A stored schedule cannot be evaluated (unknown time zone, a cron that
   *  matches no minute, a value of another type). Once per row and day; the
   *  row is in the `schedule_*` tags. */
  'schedule_not_evaluable',

  // --- event log forwarding -------------------------------------------------
  /** Event logs of an organization waited for more than three days for their
   *  destination and are not forwarded any more. The log line names it. */
  'log_forwarding_skipped',
  /** Event logs of an organization have waited for more than two days; from three
   *  days on they are left out. Once until the next success. */
  'log_forwarding_behind',
] as const;

/**
 * Required discriminator on every `captureMessage`. A string-literal union
 * rather than `string` so `tsc` — not a lint, not review — is what rejects an
 * unregistered or interpolated code.
 */
export type SentryEventCode = (typeof SENTRY_EVENT_CODES)[number];

const REGISTERED_EVENT_CODES: ReadonlySet<string> = new Set(SENTRY_EVENT_CODES);

/**
 * Runtime backstop for the type. Compiled JS, `any`-typed test doubles and
 * `ee/` extensions can all reach `captureMessage` without `tsc` having checked
 * the argument, and an unbounded value here would defeat the grouping this
 * whole mechanism exists to provide.
 */
export function isRegisteredSentryEventCode(value: unknown): value is SentryEventCode {
  return typeof value === 'string' && REGISTERED_EVENT_CODES.has(value);
}
