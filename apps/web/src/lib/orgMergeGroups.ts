/**
 * The merge preview counts records per database table. A person reads kinds of
 * records, so the tables are added up by what they hold (rule 4). A table no
 * line below knows counts as "other": the total stays complete and no table
 * name reaches the page.
 */
export const MERGE_GROUPS = [
  'devices',
  'sites',
  'people',
  'tickets',
  'billing',
  'documents',
  'monitoring',
  'network',
  'software',
  'automation',
  'backups',
  'security',
  'integrations',
  'ai',
  'audit',
  'other',
] as const;
export type MergeGroup = (typeof MERGE_GROUPS)[number];

/** First match wins, so a narrower name stands before the wider one. */
const RULES: ReadonlyArray<readonly [MergeGroup, RegExp]> = [
  ['integrations', /^(m365_|delegant_m365_|google_workspace_|psa_|accounting_|pax8_|dns_filter_|huntress_|s1_|edr_|unifi_|webhook|organization_external_links|partner_api_|partner_export_)/],
  ['security', /^(security_|audit_baseline|audit_policy_|cis_|dns_|sensitive_data_|browser_|peripheral_|yara_|incident|user_risk_|device_vulnerabilities|recovery_key_|device_recovery_keys)/],
  ['audit', /^(audit_|action_intents|elevation_audit)/],
  ['ai', /^(ai_|wisp_|client_ai_|llm_|brain_|fix_|ml_feedback|tool_source|remediation_suggestions)/],
  ['tickets', /^(ticket|time_entries|org_ticket_settings|sla_|service_(deliverable|catalog)|deliverable_|assist_requests|support_sessions|business_calendar)/],
  ['billing', /^(invoice|quote|contract|billing_|autopay_|org_(autopay|billing|payment)|catalog|agreement_|legacy_labour)/],
  ['people', /^(contact|users$|user_|roles$|organization_users|portal_|access_review|api_keys|oauth_|sso_|service_principals|enrollment_keys|elevation_|pam_|caller_verif|customer_email)/],
  ['backups', /^(backup_|c2c_|restore_jobs|recovery_|bare_metal_|dr_|local_vaults|vault_|storage_encryption|hyperv_|sql_instances)/],
  ['software', /^(software_|patch_|deployment|device_(patches|oem_update|broken_installs))/],
  ['network', /^(network_|topology_|discover|snmp_|learned_network|circuit|tunnel_)/],
  ['monitoring', /^(alert|monitor_|metric_|maintenance_windows|escalation_|notification_|log_|time_series|capacity_|connection_health|service_process_|hardware_alert)/],
  ['automation', /^(script|automation|flow|playbook_|config_policy_|configuration_policies|fleet_|onedrive_)/],
  ['documents', /^(org_documents|report|executive_summaries|analytics_|trust_page|custom_field|manual_assets|asset_|saved_|organization_key_dates|tenant_variables)/],
  ['sites', /^sites$/],
  ['devices', /^(device|agent_|endpoint_|remote_sessions|group_membership|diagnostic_access|installer_)/],
];

export function mergeGroupOf(table: string): MergeGroup {
  return RULES.find(([, pattern]) => pattern.test(table))?.[0] ?? 'other';
}

export interface MergeGroupCount {
  group: MergeGroup;
  records: number;
  /** Records the merge does not carry over: they collide with one of the surviving organization, or are erased. */
  notKept: number;
}

export function groupMergeTables(
  tables: ReadonlyArray<{ table: string; loserRows: number; wouldDrop: number }>,
): MergeGroupCount[] {
  const sums = new Map<MergeGroup, MergeGroupCount>();
  for (const { table, loserRows, wouldDrop } of tables) {
    const group = mergeGroupOf(table);
    const sum = sums.get(group) ?? { group, records: 0, notKept: 0 };
    sums.set(group, { group, records: sum.records + loserRows, notKept: sum.notKept + wouldDrop });
  }
  return MERGE_GROUPS.flatMap((group) => sums.get(group) ?? []);
}
