/**
 * The agent-facing tool catalog: which tools an ai_agent principal can reach,
 * how they group into capabilities for the picker, and what each operation
 * resolves to under the guardrails. Everything security-relevant here is
 * DERIVED (checkGuardrails, POLICY_DECIDABLE_TIER3, ACT_MANIFEST); only the
 * capability placement and kind presets are authored. Contract test:
 * agentToolCatalog.contract.test.ts.
 */
import type { AiToolDomain } from '@breeze/shared';
import type {
  AiAgentKind,
  AgentToolCatalogDto,
  AgentToolCatalogToolDto,
  AgentToolOperationDto,
} from '@breeze/shared/types/aiAgents';
import { aiTools } from '../aiToolNames';
import { TOOL_TIERS } from '../aiAgentSdkTools';
import { m365ToolTiers } from '../aiToolsM365';
import { googleToolTiers } from '../aiToolsGoogle';
import {
  AGENT_HUMAN_ONLY_ACTIONS, TOOL_ACTION_INPUT_KEYS,
  checkGuardrails, isReadOnlyResolution, isNeverAgentTool,
} from '../aiGuardrails';
import { toolActionEnum } from '../aiToolActions';
import { isFlowToolName } from '../flows/toolNames';
import { isToolMaturityHidden, toolMaturityGateKey } from '../aiToolEnvGates';
import { isPolicyDecidableKey } from '../actionIntents/policyDecidable';
import { ACT_MANIFEST, SCRIPT_GATED_ACT_TOOLS } from './actManifest';

export type AgentCapabilityId =
  | 'alerts_monitoring' | 'services_startup' | 'files_disk' | 'scripts_commands' | 'tickets'
  | 'patching_software' | 'security_response' | 'backup_recovery' | 'config_policies' | 'network'
  | 'remote_access' | 'endpoint_agent' | 'automations_reports' | 'business' | 'tenancy'
  | 'author_scripts' | 'workspace';

export const AGENT_CAPABILITIES: readonly { id: AgentCapabilityId; tone: 'standard' | 'high' }[] = [
  { id: 'alerts_monitoring', tone: 'standard' },
  { id: 'services_startup', tone: 'standard' },
  { id: 'files_disk', tone: 'standard' },
  { id: 'scripts_commands', tone: 'standard' },
  // 'high' tone: authoring novel code is a qualitatively different grant from
  // running a reviewed library script, and the picker must say so.
  { id: 'author_scripts', tone: 'high' },
  { id: 'tickets', tone: 'standard' },
  { id: 'patching_software', tone: 'standard' },
  { id: 'security_response', tone: 'high' },
  { id: 'backup_recovery', tone: 'high' },
  { id: 'config_policies', tone: 'standard' },
  { id: 'network', tone: 'standard' },
  { id: 'remote_access', tone: 'standard' },
  { id: 'endpoint_agent', tone: 'standard' },
  { id: 'automations_reports', tone: 'standard' },
  { id: 'business', tone: 'standard' },
  { id: 'tenancy', tone: 'high' },
  // W04 adds the `workspace_*` tools under this same capability — whichever
  // wave lands first adds it, the second finds it already present.
  { id: 'workspace', tone: 'standard' },
];

/**
 * Which tool domains (spec 2026-09-17, `AI_TOOL_DOMAINS`) a capability may
 * contain. The capability is the agent-builder grouping (with `tone`); the
 * domain is the load/grant grouping. They overlap but are not 1:1, so this
 * relation is what keeps them from drifting silently: a tool whose domain is
 * not in its capability's set fails agentToolCatalog.domainRelation.contract.
 * Widen an entry in the same commit as the tool that needs it, with a reason.
 */
export const CAPABILITY_DOMAINS: Readonly<Record<AgentCapabilityId, readonly AiToolDomain[]>> = {
  alerts_monitoring: ['monitoring', 'integrations', 'devices', 'patching'], // notification channels; fleet hygiene findings; manage_maintenance_windows domain is patching (#6341)
  services_startup: ['devices'],
  files_disk: ['devices'],
  scripts_commands: ['scripts', 'devices'],
  author_scripts: ['scripts'],
  tickets: ['tickets'],
  patching_software: ['patching', 'security'], // compliance policies and enforcement status
  security_response: ['security', 'integrations', 'monitoring'], // S1/Huntress; incident tools
  backup_recovery: ['backup', 'integrations'], // M365/Google cloud-to-cloud backup and restore
  config_policies: ['security', 'patching', 'backup', 'network'], // policy prerequisites; DNS security policies
  network: ['network'],
  remote_access: ['devices'],
  endpoint_agent: ['admin', 'devices'],
  automations_reports: ['scripts', 'admin', 'monitoring', 'core', 'devices', 'security'], // core context/docs; device inventory/performance; audit/change logs
  business: ['billing', 'accounts', 'tickets'],
  tenancy: ['accounts', 'admin', 'core', 'integrations', 'ai'], // list_organizations is core; webhooks/PSA/M365; AI-agent governance
  workspace: ['ai', 'admin'], // dataset exports feed workspace analysis
};

