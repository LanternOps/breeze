import { afterEach, describe, expect, it, vi } from 'vitest';
import { CommandTypes } from './commandTypes';
import { createCommandSchema, bulkCommandSchema } from '../routes/devices/schemas';
import { GATED_COMMAND_TYPES, LIFECYCLE_COMMAND_TYPES } from './partnerTrust';
import {
  COMMAND_OFFLINE_POLICY_REGISTRY,
  EXPLICITLY_CLASSIFIED_COMMAND_TYPES,
  REJECT_RACE_GRACE_MS,
  UnregisteredCommandTypeError,
  defaultOfflinePolicy,
  deliverByFor,
  deliveryTtlMs,
  resolveOfflinePolicy,
} from './commandOfflinePolicy';
import { POWER_STATE_BARRIER_TYPES, REVALIDATION_REQUIRED_TYPES } from './commandClaimEligibility';
import { RESTART_COMMAND_TYPES } from '@breeze/shared';

describe('commandOfflinePolicy registry (#5128 W1)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('covers every CommandTypes value (fail-closed)', () => {
    const missing = Object.values(CommandTypes).filter((t) => !(t in COMMAND_OFFLINE_POLICY_REGISTRY));
    expect(missing).toEqual([]);
  });

  it('covers every type the generic device-command routes accept', () => {
    // The route enums carry literals that are NOT in CommandTypes ('reboot',
    // 'shutdown', 'update', 'wake'), so the registry must classify them too or
    // the seam throws on a reboot.
    const routeTypes = new Set<string>([
      ...createCommandSchema.shape.type.options,
      ...bulkCommandSchema.shape.type.options,
    ]);
    const missing = [...routeTypes].filter((t) => !(t in COMMAND_OFFLINE_POLICY_REGISTRY));
    expect(missing).toEqual([]);
  });

  it('covers every device_commands.type literal the API writes outside CommandTypes', () => {
    // Swept from every `.insert(deviceCommands)` / queueCommand / executeCommand
    // / queueCommandForExecution call site in apps/api/src (#5128 W1). A type
    // missing here throws at the seam, so this list is the fail-closed contract:
    // add the literal AND its class when a new one appears.
    const extras = [
      'actuate_elevation',
      'apply_browser_policy',
      'desktop_stream_stop',
      'network_discovery',
      'network_discovery_guarded',
      'snmp_poll_guarded',
      'network_ping_guarded',
      'network_tcp_check_guarded',
      'network_http_check_guarded',
      'network_dns_check_guarded',
      'reboot',
      'restart_agent',
      'schedule_reboot',
      'set_auto_update',
      'shutdown',
      'update',
      'update_agent',
      'update_watchdog',
      'wake',
    ];
    const missing = extras.filter((t) => !(t in COMMAND_OFFLINE_POLICY_REGISTRY));
    expect(missing).toEqual([]);
  });

  it('agent-binary and session-bound types reject rather than queue', () => {
    // `update_agent` / `update_watchdog` are refused by queueCommand outright
    // (#4093) and only reach the agent via executeCommand, which waits for the
    // result — the one pairing the design forbids with `queue` (#5128 §A).
    expect(defaultOfflinePolicy('update_agent')).toEqual({ kind: 'reject' });
    expect(defaultOfflinePolicy('update_watchdog')).toEqual({ kind: 'reject' });
    expect(defaultOfflinePolicy('restart_agent')).toEqual({ kind: 'reject' });
    expect(defaultOfflinePolicy('network_discovery')).toEqual({ kind: 'reject' });
    expect(defaultOfflinePolicy('network_discovery_guarded')).toEqual({ kind: 'reject' });
    for (const base of ['snmp_poll', 'network_ping', 'network_tcp_check', 'network_http_check', 'network_dns_check']) {
      expect(defaultOfflinePolicy(`${base}_guarded`), base).toEqual({ kind: 'reject' });
    }
    expect(defaultOfflinePolicy('actuate_elevation')).toEqual({ kind: 'reject' });
    expect(defaultOfflinePolicy('desktop_stream_stop')).toEqual({ kind: 'reject' });
    expect(defaultOfflinePolicy('wake')).toEqual({ kind: 'reject' });
  });

  it('schedule_reboot shares the power-state TTL', () => {
    expect(defaultOfflinePolicy('schedule_reboot')).toEqual({
      kind: 'queue',
      deliverWithinMs: deliveryTtlMs('power_state'),
    });
  });

  it('every CommandTypes value is EXPLICITLY classified, never left to the fallback', () => {
    // The registry's fallback is `standard`, i.e. QUEUEABLE. Deferred delivery
    // widens the window in which the authorization behind a command can go
    // stale, so a new command type must not become queueable just because
    // nobody classified it. This is the fail-closed property that
    // UnregisteredCommandTypeError does NOT provide (that only fires for a
    // string absent from CommandTypes entirely).
    const unclassified = Object.values(CommandTypes).filter(
      (t) => !EXPLICITLY_CLASSIFIED_COMMAND_TYPES.has(t)
    );
    expect(unclassified).toEqual([]);
  });

  it('throws for an unregistered type', () => {
    expect(() => defaultOfflinePolicy('definitely_not_a_command')).toThrow(UnregisteredCommandTypeError);
    expect(() => defaultOfflinePolicy('definitely_not_a_command')).toThrow(/COMMAND_OFFLINE_POLICY_REGISTRY/);
  });

  it('rejects live/interactive types and queues fire-and-forget types', () => {
    expect(defaultOfflinePolicy(CommandTypes.TERMINAL_START)).toEqual({ kind: 'reject' });
    expect(defaultOfflinePolicy(CommandTypes.LIST_PROCESSES)).toEqual({ kind: 'reject' });
    expect(defaultOfflinePolicy(CommandTypes.TAKE_SCREENSHOT)).toEqual({ kind: 'reject' });
    expect(defaultOfflinePolicy(CommandTypes.SCRIPT)).toEqual({
      kind: 'queue',
      deliverWithinMs: deliveryTtlMs('standard'),
    });
    expect(defaultOfflinePolicy(CommandTypes.REFRESH_INVENTORY)).toEqual({
      kind: 'queue',
      deliverWithinMs: deliveryTtlMs('short'),
    });
    expect(defaultOfflinePolicy('reboot')).toEqual({
      kind: 'queue',
      deliverWithinMs: deliveryTtlMs('power_state'),
    });
    expect(defaultOfflinePolicy('shutdown')).toEqual({
      kind: 'queue',
      deliverWithinMs: deliveryTtlMs('power_state'),
    });
    expect(defaultOfflinePolicy(CommandTypes.REBOOT_SAFE_MODE)).toEqual({
      kind: 'queue',
      deliverWithinMs: deliveryTtlMs('power_state'),
    });
  });

  it('backup and restore types stay reject (out of scope for v1)', () => {
    expect(defaultOfflinePolicy(CommandTypes.BACKUP_RUN)).toEqual({ kind: 'reject' });
    expect(defaultOfflinePolicy(CommandTypes.BACKUP_RESTORE)).toEqual({ kind: 'reject' });
    expect(defaultOfflinePolicy(CommandTypes.BMR_RECOVER)).toEqual({ kind: 'reject' });
    expect(defaultOfflinePolicy(CommandTypes.BARE_METAL_REBUILD)).toEqual({ kind: 'reject' });
  });

  it('standard TTL is 7 days by default and env-tunable', () => {
    expect(deliveryTtlMs('standard')).toBe(7 * 24 * 60 * 60 * 1000);
    vi.stubEnv('DEVICE_COMMAND_QUEUE_TTL_HOURS', '48');
    expect(deliveryTtlMs('standard')).toBe(48 * 60 * 60 * 1000);
  });

  it('short and power_state TTLs default to 24 hours and are env-tunable', () => {
    expect(deliveryTtlMs('short')).toBe(24 * 60 * 60 * 1000);
    expect(deliveryTtlMs('power_state')).toBe(24 * 60 * 60 * 1000);
    vi.stubEnv('DEVICE_COMMAND_QUEUE_SHORT_TTL_HOURS', '6');
    vi.stubEnv('DEVICE_COMMAND_QUEUE_POWER_STATE_TTL_HOURS', '2');
    expect(deliveryTtlMs('short')).toBe(6 * 60 * 60 * 1000);
    expect(deliveryTtlMs('power_state')).toBe(2 * 60 * 60 * 1000);
  });

  it('an invalid or non-positive TTL env value falls back to the default', () => {
    vi.stubEnv('DEVICE_COMMAND_QUEUE_TTL_HOURS', 'not-a-number');
    expect(deliveryTtlMs('standard')).toBe(7 * 24 * 60 * 60 * 1000);
    vi.stubEnv('DEVICE_COMMAND_QUEUE_TTL_HOURS', '0');
    expect(deliveryTtlMs('standard')).toBe(7 * 24 * 60 * 60 * 1000);
    vi.stubEnv('DEVICE_COMMAND_QUEUE_TTL_HOURS', '-5');
    expect(deliveryTtlMs('standard')).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it('live TTL is the reject race grace, not a queue window', () => {
    expect(deliveryTtlMs('live')).toBe(REJECT_RACE_GRACE_MS);
  });

  it('resolves queueable commands directly from the registry without compatibility options', () => {
    expect(resolveOfflinePolicy(CommandTypes.INSTALL_PATCHES, undefined)).toEqual({
      kind: 'queue', deliverWithinMs: deliveryTtlMs('standard'),
    });
    expect(resolveOfflinePolicy(CommandTypes.SCRIPT, undefined).kind).toBe('queue');
    expect(resolveOfflinePolicy(CommandTypes.SOFTWARE_INSTALL, undefined).kind).toBe('queue');
  });

  it('an explicit requested policy wins over the registry', () => {
    expect(resolveOfflinePolicy(CommandTypes.INSTALL_PATCHES, { kind: 'queue', deliverWithinMs: 1000 }))
      .toEqual({ kind: 'queue', deliverWithinMs: 1000 });
    expect(resolveOfflinePolicy(CommandTypes.SCRIPT, { kind: 'reject' })).toEqual({ kind: 'reject' });
  });

  it('an explicit policy for an unregistered type still throws (fail-closed)', () => {
    expect(() => resolveOfflinePolicy('definitely_not_a_command', { kind: 'reject' }))
      .toThrow(UnregisteredCommandTypeError);
  });

  it('deliverByFor: queue adds deliverWithinMs; reject gets NO deadline at all', () => {
    const now = new Date('2026-09-06T00:00:00Z');
    expect(deliverByFor({ kind: 'queue', deliverWithinMs: 60_000 }, now)!.toISOString()).toBe(
      '2026-09-06T00:01:00.000Z'
    );
    // #5128 review round 2 (J): a `reject` row is only ever created against a
    // device just observed online, and a NULL deadline puts it back on the
    // legacy execution clock — byte-identical to pre-#5128. Stamping the
    // 5-minute grace instead cut every executeCommand row's window from 30 min
    // to 5, including watchdog-targeted work and barrier-held reboots.
    expect(deliverByFor({ kind: 'reject' }, now)).toBeNull();
  });

  it('REJECT_RACE_GRACE_MS is only the `live` TTL class value, never stamped on a row', () => {
    expect(deliveryTtlMs('live')).toBe(REJECT_RACE_GRACE_MS);
    expect(deliverByFor(defaultOfflinePolicy('list_processes'))).toBeNull();
  });

  it('delivers destructive cleanup commands live-only, not for a week', () => {
    expect(COMMAND_OFFLINE_POLICY_REGISTRY.system_cleanup_list).toBe('live_only');
    expect(COMMAND_OFFLINE_POLICY_REGISTRY.system_cleanup_run).toBe('live_only');
    expect(deliveryTtlMs('live_only')).toBe(15 * 60 * 1000);
    // The point of the class: strictly shorter than everything that existed.
    expect(deliveryTtlMs('live_only')).toBeLessThan(deliveryTtlMs('short'));
    expect(deliveryTtlMs('live_only')).toBeLessThan(deliveryTtlMs('standard'));
    // Still QUEUEABLE — a device that reconnects inside the window gets it.
    expect(defaultOfflinePolicy('system_cleanup_run')).toEqual({ kind: 'queue', deliverWithinMs: 15 * 60 * 1000 });
  });

  // #8729: "Force reboot now" must mean now. A queued force reboot that reached
  // a laptop hours later would force-close whatever the person there is
  // working on, so it gets the live_only window, not the 24 h power_state one.
  it('delivers force_reboot live-only, not on the 24 h power-state window', () => {
    expect(COMMAND_OFFLINE_POLICY_REGISTRY.force_reboot).toBe('live_only');
    expect(defaultOfflinePolicy('force_reboot')).toEqual({ kind: 'queue', deliverWithinMs: 15 * 60 * 1000 });
    expect(deliveryTtlMs('live_only')).toBeLessThan(deliveryTtlMs('power_state'));
  });

  it('live_only TTL is env-tunable with a one-minute floor', () => {
    vi.stubEnv('DEVICE_COMMAND_QUEUE_LIVE_ONLY_TTL_MINUTES', '5');
    expect(deliveryTtlMs('live_only')).toBe(5 * 60 * 1000);
    vi.stubEnv('DEVICE_COMMAND_QUEUE_LIVE_ONLY_TTL_MINUTES', '0');
    expect(deliveryTtlMs('live_only')).toBe(15 * 60 * 1000);
  });

  // #14130: verify_packages queues like patch_scan (a re-check can wait for the
  // device), repair_package like install_patches; both stay partner-trust gated.
  it('registers verify_packages and repair_package with the patch commands (#14130)', () => {
    expect(CommandTypes.VERIFY_PACKAGES).toBe('verify_packages');
    expect(CommandTypes.REPAIR_PACKAGE).toBe('repair_package');
    expect(EXPLICITLY_CLASSIFIED_COMMAND_TYPES).toContain('verify_packages');
    expect(EXPLICITLY_CLASSIFIED_COMMAND_TYPES).toContain('repair_package');
    expect(defaultOfflinePolicy('verify_packages')).toEqual(defaultOfflinePolicy(CommandTypes.PATCH_SCAN));
    expect(defaultOfflinePolicy('repair_package')).toEqual(defaultOfflinePolicy(CommandTypes.INSTALL_PATCHES));
    for (const type of ['verify_packages', 'repair_package']) {
      expect(GATED_COMMAND_TYPES).toContain(type);
      expect(LIFECYCLE_COMMAND_TYPES).not.toContain(type);
    }
  });

  it('registers notify_user as a standard queueable type and keeps it partner-trust gated (#8293)', () => {
    expect(Object.values(CommandTypes)).toContain('notify_user');
    expect(EXPLICITLY_CLASSIFIED_COMMAND_TYPES).toContain('notify_user');
    const policy = defaultOfflinePolicy('notify_user');
    expect(policy.kind).toBe('queue');
    expect(policy.kind === 'queue' && policy.deliverWithinMs).toBe(deliveryTtlMs('standard'));
    expect(GATED_COMMAND_TYPES).toContain('notify_user');
    expect(LIFECYCLE_COMMAND_TYPES).not.toContain('notify_user');
  });

  it('registers pam_request_notify as a short queueable type, partner-trust gated (#8928)', () => {
    expect(CommandTypes.PAM_REQUEST_NOTIFY).toBe('pam_request_notify');
    expect(EXPLICITLY_CLASSIFIED_COMMAND_TYPES).toContain('pam_request_notify');
    const policy = defaultOfflinePolicy('pam_request_notify');
    expect(policy.kind).toBe('queue');
    expect(policy.kind === 'queue' && policy.deliverWithinMs).toBe(deliveryTtlMs('short'));
    // Carries technician free text (the deny reason): operator content, so it
    // is GATED like notify_user and never a lifecycle type (decision T2).
    expect(GATED_COMMAND_TYPES).toContain('pam_request_notify');
    expect(LIFECYCLE_COMMAND_TYPES).not.toContain('pam_request_notify');
  });

  it('queues lock for an offline device for 15 minutes only, without joining the power-state barrier (#14375)', () => {
    // Owner ruling: a lock is only useful now. It waits 15 minutes for an
    // offline device and then expires, never 24 hours like reboot.
    expect(COMMAND_OFFLINE_POLICY_REGISTRY.lock).toBe('live_only');
    expect(defaultOfflinePolicy('lock')).toEqual({ kind: 'queue', deliverWithinMs: 15 * 60 * 1000 });
    expect(defaultOfflinePolicy('lock')).not.toEqual(defaultOfflinePolicy('reboot'));
    expect(EXPLICITLY_CLASSIFIED_COMMAND_TYPES).toContain('lock');
    // Lock is not a restart: it must not be held behind in-flight work, nor
    // hold other work, at claim.
    expect(POWER_STATE_BARRIER_TYPES.has('lock')).toBe(false);
    expect(RESTART_COMMAND_TYPES as readonly string[]).not.toContain('lock');
    // Same partner-trust class as reboot.
    expect(GATED_COMMAND_TYPES).toContain('lock');
    expect(GATED_COMMAND_TYPES).toContain('reboot');
    // Same claim-time authority re-check as reboot.
    expect(REVALIDATION_REQUIRED_TYPES.has('lock')).toBe(true);
  });

  it('registers the endpoint chat types as live (never queued for an offline device) (#8743)', () => {
    for (const type of ['chat_open', 'chat_message', 'chat_close']) {
      expect(Object.values(CommandTypes)).toContain(type);
      expect(EXPLICITLY_CLASSIFIED_COMMAND_TYPES).toContain(type);
      // A chat line delivered hours later, to whoever is signed in by then,
      // is worse than a refused send: offline is refused, never queued.
      expect(defaultOfflinePolicy(type)).toEqual({ kind: 'reject' });
    }
    // Operator content is partner-trust gated; closing carries none.
    expect(GATED_COMMAND_TYPES).toContain('chat_open');
    expect(GATED_COMMAND_TYPES).toContain('chat_message');
    expect(LIFECYCLE_COMMAND_TYPES).toContain('chat_close');
    expect(LIFECYCLE_COMMAND_TYPES).not.toContain('chat_open');
    expect(LIFECYCLE_COMMAND_TYPES).not.toContain('chat_message');
  });
});
