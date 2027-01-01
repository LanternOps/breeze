import { getExtensionOrgExportColumns } from '../extensions/tenancyRegistry';
import type { ExportColumnDecision, TenantExportPolicyRegistry, TenantExportTablePolicy } from './tenantExportPolicy';

type ColumnGroups = Readonly<{
  included: readonly string[];
  reviewedIncluded: readonly string[];
  excludedSensitive: readonly string[];
  excludedOpen: readonly string[];
  /** Soon-dropped columns: excluded, and allowed to be absent from the live schema (D11, #7606). */
  retiring?: readonly string[];
  specific?: Readonly<Record<string, ExportColumnDecision>>;
}>;

const INCLUDED: ExportColumnDecision = { decision: 'include', rationale: 'Customer-owned tenant data included in the portable export contract.' };
const REVIEWED_INCLUDED: ExportColumnDecision = { decision: 'include', rationale: 'Security-adjacent operational identifier, status, timestamp, count, or integrity value reviewed as non-secret.', reviewedSensitiveName: true };
const EXCLUDED_SENSITIVE: ExportColumnDecision = { decision: 'exclude', rationale: 'Authentication, credential, capability, private-key, or verifier material is prohibited from tenant exports.', reviewedSensitiveName: true, openContainerReviewed: true };
const EXCLUDED_OPEN: ExportColumnDecision = { decision: 'exclude', rationale: 'Open-ended container content is excluded after review because it may embed credentials or capabilities.', reviewedSensitiveName: true, openContainerReviewed: true };
const RETIRING: ExportColumnDecision = {
  decision: 'exclude',
  rationale: 'Retired column scheduled to be dropped; never exported, and may already be absent from the live schema (mechanism from AI model registry W08, #7606; reusable for any later column drop).',
  mayBeAbsent: true,
  reviewedSensitiveName: true,
  openContainerReviewed: true,
};

export function tablePolicy(
  organizationKey: 'id' | 'org_id',
  groups: ColumnGroups,
): TenantExportTablePolicy {
  const columns: Record<string, ExportColumnDecision> = {};
  const assign = (column: string, decision: ExportColumnDecision) => {
    if (Object.prototype.hasOwnProperty.call(columns, column)) {
      throw new Error(
        `[tenantExport] duplicate classification for column "${column}"`,
      );
    }
    columns[column] = decision;
  };

  for (const column of groups.included) assign(column, INCLUDED);
  for (const column of groups.reviewedIncluded) assign(column, REVIEWED_INCLUDED);
  for (const column of groups.excludedSensitive) assign(column, EXCLUDED_SENSITIVE);
  for (const column of groups.excludedOpen) assign(column, EXCLUDED_OPEN);
  for (const column of groups.retiring ?? []) assign(column, RETIRING);
  for (const [column, decision] of Object.entries(groups.specific ?? {})) {
    assign(column, decision);
  }
  return { organizationKey, columns };
}