/**
 * Every registered headless tool → capability. The contract test fails on a
 * registered tool missing here, an entry naming an unregistered tool, or an
 * entry naming an unknown capability — so adding a tool means adding a line
 * here. Read-only tools are mapped too (the picker lists them under "always
 * on"); a read-only tool takes its mutating siblings' capability (e.g.
 * `query_backups` -> backup_recovery, alongside `trigger_backup`). Assigned
 * against `[...aiTools.keys()].sort()` (184 registered tools as of this
 * writing) per spec §4.1's table; ambiguous ones resolved by reading the
 * tool's own description/handler rather than guessing from the name alone.
 */
export const TOOL_CAPABILITY: Readonly<Record<string, AgentCapabilityId>> = {
  // ---- alerts_monitoring ----
  list_remediation_suggestions: 'alerts_monitoring',
  find_proven_fixes: 'alerts_monitoring',
  list_incidents: 'alerts_monitoring',
  manage_alerts: 'alerts_monitoring',
  manage_delivery: 'alerts_monitoring',
  manage_alert_rules: 'alerts_monitoring',
  manage_monitors: 'alerts_monitoring',
  // #5289 — monitor DEFINITIONS (the authored condition+response object), not
  // the network monitors `manage_monitors` above covers.
  list_monitors: 'alerts_monitoring',
  get_monitor: 'alerts_monitoring',
  // #5290 (W03): per-device breach activity/escalation for a monitor
  // definition, same capability as the other monitor-definition tools above.
  get_monitor_activity: 'alerts_monitoring',
  reset_monitor_escalation: 'alerts_monitoring',
  manage_monitor_definitions: 'alerts_monitoring',
  manage_service_monitors: 'alerts_monitoring',
  manage_notification_channels: 'alerts_monitoring',
  manage_maintenance_windows: 'alerts_monitoring', // scheduled alert suppression, not a config policy
  query_monitors: 'alerts_monitoring',
  get_service_monitoring_status: 'alerts_monitoring',
  get_fleet_findings: 'alerts_monitoring',
  search_logs: 'alerts_monitoring', // agent event-log search/correlation, diagnostic monitoring
  get_log_trends: 'alerts_monitoring',
  detect_log_correlations: 'alerts_monitoring',

  // ---- services_startup ----
  manage_services: 'services_startup',
  manage_startup_items: 'services_startup',

  // ---- files_disk ----
  // Administrator-approved read-only diagnostic access. AGENT_HUMAN_ONLY_TOOLS:
  // an AI operator agent can never hold a grant; mapped for completeness.
  request_diagnostic_access: 'files_disk',
  list_diagnostic_access_grants: 'files_disk',
  revoke_diagnostic_access: 'files_disk',
  diagnostic_list_directory: 'files_disk',
  diagnostic_read_file: 'files_disk',
  file_operations: 'files_disk',
  disk_cleanup: 'files_disk',
  analyze_disk_usage: 'files_disk',
  // Deliberately NOT added to any AGENT_KIND_PRESETS default (spec §9.3 item
  // 7): an operator turns this on per agent, on purpose. `triage` and
  // `helpdesk` ship with `disk_cleanup:execute` because a previewed,
  // path-pinned file delete is rule-equivalent; a native cleaner is not.
  system_cleanup: 'files_disk',

  // ---- author_scripts ----
  propose_script: 'author_scripts',
  get_script_proposal: 'author_scripts',
  // ---- scripts_commands ----
  run_script: 'scripts_commands',
  execute_command: 'scripts_commands',
  execute_playbook: 'scripts_commands',
  cancel_script_execution: 'scripts_commands',
  manage_processes: 'scripts_commands',
  manage_scheduled_tasks: 'scripts_commands',
  registry_operations: 'scripts_commands',
  list_scripts: 'scripts_commands',
  get_script_details: 'scripts_commands',
  list_script_templates: 'scripts_commands',
  get_script_execution_history: 'scripts_commands',
  get_script_execution: 'scripts_commands',
  search_script_library: 'scripts_commands',
  list_playbooks: 'scripts_commands',
  get_playbook_history: 'scripts_commands',

  // ---- tickets ----
  manage_tickets: 'tickets',
  send_endpoint_message: 'tickets',
  manage_ticket_checklist: 'tickets',
  // Full-control W06 (#6776): PSA configuration + ticket ops. Reachable in the catalog; the
  // classes (aiGuardrails) make every write a proposal, and each handler refuses an ai_agent
  // principal for the write actions (users-FK actors; an agent must not reconfigure its queue).
  manage_ticket_config: 'tickets',
  manage_ticket_checklist_templates: 'tickets',
  manage_ticket_inbox: 'tickets',
  manage_ticket_attachments: 'tickets',
  manage_ticket_forms: 'tickets',
  manage_ticket_response_templates: 'tickets',
  manage_time_suggestions: 'tickets',
  // Full-control W07 (#6777): alert correlation + signal triage. The reads are agent-reachable;
  // manage_alert_correlations is AGENT_HUMAN_ONLY_TOOLS (group writes span devices, QW3): it keeps a
  // capability row (the catalog maps every registered tool) but is never offered. Anomaly dismiss/resolve
  // and the reliability label are proposals released as the approver (USER_OWNED_RELEASE_ACTIONS).
  get_alert_correlations: 'alerts_monitoring',
  manage_alert_correlations: 'alerts_monitoring',
  manage_device_anomalies: 'alerts_monitoring',
  reliability_feedback: 'automations_reports',
  // Full-control W08 (#6778): network topology. All six are AGENT_HUMAN_ONLY_TOOLS (W08-D1): they keep a
  // capability row (the catalog maps every registered tool) but are never offered to an agent.
  get_topology_graph: 'network',
  run_topology_diagnostic: 'network',
  manage_topology_manual: 'network',
  manage_topology_monitoring: 'network',
  manage_topology_templates: 'network',
  apply_topology_template: 'network',
  // Full-control W09 (#6779): SNMP + network monitoring. Known guests and both UniFi tools are AGENT_HUMAN_ONLY
  // (partner-wide); they keep a capability row but are never offered to an agent.
  manage_snmp_templates: 'network',
  get_snmp_metrics: 'network',
  probe_network_asset: 'network',
  manage_known_guests: 'network',
  get_unifi_status: 'network',
  trigger_unifi_sync: 'network',
  // Full-control W10 (#6780): AI-agent reads sit with the other AI-run reads (list_ai_agent_runs). The operator-task reads are
  // AGENT_DENIED_READ_TOOLS: they keep a capability row but are never offered to an agent.
  get_device_ai_activity: 'tenancy',
  list_operator_tasks: 'tenancy',
  get_operator_task: 'tenancy',
  list_ai_agent_schedules: 'tenancy',
  list_fleet_designs: 'tenancy',
  get_fleet_design: 'tenancy',
  list_time_entries: 'tickets',
  get_running_timer: 'tickets',
  get_timesheet: 'tickets',
  get_ticket_approval_status: 'tickets',


  // ---- patching_software ----
  manage_patches: 'patching_software',
  manage_deployments: 'patching_software',
  manage_update_rings: 'patching_software',
  manage_software_policies: 'patching_software',
  manage_software_policy: 'patching_software',
  remediate_software_violation: 'patching_software',
  remediate_vulnerability: 'patching_software',
  get_vulnerability_report: 'patching_software',
  get_device_vulnerabilities: 'patching_software',
  get_software_compliance: 'patching_software',
  query_compliance_policies: 'patching_software',
  get_compliance_status: 'patching_software',

  // ---- security_response (tone: high) ----
  security_scan: 'security_response',
  // #6268: mapped because every registered tool must be; unreachable for
  // agents through AGENT_HUMAN_ONLY_TOOLS (Gate B 10).
  ioc_hunt: 'security_response',
  s1_isolate_device: 'security_response',
  s1_threat_action: 'security_response',
  get_s1_status: 'security_response',
  get_s1_threats: 'security_response',
  get_edr_status: 'security_response',
  list_edr_detections: 'security_response',
  edr_endpoint_action: 'security_response',
  sync_edr_data: 'security_response',
  execute_containment: 'security_response',
  // W13 (#10101): mapped because every registered tool must be; unreachable for
  // agents through AGENT_HUMAN_ONLY_TOOLS (a release is a four-eyes human decision).
  release_containment: 'security_response',
  apply_cis_remediation: 'security_response',
  get_cis_compliance: 'security_response',
  get_cis_device_report: 'security_response',
  remediate_sensitive_data: 'security_response',
  get_security_posture: 'security_response',
  get_trust_page_status: 'security_response', // read-only public trust page status (trust center W2)
  // Tool Catalog W03 (#5218). draft_flow is agent human-only (unreachable),
  // mapped anyway because every registered tool carries a capability.
  draft_flow: 'automations_reports',
  validate_flow: 'automations_reports',
  get_flow: 'automations_reports',
  list_flows: 'automations_reports',
  run_flow: 'automations_reports',
  list_flow_runs: 'automations_reports',
  get_flow_run: 'automations_reports',
  cancel_flow_run: 'automations_reports',
  list_business_calendars: 'tickets', // #8973 W4: read-only
  list_ticket_routing_rules: 'tickets', // #8883 W5: read-only
  test_ticket_routing_rule: 'tickets', // #8883 W5: dry run, writes nothing
  manage_ticket_routing_rules: 'tickets', // #8883 W5: Tier 3 writes
  get_sensitive_data_overview: 'security_response',
  get_huntress_status: 'security_response',
  get_huntress_incidents: 'security_response',
  get_huntress_agents: 'security_response',
  sync_huntress_data: 'security_response',
  create_incident: 'security_response',
  collect_evidence: 'security_response',
  get_incident_timeline: 'security_response',
  generate_incident_report: 'security_response',
  request_elevation: 'security_response', // PAM
  revoke_elevation: 'security_response',
  get_elevation_history: 'security_response',
  // Full-control W11 (#6781): security posture reads and actions sit with security_response; policy authoring
  // (security policies, compliance-policy deactivate, audit baselines) with config_policies. manage_access_reviews
  // and manage_pam_rules are AGENT_HUMAN_ONLY_TOOLS: they keep a capability row but are never offered to an agent.
  get_security_compliance: 'security_response',
  manage_security_recommendations: 'security_response',
  manage_recovery_keys: 'security_response',
  manage_pam_rules: 'security_response',
  manage_access_reviews: 'security_response',
  manage_security_policies: 'config_policies',
  manage_compliance_policies: 'config_policies',
  manage_audit_baselines: 'config_policies',
  // Full-control W12 (#6782): software reads and installs sit with patching_software beside the patch and
  // software-policy tools; fleet findings beside get_fleet_findings, custom fields beside query_custom_fields.
  // bootstrap_homebrew is AGENT_HUMAN_ONLY_TOOLS (kept here so the capability map stays total).
  manage_software_catalog: 'patching_software',
  search_packages: 'patching_software',
  manage_software_deployments: 'patching_software',
  get_device_software: 'patching_software',
  manage_device_software: 'patching_software',
  manage_software_inventory: 'patching_software',
  bootstrap_homebrew: 'patching_software',
  manage_fleet_findings: 'alerts_monitoring',
  manage_custom_fields: 'automations_reports',
  // Full-control W13 (#6783): device inventory reads and records sit beside get_device_details
  // (automations_reports).
  get_device_events: 'automations_reports',
  get_device_health: 'automations_reports',
  get_process_samples: 'automations_reports',
  get_management_posture: 'automations_reports',
  manage_device_function: 'automations_reports',
  manage_device_links: 'automations_reports',
  manage_manual_assets: 'automations_reports',
  manage_device_warranty: 'automations_reports',
  // W13 PR B (#6783): the live event-log read beside manage_processes; tenant variables beside the script tools;
  // support sessions beside the remote-access tools.
  browse_device_event_log: 'scripts_commands',
  manage_tenant_variables: 'scripts_commands',
  manage_support_sessions: 'remote_access',
  // W14 (#6784): billing lifecycle tools beside the contract / invoice tools.
  manage_billing_profiles: 'business',
  manage_billing_settings: 'business',
  manage_contract_templates: 'business',
  manage_contract_documents: 'business',
  get_device_billing: 'business',
  // W14 PR B (#6784): accounting sync beside the invoice tools (partner-only handler; every write agent-human-only).
  manage_accounting_sync: 'business',
  // W15 PR A (#6785): reads reachable, writes require explicit grants; handler scope gates still apply.
  get_pax8_status: 'business',
  search_pax8_products: 'business',
  manage_pax8_subscriptions: 'business',
  manage_pax8_orders: 'business',
  get_user_risk_scores: 'security_response',
  get_user_risk_detail: 'security_response',
  assign_security_training: 'security_response',

  // ---- backup_recovery (tone: high) ----
  trigger_backup: 'backup_recovery',
  restore_snapshot: 'backup_recovery',
  query_backups: 'backup_recovery',
  get_backup_status: 'backup_recovery',
  browse_snapshots: 'backup_recovery',
  restore_as_vm: 'backup_recovery',
  instant_boot_vm: 'backup_recovery',
  get_vm_restore_estimate: 'backup_recovery',
  trigger_hyperv_backup: 'backup_recovery',
  restore_hyperv_vm: 'backup_recovery',
  query_hyperv_vms: 'backup_recovery',
  get_hyperv_vm_details: 'backup_recovery',
  manage_hyperv_vm: 'backup_recovery',
  manage_hyperv_checkpoints: 'backup_recovery',
  trigger_mssql_backup: 'backup_recovery',
  restore_mssql_database: 'backup_recovery',
  query_mssql_instances: 'backup_recovery',
  get_mssql_backup_status: 'backup_recovery',
  verify_mssql_backup: 'backup_recovery',
  execute_dr_plan: 'backup_recovery',
  manage_dr_plan: 'backup_recovery',
  query_dr_plans: 'backup_recovery',
  get_dr_plan_details: 'backup_recovery',
  get_dr_execution_status: 'backup_recovery',
  query_vaults: 'backup_recovery',
  get_vault_status: 'backup_recovery',
  trigger_vault_sync: 'backup_recovery',
  configure_vault: 'backup_recovery',
  query_backup_sla: 'backup_recovery',
  get_sla_breaches: 'backup_recovery',
  get_sla_compliance_report: 'backup_recovery',
  configure_backup_sla: 'backup_recovery',
  manage_backup_profiles: 'backup_recovery',
  manage_backup_configs: 'backup_recovery',
  query_c2c_connections: 'backup_recovery', // cloud-to-cloud (M365/Google) backup
  query_c2c_jobs: 'backup_recovery',
  search_c2c_items: 'backup_recovery',
  trigger_c2c_sync: 'backup_recovery',
  restore_c2c_items: 'backup_recovery',
  // W17 (#6788). manage_c2c_configs is mapped too, but AGENT_HUMAN_ONLY_TOOLS keeps it out of the catalog.
  manage_backup_verification: 'backup_recovery',
  get_vss_status: 'backup_recovery',
  list_bmr_recoveries: 'backup_recovery',
  get_backup_health: 'backup_recovery',
  manage_c2c_configs: 'backup_recovery',

  // ---- config_policies ----
  apply_configuration_policy: 'config_policies',
  remove_configuration_policy_assignment: 'config_policies',
  manage_configuration_policy: 'config_policies',
  manage_policy_feature_link: 'config_policies',
  list_configuration_policies: 'config_policies',
  get_effective_configuration: 'config_policies',
  preview_configuration_change: 'config_policies',
  get_configuration_policy: 'config_policies',
  configuration_policy_compliance: 'config_policies',
  manage_dns_policy: 'config_policies',
  get_dns_security: 'config_policies',
  manage_browser_policy: 'config_policies',
  get_browser_security: 'config_policies',
  manage_peripheral_policy: 'config_policies',
  manage_peripheral_policies: 'config_policies',
  get_peripheral_activity: 'config_policies',

  // ---- network ----
  network_discovery: 'network',
  acknowledge_network_device: 'network',
  configure_network_baseline: 'network',
  get_network_changes: 'network',
  get_ip_history: 'network',
  list_network_assets: 'network',
  get_network_asset: 'network',
  get_network_asset_reachability: 'network',
  get_interface_history: 'network',
  get_link_health: 'network',
  get_topology_impact: 'network',
  get_recent_network_changes: 'network',
  get_topology_monitoring_status: 'network',
  get_topology: 'network',
  get_link_evidence: 'network',
  get_diagnostic_run: 'network',
  diagnose_connectivity: 'network',

  // ---- remote_access ----
  take_screenshot: 'remote_access',
  analyze_screen: 'remote_access',
  computer_control: 'remote_access',
  create_remote_session: 'remote_access',
  list_remote_sessions: 'remote_access',

  // ---- endpoint_agent ----
  trigger_agent_upgrade: 'endpoint_agent',
  trigger_agent_restart: 'endpoint_agent',
  set_agent_log_level: 'endpoint_agent',
  capture_agent_pprof: 'endpoint_agent',
  search_agent_logs: 'endpoint_agent',
  query_agent_versions: 'endpoint_agent',

  // ---- automations_reports ----
  manage_automations: 'automations_reports',
  generate_report: 'automations_reports',
  manage_groups: 'automations_reports',
  manage_tags: 'automations_reports',
  manage_saved_filters: 'automations_reports',
  query_custom_fields: 'automations_reports',
  query_devices: 'automations_reports',
  get_device_details: 'automations_reports',
  get_device_hardware_health: 'automations_reports',
  get_device_time_status: 'automations_reports',
  list_device_restore_point_attempts: 'automations_reports',
  query_device_workloads: 'automations_reports',
  list_time_sync_issues: 'automations_reports',
  get_device_context: 'automations_reports',
  set_device_context: 'automations_reports',
  resolve_device_context: 'automations_reports',
  query_analytics: 'automations_reports',
  get_executive_summary: 'automations_reports',
  query_audit_log: 'automations_reports',
  // Full-control W18 PR A (#6789): the only agent-reachable W18 read (one org's retention policy), beside query_audit_log.
  get_audit_retention: 'automations_reports',
  query_change_log: 'automations_reports',
  search_documentation: 'automations_reports',
  get_invite_funnel: 'automations_reports', // deployment/enrollment funnel report
  get_fleet_device_stats: 'automations_reports', // exact fleet device counts by status
  get_fleet_health: 'automations_reports', // device reliability scoring/reporting
  analyze_metrics: 'automations_reports',
  analyze_fleet_metrics: 'automations_reports',
  get_active_users: 'automations_reports',
  get_user_experience_metrics: 'automations_reports',
  analyze_boot_performance: 'automations_reports',

  // ---- business ----
  manage_quotes: 'business',
  list_quotes: 'business',
  get_quote: 'business',
  manage_invoices: 'business',
  list_invoices: 'business',
  get_invoice: 'business',
  manage_contracts: 'business',
  list_contracts: 'business',
  manage_org_documents: 'business',
  list_org_documents: 'business',
  get_contract: 'business',
  // Service deliverables W02 (#5573): the recurring service obligations a
  // contract promises, and the org key dates beside them — same commercial
  // capability as the contracts they hang off.
  list_deliverables: 'business',
  // Deliverable template sets W05 (#5573): the reusable service tier behind
  // those deliverables - same commercial capability.
  list_deliverable_templates: 'business',
  manage_deliverables: 'business',
  manage_key_dates: 'business',
  manage_billing_catalog: 'business',
  search_catalog: 'business',
  lookup_distributor_product: 'business',
  get_catalog_item: 'business',

  // ---- tenancy (tone: high) ----
  manage_organizations: 'tenancy',
  list_ai_agents: 'tenancy',
  list_ai_agent_runs: 'tenancy',
  get_ai_agent_run: 'tenancy',
  list_sites: 'tenancy',
  get_site: 'tenancy',
  list_org_contacts: 'tenancy',
  list_organizations: 'tenancy',
  get_partner_settings_inheritance: 'tenancy', // #9763 read: which orgs override a partner setting
  // Full-control W18 PR A (#6789): mapped for the picker's completeness only. All six are AGENT_DENIED_READ_TOOLS,
  // so the catalog never offers them (pinned in the unreachable-set snapshot).
  get_org_summary: 'tenancy',
  get_account_readiness: 'tenancy',
  list_portal_users: 'tenancy',
  list_users: 'tenancy',
  get_user: 'tenancy',
  list_roles: 'tenancy',
  // Full-control W18 PR B (#6789): mapped for completeness; AGENT_HUMAN_ONLY_TOOLS keeps both out of the catalog.
  manage_org_portal_settings: 'tenancy',
  manage_report_recipients: 'automations_reports',
  // Full-control W16 PR A (#6786): mapped for completeness; AGENT_HUMAN_ONLY_TOOLS keeps both out of the catalog.
  run_patch_plan: 'tenancy',
  create_operator_task: 'tenancy',
  // Full-control W16 PR B (#6786): mapped for completeness; AGENT_HUMAN_ONLY_TOOLS keeps both out of the catalog.
  manage_ai_agent_schedules: 'tenancy',
  manage_fleet_designs: 'tenancy',
  delete_tenant: 'tenancy',
  test_webhook: 'tenancy',
  query_webhooks: 'tenancy',
  query_psa_status: 'tenancy',
  manage_ai_agents: 'tenancy', // AGENT_HUMAN_ONLY_TOOLS; mapped for completeness, never reachable
  operator_plan: 'tenancy', // AGENT_HUMAN_ONLY_TOOLS (plan approval carrier); mapped for completeness, never reachable
  // Wisp W03 memory (domain 'ai'). confirm/retract are HUMAN_ONLY_TOOLS
  // (never tiered, so never agent-reachable); mapped for completeness.
  recall: 'tenancy',
  remember: 'tenancy',
  confirm_memory: 'tenancy',
  retract_memory: 'tenancy',
  // Wisp W05a concerns/watches (domain 'ai'), as W03 chose for memory.
  list_concerns: 'tenancy',
  raise_concern: 'tenancy',
  snooze_concern: 'tenancy',
  resolve_concern: 'tenancy',
  create_watch: 'tenancy',
  // Wisp W08 thread links (domain 'ai'), as W03/W05a chose.
  link_entity: 'tenancy',
  list_links: 'tenancy',
  // Wisp check-in timers (domain 'ai', #10991 W03), as W03/W05a/W08 chose.
  schedule_check_in: 'tenancy',
  list_check_ins: 'tenancy',
  cancel_check_in: 'tenancy',
  // Wisp W07 specialists (domain 'ai'), as W03/W05a chose. launch_specialist
  // is AGENT_HUMAN_ONLY_TOOLS and wisp_specialist_request is HUMAN_ONLY_TOOLS
  // (raised only by the coordinator); mapped for completeness.
  launch_specialist: 'tenancy',
  wisp_specialist_request: 'tenancy',
  // AI-run helpdesk loop W06: HUMAN_ONLY_TOOLS reply carrier, minted only by
  // createTicketReplyIntent; mapped for completeness.
  ticket_ai_reply: 'tickets',
  // M365 typed Graph read-query tools (aiToolsM365.ts's registerM365Tools) —
  // headless-registered and in TOOL_TIERS, distinct from the session-only
  // helpdesk M365 tools in `m365ToolTiers`. RBAC resource is `organizations`
  // (aiGuardrails.ts TOOL_PERMISSIONS), same as list_organizations/manage_organizations.
  m365_query_users: 'tenancy',
  m365_query_signins: 'tenancy',
  m365_query_intune_devices: 'tenancy',
  m365_query_groups: 'tenancy',
  m365_query_org: 'tenancy',
  m365_query_sites: 'tenancy',

  // ---- workspace ----
  export_dataset: 'workspace',
  // A-W05 (D13a): reads a stored tool-result artifact back.
  read_artifact: 'workspace',
  // ---- workspace (execution plane W04) ----
  workspace_stage: 'workspace',
  workspace_run: 'workspace',
  workspace_collect: 'workspace',
  workspace_cancel: 'workspace',
};

