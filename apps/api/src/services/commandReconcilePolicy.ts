/**
 * What the server may do with a `sent` command that the agent proves it never
 * accepted (#14621, spec §6.3). Fail-closed: every command type is listed, and
 * a type is `leave` until a review moves it. Read by services/commandReconcile.ts.
 *
 * - `resend`: deliver it once more within its original deadline.
 * - `resend_unless_superseded`: the same, unless a newer command of the type
 *   has been handed over (latest wins).
 * - `fail_fast`: fail the row at once; a late run is worse than a failure.
 * - `leave`: do nothing; the row ends at its deadline.
 *
 * Adding a type to any list but `LEAVE` lets a command reach a customer machine
 * a second time or fail early. It needs its own review, and the contract test
 * pins the approved set.
 */
export type ReconcilePolicy = 'resend' | 'resend_unless_superseded' | 'fail_fast' | 'leave';

/** Read-only collection: a late run does what the first delivery asked for. */
const RESEND: readonly string[] = [
  'refresh_inventory',
  'collect_audit_policy',
  'security_collect_status',
  'collect_reliability_metrics',
  'hardware_profile',
  'list_processes',
  'list_services',
];

/** Both versions drive the same enforcement on the agent, so a newer command of either replaces an older one of the other. */
const PERIPHERAL_POLICY_SYNCS: readonly string[] = ['peripheral_policy_sync', 'peripheral_policy_sync_v2'];

/** Settings and policy syncs where the newest command wins. */
const RESEND_UNLESS_SUPERSEDED: readonly string[] = [
  'set_log_level',
  'set_auto_update',
  'apply_browser_policy',
  ...PERIPHERAL_POLICY_SYNCS,
];

/**
 * Power-state changes. A `schedule_reboot` that carries a `patchJobId` is left
 * alone: `releaseStrandedPatchRestart` (services/patchJobFinalizer.ts) gives it
 * back to the heartbeat while it is still `sent`, and failing it first would end
 * that recovery.
 */
const FAIL_FAST: readonly string[] = [
  'reboot',
  'shutdown',
  'reboot_safe_mode',
  'schedule_reboot',
];

/**
 * Everything else, including one-shot relay deliveries, PAM
 * actuation, bounded diagnostics, session-bound and rowless types, and anything
 * that reads or changes secrets.
 */
const LEAVE: readonly string[] = [
  // Needs its own review before any re-send.
  'system_state_collect',
  'get_process',
  'kill_process',
  'get_service',
  'start_service',
  'stop_service',
  'restart_service',
  'event_logs_list',
  'event_logs_query',
  'event_log_get',
  'tasks_list',
  'task_get',
  'task_run',
  'task_enable',
  'task_disable',
  'task_history',
  'registry_keys',
  'registry_values',
  'registry_get',
  'registry_set',
  'registry_delete',
  'registry_key_create',
  'registry_key_delete',
  'file_list',
  'file_read',
  'diag_file_list',
  'diag_file_read',
  'file_write',
  'file_delete',
  'file_mkdir',
  'file_rename',
  'filesystem_analysis',
  'file_copy',
  'file_trash_list',
  'file_trash_restore',
  'file_trash_purge',
  'file_list_drives',
  'system_cleanup_list',
  'system_cleanup_run',
  'terminal_start',
  'terminal_data',
  'terminal_resize',
  'terminal_stop',
  'script',
  'script_cancel',
  'software_install',
  'software_uninstall',
  'software_update',
  'homebrew_bootstrap',
  'cis_benchmark',
  'apply_cis_remediation',
  'patch_scan',
  'install_patches',
  'verify_packages',
  'repair_package',
  'rollback_patches',
  'security_scan',
  'security_threat_quarantine',
  'security_threat_remove',
  'security_threat_restore',
  'sensitive_data_scan',
  'encrypt_file',
  'secure_delete_file',
  'quarantine_file',
  'encryption_collect_keys',
  'encryption_rotate_key',
  'agent_rollback_v1',
  'pam_reconcile_v2',
  'capture_pprof',
  'take_screenshot',
  'computer_action',
  'collect_boot_performance',
  'time_resync',
  'time_set_timezone',
  'time_apply_policy',
  'manage_startup_item',
  'apply_audit_policy_baseline',
  'force_reboot',
  'cancel_reboot',
  'oem_update_run',
  'oem_update_release',
  'oem_observe',
  'wake_on_lan',
  'self_uninstall',
  'notify_user',
  'pam_request_notify',
  'retract_message',
  'chat_open',
  'chat_message',
  'chat_close',
  'backup_run',
  'backup_stop',
  'backup_restore',
  'backup_verify',
  'backup_test_restore',
  'backup_cleanup',
  'vss_status',
  'vss_writer_list',
  'mssql_discover',
  'mssql_backup',
  'mssql_restore',
  'mssql_verify',
  'hyperv_discover',
  'hyperv_backup',
  'hyperv_restore',
  'hyperv_checkpoint',
  'hyperv_vm_state',
  'vm_restore_from_backup',
  'vm_restore_estimate',
  'vm_instant_boot',
  'bmr_recover',
  'bare_metal_rebuild',
  'vault_sync',
  'vault_status',
  'vault_configure',
  'network_diagnostic',
  'network_diagnostic_cancel',
  'topology_interface_poll',
  'collect_evidence',
  'execute_containment',
  'release_containment',
  'caller_verify',
  'lock',
  'update',
  'wake',
  'network_discovery',
  'network_discovery_guarded',
  'snmp_poll_guarded',
  'network_ping_guarded',
  'network_tcp_check_guarded',
  'network_http_check_guarded',
  'network_dns_check_guarded',
  'update_agent',
  'update_watchdog',
  'restart_agent',
  'actuate_elevation',
  'desktop_stream_stop',
];