export const CORE_TENANT_EXPORT_POLICY: TenantExportPolicyRegistry = {
"autopay_setup_attempts": tablePolicy("org_id", {
 included:["id","ordinal","org_id","partner_id","enrollment_id","generation","source","method_type",
   "stripe_connection_id","stripe_account_id","stripe_customer_id","checkout_session_id",
   "setup_intent_id","payment_intent_id","created_at","completed_at","outcome",
   "capture_next_attempt_at","discovery_next_attempt_at","capture_attempt_count"],
 reviewedIncluded:["token_id"],excludedSensitive:[],excludedOpen:["consent_snapshot"]
}),

  // Autopay W1 partner-axis additions are outside the per-org export registry:
  // partners.autopay_enabled: platform-managed partner rollout configuration.
  // stripe_connect_accounts.autopay_capabilities_checked_at: partner connection diagnostic timestamp.
  // stripe_connect_accounts.autopay_missing_permissions: partner connection diagnostic labels.
  // None belongs to one organization's portable export; tablePolicy accepts only id/org_id ownership.
  'billing_link_tokens': tablePolicy('org_id', {"included":["id","org_id","purpose","enrollment_id","invoice_id","generation","expires_at","consumed_at","revoked_at"],"reviewedIncluded":[],"excludedSensitive":["token_hash","token_ct"],"excludedOpen":[]}),
  'billing_notice_outbox': tablePolicy('org_id', {"included":["id","org_id","invoice_id","enrollment_id","kind","seq","dedupe_key","to_email","status","attempts","next_attempt_at","sent_at","provider_message_id","last_error"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["rendered"]}),
  'billing_payment_settings': tablePolicy('org_id', {"included":["id","org_id","partner_id","autopay_offset_days","autopay_offset_rule","autopay_cap_enabled","autopay_cap_amount","autopay_cap_currency","ach_mode","card_fee_bps","ach_fee_amount","fee_attested_by","fee_attested_at","reminders_enabled","reminder_before_due_days","reminder_repeat_days","overdue_reminder_every_days"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  'invoice_autopay_schedules': tablePolicy('org_id', {"included":["id","org_id","invoice_id","enrollment_id","enrollment_generation","eligible","ineligible_reason","collect_on","notice_outbox_id","notice_sent_at","state","state_reason","next_attempt_at","attempt_count","client_skipped_at","msp_excluded_by","msp_excluded_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["terms_snapshot"]}),
  'invoice_collection_attempts': tablePolicy('org_id', {"included":["id","org_id","invoice_id","schedule_id","attempt_no","payment_method_id","stripe_payment_intent_id","idempotency_key","principal_amount","fee_amount","currency","state","failure_code","decline_code","failure_class","invoice_stripe_payment_id","initiated_by","initiated_by_user_id","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  'org_autopay_consents': tablePolicy('org_id', {"included":["id","org_id","enrollment_id","generation","payment_method_id","consent_text_version","contact_email","ip","user_agent","source","created_at"],"reviewedIncluded":["consent_text_hash"],"excludedSensitive":[],"excludedOpen":["fee_terms","schedule_terms"]}),
  'org_autopay_enrollments': tablePolicy('org_id', {"included":["id","org_id","partner_id","status","generation","stripe_connection_id","stripe_account_id","effective_from","requested_by","requested_at","request_recipient_email","staff_email_dedupe_keys","paused_by","paused_at","cancelled_at","cancel_source","cancel_reason","needs_attention_reason"],"reviewedIncluded":["stripe_customer_id"],"excludedSensitive":[],"excludedOpen":[]}),
  'org_payment_methods': tablePolicy('org_id', {"included":["id","org_id","enrollment_id","stripe_payment_method_id","type","card_brand","card_last4","card_exp_month","card_exp_year","card_funding","card_country","bank_name","bank_last4","account_holder_type","stripe_mandate_id","stripe_setup_intent_id","status","unusable_reason","is_autopay_method","created_at","removed_at","detach_attempts","detach_next_attempt_at","detach_failed_at","detach_stripe_account_id","detach_stripe_customer_id"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),

  "access_reviews": tablePolicy("org_id", {"included":["id","partner_id","org_id","name","description","status","reviewer_id","due_date","created_at","updated_at","completed_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "account_deletion_requests": tablePolicy("org_id", {"included":["id","user_id","org_id","reason","status","requested_at","process_by","processed_at","processed_by","admin_note","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "action_intents": tablePolicy("org_id", {"included":["assessment_autonomy","assessment_autonomy_reason","wisp_op_key","wisp_effect_key","wisp_dispatch","wisp_verification","wisp_verified_at","wisp_ack_at","wisp_ack_by_user_id","wisp_ack_reason","wisp_unattended_reason","wisp_decision_promotion_id","wisp_command_id","wisp_reported","invoked_flow_id","origin_auth_epoch","trigger_kind","trigger_ref_id","trigger_key","id","org_id","partner_id","requested_by_user_id","requesting_api_key_id","requesting_agent_run_id","requesting_flow_run_id","source","requesting_client_label","action_name","action_version","argument_digest","target_summary","impact_summary","reason","risk_tier","connection_id","tenant_id","idempotency_key","correlation_id","status","task_id","task_step_key","operation_key","created_at","expires_at","decided_at","decided_by_user_id","decided_assurance_level","decided_via","execution_started_at","executed_at","error_code","approval_scope","classification_version","approval_expires_at","release_by","effect_digest","policy_decision_state","policy_snapshot_digest","policy_classification_version","policy_reservation_id","policy_kill_epoch","scope_kind","scope_device_id","scope_ticket_id","ai_origin_kind","ai_origin_session_id","ai_origin_agent_run_id","tool_source_tool_id","tool_revision","target_entra_tenant_id","target_entra_oid","target_connection_ref","dispatch_started_at","status_changed_at"],"reviewedIncluded":["origin_principal_kind","origin_principal_id","policy_authorization_key"],"excludedSensitive":[],"excludedOpen":["arguments","result","script_reviewer_evidence"]}),
  "agent_health_observations": tablePolicy("org_id", {"included":["id","org_id","device_id","schema_version","agent_version","overall","metrics_available","observed_at","received_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["components"]}),
  "agent_logs": tablePolicy("org_id", {"included":["id","device_id","org_id","timestamp","level","component","message","agent_version","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["fields"]}),
  // agreement_requests (#8865 W1b): link-identity columns (accept_token_*,
  // public_response_jti) are excludedSensitive, as on quotes; jsonb → excludedOpen.
  "agreement_request_recipients": tablePolicy("org_id", {"included":["id","request_id","org_id","email","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "agreement_requests": tablePolicy("org_id", {"included":["id","org_id","status","template_id","template_version_id","contract_id","public_link_revoked_at","label","cover_message","client_name_snapshot","document_locale","render_locale","effective_date","expires_at","sent_at","first_viewed_at","signed_at","declined_at","voided_at","expired_at","decline_reason","void_reason","public_response_consumed_at","public_response_outcome","reminder_count","last_reminded_at","created_by","voided_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":["accept_token_jti","accept_token_issued_at","accept_token_expires_at","accept_token_kid","public_response_jti"],"excludedOpen":["variable_values","client_address_snapshot","seller_snapshot"]}),
  "ai_action_plans": tablePolicy("org_id", {"included":["id","session_id","org_id","status","current_step_index","approved_by","approved_at","completed_at","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["steps"]}),
  // authorization_level (#11990) is the reviewer's explicit/implied/none
  // reading of the technician's message, not an authorization credential.
  "ai_action_reviews": tablePolicy("org_id", {"included":["id","org_id","session_id","execution_id","tool_name","action","eligible","risk_floor","model_risk","final_risk","would_clear","ask_rule","reason","failed_cause","model","prompt_version","latency_ms","earlier_latencies_ms","attempts","last_attempt_at","human_decision","decided_at","created_at"],"reviewedIncluded":["authorization_level"],"excludedSensitive":[],"excludedOpen":[]}),
  "ai_agent_circuit_state": tablePolicy("org_id", {"included":["org_id","agent_id","partner_id","consecutive_failures","state","opened_at","opened_reason","last_run_id","last_transition_at","reset_by","reset_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // recovery_observed_at trips SUSPICIOUS_NAME_PARTS ('recovery' substring)
  // even though it is a plain timestamp (when the triggering alert was
  // observed to have resolved), not credential material — reviewedIncluded,
  // same treatment as action_intents.policy_authorization_key.
  //
  // subject_kind / subject_key (#5751 W02, #5753): the sweep condition a
  // subject-anchored watch re-probes — a closed catalog value and a plain
  // subject name (a service name, a mount point). Both are scalars, neither
  // is an open container, so `included`.
  //
  // wisp_proof_reserved_at / wisp_proof_ownership_epoch / wisp_proof_command_id
  // (#12956 W03a): when the proof read of a held Wisp restart was reserved,
  // the device's ownership epoch then, and the read's command id — a
  // timestamp, a counter and an identifier, so `included`.
  "ai_agent_fix_watches": tablePolicy("org_id", {"included":["id","org_id","partner_id","agent_id","run_id","alert_id","rule_id","device_id","config_item_name","state","due_at","evaluated_at","recurrence_alert_id","notified_at","created_at","intent_id","source_kind","op_keys","subject_kind","subject_key","wisp_proof_reserved_at","wisp_proof_ownership_epoch","wisp_proof_command_id"],"reviewedIncluded":["recovery_observed_at"],"excludedSensitive":[],"excludedOpen":[]}),
  // ai_agent_graduation (P2-5, #4192): plain identifiers, states, and
  // timestamps tracking one colon-key's promotion journey — no open
  // containers, no credential-shaped columns.
  "ai_agent_graduation": tablePolicy("org_id", {"included":["id","org_id","agent_id","op_key","state","first_verified_at","promoted_at","promoted_intent_id","demoted_at","demote_reason","demote_run_id","demote_watch_id","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // ai_agent_impact_daily (P2-6, #4193): every column is a counter, an id
  // or a date — no jsonb/bytea, no SUSPICIOUS_NAME_PARTS hit.
  "ai_agent_impact_daily": tablePolicy("org_id", {"included":["id","org_id","day","alerts_judged","noise_flagged","suppressions_applied","tickets_triaged","drafts_sent","fixes_proposed","fixes_executed","fix_watches_held","fix_watches_recurred","narratives_delivered","fleet_designs_delivered","llm_cents","rebuilt_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // ai_agent_op_evidence (P2-5, #4192): an immutable ledger of terminal
  // outcome identifiers/timestamps only — no model-authored text (see
  // CLAUDE.md leak rules), no open containers.
  "ai_agent_op_evidence": tablePolicy("org_id", {"included":["id","org_id","agent_id","namespace","op_key","rule_id","source_kind","source_id","metric","run_id","occurred_at","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // ticket_id (wave 6 PR 3, #3828): the triggering ticket for a
  // triggerKind='ticket' run — a plain tenant identifier, same treatment as
  // device_id/alert_id above. profile / correlation_group_id (phase 2 wave
  // P2-1): the run's lane ('full'|'verdict') and the alert correlation group
  // a verdict run judged — both plain non-secret scalars/identifiers.
  // AI model registry W03 (#7601): funding_source ('platform'|'partner_key')
  // and admitted_offering_id (an offering uuid) are plain scalars -> included.
  // AI model registry W09 (#7607): served_* failover provenance -> included (identifiers, counter, enums).
  // Wisp analysis sessions W03: continued_from_run_id / chain_root_run_id (run
  // ids) and chain_depth (a counter) are plain lineage scalars -> included.
  "ai_agent_runs": tablePolicy("org_id", {"included":["compute_cpu_ms","compute_wall_ms","compute_cents","compute_reserved_cents","compute_settled_at","workspace_id","id","agent_id","org_id","device_id","alert_id","profile","correlation_group_id","schedule_id","report_run_id","session_id","ticket_id","anomaly_incident_id","trigger_kind","trigger_event_id","dedupe_key","mode_at_start","status","summary","intent_ids","turn_count","cost_cents","error_code","correlation_id","queued_at","started_at","finished_at","task_id","task_step_key","task_attempt_ordinal","prompt_version","resolved_model","funding_source","admitted_offering_id","served_offering_id","served_funding_source","served_failover_hop","served_failover_cause","served_failover_from_offering_id","grant_id","grant_revision_id","requested_by_run_id","parent_grant_revision_id","depth","continued_from_run_id","chain_root_run_id","chain_depth"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["trigger_ref","policy_snapshot","outcome","staged_inputs"]}),
  // ai_agent_schedules (P2-2, #4189): dual-owner (org_id XOR partner_id)
  // config, same tablePolicy("org_id", ...) treatment as other dual-axis
  // config tables — export/erasure scope by org_id only, partner-wide
  // baseline rows (org_id NULL) are not this org's export. last_run_summary
  // is jsonb -> excludedOpen per CLAUDE.md (open containers can embed
  // capabilities even when today's shape looks harmless).
  "ai_agent_schedules": tablePolicy("org_id", {"included":["id","org_id","partner_id","agent_id","baseline_schedule_id","kind","cron","timezone","sweep_kinds","enabled","act_mode","last_enqueued_at","last_occurrence_key","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["last_run_summary"]}),
  // AI Suggested Fixes W2: provisioned_by is a system provisioner label (not a secret) -> reviewedIncluded
  // Agent tool grants W2 (#13236): tool_capabilities_chosen is text[], a picker
  // record with no effect on authority -> excludedOpen beside tool_allowlist.
  "ai_agents": tablePolicy("org_id", {"included":["id","org_id","partner_id","kind","name","enabled","mode","instructions","cooldown_seconds","disabled_at","disabled_by","created_by","last_updated_by","created_at","updated_at","offering_id","offering_partner_id"],"reviewedIncluded":["provisioned_by"],"excludedSensitive":[],"excludedOpen":["tool_allowlist","tool_capabilities_chosen","protected_resources","limits","triggers","recipients","act_assets"]}),
  "ai_alert_verdicts": tablePolicy("org_id", {"included":["id","org_id","run_id","alert_id","correlation_group_id","classification","confidence","rationale","suggested_intent_id","feedback","feedback_by","feedback_at","superseded_by","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["pattern"]}),
  "ai_budget_alert_events": tablePolicy("org_id", {"included":["id","org_id","period","period_key","threshold_pct","cap_cents","used_cents","billing_source","created_at","delivered_at","delivery_attempts","last_delivery_error","recipient_count"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // ai_budget_reservations: the pre-dispatch spend fence. Every
  // column is a monetary amount, a period key, a status or a timestamp — no
  // json/jsonb/bytea, and settlement_fingerprint is a SHA-256 over the
  // settlement's own numbers (not a secret, and it trips no
  // SUSPICIOUS_NAME_PARTS entry), so the original columns are plain `included`.
  // AI model registry W03 (#7601): model_binding (the turn's rate snapshot +
  // options) and pending_settlement (a deferred settlement's priced ledger
  // rows) are jsonb -> excludedOpen. The credits_debit_* columns are
  // timestamps, a counter and a short status code -> included.
  // #7773: unbound_rate_attestations (turn-time BYOK fallback rates) is jsonb
  // -> excludedOpen.
  "ai_budget_reservations": tablePolicy("org_id", {"included":["id","org_id","idempotency_key","session_id","billing_source","namespace","daily_period_key","monthly_period_key","uncapped","reserved_cost_cents","actual_cost_cents","status","settlement_fingerprint","created_at","updated_at","indeterminate_at","settled_at","released_at","expires_at","expired_at","expiry_reason","credits_debit_due_at","credits_debited_at","credits_debit_failed_at","credits_debit_error","credits_debit_attempts","pending_settlement_attempts","pending_settlement_error","pending_settlement_dead_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["model_binding","pending_settlement","unbound_rate_attestations"]}),
  "ai_budgets": tablePolicy("org_id", {"included":["max_compute_cents_per_day","id","org_id","enabled","monthly_budget_cents","daily_budget_cents","max_turns_per_session","messages_per_minute_per_user","messages_per_hour_per_org","approval_mode","alert_threshold_pcts","tool_rate_limit_multiplier","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "ai_cost_usage": tablePolicy("org_id", {"included":["compute_cents","id","org_id","period","period_key","total_cost_cents","session_count","message_count","tool_execution_count","billing_source","updated_at"],"reviewedIncluded":["input_tokens","output_tokens"],"excludedSensitive":[],"excludedOpen":[]}),
  // ai_credit_debits (#9451): keyed credit debit outbox. Every column is an
  // id, an idempotency key built from ids, an amount, a timestamp, a counter
  // or a short billing status code (http_<status>[:code]) -> included. The
  // key trips no SUSPICIOUS_NAME_PARTS entry and carries no secret.
  "ai_credit_debits": tablePolicy("org_id", {"included":["id","org_id","source","source_id","idempotency_key","cost_cents","created_at","updated_at","debited_at","failed_at","error","attempts"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "ai_data_policies": tablePolicy("org_id", {"included":["id","org_id","partner_id","device_file_read_level","tool_output_retention_days","transcript_retention_days","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // AI model registry W02 (#7600): the invocation ledger. options_sent and
  // rate_snapshot are jsonb -> excludedOpen. The four *_tokens columns trip
  // SUSPICIOUS_NAME_PARTS ('token') but are counters -> reviewedIncluded
  // (precedent ai_cost_usage.input_tokens). AI chargeback W10 (#7608): the five
  // charge_* snapshot columns are ordinary client billing data -> included.
  // AI model registry W11 (#7609): prompt_profile / prompt_variant /
  // occurred_at are short non-secret scalars -> included.
  // AI model registry W09 (#7607): failover provenance -> included (identifiers, counter, enum).
  "ai_invocations": tablePolicy("org_id", {"included":["flow_run_id","id","org_id","surface","role","user_id","session_id","agent_run_id","source_ref","offering_id","connection_id","funding_source","requested_model","served_model","thinking_mode_sent","inference_geo_sent","stop_reason","refusal_category","fallback_used","model_role","catalog_revision_id","connection_config_version","cost_cents","chargeable","charge_billing_profile_id","charge_coverage","charge_basis","charge_currency","charge_amount","sdk_reported_cost_usd","ledger_mode","legacy_cost_cents","created_at","prompt_profile","prompt_variant","occurred_at","failover_from_offering_id","failover_hop","failover_cause","tool_profile","tool_exposure_fingerprint"],"reviewedIncluded":["input_tokens","output_tokens","cache_read_tokens","cache_write_tokens"],"excludedSensitive":[],"excludedOpen":["options_sent","rate_snapshot"]}),
  // AI model registry W02 (#7600): options is jsonb -> excludedOpen (CLAUDE.md).
  // The uuid[] columns hold offering ids (tenant identifiers, not json/jsonb/
  // bytea) -> included, precedent fix_memory.rebuild_pending_org_ids.
  "ai_model_assignments": tablePolicy("org_id", {"included":["id","org_id","partner_id","offering_partner_id","surface","role","default_offering_id","fallback_offering_ids","fallback_may_cross_funding","permitted_offering_ids","allow_user_choice","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["options"]}),
  // AI model registry W08b (#7606): archive of the dropped legacy AI model
  // config (never key material). value is jsonb -> excludedOpen (CLAUDE.md).
  "ai_model_registry_legacy_archive": tablePolicy("org_id", {"included":["id","partner_id","org_id","source_table","source_id","source_column","had_cutover","archived_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["value"]}),
  // AI Operator thin slice (#5205 W03, #5208; baseline §8.4). Every json/jsonb
  // column is excludedOpen WITHOUT exception — a checkpoint or a tool result may
  // embed credentials or capabilities. Everything a customer must be able to
  // export therefore lives in a bounded text column here (objective,
  // outcome_detail, handoff_summary, target_label) and is `included`.
  // #9981: which task held which provider account, and who released it.
  // No json/jsonb/bytea column; external_id is the immutable provider id
  // (same classification as ai_operator_task_target_accounts.external_id).
  "ai_operator_account_reservations": tablePolicy("org_id", {"included":["id","org_id","task_id","provider","external_id","principal_label","reserved_at","released_at","release_reason","released_by_user_id","release_note","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "ai_operator_operations": tablePolicy("org_id", {"included":["id","org_id","task_id","task_step_key","operation_key","attempt_ordinal","intent_id","originating_run_id","argument_digest","execution_ref_kind","execution_ref_id","plan_revision","claimed_lease_epoch","dispatch_state","dispatch_detail","result_state","dispatched_at","cancel_requested_at","result_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["result"]}),
  // Recipe Library E4 (#6169). The approved effect SET is child rows rather
  // than jsonb precisely so it survives a tenant export: it is the record of
  // what was done to a person. The *_digest columns match
  // SUSPICIOUS_NAME_PARTS ("digest") and are reviewed non-secret: SHA-256 seals
  // over effects the approver was SHOWN in full, which let an auditor prove the
  // exported rows are the ones that were approved.
  "ai_operator_plan_approval_effects": tablePolicy("org_id", {"included":["id","org_id","approval_id","task_id","plan_revision","ordinal","tool_name","provider","target_id","account_external_id","target_label","principal_label","rendering","idempotency_class","created_at"],"reviewedIncluded":["argument_digest"],"excludedSensitive":[],"excludedOpen":[]}),
  "ai_operator_plan_approvals": tablePolicy("org_id", {"included":["id","org_id","task_id","step_key","plan_revision","effect_count","intent_id","state","approved_by_user_id","approved_at","approved_assurance_level","superseded_by_revision","created_at","updated_at"],"reviewedIncluded":["effect_set_digest"],"excludedSensitive":[],"excludedOpen":[]}),
  "ai_operator_task_events": tablePolicy("org_id", {"included":["id","org_id","task_id","transition_seq","event_type","actor_kind","actor_user_id","step_key","target_id","detail","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "ai_operator_task_outbox": tablePolicy("org_id", {"included":["id","org_id","task_id","source_kind","source_id","transition_seq","due_at","published_at","attempts","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "ai_operator_task_steps": tablePolicy("org_id", {"included":["id","org_id","task_id","step_key","step_kind","target_id","attempt_ordinal","state","plan_revision","expected_criterion","dependency_kind","dependency_id","detail","checklist_item_id","remind_after_at","reminded_at","started_at","settled_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["checkpoint"]}),
  "ai_operator_task_target_accounts": tablePolicy("org_id", {"included":["id","org_id","task_id","target_id","provider","m365_connection_id","google_connection_id","external_id","principal_label","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "ai_operator_task_targets": tablePolicy("org_id", {"included":["id","org_id","task_id","target_kind","device_id","ticket_id","contact_id","target_label","target_ordinal","state","detached_at","detached_reason","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // lease_owner is a coordinator instance label, not credential material, but
  // it does not trip SUSPICIOUS_NAME_PARTS either — plain `included`.
  "ai_operator_tasks": tablePolicy("org_id", {"included":["id","org_id","agent_id","agent_kind","agent_name","workflow_key","workflow_version","mode","origin_kind","requester_user_id","objective","device_id","target_label","target_detached_at","target_detached_reason","state","phase","wait_reason","wait_dependency_kind","wait_dependency_id","revision","lease_epoch","lease_owner","lease_expires_at","attempt_ordinal","current_step_key","deadline_at","next_wake_at","outcome","outcome_detail","handoff_summary","accounting_root_task_id","successor_of_task_id","client_idempotency_key","workflow_config_id","event_seq","created_at","updated_at","grant_id","grant_revision_id","requested_by_run_id","parent_grant_revision_id","depth"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["checkpoint"]}),
  // blob_key is an opaque `<region>/<yyyy>/<mm>/<uuid>` locator, useless without
  // the bucket credentials — same precedent as ai_screenshots.storage_key and
  // ticket_attachments.storage_key below, both `included`. artifactService.ts's
  // "NEVER leaves the API" comment is about the wire DTO (toArtifactDto omits
  // it): a platform-admin tenant export is an authenticated export of the
  // customer's own data, not an API response, so it is not in scope of that
  // comment.
  "ai_run_artifacts": tablePolicy("org_id", {"included":["id","org_id","run_id","session_id","kind","name","content_type","bytes","sha256","blob_key","head_preview","tail_preview","source_device_id","created_by_tool","expires_at","created_at","dataset"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "ai_run_workspaces": tablePolicy("org_id", {"included":["id","org_id","run_id","backend","provider_ref","region","status","created_at","ready_at","destroying_since","destroyed_at","deadline_at","cpu_ms","wall_ms","mem_allocated_mb","compute_cents","staged_bytes","artifact_bytes","step_count","destroy_attempts","last_error","runtime_image"],"reviewedIncluded":["bootstrap_hash"],"excludedSensitive":[],"excludedOpen":["steps"]}),
  "ai_screenshots": tablePolicy("org_id", {"included":["id","device_id","org_id","session_id","storage_key","width","height","size_bytes","captured_by","reason","expires_at","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // AI script authoring W04 (#5612). protected_resources is jsonb, so it is
  // excludedOpen per CLAUDE.md — an open container may embed capabilities,
  // and a protected-resource list IS a capability list. (reviewer_model was
  // dropped by AI model registry W08b, #7606.)
  "ai_script_lane_state": tablePolicy("org_id", {"included":["org_id","consecutive_failed_verifications","state","opened_at","opened_reason","reset_by_user_id","reset_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "ai_script_policies": tablePolicy("org_id", {"included":["id","org_id","partner_id","proposing_enabled","unattended_allowed","unattended_enabled","max_unattended_risk_tier","unattended_allowed_classes","max_unattended_per_hour","mcp_unattended_proposal_max_risk","unattended_enabled_by","unattended_enabled_at","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["protected_resources"]}),
  // #7600 W02: offering_id / offering_partner_id are registry ids (included);
  // options is the jsonb OfferingOptions -> excludedOpen (CLAUDE.md).
  "ai_sessions": tablePolicy("org_id", {"included":["total_compute_cents","id","org_id","user_id","device_id","status","type","title","model","system_prompt","billing_source","catalog_entry_id","catalog_revision_id","total_cost_cents","turn_count","max_turns","sdk_session_id","last_activity_at","created_at","updated_at","flagged_at","flagged_by","flag_reason","delegant_m365_connection_id","client_user_id","workbook_name","agent_id","topology_site_id","offering_id","offering_partner_id","continued_from_session_id","wisp_grant_id","wisp_grant_revision_id","transcript_purged_at","paused_at"],"reviewedIncluded":["total_input_tokens","total_output_tokens"],"excludedSensitive":[],"excludedOpen":["context_snapshot","options","sdk_usage_snapshot","last_turn_model"]}),
  "ai_unattended_exposure": tablePolicy("org_id", {"included":["id","org_id","partner_id","agent_id","run_id","device_id","intent_id","source","reserved_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // ai_usage_charge_* (AI chargeback W10, #7608): the *_tokens columns match
  // SUSPICIOUS_NAME_PARTS ('token') but are counters -> reviewedIncluded.
  "ai_usage_charge_claims": tablePolicy("org_id", {"included":["invocation_id","org_id","run_id","charge_id","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "ai_usage_charge_runs": tablePolicy("org_id", {"included":["id","org_id","partner_id","period_start","period_end","invocation_count","charge_count","unpriced_invocation_count","late_invocation_count","completed_at","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "ai_usage_charges": tablePolicy("org_id", {"included":["id","org_id","partner_id","run_id","period_start","period_end","usage_period_start","currency_code","served_model","model_label","priced","invocation_count","amount_exact","amount","billing_status","created_at","updated_at"],"reviewedIncluded":["input_tokens","output_tokens","cache_read_tokens","cache_write_tokens"],"excludedSensitive":[],"excludedOpen":[]}),
  "alert_correlation_groups": tablePolicy("org_id", {"included":["id","org_id","group_key","root_alert_id","status","score","noise_reduction_percent","member_count","first_seen_at","last_seen_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["metadata"]}),
  "alert_correlation_members": tablePolicy("org_id", {"included":["id","org_id","group_id","alert_id","role","confidence","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["evidence"]}),
  "alert_external_refs": tablePolicy("org_id", {"included":["id","alert_id","org_id","partner_id","partner_service_principal_id","external_id","external_url","external_number","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "alert_rules": tablePolicy("org_id", {"included":["retired_at","retired_reason","converted_to_monitor_id","id","org_id","partner_id","template_id","name","target_type","target_id","is_active","created_at","managed_by_monitor_id"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["override_settings"]}),
  "alert_templates": tablePolicy("org_id", {"included":["retired_at","retired_reason","converted_to_monitor_id","id","org_id","partner_id","name","description","category","severity","title_template","message_template","auto_resolve","cooldown_minutes","is_built_in","created_at","updated_at","managed_by_monitor_id","rationale"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["conditions","targets","auto_resolve_conditions"]}),
  "alerts": tablePolicy("org_id", {"included":["owner_kind","owner_ref","topology_site_id","topology_source_key","id","rule_id","device_id","org_id","config_policy_id","config_item_name","status","severity","title","message","triggered_at","acknowledged_at","acknowledged_by","acknowledged_by_principal_id","resolved_at","resolved_by","resolved_by_principal_id","resolution_note","resolution_reason","suppressed_until","dismissed_at","dismissed_by","created_at","monitor_id","episode_id","requires_human","subject_key","partner_feed_xid","notified_at","notices_due_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["context"]}),
  "analytics_dashboards": tablePolicy("org_id", {"included":["id","org_id","name","description","is_default","is_system","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["layout"]}),
  // creator_mfa_epoch trips SUSPICIOUS_NAME_PARTS ('mfa' substring) but is a
  // plain integer generation counter (mirrors users.mfa_epoch), not
  // credential material -- reviewedIncluded. creator_credential_epoch (#7489)
  // trips it too ('credential') and is the same plain counter (mirrors
  // users.credential_epoch). creator_auth_epoch is the same shape and does not
  // hit the name-part list.
  "api_keys": tablePolicy("org_id", {"included":["id","org_id","name","key_prefix","expires_at","last_used_at","usage_count","rate_limit","created_by","created_at","updated_at","status","source","principal_type","principal_id","creator_auth_epoch","mcp_tool_list_mode"],"reviewedIncluded":["creator_mfa_epoch","creator_credential_epoch"],"excludedSensitive":["key_hash"],"excludedOpen":["scopes","mcp_domains"]}),
  "asset_checkouts": tablePolicy("org_id", {"included":["id","org_id","device_id","checked_out_to","checked_out_to_name","checked_out_at","expected_return_at","checked_in_at","checked_in_by","checkout_notes","checkin_notes","condition","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "asset_physical_placements": tablePolicy("org_id", {"included":["id","org_id","device_id","discovered_asset_id","room","rack","rack_unit","height_u","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "assist_requests": tablePolicy("org_id", {
    included: ["id", "org_id", "ticket_id", "origin_device_id", "origin_agent_id", "origin_ownership_epoch",
      "owner_kind", "owner_display_name", "entry_point", "ai_session_id", "wants_person", "blocking",
      "folded_into_request_id", "staff_activity_seq", "read_seq", "created_at"],
    excludedSensitive: ["owner_key", "client_nonce", "contact_hint"],
    reviewedIncluded: [], excludedOpen: [],
  }),
  "audit_baseline_apply_approvals": tablePolicy("org_id", {"included":["id","org_id","baseline_id","requested_by","approved_by","status","expires_at","approved_at","consumed_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["request_payload"]}),
  "audit_baseline_results": tablePolicy("org_id", {"included":["id","org_id","device_id","baseline_id","compliant","score","checked_at","remediated_at","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["deviations"]}),
  "audit_baselines": tablePolicy("org_id", {"included":["id","org_id","name","os_type","profile","is_active","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["settings"]}),
  "audit_chain_anchors": tablePolicy("org_id", {"included":["anchor_seq","org_id","head_chain_seq","head_chain_checksum","entry_count","signature","signing_key_id","anchored_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "audit_log_chain": tablePolicy("org_id", {"included":["chain_seq","audit_id","org_id","content_checksum","prev_chain_checksum","chain_checksum","sealed_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "audit_logs": tablePolicy("org_id", {"included":["id","org_id","partner_id","timestamp","actor_type","actor_id","actor_email","action","resource_type","resource_id","resource_name","ip_address","user_agent","result","error_message","checksum","prev_checksum","initiated_by"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["details"]}),
  "audit_policy_states": tablePolicy("org_id", {"included":["id","org_id","device_id","os_type","collected_at","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["settings","raw"]}),
  "audit_retention_policies": tablePolicy("org_id", {"included":["id","org_id","retention_days","archive_to_s3","last_cleanup_at","pending_retention_days","pending_effective_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "automation_action_results": tablePolicy("org_id", {"included":["trigger_kind","trigger_ref_id","trigger_key","id","run_id","device_id","org_id","action_index","action_type","status","terminal_source","command_id","script_execution_id","deployment_result_id","agent_run_id","message","output","error","completed_at","failure_notified_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // Tool Catalog W06 (#5221, 2027-01-09-100000). occurrence_key carries a
  // webhook signature digest or a sender's delivery id: one-way/opaque, reviewed.
  "automation_occurrence_claims": tablePolicy("org_id", {"included":["id","org_id","partner_id","automation_id","engine","conversion_id","legacy_run_id","flow_run_id","occurrence_at","claimed_at"],"reviewedIncluded":["occurrence_key"],"excludedSensitive":[],"excludedOpen":[]}),
  "automation_policies": tablePolicy("org_id", {"included":["id","org_id","partner_id","name","description","enabled","enforcement","check_interval_minutes","remediation_script_id","last_evaluated_at","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["targets","rules"]}),
  "automation_resource_bindings": tablePolicy("org_id", {"included":["id","automation_id","org_id","partner_id","resource_kind","resource_id","expected_resource_org_id","expected_resource_partner_id","expected_resource_is_system","state","reason","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "automation_run_device_results": tablePolicy("org_id", {"included":["id","run_id","device_id","org_id","status","started_at","completed_at","output","error","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "automations": tablePolicy("org_id", {"included":["retired_at","retired_reason","converted_to_monitor_id","converted_to_flow_id","id","org_id","partner_id","name","description","enabled","on_failure","last_run_at","run_count","created_by","created_at","updated_at","managed_by_agent_id","managed_by_monitor_id"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["trigger","conditions","actions","notification_targets"]}),
  "backup_chains": tablePolicy("org_id", {"included":["id","org_id","device_id","config_id","chain_type","target_name","target_id","is_active","full_snapshot_id","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["chain_metadata"]}),
  "backup_configs": tablePolicy("org_id", {"included":["id","org_id","name","type","provider","provider_capabilities_checked_at","compression","encryption","is_active","is_default","created_at","updated_at","approval_generation"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["provider_config","schedule","retention","provider_capabilities"]}),
  "backup_jobs": tablePolicy("org_id", {"included":["id","org_id","config_id","policy_id","feature_link_id","device_id","status","type","backup_mode","started_at","completed_at","total_size","transferred_size","file_count","error_count","error_log","snapshot_id","backup_type","last_progress_at","last_keepalive_at","catch_up_until","catch_up_config_generation","total_files","referenced_size","referenced_files","verified_size","verified_files","base_snapshot_id","publish_lease_expires_at","storage_identity","full_backup_reason","dispatch_claimed_at","result_received_at","result_tries","result_next_try_at","created_at","updated_at","seed_series_id","seed_ordinal","seed_slice_kind","seed_base_epoch"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["mode_targets","vss_metadata","seed_result","received_result"]}),
  "backup_policies": tablePolicy("org_id", {"included":["id","org_id","config_id","name","enabled","legal_hold","legal_hold_reason","bandwidth_limit_mbps","backup_window_start","backup_window_end","priority","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["schedule","retention","targets","gfs_config"]}),
  "backup_profiles": tablePolicy("org_id", {"included":["id","org_id","partner_id","name","description","is_active","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["selections"]}),
  // Backup Provider Integration W01 (#6008, spec "Data model" + "Security").
  //
  // Customer rows are vendor-side directory data plus the Breeze org they were
  // mapped to — identifiers, names, a closed-set mapping_source, a count and
  // timestamps. Nothing matches SUSPICIOUS_NAME_PARTS and nothing is an open
  // container. The CREDENTIAL lives on backup_provider_connections, which has
  // no org_id and therefore no entry in this registry at all.
  "backup_provider_customers": tablePolicy("org_id", {"included":["id","connection_id","partner_id","vendor_customer_id","vendor_customer_name","vendor_parent_id","vendor_level","vendor_external_code","org_id","mapping_source","device_count","last_seen_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // Observed daily health for the 28-day bar. Plain scalars only.
  "backup_provider_device_history": tablePolicy("org_id", {"included":["id","provider_device_id","org_id","day","status","last_success_at","errors_count","observations","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // vendor_raw is jsonb -> excludedOpen by the container rule, even though
  // nothing in it is a secret TODAY: an open container may embed credentials
  // or capabilities, and Cove's Settings map is whatever the vendor decides to
  // return. mac_addresses / data_sources are text[] (udt_name `_text`), which
  // is NOT an open-container type, and `data_sources` is not the exact name
  // `data` — so both stay plain `included`. `provider` and
  // `portal_show_provider_name` contain "provider", not "provision", and
  // `client_version` is not "client_key": no reviewedIncluded entries needed.
  // verified_bootable_* (#11270) are a timestamp, a boolean and a text[] of
  // check names: plain evidence, not an open container.
  "backup_provider_devices": tablePolicy("org_id", {"included":["id","connection_id","partner_id","org_id","customer_id","provider","portal_show_provider_name","vendor_device_id","vendor_device_name","computer_name","os_type","os_version","client_version","mac_addresses","account_type","data_sources","status","vendor_status_code","last_session_at","last_success_at","last_completed_at","selected_bytes","used_bytes","errors_count","breeze_device_id","device_match_source","pending_condition","vendor_created_at","vendor_expires_at","verified_bootable_at","verified_bootable","verified_bootable_failed_checks","first_seen_at","last_seen_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["vendor_raw"]}),
  // backup_restore_authorizations: identifiers, a closed command type and
  // reason, the step-up resource digest (a public digest of the tuple, not a
  // credential) and timestamps. recovery_token_id / recovery_id trip
  // SUSPICIOUS_NAME_PARTS ('recovery', 'token') but are plain row ids, never
  // token material -> reviewedIncluded.
  "backup_restore_authorizations": tablePolicy("org_id", {"included":["id","org_id","snapshot_db_id","device_id","command_type","reason","authorized_by_user_id","resource_digest","command_id","audit_written_at","created_at"],"reviewedIncluded":["recovery_token_id","recovery_id"],"excludedSensitive":[],"excludedOpen":[]}),
  "backup_seed_series": tablePolicy("org_id", {"included":["id","org_id","device_id","config_id","feature_link_id","backup_mode","storage_identity","layout_fingerprint","filter_fingerprint","phase","hold","hold_reason","epoch","base_snapshot_db_id","pending_snapshot_db_id","next_ordinal","consecutive_failures","reconcile_attempts","reconcile_remaining_bytes","window_seconds_since_advance","files_inventoried","bytes_inventoried","files_covered","bytes_covered","outstanding_files","unknown_subtrees","live_roots","inventory_complete","restarted_from_bytes","close_reason","last_advance_at","next_eligible_at","pending_since","stalled_since","opened_at","protected_at","closed_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "backup_sla_configs": tablePolicy("org_id", {"included":["id","org_id","name","rpo_target_minutes","rto_target_minutes","alert_on_breach","is_active","last_evaluated_at","created_at","updated_at","seed_overdue_grace_days"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["target_devices","target_groups"]}),
  "backup_sla_events": tablePolicy("org_id", {"included":["id","org_id","sla_config_id","device_id","event_type","detected_at","resolved_at","notification_held"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["details"]}),
  // backup_snapshot_attestations: identifiers, public content digests of the
  // snapshot's control objects, and the verbatim statement text (a fixed,
  // strictly validated shape of ids, object keys, digests and sizes). The
  // reserved signature columns carry public verification material only.
  "backup_snapshot_attestations": tablePolicy("org_id", {"included":["id","org_id","snapshot_db_id","job_id","device_id","provider_snapshot_id","storage_identity","key_layout","dispatched_base_provider_snapshot_id","parent_provider_snapshot_id","verification_mode","accepted_via","result_received_at","format_version","statement","statement_sha256","manifest_key","manifest_sha256","manifest_size","layout_sha256","layout_size","system_state_manifest_sha256","system_state_manifest_size","signature_alg","signature","status","verify_error","verified_at","attempt_count","next_attempt_at","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "backup_snapshot_id_reservations": tablePolicy("org_id", {"included":["snapshot_id","org_id","device_id","config_id","storage_identity","source","state","current_job_id","write_generation","sealed_until","published_snapshot_db_id","uploads_swept_at","created_at","updated_at","key_layout","key_prefix"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "backup_snapshot_retirements": tablePolicy("org_id", {"included":["id","org_id","config_id","device_id","snapshot_id","storage_identity","backup_type","reason","retired_at","swept_at","key_layout","key_prefix"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "backup_snapshots": tablePolicy("org_id", {"included":["id","org_id","job_id","device_id","config_id","snapshot_id","label","location","timestamp","size","file_count","is_incremental","parent_snapshot_id","expires_at","storage_tier","is_immutable","immutable_until","legal_hold","legal_hold_reason","immutability_enforcement","requested_immutability_enforcement","immutability_fallback_reason","checksum_sha256","backup_type","storage_identity","key_layout","key_prefix","bare_metal_restorable","bare_metal_reasons","file_index_status","file_index_manifest_sha256","file_index_hydrated_at","file_index_external_count","file_index_error","file_index_format","file_index_checkpoint_id","integrity_status","result_provenance","seed_series_id","seed_ordinal","coverage_kind","capture_started_at","capture_ended_at","cutoff_at","seed_promoted_at","seed_dropped_at"],"reviewedIncluded":["encryption_key_id"],"excludedSensitive":[],"excludedOpen":["metadata","gfs_tags","hardware_profile","system_state_manifest","layout_manifest"]}),
  // backup_storage_credential_history: sealed_previous_secret is encrypted
  // connection settings including a storage secret key — excludedSensitive.
  // access_key_fingerprint trips SUSPICIOUS_NAME_PARTS ('access_key') but is a
  // sha256 of the key id and storage identity, not the key — reviewedIncluded.
  "backup_storage_credential_history": tablePolicy("org_id", {"included":["id","org_id","config_id","storage_identity","first_seen_at","broadcast_until","superseded_at","revoked_at","revocation_evidence","evidence_detail","verified_by_user_id","last_probe_at","last_probe_outcome","last_probe_code","created_at","updated_at"],"reviewedIncluded":["access_key_fingerprint"],"excludedSensitive":["sealed_previous_secret"],"excludedOpen":[]}),
  "backup_storage_sessions": tablePolicy("org_id", {"included":["id","org_id","command_id","device_id","source_device_id","snapshot_id","config_id","storage_identity","scope","control_keys","use_file_index","generation","max_calls","max_resolved_objects","expires_at","deadline","revoked_at","revoked_reason","created_at","last_used_at","resolved_object_count","call_count","rate_calls_available","rate_objects_available","rate_refilled_at","job_id","reservation_snapshot_id","reservation_generation","url_horizon_at","conditional_writes","read_only","resumed_at","deleting_since"],"reviewedIncluded":[],"excludedSensitive":["token_hash"],"excludedOpen":[]}),
  "backup_storage_session_uploads": tablePolicy("org_id", {"included":["id","org_id","device_id","session_id","reservation_snapshot_id","reservation_generation","object_key","upload_id","state","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // backup_tree_checkpoints: derived file-index checkpoint header of a device's
  // backups: ids, storage placement, a count, a public content digest
  // (source_manifest_sha256; "sha256" matches no SUSPICIOUS_NAME_PARTS entry,
  // same as backup_snapshots.file_index_manifest_sha256) and timestamps. No
  // json/jsonb/bytea. backup_tree_checkpoint_entries has no org_id and rides
  // ON DELETE CASCADE from this header, so it is not registered.
  "backup_tree_checkpoints": tablePolicy("org_id", {"included":["id","org_id","device_id","config_id","storage_identity","backup_type","key_layout","key_prefix","entry_count","source_snapshot_db_id","source_manifest_sha256","created_at","last_referenced_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "backup_verifications": tablePolicy("org_id", {"included":["id","org_id","device_id","backup_job_id","snapshot_id","verification_type","status","started_at","completed_at","restore_time_seconds","files_verified","files_failed","size_bytes","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["details"]}),
  "bare_metal_recoveries": tablePolicy("org_id", {"included":["id","org_id","device_id","snapshot_id","identity","code_expires_at","code_used_at","status","failure_reason","created_by","dr_execution_id","dr_group_id","executing_device_id","created_at","updated_at","media_booted_at","planned_at","restoring_at","validated_at","rebooted_at","checked_in_at","completed_at","platform"],"reviewedIncluded":["recovery_token_id"],"excludedSensitive":["code_hash","nonce_hash"],"excludedOpen":["target","plan","result","warnings"]}),
  "brain_device_context": tablePolicy("org_id", {"included":["id","org_id","device_id","context_type","summary","created_at","expires_at","resolved_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["details"]}),
  "browser_extensions": tablePolicy("org_id", {"included":["id","org_id","device_id","browser","extension_id","name","version","source","risk_level","enabled","first_seen_at","last_seen_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["permissions"]}),
  "browser_policies": tablePolicy("org_id", {"included":["id","org_id","name","target_type","is_active","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["allowed_extensions","blocked_extensions","required_extensions","settings","target_ids"]}),
  "browser_policy_violations": tablePolicy("org_id", {"included":["id","org_id","device_id","policy_id","violation_type","detected_at","resolved_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["details"]}),
  "business_calendar_holidays": tablePolicy("org_id", {"included":["id","calendar_id","org_id","partner_id","holiday_date","name","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "business_calendar_intervals": tablePolicy("org_id", {"included":["id","revision_id","org_id","partner_id","weekday","start_minute","end_minute"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "business_calendar_revisions": tablePolicy("org_id", {"included":["id","calendar_id","org_id","partner_id","revision","timezone","created_by_user_id","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "business_calendars": tablePolicy("org_id", {"included":["id","org_id","partner_id","name","is_partner_default","archived_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "c2c_backup_configs": tablePolicy("org_id", {"included":["id","org_id","connection_id","name","backup_scope","storage_config_id","is_active","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["target_users","schedule","retention"]}),
  "c2c_backup_items": tablePolicy("org_id", {"included":["id","org_id","config_id","job_id","item_type","external_id","user_email","subject_or_name","parent_path","storage_path","size_bytes","item_date","is_deleted","deleted_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["metadata"]}),
  "c2c_backup_jobs": tablePolicy("org_id", {"included":["id","org_id","config_id","status","operation_kind","started_at","completed_at","items_processed","items_new","items_updated","items_deleted","bytes_transferred","error_log","created_at","updated_at"],"reviewedIncluded":["authorization_principal_kind","authorization_principal_id","authorization_grant_revision","authorization_state","authorization_denial_code","authorization_checked_at"],"excludedSensitive":["delta_token"],"excludedOpen":[]}),
  "c2c_connections": tablePolicy("org_id", {"included":["id","org_id","provider","display_name","auth_method","tenant_id","client_id","scopes","status","last_sync_at","created_at","updated_at"],"reviewedIncluded":["token_expires_at"],"excludedSensitive":["client_secret","refresh_token","access_token"],"excludedOpen":[]}),
  "c2c_consent_sessions": tablePolicy("org_id", {"included":["id","org_id","user_id","provider","display_name","scopes","redirect_url","expires_at","created_at"],"reviewedIncluded":[],"excludedSensitive":["state"],"excludedOpen":[]}),
  "caller_verification_destinations": tablePolicy("org_id", {"included":["id","org_id","contact_id","kind","value_redacted","set_at","superseded_at","set_by_user_id","source","attested_by_user_id","attested_at"],"reviewedIncluded":[],"excludedSensitive":["value_hash"],"excludedOpen":[]}),
  "caller_verification_policies": tablePolicy("org_id", {"included":["id","org_id","partner_id","required_tier_disable_user","disable_user_authorizer_roles","verification_ttl_minutes","allowed_methods","workstation_timeout_seconds","destination_min_age_days","require_attested_destination","require_ticket","allow_cross_technician_use","allow_administrative_disable","max_attempts_per_hour","cooling_off_hours","created_at","updated_at","updated_by_user_id"],"reviewedIncluded":["required_tier_reset_password"],"excludedSensitive":[],"excludedOpen":[]}),
  "caller_verification_subject_bindings": tablePolicy("org_id", {"included":["id","org_id","contact_id","entra_tenant_id","entra_oid","upn_snapshot","os_principal","os_username","source","established_at","attested_by_user_id","attested_at","revoked_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "caller_verifications": tablePolicy("org_id", {
    "included":["id","org_id","contact_id","requester_binding_id","target_binding_id","target_entra_tenant_id","target_entra_oid","initiated_by_user_id","technician_label","action_scope","target_label","method","reason","stepup_session_id","stepup_auth_epoch","stepup_verified_at","status","tier","tier_reason","destination_id","destination_redacted","workstation_device_ref","device_hostname","os_username","os_principal_observed","agent_command_id","ticket_ref","ticket_number","attempt_no","expires_at","decided_at","decided_from_ip","consumed_intent_ref","consumed_at","attestation_note","fence_override_until","delivery_published_at","rejection_notified_at","created_at"],
    "reviewedIncluded":[],
    // Challenge choices (incl. W03 display order), reverse code, link-token hash
    // and the sealed W03 link token are verifier material.
    "excludedSensitive":["challenge_token_hash","match_value","decoy_values","reverse_code","sealed_link_token","challenge_choices"],
    "excludedOpen":[],
    "specific":{"stepup_mfa_epoch":{"decision":"include","reviewedSensitiveName":true,"rationale":"Non-secret MFA epoch snapshot, included per caller-verification spec."}},
  }),
  "capacity_predictions": tablePolicy("org_id", {"included":["id","org_id","device_id","metric_type","metric_name","current_value","predicted_value","prediction_date","confidence","growth_rate","days_to_threshold","threshold_type","model_type","training_data_days","calculated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "capacity_thresholds": tablePolicy("org_id", {"included":["id","org_id","name","metric_type","metric_name","warning_threshold","critical_threshold","prediction_window","growth_rate_threshold","target_type","target_ids","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "catalog_item_org_pricing": tablePolicy("org_id", {"included":["id","catalog_item_id","org_id","partner_id","currency_code","unit_price","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "circuit_served_sites": tablePolicy("org_id", {"included":["circuit_id","site_id","org_id","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "circuit_terminations": tablePolicy("org_id", {"included":["circuit_id","org_id","interface_id","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "circuits": tablePolicy("org_id", {"included":["id","org_id","provider_name","cid","bandwidth_bps","service_type","administrative_status","needs_reassociation","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "cis_baseline_results": tablePolicy("org_id", {"included":["id","org_id","device_id","baseline_id","checked_at","total_checks","passed_checks","failed_checks","score","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["findings","summary"]}),
  // execution_authority_*: the stored approval envelope for the recurring scan
  // (same columns and treatment as sensitive_data_policies) — server-minted
  // authorization material, never customer data. execution_authority_legacy
  // ('grandfathered' | 'revoked') and execution_authority_status(_at) (last
  // dispatch-check outcome: ok | approver_invalid | lookup_failed) are
  // approval-state labels and a timestamp, `included`.
  "cis_baselines": tablePolicy("org_id", {"included":["id","org_id","partner_id","name","os_type","benchmark_version","level","is_active","created_by","created_at","updated_at","execution_authority_legacy","execution_authority_status","execution_authority_status_at"],"reviewedIncluded":[],"excludedSensitive":["execution_authority_version","execution_authority_kind","execution_authority_site_ids","execution_authority_user_id","execution_authority_principal_kind","execution_authority_fingerprint","execution_authority_captured_at","execution_authority_generation"],"excludedOpen":["custom_exclusions","scan_schedule"]}),
  "cis_remediation_actions": tablePolicy("org_id", {"included":["id","org_id","device_id","baseline_id","baseline_result_id","check_id","action","status","approval_status","approved_by","approved_at","approval_note","requested_by","command_id","executed_at","rollback_hint","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["details","before_state","after_state"]}),
  "client_ai_org_policies": tablePolicy("org_id", {"included":["id","org_id","enabled","user_access","write_mode","write_approval","daily_budget_cents","monthly_budget_cents","per_user_messages_per_minute","org_messages_per_hour","retention_days","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["selected_user_ids","allowed_providers","dlp_config","branding"]}),
  "client_ai_prompt_templates": tablePolicy("org_id", {"included":["id","org_id","partner_id","name","description","prompt_body","category","hosts","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "client_ai_tenant_mappings": tablePolicy("org_id", {"included":["id","org_id","entra_tenant_id","proven_at","proven_via","proven_by_user_id","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["proven_evidence"]}),
  "client_ai_usage": tablePolicy("org_id", {"included":["id","org_id","client_user_id","period","period_key","total_cost_cents","session_count","message_count","updated_at"],"reviewedIncluded":["input_tokens","output_tokens"],"excludedSensitive":[],"excludedOpen":[]}),
  "config_policy_backup_settings": tablePolicy("org_id", {"included":["id","feature_link_id","org_id","partner_id","backup_mode","backup_profile_id","destination_config_id","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["schedule","retention","paths","targets"]}),
  "config_policy_onedrive_libraries": tablePolicy("org_id", {"included":["id","settings_id","org_id","library_id","display_name","site_url","site_id","web_id","list_id","targeting_mode","group_id","group_name","hive_scope","sort_order","enabled","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "config_policy_onedrive_settings": tablePolicy("org_id", {"included":["id","feature_link_id","org_id","silent_account_config","files_on_demand","kfm_silent_opt_in","kfm_block_opt_out","tenant_association_id","restart_on_change","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["kfm_folders"]}),
  // parent_policy_id is a plain tenant identifier (#5080). Export note: an ORG
  // export may carry a parent_policy_id pointing at a PARTNER-WIDE parent that
  // is outside the export set. There is no import path today (the roundtrip
  // suite exports and erases), so this is documented rather than handled — a
  // future importer must resolve or null a dangling parent.
  "configuration_policies": tablePolicy("org_id", {"included":["id","org_id","partner_id","parent_policy_id","name","description","status","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "connection_health_incidents": tablePolicy("org_id", {"included":["id","partner_id","org_id","owner_user_id","source_kind","source_id","condition","severity","display_name","fix_href","owner_fix_href","view_permission","repair_permission","first_failed_at","opened_at","last_observed_at","healthy_streak","flap_count","resolved_at","resolution","pending_notice","notified_user_ids","event_state"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["detail"]}),
  "cipp_devices": tablePolicy("org_id", {"included":["id","integration_id","org_id","tenant_id","device_id","display_name","trust_type","compliance_state","operating_system","os_version","model","manufacturer","enrollment_state","synced_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "cipp_groups": tablePolicy("org_id", {"included":["id","integration_id","org_id","tenant_id","group_id","display_name","description","visibility","membership_rule","created_on","updated_on","synced_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["group_types"]}),
  "cipp_licenses": tablePolicy("org_id", {"included":["id","integration_id","org_id","tenant_id","sku_id","sku_part_number","consumed","available","synced_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "cipp_mfa": tablePolicy("org_id", {"included":["id","integration_id","org_id","tenant_id","upn","display_name","mfa_enabled","is_admin","synced_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["methods"]}),
  "cipp_sync_runs": tablePolicy("org_id", {"included":["id","integration_id","org_id","tenant_id","kind","status","error","started_at","finished_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "cipp_tech_commands": tablePolicy("org_id", {"included":["id","integration_id","org_id","tenant_id","command","status","error","started_at","finished_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "cipp_tenant_mappings": tablePolicy("org_id", {"included":["id","integration_id","partner_id","cipp_tenant_id","cipp_tenant_domain","cipp_tenant_name","cipp_delegated_privilege_status","cipp_excluded","org_id","ignored","source","last_seen_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "contact_custom_field_values": tablePolicy("org_id", {"included":["id","contact_id","org_id","field_key","value","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "contact_external_links": tablePolicy("org_id", {"included":["id","contact_id","org_id","system","external_id","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "contact_roles": tablePolicy("org_id", {"included":["id","contact_id","org_id","role","is_primary","site_id","device_group_id","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // Every column `included` is the POINT of #3258: the same PII sat in
  // organizations.billing_contact / sites.contact as unshaped jsonb, was
  // therefore classified excludedOpen, and was silently dropped from every
  // tenant export. Real columns follow the established convention for person
  // data (users.email/name/phone_number, tickets.submitter_email).
  "contacts": tablePolicy("org_id", {"included":["id","org_id","site_id","name","email","phone","mobile","title","roles","is_primary","notes","created_by","created_at","updated_at","created_via","requester_confirmed_by","requester_confirmed_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "contract_billing_period_outcomes": tablePolicy("org_id", {
    included: ["contract_billing_period_id","org_id","contract_id","invoice_id",
               "snapshot_device_total","uncovered_total","flagged_total",
               "billed_overage_total","generated_at"],
    reviewedIncluded: [], excludedSensitive: [],
    // DELIBERATE non-portability (#3205 W07 decision 3), not an oversight: these
    // two are jsonb, so the open-container rule excludes them from every tenant
    // export. The scalar totals above are the exported facts, and the billed
    // overage is additionally a real priced row in invoice_lines (fully
    // exported). Do NOT "fix" this by promoting either column to `included`.
    excludedOpen: ["uncovered_by_role","overages"],
  }),
  "contract_billing_periods": tablePolicy("org_id", {"included":["id","contract_id","org_id","period_start","period_end","invoice_id","generated_at","auto_issue_state","auto_issue_owed_at","auto_issue_attempts","auto_issue_next_attempt_at","auto_issue_draft_updated_at","auto_issued_at","auto_issue_unconfirmed_mails","auto_issue_last_error"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // contract_documents (#8865 W1b): evidence-snapshot columns join `included`
  // (as on quote_acceptances); content_sha256 / content_hash_version are
  // reviewedIncluded (as quote_acceptances.hash_version). template_name_snapshot
  // (#10294) is the template name frozen at signing — part of the signed record.
  "contract_documents": tablePolicy("org_id", {"included":["id","org_id","quote_id","quote_acceptance_id","contract_id","template_id","template_version_id","rendered_html","mime","byte_size","sha256","created_at","source_kind","agreement_request_id","signer_name","signer_email","signed_at","signer_ip","signer_user_agent","acceptance_origin","acceptance_method","acceptance_reference","recorded_by_user_id","acceptance_render_locale","template_name_snapshot","certificate_version"],"reviewedIncluded":["content_sha256","content_hash_version"],"excludedSensitive":[],"excludedOpen":["pdf_data"]}),
  "contract_hour_periods": tablePolicy("org_id", {"included":["id","contract_line_id","contract_id","org_id","period_start","period_end","included_hours","carried_in_hours","consumed_hours","overage_hours","carried_out_hours","foreign_currency_hours","entry_count","overage_unit_price","currency_code","overage_invoice_id","close_source","closed_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "contract_lines": tablePolicy("org_id", {"included":["id","contract_id","org_id","line_type","description","catalog_item_id","unit_price","manual_quantity","site_id","site_name","device_roles","device_group_id","device_group_name","included_quantity","overage_mode","overage_unit_price","rollover_policy","rollover_cap_hours","hour_block_alert_pct","hour_block_first_period_start","hour_block_retired_at","taxable","sort_order","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "contract_renewal_notices": tablePolicy("org_id", {"included":["id","contract_id","org_id","end_date","kind","sent_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "contract_skipped_billing_periods": tablePolicy("org_id", {"included":["id","org_id","contract_id","period_start","period_end","reason","resolved","resolution_note","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "contract_template_versions": tablePolicy("org_id", {"included":["id","template_id","org_id","partner_id","version_number","status","source_type","body_html","mime","byte_size","sha256","published_at","created_by","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["file_data","declared_variables"]}),
  "contract_templates": tablePolicy("org_id", {"included":["id","org_id","partner_id","name","description","status","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "contracts": tablePolicy("org_id", {"included":["autopay_excluded","id","partner_id","org_id","name","status","billing_timing","interval_months","start_date","end_date","next_billing_at","auto_issue","auto_renew","renewal_term_months","renewal_notice_days","currency_code","notes","terms","created_by","created_at","updated_at","source_quote_id"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "custom_field_definitions": tablePolicy("org_id", {"included":["id","org_id","partner_id","name","field_key","type","required","device_types","created_at","updated_at","script_write"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["options","default_value"]}),
  // customer_email_domains verification (portal registration W5, #11382):
  // verification_token is the DNS proof secret (excludedSensitive);
  // verified_evidence is jsonb (excludedOpen).
  "customer_email_domains": tablePolicy("org_id", {"included":["id","partner_id","org_id","domain","auto_create_contact","is_active","created_by","created_at","updated_at","verified_at","verified_method","verified_by_user_id","last_checked_at","last_passed_at","last_check_status","check_failures","cleared_at","cleared_reason"],"reviewedIncluded":[],"excludedSensitive":["verification_token"],"excludedOpen":["verified_evidence"]}),
  "delegant_m365_connections": tablePolicy("org_id", {"included":["id","org_id","customer_label","customer_display_name","delegant_org_id","delegant_connection_id","m365_tenant_id","status","last_verified_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "deliverable_template_items": tablePolicy("org_id", {"included":["id","set_id","org_id","partner_id","name","description","cadence","lead_days","grace_days","artifact_required","completion_mode","instructions","checklist_template_id","auto_evidence_report_type","portal_visible","sort_order","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "deliverable_template_sets": tablePolicy("org_id", {"included":["id","org_id","partner_id","name","description","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "deployment_invites": tablePolicy("org_id", {"included":["id","partner_id","org_id","enrollment_key_id","custom_message","sent_at","clicked_at","enrolled_at","device_id","status"],"reviewedIncluded":["invited_email","invited_by_api_key_id"],"excludedSensitive":[],"excludedOpen":[]}),
  "deployments": tablePolicy("org_id", {"included":["id","org_id","name","type","target_type","status","created_by","created_at","started_at","completed_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["payload","target_config","schedule","rollout_config"]}),
  "device_agent_health_latest": tablePolicy("org_id", {"included":["device_id","org_id","observation_id","received_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "device_boot_metrics": tablePolicy("org_id", {"included":["id","device_id","org_id","boot_timestamp","bios_seconds","os_loader_seconds","desktop_ready_seconds","total_boot_seconds","startup_item_count","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["startup_items"]}),
  // device_broken_installs / patch_install_outcomes (#14129): install-outcome history and the
  // broken-install records it opens. No json/jsonb/bytea. Reported package ids, versions and winget
  // codes are pattern-checked; agent_version, os_build and arch are the device's own facts copied
  // from the devices row (included there too), length-bounded. display_name (#14618) is the app name
  // read from the curated catalog or the device's own patch report when the record opened: plain text.
  // Every column `included`.
  "device_broken_installs": tablePolicy("org_id", {"included":["id","org_id","device_id","source","package_id","status","from_version","failed_version","display_name","opened_outcome_id","restore_result","alert_id","alert_deferred_until","last_verified_at","next_verify_at","opened_at","closed_at","closed_by"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "device_change_log": tablePolicy("org_id", {"included":["id","device_id","org_id","fingerprint","timestamp","change_type","change_action","subject","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["before_value","after_value","details"]}),
  "device_config_state": tablePolicy("org_id", {"included":["device_id","org_id","file_path","config_key","value_truncated","collected_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":["config_value"],"excludedOpen":[]}),
  "device_connections": tablePolicy("org_id", {"included":["id","device_id","org_id","protocol","local_addr","local_port","remote_addr","remote_port","state","pid","process_name","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // Closes the gap where devices.custom_fields is excludedOpen (every
  // json/jsonb column must be) and every custom-field value therefore
  // vanished from the tenant export (#3257 W05). field_key is denormalized
  // here precisely so this projection is readable without a join.
  "device_custom_field_values": tablePolicy("org_id", {"included":["id","device_id","org_id","definition_id","field_key","value_text","value_number","value_bool","value_date","source","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "device_disks": tablePolicy("org_id", {"included":["id","device_id","org_id","mount_point","device","fs_type","total_gb","used_gb","free_gb","used_percent","health","is_os_volume","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "device_event_logs": tablePolicy("org_id", {"included":["id","device_id","org_id","timestamp","level","category","source","event_id","message","to_forward","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["details"],"specific":{"search_vector":{"decision":"exclude","rationale":"PostgreSQL tsvector search-index data is derived from event content and is not needed in a portable tenant export."}}}),
  // `system` and `external_id` are tenant IDENTIFIERS, not secrets — the same
  // classification organization_external_links and contact_external_links carry.
  "device_external_links": tablePolicy("org_id", {"included":["id","device_id","org_id","partner_id","system","source_instance","external_id","label","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // W02 multi-volume (spec §4): scan_path is a normalised path string, kind is
  // a closed catalog value ('files'|'system'), and command_id / scan_generation /
  // last_applied_command_id are plain device_commands identifiers. These are
  // ordinary customer-visible
  // operational data — no open container, no SUSPICIOUS_NAME_PARTS hit — so
  // `included`. `plan` and `executed_actions` stay `excludedOpen` (jsonb), so
  // a system run's action list does not appear in a tenant export while kind,
  // status, bytes_reclaimed and requested_at do. Accepted.
  "device_filesystem_cleanup_runs": tablePolicy("org_id", {"included":["id","device_id","org_id","scan_path","kind","command_id","requested_by","requested_at","approved_at","bytes_reclaimed","status","error","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["plan","executed_actions"]}),
  "device_filesystem_scan_state": tablePolicy("org_id", {"included":["device_id","scan_path","scan_generation","last_applied_command_id","org_id","last_run_mode","last_baseline_completed_at","last_disk_used_percent","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["checkpoint","aggregate","hot_directories"]}),
  "device_filesystem_snapshots": tablePolicy("org_id", {"included":["id","device_id","org_id","scan_path","captured_at","trigger","partial","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["summary","largest_files","largest_dirs","temp_accumulation","old_downloads","unrotated_logs","trash_usage","duplicate_candidates","cleanup_candidates","errors","raw_payload"]}),
  "device_function_assessments": tablePolicy("org_id", {"included":["id","org_id","device_id","function_key","label","confidence","source","run_id","report_run_id","active","superseded_at","created_by_user_id","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["evidence"]}),
  "device_group_admissions": tablePolicy("org_id", {"included":["group_id","device_id","org_id","state","decided_by","decided_at","group_revision","kept_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "device_group_memberships": tablePolicy("org_id", {"included":["device_id","group_id","org_id","is_pinned","added_at","added_by"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "device_groups": tablePolicy("org_id", {"included":["id","org_id","partner_id","filter_revision","evaluated_revision","evaluated_at","evaluation_failed_orgs","evaluation_failed_at","fan_out_owed_at","review_settled_revision","site_id","name","description","type","filter_fields_used","parent_id","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["rules","filter_conditions"]}),
  "device_hardware": tablePolicy("org_id", {"included":["device_id","org_id","cpu_model","cpu_cores","cpu_threads","ram_total_mb","disk_total_gb","gpu_model","serial_number","product_sku","manufacturer","model","motherboard_manufacturer","motherboard_product","motherboard_version","bios_version","system_uuid","memory_slots_total","memory_max_capacity_mb","memory_soldered","memory_observed_at","updated_at","partner_export_updated_at","tpm_attested_at","tpm_ek_mismatch_at","tpm_available"],"reviewedIncluded":[],"excludedSensitive":["tpm_ek_pub_sha256","tpm_ek_mismatch_sha256"],"excludedOpen":[]}),
  "device_hardware_components": tablePolicy("org_id", {"included":["id","device_id","org_id","component_key","component_type","parent_key","source","name","model","serial","firmware","size_bytes","health","state","state_detail","progress_percent","temperature_c","predictive_failure","alert_exempt","unhealthy_streak","critical_streak","healthy_streak","below_critical_streak","predictive_streak","stale","stale_since","first_seen_at","last_seen_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["attributes"]}),
  "device_hardware_events": tablePolicy("org_id", {"included":["id","device_id","org_id","component_key","component_type","event_type","from_health","to_health","from_state","to_state","snapshot_id","occurred_at","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["detail"]}),
  "device_hardware_health": tablePolicy("org_id", {"included":["device_id","org_id","health","collector_health","last_agent_sequence","last_snapshot_id","last_collected_at","last_received_at","last_raid_received_at","last_disk_received_at","poll_interval_minutes","disk_health_interval_minutes","tiers_run","agent_version","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["summary","sources"]}),
  "device_ip_history": tablePolicy("org_id", {"included":["id","device_id","org_id","interface_name","ip_address","ip_type","assignment_type","mac_address","subnet_mask","gateway","dns_servers","first_seen","last_seen","is_active","deactivated_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "device_link_groups": tablePolicy("org_id", {"included":["id","org_id","kind","name","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "device_memory_modules": tablePolicy("org_id", {"included":["id","device_id","org_id","slot_key","slot_index","locator","bank_label","populated","capacity_mb","memory_type","form_factor","speed_mts","configured_speed_mts","manufacturer","part_number","serial_number","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "device_metrics": tablePolicy("org_id", {"included":["device_id","org_id","timestamp","cpu_percent","ram_percent","ram_used_mb","disk_percent","disk_used_gb","disk_activity_available","disk_read_bytes","disk_write_bytes","disk_read_bps","disk_write_bps","disk_read_ops","disk_write_ops","network_in_bytes","network_out_bytes","bandwidth_in_bps","bandwidth_out_bps","process_count"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["interface_stats","custom_metrics"]}),
  "device_mtls_certificates": tablePolicy("org_id", {"included":["id","org_id","device_id","legacy_provenance","state","issued_at","expires_at","activation_expires_at","activated_at","revoked_at","revoke_attempts","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":["provider_certificate_id","serial_number","fingerprint_sha256","public_key_spki","last_revoke_error","next_revoke_attempt_at"],"excludedOpen":[]}),
  "device_network": tablePolicy("org_id", {"included":["id","device_id","org_id","interface_name","mac_address","ip_address","ip_type","is_primary","public_ip","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // #10089 network-isolation episodes (spec §4 buckets): the per-episode break-glass secret is
  // excludedSensitive; allow_snapshot and last_agent_report are jsonb, so excludedOpen. #10102:
  // release_token_public_key is a public key and release_token_required a boolean (no secret; both
  // reviewed for the name heuristic).
  "device_network_isolations": tablePolicy("org_id", {"included":["id","org_id","device_id","incident_id","incident_action_id","desired_state","state","generation","acknowledged_at","acknowledged_by","requested_by_kind","requested_by_user_id","reason","expires_at","dead_man_seconds","remote_relay","mechanism","failure_code","release_kind","command_id","release_command_id","expiry_warned_at","break_glass_ack_seq","last_journal_seq","release_confirmed_at","requested_at","dispatched_at","applied_at","verified_at","release_requested_at","released_at","created_at","updated_at","allow_snapshot_revision","applied_policy_revision","policy_event_seq"],"reviewedIncluded":["release_token_public_key","release_token_required"],"excludedSensitive":["break_glass_secret_enc"],"excludedOpen":["allow_snapshot","last_agent_report"]}),
  // device_oem_policy_side (#11242): derived per-device vendor update policy side; closed codes, ids and timestamps. No open containers.
  // refresh_after is the occurrence rollover instant, not a token: reviewed for the name heuristic.
  "device_oem_policy_side": tablePolicy("org_id", {"included":["device_id","org_id","offered_lane","gates_fingerprint","link_id","link_enabled","reboot_mode","occurrence_key","last_night_start","past_last_night_at","managed_since","computed_at"],"reviewedIncluded":["refresh_after"],"excludedSensitive":[],"excludedOpen":[]}),
  // device_oem_update_status (#11068): one row per device for the vendor update
  // command: closed codes, counters, version strings and timestamps. No open containers.
  "device_oem_update_status": tablePolicy("org_id", {"included":["id","device_id","org_id","lane","applicability","reason","tool_version","occurrence_key","attempts","last_attempt_at","last_scheduled_attempt_at","last_success_at","last_outcome","last_error_code","last_command_id","installed_count","failed_count","reboot_required","bios_version_before","bios_version_after","first_completed_at","run_started_at","return_deadline_at","not_returned_alerted_at","reboot_pending_since","takeover_state","not_supported_tool_version","not_supported_model","bitlocker_after","verified_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "device_ownership_epoch_closures": tablePolicy("org_id", {"included":["device_id","epoch","org_id","closed_at","hostname_snapshot","display_name_snapshot","site_id_snapshot"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "device_ownership_epochs": tablePolicy("org_id", {"included":["device_id","epoch","org_id","site_id","cause","started_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // device_patch_compliance (#15191): derived per-device counts, dates and ids. exceptions is an open container by type.
  "device_patch_compliance": tablePolicy("org_id", {"included":["device_id","org_id","ring_id","os_scanned_at","third_party_scanned_at","os_covered","third_party_covered","os_expected","third_party_expected","os_due_at","third_party_due_at","os_awaiting","third_party_awaiting","evaluated_at","next_evaluation_at","dirty_at","dirty_seq"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["exceptions"]}),
  "device_patches": tablePolicy("org_id", {"included":["id","device_id","org_id","patch_id","status","installed_at","installed_version","available_version","last_checked_at","failure_count","last_error","rollback_available","scope","reported_severity","reported_severity_source","reported_category","reported_update_type","reported_update_owner","reported_requires_reboot","reported_description","reported_title","reported_vendor","reported_package_id","reported_release_date","pending_since","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "device_process_samples": tablePolicy("org_id", {"included":["device_id","org_id","timestamp","agent_timestamp"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["top_processes"]}),
  "device_recovery_keys": tablePolicy("org_id", {"included":["id","device_id","org_id","key_type","volume_mount","protector_id","key_fingerprint","status","escrowed_at","superseded_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":["encrypted_key"],"excludedOpen":[]}),
  "device_registry_state": tablePolicy("org_id", {"included":["device_id","org_id","registry_path","value_name","value_type","value_truncated","collected_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":["value_data"],"excludedOpen":[]}),
  "device_reliability": tablePolicy("org_id", {"included":["device_id","org_id","computed_at","reliability_score","uptime_score","crash_score","hang_score","service_failure_score","hardware_error_score","uptime_7d","uptime_30d","uptime_90d","crash_count_7d","crash_count_30d","crash_count_90d","hang_count_7d","hang_count_30d","hang_count_90d","service_failure_count_7d","service_failure_count_30d","hardware_error_count_7d","hardware_error_count_30d","mtbf_hours","trend_direction","trend_confidence"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["top_issues","details"]}),
  "device_reliability_baselines": tablePolicy("org_id", {"included":["id","org_id","device_id","baseline_at","reason","source","source_ref","note","created_by","created_at","cleared_at","cleared_by"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["before_snapshot"]}),
  "device_reliability_history": tablePolicy("org_id", {"included":["id","device_id","org_id","collected_at","uptime_seconds","boot_time"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["crash_events","app_hangs","service_failures","hardware_errors","raw_metrics"]}),
  // device_restore_point_attempts (#4755): restore-checkpoint attempt ledger —
  // typed columns only (no json/jsonb/bytea, so excludedOpen is empty), no
  // credential material, no SUSPICIOUS_NAME_PARTS hit.
  "device_restore_point_attempts": tablePolicy("org_id", {"included":["id","request_id","org_id","device_id","device_command_id","trigger","status","sequence_number","description","message","policy_revision","accepted_existing_point","existing_point_age_minutes","frequency_minutes","duration_ms","requested_at","attempted_at","received_at","script_execution_id","software_deployment_id","patch_job_id"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "device_sessions": tablePolicy("org_id", {"included":["id","org_id","device_id","username","session_type","os_session_id","login_at","logout_at","duration_seconds","idle_minutes","activity_state","login_performance_seconds","is_active","last_activity_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["metadata"]}),
  "device_software_inventory_state": tablePolicy("org_id", {"included":["device_id","org_id","latest_observation_id","latest_accepted_observation_id","visible_observation_id","has_accepted_v2","visible_item_count","updated_at","visible_digest","confirmed_at","confirmed_report_digest"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "device_time_daily": tablePolicy("org_id", {"included":["device_id","org_id","day","worst_health","finding_codes","source","source_kind","sync_type","last_successful_sync_at","snapshot_count","expected_timezone","timezone_windows_id","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "device_time_status": tablePolicy("org_id", {"included":["device_id","org_id","last_sequence","collected_at","received_at","agent_version","health","findings","sync_type","ntp_server","special_poll_interval_seconds","policy_managed","policy_managed_values","service_state","service_start_type","host_time_provider_enabled","status_method","source","source_kind","last_successful_sync_at","last_sync_error","stratum","poll_interval_seconds","join_type","domain_role","domain_dns","forest_dns","pdc_name","timezone_windows_id","timezone_bias_minutes","timezone_auto_update","expected_timezone","expected_timezone_windows_id","expected_timezone_source","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["finding_details","event_marks","recent_events","finding_streaks","enforcement"]}),
  // device_volume_usage_daily / device_volumes (#13090): per-volume disk history and its catalog:
  // volume keys, mount points, backing device paths, filesystem types, byte counts, UTC days
  // and timestamps. No open containers. The forecast columns (W03a, C4) are scalars too: a
  // closed state token, a pace, UTC days, a day count, a flag and byte counts.
  "device_volume_usage_daily": tablePolicy("org_id", {"included":["org_id","device_id","volume_id","sample_day","observed_at","total_bytes","used_bytes","free_bytes"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "device_volumes": tablePolicy("org_id", {"included":["id","org_id","device_id","volume_key","mount_point","fs_type","backing_device","is_os_volume","first_recorded_on","last_recorded_on","created_at","updated_at","forecast_state","pace_bytes_per_day","projected_full_on","earliest_full_on","forecast_basis_days","forecast_uses_estimated","forecast_computed_for","forecast_total_bytes","forecast_free_bytes"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "device_vulnerabilities": tablePolicy("org_id", {"included":["id","org_id","device_id","vulnerability_id","software_inventory_id","resolved_observation_id","status","risk_score","match_confidence","detected_at","resolved_at","mitigation_note","accepted_by","accepted_until","ticket_id","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "device_wake_attempts": tablePolicy("org_id", {"included":["id","org_id","device_id","relay_device_id","relay_hostname","device_command_id","requested_by","bulk_id","macs","broadcast","outcome","refusal_code","boot_after_send","send_count","requested_at","deadline_at","resolved_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "device_wake_status": tablePolicy("org_id", {"included":["device_id","org_id","readiness_state","reason_codes","vendor","fingerprint","agent_version","proof_fingerprint","collected_at","received_at","last_apply_at","last_wired_adapter_seen_at","last_came_online_at","last_apply_result","consecutive_timeouts","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["details"]}),
  "device_warranty": tablePolicy("org_id", {"included":["id","device_id","manual_asset_id","org_id","manufacturer","serial_number","status","warranty_start_date","warranty_end_date","is_subscription","data_source","last_sync_at","last_sync_error","next_sync_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["entitlements"]}),
  "device_workload_runtimes": tablePolicy("org_id", {"included":["id","device_id","org_id","runtime","detection","collection","complete","runtime_version","observed_count","reported_count","last_error","collected_at","last_attempt_at","last_success_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // upstream_status / upstream_digest / upstream_checked_at (W05 #8194): the
  // image-currency verdict for the tenant's own row — a closed status token,
  // a public registry content digest and a timestamp. No SUSPICIOUS_NAME_PARTS
  // hit, no open container. behind_since (W06 #8195): a timestamp, same class.
  "device_workloads": tablePolicy("org_id", {"included":["id","device_id","org_id","runtime","kind","workload_id","name","state","raw_state","image_ref","image_repository","image_tag","image_digest","image_id","image_provenance","guest_os","compose_project","compose_service","compose_working_dir","restart_policy","cpu_count","memory_mb","started_at","runtime_created_at","first_seen_at","last_seen_at","updated_at","upstream_status","upstream_digest","upstream_checked_at","behind_since"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // risk metadata: withheld so a subject-access export cannot be used to tune evasion
  // log_shipping_state / log_shipping_failure_started_at /
  // log_shipping_last_error (#8608): agent-reported log-shipping health. A
  // closed-vocabulary state token (ok|quiet|failing), a server-clock timestamp
  // and a closed-vocabulary error token (never raw error text, never jsonb), so
  // all three are ordinary scalars a tenant is entitled to see: `included`.
  // watchdog_install_state / watchdog_install_error_class /
  // watchdog_install_since (#8620): agent-reported watchdog install health. Two
  // closed-vocabulary varchar tokens and a server-clock timestamp — never raw
  // error text, never jsonb — so all three are ordinary scalars: `included`.
  // control_plane_block_kind (#8868): a closed-enum varchar (web_filter |
  // captive_portal | plaintext_unknown | untrusted_certificate), non-null only
  // while an agent-reported block episode is active: `included`.
  // control_plane_block (#8868): jsonb holding the last episode, including
  // host and certificate-issuer text supplied by whatever answered on the
  // device's network. Any jsonb is an open container: `excludedOpen`.
  // reboot_scheduled_at / reboot_deadline / reboot_source /
  // reboot_deferrals_used / reboot_max_deferrals (#3207 W5): the scheduled
  // end-user restart denormalized from the heartbeat. Two timestamps, a
  // lowercase source token ('patch_job' | 'maintenance_window' | 'manual') and
  // two small counters — ordinary operational state a tenant is entitled to
  // see, no open containers and no SUSPICIOUS_NAME_PARTS hit. They are scalars
  // precisely so they can live in `included`; a jsonb blob would have been
  // forced into excludedOpen and dropped out of the export.
  "devices": tablePolicy("org_id", {"included":["id","org_id","site_id","agent_id","mtls_cert_serial_number","mtls_cert_expires_at","mtls_cert_issued_at","mtls_cert_cf_id","mtls_renewal_requested_serial","quarantined_at","quarantined_reason","last_seen_ip","enrollment_ip","hostname","display_name","os_type","device_role","device_role_source","device_function","device_function_source","is_ephemeral","is_virtual","virtualization_platform","os_version","os_build","architecture","agent_version","status","last_seen_at","last_log_at","last_patch_scan_at","enrolled_at","enrolled_by","install_enrolled_at","link_group_id","link_group_role","tags","last_user","uptime_seconds","is_headless","pending_reboot","reboot_scheduled_at","reboot_deadline","reboot_source","reboot_deferrals_used","reboot_max_deferrals","watchdog_status","watchdog_last_seen","watchdog_version","backup_version","helper_version","agent_server_url","agent_edition","watchdog_edition","migration_required","edition_migration_dispatched_at","update_offer_withheld_reason","update_offer_withheld_since","update_attempt_target_version","update_attempt_started_at","update_attempt_last_at","update_attempt_count","helper_install_issue","helper_install_issue_since","log_shipping_state","log_shipping_failure_started_at","log_shipping_last_error","watchdog_install_state","watchdog_install_error_class","watchdog_install_since","control_plane_block_kind","helper_lifecycle_mode","main_agent_silent_since","outbound_network_policy_version","network_isolation_version","network_isolation_mechanism","network_isolation_unsupported_reason","network_isolation_ready","network_isolation_dead_man","peripheral_policy_protocol_version","rollback_protocol_version","pam_lifetime_protocol_version","pam_reconciliation_reset_protocol_version","pam_user_notify_protocol_version","revocation_lease_protocol_version","desktop_fence_protocol_version","consent_prompt_protocol_version","backup_read_protocol_version","backup_integrity_protocol_version","backup_write_protocol_version","backup_hyperv_checkpoint_protocol_version","uninstall_intent_at","possible_replacement_of_device_id","possible_replacement_reason","possible_replacement_detected_at","decommissioned_at","created_at","updated_at","partner_export_updated_at","maintenance_started_at","maintenance_until","maintenance_reason","maintenance_started_by","recovered_at","recovered_from_snapshot_id","purchase_date","purchase_date_source","ownership_epoch","agent_identity_epoch_ack","install_incarnation","incarnation_started_at","last_reattached_at","rebind_protocol_version","assist_principal_protocol_version","assist_identity_enforced_at","workload_inventory_protocol_version","hosts_workloads","workload_runtimes","site_assignment_confirmed_at","network_attachment_epoch","network_attachment_sequence","network_attachment_digest","network_attachments_confirmed_at","backup_seed_protocol_version","backup_manifest_protocol_version"],"reviewedIncluded":["script_secret_env_version","token_issued_at","previous_token_expires_at","watchdog_token_issued_at","previous_watchdog_token_expires_at","helper_token_issued_at","previous_helper_token_expires_at","pending_token_expires_at","agent_token_suspended_at","agent_token_suspended_reason"],"excludedSensitive":["agent_token_hash","previous_token_hash","watchdog_token_hash","previous_watchdog_token_hash","helper_token_hash","previous_helper_token_hash","pending_token_hash","pending_watchdog_token_hash","pending_helper_token_hash","enrollment_ip_class","enrollment_ip_asn","enrollment_ip_classified_at"],"excludedOpen":["custom_fields","management_posture","tcc_permissions","desktop_access","battery_status","active_vpns","rollback_component_versions","control_plane_block"]}),
  // #5213 — `source` is a three-value classifier (scan|unifi|manual), the same
  // shape as type_source; `url` is ordinary customer inventory data. Neither is
  // jsonb/bytea and neither matches SUSPICIOUS_NAME_PARTS, so both are plain
  // `included`.
  //
  // Network device page truth W01 (spec §4.3, §5) — status_observed_at /
  // status_source date and attribute the is_online verdict; last_probe_* record
  // one on-demand ICMP probe (a timestamp, a three-value state, a latency and
  // the agent command id it correlates to). All six are scalars, none is an
  // open container, and `last_probe_ref` does NOT match SUSPICIOUS_NAME_PARTS
  // ('refresh' is the entry, 'ref' is not a prefix match) — plain `included`.
  "diagnostic_access_grants": tablePolicy("org_id", {"included":["id","org_id","device_id","status","requested_by_user_id","beneficiary_kind","beneficiary_id","source","requested_at","request_expires_at","purpose","operations","sensitive_classes","duration_minutes","approved_by_user_id","approved_at","expires_at","denied_by_user_id","denied_at","denial_reason","decided_assurance_level","decided_via","revoked_at","revoked_by_user_id","revoke_reason","last_used_at","use_count","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["scopes"]}),
  "discovered_assets": tablePolicy("org_id", {"included":["id","org_id","site_id","ip_address","mac_address","hostname","label","netbios_name","asset_type","approval_status","is_online","approved_by","approved_at","dismissed_by","dismissed_at","manufacturer","model","response_time_ms","linked_device_id","link_source","auto_link_suppressed_at","type_source","detected_asset_type","detected_type_source","first_seen_at","last_seen_at","last_job_id","discovery_methods","notes","tags","source","url","status_observed_at","status_source","last_probe_at","last_probe_status","last_probe_response_ms","last_probe_ref","created_at","updated_at","last_network_id"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["open_ports","os_fingerprint","snmp_data"]}),
  "discovery_jobs": tablePolicy("org_id", {"included":["id","profile_id","org_id","site_id","agent_id","status","scheduled_at","started_at","completed_at","hosts_scanned","hosts_discovered","new_assets","topology_deadline_at","topology_config_generation","created_at","updated_at","network_id","cross_network_asset_updates"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["errors","topology_dispatch","network_dispatch"]}),
  "discovery_profile_snmp_grants": tablePolicy("org_id", {"included":["id","org_id","profile_id","gateway_id","granted_by","granted_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "discovery_profiles": tablePolicy("org_id", {"included":["id","org_id","site_id","name","description","enabled","subnets","exclude_ips","methods","snmp_communities","deep_scan","identify_os","resolve_hostnames","timeout","concurrency","pinned_device_id","created_by","created_at","updated_at","network_id","snmp_grant_mode"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["port_ranges","snmp_credentials","schedule","alert_settings"]}),
  "dns_event_aggregations": tablePolicy("org_id", {"included":["id","org_id","date","integration_id","device_id","domain","category","total_queries","blocked_queries","allowed_queries"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "dns_filter_integrations": tablePolicy("org_id", {"included":["id","org_id","provider","name","description","is_active","last_sync","last_sync_status","last_sync_error","total_events_processed","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":["api_key","api_secret"],"excludedOpen":["config"]}),
  "dns_policies": tablePolicy("org_id", {"included":["id","org_id","integration_id","name","description","type","sync_status","last_synced","sync_error","is_active","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["domains","categories","pending_removals"]}),
  "dns_security_events": tablePolicy("org_id", {"included":["id","org_id","integration_id","device_id","timestamp","domain","query_type","action","category","threat_type","threat_score","source_ip","source_hostname","provider_event_id","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["metadata"]}),
  "dr_executions": tablePolicy("org_id", {"included":["id","plan_id","org_id","execution_type","status","started_at","completed_at","initiated_by","created_at"],"reviewedIncluded":["authorization_principal_kind","authorization_principal_id","authorization_grant_revision","authorization_state","authorization_denial_code","authorization_checked_at"],"excludedSensitive":[],"excludedOpen":["results"]}),
  "dr_plan_groups": tablePolicy("org_id", {"included":["id","plan_id","org_id","name","sequence","depends_on_group_id","estimated_duration_minutes"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["devices","restore_config"]}),
  "dr_plans": tablePolicy("org_id", {"included":["id","org_id","name","description","status","rpo_target_minutes","rto_target_minutes","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // EDR provider framework W01 (#8164 / #8165, spec §5).
  //
  // payload / details / vendor_raw are jsonb -> excludedOpen by the container
  // rule: vendor records and action payloads are whatever the vendor returns
  // and may embed capabilities. mac_addresses / ip_addresses /
  // mitre_techniques are text[] (udt `_text`), not an open-container type, so
  // they stay `included` (spec §4.2 chose text[] for mitre_techniques for
  // exactly this reason). No included name matches SUSPICIOUS_NAME_PARTS
  // (`detection_cursor` is a vendor paging cursor, not a token).
  "edr_actions": tablePolicy("org_id", {"included":["id","connection_id","partner_id","org_id","tenant_id","endpoint_id","detection_id","breeze_device_id","provider","action","requested_by","requested_via","ai_session_id","approval_id","status","vendor_action_id","error","detached_at","requested_at","submitted_at","completed_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["payload"]}),
  "edr_detections": tablePolicy("org_id", {"included":["id","connection_id","partner_id","org_id","tenant_id","endpoint_id","vendor_endpoint_id","breeze_device_id","provider","vendor_detection_id","vendor_kind","severity","vendor_severity","status","vendor_status","notified_severity","detached_at","device_detached_at","last_site_id","title","category","threat_name","file_path","process_name","mitre_techniques","detected_at","resolved_at","last_vendor_update_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["details"]}),
  "edr_endpoints": tablePolicy("org_id", {"included":["id","connection_id","partner_id","org_id","tenant_id","provider","vendor_endpoint_id","hostname","fqdn","serial_number","mac_addresses","ip_addresses","os_platform","os_name","endpoint_type","agent_version","health","online","isolation_state","tamper_protection","policy_name","last_seen_at","vendor_detail_synced_at","breeze_device_id","device_match_source","first_seen_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["vendor_raw"]}),
  // edr_tenants: the per-tenant installer secret is credential material. The
  // partner console credential lives on edr_connections, which has no org_id
  // and therefore no entry in this registry at all.
  "edr_tenants": tablePolicy("org_id", {"included":["id","connection_id","partner_id","vendor_tenant_id","vendor_tenant_name","vendor_parent_id","vendor_tenant_type","vendor_external_code","api_host","org_id","mapping_source","endpoint_count","open_detection_count","last_seen_at","vendor_missing_since","last_inventory_sync_at","last_inventory_sync_status","last_inventory_sync_error","last_detection_sync_at","last_detection_sync_status","last_detection_sync_error","detection_cursor","created_at","updated_at","unsupported_actions","unsupported_actions_at","installer_fetched_at","installer_expires_at","installer_fetch_error"],"reviewedIncluded":[],"excludedSensitive":["installer_secret_encrypted"],"excludedOpen":[]}),
  "elevation_audit": tablePolicy("org_id", {"included":["id","org_id","elevation_request_id","event_type","actor","actor_user_id","occurred_at","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["details"]}),
  "elevation_requests": tablePolicy("org_id", {"included":["id","org_id","site_id","partner_id","device_id","device_epoch","flow_type","subject_user_id","subject_username","reason","target_executable_path","target_executable_signer","target_publisher","status","revision","requested_at","approved_at","expires_at","expired_at","revoked_at","revoked_by_user_id","revoked_reason","approved_by_user_id","denied_by_user_id","denial_reason","parent_approval_id","software_policy_match_id","execution_id","tool_name","action_digest","risk_tier","decided_assurance_level","decided_via","authenticator_device_id","session_started_at","session_ended_at","client_ip","user_agent","device_unable_at","device_unable_reason","device_unable_detail","withdrawn_at","withdrawn_reason","created_at","updated_at"],"reviewedIncluded":["target_executable_hash"],"excludedSensitive":[],"excludedOpen":["metadata"]}),
  // Endpoint live chat (#8743 W03). body is chat text between the technician
  // and the device user (same class as ticket_comments.content): included.
  // sender_session (the agent-attested OS session of a reply) is jsonb, so
  // excludedOpen. client_nonce is a per-message idempotency key, not a secret.
  "endpoint_conversation_messages": tablePolicy("org_id", {"included":["id","conversation_id","org_id","device_id","direction","body","body_length","body_purged_at","client_nonce","sender_user_id","command_id","error_code","delivered_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["sender_session"]}),
  "endpoint_conversations": tablePolicy("org_id", {"included":["id","org_id","device_id","channel","status","allow_user_reply","opened_by","open_command_id","target_username","win_session_id","error_code","close_reason","closed_by","last_activity_at","closed_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // Endpoint messaging (#8742 W02). title/body are customer-authored message
  // text (same class as ticket_comments.content): included. target_spec (the
  // send's target selector) and branding (the sender snapshot) are jsonb, so
  // excludedOpen. body_sha256 is a content digest of the exported body, not a
  // credential verifier, and trips no SUSPICIOUS_NAME_PARTS entry.
  "endpoint_message_deliveries": tablePolicy("org_id", {"included":["id","endpoint_message_id","org_id","device_id","command_id","status","surface","error_code","delivered_at","displayed_at","acknowledged_at","dismissed_at","retracted_at","retract_command_id","expires_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "endpoint_message_receipts": tablePolicy("org_id", {"included":["id","delivery_id","org_id","device_id","session_key","session_username","event_type","occurred_at","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "endpoint_messages": tablePolicy("org_id", {"included":["id","org_id","batch_id","client_message_id","created_by","target_mode","title","body","severity","requires_ack","expires_at","ai_initiator_kind","ai_session_id","ai_agent_run_id","body_sha256","body_length","body_purged_at","resend_of_id","retracted_at","retracted_by","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["target_spec","branding"]}),
  // source_link_key_id / source_link_key_generation (fix round, #2776
  // lineage follow-up): a plain self-referencing row id and an integer
  // generation snapshot recording which parent short-link row (and which of
  // its rotation epochs) minted this child — same shape/treatment as
  // bootstrap_token_id + credential_generation above, just for the
  // /s/:code redemption path instead of the bootstrap-token path. Neither
  // is a bearer credential, secret, hash, or verifier.
  "enrollment_keys": tablePolicy("org_id", {"included":["id","org_id","site_id","name","usage_count","max_usage","expires_at","created_by","created_at","installer_platform","support_session_id","source_link_key_id","source_link_key_generation"],"reviewedIncluded":["bootstrap_token_id"],"excludedSensitive":["key","key_secret_hash","short_code"],"excludedOpen":[],"specific":{"credential_generation":{"decision":"include","rationale":"Server-maintained positive integer rotation epoch; not a bearer credential, secret, hash, or verifier.","reviewedSensitiveName":true}}}),
  "escalation_policies": tablePolicy("org_id", {"included":["id","org_id","partner_id","name","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["steps"]}),
  "event_delivery_receipts": tablePolicy("org_id", {"included":["event_id","subscriber_id","org_id","event_type","mode","status","attempts","last_error","created_at","updated_at","delivered_at","next_attempt_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["event"]}),
  "executive_summaries": tablePolicy("org_id", {"included":["id","org_id","period_type","period_start","period_end","generated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["device_stats","alert_stats","patch_stats","sla_stats","trends","highlights"]}),
  // AI Suggested Fixes W1. signature_facets is jsonb -> excludedOpen (CLAUDE.md).
  // signature_key / broad_key are sha256 hex of structured facets, not secrets
  // (neither matches SUSPICIOUS_NAME_PARTS). rebuild_pending_org_ids is a uuid[]
  // of tenant identifiers, not json/jsonb/bytea, so `included` (precedent:
  // ai_agent_runs.intent_ids).
  // ai_memory_blocks: deliberately absent — no `org_id` column (owner_org_id); owner rows cascade by FK; see migration 2027-01-04-110100-ai-memory-blocks.sql header (Wisp W03, w00 A9). If it is ever
  // registered: content (jsonb) is excludedOpen; source_session_id is included.
  "fix_memory": tablePolicy("org_id", {"included":["id","org_id","partner_id","signature_version","signature_key","broad_key","os_type","fix_kind","fix_identity","script_id","script_version_id","builtin_action","playbook_id","instructions_ref","attempts","verified_count","failed_count","recurred_count","up_votes","down_votes","rolling_success_rate","consecutive_failures","consecutive_verified","recent_outcomes","status","retired_by","retired_at","last_verified_at","stale_since","rebuild_pending_org_ids","rebuild_attempted_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "fix_outcomes": tablePolicy("org_id", {"included":["id","org_id","partner_id","device_id","suggestion_id","source_type","source_id","alert_id","anomaly_episode_id","signature_version","signature_key","broad_key","os_type","fix_kind","fix_identity","script_id","script_version_id","builtin_action","playbook_id","instructions_ref","script_execution_id","action_command_id","action_cleanup_run_id","state","state_reason","human_vote","voted_by","voted_at","recovered_at","deadline_at","holding_until","terminal_at","counted_at","recount_requested_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["signature_facets"]}),
  "fleet_finding_devices": tablePolicy("org_id", {"included":["finding_id","org_id","device_id","source_kind","source_row_id","first_seen_at","last_seen_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["member_evidence"]}),
  "fleet_design_applied_items": tablePolicy("org_id", {"included":["id","org_id","report_run_id","item_ref","item_kind","status","step","error","applied_by_user_id","applied_at","rolled_back_by_user_id","rolled_back_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["created_refs","before_image"]}),
  "fleet_findings": tablePolicy("org_id", {"included":["id","org_id","kind","semantic_key","algorithm_version","status","severity","title","summary","device_count","revision","first_seen_at","last_seen_at","last_reconciled_at","acknowledged_at","acknowledged_by","dismissed_at","dismissed_by","dismiss_notes","resolved_at","resolution_reason","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["evidence"]}),
  "fleet_remediation_run_targets": tablePolicy("org_id", {"included":["run_id","org_id","target_device_uuid","hostname_snapshot","site_id_snapshot","status","device_command_id","skip_reason","queued_at","completed_at"],"reviewedIncluded":[],"excludedSensitive":["result_summary"],"excludedOpen":[]}),
  "fleet_remediation_runs": tablePolicy("org_id", {"included":["id","org_id","finding_id","finding_revision","action_kind","script_id","command_type","status","target_count","succeeded_count","failed_count","skipped_count","created_by","created_at","started_at","completed_at","run_as"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["parameter_snapshot"]}),
  // Tool Catalog W06 (#5221, 2027-01-09-100000). findings, the source snapshot
  // and the last divergence are open containers; the digests are sha256 of the
  // source automation and the draft document.
  "flow_automation_conversions": tablePolicy("org_id", {"included":["id","org_id","partner_id","automation_id","flow_id","state","fidelity","shadow_runs","shadow_divergences","shadow_started_at","shadow_last_at","switch_at","switched_at","revert_at","converted_by","switched_by","reverted_by","divergence_acknowledged","scope_widening_accepted","created_at","updated_at"],"reviewedIncluded":["source_digest","document_digest"],"excludedSensitive":[],"excludedOpen":["findings","source_snapshot","shadow_last_divergence"]}),
  // Tool Catalog W04 (#5219, 2027-01-06-130000-flow-runs.sql). Every jsonb
  // body (publication snapshot, pins, pre-approval bindings, trigger payload,
  // run inputs, rendered step input, step output) is an open container.
  // flow_runs.lease_token is the slice's execution capability (every
  // checkpoint write is conditional on it), not tenant data.
  "flow_run_steps": tablePolicy("org_id", {"included":["ai_cost_cents","id","run_id","org_id","step_id","item_index","attempt","tool","tool_source","tier","status","approval_mode","output_truncated","error_code","error","action_intent_id","approved_by_user_id","started_at","finished_at","duration_ms"],"reviewedIncluded":["ai_input_tokens","ai_output_tokens"],"excludedSensitive":[],"excludedOpen":["rendered_input","output"]}),
  "flow_runs": tablePolicy("org_id", {"included":["parent_agent_run_id","id","org_id","flow_id","flow_version_id","definition_version","trigger_kind","triggered_via","status","pre_approvals_honored","current_step_id","current_item_index","resume_seq","lease_expires_at","wake_at","dedupe_key","chain_depth","caused_by_run_id","triggered_by_user_id","ai_session_id","active_ms","last_heartbeat_at","cancel_requested_at","bodies_pruned_at","error_code","error","started_at","finished_at","created_at","updated_at"],"reviewedIncluded":["triggered_by_api_key_id","ai_tokens_used"],"excludedSensitive":["lease_token"],"excludedOpen":["trigger_payload","inputs"]}),
  // Tool Catalog W5 (#5220, 2027-01-06-160000). signature_digest is the sha256 of
  // a single-use, already-verified signature: a one-way digest, not a verifier.
  "flow_usage_counters": tablePolicy("org_id", {"included":["id","partner_id","org_id","flow_id","period_key","runs","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "flow_webhook_deliveries": tablePolicy("org_id", {"included":["id","partner_id","org_id","flow_id","received_at","last_attempt_at","attempts","auth_mode","delivery_id","body_sha256","body_bytes","status","refusal_code","resolver_value","run_id"],"reviewedIncluded":["signature_digest"],"excludedSensitive":[],"excludedOpen":[]}),
  "flow_versions": tablePolicy("org_id", {"included":["id","flow_id","org_id","partner_id","publication_seq","definition_version","effective_tier","enabled_by_user_id","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["definition","step_pins","pre_approvals"]}),
  "flows": tablePolicy("org_id", {"included":["last_admission_refusal_at","last_admission_refusal_code","id","org_id","partner_id","slug","name","description","definition_version","effective_tier","status","paused_reason","enabled_by_user_id","enabled_at","created_by_user_id","ai_session_id","managed_by_agent_id","created_at","updated_at","enabled_publication_seq","schedule_last_occurrence_key"],"reviewedIncluded":["webhook_last_auth_failure_at","webhook_last_auth_failure_reason","webhook_secret_fingerprint","webhook_secret_rotated_at"],"excludedSensitive":["webhook_secret_encrypted"],"excludedOpen":["definition"]}),
  "google_workspace_connections": tablePolicy("org_id", {"included":["id","org_id","customer_domain","admin_email","service_account_email","status","created_by","last_verified_at","created_at","updated_at","last_probe_at","last_probe_status"],"reviewedIncluded":[],"excludedSensitive":["service_account_key"],"excludedOpen":["last_probe_error"]}),
  "group_membership_log": tablePolicy("org_id", {"included":["id","group_id","device_id","org_id","action","reason","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // W03 Task 12 (#6859): lease_token authorizes outbox ownership checks and
  // is credential-like — excludedSensitive, never included/reviewedIncluded.
  "hardware_alert_retirement_outbox": tablePolicy("org_id", {"included":["id","org_id","lease_until","created_at"],"reviewedIncluded":[],"excludedSensitive":["lease_token"],"excludedOpen":["envelope"]}),
  "helper_principal_tokens": tablePolicy("org_id", {"included":["id","org_id","device_id","agent_id","ownership_epoch","principal_key","principal_kind","display_username","win_session_id","issued_at","expires_at","revoked_at","revoke_reason"],"reviewedIncluded":[],"excludedSensitive":["token_hash"],"excludedOpen":[]}),
  "huntress_agents": tablePolicy("org_id", {"included":["id","org_id","integration_id","huntress_agent_id","device_id","hostname","platform","status","last_seen_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["metadata"]}),
  "huntress_incidents": tablePolicy("org_id", {"included":["id","org_id","integration_id","device_id","huntress_incident_id","severity","category","title","description","recommendation","status","reported_at","resolved_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["details"]}),
  "huntress_integrations": tablePolicy("org_id", {"included":["id","partner_id","org_id","name","account_id","api_base_url","is_active","last_sync_at","last_sync_status","last_sync_error","last_sync_agents","last_sync_incidents","last_sync_orgs","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":["api_key_encrypted","account_key_encrypted","webhook_secret_encrypted"],"excludedOpen":[]}),
  "huntress_org_mappings": tablePolicy("org_id", {"included":["id","integration_id","partner_id","huntress_org_id","huntress_org_name","huntress_org_key","huntress_account_id","org_id","agents_count","incidents_count","last_seen_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["metadata"]}),
  "hyperv_vms": tablePolicy("org_id", {"included":["id","org_id","device_id","vm_id","vm_name","generation","state","memory_mb","processor_count","rct_enabled","has_passthrough_disks","notes","last_discovered_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["vhd_paths","checkpoints"]}),
  "incident_actions": tablePolicy("org_id", {"included":["id","incident_id","org_id","action_type","description","executed_by","status","reversible","reversed","approval_ref","executed_at","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["result"]}),
  "incident_evidence": tablePolicy("org_id", {"included":["id","incident_id","org_id","evidence_type","description","collected_at","collected_by","storage_path","created_at"],"reviewedIncluded":["hash","hash_algorithm"],"excludedSensitive":[],"excludedOpen":["metadata"]}),
  "incidents": tablePolicy("org_id", {"included":["id","org_id","title","classification","severity","status","summary","source_type","source_ref","assigned_to","detected_at","contained_at","resolved_at","closed_at","timeline_enriched_at","escalated_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["related_alerts","affected_devices","affected_users","timeline"]}),
    // usage_kind joins the plain included set: it is a three-value enum recording
  // which mint path issued the token ('capacity' / 'per_download' /
  // 'legacy_unknown'), the same kind of non-secret classifier as
  // installer_platform.
  "installer_bootstrap_tokens": tablePolicy("org_id", {"included":["id","org_id","parent_enrollment_key_id","site_id","max_usage","consumed_count","created_by","created_at","expires_at","consumed_at","consumed_from_ip","installer_platform","usage_kind"],"reviewedIncluded":[],"excludedSensitive":["token","token_hash"],"excludedOpen":[],"specific":{"parent_credential_generation":{"decision":"include","rationale":"Positive integer snapshot of the parent rotation epoch; redemption still requires the excluded bearer token, so this counter conveys no capability.","reviewedSensitiveName":true}}}),
  "invoice_documents": tablePolicy("org_id", {"included":["id","invoice_id","org_id","sha256","generated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["pdf"]}),
  // hostname is ordinary customer inventory data — the same value
  // devices.hostname already exports — and stays `included`. It is also what
  // keeps a detached row (deleted or moved device) legible on a past invoice.
  "invoice_line_devices": tablePolicy("org_id", {
    included: ["id","invoice_line_id","invoice_id","org_id","device_id","hostname",
               "device_role","site_id","counted_as","created_at"],
    reviewedIncluded: [], excludedSensitive: [], excludedOpen: [],
  }),
  // worked_minutes (#6467): ordinary numeric fact (worked time for the
  // worked-vs-billed disclosure) — included, same bucket as quantity.
  // ticket_label (sweep C4): the "Ticket #…" text frozen at issue — a plain
  // varchar ticket number, customer-visible on the document. Ordinary data.
  // ticket_subject / ticket_category (#6955): the group-header text frozen at
  // issue — plain varchar, customer-visible on the document. Ordinary data.
  // description_edited (#8606): boolean "operator hand-edited the
  // description" marker used by draft refresh. Ordinary scalar fact.
  "invoice_lines": tablePolicy("org_id", {"included":["id","invoice_id","org_id","source_type","source_id","source_contract_id","catalog_item_id","parent_line_id","ticket_id","ticket_label","ticket_subject","ticket_category","name","description","quantity","unit_price","cost_basis","revenue_allocation","taxable","customer_visible","line_total","is_unapproved_time","worked_minutes","work_date","description_edited","sort_order","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "invoice_payments": tablePolicy("org_id", {"included":["id","invoice_id","org_id","amount","method","reference","received_at","recorded_by","note","idempotency_key","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // #3792: refund history. Plain money facts and Stripe object ids (not credentials).
  "invoice_refunds": tablePolicy("org_id", {"included":["id","org_id","invoice_id","invoice_stripe_payment_id","amount","gross_amount_minor","currency_code","reason","stripe_refund_id","stripe_charge_id","stripe_event_id","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // Revocation columns. All scalars (enum/text/timestamptz/int/uuid) —
  // no open container, so none is forced into excludedOpen.
  // `revocation_credential_id` trips SUSPICIOUS_NAME_PARTS on 'credential' but is
  // a FOREIGN KEY to stripe_connect_credentials, not key material: the secret
  // itself lives on that partner-axis table, which has no org_id and is therefore
  // outside org export entirely. Reviewed non-secret -> reviewedIncluded.
  // `revocation_last_error` is operator-facing provider text (Stripe's message +
  // code), never a key.
  "invoice_stripe_payments": tablePolicy("org_id", {"included":["fee_reversed_amount","fee_accounting_error","fee_amount","payment_method_type","source","id","org_id","invoice_id","invoice_payment_id","stripe_account_id","stripe_object_type","stripe_object_id","stripe_payment_intent_id","amount","currency","status","last_event_at","refunded_amount_minor","dispute_amount_minor","dispute_funds_withdrawn","last_dispute_event_created","last_dispute_event_id","payment_received_at","payment_captured_at","revocation_state","revocation_reason","revocation_requested_at","revoked_at","revocation_attempts","revocation_next_attempt_at","revocation_last_error","revocation_last_provider_code","revocation_requested_by_user_id","provider_expires_at","created_at","updated_at"],"reviewedIncluded":["revocation_credential_id"],"excludedSensitive":["checkout_return_binding_hash"],"excludedOpen":["fee_accounting_journal"]}),
  // document_theme / document_page_size (#6227): issue-time presentation
  // snapshot, scalar CHECK-constrained enums (classic|condensed, letter|a4) —
  // ordinary document data, included.
  "invoices": tablePolicy("org_id", {"included":["autopay_excluded","id","partner_id","org_id","site_id","invoice_number","status","currency_code","document_locale","document_theme","document_page_size","device_appendix","line_grouping","line_show_date","line_show_note","line_show_worked_time","evidence_version","issue_date","due_date","subtotal","tax_rate","tax_total","total","amount_paid","balance","deposit_due","bill_to_name","bill_to_tax_id","bill_to_tax_exempt","notes","terms","terms_and_conditions","sent_at","first_viewed_at","viewed_at","paid_at","marked_overdue_at","voided_at","void_reason","replaces_invoice_id","replaced_by_invoice_id","pdf_document_ref","pdf_sha256","created_by","created_at","updated_at","public_link_expires_at","public_link_reset_at"],"reviewedIncluded":[],"excludedSensitive":["public_link_token_hash","public_link_token_ct"],"excludedOpen":["bill_to_address","seller_snapshot"]}),
  "learned_network_devices": tablePolicy("org_id", {"included":["id","org_id","device_id","gateway_id","interface_name","local_address","is_primary","is_current","first_seen_at","last_seen_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "learned_network_gateways": tablePolicy("org_id", {"included":["id","org_id","network_id","gateway_address","gateway_mac","first_seen_at","last_seen_at","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "learned_network_wan_addresses": tablePolicy("org_id", {"included":["id","org_id","network_id","address","first_seen_at","last_seen_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "learned_networks": tablePolicy("org_id", {"included":["id","org_id","site_id","name","prefix","ignored_at","assigned_by","assigned_at","first_seen_at","last_seen_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "legacy_labour_pricing_archive": tablePolicy("org_id", {"included":["id","partner_id","org_id","source_table","source_id","source_name","default_billable","default_hourly_rate","rate_currency","owner_currency_code","skip_reason","archived_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "llm_egress_daily_rollups": tablePolicy("org_id", {"included":["org_id","partner_id","day","surface","host","request_count","blocked_count","first_event_at","last_event_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "llm_egress_events": tablePolicy("org_id", {"included":["id","org_id","partner_id","catalog_entry_id","revision_id","ai_session_id","connection_id","surface","host","resolved_ip","blocked","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "local_vaults": tablePolicy("org_id",{"included":["id","org_id","device_id","vault_path","vault_type","is_active","retention_count","last_sync_at","last_sync_status","last_sync_snapshot_id","sync_size_bytes","last_sync_error","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "log_correlation_rules": tablePolicy("org_id", {"included":["id","org_id","name","description","pattern","is_regex","min_occurrences","min_devices","time_window","severity","alert_on_match","is_active","last_matched_at","consecutive_timeouts","last_timeout_at","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "log_correlations": tablePolicy("org_id", {"included":["id","org_id","rule_id","pattern","first_seen","last_seen","occurrences","alert_id","status","resolved_at","resolved_by","notes","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["affected_devices","sample_logs"]}),
  "log_forwarding_cursors": tablePolicy("org_id", {"included":["org_id","position_at","position_id","failures","next_attempt_at","last_error","last_success_at","behind_reported_at","created_at"],"reviewedIncluded":[],"excludedSensitive":["claim_token","claimed_until"],"excludedOpen":[]}),
  "log_search_queries": tablePolicy("org_id", {"included":["id","org_id","name","description","created_by","is_shared","run_count","last_run_at","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["filters"]}),
  // delegated_user_object_id / consent_generation join the plain included set: an Entra
  // object id is the same kind of customer-tenant identifier as tenant_id and user_id, and
  // the generation counter is a monotonic integer like permission_manifest_version.
  // observed_delegated_scopes is excludedOpen, matching observed_grants — it is jsonb, and
  // its content is a list of granted capabilities, which is exactly what the open-container
  // exclusion exists for.
  "ticket_mailbox_connections": tablePolicy("org_id", {"included":["id","partner_id","consent_attempt_id","provider","tenant_id","org_id","google_account_sub","imap_host","imap_username","imap_folder","mailbox_address","display_name","status","delta_link","history_id","eligible_after","baseline_skipped_count","baseline_completed_at","trusted_arc_sealers","strict_sender_auth","last_polled_at","last_message_at","last_error","consecutive_transient_failures","last_transient_failure_at","last_poll_attempt_at","gmail_handled_label","gmail_archive_on_handle","gmail_handled_error","gmail_handled_error_at","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":["imap_password_encrypted"],"excludedOpen":[]}),
  "m365_connections": tablePolicy("org_id", {"included":["id","org_id","user_id","tenant_id","client_id","profile","auth_mode","permission_manifest_version","consent_attempt_id","delegated_user_object_id","consent_generation","grants_verified_at","grant_reconciliation_mode","display_name","status","consented_at","last_verified_at","expires_at","revoked_at","last_error_code","created_by","created_at","updated_at"],"reviewedIncluded":["credential_domain","credential_version"],"excludedSensitive":["client_secret","vault_ref"],"excludedOpen":["observed_grants","observed_delegated_scopes"]}),
  // #7910 W02 identity-first columns are identifiers, a display-only UPN and
  // timestamps: none matches SUSPICIOUS_NAME_PARTS and none is json/bytea. The
  // PKCE verifier, nonce and state/tenant hashes stay excludedSensitive.
  "m365_consent_sessions": tablePolicy("org_id", {"included":["id","phase","purpose","connection_id","org_id","profile","consent_attempt_id","user_id","expires_at","created_at","flow_version","verified_tenant_id","verified_admin_object_id","verified_admin_username","identity_verified_at"],"reviewedIncluded":[],"excludedSensitive":["state_hash","tenant_hint_hash","nonce","code_verifier"],"excludedOpen":[]}),
  // M365 tenant sync (spec §3, §8). Every jsonb column is excludedOpen: a CA
  // policy's conditions/grant/session blocks name users, groups and apps by id
  // and are a capability list, and assigned_sku_ids / admin_roles / sources /
  // last_counts / control_scores / domains_fresh are open containers by type.
  // Every mfa/hash-named column is reviewedIncluded (SUSPICIOUS_NAME_PARTS
  // contains both) — they are booleans, counters and integrity digests, not
  // secrets. m365_users rows are personal data of the customer's OWN tenant, so
  // they are exported and erased with the org.
  "m365_ca_policies": tablePolicy("org_id", {"included":["id","org_id","graph_id","first_seen_at","last_changed_at","is_stale","stale_since","display_name","state","graph_created_at","graph_modified_at"],"reviewedIncluded":["core_hash","definition_hash"],"excludedSensitive":[],"excludedOpen":["conditions","grant_controls","session_controls"]}),
  "m365_intune_devices": tablePolicy("org_id", {"included":["id","org_id","graph_id","first_seen_at","last_changed_at","is_stale","stale_since","device_name","operating_system","os_version","compliance_state","last_intune_sync_at","user_principal_name","owner_type","enrolled_at","model","manufacturer","serial_number","azure_ad_device_id","management_agent","jail_broken","breeze_device_id"],"reviewedIncluded":["core_hash"],"excludedSensitive":[],"excludedOpen":[]}),
  "m365_license_skus": tablePolicy("org_id", {"included":["id","org_id","graph_id","first_seen_at","last_changed_at","is_stale","stale_since","sku_part_number","consumed_units","prepaid_enabled","prepaid_suspended","prepaid_warning","capability_status","applies_to"],"reviewedIncluded":["core_hash"],"excludedSensitive":[],"excludedOpen":[]}),
  "m365_posture_rollups": tablePolicy("org_id", {"included":["id","org_id","tenant_id","rollup_date","users_total","users_enabled","users_admin","devices_total","devices_compliant","devices_noncompliant","devices_in_grace","devices_unknown","ca_policies_enabled","ca_policies_report_only","ca_policies_disabled","seats_purchased","seats_consumed","secure_score","secure_score_max","computed_at"],"reviewedIncluded":["users_mfa_registered","users_mfa_unknown","admins_without_mfa","admins_mfa_unknown"],"excludedSensitive":[],"excludedOpen":["domains_fresh"]}),
  "m365_secure_score_snapshots": tablePolicy("org_id", {"included":["id","org_id","tenant_id","score_date","current_score","max_score","active_user_count","licensed_user_count","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["control_scores"]}),
  // #5784 W05. Every column is ordinary customer data or a tenant identifier:
  // none matches SUSPICIOUS_NAME_PARTS, none is credential or verifier
  // material, and there is deliberately no json/jsonb/bytea column — which is
  // exactly why the table was designed without a raw-payload column.
  "m365_signin_events": tablePolicy("org_id", {"included":["id","org_id","tenant_id","graph_id","signed_in_at","user_graph_id","user_principal_name","app_id","app_display_name","client_app_used","ip_address","location_city","location_country","conditional_access_status","status_error_code","status_failure_reason","risk_level_aggregated","risk_state","is_interactive","ingested_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // continuation is an executor-encrypted, tenant-bound opaque resume token
  // (spec §8) — a capability, not customer data, and never exported. Its name
  // trips no SUSPICIOUS_NAME_PARTS rule, which is exactly why it is called out.
  "m365_sync_state": tablePolicy("org_id", {"included":["id","org_id","connection_id","domain","next_sync_at","interval_seconds","run_generation","lease_until","last_run_at","last_success_at","last_complete_snapshot_at","last_status","last_error","last_item_count","truncated","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":["continuation"],"excludedOpen":["sources","last_counts"]}),
  "m365_users": tablePolicy("org_id", {"included":["id","org_id","graph_id","first_seen_at","last_changed_at","is_stale","stale_since","user_principal_name","display_name","mail","account_enabled","job_title","department","usage_location","on_premises_sync_enabled","graph_created_at","is_admin","last_successful_sign_in_at"],"reviewedIncluded":["core_hash","mfa_registered","mfa_capable","default_mfa_method"],"excludedSensitive":[],"excludedOpen":["assigned_sku_ids","admin_roles"]}),
  "maintenance_windows": tablePolicy("org_id", {"included":["id","org_id","partner_id","name","description","start_time","end_time","timezone","recurrence","target_type","site_ids","group_ids","device_ids","suppress_alerts","suppress_patching","suppress_automations","suppress_scripts","allowed_alert_severities","status","notify_before","notify_on_start","notify_on_end","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["recurrence_rule","allowed_actions","notification_channels"]}),
  // #4622 — every column is ordinary customer inventory. excludedOpen is empty
  // by design: the table has no json/jsonb/bytea column, and `tags` is text[],
  // which survives export (same reason contacts.roles does). `serial_number`
  // does not hit SUSPICIOUS_NAME_PARTS and is already plain `included` on
  // device_hardware and device_warranty.
  "manual_assets": tablePolicy("org_id", {"included":["id","org_id","site_id","name","asset_type","manufacturer","model","serial_number","asset_tag","location","assigned_contact_id","source","linked_device_id","linked_discovered_asset_id","notes","tags","retired_at","purchase_date","purchase_date_source","created_by","updated_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "metric_anomalies": tablePolicy("org_id", {"included":["id","org_id","device_id","source_table","metric_type","metric_name","anomaly_type","status","window_start","window_end","bucket_seconds","observed_value","baseline_value","baseline_min","baseline_max","score","confidence","sample_count","linked_alert_id","linked_correlation_group_id","detected_at","resolved_at","updated_at","episode_id"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["baseline_summary","evidence"]}),
  "metric_anomaly_candidates": tablePolicy("org_id", {"included":["id","org_id","device_id","source_table","metric_type","metric_name","model_version","anomaly_type","window_start","window_end","bucket_seconds","observed_value","baseline_value","baseline_min","baseline_max","score","confidence","sample_count","detected_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["baseline_summary","evidence"]}),
  // Metric anomaly episodes W01 (spec §14). metric_names is text[] (included,
  // same as metric_anomaly_incidents). attribution is jsonb, so excludedOpen:
  // process snapshots are visible in the UI but absent from the GDPR export.
  "metric_anomaly_episodes": tablePolicy("org_id", {"included":["id","org_id","device_id","episode_key","source_table","anomaly_type","metric_family","metric_names","status","close_reason","first_seen_at","last_seen_at","bucket_count","peak_value","peak_metric_name","peak_baseline_value","peak_score","peak_at","recurrence_count","linked_alert_id","snoozed_until","resolved_at","resolved_by_user_id","note","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["attribution"]}),
  // Wave 6 PR 4 (#3828): metric_names is text[], not jsonb — a plain array of
  // detector-produced metric name strings, not an open capability container,
  // so it is `included` rather than `excludedOpen` (the excludedOpen rule is
  // specifically json/jsonb/bytea columns — see CLAUDE.md).
  "metric_anomaly_incidents": tablePolicy("org_id", {"included":["id","org_id","device_id","anomaly_type","bucket_seconds","window_start","first_seen_at","last_seen_at","peak_score","row_count","metric_names","dispatched_at","dispatch_attempts","agent_run_id","created_at","episode_id","suppressed_by_episode"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "metric_rollups": tablePolicy("org_id", {"included":["org_id","source_table","device_id","metric_type","metric_name","bucket_start","bucket_seconds","avg_value","min_value","max_value","p95_value","sum_value","sample_count","gap_seconds","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["metadata"]}),
  "metric_rollups_default": tablePolicy("org_id", {"included":["org_id","source_table","device_id","metric_type","metric_name","bucket_start","bucket_seconds","avg_value","min_value","max_value","p95_value","sum_value","sample_count","gap_seconds","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["metadata"]}),
  // migration_window_orgs (#8313): the orgs a migration window may import into.
  // Partner-axis; ids only.
  "migration_window_orgs": tablePolicy("org_id", {"included":["window_id","partner_id","org_id"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "ml_feedback_events": tablePolicy("org_id", {"included":["id","org_id","source_type","source_id","event_type","dedupe_key","actor_user_id","outcome","confidence","occurred_at","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["metadata"]}),
  // #5289 — monitor definitions. Every json/jsonb column is excludedOpen by
  // rule: `condition`, `responses` and `recurrence_actions` can carry script
  // ids and channel ids (capability lists), and `delivery_channel_ids` is a
  // grant list.
  "monitor_conversion_outputs": tablePolicy("org_id", {"included":["id","conversion_id","org_id","partner_id","monitor_id","role","reused_monitor","source_rule_id","policy_id","attachment_id","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["moved_alert_ids","moved_alert_refs"]}),
  "monitor_conversions": tablePolicy("org_id", {"included":["id","org_id","partner_id","source_table","source_id","policy_id","converted_by","converted_at","reverted_at","created_at"],"reviewedIncluded":["preview_hash"],"excludedSensitive":[],"excludedOpen":["source_state","network_source_snapshot"]}),
  "monitor_definitions": tablePolicy("org_id", {"included":["id","org_id","partner_id","name","description","kind","enabled","builtin_key","severity","cooldown_minutes","auto_resolve","rearm_mode","rearm_delay_minutes","delivery_mode","escalation_policy_id","recurrence_threshold","recurrence_window_hours","pause_responses_on_escalation","ai_agent_id","psa_board_id","compiled_alert_template_id","compiled_alert_rule_id","compiled_automation_id","compiled_at","created_by","created_at","updated_at"],"reviewedIncluded":["compiled_hash"],"excludedSensitive":[],"excludedOpen":["condition","auto_resolve_conditions","responses","delivery_channel_ids","recurrence_actions"]}),
  "monitor_device_state": tablePolicy("org_id", {"included":["monitor_id","device_id","org_id","current_episode_id","episodes_in_window","window_started_at","escalated_at","escalation_alert_id","responses_paused","reset_at","reset_by","last_evaluated_at","last_state","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "monitor_episodes": tablePolicy("org_id", {"included":["id","monitor_id","device_id","org_id","started_at","ended_at","end_reason","alert_id","response_run_id","responses_admitted_at","response_outcome","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["response_dispatch"]}),
  // Authority envelope: authority_user_id / authority_site_ids
  // are plain tenant identifiers, the epochs are monotonic counters copied from
  // users.permissions_epoch / users.mfa_epoch, and authority_fingerprint is a
  // sha256 over non-secret locators (org|site|subnet|schedule) — none of it is
  // credential material. authority_mfa_epoch lands in reviewedIncluded only
  // because 'mfa' trips SUSPICIOUS_NAME_PARTS.
  "network_baselines": tablePolicy("org_id", {"included":["id","org_id","site_id","subnet","last_scan_at","last_scan_job_id","authority_user_id","authority_site_ids","authority_permissions_epoch","authority_fingerprint","authority_generation","authority_armed_at","schedule_blocked_reason","created_at","updated_at"],"reviewedIncluded":["authority_mfa_epoch"],"excludedSensitive":[],"excludedOpen":["known_devices","scan_schedule","alert_settings"]}),
  "network_change_events": tablePolicy("org_id", {"included":["id","org_id","site_id","baseline_id","profile_id","event_type","ip_address","mac_address","hostname","asset_type","detected_at","acknowledged","acknowledged_by","acknowledged_at","alert_id","linked_device_id","notes","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["previous_state","current_state"]}),
  // #5291 W04 - append-only probe telemetry. org_id/device_id are the fan-out
  // axes; `details` is jsonb, so excludedOpen.
  "network_monitor_results": tablePolicy("org_id", {"included":["id","monitor_id","org_id","device_id","status","response_ms","status_code","error","timestamp"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["details"]}),
  "network_monitors": tablePolicy("org_id", {"included":["site_id","id","org_id","partner_id","managed_by_monitor_id","asset_id","name","monitor_type","target","polling_interval","timeout","is_active","last_checked","last_status","last_response_ms","last_error","consecutive_failures","tls_not_after","tls_observed_host","tls_issuer","tls_observed_at","tls_state","retired_at","retired_reason","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["config"]}),
  "network_printer_daily_readings": tablePolicy("org_id", {"included":["snmp_device_id","org_id","reading_date","life_count","serial_number"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "network_printer_supplies": tablePolicy("org_id", {"included":["snmp_device_id","org_id","supply_instance","supply_type","description","colorant","level","max_capacity","first_seen_at","observed_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "network_printer_supply_daily_readings": tablePolicy("org_id", {"included":["snmp_device_id","org_id","supply_instance","reading_date","level","max_capacity"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "network_printers": tablePolicy("org_id", {"included":["snmp_device_id","org_id","serial_number","life_count","life_count_instance","detected_error_state","first_reading_at","observed_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "network_topology": tablePolicy("org_id", {"included":["id","org_id","site_id","source_type","source_id","target_type","target_id","connection_type","interface_name","vlan","bandwidth","latency","method","confidence","created_by","first_seen_at","last_verified_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "notification_channels": tablePolicy("org_id", {"included":["id","org_id","partner_id","name","type","enabled","last_tested_at","last_test_status","last_test_error","throttle_max_per_window","throttle_window_seconds","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["templates"]}),
  "notification_routing_rules": tablePolicy("org_id", {"included":["id","org_id","partner_id","name","priority","enabled","escalation_policy_id","is_default","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["conditions","channel_ids"]}),
  "oauth_authorization_codes": tablePolicy("org_id", {"included":["id","user_id","client_id","partner_id","org_id","expires_at","consumed_at","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["payload"]}),
  "oauth_client_blocks": tablePolicy("org_id", {"included":["id","org_id","client_id","blocked_at","blocked_by_user_id","blocked_reason","blocked_until","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "oauth_grants": tablePolicy("org_id", {"included":["id","account_id","client_id","partner_id","org_id","expires_at","created_at","revoked_at","revoked_by_user_id","revoked_reason","mcp_tool_list_mode"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["payload","mcp_domains"]}),
  // #10301: rotated_at is a timestamp; successor_sealed is a sealed refresh
  // token (credential material), never exported.
  "oauth_refresh_tokens": tablePolicy("org_id", {"included":["id","user_id","client_id","partner_id","org_id","expires_at","revoked_at","created_at","last_used_at","rotated_at"],"reviewedIncluded":[],"excludedSensitive":["successor_sealed"],"excludedOpen":["payload"]}),
  "onedrive_device_state": tablePolicy("org_id", {"included":["device_id","org_id","signed_in","onedrive_version","files_on_demand_on","last_reported_at","updated_at","kfm_folder_count","kfm_redirected_count","mounted_library_count","entitled_library_count","drift_entry_count"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["kfm_folder_states","mounted_libraries","entitled_libraries","signed_in_upns","drift_entries"]}),
  "org_billing_profile_assignments": tablePolicy("org_id", {"included":["id","org_id","partner_id","billing_profile_id","assigned_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "org_custom_field_values": tablePolicy("org_id", {"included":["id","org_id","field_key","value","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // org_documents (W03): `data` is bytea -> excludedOpen by the open-container
  // rule. storage_key is an opaque `org-documents/<id>` path with no tenant
  // identifier (precedent: ticket_attachments.storage_key, included). sha256 is
  // a content digest — classified reviewedIncluded rather than included so the
  // integrity value is explicitly signed off rather than passing on the
  // technicality that "sha256" misses SUSPICIOUS_NAME_PARTS.
  "org_documents": tablePolicy("org_id", {
    included: ["id", "org_id", "title", "description", "category", "storage_backend", "storage_key", "content_type", "byte_size", "original_filename", "uploaded_by_user_id", "portal_visible", "supersedes_document_id", "deleted_at", "deleted_by", "created_at"],
    reviewedIncluded: ["sha256"],
    excludedSensitive: [],
    excludedOpen: ["data"],
  }),
  "org_ticket_settings": tablePolicy("org_id", {"included":["id","org_id","business_calendar_id","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["sla_overrides"]}),
  "organization_external_links": tablePolicy("org_id", {"included":["id","org_id","partner_id","system","external_id","label","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "organization_key_dates": tablePolicy("org_id", {"included":["id","org_id","label","kind","date","recurs_annually","remind_days_before","owner_user_id","reminded_for_date","reminder_ticket_id","portal_visible","notes","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "organization_users": tablePolicy("org_id", {"included":["id","org_id","user_id","role_id","site_ids","device_group_ids","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "pam_actuation_results": tablePolicy("org_id", {"included":["id","observation_id","org_id","device_id","device_epoch","actuation_id","generation","result_kind","failure_code","observed_at","received_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["evidence"]}),
  "pam_actuations": tablePolicy("org_id", {"included":["id","org_id","device_id","device_epoch","elevation_request_id","request_revision","generation","desired_state","observed_state","current_command_id","target_executable_path","subject_username","expires_at","cleanup_requested_at","cleaned_at","failure_code","created_at","updated_at"],"reviewedIncluded":["target_executable_hash"],"excludedSensitive":[],"excludedOpen":["latest_evidence"]}),
  "pam_org_config": tablePolicy("org_id", {"included":["id","org_id","default_unmatched_verdict","uac_interception_enabled","updated_by_user_id","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "pam_rules": tablePolicy("org_id", {"included":["id","org_id","site_id","name","description","enabled","priority","match_signer","match_signer_thumbprint","match_signer_group_id","match_path_glob","match_parent_image","match_command_line","match_user","match_ad_group","match_tool_name","match_risk_tier","verdict","approval_duration_minutes","suspended_verdict","reapproved_at","reapproved_by_user_id","created_by_user_id","created_at","updated_at"],"reviewedIncluded":["match_hash"],"excludedSensitive":[],"excludedOpen":["match_negate","time_window"]}),
  "pam_signer_groups": tablePolicy("org_id", {"included":["id","org_id","name","description","created_by_user_id","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["signers"]}),
  "partner_api_idempotency_keys": tablePolicy("org_id", {"included":["id","partner_id","partner_service_principal_id","org_id","ticket_id","route","idempotency_key","resource_id","created_at"],"reviewedIncluded":["request_fingerprint"],"excludedSensitive":[],"excludedOpen":[]}),
  "partner_enrollment_key_idempotency": tablePolicy("org_id", {"included":["id","partner_id","partner_service_principal_id","org_id","idempotency_key","enrollment_key_id","created_at"],"reviewedIncluded":["request_fingerprint"],"excludedSensitive":[],"excludedOpen":[]}),
  // execution_scope_*: the requester's persisted report-export
  // authority ceiling. execution_scope_site_ids is uuid[], not json/jsonb/bytea,
  // so it is not an open container; the remaining columns are a version number,
  // a kind enum-ish string, a user id, a sha256 hex digest of the envelope, a
  // capture timestamp and a principal-kind string. None matches
  // SUSPICIOUS_NAME_PARTS ('fingerprint' is not in that list) and none is
  // credential material — the digest is an integrity value over non-secret
  // content, same treatment as partner_enrollment_key_idempotency's
  // request_fingerprint above, which is reviewedIncluded only because its table
  // is enrollment-key adjacent. Plain `included` here.
  "patch_compliance_reports": tablePolicy("org_id", {"included":["id","org_id","requested_by","status","format","source","severity","row_count","output_path","error_message","started_at","completed_at","created_at","updated_at","execution_scope_version","execution_scope_kind","execution_scope_site_ids","execution_scope_user_id","execution_scope_fingerprint","execution_scope_captured_at","execution_scope_principal_kind"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["summary"]}),
  // See device_broken_installs above (#14129).
  "patch_install_outcomes": tablePolicy("org_id", {"included":["id","org_id","device_id","kind","command_id","reported_by_command_id","patch_job_id","patch_id","source","package_id","from_version","expected_version","acted_version","to_version","outcome","bound","failure_class","winget_code","installer_exit_code","timed_out","interrupted","reboot_pending","agent_version","os_build","arch","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "patch_jobs": tablePolicy("org_id", {"included":["id","org_id","policy_id","ring_id","config_policy_id","name","status","scheduled_at","started_at","completed_at","devices_total","devices_completed","devices_failed","devices_pending","devices_queued","turns_checked_at","created_by","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["patches","targets"]}),
  "pax8_company_mappings": tablePolicy("org_id", {"included":["id","integration_id","partner_id","pax8_company_id","pax8_company_name","status","org_id","ignored","last_seen_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["metadata"]}),
  "pax8_contract_line_links": tablePolicy("org_id", {"included":["id","integration_id","partner_id","org_id","subscription_snapshot_id","contract_line_id","sync_enabled","last_applied_quantity","last_applied_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "pax8_order_lines": tablePolicy("org_id", {"included":["id","order_id","partner_id","org_id","action","submit_state","pax8_product_id","catalog_item_id","billing_term","commitment_term_id","quantity","authorized_baseline_quantity","target_subscription_id","cancel_date","result_subscription_id","contract_line_id","source_quote_line_id","error","sort_order","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["provisioning_details"]}),
  "pax8_orders": tablePolicy("org_id", {"included":["id","integration_id","partner_id","org_id","pax8_company_id","status","source","source_quote_id","dedupe_key","pax8_order_id","error","created_by","submitted_by","submitted_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "pax8_subscription_snapshots": tablePolicy("org_id", {"included":["id","integration_id","partner_id","pax8_company_id","org_id","pax8_subscription_id","product_id","product_name","vendor_name","vendor_sku_id","status","billing_term","quantity","quantity_known","unit_price","unit_cost","currency_code","start_date","end_date","billing_start","commitment_term_end_date","last_seen_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["raw"]}),
  "peripheral_events": tablePolicy("org_id", {"included":["id","org_id","device_id","policy_id","source_event_id","event_type","peripheral_type","vendor","product","serial_number","occurred_at","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["details"]}),
  "peripheral_policies": tablePolicy("org_id", {"included":["id","org_id","partner_id","name","device_class","action","target_type","priority","is_active","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["target_ids","exceptions"]}),
  "peripheral_policy_delivery_events": tablePolicy("org_id", {"included":["id","org_id","device_id","command_id","event_kind","phase","revision","outcome","reason_code","occurred_at","created_at"],"reviewedIncluded":["digest"],"excludedSensitive":[],"excludedOpen":["evidence"]}),
  "peripheral_policy_device_states": tablePolicy("org_id", {"included":["device_id","org_id","desired_phase","desired_revision","delivery_status","applied_phase","applied_revision","last_error_code","created_at","updated_at"],"reviewedIncluded":["desired_digest","applied_digest"],"excludedSensitive":[],"excludedOpen":["desired_envelope"]}),
  "agent_rollback_directives": tablePolicy("org_id", {"included":["id","org_id","device_id","platform","architecture","current_version","target_version","reason","authorized_by","approved_at","expires_at","manifest_signing_key_id","directive_signing_key_id","command_id","status","latest_phase","last_error_code","created_at","updated_at"],"reviewedIncluded":["manifest_signature","directive_signature"],"excludedSensitive":[],"excludedOpen":["component_versions","release_manifest","artifacts"]}),
  "agent_rollback_events": tablePolicy("org_id", {"included":["id","rollback_id","org_id","device_id","phase","observation_id","observed_at","current_version","error_code","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["component_versions","observation"]}),
  "playbook_definitions": tablePolicy("org_id", {"included":["id","org_id","name","description","is_built_in","is_active","category","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["steps","trigger_conditions","required_permissions"]}),
  "playbook_executions": tablePolicy("org_id", {"included":["id","org_id","device_id","playbook_id","status","current_step_index","error_message","rollback_executed","started_at","completed_at","triggered_by","triggered_by_user_id","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["steps","context"]}),
  "plugin_installations": tablePolicy("org_id", {"included":["id","org_id","catalog_id","version","status","enabled","sandbox_enabled","installed_at","installed_by","last_active_at","error_message","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["config","permissions","resource_limits"]}),
  "plugin_instances": tablePolicy("org_id", {"included":["id","plugin_id","org_id","enabled","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["config"]}),
  "plugins": tablePolicy("org_id", {"included":["id","org_id","name","slug","version","description","author","homepage","manifest_url","entry_point","status","is_system","installed_at","updated_at","error_message","last_active_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["permissions","hooks","settings"]}),
  // portal_access_policies / portal_access_requests (W3 #11380): sign-in policy
  // scalars and the access-request queue; no json/bytea. password_mode is a mode
  // enum (allowed|sso_only), not a secret: reviewedIncluded for the "password" name part.
  // google_hosted_domain (W7 #11384): the request's Workspace domain, plain text like entra_tenant_id.
  "portal_access_policies": tablePolicy("org_id", {"included":["id","org_id","partner_id","entra_enabled","google_enabled","self_registration_mode","sso_new_person_mode","sso_session_max_hours","created_at","updated_at"],"reviewedIncluded":["password_mode"],"excludedSensitive":[],"excludedOpen":[]}),
  "portal_access_requests": tablePolicy("org_id", {"included":["id","org_id","portal_user_id","email","name","source","issuer","subject","entra_tenant_id","google_hosted_domain","status","requested_at","last_requested_at","expires_at","decided_at","decided_by_user_id","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "portal_branding": tablePolicy("org_id", {"included":["id","org_id","logo_url","favicon_url","primary_color","secondary_color","accent_color","chrome_accent","custom_domain","domain_verified","welcome_message","support_email","support_phone","footer_text","custom_css","enable_tickets","enable_asset_checkout","enable_devices","enable_self_service","created_at","updated_at","enable_dashboard","enable_security","enable_backups","enable_reports","enable_support_usage","enable_service","enable_documents","enable_lifecycle","enable_hardware_health","enable_hardware_inventory","enable_performance_metrics","enable_software_inventory","enable_network_visibility","enable_network_alerts","enable_hour_block","enable_patch_detail","enable_vulnerability_detail","enable_physical_placement","enable_edr_visibility","enable_trust_page_editing"],"reviewedIncluded":["enable_password_reset"],"excludedSensitive":[],"excludedOpen":[]}),
  // portal_directory_runs / portal_directory_actions (W8 #11385, plan D12):
  // directory-deprovisioning run evidence and per-identity actions. Plain values
  // only (text, integers, booleans, timestamps, uuids); no json/bytea. keeps_password
  // is a boolean tag ("this account keeps password sign-in"), not a secret:
  // reviewedIncluded for the "password" name part.
  "portal_directory_actions": tablePolicy("org_id", {"included":["id","org_id","run_id","identity_id","portal_user_id","provider","reason","effect","status","skip_reason","applied_at","sessions_purged_at","restored_at","restored_by_user_id","created_at"],"reviewedIncluded":["keeps_password"],"excludedSensitive":[],"excludedOpen":[]}),
  "portal_directory_runs": tablePolicy("org_id", {"included":["id","org_id","source","chain_key","snapshot_key","snapshot_at","outcome","reason","mode","directory_user_count","usable_count","affected_count","disposition","hold_reason","impact_digest","decided_by_user_id","decided_at","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // portal_scim_tokens (W9 #11386, plan D1): the SCIM bearer credential of one org.
  // secret_hash is the verifier of the bearer secret and secret_hint a fragment of
  // it: excludedSensitive. The rest are plain values (uuid, text, timestamptz).
  "portal_scim_tokens": tablePolicy("org_id", {"included":["id","org_id","entra_tenant_id","label","created_by_user_id","created_at","last_used_at","revoked_at","revoked_by_user_id"],"reviewedIncluded":[],"excludedSensitive":["secret_hash","secret_hint"],"excludedOpen":[]}),
  // External identities (portal registration W2): issuer/subject are public identifiers, no secret material.
  // W9 (#11386): SCIM state (userName and name parts as the directory sent them, timestamps).
  // scim_provisioned_at is a timestamp ("SCIM manages this identity since"), not provisioning
  // material: reviewedIncluded for the "provision" name part.
  // W8 (#11385): the disabled state (disabled_blockers is text[], a list of source
  // names, not a capability list) and the directory observation columns.
  "portal_user_identities": tablePolicy("org_id", {"included":["id","org_id","portal_user_id","provider","issuer","subject","entra_tenant_id","linked_via","last_used_at","created_at","disabled_at","disabled_reason","disabled_blockers","directory_chain","directory_seen_at","directory_absent_runs","directory_absent_since","directory_last_run_id","directory_rearm_since","scim_user_name","scim_display_name","scim_given_name","scim_family_name","scim_deleted_at"],"reviewedIncluded":["scim_provisioned_at"],"excludedSensitive":[],"excludedOpen":[]}),
  // disabled_by (W8 #11385): who disabled the account (msp|directory|scim), a plain enum.
  // auth_epoch is server-side bearer-session revocation state, not portable
  // customer content. Exporting it would disclose credential/status transition
  // history and invite consumers to treat an internal generation as restorable
  // identity state. Keep it with the password verifier outside tenant exports.
  // entra_oid / entra_tenant_id were dropped by portal registration W10
  // (#11387); external identity is exported from portal_user_identities.
  "portal_users": tablePolicy("org_id", {"included":["id","org_id","email","name","auth_method","linked_user_id","contact_id","receive_notifications","last_login_at","status","browser_access","disabled_by","created_at","updated_at"],"reviewedIncluded":["invited_by","invited_at"],"excludedSensitive":["password_hash","auth_epoch"],"excludedOpen":[]}),
  "provision_credential_handles": tablePolicy("org_id", {"included":["id","org_id","device_id","created_by","created_at","expires_at","consumed_at","consumed_from_ip"],"reviewedIncluded":[],"excludedSensitive":["token"],"excludedOpen":["credentials"]}),
  // partner_id (epic #2135, 2026-08-17): dual ownership — org_id XOR partner_id.
  // A tenant identifier like org_id, so `included`. Note the org export only
  // ever emits ORG-owned rows (the exporter filters on org_id), so a
  // partner-owned connection never appears in a customer's export — correct:
  // it is the MSP's credential, not the customer's data.
  "psa_connections": tablePolicy("org_id", {"included":["id","org_id","partner_id","provider","name","enabled","last_sync_at","last_sync_status","last_sync_error","created_by","created_at","updated_at","alert_ticketing_rev","alert_ticketing_enabled_at","alert_ticketing_paused_reason","alert_ticketing_paused_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["credentials","settings","sync_settings","alert_ticketing"]}),
  // origin / method / reference / recorded_by_user_id (accept-on-behalf, spec
  // 2026-09-21 §6): the provenance of an acceptance. All four are plain
  // scalars — no json/jsonb/bytea open container, no SUSPICIOUS_NAME_PARTS
  // match, no credential material — so they are ordinary customer data the
  // tenant is entitled to export. `reference` is free text the tech typed
  // about the customer's own agreement; it belongs to the tenant.
  // quote_acceptances evidence_* (#6633): the optional PO scan / signed PDF on
  // an on-behalf acceptance, stored through services/blobStorage.ts.
  // evidence_data is bytea -> excludedOpen by the open-container rule.
  // evidence_storage_key is an internal locator, NOT a credential: an opaque
  // `quote-acceptance-evidence/<uuid>` path with no tenant identifier that
  // grants nothing without the platform's own bucket credentials — same
  // `included` bucket as ticket_attachments.storage_key and
  // org_documents.storage_key. evidence_sha256 is a content digest, signed off
  // in reviewedIncluded exactly like org_documents.sha256. The rest is
  // ordinary metadata (filename, sniffed type, size, uploader, timestamp).
  "quote_acceptances": tablePolicy("org_id", {"included":["id","quote_id","org_id","signer_name","signer_email","signed_at","ip_address","user_agent","quote_sha256","render_locale","origin","method","reference","recorded_by_user_id","created_at","evidence_storage_backend","evidence_storage_key","evidence_filename","evidence_content_type","evidence_size_bytes","evidence_uploaded_at","evidence_uploaded_by_user_id"],"reviewedIncluded":["hash_version","evidence_sha256"],"excludedSensitive":["acceptance_token_jti"],"excludedOpen":["evidence_data"]}),
  "quote_blocks": tablePolicy("org_id", {"included":["id","quote_id","org_id","block_type","sort_order","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["content"]}),
  "quote_images": tablePolicy("org_id", {"included":["id","quote_id","org_id","mime","byte_size","sha256","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["image_data"]}),
  "quote_lines": tablePolicy("org_id", {"included":["id","quote_id","block_id","org_id","source_type","catalog_item_id","parent_line_id","name","description","quantity","unit_price","taxable","customer_visible","line_total","recurrence","term_months","billing_frequency","unit_cost","deposit_eligible","item_type","sku","part_number","procurement_source","vendor_sku","manufacturer","image_id","sort_order","contract_line_type","device_roles","device_group_id","device_group_name","site_id","site_name","included_quantity","overage_mode","overage_unit_price","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "quote_order_lines": tablePolicy("org_id", {"included":["id","order_id","quote_id","org_id","quote_line_id","ordered_qty","received_qty","tracking_number","eta","received_at","cancelled_at","notes","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "quote_orders": tablePolicy("org_id", {"included":["id","quote_id","org_id","procurement_source","vendor_name","order_ref","ordered_by","ordered_at","notes","client_request_id","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "quote_recipients": tablePolicy("org_id", {"included":["id","quote_id","org_id","email","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "quotes": tablePolicy("org_id", {"included":["id","partner_id","org_id","site_id","quote_number","title","status","currency_code","document_locale","issue_date","expiry_date","accepted_at","declined_at","converted_at","subtotal","tax_rate","tax_total","total","one_time_total","monthly_recurring_total","annual_recurring_total","deposit_type","deposit_percent","deposit_amount","bill_to_name","bill_to_tax_id","intro_notes","terms","terms_and_conditions","decline_reason","converted_invoice_id","pdf_document_ref","pdf_sha256","sent_at","send_scheduled_at","send_job_id","send_email_reason","send_email_pending_since","first_viewed_at","viewed_at","public_response_jti","public_response_consumed_at","public_response_outcome","public_link_revoked_at","revision_of_quote_id","revision_number","created_by","created_at","updated_at"],"reviewedIncluded":["public_token_version"],"excludedSensitive":["accept_token_jti","accept_token_issued_at","accept_token_expires_at","accept_token_kid"],"excludedOpen":["bill_to_address","seller_snapshot","cover_page","presentation_snapshot"]}),
  "recovery_boot_media_artifacts": tablePolicy("org_id", {"included":["id","org_id","snapshot_id","bundle_artifact_id","platform","architecture","media_type","status","storage_key","checksum_sha256","checksum_storage_key","signature_format","signature_storage_key","signing_key_id","created_by","created_at","signed_at","completed_at"],"reviewedIncluded":["token_id","authorization_principal_kind","authorization_principal_id","authorization_grant_revision","authorization_state","authorization_denial_code","authorization_checked_at"],"excludedSensitive":[],"excludedOpen":["metadata"]}),
  "recovery_key_access_events": tablePolicy("org_id", {"included":["id","key_id","device_id","org_id","user_id","user_email","action","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "recovery_media_artifacts": tablePolicy("org_id", {"included":["id","org_id","snapshot_id","platform","architecture","status","storage_key","checksum_sha256","checksum_storage_key","signature_format","signature_storage_key","signing_key_id","created_by","created_at","signed_at","completed_at"],"reviewedIncluded":["token_id","authorization_principal_kind","authorization_principal_id","authorization_grant_revision","authorization_state","authorization_denial_code","authorization_checked_at"],"excludedSensitive":[],"excludedOpen":["metadata"]}),
  "recovery_readiness": tablePolicy("org_id", {"included":["id","org_id","device_id","readiness_score","estimated_rto_minutes","estimated_rpo_minutes","calculated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["risk_factors"]}),
  "recovery_tokens": tablePolicy("org_id", {"included":["id","org_id","device_id","snapshot_id","restore_type","status","created_by","created_at","expires_at","authenticated_at","completed_at","used_at","negotiated_capabilities"],"reviewedIncluded":["authorization_principal_kind","authorization_principal_id","authorization_grant_revision","authorization_state","authorization_denial_code","authorization_checked_at"],"excludedSensitive":["token_hash"],"excludedOpen":["target_config"]}),
  "remediation_suggestions": tablePolicy("org_id", {"included":["id","org_id","source_type","source_id","device_id","alert_id","anomaly_id","correlation_group_id","rca_id","target_type","script_id","script_template_id","playbook_id","title","rationale","expected_action","origin","agent_run_id","builtin_action","research_ordinal","instructions_id","risk_tier","status","confidence","target_device_ids","elevation_request_id","tool_execution_id","script_execution_id","playbook_execution_id","edited_by","accepted_by","rejected_by","executed_by","failure_message","created_by","created_at","updated_at","accepted_at","rejected_at","executed_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["evidence","parameters"]}),
  // desktop_start_generation / terminal_generation / termination_phase
  // (#5533): two monotonic counters and one state enum describing the
  // ordering of this session's start and terminal decisions. None is
  // json/jsonb/bytea, none matches SUSPICIOUS_NAME_PARTS, and none is
  // credential material — ordinary `included` customer data, same treatment as
  // permissions_epoch_snapshot above.
  "remote_sessions": tablePolicy("org_id", {"included":["id","device_id","org_id","user_id","type","status","webrtc_offer","webrtc_answer","started_at","ended_at","duration_seconds","bytes_transferred","recording_url","error_message","permissions_epoch_snapshot","auth_epoch_snapshot","desktop_start_generation","terminal_generation","termination_phase","created_at","desktop_consent_unavailable_behavior","end_reason","last_start_attempt_at"],"reviewedIncluded":["desktop_start_command_id","desktop_prompt_mode","mfa_epoch_snapshot"],"excludedSensitive":[],"excludedOpen":["ice_candidates"]}),
  // #4247: report_runs gained org_id XOR partner_id (the parent report's
  // owner); the exporter filters on org_id, so partner-owned runs are never
  // emitted, same as their partner-owned definitions. output_url is an
  // app-relative download route (/api/reports/runs/<id>/download), not a
  // signed URL. `result` (jsonb) stays excludedOpen: it is the stored report
  // payload and an open container.
  "report_runs": tablePolicy("org_id", {"included":["id","report_id","org_id","partner_id","status","started_at","completed_at","output_url","error_message","row_count","execution_scope_version","execution_scope_kind","execution_scope_site_ids","execution_scope_user_id","execution_scope_fingerprint","execution_scope_captured_at","execution_scope_principal_kind","requested_by_kind","requested_by_user_id","requested_by_portal_user_id","artifact_id","delivery_status","recipient_count","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["result"]}),
  "report_schedule_recipients": tablePolicy("org_id", {"included":["id","report_id","org_id","contact_id","mode","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // Multi-org report series W02: shape-1 target rows (exclusion in 'all' mode,
  // inclusion in 'selected'). Plain identifiers; nothing open or secret.
  "report_series_org_targets": tablePolicy("org_id", {"included":["id","series_id","org_id","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // execution_scope_principal_kind / source_ai_agent_schedule_id (phase 2 wave
  // P2-3, #4190): the principal that produced a system-managed definition
  // ('user'|'system'|NULL) and the typed identity of the ai_agent_schedules
  // row that owns it — both plain non-secret scalars/identifiers, same
  // treatment as the execution_scope_* columns above. report_runs' matching
  // principal_kind column is classified in its own entry (#4247).
  "reports": tablePolicy("org_id", {"included":["id","org_id","partner_id","name","type","schedule","format","last_generated_at","execution_scope_version","execution_scope_kind","execution_scope_site_ids","execution_scope_user_id","execution_scope_fingerprint","execution_scope_captured_at","execution_scope_principal_kind","source_ai_agent_schedule_id","portal_self_service","series_id","series_revision","archived_at","detached_from_series_id","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["config"]}),
  "restart_bitlocker_event_receipts": tablePolicy("org_id", {"included":["id","org_id","device_id","event_id","outcome","rejected_reason","received_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "restore_jobs": tablePolicy("org_id", {"included":["id","org_id","snapshot_id","device_id","restore_type","target_path","status","started_at","completed_at","restored_size","restored_files","initiated_by","command_id","created_at","updated_at"],"reviewedIncluded":["recovery_token_id","authorization_principal_kind","authorization_principal_id","authorization_grant_revision","authorization_state","authorization_denial_code","authorization_checked_at"],"excludedSensitive":[],"excludedOpen":["selected_paths","target_config"],"specific":{"restore_type_v2":{"decision":"include","rationale":"Versioned restore-type discriminator describes the tenant-owned restore operation and is required to interpret exported restore-job records."}}}),
  "roles": tablePolicy("org_id", {"included":["id","partner_id","org_id","parent_role_id","scope","name","description","is_system","created_at","updated_at"],"reviewedIncluded":["force_mfa"],"excludedSensitive":[],"excludedOpen":[]}),
  "s1_actions": tablePolicy("org_id", {"included":["id","org_id","device_id","requested_by","action","status","provider_action_id","requested_at","completed_at","error"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["payload"]}),
  "s1_agents": tablePolicy("org_id", {"included":["id","org_id","integration_id","s1_agent_id","device_id","status","infected","threat_count","policy_name","last_seen_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["metadata"]}),
  "s1_integrations": tablePolicy("org_id", {"included":["id","partner_id","org_id","name","management_url","is_active","last_sync_at","last_full_agent_sync_at","threats_read_until","threats_read_console","threats_news_since","last_sync_status","last_sync_error","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":["api_token_encrypted"],"excludedOpen":[]}),
  "s1_org_mappings": tablePolicy("org_id", {"included":["id","integration_id","partner_id","s1_site_id","s1_site_name","org_id","agents_count","last_seen_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":["registration_token"],"excludedOpen":["metadata"]}),
  "s1_site_mappings": tablePolicy("org_id", {"included":["id","integration_id","site_name","org_id","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "s1_threats": tablePolicy("org_id", {"included":["id","org_id","integration_id","device_id","s1_threat_id","classification","severity","threat_name","process_name","file_path","status","detected_at","resolved_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["mitre_tactics","details"]}),
  "saved_filters": tablePolicy("org_id", {"included":["id","org_id","name","description","created_by","created_at","updated_at","converted_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["conditions"]}),
  "saved_queries": tablePolicy("org_id", {"included":["id","org_id","name","description","metric_types","metric_names","aggregation","group_by","is_shared","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["filters","time_range"]}),
  "script_categories": tablePolicy("org_id", {"included":["id","org_id","partner_id","name","description","icon","color","parent_id","order","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "script_execution_batches": tablePolicy("org_id", {"included":["id","script_id","org_id","triggered_by","trigger_type","devices_targeted","devices_completed","devices_failed","status","created_at","completed_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["parameters"]}),
  // #3525: the five cancellation columns are all `included` — two timestamps,
  // two tenant-identifier uuids and one status enum. None is json/jsonb/bytea,
  // so none is forced into excludedOpen, and none matches SUSPICIOUS_NAME_PARTS.
  // ai_initiator_kind / ai_session_id / ai_agent_run_id (#5022 W01): who
  // DECIDED to run this script, and the conversation or agent run it came
  // from. Plain scalars -- an enum label and two identifiers, no free text and
  // no credential material -- so ordinary `included` customer data. This
  // classification is precisely why the attribution is typed columns and not
  // an `ai_origin jsonb` blob: jsonb is excludedOpen by policy and would be
  // STRIPPED from the tenant GDPR export, i.e. from the one artifact in which
  // a customer asks "who did this to my machine".
  "script_executions": tablePolicy("org_id", {"included":["trigger_kind","trigger_ref_id","trigger_key","id","script_id","device_id","org_id","triggered_by","trigger_type","automation_run_id","monitor_id","status","started_at","completed_at","exit_code","stdout","stderr","error_message","created_at","cancel_requested_at","cancelled_by","cancel_state","cancel_command_id","cancel_prev_status","run_as","target_session_id","source_kind","proposal_id","language","timeout_seconds","content_digest","script_version_id","review_id","approved_by","approval_method","review_risk_tier","review_summary","ai_initiator_kind","ai_session_id","ai_agent_run_id","output_purged_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["parameters","custom_field_result"]}),
  "script_proposal_reviews": tablePolicy("org_id", {"included":["id","org_id","proposal_id","reviewer_kind","model","reviewer_prompt_version","status","summary","risk_tier","goal_match","reversible","verification_adequate","recommended_action","cost_cents","budget_reservation_id","created_at"],"reviewedIncluded":["input_tokens","output_tokens"],"excludedSensitive":[],"excludedOpen":["verdict"]}),
  // acknowledged_patterns (W03, #5612): the STRICT patterns the approver signed
  // off on for this proposal — the same grant-list shape as
  // scripts.acknowledged_security_patterns below, and classified the same way
  // (a grant list IS a capability list per the CLAUDE.md export rules), so it is
  // excludedOpen rather than included.
  "script_proposals": tablePolicy("org_id", {"included":["id","org_id","author_kind","session_id","agent_run_id","language","content","content_digest","timeout_seconds","run_as","goal","expected_effect","rollback_note","target_device_ids","scanner_version","basic_hits","strict_hits","touch_classes","status","revision","supersedes_id","risk_tier","decided_by","decided_at","decision_note","intent_id","mcp_unattended_claim_id","verified_at","promoted_script_id","promoted_version_id","created_at","expires_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["verification","verification_result","acknowledged_patterns"]}),
  "script_tags": tablePolicy("org_id", {"included":["id","org_id","partner_id","name","color"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // acknowledged_security_patterns (#5129): the agent danger patterns an admin
  // signed off on for this script. A grant list IS a capability list per the
  // CLAUDE.md export rules — it states which otherwise-refused operations this
  // script is permitted to perform — so it is excludedOpen rather than
  // included, even though its values are drawn from a fixed code-defined
  // vocabulary rather than free text. The two attribution columns are ordinary
  // tenant identifiers/timestamps, same treatment as created_by/created_at.
  "scripts": tablePolicy("org_id", {"included":["id","org_id","partner_id","name","description","category","os_types","language","content","timeout_seconds","run_as","is_system","version","security_acknowledged_by","security_acknowledged_at","created_by","created_at","updated_at","deleted_at","origin","origin_proposal_id"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["parameters","exit_code_severity_mapping","acknowledged_security_patterns"]}),
  "security_agent_device_status": tablePolicy("org_id", {"included":["id","org_id","device_id","vendor_endpoint_id","vendor","state","reason_code","detail","policy_id","last_evaluated_at","state_changed_at","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "security_policies": tablePolicy("org_id", {"included":["id","org_id","partner_id","name","is_default","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["settings"]}),
  "security_posture_org_snapshots": tablePolicy("org_id", {"included":["id","org_id","captured_at","overall_score","devices_audited","low_risk_devices","medium_risk_devices","high_risk_devices","critical_risk_devices","patch_compliance_score","encryption_score","av_health_score","firewall_score","open_ports_score","os_currency_score","admin_exposure_score"],"reviewedIncluded":["password_policy_score"],"excludedSensitive":[],"excludedOpen":["top_issues","summary"]}),
  "security_posture_snapshots": tablePolicy("org_id", {"included":["id","org_id","device_id","captured_at","overall_score","risk_level","patch_compliance_score","encryption_score","av_health_score","firewall_score","open_ports_score","os_currency_score","admin_exposure_score"],"reviewedIncluded":["password_policy_score"],"excludedSensitive":[],"excludedOpen":["factor_details","recommendations"]}),
  // auto_quarantine_suppressed_reason: a closed set of dispatch-outcome codes
  // (why a requested auto-quarantine was dropped), plain varchar — `included`.
  "security_scan_sweeps": tablePolicy("org_id", {"included":["id","org_id","group_id","dedupe_key","rule_set_ids","scan_type","paths","state","targeted_count","origin","intent_id","created_by","created_at","expires_at","completed_at","cancelled_at","cancelled_by"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["rule_set_pins","scope","skipped","ai_origin"]}),
  "security_scans": tablePolicy("org_id", {"included":["id","device_id","org_id","scan_type","status","started_at","completed_at","items_scanned","threats_found","duration","initiated_by","auto_quarantine_suppressed_reason","engine","sweep_id","command_id","paths","queue_expires_at"],"reviewedIncluded":["caller_mfa_satisfied"],"excludedSensitive":[],"excludedOpen":["rule_set_errors","dispatched_rule_sets","ai_origin"]}),
  "security_status": tablePolicy("org_id", {"included":["id","device_id","org_id","provider","provider_version","definitions_version","definitions_date","real_time_protection","last_scan","last_scan_type","threat_count","firewall_enabled","encryption_status","gatekeeper_enabled","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["encryption_details","local_admin_summary","password_policy_summary","av_products"]}),
  "security_threats": tablePolicy("org_id", {"included":["id","device_id","org_id","provider","threat_name","threat_type","severity","status","file_path","process_name","detected_at","resolved_at","resolved_by"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["details"]}),
  "sensitive_data_findings": tablePolicy("org_id", {"included":["id","org_id","device_id","scan_id","file_path","data_type","pattern_id","match_count","risk","confidence","file_owner","file_modified_at","first_seen_at","last_seen_at","occurrence_count","status","remediation_action","remediated_at","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["remediation_metadata"]}),
  "sensitive_data_policies": tablePolicy("org_id", {"included":["id","org_id","partner_id","name","is_active","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":["execution_authority_version","execution_authority_kind","execution_authority_site_ids","execution_authority_user_id","execution_authority_principal_kind","execution_authority_fingerprint","execution_authority_captured_at","execution_authority_generation"],"excludedOpen":["scope","detection_classes","schedule"]}),
  "sensitive_data_scans": tablePolicy("org_id", {"included":["id","org_id","device_id","policy_id","requested_by","status","started_at","completed_at","idempotency_key","request_fingerprint","created_at"],"reviewedIncluded":[],"excludedSensitive":["policy_authority_generation"],"excludedOpen":["summary"]}),
  "service_catalog_items": tablePolicy("org_id", {"included":["id","catalog_id","partner_id","org_id","name","description","is_active","created_at","updated_at","pillar","service_line","show_in_portal","sort_order"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "service_catalogs": tablePolicy("org_id", {"included":["id","partner_id","org_id","name","is_active","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // contract_document_id (#9312): a plain uuid reference to a signed agreement
  // in the same org, classified like document_id / report_run_id.
  "service_deliverable_evidence": tablePolicy("org_id", {"included":["id","org_id","occurrence_id","kind","document_id","report_id","report_run_id","contract_document_id","created_by_user_id","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "service_deliverable_occurrences": tablePolicy("org_id", {"included":["id","org_id","deliverable_id","name_snapshot","period_start","period_end","due_at","original_due_at","status","ticket_id","delivered_at","delivered_by_user_id","delivered_via","delivery_note","waived_at","waived_by_user_id","waived_reason","auto_evidence_attempted_at","auto_evidence_refusal","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "service_deliverables": tablePolicy("org_id", {"included":["id","org_id","contract_id","name","description","cadence","anchor_due_date","effective_from","effective_until","lead_days","grace_days","artifact_required","completion_mode","auto_evidence_report_id","owner_user_id","ticket_category_id","instructions","checklist_template_id","portal_visible","active","sort_order","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "service_principals": tablePolicy("org_id", {"included":["id","org_id","name","status","created_by","last_updated_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["scopes"]}),
  "service_process_check_results": tablePolicy("org_id", {"included":["id","org_id","device_id","watch_type","name","status","cpu_percent","memory_mb","pid","auto_restart_attempted","auto_restart_succeeded","timestamp"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["details"]}),
  "sites": tablePolicy("org_id", {"included":["id","org_id","name","timezone","created_at","updated_at","partner_export_updated_at","latitude","longitude","geofence_radius_m","location_source","location_set_by","location_set_at","discovery_network_required"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["address","contact","settings"]}),
  "sla_compliance": tablePolicy("org_id", {"included":["id","sla_id","org_id","period_start","period_end","uptime_actual","response_time_actual","resolution_time_actual","uptime_compliant","response_time_compliant","resolution_time_compliant","overall_compliant","total_downtime_minutes","incident_count","excluded_minutes","calculated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["details"]}),
  "sla_definitions": tablePolicy("org_id", {"included":["id","org_id","name","description","uptime_target","response_time_target","resolution_time_target","measurement_window","exclude_maintenance_windows","exclude_weekends","target_type","target_ids","enabled","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // W01 (spec §7.1): poll_seq is a monotonic per-device dispatch counter —
  // ordinary operational state, a plain integer, `included` (the same treatment
  // as devices.reboot_deferrals_used).
  // Reviewed tenant diagnostics: agent error text may echo an SNMP community name;
  // include the diagnostic in tenant exports while stored credentials remain excluded.
  "snmp_devices": tablePolicy("org_id", {"included":["id","org_id","asset_id","name","ip_address","snmp_version","port","auth_protocol","priv_protocol","username","polling_interval","template_id","is_active","last_polled","last_poll_attempted_at","consecutive_failures","last_status","last_error_at","poll_seq","created_at"],"reviewedIncluded":["last_error"],"excludedSensitive":["community","auth_password","priv_password","pending_poll_id"],"excludedOpen":[]}),
  // W01 (spec §7.3): base_oid and instance are public SNMP OID identifiers —
  // the same class of value as the existing `oid` column, which has always been
  // `included`. `error` is a closed set of five SNMP PDU/bound codes
  // (noSuchObject | noSuchInstance | endOfMib | timeout | truncated), not an
  // agent-supplied free-text blob. All three are varchar scalars, none is an
  // open container, none matches SUSPICIOUS_NAME_PARTS.
  "snmp_metrics": tablePolicy("org_id", {"included":["id","device_id","org_id","oid","base_oid","instance","name","value","value_type","error","timestamp"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // sys_object_id_prefixes (#5988, spec §13): a list of PUBLIC IANA
  // enterprise OID prefixes the template claims. Not a capability list and not
  // an open container (text[]), so `included`. `oids` stays excludedOpen.
  "snmp_templates": tablePolicy("org_id", {"included":["id","org_id","name","description","vendor","device_type","sys_object_id_prefixes","is_built_in","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["oids"]}),
  "software_catalog": tablePolicy("org_id", {"included":["id","org_id","partner_id","integration_provider","builtin_package_key","name","vendor","description","category","icon_url","website_url","is_managed","created_at","deleted_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // dependency_fingerprint binds a deployment to the non-secret executable
  // metadata approved at creation. It is tenant-owned integrity provenance,
  // not an authentication verifier, despite the security-adjacent name.
  "software_deployments": tablePolicy("org_id", {"included":["id","org_id","name","software_version_id","install_method_id","software_policy_id","deployment_type","target_type","schedule_type","scheduled_at","dispatched_at","maintenance_window_id","created_by","created_at","request_id"],"reviewedIncluded":["dependency_fingerprint"],"excludedSensitive":[],"excludedOpen":["target_ids","options"]}),
  "software_inventory": tablePolicy("org_id", {"included":["id","device_id","org_id","catalog_id","name","version","vendor","install_date","install_location","uninstall_string","is_managed","last_seen","observation_id"],"reviewedIncluded":["file_hash","hash_algorithm"],"excludedSensitive":[],"excludedOpen":[]}),
  "software_inventory_observations": tablePolicy("org_id", {"included":["id","org_id","device_id","schema_version","collector_version","agent_version","observed_at","received_at","completeness","truncated","claimed_item_count","actual_item_count","report_digest","accepted_for_inventory","absence_resolution_eligible","reason_code","visible_item_count"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["expected_sources","succeeded_sources","failed_sources","items"]}),
  "software_policies": tablePolicy("org_id", {"included":["id","org_id","partner_id","name","description","mode","target_type","priority","is_active","enforce_mode","created_by","created_at","updated_at","approval_generation","managed_by_link_id"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["rules","target_ids","remediation_options"]}),
  "software_policy_audit": tablePolicy("org_id", {"included":["id","org_id","partner_id","policy_id","device_id","action","actor","actor_id","timestamp"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["details"]}),
  "software_remediation_requests": tablePolicy("org_id", {"included":["id","org_id","partner_id","policy_id","device_id","requested_by_user_id","created_at","expires_at","consumed_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["titles"]}),
  "software_removal_run_targets": tablePolicy("org_id", {"included":["run_id","org_id","target_device_uuid","hostname_snapshot","site_id_snapshot","versions","status","skip_reason","device_command_id","queued_at","completed_at"],"reviewedIncluded":[],"excludedSensitive":["result_summary"],"excludedOpen":[]}),
  "software_removal_runs": tablePolicy("org_id", {"included":["id","org_id","software_name","vendor","keep_removing","policy_id","requested_by_user_id","stopped_by_user_id","devices_targeted","devices_skipped","devices_removed","devices_failed","devices_cancelled","status","created_at","completed_at","stopped_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "software_upload_sessions": tablePolicy("org_id", {"included":["id","org_id","partner_id","catalog_id","file_name","file_size","chunk_size","bytes_received","status","temp_path","owner_instance_id","created_by","created_at","last_activity_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["version_metadata"]}),
  "sql_instances": tablePolicy("org_id", {"included":["id","org_id","device_id","instance_name","version","edition","port","auth_type","status","last_discovered_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["databases"]}),
  "sso_providers": tablePolicy("org_id", {"included":["id","org_id","partner_id","name","type","status","issuer","client_id","userinfo_url","jwks_url","scopes","entity_id","sso_url","certificate","default_role_id","allowed_domains","enforce_sso","step_up_acr","config_version","redirect_uri_mode","default_role_configured_by","created_by","created_at","updated_at"],"reviewedIncluded":["authorization_url","token_url","auto_provision","trusts_idp_mfa"],"excludedSensitive":["client_secret"],"excludedOpen":["attribute_mapping"]}),
  "sso_verified_domains": tablePolicy("org_id", {"included":["id","org_id","domain","verified_at","last_checked_at","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":["verification_token"],"excludedOpen":[]}),
  "storage_encryption_keys": tablePolicy("org_id", {"included":["id","org_id","name","key_type","public_key_pem","is_active","created_at","rotated_at","expires_at"],"reviewedIncluded":[],"excludedSensitive":["encrypted_private_key","key_hash"],"excludedOpen":[]}),
  // code_hash (the verifier) and code_encrypted (the pending-only sealed copy
  // of the code, #11836) are credential material, never exported.
  // claimed_from_ip is the end user's IP, which is ordinary tenant record
  // data (mirrors devices.enrollment_ip / last_seen_ip).
  "support_sessions": tablePolicy("org_id", {"included":["id","org_id","created_by_user_id","code_expires_at","status","hard_expires_at","device_id","attributed_org_id","attribution_label","claimed_at","claimed_from_ip","ended_at","ended_reason","created_at"],"reviewedIncluded":[],"excludedSensitive":["code_hash","code_encrypted"],"excludedOpen":[]}),
  // tenant_variables (#3409): `value` is always ciphertext and may hold vendor
  // API tokens, so it is excludedSensitive for every row — not just the
  // is_secret ones. `key`/`description` are MSP-authored labels, not secrets.
  // `is_secret` trips SUSPICIOUS_NAME_PARTS on "secret" but is only the boolean
  // that decides whether the API will ever return the value — reviewed, not
  // credential material, hence reviewedIncluded.
  "tenant_variables": tablePolicy("org_id", {"included":["id","partner_id","org_id","key","description","version","created_by","updated_by","created_at","updated_at"],"reviewedIncluded":["is_secret"],"excludedSensitive":["value"],"excludedOpen":[]}),
  // ticket_approval_requests (#4617): the customer's own commercial record of
  // consent — typed snapshot columns (no jsonb, by design, so nothing lands in
  // excludedOpen). approver_emails / notify_emails / signer_* / ip_address /
  // user_agent are customer data, included. No SUSPICIOUS_NAME_PARTS hit.
  "ticket_approval_requests": tablePolicy("org_id", {"included":["id","org_id","ticket_id","trigger","origin","status","revision","enforcement","requested_by_user_id","requested_at","expires_at","message","budget_minutes_at_request","consumed_minutes_at_request","budget_amount_at_request","consumed_amount_at_request","currency_code","requested_extension_minutes","requested_extension_amount","coverage_starts_at","coverage_ends_at","after_hours_work_type_id","approver_emails","notify_emails","decided_at","decision_origin","decided_by_portal_user_id","decided_by_user_id","signer_name","signer_email","decision_method","decision_reference","decision_note","decided_revision","approved_extension_minutes","approved_extension_amount","ip_address","user_agent","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // ticket_approval_settings (#4617): approval policy scalars, no secrets.
  "ticket_approval_settings": tablePolicy("org_id", {"included":["id","org_id","partner_id","enabled","budget_trigger","after_hours_trigger","enforcement","request_ttl_hours","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "ticket_alert_links": tablePolicy("org_id", {"included":["id","ticket_id","org_id","alert_id","link_type","created_by","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // ticket_attachments (W08 #3902): `data` is bytea -> excludedOpen by rule.
  // storage_key is an opaque `ticket-attachments/<id>` path (precedent:
  // ai_screenshots.storage_key, included); sha256 is a content digest, not a
  // credential, and matches nothing in SUSPICIOUS_NAME_PARTS.
  // artifact_id (execution plane W05): a uuid pointing at an ai_run_artifacts
  // row in the SAME org — a tenant identifier, exactly like ticket_id and
  // comment_id beside it. The artifact's own bytes are classified on that
  // table, not here.
  // migration_window_id, origin_principal_id, import_source_id (ticket import
  // #8313 W1, spec 2026-10-19 §4.2): two ids and the source's attachment id,
  // set only on an imported row. Tenant identifiers and a resume key, exactly
  // like ticket_comments' import columns; nothing secret, nothing open.
  "ticket_attachments": tablePolicy("org_id", {
    included: ["id", "org_id", "ticket_id", "comment_id", "assist_request_id", "uploaded_by_user_id", "storage_backend", "storage_key", "content_type", "byte_size", "original_filename", "sha256", "created_at", "attached_at", "artifact_id", "migration_window_id", "origin_principal_id", "import_source_id"],
    reviewedIncluded: [],
    excludedSensitive: [],
    excludedOpen: ["data"],
  }),
  // ticket_checklist_items (#5783 W01): one tickable step on a ticket. label and
  // detail are ordinary work content — an org-erasure export that silently
  // dropped the steps a technician performed would be an incomplete GDPR
  // export. No json/jsonb/bytea column, so excludedOpen is empty, and no column
  // name matches SUSPICIOUS_NAME_PARTS, so reviewedIncluded is empty.
  // operator_step_id (recipe library E3): provenance uuid naming the
  // ai_operator_task_steps row that created an `operator_task` item. A tenant
  // identifier, not a container and not a secret — `included`, same bucket as
  // source_template_item_id beside it.
  "ticket_checklist_items": tablePolicy("org_id", {"included":["id","org_id","ticket_id","label","detail","position","done_at","done_by_user_id","source","source_template_item_id","operator_step_id","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // ticket_checklist_template_items / ticket_checklist_templates (spec #5783
  // §4.2, §4.3): the MSP's reusable procedure steps. Neither table has a
  // json/jsonb/bytea column, so nothing lands in excludedOpen. `instructions`
  // is internal MSP procedure prose, not a secret, and matches nothing in
  // SUSPICIOUS_NAME_PARTS — the org's own export should carry the procedure
  // that was run for them. Only org-owned rows are ever exported: partner-wide
  // rows carry org_id NULL and are outside every org's tenant.
  "ticket_checklist_template_items": tablePolicy("org_id", {"included":["id","template_id","org_id","partner_id","label","detail","sort_order","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "ticket_checklist_templates": tablePolicy("org_id", {"included":["id","org_id","partner_id","name","description","instructions","is_active","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // ticket_drafts (P2-4, #4191): the reply/resolution-note text an agent
  // proposes for a ticket. content/kind/state are ordinary customer-facing
  // draft content and lifecycle state -> included, same treatment as
  // ticket_comments' own content column. W01 (#4176): reply_class, outcome,
  // outcome_by, outcome_at, edit_similarity are plain scalars (a label, a
  // lifecycle value, a user id, a time, a 0..1 number) -> included.
  // W07 (#4176): edited_body is the technician's edited reply text, plain
  // customer-facing text like content -> included.
  "ticket_drafts": tablePolicy("org_id", {"included":["id","org_id","ticket_id","run_id","intent_id","kind","content","state","superseded_by","consumed_by","consumed_at","created_at","reply_class","outcome","outcome_by","outcome_at","edit_similarity","edited_body"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "ticket_email_links": tablePolicy("org_id", {
    included: ["id", "ticket_id", "org_id", "partner_id", "message_id", "comment_id", "origin", "visibility", "linked_by", "created_at"],
    reviewedIncluded: [],
    excludedSensitive: [],
    excludedOpen: [],
  }),
  "ticket_external_refs": tablePolicy("org_id", {"included":["external_number","id","ticket_id","org_id","partner_id","partner_service_principal_id","external_id","external_url","created_at","updated_at","origin_ticket_id"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "ticket_form_org_links": tablePolicy("org_id", {"included":["id","form_id","org_id","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "ticket_forms": tablePolicy("org_id", {"included":["id","partner_id","org_id","name","description","category_id","title_template","description_intro","default_priority","default_tags","show_in_portal","is_active","sort_order","version","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["fields"]}),
  // ticket_import_org_maps (#8313 W4): a source org's target org. Partner-axis;
  // ids, the source's org key and its display name only.
  "ticket_import_org_maps": tablePolicy("org_id", {"included":["id","source_id","partner_id","source_org_key","source_org_name","org_id","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "ticket_links": tablePolicy("org_id", {"included":["id","org_id","source_ticket_id","target_ticket_id","link_type","created_by","created_at","migration_window_id"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // ticket_outbox (wave 6 PR 3, #3828): payload is id-only by construction
  // (Task 2 enforces this) but jsonb is always excludedOpen regardless —
  // an open container may embed capabilities even when today's contents
  // look harmless.
  "offline_transition_effects": tablePolicy("org_id", {"included":["id","transition_id","org_id","device_id","kind","rule_id","cooldown_until","created_at","available_at","attempts","completed_at","last_error"],"reviewedIncluded":[],"excludedSensitive":["lease_token"],"excludedOpen":["payload","lease_until"]}),
  "ticket_outbox": tablePolicy("org_id", {"included":["id","org_id","ticket_id","event_type","created_at","published_at","publish_attempts","next_attempt_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["payload"]}),
  "ticket_parts": tablePolicy("org_id", {"included":["id","ticket_id","org_id","description","part_number","vendor","quantity","unit_price","currency_code","cost_basis","is_billable","billing_status","added_by","catalog_item_id","notes","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // Ticket routing rules (#8883 W5): typed columns and typed arrays only, no
  // jsonb, so every column is `included`.
  "ticket_routing_rule_org_links": tablePolicy("org_id", {"included":["id","rule_id","org_id","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "ticket_routing_rules": tablePolicy("org_id", {"included":["id","org_id","partner_id","name","enabled","position","match_sources","match_priorities","match_category_id","match_subject_keywords","match_requester_domains","set_assignee_user_id","set_priority","set_category_id","set_status_id","add_tags","org_scoped","created_by_user_id","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // requester_contact_id (#3258 W03): the canonical requester PERSON — a
  // tenant identifier pointing at this org's own contacts row, so `included`
  // alongside submitted_by. (The export-policy row is the ONE registration
  // that fires on a new COLUMN, not just a new table.)
  // field_provenance (P2-4, #4191): per-field authorship map -> excludedOpen
  // like every other jsonb column, regardless of contents (CLAUDE.md: a
  // json/jsonb/bytea column cannot go in `included` even when its contents
  // look harmless).
  "tickets": tablePolicy("org_id", {"included":["routing_rule_id","sla_calendar_revision_id","migration_window_id","id","org_id","ticket_number","submitted_by","requester_contact_id","submitter_email","submitter_name","subject","description","category","status","priority","assigned_to","device_id","tags","external_ticket_id","external_ticket_url","first_response_at","resolved_at","closed_at","partner_id","category_id","pending_reason","due_date","response_sla_minutes","resolution_sla_minutes","sla_breached_at","sla_breach_reason","sla_paused_at","sla_paused_minutes","source","internal_number","email_message_id","email_thread_key","closed_by","resolution_note","resolution_note_portal_visible","status_id","deleted_at","deleted_by","work_kind","ticket_type","created_at","updated_at","partner_feed_xid","budget_minutes","budget_amount","budget_currency_code","sla_paused_business_minutes","response_due_at","resolution_due_at","response_warn_at","resolution_warn_at","merged_into_ticket_id","merged_at","merged_by_user_id","device_link_source","device_link_confirmed_by","device_link_confirmed_at","requester_verification"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["custom_fields","field_provenance"]}),
  "time_entries": tablePolicy("org_id", {"included":["id","partner_id","org_id","ticket_id","user_id","started_at","ended_at","duration_minutes","billable_minutes","contract_line_id","description","is_billable","hourly_rate","currency_code","billing_status","work_type_id","billing_profile_id","coverage","billing_overridden","minimum_minutes","rounding_increment_minutes","source","site_id","is_approved","approved_by","approved_at","created_at","updated_at","approval_request_id"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "time_series_metrics": tablePolicy("org_id", {"included":["timestamp","org_id","device_id","metric_type","metric_name","value","unit"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["tags"]}),
  "tool_source_tools": tablePolicy("org_id", {"included":["id","source_id","org_id","partner_id","name","qualified_name","description","proposed_tier","tier","enabled","review_needed","last_error","discovered_at","removed_at","updated_at"],"reviewedIncluded":["revision"],"excludedSensitive":[],"excludedOpen":["input_schema","output_schema","annotations"]}),
  // Tool Catalog W2: spec_url is a URL with endpoint_url's disclosure profile
  // (included); last_discovery_summary is jsonb -> excludedOpen by rule.
  "tool_sources": tablePolicy("org_id", {"included":["id","org_id","partner_id","slug","name","kind","endpoint_url","spec_url","auth_kind","status","last_discovered_at","last_error","rate_limit_per_minute","created_by_user_id","created_at","updated_at"],"reviewedIncluded":["credential_origin","auth_fingerprint"],"excludedSensitive":["auth_config_encrypted"],"excludedOpen":["last_discovery_summary"]}),
  "topology_config_templates": tablePolicy("org_id", {"included":["id","org_id","partner_id","key","name","description","revision","lifecycle","created_by","updated_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "topology_config_template_versions": tablePolicy("org_id", {"included":["id","template_id","org_id","partner_id","version","revision","state","schema_version","resolver_version","defaults_version","content_digest","published_at","published_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["payload"]}),
  "topology_site_template_bindings": tablePolicy("org_id", {"included":["id","org_id","site_id","partner_version_id","org_version_id","defaults_version","schema_version","resolver_version","revision","effective_digest","apply_operation_id","status","updated_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["overrides"]}),
  "topology_probe_targets": tablePolicy("org_id", {"included":["partner_version_id","org_version_id","configuration_digest","id","org_id","site_id","key","revision","label","kind","enabled","created_by","updated_by","deleted_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["definition"]}),
  "topology_monitoring_policies": tablePolicy("org_id", {"included":["partner_version_id","org_version_id","configuration_digest","id","org_id","site_id","key","revision","enabled","subject_node_id","subject_relationship_id","requester_id","authority_generation","authority_digest","activation_intent","last_scheduled_at","next_scheduled_at","blocked_reason","deleted_at","created_at","updated_at","authority_permission_version","armed_at","alert_state_revision"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["definition","authority_actor","routing_contexts","alert_state"]}),
  "topology_telemetry_arms": tablePolicy("org_id", {"included":["id","org_id","site_id","producer_kind","target_node_id","collector_device_id","authority_key","target_address","interval_seconds","state","blocked_reason","generation","armed_by","authority_permission_version","effect_digest","armed_at","expires_at","revoked_at","revoked_by","next_poll_at","last_polled_at","poll_sequence","created_at","updated_at"],"reviewedIncluded":["credential_profile_id","credential_digest"],"excludedSensitive":[],"excludedOpen":["interfaces","authority_actor"]}),
  "topology_policy_targets": tablePolicy("org_id", {"included":["id","org_id","site_id","policy_id","target_id","target_revision","purpose","position","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "topology_monitor_bindings": tablePolicy("org_id", {"included":["id","org_id","site_id","node_id","relationship_id","monitor_id","policy_id","context_key","family","metric_role","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["origin_policy"]}),
  "topology_diagnostic_runs": tablePolicy("org_id", {"included":["policy_id","policy_revision","scheduled_context_key","scheduled_family","scheduled_for","occurrence_key","continuity_key","id","org_id","site_id","recipe_id","recipe_version","requester_id","subject_node_id","subject_relationship_id","subject_target_id","origin_node_id","plan_digest","idempotency_key","attempt_id","command_id","state","assessment","coverage","queued_at","started_at","queue_deadline","deadline","finished_at","cancel_requested_at","failure_reason","created_at","updated_at"],"reviewedIncluded":["body_hash"],"excludedSensitive":[],"excludedOpen":["origin_snapshot","plan","reasons","requester_authority"]}),
  "topology_diagnostic_steps": tablePolicy("org_id", {"included":["id","org_id","site_id","run_id","attempt_id","step_id","command_id","state","historical_only","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["result"]}),
  "topology_site_state": tablePolicy("org_id", {"included":["org_id","site_id","dirty_revision","materialized_input_revision","graph_revision","health_revision","build_fence","settings_revision","identity_revision","resolved_identity_revision","settings_digest","last_build_status","last_build_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["effective_settings","disabled_source_reasons"]}),
  "topology_nodes": tablePolicy("org_id", {"included":["id","org_id","site_id","identity_key","kind","role","label_override","first_observed_at","last_observed_at","lifecycle","alias_target_id","revision","legacy_source_type","legacy_source_id","legacy_source_revision","deleted_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["identity_material","attributes"]}),
  "topology_node_bindings": tablePolicy("org_id", {"included":["id","org_id","site_id","node_id","device_id","discovered_asset_id","manual_node_id","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["provenance"]}),
  "topology_relationships": tablePolicy("org_id", {"included":["id","org_id","site_id","canonical_key","kind","source_node_id","target_node_id","source_interface_id","target_interface_id","directness","confidence","evidence_class","lifecycle","first_supported_at","last_supported_at","support_count","graph_revision","revision","legacy_source_type","legacy_source_id","legacy_source_revision","deleted_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["identity_material","logical_context","attributes"]}),
  "topology_layouts": tablePolicy("org_id", {"included":["id","org_id","site_id","view","revision","algorithm","algorithm_version","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["settings"]}),
  "topology_node_positions": tablePolicy("org_id", {"included":["org_id","site_id","layout_id","node_id","x","y","pinned","position_source","revision","updated_by","legacy_source_revision","deleted_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "topology_collection_runs": tablePolicy("org_id", {"included":["id","org_id","site_id","source_id","producer_id","producer_epoch","sequence","snapshot_id","digest_version","parent_job_id","parent_command_id","observed_at","effective_at","received_at","outcome","row_count","omitted_row_count","normalized_bytes","expected_interval_seconds","materialized_at","created_at","updated_at"],"reviewedIncluded":["content_digest"],"excludedSensitive":[],"excludedOpen":["completion_scope","snapshot"]}),
  "topology_collection_sources": tablePolicy("org_id", {"included":["id","org_id","site_id","producer_id","producer_kind","producer_epoch","epoch_issued_at","configuration_revision","protocol","context_key","address_family","accepted_sequence","materialized_sequence","confirmed_sequence","digest_version","base_snapshot_id","first_baseline_at","last_full_validation_at","confirmed_through_at","fresh_until","expected_interval_seconds","last_outcome","last_received_at","admission_refill_at","quota_rejected_count","revoked_at","created_at","updated_at","telemetry_window_started_at","telemetry_window_samples","telemetry_window_bytes","telemetry_rollup_dirty_from"],"reviewedIncluded":["content_digest","published_digest","admission_tokens"],"excludedSensitive":[],"excludedOpen":["current_baseline","published_baseline","pending_misses","retry_candidate"]}),
  // M3 interface samples (partitioned parent; leaves inherit this review).
  // Scalars are measurement identity/bookkeeping; `readings` is jsonb, so
  // excludedOpen by rule even though it holds only counters and port state.
  "topology_interface_samples": tablePolicy("org_id", {"included":["org_id","site_id","interface_id","interface_epoch","source_id","producer_epoch","source_sequence","sampled_at","resolution","valid_duration_ms","sample_count","gap_duration_ms","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["readings"]}),
  "topology_interfaces": tablePolicy("org_id", {"included":["id","org_id","site_id","owner_node_id","interface_key","epoch","kind","role","name","alias","os_index","controller_port_key","parent_interface_id","phys_address","retired_at","last_observed_at","last_outcome","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["addresses"]}),
  "topology_observations": tablePolicy("org_id", {"included":["id","org_id","site_id","run_id","observation_key","subject_node_id","subject_interface_id","relationship_id","method","evidence_class","observed_at","effective_at","received_at","fresh_until","withdrawn_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["attributes"]}),
  "topology_relationship_support": tablePolicy("org_id", {"included":["org_id","site_id","relationship_id","source_id","latest_observation_id","producer_epoch","sequence","first_positive_at","last_positive_at","effective_at","fresh_until","complete_miss_count","last_miss_sequence","last_miss_at","lifecycle","created_at","updated_at"],"reviewedIncluded":["content_digest"],"excludedSensitive":[],"excludedOpen":[]}),
  "topology_change_outbox": tablePolicy("org_id", {"included":["id","org_id","site_id","event_kind","aggregate_id","source_revision","idempotency_key","attempt_count","next_attempt_at","last_attempt_at","delivered_at","last_error","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["payload"]}),
  // topology_view_exclusions (M2 Task 7): scalar-only reversible view hides;
  // reason is operator-authored free text, actors are bare user uuids.
  // Topology site location W2 (#7886): the presence read model. Derived scalars, arrays of ids and
  // network addresses are `included`; the two jsonb columns (per-MAC observer lists, per-attachment
  // evidence) are open containers -> excludedOpen.
  "topology_org_presence_state": tablePolicy("org_id", {"included":["org_id","fingerprint_version","coverage","coverage_reason","dirty_at","dirty_seq","evaluated_at","next_evaluation_at","input_digest","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "topology_site_fingerprints": tablePolicy("org_id", {"included":["id","org_id","site_id","family","prefix","gateway_address","status","consumer_default","declared_by","declaration_ids","observer_device_ids","neighbor_coverage","fingerprint_version","evaluated_at","expires_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["gateway_macs"]}),
  "topology_device_presence": tablePolicy("org_id", {"included":["device_id","org_id","assigned_site_id","state","reason","matched_site_id","declaring_site_ids","prefix","gateway_address","gateway_mac","mac_corroborated","observed_at","fresh_until","fingerprint_version","evaluated_at","created_at","updated_at","suggested_site_id","suggestion_first_at","suggestion_last_at","suggestion_days"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["evidence"]}),
  "topology_device_presence_days": tablePolicy("org_id", {"included":["id","org_id","device_id","day","assigned_site_id","state","matched_site_id","match_key","first_observed_at","last_observed_at","observation_count","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "topology_view_exclusions": tablePolicy("org_id", {"included":["id","org_id","site_id","relationship_id","view","reason","created_by","revoked_at","revoked_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "topology_layout": tablePolicy("org_id", {"included":["id","org_id","site_id","node_type","node_id","x","y","pinned","updated_by","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "topology_manual_nodes": tablePolicy("org_id", {"included":["id","org_id","site_id","label","role","notes","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // Trust Center W1: `payload` (the published public snapshot) and
  // trust_pages.published_config are jsonb ->
  // excludedOpen by rule; payload_sha256 is a content digest, reviewedIncluded
  // (org_documents.sha256 precedent).
  // Trust Center W2 (#8770 W02a). token_hash is a verifier -> excludedSensitive; the sha256 columns are
  // content digests (payload_sha256 precedent) -> reviewedIncluded; no json/jsonb/bytea columns.
  "trust_page_access_requests": tablePolicy("org_id", {
    included: ["id", "trust_page_id", "org_id", "requester_email", "requester_name", "requester_company", "purpose", "snapshot_id", "nda_text_accepted", "nda_accepted_at", "status", "email_verified_at", "decided_at", "decided_by_user_id", "decision_note", "grant_expires_at", "granted_document_ids", "revoked_at", "revoked_by_user_id", "last_downloaded_at", "download_count", "created_at", "updated_at"],
    reviewedIncluded: ["nda_text_sha256"], excludedSensitive: [], excludedOpen: [],
  }),
  "trust_page_access_tokens": tablePolicy("org_id", {
    included: ["id", "request_id", "org_id", "purpose", "expires_at", "consumed_at", "revoked_at", "created_at"],
    reviewedIncluded: [], excludedSensitive: ["token_hash"], excludedOpen: [],
  }),
  "trust_page_declarations": tablePolicy("org_id", {
    included: ["id", "trust_page_id", "org_id", "control_id", "statement", "evidence_document_id", "declared_by_partner_name", "declared_by_user_id", "declared_at", "expires_at", "superseded_at", "withdrawn_at", "withdrawn_by_user_id", "reminder_sent_at", "created_at"],
    reviewedIncluded: ["evidence_document_sha256"], excludedSensitive: [], excludedOpen: [],
  }),
  "trust_page_faq_items": tablePolicy("org_id", {
    included: ["id", "trust_page_id", "org_id", "question", "answer_html", "sort_order", "updated_by_user_id", "created_at", "updated_at"],
    reviewedIncluded: [], excludedSensitive: [], excludedOpen: [],
  }),
  "trust_page_subprocessors": tablePolicy("org_id", {
    included: ["id", "trust_page_id", "org_id", "name", "purpose", "location", "website_url", "source", "source_key", "sort_order", "updated_by_user_id", "created_at", "updated_at"],
    reviewedIncluded: [], excludedSensitive: [], excludedOpen: [],
  }),
  "trust_page_documents": tablePolicy("org_id", {
    included: ["trust_page_id", "document_id", "org_id", "visibility", "disclosure_confirmed_at", "disclosure_confirmed_by_user_id", "sort_order", "created_at"],
    reviewedIncluded: [], excludedSensitive: [], excludedOpen: [],
  }),
  "trust_page_snapshots": tablePolicy("org_id", {
    included: ["id", "trust_page_id", "org_id", "catalog_version", "publication_revision", "is_current", "generated_at"],
    reviewedIncluded: ["payload_sha256"], excludedSensitive: [],
    excludedOpen: ["payload"],
  }),
  "trust_pages": tablePolicy("org_id", {
    included: ["id", "org_id", "partner_id", "is_partner_home", "published_at", "publication_revision", "search_indexable", "show_percentages", "show_device_count", "show_managed_by", "security_contact_email", "website_url", "intro_html", "hidden_control_ids", "framework_view", "show_history", "nda_text", "access_request_creates_ticket", "embed_allowed_origins", "publication_authorized_by", "publication_authorized_at", "publication_authorized_by_user_id", "last_evaluated_at", "created_by_user_id", "updated_by_user_id", "created_at", "updated_at"],
    reviewedIncluded: [], excludedSensitive: [],
    // published_config: jsonb frozen publication settings -> excludedOpen by rule.
    excludedOpen: ["published_config"],
  }),
  "tunnel_allowlists": tablePolicy("org_id", {"included":["id","org_id","site_id","direction","pattern","description","enabled","source","discovered_asset_id","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "tunnel_sessions": tablePolicy("org_id", {"included":["id","device_id","user_id","org_id","type","status","target_host","target_port","scheme","skip_tls_verify","source_ip","bytes_sent","bytes_recv","started_at","ended_at","duration_seconds","error_message","created_at","last_activity_at","auth_epoch_snapshot"],"reviewedIncluded":["mfa_epoch_snapshot"],"excludedSensitive":[],"excludedOpen":[]}),
  "unifi_clients": tablePolicy("org_id", {"included":["id","collector_id","org_id","site_id","local_site_id","mac","hostname","ip_address","connected_device_id","uplink_port_idx","is_wired","ssid","vlan","signal_dbm","tx_bytes","rx_bytes","uptime_seconds","discovered_asset_id","is_stale","first_seen_at","last_seen_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["raw"]}),
  "unifi_collectors": tablePolicy("org_id", {"included":["id","integration_id","org_id","site_id","unifi_host_id","collector_device_id","controller_url","is_enabled","poll_interval_seconds","status","firmware_ok","last_poll_at","last_poll_status","last_poll_error","topology_generation","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":["local_api_key_encrypted"],"excludedOpen":[]}),
  "unifi_controller_sites": tablePolicy("org_id", {"included":["id","collector_id","org_id","local_site_id","name","last_seen_at","topology_coverage_reason","topology_coverage_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "unifi_device_telemetry": tablePolicy("org_id", {"included":["id","collector_id","org_id","site_id","unifi_device_id","mac","name","uptime_seconds","cpu_pct","mem_pct","tx_bytes","rx_bytes","num_clients","discovered_asset_id","is_stale","last_seen_at","first_synced_at","last_synced_at","created_at","updated_at","controller_state","wifi_capable","device_inventory_observed_at","uplink_rx_rate_bps","uplink_tx_rate_bps","wifi_detail_observed_at","wifi_statistics_observed_at","wifi_clients_observed_at","statistics_last_heartbeat_at","statistics_next_heartbeat_at","poe_observed_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["poe_ports","raw","wifi_radio_overview","wifi_radio_statistics"]}),
  "unifi_devices": tablePolicy("org_id", {"included":["id","org_id","site_id","integration_id","mapping_id","discovered_asset_id","unifi_device_id","mac","name","model","device_type","ip_address","firmware_version","firmware_updatable","adoption_state","uptime_seconds","is_stale","last_seen_at","first_synced_at","last_synced_at","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["raw"]}),
  "unifi_site_mappings": tablePolicy("org_id", {"included":["id","integration_id","org_id","site_id","unifi_host_id","unifi_site_id","unifi_host_name","unifi_site_name","wan_metrics_at","topology_generation","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["wan_metrics"]}),
  "user_notifications": tablePolicy("org_id", {"included":["id","user_id","org_id","type","priority","title","message","link","dedupe_key","read","read_at","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["metadata"]}),
  "user_risk_events": tablePolicy("org_id", {"included":["id","org_id","user_id","event_type","severity","score_impact","description","occurred_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["details"]}),
  "user_risk_policies": tablePolicy("org_id", {"included":["id","org_id","updated_by","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["weights","thresholds","interventions"]}),
  "user_risk_scores": tablePolicy("org_id", {"included":["id","org_id","user_id","score","trend_direction","calculated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["factors"]}),
  // The four mfa_enrollment_* timestamps (#5306) trip SUSPICIOUS_NAME_PARTS on
  // 'mfa' but are plain grace-window bookkeeping (deadline, grant time, and the
  // two notice claim stamps) — no factor, secret or verifier material, so
  // reviewedIncluded alongside mfa_enabled/mfa_method/mfa_epoch.
  // credential_epoch (#7489) trips it on 'credential' but is a plain integer
  // generation counter like password_reset_epoch — reviewedIncluded.
  "users": tablePolicy("org_id", {"included":["id","partner_id","org_id","email","name","phone_number","phone_verified","status","disabled_reason","avatar_url","avatar_mime","avatar_updated_at","last_login_at","setup_completed_at","email_verified_at","is_platform_admin","auth_epoch","signed_out_auth_epoch","permissions_epoch","email_epoch","pending_email","pending_email_requested_at","created_at","updated_at"],"reviewedIncluded":["mfa_enabled","mfa_method","password_changed_at","mfa_epoch","password_reset_epoch","credential_epoch","mfa_enrollment_deadline","mfa_enrollment_grace_granted_at","mfa_enrollment_notice_sent_at","mfa_enrollment_reminded_at"],"excludedSensitive":["password_hash","mfa_secret","mfa_recovery_codes"],"excludedOpen":["preferences","avatar_data"]}),
  "vault_snapshot_inventory": tablePolicy("org_id", {"included":["id","org_id","vault_id","snapshot_db_id","external_snapshot_id","synced_at","size_bytes","file_count","manifest_verified","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // Spec §4 Secrets exception: an org exports its own partner-webhook delivery
  // metadata; payload and receiver response text remain excluded.
  "webhook_deliveries": tablePolicy("org_id", {"included":["id","org_id","event_type","event_id","status","attempts","next_retry_at","failed_at","response_status","response_time_ms","created_at","delivered_at","payload_version","event_timestamp","replay_root_event_id"],"reviewedIncluded":["webhook_id","webhook_generation","recovery_attempts"],"excludedSensitive":["response_body","error_message"],"excludedOpen":["payload"]}),
  "webhooks": tablePolicy("org_id", {"included":["id","org_id","partner_id","name","events","status","success_count","failure_count","last_delivery_at","last_success_at","created_by","created_at","updated_at","approval_generation","payload_version"],"reviewedIncluded":[],"excludedSensitive":["url","secret"],"excludedOpen":["headers","retry_policy"]}),
  // Wisp W02 (#9908): an org-scoped delegation grant. No jsonb columns here — the
  // ceiling snapshot and factor proof live on wisp_grant_revisions, which has
  // no org_id and never enters an org export.
  "wisp_grants": tablePolicy("org_id", {"included":["id","partner_id","org_id","grantor_user_id","grantee","current_revision_id","status","paused_reason","paused_at","revoked_at","revoked_by_user_id","expires_at","budget_cents_per_day","floor_tick_minutes","last_floor_tick_at","unattended_reads","summary_refine","assessment_autonomy","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // Wisp check-in timers W01 (#10992). `context` is open jsonb (excludedOpen);
  // `instruction` is the model-written follow-up text, plain customer data like
  // a post body; job_id is a BullMQ id (`wisp-check-in-<uuid>`), not a secret.
  // `label` (#11675) is the short model-written line shown to the technician,
  // plain text like `instruction`.
  // Partner-level rows (org_id NULL) never enter an org export.
  "wisp_check_ins": tablePolicy("org_id", {"included":["id","partner_id","org_id","grant_id","thread_id","session_id","user_id","due_at","instruction","status","fired_at","consumed_at","cancelled_at","job_id","created_at","trigger_kind","trigger_subject_id","fire_reason","cancel_reason","mode","run_id","grant_revision_id","cancelled_by","label"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["context"]}),
  // Wisp W05a (#9911). evidence / params are open jsonb (excludedOpen); the
  // recipient's free-text feedback note is a person's words (reviewedIncluded).
  // Partner-level rows (org_id NULL) never enter an org export.
  "wisp_concern_recipients": tablePolicy("org_id", {"included":["id","concern_id","partner_id","org_id","grant_id","nudge_count","last_nudged_at","next_eligible_nudge_at","snoozed_until","dismissed_at","answered_at","feedback","feedback_at","created_at","updated_at"],"reviewedIncluded":["feedback_note"],"excludedSensitive":[],"excludedOpen":[]}),
  "wisp_concerns": tablePolicy("org_id", {"included":["id","partner_id","org_id","subject_kind","subject_id","summary","severity","status","signature","child_concern_ids","raised_by_grant_id","last_assessed_run_id","outcome","resolved_at","resolved_by_user_id","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["evidence"]}),
  // Wisp autonomy ladder W03a (#12956): an org's promotion record. Every
  // column is a scalar identifier, key, timestamp or short reason; no json.
  "wisp_operation_promotions": tablePolicy("org_id", {"included":["id","org_id","agent_id","op_key","promoting_intent_id","requested_by_user_id","approved_by_user_id","promoted_at","revoked_at","revoked_by_user_id","revoked_via","revoked_reason","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // Wisp W04 (#9910). Plain identifiers + timestamps; `label` is a bounded
  // varchar (the attachment bytes live in ai_run_artifacts, exported above).
  "wisp_thread_attachments": tablePolicy("org_id", {"included":["id","thread_id","partner_id","org_id","artifact_id","added_by_user_id","label","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // Wisp W08a (#9914). Plain identifiers + timestamps; `label` is a bounded
  // text display cache; entity_id is a soft reference. No json columns.
  // Partner-level links (org_id NULL) never enter an org export.
  "wisp_thread_links": tablePolicy("org_id", {"included":["id","thread_id","partner_id","org_id","entity_kind","entity_id","label","added_by_user_id","added_by_grant_id","created_at","source","last_touched_at","touch_count"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  // wisp_thread_posts (#10212): `sections` is the brief's jsonb section list,
  // an open container, so excludedOpen; dedupe_key is a plain delivery key
  // (wisp.brief: / wisp.nudge: / wisp.digest:), included as on
  // user_notifications. Partner-level posts (org_id NULL) never enter an org
  // export.
  "wisp_thread_posts": tablePolicy("org_id", {"included":["id","thread_id","partner_id","grant_id","org_id","kind","title","body","link","concern_id","notification_id","dedupe_key","created_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["sections"]}),
  "wisp_thread_sessions": tablePolicy("org_id", {"included":["thread_id","session_id","partner_id","org_id","attached_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":[]}),
  "wisp_watches": tablePolicy("org_id", {"included":["id","partner_id","org_id","grant_id","owner_user_id","kind","cadence_minutes","status","stopped_reason","last_ran_at","next_due_at","hit_count","created_at","updated_at"],"reviewedIncluded":["hit_hash"],"excludedSensitive":[],"excludedOpen":["params"]}),
  // #6263 W03a. published_bundle is the served rule bundle (bytea); meta is open jsonb.
  "yara_rule_sets": tablePolicy("org_id", {"included":["id","org_id","partner_id","name","description","source","is_builtin","enabled","auto_quarantine","current_version","published_version","published_sha256","published_at","published_engine","published_policy","stale","rule_count","created_by","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["published_bundle"]}),
  "yara_rules": tablePolicy("org_id", {"included":["id","rule_set_id","org_id","partner_id","is_builtin","name","source","severity","tags","enabled","compile_error","created_at","updated_at"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["meta"]}),
  "organizations": tablePolicy("id", {"included":["id","partner_id","name","slug","type","status","max_devices","contract_start","contract_end","tax_id","tax_exempt","tax_rate","billing_address_line1","billing_address_line2","billing_address_city","billing_address_region","billing_address_postal_code","billing_address_country","currency_code","invoice_terms_days","created_at","updated_at","partner_export_updated_at","offboarding_started_at","deleted_at","archived_at","purge_at","offboarding_target","ai_external_processing","alert_auto_resolve","alert_rearm_mode","alert_rearm_delay_minutes","alert_cooldown_minutes"],"reviewedIncluded":[],"excludedSensitive":[],"excludedOpen":["settings","sso_config","billing_contact"]}),
};

function equivalentDecisions(
  left: TenantExportTablePolicy,
  right: TenantExportTablePolicy,
): boolean {
  const decisions = (policy: TenantExportTablePolicy) => Object.entries(policy.columns)
    .map(([name, value]) => [name, value.decision] as const)
    .sort(([leftName], [rightName]) => leftName.localeCompare(rightName));
  return left.organizationKey === right.organizationKey
    && JSON.stringify(decisions(left)) === JSON.stringify(decisions(right));
}

function extensionPolicy(
  include: readonly string[],
  exclude: readonly string[],
): TenantExportTablePolicy {
  const columns: Record<string, ExportColumnDecision> = {};
  for (const column of include) {
    columns[column] = {
      decision: 'include',
      rationale: 'Extension manifest explicitly includes this reviewed tenant-export column.',
      reviewedSensitiveName: true,
      openContainerReviewed: true,
    };
  }
  for (const column of exclude) {
    columns[column] = {
      decision: 'exclude',
      rationale: 'Extension manifest explicitly excludes this reviewed tenant-export column.',
      reviewedSensitiveName: true,
      openContainerReviewed: true,
    };
  }
  return { organizationKey: 'org_id', columns };
}

/** Build a fresh registry so runtime extension registrations are visible to every export. */
export function getTenantExportPolicyRegistry(): TenantExportPolicyRegistry {
  const registry: Record<string, TenantExportTablePolicy> = {
    ...CORE_TENANT_EXPORT_POLICY,
  };
  for (const [table, declaration] of Object.entries(getExtensionOrgExportColumns())) {
    const policy = extensionPolicy(declaration.include, declaration.exclude);
    const existing = registry[table];
    if (existing && !equivalentDecisions(existing, policy)) {
      throw new Error(
        `[tenantExport] extension table "${table}" conflicts with the core export classification`,
      );
    }
    registry[table] ??= policy;
  }
  return registry;
}