export const AGENT_KIND_PRESETS: Readonly<Record<AiAgentKind, readonly string[]>> = {
  triage: [
    'manage_alerts:acknowledge',
    'manage_alerts:resolve',
    'manage_services:restart',
    'manage_startup_items:disable',
    'disk_cleanup:execute',
    'run_script',
  ],
  // AI patch agent (W01): `manage_deployments:start` dropped — it is the
  // software-rollout engine, not patch jobs. This is the create-time default
  // for the DEVICE lane only; existing agents keep their stored allowlists,
  // and a `patch`-profile run ignores this entirely (patchToolAllowlist is a
  // floor, not an intersection).
  patch: [
    'manage_patches:approve',
    'manage_patches:install',
    'manage_services:restart',
  ],
  helpdesk: ['manage_services:restart', 'disk_cleanup:execute', 'run_script'],
  // Fleet Designer (W01): reads by the guardrail rule (`designToolAllowlist`
  // is a FLOOR, not an intersection with this preset), one outcome tool —
  // never a mutating operation. A designer agent's toolAllowlist form still
  // exists (shared UI component) but a design run never consults it.
  designer: [],
  // AI Suggested Fixes W2 — research is system-provisioned and read-only: zero actions.
  research: [],
  // Wisp delegation W1 (#11084) — never user-created; the provisioner stores
  // its allowlist (troubleshootProvisioning.ts), so there is no create preset.
  troubleshoot: [],
};

