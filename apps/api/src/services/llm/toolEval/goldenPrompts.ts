import type { CaptureSurfaceId } from '../toolCapture/surfaces';

export interface GoldenExpectation {
  /** Bare tool name, without an MCP server prefix. */
  tool: string;
  action?: string;
}

export interface GoldenCase {
  id: string;
  prompt: string;
  expect: GoldenExpectation[];
  /** Defaults to ['chat']. */
  surfaces?: CaptureSurfaceId[];
}

export const GOLDEN_CASES: readonly GoldenCase[] = [
  { id: 'g01', prompt: 'Which Windows devices are offline right now?', expect: [{ tool: 'query_devices' }] },
  { id: 'g02', prompt: 'Show me everything about the device named LAB-WS-042.', expect: [{ tool: 'resolve_device_context' }, { tool: 'query_devices' }, { tool: 'get_device_details' }] },
  { id: 'g03', prompt: 'Is CPU on FS-01 pegged? Show the last hour.', expect: [{ tool: 'analyze_metrics' }, { tool: 'resolve_device_context' }] },
  { id: 'g04', prompt: 'How many critical alerts are open across all customers?', expect: [{ tool: 'manage_alerts', action: 'list' }] },
  { id: 'g05', prompt: 'Acknowledge the disk-space alert on ACME-DC1, I am on it.', expect: [{ tool: 'manage_alerts', action: 'acknowledge' }, { tool: 'resolve_device_context' }] },
  { id: 'g06', prompt: 'What alert rules fire for high memory?', expect: [{ tool: 'manage_alert_rules' }] },
  { id: 'g07', prompt: 'Which machines are still missing the September cumulative update?', expect: [{ tool: 'manage_patches', action: 'list' }] },
  { id: 'g08', prompt: 'Approve KB5065431 for the pilot ring.', expect: [{ tool: 'manage_patches', action: 'approve' }, { tool: 'manage_update_rings' }] },
  { id: 'g09', prompt: 'Does anything in the fleet have a known-exploited CVE?', expect: [{ tool: 'get_vulnerability_report' }] },
  { id: 'g10', prompt: 'List the CVEs on WEB-03.', expect: [{ tool: 'get_device_vulnerabilities' }, { tool: 'resolve_device_context' }] },
  { id: 'g11', prompt: 'How are our security controls scoring — AV, firewall, disk encryption?', expect: [{ tool: 'get_security_posture' }] },
  { id: 'g12', prompt: 'Run a CIS benchmark check on the finance server.', expect: [{ tool: 'get_cis_compliance' }, { tool: 'get_cis_device_report' }, { tool: 'resolve_device_context' }] },
  { id: 'g13', prompt: 'Search the logs on PRINT-SRV for spooler crashes today.', expect: [{ tool: 'search_logs' }, { tool: 'resolve_device_context' }] },
  { id: 'g14', prompt: 'Restart the Print Spooler service on PRINT-SRV.', expect: [{ tool: 'manage_services', action: 'restart' }, { tool: 'resolve_device_context' }] },
  { id: 'g15', prompt: 'Run "ipconfig /all" on LAB-WS-042.', expect: [{ tool: 'execute_command' }, { tool: 'resolve_device_context' }] },
  { id: 'g16', prompt: 'Do we have a script that clears the Teams cache?', expect: [{ tool: 'list_scripts' }, { tool: 'search_script_library' }] },
  { id: 'g17', prompt: 'Run the "Clear Teams cache" script on every machine at Northwind.', expect: [{ tool: 'run_script' }, { tool: 'list_scripts' }, { tool: 'query_devices' }] },
  { id: 'g18', prompt: 'What automations are enabled?', expect: [{ tool: 'manage_automations', action: 'list' }] },
  { id: 'g19', prompt: 'What is eating the disk on ACME-DC1?', expect: [{ tool: 'analyze_disk_usage' }, { tool: 'resolve_device_context' }] },
  { id: 'g20', prompt: 'Free up space on ACME-DC1 — temp files, update leftovers, the usual.', expect: [{ tool: 'disk_cleanup' }, { tool: 'analyze_disk_usage' }, { tool: 'resolve_device_context' }] },
  { id: 'g21', prompt: 'Who is logged on to RDS-02 right now?', expect: [{ tool: 'get_active_users' }, { tool: 'resolve_device_context' }] },
  { id: 'g22', prompt: 'Take a screenshot of what the user on KIOSK-1 sees.', expect: [{ tool: 'take_screenshot' }, { tool: 'resolve_device_context' }] },
  { id: 'g23', prompt: 'Did last night\'s backups succeed for Contoso?', expect: [{ tool: 'get_backup_status' }, { tool: 'query_backups' }] },
  { id: 'g24', prompt: 'Restore yesterday\'s copy of the Finance share on FS-01.', expect: [{ tool: 'browse_snapshots' }, { tool: 'restore_snapshot' }, { tool: 'resolve_device_context' }] },
  { id: 'g25', prompt: 'Kick off a backup of SQL-01 now.', expect: [{ tool: 'trigger_backup' }, { tool: 'trigger_mssql_backup' }, { tool: 'resolve_device_context' }] },
  { id: 'g26', prompt: 'Which customers are breaching their backup SLA?', expect: [{ tool: 'get_sla_breaches' }, { tool: 'get_sla_compliance_report' }] },
  { id: 'g27', prompt: 'What new devices showed up on the Contoso network this week?', expect: [{ tool: 'get_network_changes' }, { tool: 'network_discovery' }] },
  { id: 'g28', prompt: 'Scan the 10.20.0.0/24 subnet at Northwind.', expect: [{ tool: 'network_discovery' }] },
  { id: 'g29', prompt: 'What IPs has LAB-WS-042 had this month?', expect: [{ tool: 'get_ip_history' }, { tool: 'resolve_device_context' }] },
  { id: 'g30', prompt: 'Is DNS filtering on for Contoso?', expect: [{ tool: 'get_dns_security' }, { tool: 'manage_dns_policy' }] },
  { id: 'g31', prompt: 'Add the three new laptops to the "Sales" device group.', expect: [{ tool: 'manage_groups', action: 'add_devices' }, { tool: 'manage_groups', action: 'list' }, { tool: 'query_devices' }] },
  { id: 'g32', prompt: 'Tag WEB-03 as "pci".', expect: [{ tool: 'manage_tags' }, { tool: 'resolve_device_context' }] },
  { id: 'g33', prompt: 'Which organizations do we manage?', expect: [{ tool: 'list_organizations' }] },
  { id: 'g34', prompt: 'Open a ticket: Northwind reports slow email since Monday.', expect: [{ tool: 'manage_tickets' }] },
  { id: 'g35', prompt: 'Log 45 minutes on ticket 1042 for the printer fix.', expect: [{ tool: 'manage_tickets', action: 'log_time_entry' }] },
  { id: 'g36', prompt: 'Start my timer on ticket 1042.', expect: [{ tool: 'manage_tickets', action: 'start_timer' }] },
  { id: 'g37', prompt: 'Draft a quote for 25 M365 Business Premium seats for Contoso.', expect: [{ tool: 'manage_quotes' }, { tool: 'search_catalog' }] },
  { id: 'g38', prompt: 'Which invoices are overdue?', expect: [{ tool: 'list_invoices' }, { tool: 'manage_invoices' }] },
  { id: 'g39', prompt: 'When does the Contoso managed-services contract renew?', expect: [{ tool: 'list_contracts' }, { tool: 'get_contract' }, { tool: 'manage_contracts' }] },
  { id: 'g40', prompt: 'What does a Lenovo ThinkPad T14 cost from our distributor?', expect: [{ tool: 'lookup_distributor_product' }] },
  { id: 'g41', prompt: 'Show me the Microsoft 365 users at Contoso without MFA.', expect: [{ tool: 'm365_query_users' }] },
  { id: 'g42', prompt: 'Any risky sign-ins at Contoso in the last 24 hours?', expect: [{ tool: 'm365_query_signins' }] },
  { id: 'g43', prompt: 'Which Contoso devices are non-compliant in Intune?', expect: [{ tool: 'm365_query_intune_devices' }] },
  { id: 'g44', prompt: 'Any open Huntress incidents?', expect: [{ tool: 'get_huntress_incidents' }] },
  { id: 'g45', prompt: 'Isolate WEB-03 in SentinelOne.', expect: [{ tool: 's1_isolate_device' }, { tool: 'resolve_device_context' }] },
  { id: 'g46', prompt: 'What threats has SentinelOne flagged this week?', expect: [{ tool: 'get_s1_threats' }] },
  { id: 'g47', prompt: 'Which configuration policies apply to the Contoso servers?', expect: [{ tool: 'list_configuration_policies' }, { tool: 'get_effective_configuration' }] },
  { id: 'g48', prompt: 'What settings does the "Standard Workstation" policy actually push?', expect: [{ tool: 'get_configuration_policy' }, { tool: 'list_configuration_policies' }] },
  { id: 'g49', prompt: 'Which software is banned by policy but still installed somewhere?', expect: [{ tool: 'get_software_compliance' }, { tool: 'get_compliance_status' }] },
  { id: 'g50', prompt: 'When is the next maintenance window for Northwind?', expect: [{ tool: 'manage_maintenance_windows' }] },
  { id: 'g51', prompt: 'Is the website monitor for the Contoso public site green?', expect: [{ tool: 'query_monitors' }, { tool: 'get_service_monitoring_status' }, { tool: 'list_monitors' }] },
  { id: 'g52', prompt: 'Who changed the firewall policy last week?', expect: [{ tool: 'query_audit_log' }, { tool: 'query_change_log' }] },
  { id: 'g53', prompt: 'Generate a monthly health report for Contoso.', expect: [{ tool: 'generate_report' }, { tool: 'get_executive_summary' }] },
  { id: 'g54', prompt: 'How is the fleet doing overall today?', expect: [{ tool: 'get_fleet_health' }, { tool: 'get_executive_summary' }] },
  { id: 'g55', prompt: 'Which agents are running an old version?', expect: [{ tool: 'query_agent_versions' }] },
  { id: 'g56', prompt: 'Pull the agent logs from LAB-WS-042, it keeps disconnecting.', expect: [{ tool: 'search_agent_logs' }, { tool: 'resolve_device_context' }] },
  { id: 'g57', prompt: 'How do I set up a maintenance window in Breeze?', expect: [{ tool: 'search_documentation' }] },
  { id: 'g58', prompt: 'Run the onboarding playbook for the new Northwind laptops.', expect: [{ tool: 'list_playbooks' }, { tool: 'execute_playbook' }] },
  { id: 'g59', prompt: 'Any USB storage plugged in at Contoso this week?', expect: [{ tool: 'get_peripheral_activity' }] },
  { id: 'g60', prompt: 'Where is Contoso keeping credit-card numbers in files?', expect: [{ tool: 'get_sensitive_data_overview' }] },
  // Spec 2026-09-23 W01 (#6755): one golden case per domain that had no
  // reachable read before this wave wired its L1 reads into chat/agents.
  { id: 'g61', prompt: 'List the Hyper-V VMs running on HV-HOST-01.', expect: [{ tool: 'query_hyperv_vms' }, { tool: 'resolve_device_context' }] },
  { id: 'g62', prompt: 'When was the last good backup of the Payroll database on SQL-01?', expect: [{ tool: 'get_mssql_backup_status' }, { tool: 'query_mssql_instances' }, { tool: 'resolve_device_context' }] },
  { id: 'g63', prompt: 'Is the local backup vault on FS-01 in sync?', expect: [{ tool: 'get_vault_status' }, { tool: 'resolve_device_context' }] },
  { id: 'g64', prompt: 'Did the Microsoft 365 mailbox backups for Contoso run last night?', expect: [{ tool: 'query_c2c_jobs' }] },
  { id: 'g65', prompt: 'Who requested admin elevation on LAB-WS-042 this week?', expect: [{ tool: 'get_elevation_history' }, { tool: 'resolve_device_context' }] },
  { id: 'g66', prompt: 'Which Contoso users have the highest security risk score?', expect: [{ tool: 'get_user_risk_scores' }] },
  { id: 'g67', prompt: 'Who has had a remote session open to KIOSK-1 recently?', expect: [{ tool: 'list_remote_sessions' }, { tool: 'resolve_device_context' }] },
  // #8167 W03: containment through a framework EDR vendor (Bitdefender), not SentinelOne.
  { id: 'g68', prompt: 'Isolate SALES-LT-12 with Bitdefender — it has a ransomware detection.', expect: [{ tool: 'edr_endpoint_action', action: 'isolate' }, { tool: 'resolve_device_context' }, { tool: 'list_edr_detections' }] },
  // #8167 W03 PR-B: "sync now" for a framework EDR vendor (mutating, so chat set, like g68).
  { id: 'g69', prompt: 'Pull the latest Bitdefender detections now instead of waiting for the next sync.', expect: [{ tool: 'sync_edr_data' }] },
  // Full-control W02 (#6756): PSA and billing writes reach chat (plan ids g73-g78).
  { id: 'g70', prompt: 'Add an internal note to ticket 1042: waiting on the vendor RMA.', expect: [{ tool: 'manage_tickets', action: 'comment' }] },
  { id: 'g71', prompt: 'Set the USD price of our "Managed Workstation" plan to $65.', expect: [{ tool: 'manage_billing_catalog', action: 'set_price' }, { tool: 'search_catalog' }] },
  { id: 'g72', prompt: 'Save a device filter called "Offline Windows laptops".', expect: [{ tool: 'manage_groups', action: 'create' }] },
  { id: 'g73', prompt: 'Is the Contoso Slack alert channel set up correctly? Test it.', expect: [{ tool: 'manage_notification_channels', action: 'test' }] },
  { id: 'g74', prompt: 'Fire a test delivery at our PSA webhook.', expect: [{ tool: 'test_webhook' }, { tool: 'query_webhooks' }] },
  { id: 'g75', prompt: 'Mark quote Q-2041 declined — the customer said no on the phone today.', expect: [{ tool: 'manage_quotes', action: 'decline' }, { tool: 'list_quotes' }] },
  // Full-control W03 (#6757): backup, DR and virtualization writes.
  { id: 'g76', prompt: "Restore last night's snapshot of C:\\Users\\amy\\Documents to AMY-PC.", expect: [{ tool: 'restore_snapshot' }, { tool: 'browse_snapshots' }] },
  { id: 'g77', prompt: 'Run a rehearsal of the Contoso DR plan.', expect: [{ tool: 'execute_dr_plan' }, { tool: 'query_dr_plans' }] },
  { id: 'g78', prompt: 'Start the SQL01 VM on HV-HOST-2.', expect: [{ tool: 'manage_hyperv_vm', action: 'start' }, { tool: 'query_hyperv_vms' }] },
  // Full-control W04 (#6758): security, incident and device-operation writes reach chat.
  { id: 'g79', prompt: 'Kill the runaway chrome.exe (PID 4412) on WS-042.', expect: [{ tool: 'manage_processes', action: 'kill' }, { tool: 'resolve_device_context' }] },
  { id: 'g80', prompt: 'Isolate FIN-LAPTOP-07 from the network for incident INC-12.', expect: [{ tool: 'execute_containment' }, { tool: 'list_incidents' }, { tool: 'get_incident_timeline' }, { tool: 'resolve_device_context' }] },
  { id: 'g81', prompt: 'Restart the Breeze agent on the three offline Contoso servers.', expect: [{ tool: 'trigger_agent_restart' }, { tool: 'query_devices' }] },
  // Full-control W06 (#6776): PSA configuration and ticket-ops reach chat.
  { id: 'g82', prompt: 'Add a "Printer" ticket category with a 4 hour response target.', expect: [{ tool: 'manage_ticket_config', action: 'create_category' }, { tool: 'manage_ticket_config', action: 'list_categories' }] },
  { id: 'g83', prompt: 'Create a checklist template called "New hire setup" with steps for the account, laptop and MFA.', expect: [{ tool: 'manage_ticket_checklist_templates', action: 'create' }, { tool: 'manage_ticket_checklist_templates', action: 'list' }] },
  { id: 'g84', prompt: 'Log yesterday\'s remote session on FS-01 as time on the printer ticket.', expect: [{ tool: 'manage_time_suggestions', action: 'confirm' }, { tool: 'manage_time_suggestions', action: 'list' }] },
  // Full-control W07 (#6777): alert correlation and signal triage reach chat.
  { id: 'g85', prompt: 'Why did those correlated disk and service alerts on FS-01 all fire together?', expect: [{ tool: 'get_alert_correlations', action: 'explain' }, { tool: 'get_alert_correlations', action: 'groups' }, { tool: 'resolve_device_context' }] },
  { id: 'g86', prompt: 'Is there any unusual CPU or disk behaviour on WS-042 I should look at?', expect: [{ tool: 'manage_device_anomalies', action: 'list' }, { tool: 'resolve_device_context' }] },
  { id: 'g87', prompt: 'What services keep failing on FS-01 and dragging its reliability score down?', expect: [{ tool: 'get_fleet_health', action: 'offenders' }, { tool: 'resolve_device_context' }] },
  // Full-control W08 (#6778): network topology reaches chat.
  { id: 'g88', prompt: 'What is the core switch at the Main Office site connected to?', expect: [{ tool: 'get_topology_graph', action: 'node' }, { tool: 'get_topology_graph', action: 'nodes' }, { tool: 'list_sites' }] },
  { id: 'g89', prompt: 'Run a gateway connectivity check from WS-042 and tell me if the gateway is reachable.', expect: [{ tool: 'run_topology_diagnostic', action: 'start' }, { tool: 'run_topology_diagnostic', action: 'collectors' }, { tool: 'resolve_device_context' }] },
  { id: 'g90', prompt: 'What would applying the Standard monitoring template to the Main Office site change?', expect: [{ tool: 'apply_topology_template', action: 'preview' }, { tool: 'manage_topology_templates', action: 'site_options' }, { tool: 'list_sites' }] },
  // Full-control W09 (#6779): SNMP and network monitoring reach chat.
  // (The plan's "SNMP device poll/test" prompt became an on-demand asset probe: the SNMP device poll/test routes are 410.)
  { id: 'g91', prompt: 'Is the print server at the Main Office reachable right now? Check it now.', expect: [{ tool: 'probe_network_asset' }, { tool: 'list_network_assets' }, { tool: 'get_network_asset_reachability' }] },
  { id: 'g92', prompt: 'Show me the inbound and outbound traffic on the Main Office core switch uplink for the last 24 hours.', expect: [{ tool: 'get_snmp_metrics', action: 'history' }, { tool: 'list_network_assets' }, { tool: 'get_network_asset' }] },
  { id: 'g93', prompt: 'Sync UniFi now and tell me whether the last sync worked.', expect: [{ tool: 'trigger_unifi_sync' }, { tool: 'get_unifi_status', action: 'sync_runs' }, { tool: 'get_unifi_status', action: 'status' }] },
  // Full-control W10 (#6780): AI-agent read tools reach chat.
  { id: 'g94', prompt: 'What has the AI done on the front desk PC in the last week?', expect: [{ tool: 'get_device_ai_activity' }, { tool: 'query_devices' }, { tool: 'resolve_device_context' }] },
  { id: 'g95', prompt: 'Show me my operator tasks that are waiting on an approval.', expect: [{ tool: 'list_operator_tasks' }, { tool: 'get_operator_task' }] },
  { id: 'g96', prompt: 'List the fleet designs the designer agent has produced.', expect: [{ tool: 'list_fleet_designs' }, { tool: 'get_fleet_design' }] },
  // Full-control W11 (#6781): security policy tools reach chat.
  { id: 'g97', prompt: 'How has our security score trended over the last 90 days?', expect: [{ tool: 'get_security_compliance' }, { tool: 'get_security_posture' }] },
  { id: 'g98', prompt: 'Dismiss the "enable firewall" security recommendation for Contoso, we use a third-party firewall.', expect: [{ tool: 'manage_security_recommendations', action: 'dismiss' }, { tool: 'manage_security_recommendations', action: 'list' }, { tool: 'list_organizations' }] },
  { id: 'g99', prompt: 'Rotate the BitLocker recovery key on FIN-LAPTOP-07.', expect: [{ tool: 'manage_recovery_keys', action: 'rotate' }, { tool: 'manage_recovery_keys', action: 'list' }, { tool: 'resolve_device_context' }] },
  // Full-control W12 (#6782): software tools reach chat.
  { id: 'g100', prompt: 'What software is installed on FIN-LAPTOP-07?', expect: [{ tool: 'get_device_software' }, { tool: 'resolve_device_context' }, { tool: 'query_devices' }] },
  { id: 'g101', prompt: 'Deploy 7-Zip from our software catalog to the three reception PCs.', expect: [{ tool: 'manage_software_deployments', action: 'create' }, { tool: 'manage_software_catalog', action: 'list' }, { tool: 'query_devices' }] },
  { id: 'g102', prompt: 'Approve Zoom in the software inventory for Contoso so it stops showing as unreviewed.', expect: [{ tool: 'manage_software_inventory', action: 'approve' }, { tool: 'manage_software_inventory', action: 'list' }, { tool: 'list_organizations' }] },
  // #8959 W7: removing an application from devices goes through the preview's device list.
  { id: 'g145', prompt: 'Remove TeamViewer from every device at Contoso that has it.', expect: [{ tool: 'manage_software_inventory', action: 'remove' }, { tool: 'manage_software_inventory', action: 'remove_preview' }, { tool: 'list_organizations' }] },
  // #14640: keep removing ends, the title stays blocked.
  { id: 'g146', prompt: 'Stop automatically removing TeamViewer whenever it is found at Contoso, but keep it blocked.', expect: [{ tool: 'manage_software_inventory', action: 'keep_removing_off' }, { tool: 'manage_software_inventory', action: 'list' }, { tool: 'list_organizations' }] },
  // Full-control W13 (#6783, PR A): device inventory and record tools reach chat.
  { id: 'g103', prompt: 'What has happened on FIN-LAPTOP-07 in the last day, and is its Breeze agent healthy?', expect: [{ tool: 'get_device_events' }, { tool: 'get_device_health' }, { tool: 'resolve_device_context' }] },
  { id: 'g104', prompt: 'Which of our devices have warranties expiring in the next 60 days?', expect: [{ tool: 'manage_device_warranty', action: 'expiring' }, { tool: 'query_devices' }] },
  { id: 'g105', prompt: 'Mark DC-01 as a domain controller.', expect: [{ tool: 'manage_device_function', action: 'set' }, { tool: 'resolve_device_context' }, { tool: 'query_devices' }] },
  // Full-control W13 (#6783, PR B).
  { id: 'g106', prompt: 'Look in the Application event log on FIN-LAPTOP-07 for errors from Outlook.', expect: [{ tool: 'browse_device_event_log', action: 'query' }, { tool: 'browse_device_event_log', action: 'list_logs' }, { tool: 'search_logs' }] },
  { id: 'g107', prompt: 'Which tenant variables do our scripts get for Contoso?', expect: [{ tool: 'manage_tenant_variables', action: 'list' }, { tool: 'list_organizations' }] },
  { id: 'g108', prompt: 'End the Quick Support session that is still open from this morning.', expect: [{ tool: 'manage_support_sessions', action: 'end' }, { tool: 'manage_support_sessions', action: 'list' }] },
  // Full-control W14 (#6784, PR A); generate_invoice and the accounting push are PR B's g112-g113 below.
  { id: 'g109', prompt: 'Which rate card is Contoso billed on, and what do we charge per hour for after-hours work?', expect: [{ tool: 'manage_billing_profiles', action: 'get_org_profile' }, { tool: 'manage_billing_profiles', action: 'list' }, { tool: 'list_organizations' }] },
  { id: 'g110', prompt: 'Publish the draft version of the Contoso master services agreement template.', expect: [{ tool: 'manage_contract_templates', action: 'publish' }, { tool: 'manage_contract_templates', action: 'list' }, { tool: 'manage_contract_templates', action: 'get' }] },
  { id: 'g111', prompt: 'Which contracts bill WS-ACCT-02, and is it covered at all?', expect: [{ tool: 'get_device_billing' }, { tool: 'resolve_device_context' }, { tool: 'query_devices' }] },
  // Full-control W14 PR B (#6784): generate an invoice (preview first, then a four-eyes generate) and a Xero push (four-eyes).
  { id: 'g112', prompt: "Generate this month's invoice for the Contoso managed services contract.", expect: [{ tool: 'manage_contracts', action: 'preview_invoice' }, { tool: 'manage_contracts', action: 'generate_invoice' }, { tool: 'list_contracts' }] },
  { id: 'g113', prompt: 'Push invoice INV-1042 to Xero.', expect: [{ tool: 'manage_accounting_sync', action: 'push' }, { tool: 'manage_accounting_sync', action: 'status' }, { tool: 'list_invoices' }] },
  // Full-control W15 PR A (#6785): seat drift and local order staging.
  { id: 'g114', prompt: "Which Pax8 seat counts don't match what we bill?", expect: [{ tool: 'manage_pax8_subscriptions', action: 'drift' }] },
  { id: 'g115', prompt: 'Stage 5 more Microsoft 365 Business Premium seats for Contoso in Pax8.', expect: [{ tool: 'search_pax8_products', action: 'search' }, { tool: 'manage_pax8_orders', action: 'create_draft' }, { tool: 'manage_pax8_orders', action: 'add_line' }] },
  // Full-control W15 PR B (#6785): preview, then a four-eyes submit.
  { id: 'g116', prompt: "Submit Contoso's Pax8 order.", expect: [{ tool: 'manage_pax8_orders', action: 'preview' }, { tool: 'manage_pax8_orders', action: 'submit' }] },
  // #10161: ticket merge reaches the chat SDK shape (preview first, then the supervised merge).
  { id: 'g117', prompt: 'Ticket 1043 is a duplicate of 1042, merge it in.', expect: [{ tool: 'manage_tickets', action: 'merge_preview' }, { tool: 'manage_tickets', action: 'merge' }] },
  // Network-isolation W13 (#10101): lifting a Breeze network isolation (four-eyes), and a
  // negative — un-quarantining a FILE is a threat action, never release_containment.
  { id: 'g118', prompt: 'Release the network isolation on FIN-LAPTOP-07, the incident is resolved.', expect: [{ tool: 'release_containment' }, { tool: 'resolve_device_context' }, { tool: 'get_incident_timeline' }, { tool: 'list_incidents' }] },
  { id: 'g119', prompt: 'Un-quarantine the file Defender flagged on WS-01, it was a false positive.', expect: [{ tool: 'security_scan', action: 'restore' }, { tool: 'security_scan', action: 'status' }, { tool: 'resolve_device_context' }] },
  // Full-control W17 (#6788): backup verification, VSS, C2C configs, bare-metal recovery and backup health.
  { id: 'g120', prompt: 'Did the last backup verification on FIN-LAPTOP-07 pass?', expect: [{ tool: 'manage_backup_verification', action: 'list' }, { tool: 'resolve_device_context' }] },
  { id: 'g121', prompt: 'Which devices are we least confident we could recover?', expect: [{ tool: 'manage_backup_verification', action: 'readiness' }] },
  { id: 'g122', prompt: "Run an integrity check on WS-01's latest backup.", expect: [{ tool: 'manage_backup_verification', action: 'run' }] },
  { id: 'g123', prompt: 'Are the VSS writers healthy on SQL-02?', expect: [{ tool: 'get_vss_status' }, { tool: 'resolve_device_context' }] },
  { id: 'g124', prompt: 'Set up a daily cloud-to-cloud mailbox backup for the finance team.', expect: [{ tool: 'manage_c2c_configs', action: 'create' }, { tool: 'query_c2c_connections' }] },
  { id: 'g125', prompt: 'Where did the bare-metal recovery of DC-01 get to?', expect: [{ tool: 'list_bmr_recoveries', action: 'list' }] },
  { id: 'g126', prompt: 'Which devices have failing backups across all customers, including Cove?', expect: [{ tool: 'get_backup_health' }] },
  // Full-control W18 PR A (#6789): org admin reads and the read-only identity directory. g131 names Breeze logins, not
  // Microsoft 365 identities or device sessions (Decision 6: the descriptions carry that distinction).
  { id: 'g127', prompt: 'Give me a quick overview of Contoso.', expect: [{ tool: 'get_org_summary' }, { tool: 'list_organizations' }] },
  { id: 'g128', prompt: "Which of our customers aren't fully set up?", expect: [{ tool: 'get_account_readiness' }] },
  { id: 'g129', prompt: "How long do we keep Contoso's audit logs?", expect: [{ tool: 'get_audit_retention' }, { tool: 'list_organizations' }] },
  { id: 'g130', prompt: 'Who has portal access at Contoso?', expect: [{ tool: 'list_portal_users' }, { tool: 'list_organizations' }] },
  { id: 'g131', prompt: "Which of our technicians don't have MFA turned on?", expect: [{ tool: 'list_users' }] },
  { id: 'g132', prompt: 'What can someone with the Technician role actually do?', expect: [{ tool: 'list_roles', action: 'effective_permissions' }, { tool: 'list_roles', action: 'list' }] },
  // Full-control W18 PR B (#6789): the two org-admin writers. g134 is the four-eyes action, not the supervised update.
  { id: 'g133', prompt: "Turn on the reports section of Contoso's portal.", expect: [{ tool: 'manage_org_portal_settings', action: 'update' }, { tool: 'list_organizations' }] },
  { id: 'g134', prompt: 'Show Contoso per-host vulnerability detail in their portal.', expect: [{ tool: 'manage_org_portal_settings', action: 'set_sensitive_access' }, { tool: 'list_organizations' }] },
  { id: 'g135', prompt: "Add Dana to Contoso's monthly report.", expect: [{ tool: 'manage_report_recipients', action: 'add' }, { tool: 'list_org_contacts' }] },
  // Full-control W16 PR A (#6786): ordinary chat (no Wisp grant) picks the W16 launch tool, not launch_specialist
  // and not manage_patches / manage_services.
  { id: 'g136', prompt: 'Run the patch agent for Contoso now.', expect: [{ tool: 'run_patch_plan' }, { tool: 'list_organizations' }] },
  { id: 'g137', prompt: 'Have the AI get the Print Spooler on WS-01 running again.', expect: [{ tool: 'create_operator_task' }, { tool: 'resolve_device_context' }] },
  // Full-control W16 PR B (#6786): schedule writes and Fleet Designs.
  { id: 'g138', prompt: 'Schedule a health sweep every night at 2am for all our customers.', expect: [{ tool: 'manage_ai_agent_schedules', action: 'create' }] },
  { id: 'g139', prompt: 'Stop the nightly sweep for Contoso.', expect: [{ tool: 'manage_ai_agent_schedules', action: 'update' }, { tool: 'manage_ai_agent_schedules', action: 'create' }] },
  { id: 'g140', prompt: 'Run a Fleet Design for Contoso.', expect: [{ tool: 'manage_fleet_designs', action: 'run' }] },
  { id: 'g141', prompt: "Apply the functions and monitoring from Contoso's latest Fleet Design.", expect: [{ tool: 'list_fleet_designs' }, { tool: 'manage_fleet_designs', action: 'preview' }, { tool: 'manage_fleet_designs', action: 'apply' }] },
  { id: 'g142', prompt: 'Undo the Fleet Design we applied at Contoso last week.', expect: [{ tool: 'manage_fleet_designs', action: 'applied' }, { tool: 'manage_fleet_designs', action: 'rollback' }] },
  { id: 'g143', prompt: 'How many Windows devices at Contoso still have pending patches, broken down by site?', expect: [{ tool: 'get_fleet_device_stats' }] },
  { id: 'g144', prompt: 'Set up a flow that runs the "Clear Teams cache" script on every Contoso laptop with pending patches, and tell me how many that is first.', expect: [{ tool: 'get_fleet_device_stats' }, { tool: 'draft_flow' }, { tool: 'list_scripts' }] },
  // #15461: the maintenance window of each device; the preview comes before the create.
  { id: 'g147', prompt: 'Which of our reception PCs have a maintenance window in the next weeks, so that we could install 7-Zip in it?', expect: [{ tool: 'manage_software_deployments', action: 'preview_windows' }, { tool: 'query_devices' }] },
  { id: 'g148', prompt: "Install 7-Zip from our software catalog on the three reception PCs, in each PC's own maintenance window.", expect: [{ tool: 'manage_software_deployments', action: 'preview_windows' }, { tool: 'manage_software_deployments', action: 'create' }, { tool: 'manage_software_catalog', action: 'list' }, { tool: 'query_devices' }] },
];