const registry: Record<string, ReconcilePolicy> = {};
for (const type of LEAVE) registry[type] = 'leave';
for (const type of RESEND) registry[type] = 'resend';
for (const type of RESEND_UNLESS_SUPERSEDED) registry[type] = 'resend_unless_superseded';
for (const type of FAIL_FAST) registry[type] = 'fail_fast';

export const COMMAND_RECONCILE_POLICY_REGISTRY: Readonly<Record<string, ReconcilePolicy>> =
  Object.freeze(registry);

/** The types whose newer command makes a re-send of this one wrong; none unless the newest command wins. */
export function typesSupersedingRedelivery(type: string): readonly string[] {
  if (COMMAND_RECONCILE_POLICY_REGISTRY[type] !== 'resend_unless_superseded') return [];
  return PERIPHERAL_POLICY_SYNCS.includes(type) ? PERIPHERAL_POLICY_SYNCS : [type];
}

/**
 * The types whose commands an agent must get in the order they were created,
 * this one among them: it keeps the last it receives (#14401, #14978). None for
 * every other type.
 */
export function typesDeliveredInOrder(type: string): readonly string[] {
  return type === 'schedule_reboot' ? [type] : typesSupersedingRedelivery(type);
}

/** Every type that has such an order. */
export const TYPES_DELIVERED_IN_ORDER: readonly string[] = ['schedule_reboot', ...RESEND_UNLESS_SUPERSEDED];

/**
 * Commands that only read. Which of them the agent gets first, or whether it
 * gets one before or after a command that changes something, makes no
 * difference to the device. A type that changes anything does not belong here.
 */
const READS: ReadonlySet<string> = new Set([
  ...RESEND,
  'get_process',
  'get_service',
  'event_logs_list',
  'event_logs_query',
  'event_log_get',
  'tasks_list',
  'task_get',
  'task_history',
  'registry_keys',
  'registry_values',
  'registry_get',
  'file_list',
  'file_list_drives',
  'file_read',
  'diag_file_list',
  'diag_file_read',
  'file_trash_list',
  'system_cleanup_list',
  'vss_status',
  'vss_writer_list',
  'mssql_discover',
  'hyperv_discover',
  'take_screenshot',
]);

/**
 * The commands that one which was given back to the heartbeat must keep behind
 * it (services/commandDeliveryOrder.ts), as the name of their group.
 *
 * - A read: none (null).
 * - A setting or policy where the newest wins: its own.
 * - Everything else, a type nobody classified too: one group. A cancel does
 *   nothing before its script, a restart cuts off an install that comes after
 *   it, and a stop that comes after the newer start wins.
 */
export function deliveryOrderGroup(type: string): string | null {
  if (READS.has(type)) return null;
  return typesSupersedingRedelivery(type)[0] ?? 'changes';
}

const loggedUnknownTypes = new Set<string>();

/** The policy of one command type. A type nobody classified reads `leave`. */
export function reconcilePolicyFor(type: string): ReconcilePolicy {
  if (Object.hasOwn(COMMAND_RECONCILE_POLICY_REGISTRY, type)) {
    return COMMAND_RECONCILE_POLICY_REGISTRY[type]!;
  }
  if (!loggedUnknownTypes.has(type)) {
    loggedUnknownTypes.add(type);
    console.warn(
      `[commandReconcilePolicy] command type "${type}" has no reconcile policy; treating it as leave`,
    );
  }
  return 'leave';
}