function isSessionOnly(name: string): boolean {
  return name in m365ToolTiers || name in googleToolTiers;
}

/**
 * The runtime deny set `checkAgentGuardrails` enforces unconditionally,
 * regardless of policy — a blocked tool (tier 4), a secret-bearing tool, an
 * `AGENT_HUMAN_ONLY_TOOLS` entry and an `AGENT_DENIED_READ_TOOLS` entry
 * (W01-D5, quorum amendment WQ4, #6755) — is never reachable, so the catalog
 * must exclude all four here rather than let a reachable-but-always-denied
 * tool appear in the picker. `isNeverAgentTool` (aiGuardrails.ts) is the one
 * shared predicate for that check; this function and `checkAgentGuardrails`
 * used to hand-duplicate it.
 */
export function listAgentReachableTools(): string[] {
  return [...aiTools.keys()]
    .filter((name) =>
      name in TOOL_TIERS
      && !isSessionOnly(name)
      && !isNeverAgentTool(name)
      && !isToolMaturityHidden(name))
    .sort();
}

/**
 * Every registered tool NOT in `listAgentReachableTools()` — not just the
 * ones absent from `TOOL_TIERS`, but also whichever of the same runtime-deny
 * filters `isNeverAgentTool` covers (`AGENT_HUMAN_ONLY_TOOLS`,
 * `AGENT_DENIED_READ_TOOLS`, `BLOCKED_TOOLS`, secret-bearing) trip on a tool
 * that otherwise HAS a tier. Lets the picker (Task 7, #5049) tell a stale
 * allowlist entry naming a real-but-unreachable tool (`unreachable_tool`)
 * apart from one that never existed (`unknown_tool`).
 */
