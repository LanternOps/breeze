import { afterEach, describe, expect, it, vi } from 'vitest';

import { COMMAND_OFFLINE_POLICY_REGISTRY } from './commandOfflinePolicy';
import {
  COMMAND_RECONCILE_POLICY_REGISTRY,
  deliveryOrderGroup,
  reconcilePolicyFor,
  typesDeliveredInOrder,
  typesSupersedingRedelivery,
  type ReconcilePolicy,
} from './commandReconcilePolicy';
import { CommandTypes } from './commandTypes';

/**
 * The approved non-`leave` classifications (#14621, Gate B decision 2a).
 * A change here lets the server deliver a command to a customer machine a
 * second time, or fail its row early, so it needs its own review.
 */
const APPROVED: Record<Exclude<ReconcilePolicy, 'leave'>, readonly string[]> = {
  resend: [
    'collect_audit_policy',
    'collect_reliability_metrics',
    'hardware_profile',
    'list_processes',
    'list_services',
    'refresh_inventory',
    'security_collect_status',
  ],
  resend_unless_superseded: [
    'apply_browser_policy',
    'peripheral_policy_sync',
    'peripheral_policy_sync_v2',
    'set_auto_update',
    'set_log_level',
  ],
  fail_fast: ['reboot', 'reboot_safe_mode', 'schedule_reboot', 'shutdown'],
};

const allTypes = (): string[] => [
  ...new Set([...Object.values(CommandTypes), ...Object.keys(COMMAND_OFFLINE_POLICY_REGISTRY)]),
];

const typesWith = (policy: ReconcilePolicy): string[] =>
  Object.entries(COMMAND_RECONCILE_POLICY_REGISTRY)
    .filter(([, value]) => value === policy)
    .map(([type]) => type)
    .sort();

