import { describe, expect, it } from 'vitest';
import { agentSupportsNetworkIsolation } from '@breeze/shared';
import { COMMAND_MIN_AGENT_VERSION, GUARDED_PROBES_MIN_AGENT_VERSION } from './commandMinVersion';
import { CommandTypes } from './commandTypes';
import { defaultOfflinePolicy, EXPLICITLY_CLASSIFIED_COMMAND_TYPES } from './commandOfflinePolicy';
import { COMMAND_RECONCILE_POLICY_REGISTRY } from './commandReconcilePolicy';
import { LIFECYCLE_COMMAND_TYPES, GATED_COMMAND_TYPES } from './partnerTrust';
describe('release command survives start version and trust gates', () => {
  it('registers queued release without a minimum version, including an older unsupported agent', () => {
    expect(agentSupportsNetworkIsolation('0.0.1', 0)).toBe(false);
    expect(CommandTypes).toHaveProperty('RELEASE_CONTAINMENT', 'release_containment');
    expect(COMMAND_MIN_AGENT_VERSION.release_containment).toBeUndefined();
    expect(defaultOfflinePolicy('release_containment').kind).toBe('queue');
    expect(EXPLICITLY_CLASSIFIED_COMMAND_TYPES.has('release_containment')).toBe(true);
    expect(LIFECYCLE_COMMAND_TYPES).toContain('release_containment');
    expect(GATED_COMMAND_TYPES).toContain('execute_containment');
  });

  it('registers the guarded discovery scan with a minimum version, a live offline class and a trust class (#12369)', () => {
    expect(COMMAND_MIN_AGENT_VERSION.network_discovery_guarded).toBeDefined();
    expect(defaultOfflinePolicy('network_discovery_guarded').kind).toBe('reject');
    expect(EXPLICITLY_CLASSIFIED_COMMAND_TYPES.has('network_discovery_guarded')).toBe(true);
    expect(GATED_COMMAND_TYPES).toContain('network_discovery_guarded');
  });

  it.each(['snmp_poll', 'network_ping', 'network_tcp_check', 'network_http_check', 'network_dns_check'])(
    'registers the guarded %s with a minimum version, a live offline class and the trust class of its base type (#12380)',
    (base) => {
      const type = `${base}_guarded`;
      expect(COMMAND_MIN_AGENT_VERSION[type]).toBe(GUARDED_PROBES_MIN_AGENT_VERSION);
      expect(COMMAND_MIN_AGENT_VERSION[base]).toBeUndefined();
      expect(defaultOfflinePolicy(type).kind).toBe('reject');
      expect(EXPLICITLY_CLASSIFIED_COMMAND_TYPES.has(type)).toBe(true);
      expect(COMMAND_RECONCILE_POLICY_REGISTRY[type]).toBe('leave');
      expect(GATED_COMMAND_TYPES).toContain(base);
      expect(GATED_COMMAND_TYPES).toContain(type);
    },
  );

  it('no released agent takes a guarded check yet', () => {
    expect(GUARDED_PROBES_MIN_AGENT_VERSION).toBe('999.0.0');
  });
});