export function listUnreachableRegisteredTools(): string[] {
  const reachable = new Set(listAgentReachableTools());
  // A hidden feature's tool is neither reachable nor reported as existing: it reads as
  // `unknown_tool`, like an unregistered name (feature maturity registry, no existence oracle).
  return [...aiTools.keys()].filter((name) => !reachable.has(name) && !isToolMaturityHidden(name)).sort();
}

/**
 * Frozen colon-keyed act-manifest surface, derived from `ACT_MANIFEST` once:
 * `'manage_services.restart'` -> `'manage_services:restart'`; a dotless key
 * (`'run_script'`, `'execute_playbook'`) stays bare. The virtual
 * `remediation_suggestion` entry is excluded — it has no real `toolName` an
 * agent call can ever carry (see actManifest.ts's docstring on that entry).
 */
const ACT_ELIGIBLE_OPERATION_KEYS: ReadonlySet<string> = new Set(
  ACT_MANIFEST
    .filter((op) => op.key !== 'remediation_suggestion')
    .map((op) => {
      const dot = op.key.indexOf('.');
      return dot === -1 ? op.key : `${op.key.slice(0, dot)}:${op.key.slice(dot + 1)}`;
    }),
);

function resolveOperation(toolName: string, action: string | null): AgentToolOperationDto {
  const key = TOOL_ACTION_INPUT_KEYS[toolName] ?? 'action';
  const input: Record<string, unknown> = action === null ? {} : { [key]: action };
  const check = checkGuardrails(toolName, input);
  // Every tool this is called for is a member of `aiTools` and `TOOL_TIERS`
  // by construction (listAgentReachableTools), so tier 4 ("blocked"/"unknown
  // tool") is a reachability-filter bug, not a value to paper over — throw
  // rather than clamp it into a false tier 3.
  if (check.tier === 4) {
    throw new Error(`agentToolCatalog: ${toolName} resolves to tier 4 but passed the reachability filter`);
  }
  const readOnly = isReadOnlyResolution(toolName, check);
  const opKey = action === null ? toolName : `${toolName}:${action}`;
  return {
    key: opKey,
    action,
    tier: check.tier,
    readOnly,
    policyDecidable: isPolicyDecidableKey(opKey),
    // Membership in the frozen manifest surface, not a synthetic-input probe
    // of `matches()` — `run_script`/`execute_playbook` match on scriptId /
    // playbookId+deviceId, which this operation's synthetic `{ action }`
    // input never carries, so probing `resolveActOperation` here always came
    // back null for them.
    actEligible: ACT_ELIGIBLE_OPERATION_KEYS.has(opKey) && !readOnly,
    // The outcome rule (packages/shared agentOutcome.ts) downgrades this to an
    // approval request while the row has no authorized script — the same
    // gate hasActEligibleSurface / remediationActResolver apply at runtime.
    actRequiresAuthorizedScripts: SCRIPT_GATED_ACT_TOOLS.has(toolName),
  };
}