describe('command reconcile policy registry', () => {
  afterEach(() => vi.restoreAllMocks());

  it('every type in COMMAND_OFFLINE_POLICY_REGISTRY has a reconcile policy', () => {
    const unclassified = allTypes().filter(
      (type) => !Object.hasOwn(COMMAND_RECONCILE_POLICY_REGISTRY, type),
    );
    expect(unclassified).toEqual([]);
  });

  it('classifies no type that the server does not know', () => {
    const known = new Set(allTypes());
    expect(Object.keys(COMMAND_RECONCILE_POLICY_REGISTRY).filter((type) => !known.has(type))).toEqual([]);
  });

  it('holds exactly the approved non-leave classifications', () => {
    expect(typesWith('resend')).toEqual(APPROVED.resend);
    expect(typesWith('resend_unless_superseded')).toEqual(APPROVED.resend_unless_superseded);
    expect(typesWith('fail_fast')).toEqual(APPROVED.fail_fast);
  });

  it('a newer command of the type makes a re-send wrong only where the newest wins; the two peripheral syncs count as one', () => {
    const superseding = Object.fromEntries(Object.keys(COMMAND_RECONCILE_POLICY_REGISTRY)
      .map((type) => [type, typesSupersedingRedelivery(type)] as const)
      .filter(([, types]) => types.length > 0));
    expect(superseding).toEqual({
      apply_browser_policy: ['apply_browser_policy'],
      set_auto_update: ['set_auto_update'],
      set_log_level: ['set_log_level'],
      peripheral_policy_sync: ['peripheral_policy_sync', 'peripheral_policy_sync_v2'],
      peripheral_policy_sync_v2: ['peripheral_policy_sync', 'peripheral_policy_sync_v2'],
    });
    expect(typesSupersedingRedelivery('no_such_type')).toEqual([]);
  });

  it('an agent must get exactly these in the order they were created: the ones where the newest wins, and restart schedules', () => {
    const ordered = Object.fromEntries(Object.keys(COMMAND_RECONCILE_POLICY_REGISTRY)
      .map((type) => [type, typesDeliveredInOrder(type)] as const)
      .filter(([, types]) => types.length > 0));
    expect(ordered).toEqual({
      schedule_reboot: ['schedule_reboot'],
      ...Object.fromEntries(APPROVED.resend_unless_superseded.map((type) => [type, typesSupersedingRedelivery(type)])),
    });
    expect(typesDeliveredInOrder('no_such_type')).toEqual([]);
  });

  // Moving a type out of `changes` lets a newer command go out before an older one of it: only for one that changes nothing.
  it('only reads and the settings where the newest wins are apart from the group that keeps its order', () => {
    const groups: Record<string, string[]> = {};
    for (const type of allTypes().sort()) (groups[deliveryOrderGroup(type) ?? 'reads'] ??= []).push(type);
    const { reads, changes, ...settings } = groups;
    expect(reads).toEqual([
      'collect_audit_policy', 'collect_reliability_metrics', 'diag_file_list', 'diag_file_read', 'event_log_get', 'event_logs_list',
      'event_logs_query', 'file_list', 'file_list_drives', 'file_read', 'file_trash_list', 'get_process', 'get_service',
      'hardware_profile', 'hyperv_discover', 'list_processes', 'list_services', 'mssql_discover', 'refresh_inventory', 'registry_get',
      'registry_keys', 'registry_values', 'security_collect_status', 'system_cleanup_list', 'take_screenshot', 'task_get',
      'task_history', 'tasks_list', 'vss_status', 'vss_writer_list',
    ]);
    expect(settings).toEqual({
      set_log_level: ['set_log_level'],
      set_auto_update: ['set_auto_update'],
      apply_browser_policy: ['apply_browser_policy'],
      peripheral_policy_sync: ['peripheral_policy_sync', 'peripheral_policy_sync_v2'],
    });
    expect(changes).toEqual(expect.arrayContaining(['schedule_reboot', 'script', 'script_cancel', 'start_service', 'stop_service']));
    expect(deliveryOrderGroup('no_such_type')).toBe('changes');
  });

  it('a type missing from the registry reads leave, and is logged once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(reconcilePolicyFor('no_such_type')).toBe('leave');
    expect(reconcilePolicyFor('no_such_type')).toBe('leave');
    // An object key every record inherits is not a classification.
    expect(reconcilePolicyFor('toString')).toBe('leave');

    expect(warn.mock.calls.filter(([message]) => String(message).includes('"no_such_type"'))).toHaveLength(1);
  });

  it('reads the classification of a registered type without logging', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(reconcilePolicyFor('refresh_inventory')).toBe('resend');
    expect(reconcilePolicyFor('set_log_level')).toBe('resend_unless_superseded');
    expect(reconcilePolicyFor('reboot')).toBe('fail_fast');
    expect(reconcilePolicyFor('script')).toBe('leave');
    expect(warn).not.toHaveBeenCalled();
  });

  // The deadline and the note `sentOnce` of an install rely on it: a second start is a decision of the deployment.
  it('software_install is never sent again by the reconcile step', () => {
    expect(COMMAND_RECONCILE_POLICY_REGISTRY.software_install).toBe('leave');
    expect(reconcilePolicyFor('software_install')).toBe('leave');
  });

  it('relay-send-once types, PAM v2 actuation and network_diagnostic are leave', () => {
    // restart_service is the one type delivered through relay-send-once
    // (services/wisp/unattendedDelivery.ts).
    for (const type of ['restart_service', 'actuate_elevation', 'pam_reconcile_v2', 'network_diagnostic']) {
      expect(COMMAND_RECONCILE_POLICY_REGISTRY[type], type).toBe('leave');
    }
  });

  it('ephemeral and rowless types are leave', () => {
    // Some are not server command types at all, so they log as unknown.
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // The agent's isEphemeralCommand list and backup_run (no device_commands row).
    for (const type of [
      'terminal_start',
      'terminal_data',
      'terminal_resize',
      'terminal_stop',
      'start_desktop',
      'stop_desktop',
      'desktop_stream_start',
      'desktop_stream_stop',
      'desktop_input',
      'desktop_config',
      'tunnel_open',
      'tunnel_data',
      'tunnel_close',
      'http_request',
      'backup_run',
    ]) {
      expect(reconcilePolicyFor(type), type).toBe('leave');
    }
  });

  it('reads no secret-bearing type as anything but leave', () => {
    expect(COMMAND_RECONCILE_POLICY_REGISTRY.encryption_collect_keys).toBe('leave');
    expect(COMMAND_RECONCILE_POLICY_REGISTRY.encryption_rotate_key).toBe('leave');
  });
});