/**
 * A tool's agent capability. W5 PR C (#5220): a flow tool (`flow__<slug>`) is
 * a per-org dynamic name — no per-name `TOOL_CAPABILITY` entry — and maps to
 * `automations_reports` by prefix. The static catalog never lists flows; this
 * is the server-side rule the web agent picker mirrors when it adds the
 * org's enabled manual flows (W5 PR D, plan Task D4).
 */
export function agentToolCapability(name: string): AgentCapabilityId | undefined {
  if (isFlowToolName(name)) return 'automations_reports';
  return TOOL_CAPABILITY[name];
}

/**
 * A kind preset without the entries of maturity-hidden tools (`<tool>:<op>` or a bare `<tool>`):
 * a hidden feature's tool is not offered anywhere in the served catalog (no existence oracle).
 */
function visiblePreset(preset: readonly string[]): string[] {
  return preset.filter((entry) => {
    const colon = entry.indexOf(':');
    return !isToolMaturityHidden(colon === -1 ? entry : entry.slice(0, colon));
  });
}

/**
 * Memoized per `toolMaturityGateKey()` (the preview list + test index generation), like
 * `toolSurfaceGateKey` in aiAgentSdkTools.ts, so it never outlives a BREEZE_PREVIEW_FEATURES change.
 */
let memo: { gateKey: string; dto: AgentToolCatalogDto } | null = null;

export function buildAgentToolCatalog(): AgentToolCatalogDto {
  const gateKey = toolMaturityGateKey();
  if (memo?.gateKey === gateKey) return memo.dto;
  const tools: AgentToolCatalogToolDto[] = listAgentReachableTools().map((name) => {
    const actions = toolActionEnum(name);
    // W02-D2 (#6756): a human-only ACTION is never offered as a picker
    // operation, so it can never be written to an agent's allowlist.
    const operations = actions
      ? actions.sort().filter((a) => !AGENT_HUMAN_ONLY_ACTIONS.has(`${name}:${a}`)).map((a) => resolveOperation(name, a))
      : [resolveOperation(name, null)];
    const baseTier = aiTools.get(name)!.tier;
    // Same reachability invariant as resolveOperation's tier check above —
    // throw rather than silently clamp a tier-4 tool into a false tier 3.
    if (baseTier === 4) {
      throw new Error(`agentToolCatalog: ${name} has base tier 4 but passed the reachability filter`);
    }
    return {
      name,
      // Non-null: the contract test's completeness check guarantees every
      // name in listAgentReachableTools() (a subset of aiTools.keys()) has a
      // TOOL_CAPABILITY entry; noUncheckedIndexedAccess can't see that.
      capability: TOOL_CAPABILITY[name]!,
      tier: baseTier,
      readOnly: operations.every((op) => op.readOnly),
      operations,
    };
  });
  const dto: AgentToolCatalogDto = {
    capabilities: AGENT_CAPABILITIES.map((c) => ({ ...c })),
    tools,
    presets: {
      triage: visiblePreset(AGENT_KIND_PRESETS.triage),
      patch: visiblePreset(AGENT_KIND_PRESETS.patch),
      helpdesk: visiblePreset(AGENT_KIND_PRESETS.helpdesk),
      designer: visiblePreset(AGENT_KIND_PRESETS.designer),
      research: visiblePreset(AGENT_KIND_PRESETS.research),
      troubleshoot: visiblePreset(AGENT_KIND_PRESETS.troubleshoot),
    },
    unreachableTools: listUnreachableRegisteredTools(),
  };
  memo = { gateKey, dto };
  return dto;
}

/** Test seam: registries are static per process, but the test file order is not. */
export function resetAgentToolCatalogMemo(): void {
  memo = null;
}
