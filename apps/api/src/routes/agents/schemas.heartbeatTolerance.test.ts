import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { heartbeatSchema } from './schemas';

// Tolerant-heartbeat contract: optional informational fields that fail
// validation MUST drop silently. The heartbeat as a whole must still parse so
// the device stays "online" — only the bad field is missing from the parsed
// output. See schemas.ts header comment for the systemic rationale.

describe('heartbeatSchema — Layer A tolerance', () => {
  const minimal = {
    status: 'ok' as const,
    agentVersion: '0.65.15',
  };

  it('accepts a minimal valid heartbeat', () => {
    const result = heartbeatSchema.safeParse(minimal);
    expect(result.success).toBe(true);
  });

  it('keeps a well-formed helperInstallIssue code; a malformed one still reports an issue (#6925)', () => {
    const ok = heartbeatSchema.safeParse({ ...minimal, helperInstallIssue: 'awaiting_server_offer' });
    expect(ok.success).toBe(true);
    if (ok.success) expect(ok.data.helperInstallIssue).toBe('awaiting_server_offer');

    const absent = heartbeatSchema.safeParse(minimal);
    expect(absent.success).toBe(true);
    if (absent.success) expect(absent.data.helperInstallIssue).toBeUndefined();

    // Present but malformed must NOT collapse to "no issue": the route treats
    // absence as healthy and would clear a real stored issue.
    for (const bad of ['x'.repeat(51), 'Has Spaces', '<script>', 42]) {
      const r = heartbeatSchema.safeParse({ ...minimal, helperInstallIssue: bad });
      expect(r.success).toBe(true);
      if (r.success) expect(r.data.helperInstallIssue).toBe('unrecognized');
    }
  });

  it('keeps caller-verification readiness and drops a malformed report to absent (#6354 W02)', () => {
    const ok = heartbeatSchema.safeParse({ ...minimal, helperCapabilities: { callerVerify: true, usernames: ['alex'] } });
    expect(ok.success).toBe(true);
    if (ok.success) expect(ok.data.helperCapabilities).toEqual({ callerVerify: true, usernames: ['alex'] });

    for (const bad of [
      { callerVerify: 'yes', usernames: ['alex'] },
      { callerVerify: true, usernames: 'alex' },
      { callerVerify: true, usernames: [''] },
      { callerVerify: true, usernames: Array.from({ length: 33 }, (_, i) => `u${i}`) },
      'ready',
    ]) {
      const r = heartbeatSchema.safeParse({ ...minimal, helperCapabilities: bad });
      expect(r.success).toBe(true);
      if (r.success) expect(r.data.helperCapabilities).toBeUndefined();
    }
  });

  // #10190 W02 — helperCapabilities.promptHost: the live renderer observation.
  // Telemetry only: a malformed block drops to absent on its own and never
  // takes the caller-verification readiness beside it, or the beat, with it.
  describe('helperCapabilities.promptHost (#10190)', () => {
    const readiness = { callerVerify: true, usernames: ['alex'] };
    const good = { protocolVersion: 1, kinds: ['notice.info@1', 'restart.prompt@2'], rendererVersion: '0.2.0' };

    function parsePromptHost(promptHost: unknown) {
      const r = heartbeatSchema.safeParse({ ...minimal, helperCapabilities: { ...readiness, promptHost } });
      expect(r.success).toBe(true);
      if (!r.success) throw new Error('heartbeat rejected');
      expect(r.data.helperCapabilities?.callerVerify).toBe(true);
      expect(r.data.helperCapabilities?.usernames).toEqual(['alex']);
      return r.data.helperCapabilities?.promptHost;
    }

    it('keeps a well-formed report', () => {
      expect(parsePromptHost(good)).toEqual(good);
    });

    it('keeps a renderer that advertises no kinds (every W02 renderer)', () => {
      expect(parsePromptHost({ protocolVersion: 1, kinds: [], rendererVersion: '0.2.0' }))
        .toEqual({ protocolVersion: 1, kinds: [], rendererVersion: '0.2.0' });
    });

    it('accepts the limits exactly', () => {
      const kinds = Array.from({ length: 16 }, (_, i) => `notice.info@${i + 1}`);
      expect(parsePromptHost({ protocolVersion: 16, kinds, rendererVersion: 'v'.repeat(32) })).toEqual({
        protocolVersion: 16, kinds, rendererVersion: 'v'.repeat(32),
      });
      expect(parsePromptHost({ protocolVersion: 0, kinds: [], rendererVersion: '' })).toEqual({
        protocolVersion: 0, kinds: [], rendererVersion: '',
      });
    });

    it('drops an unknown additive key instead of the whole report (a newer agent)', () => {
      expect(parsePromptHost({ ...good, uiLocale: 'de-DE' })).toEqual(good);
    });

    it('is absent when the agent sends none (old agent)', () => {
      expect(parsePromptHost(undefined)).toBeUndefined();
      const r = heartbeatSchema.safeParse({ ...minimal, helperCapabilities: readiness });
      expect(r.success && r.data.helperCapabilities?.promptHost).toBeUndefined();
    });

    it.each([
      ['protocolVersion above 16', { ...good, protocolVersion: 17 }],
      ['negative protocolVersion', { ...good, protocolVersion: -1 }],
      ['fractional protocolVersion', { ...good, protocolVersion: 1.5 }],
      ['string protocolVersion', { ...good, protocolVersion: '1' }],
      ['missing protocolVersion', { kinds: good.kinds, rendererVersion: good.rendererVersion }],
      ['17 kinds', { ...good, kinds: Array.from({ length: 17 }, (_, i) => `notice.info@${i + 1}`) }],
      ['a bare kind (no version)', { ...good, kinds: ['notice.info'] }],
      ['an upper-case kind', { ...good, kinds: ['Notice.Info@1'] }],
      ['a kind with no namespace', { ...good, kinds: ['notice@1'] }],
      ['a four-digit version', { ...good, kinds: ['notice.info@1000'] }],
      ['a leading-zero version', { ...good, kinds: ['notice.info@01'] }],
      ['version 0', { ...good, kinds: ['notice.info@0'] }],
      ['kinds not an array', { ...good, kinds: 'notice.info@1' }],
      ['a non-string kind', { ...good, kinds: [1] }],
      ['rendererVersion of 33 code points', { ...good, rendererVersion: 'v'.repeat(33) }],
      ['numeric rendererVersion', { ...good, rendererVersion: 2 }],
      ['missing rendererVersion', { protocolVersion: 1, kinds: [] }],
      ['a string', 'assist'],
      ['null', null],
      ['an array', [good]],
    ])('drops %s to absent without failing the beat', (_label, promptHost) => {
      expect(parsePromptHost(promptHost)).toBeUndefined();
    });
  });

  // Agents from #8618 W1 send a bounded `watchdogInstall` object; since W2
  // (#8620) the API ingests it. The wire field is z.unknown(), so a beat
  // carrying it — well-formed or not — is always accepted and the value is
  // handed to parseWatchdogInstall untouched (see the dedicated block below).
  it('accepts every watchdogInstall shape an agent can send (#8619, #8620)', () => {
    for (const watchdogInstall of [
      { state: 'gave_up', attempts: 8, lastAttemptAt: '2026-10-12T12:00:00Z', lastErrorClass: 'signature' },
      { state: 'retrying' },
      'garbage',
      { state: 'x'.repeat(500), attempts: 1e9 },
    ]) {
      const r = heartbeatSchema.safeParse({ ...minimal, watchdogInstall });
      expect(r.success).toBe(true);
      if (r.success) expect((r.data as Record<string, unknown>).watchdogInstall).toEqual(watchdogInstall);
    }
  });

  it('drops malformed PAM reconciliation telemetry independently', () => {
    const result = heartbeatSchema.safeParse({
      ...minimal,
      securityCapabilities: {
        peripheralPolicyProtocolVersion: 2,
        pamLifetimeProtocolVersion: 2,
        pamReconciliation: {
          unresolvedCount: -1,
          quarantinedCount: 'one',
          awaitingAcknowledgementCount: 0,
          receivedObservationPendingCount: -1,
          blockingReason: 'not_a_protocol_reason',
        },
      },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.securityCapabilities?.peripheralPolicyProtocolVersion).toBe(2);
    expect(result.data.securityCapabilities?.pamLifetimeProtocolVersion).toBe(2);
    expect(result.data.securityCapabilities?.pamReconciliation).toBeUndefined();
  });

  it('tolerates an unknown capability key from a newer agent without dropping its siblings (#8615)', () => {
    // Agents from heartbeat retain-state W1 advertise
    // securityCapabilities.retainStateProtocolVersion before any API knows the
    // key. The beat must still parse AND the known sibling capabilities must
    // survive: if this object were ever made .strict(), its .catch(undefined)
    // would silently drop every capability (fleet-wide desktop refusals)
    // instead of 400-ing, so success alone is not enough.
    const result = heartbeatSchema.safeParse({
      ...minimal,
      securityCapabilities: {
        revocationLeaseProtocolVersion: 1,
        consentPromptProtocolVersion: 2,
        retainStateProtocolVersion: 1,
      },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.securityCapabilities?.revocationLeaseProtocolVersion).toBe(1);
    expect(result.data.securityCapabilities?.consentPromptProtocolVersion).toBe(2);
  });

  it('parses retainStateProtocolVersion tolerantly: a valid 1 survives, a malformed one is dropped without a 400 (#8616)', () => {
    const valid = heartbeatSchema.safeParse({
      ...minimal,
      securityCapabilities: { consentPromptProtocolVersion: 2, retainStateProtocolVersion: 1 },
    });
    expect(valid.success).toBe(true);
    if (!valid.success) return;
    expect(valid.data.securityCapabilities?.retainStateProtocolVersion).toBe(1);

    for (const bad of ['x', '1', true, 1.5, { v: 1 }, [1]]) {
      const result = heartbeatSchema.safeParse({
        ...minimal,
        securityCapabilities: { consentPromptProtocolVersion: 2, retainStateProtocolVersion: bad },
      });
      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.data.securityCapabilities?.retainStateProtocolVersion).toBeUndefined();
      // A bad value drops only its own key, never the sibling capabilities.
      expect(result.data.securityCapabilities?.consentPromptProtocolVersion).toBe(2);
    }
  });

  it('accepts a valid rollback observation and drops a malformed optional one', () => {
    const valid = heartbeatSchema.safeParse({
      ...minimal,
      rollbackObservation: {
        schemaVersion: 1,
        observationId: 'a'.repeat(64),
        rollbackId: '10000000-0000-4000-8000-000000000001',
        deviceId: '20000000-0000-4000-8000-000000000002',
        phase: 'restart_requested',
        currentVersion: '2.0.0',
        componentVersions: { agent: '1.9.0' },
        observedAt: '2026-08-25T12:00:00Z',
      },
    });
    expect(valid.success).toBe(true);
    if (valid.success) expect(valid.data.rollbackObservation?.phase).toBe('restart_requested');

    const malformed = heartbeatSchema.safeParse({
      ...minimal,
      rollbackObservation: { schemaVersion: 1, phase: 'made_up' },
    });
    expect(malformed.success).toBe(true);
    if (malformed.success) expect(malformed.data.rollbackObservation).toBeUndefined();
  });

  it('accepts a bounded rollback component inventory and drops malformed inventory', () => {
    const valid = heartbeatSchema.safeParse({
      ...minimal,
      rollbackComponentVersions: {
        agent: '2.0.0', helper: '2.0.0', 'user-helper': '2.0.0', watchdog: '2.0.0', backup: '2.0.0',
      },
    });
    expect(valid.success).toBe(true);
    if (valid.success) expect(valid.data.rollbackComponentVersions?.helper).toBe('2.0.0');

    const malformed = heartbeatSchema.safeParse({
      ...minimal,
      rollbackComponentVersions: { agent: '2.0.0', unknown: '2.0.0' },
    });
    expect(malformed.success).toBe(true);
    if (malformed.success) expect(malformed.data.rollbackComponentVersions).toBeUndefined();
  });

  it('keeps an inventory that names only the components installed on the device', () => {
    // The agent leaves out a component that is not installed (no Assist, no
    // user helper on macOS/Linux). Such an inventory is complete, not malformed.
    for (const inventory of [
      { agent: '2.0.0' },
      { agent: '2.0.0', watchdog: '2.0.0', backup: '2.0.0' },
      { agent: '2.0.0', helper: '2.0.0', 'user-helper': '2.0.0' },
    ]) {
      const parsed = heartbeatSchema.safeParse({ ...minimal, rollbackComponentVersions: inventory });
      expect(parsed.success).toBe(true);
      if (parsed.success) expect(parsed.data.rollbackComponentVersions).toEqual(inventory);
    }
  });

  it('parses a full battery snapshot (#2142)', () => {
    const result = heartbeatSchema.safeParse({
      ...minimal,
      battery: {
        present: true,
        percent: 42.5,
        chargingState: 'discharging',
        pluggedIn: false,
        timeRemainingMinutes: 90,
      },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.battery).toMatchObject({ present: true, percent: 42.5, chargingState: 'discharging' });
  });

  it('drops an out-of-range battery percent but keeps the rest of the snapshot', () => {
    const result = heartbeatSchema.safeParse({
      ...minimal,
      battery: { present: true, percent: 250, chargingState: 'charging' },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    // 250 > 100 fails the range check → dropped via .catch; present/state survive.
    expect(result.data.battery?.percent).toBeUndefined();
    expect(result.data.battery?.present).toBe(true);
    expect(result.data.battery?.chargingState).toBe('charging');
  });

  it('drops the whole battery object when the required present field is missing', () => {
    const result = heartbeatSchema.safeParse({
      ...minimal,
      // `present` is required with no .catch, so the object collapses to
      // undefined via the outer .catch rather than 400-ing the heartbeat.
      battery: { percent: 80, chargingState: 'charging' },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.battery).toBeUndefined();
  });

  it('drops an unknown chargingState enum value rather than rejecting', () => {
    const result = heartbeatSchema.safeParse({
      ...minimal,
      battery: { present: true, chargingState: 'supercharging' },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.battery?.chargingState).toBeUndefined();
    expect(result.data.battery?.present).toBe(true);
  });

  it('drops oversized macAddress in currentIPs instead of rejecting heartbeat', () => {
    const payload = {
      ...minimal,
      ipHistoryUpdate: {
        currentIPs: [
          {
            interfaceName: 'eth0',
            ipAddress: '10.0.0.1',
            // 100 chars, well past the 64-char informational cap.
            macAddress: 'A'.repeat(100),
          },
        ],
      },
    };

    const result = heartbeatSchema.safeParse(payload);
    expect(result.success).toBe(true);
    if (!result.success) return;

    // The bad macAddress drops to undefined; the rest of the IP record is
    // preserved. Heartbeat parses, server applies the IP-history update
    // without the oversized MAC.
    const entry = result.data.ipHistoryUpdate?.currentIPs?.[0];
    expect(entry?.interfaceName).toBe('eth0');
    expect(entry?.ipAddress).toBe('10.0.0.1');
    expect(entry?.macAddress).toBeUndefined();
  });

  it('drops currentIPs array when an element has invalid required ipAddress', () => {
    const payload = {
      ...minimal,
      ipHistoryUpdate: {
        currentIPs: [
          {
            interfaceName: 'eth0',
            ipAddress: 'not-an-ip',
          },
        ],
      },
    };

    const result = heartbeatSchema.safeParse(payload);
    expect(result.success).toBe(true);
    if (!result.success) return;
    // Array catches to undefined when a required inner field is invalid.
    expect(result.data.ipHistoryUpdate?.currentIPs).toBeUndefined();
  });

  it('keeps macAddress when within 64-char limit (covers pseudo-interfaces)', () => {
    // A 35-char tunnel-form MAC from a Windows pseudo-interface should pass
    // through unchanged — this was the original incident's regression test.
    const payload = {
      ...minimal,
      ipHistoryUpdate: {
        currentIPs: [
          {
            interfaceName: 'isatap.{guid}',
            ipAddress: '10.0.0.1',
            macAddress: 'AA-BB-CC-DD-EE-FF-AA-BB-CC-DD-EE-FF',
          },
        ],
      },
    };

    const result = heartbeatSchema.safeParse(payload);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.ipHistoryUpdate?.currentIPs?.[0]?.macAddress).toBe(
      'AA-BB-CC-DD-EE-FF-AA-BB-CC-DD-EE-FF',
    );
  });

  it('drops oversized lastUser instead of rejecting', () => {
    const payload = {
      ...minimal,
      lastUser: 'x'.repeat(500),
    };

    const result = heartbeatSchema.safeParse(payload);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.lastUser).toBeUndefined();
  });

  // Backup helper protocols: a number is the helper's answer, an explicit
  // null is "the agent could not ask its helper" (kept distinct from absent,
  // which an older agent sends), anything else malformed reads as absent.
  it.each([
    { name: 'numbers', value: 1, expected: 1 },
    { name: 'a real 0', value: 0, expected: 0 },
    { name: 'explicit null (unknown)', value: null, expected: null },
    { name: 'a string', value: '1', expected: undefined },
    { name: 'a fraction', value: 1.5, expected: undefined },
    { name: 'an object', value: { v: 1 }, expected: undefined },
  ])('keeps the backup helper protocol fields apart: $name', ({ value, expected }) => {
    const result = heartbeatSchema.safeParse({
      ...minimal,
      backupReadProtocolVersion: value,
      backupIntegrityProtocolVersion: value,
      backupWriteProtocolVersion: value,
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    for (const field of ['backupReadProtocolVersion', 'backupIntegrityProtocolVersion', 'backupWriteProtocolVersion'] as const) {
      expect(result.data[field]).toBe(expected);
    }
    const absent = heartbeatSchema.safeParse(minimal);
    expect(absent.success && absent.data.backupWriteProtocolVersion).toBeUndefined();
  });

  it('drops oversized helperVersion instead of rejecting', () => {
    const payload = {
      ...minimal,
      helperVersion: 'v'.repeat(50),
    };

    const result = heartbeatSchema.safeParse(payload);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.helperVersion).toBeUndefined();
  });

  it('drops oversized watchdogVersion instead of rejecting (#1802)', () => {
    const payload = {
      ...minimal,
      watchdogVersion: 'v'.repeat(50),
    };

    const result = heartbeatSchema.safeParse(payload);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.watchdogVersion).toBeUndefined();
  });

  it('drops bad osBuild instead of rejecting', () => {
    const payload = {
      ...minimal,
      osBuild: 'b'.repeat(500),
    };

    const result = heartbeatSchema.safeParse(payload);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.osBuild).toBeUndefined();
  });

  it('drops malformed tccPermissions (missing required inner) instead of rejecting', () => {
    const payload = {
      ...minimal,
      tccPermissions: {
        // missing required booleans
        checkedAt: '2026-05-21T06:00:00+00:00',
      },
    };

    const result = heartbeatSchema.safeParse(payload);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.tccPermissions).toBeUndefined();
  });

  it('drops oversized interfaceStats names', () => {
    const payload = {
      ...minimal,
      metrics: {
        cpuPercent: 5,
        ramPercent: 50,
        ramUsedMb: 4096,
        diskPercent: 30,
        diskUsedGb: 100,
        interfaceStats: [
          {
            // empty name violates min(1)
            name: '',
            inBytesPerSec: 0,
            outBytesPerSec: 0,
            inBytes: 0,
            outBytes: 0,
            inPackets: 0,
            outPackets: 0,
            inErrors: 0,
            outErrors: 0,
          },
        ],
      },
    };

    const result = heartbeatSchema.safeParse(payload);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.metrics?.interfaceStats).toBeUndefined();
  });

  it('rejects when REQUIRED top-level fields are missing (status)', () => {
    const payload = { agentVersion: '0.65.15' };
    const result = heartbeatSchema.safeParse(payload);
    expect(result.success).toBe(false);
  });

  it('rejects when REQUIRED top-level fields are wrong type (status)', () => {
    const payload = { status: 'banana', agentVersion: '0.65.15' };
    const result = heartbeatSchema.safeParse(payload);
    expect(result.success).toBe(false);
  });

  it('keeps required metrics fields strict when metrics block is present', () => {
    const payload = {
      ...minimal,
      metrics: {
        // missing cpuPercent (required)
        ramPercent: 50,
        ramUsedMb: 4096,
        diskPercent: 30,
        diskUsedGb: 100,
      },
    };
    const result = heartbeatSchema.safeParse(payload);
    expect(result.success).toBe(false);
  });
});

// Learned networks (#12369, contract C1): the report is parsed by the learner, report-locally, so the heartbeat
// schema hands it over untouched and a malformed one never rejects the beat.
describe('heartbeatSchema — networkAttachmentsV1', () => {
  const minimal = { status: 'ok' as const, agentVersion: '0.65.15' };

  it('passes networkAttachmentsV1 through untouched, even when malformed', () => {
    for (const v of [{ epoch: 'x' }, 'junk', 7, null, { epoch: '9f2c1e7ab4d04c11', attachments: [], extra: true }]) {
      expect(heartbeatSchema.parse({ ...minimal, networkAttachmentsV1: v }).networkAttachmentsV1).toEqual(v);
    }
  });

  it('leaves the key absent when the beat carries none', () => {
    expect('networkAttachmentsV1' in heartbeatSchema.parse(minimal)).toBe(false);
  });
});

describe('heartbeatSchema — versioned agent health tolerance', () => {
  const minimal = {
    status: 'ok' as const,
    agentVersion: '0.65.15',
  };
  const validHealth = {
    schemaVersion: 1 as const,
    deviceId: '11111111-1111-4111-8111-111111111111',
    agentVersion: '0.65.15',
    overall: 'warning' as const,
    metricsAvailable: true,
    components: {
      metrics: { state: 'warning' as const, reason: 'collector delayed' },
      commandLoop: { state: 'healthy' as const },
    },
    observedAt: '2026-08-24T12:34:56.789Z',
  };

  it('accepts omission and strips the current unversioned health map', () => {
    const omitted = heartbeatSchema.parse(minimal);
    const legacy = heartbeatSchema.parse({
      ...minimal,
      healthStatus: { status: 'healthy', components: { metrics: 'healthy' } },
    });

    expect(omitted.healthStatus).toBeUndefined();
    expect(legacy.healthStatus).toBeUndefined();
  });

  it('retains every bounded v1 field including an optional wire device id', () => {
    const parsed = heartbeatSchema.parse({ ...minimal, healthStatus: validHealth });
    expect(parsed.healthStatus).toEqual(validHealth);
  });

  it.each([
    ['unknown schema', { ...validHealth, schemaVersion: 2 }],
    ['non-object components', { ...validHealth, components: [] }],
    ['invalid component state', { ...validHealth, components: { metrics: { state: 'degraded' } } }],
    ['bad observedAt', { ...validHealth, observedAt: 'yesterday' }],
    ['oversized component name', { ...validHealth, components: { ['x'.repeat(101)]: { state: 'error' } } }],
    ['oversized reason', { ...validHealth, components: { metrics: { state: 'error', reason: 'x'.repeat(513) } } }],
    ['too many components', {
      ...validHealth,
      components: Object.fromEntries(Array.from({ length: 101 }, (_, index) => [
        `component-${index}`,
        { state: 'healthy' },
      ])),
    }],
    ['unsupported top-level member', { ...validHealth, userHelpers: { status: 'healthy' } }],
  ])('drops %s without rejecting reachability', (_label, healthStatus) => {
    const parsed = heartbeatSchema.safeParse({ ...minimal, healthStatus });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.healthStatus).toBeUndefined();
  });

  it('keeps unrelated heartbeat fields strict', () => {
    expect(heartbeatSchema.safeParse({ agentVersion: '0.65.15', healthStatus: validHealth }).success).toBe(false);
  });
});

// signedInUpns degrades at FIELD level (.catch([])): a violating UPN list must
// cost only the UPNs, never the whole onedriveDeviceState block — the block
// carries mounted/drift/KFM state whose silent loss leaves stale rows that
// graph_group tagging keeps consuming.
describe('heartbeatSchema — onedriveDeviceState signedInUpns bounds', () => {
  const minimal = { status: 'ok' as const, agentVersion: '0.65.15' };
  const state = (signedInUpns: unknown) => ({
    ...minimal,
    onedriveDeviceState: {
      signedIn: true,
      filesOnDemandOn: true,
      kfmFolderStates: { Desktop: 'redirected' },
      mountedLibraries: ['C:\\x'],
      entitledLibraries: ['lib-1'],
      driftEntries: [],
      signedInUpns,
    },
  });
  const parseState = (signedInUpns: unknown) => {
    const result = heartbeatSchema.safeParse(state(signedInUpns));
    expect(result.success).toBe(true);
    return (result as { success: true; data: { onedriveDeviceState?: { signedInUpns: string[]; mountedLibraries: string[] } } }).data.onedriveDeviceState;
  };

  it('keeps exactly 16 UPNs (the cap the agent mirrors)', () => {
    const upns = Array.from({ length: 16 }, (_, i) => `u${i}@c.com`);
    const parsed = parseState(upns);
    expect(parsed?.signedInUpns).toEqual(upns);
  });

  it('17 UPNs → field degrades to [], the rest of the state block survives', () => {
    const parsed = parseState(Array.from({ length: 17 }, (_, i) => `u${i}@c.com`));
    expect(parsed?.signedInUpns).toEqual([]);
    expect(parsed?.mountedLibraries).toEqual(['C:\\x']);
  });

  it('an oversized (>320 char) UPN → field degrades to [], block survives', () => {
    const parsed = parseState([`${'a'.repeat(321)}@c.com`]);
    expect(parsed?.signedInUpns).toEqual([]);
    expect(parsed?.mountedLibraries).toEqual(['C:\\x']);
  });

  it('non-array → field degrades to [], block survives', () => {
    const parsed = parseState('not-an-array');
    expect(parsed?.signedInUpns).toEqual([]);
    expect(parsed?.mountedLibraries).toEqual(['C:\\x']);
  });

  it('omitted → defaults to [] (Phase 3 agents), block survives', () => {
    const result = heartbeatSchema.safeParse({
      ...minimal,
      onedriveDeviceState: {
        signedIn: false,
        filesOnDemandOn: false,
      },
    });
    expect(result.success).toBe(true);
    expect((result as { success: true; data: { onedriveDeviceState?: { signedInUpns: string[] } } }).data.onedriveDeviceState?.signedInUpns).toEqual([]);
  });
});

// Each list, map and string of onedriveDeviceState is bounded: a field over its
// bound degrades alone (a map or list to null, stored as unknown; the version to
// none), and the rest of the state block is kept. A report at every bound keeps everything.
describe('heartbeatSchema — onedriveDeviceState field bounds', () => {
  const minimal = { status: 'ok' as const, agentVersion: '0.65.15' };
  const folders = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`F${i}`, 'redirected']));
  const strings = (n: number, length = 8) => Array.from({ length: n }, (_, i) => `${i}`.padStart(length, 'x'));
  const drift = (n: number) => Array.from({ length: n }, (_, i) => ({ libraryId: `lib-${i}`, displayName: `Library ${i}`, reason: 'not_mounted' }));
  const report = {
    signedIn: true,
    filesOnDemandOn: true,
    oneDriveVersion: '24.1.0.1',
    kfmFolderStates: { Desktop: 'redirected', Documents: 'not_redirected', Pictures: 'unknown' },
    mountedLibraries: ['C:\\Users\\u\\Contoso\\Finance'],
    entitledLibraries: ['lib-1'],
    driftEntries: [{ libraryId: 'lib-2', displayName: 'HR', reason: 'not_mounted' }],
    signedInUpns: ['u@contoso.com'],
  };
  type State = typeof report;
  const parse = (overrides: Record<string, unknown>): State => {
    const result = heartbeatSchema.safeParse({ ...minimal, onedriveDeviceState: { ...report, ...overrides } });
    expect(result.success).toBe(true);
    const state = (result as { success: true; data: { onedriveDeviceState?: State } }).data.onedriveDeviceState;
    expect(state, 'the state block is kept').toBeDefined();
    return state!;
  };
  const rest = (state: State, field: keyof State) => {
    const { [field]: _dropped, ...kept } = state;
    const { [field]: _reported, ...expected } = report;
    return { kept, expected };
  };

  it('keeps a report at every bound', () => {
    const atBound = {
      oneDriveVersion: 'v'.repeat(64),
      kfmFolderStates: { ...folders(63), ['n'.repeat(256)]: 's'.repeat(64) },
      mountedLibraries: [...strings(19_999), 'm'.repeat(1024)],
      entitledLibraries: [...strings(999), 'e'.repeat(1024)],
      driftEntries: [
        ...drift(999),
        Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`${i}`.padStart(64, 'k'), 'd'.repeat(1024)])),
      ],
    };
    expect(parse(atBound)).toEqual({ ...report, ...atBound });
  });

  const oversized: Array<[keyof State, unknown, unknown]> = [
    ['oneDriveVersion', 'v'.repeat(65), undefined],
    ['kfmFolderStates', folders(65), null],
    ['kfmFolderStates', { Desktop: 's'.repeat(65) }, null],
    ['kfmFolderStates', { ['n'.repeat(257)]: 'redirected' }, null],
    ['kfmFolderStates', ['Desktop'], null],
    ['mountedLibraries', strings(20_001), null],
    ['mountedLibraries', ['m'.repeat(1025)], null],
    ['entitledLibraries', strings(1001), null],
    ['entitledLibraries', ['e'.repeat(1025)], null],
    ['driftEntries', drift(1001), null],
    ['driftEntries', [{ libraryId: 'l'.repeat(1025) }], null],
    ['driftEntries', [{ ['k'.repeat(65)]: 'x' }], null],
    ['driftEntries', [Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, 'x']))], null],
    ['driftEntries', [{ libraryId: { nested: 'x'.repeat(10_000) } }], null],
  ];
  it.each(oversized)('%s over its bound is dropped alone (a map or list as null: unknown); the rest of the report is kept', (field, value, dropped) => {
    const state = parse({ [field]: value });
    expect(state[field]).toEqual(dropped);
    const { kept, expected } = rest(state, field);
    expect(kept).toEqual(expected);
  });
});

// uint64Counter guards the cumulative byte/packet counters against v4's new
// z.number().int() 2^53 cap. The agent emits Go uint64 counters (bigint columns)
// that exceed 2^53 on busy/long-uptime hosts; a revert to .int() would, via the
// .catch(undefined)/array-catch guards, SILENTLY drop them. These boundary tests
// lock that in — no existing test exercises a value above 2^53.
describe('heartbeatSchema — large uint64 counters (v4 .int() 2^53 cap)', () => {
  const minimal = { status: 'ok' as const, agentVersion: '0.65.15' };
  const BIG = 18_014_398_509_481_984; // 2^54, above Number.MAX_SAFE_INTEGER (2^53)
  const baseMetrics = { cpuPercent: 5, ramPercent: 50, ramUsedMb: 4096, diskPercent: 30, diskUsedGb: 100 };

  it('accepts cumulative byte/packet counters above 2^53 and preserves them', () => {
    const result = heartbeatSchema.safeParse({
      ...minimal,
      metrics: {
        ...baseMetrics,
        networkInBytes: BIG,
        diskReadBytes: BIG,
        interfaceStats: [
          { name: 'eth0', inBytesPerSec: 0, outBytesPerSec: 0, inBytes: BIG, outBytes: BIG, inPackets: BIG, outPackets: 0, inErrors: 0, outErrors: 0 },
        ],
      },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.metrics?.networkInBytes).toBe(BIG);
    expect(result.data.metrics?.diskReadBytes).toBe(BIG);
    // If inBytes/inPackets were still .int(), the whole interface object would
    // fail and the array .catch would drop interfaceStats entirely.
    expect(result.data.metrics?.interfaceStats?.[0]?.inBytes).toBe(BIG);
    expect(result.data.metrics?.interfaceStats?.[0]?.inPackets).toBe(BIG);
  });

  it('still drops a fractional byte counter (refine integer check intact)', () => {
    const result = heartbeatSchema.safeParse({ ...minimal, metrics: { ...baseMetrics, networkInBytes: 1.5 } });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.metrics?.networkInBytes).toBeUndefined();
  });
});

// #1121 — the watchdogState collapse premise: a corrupted (non-string) value
// must drop to undefined rather than 400 the heartbeat. The route-side
// observability for this collapse is detectWatchdogStateCollapse in
// heartbeat.ts (unit-tested in heartbeat.test.ts).
describe('heartbeatSchema — watchdogState .catch collapse (#1121)', () => {
  const minimal = { status: 'ok' as const, agentVersion: '0.65.15' };

  it('corrupted watchdogState (number) collapses to undefined, heartbeat still parses', () => {
    const result = heartbeatSchema.safeParse({
      ...minimal,
      role: 'watchdog',
      watchdogState: 42,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.watchdogState).toBeUndefined();
    }
  });

  it('valid FAILOVER passes through untouched', () => {
    const result = heartbeatSchema.safeParse({
      ...minimal,
      role: 'watchdog',
      watchdogState: 'FAILOVER',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.watchdogState).toBe('FAILOVER');
    }
  });
});

describe('heartbeatSchema — agentRuntime gauges (#2389)', () => {
  const minimal = {
    status: 'ok' as const,
    agentVersion: '0.95.0',
  };

  const validRuntime = {
    heapAllocBytes: 12_345_678,
    heapInuseBytes: 23_456_789,
    heapReleasedBytes: 1_048_576,
    sysBytes: 99_999_999,
    numGc: 42,
    goroutines: 87,
  };

  it('parses a full agentRuntime snapshot', () => {
    const result = heartbeatSchema.safeParse({ ...minimal, agentRuntime: validRuntime });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.agentRuntime).toEqual(validRuntime);
  });

  it('accepts gauge values above 2^53 (uint64 counters from a big process)', () => {
    const result = heartbeatSchema.safeParse({
      ...minimal,
      agentRuntime: { ...validRuntime, sysBytes: 2 ** 60 },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.agentRuntime?.sysBytes).toBe(2 ** 60);
  });

  it('drops the whole agentRuntime object on a negative gauge rather than rejecting', () => {
    const result = heartbeatSchema.safeParse({
      ...minimal,
      agentRuntime: { ...validRuntime, heapAllocBytes: -5 },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.agentRuntime).toBeUndefined();
  });

  it('drops the whole agentRuntime object when a required gauge is missing', () => {
    const { goroutines: _omitted, ...partial } = validRuntime;
    const result = heartbeatSchema.safeParse({ ...minimal, agentRuntime: partial });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.agentRuntime).toBeUndefined();
  });

  it('heartbeat without agentRuntime (old agent) still parses', () => {
    const result = heartbeatSchema.safeParse(minimal);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.agentRuntime).toBeUndefined();
  });

  // Worker-pool wedge gauges (#2400) ride the same agentRuntime object.
  it('parses agentRuntime with wedge gauges (commandsInFlight/commandsOverdue)', () => {
    const result = heartbeatSchema.safeParse({
      ...minimal,
      agentRuntime: { ...validRuntime, commandsInFlight: 3, commandsOverdue: 1 },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.agentRuntime?.commandsInFlight).toBe(3);
    expect(result.data.agentRuntime?.commandsOverdue).toBe(1);
  });

  it('agentRuntime without wedge gauges (pre-#2400 agent) still parses whole', () => {
    const result = heartbeatSchema.safeParse({ ...minimal, agentRuntime: validRuntime });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.agentRuntime).toBeDefined();
    expect(result.data.agentRuntime?.commandsInFlight).toBeUndefined();
    expect(result.data.agentRuntime?.commandsOverdue).toBeUndefined();
  });

  it('drops only the bad wedge gauge, keeping the rest of agentRuntime', () => {
    const result = heartbeatSchema.safeParse({
      ...minimal,
      agentRuntime: { ...validRuntime, commandsInFlight: -2, commandsOverdue: 1 },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.agentRuntime).toBeDefined();
    expect(result.data.agentRuntime?.commandsInFlight).toBeUndefined();
    expect(result.data.agentRuntime?.commandsOverdue).toBe(1);
    expect(result.data.agentRuntime?.goroutines).toBe(validRuntime.goroutines);
  });
});

// desktopAccess.reason forward-compat: the Linux agent (Task 12) emits
// no_display_session / wayland_unsupported / x11_connect_failed today, with
// x11_auth_failed reserved for a future emitter. All four must round-trip
// through the enum; an unrecognized reason must degrade to undefined via
// .catch(undefined) rather than dropping the whole desktopAccess object.
describe('desktopAccess Linux reasons', () => {
  const base = {
    status: 'ok' as const,
    agentVersion: '0.65.15',
    desktopAccess: {
      mode: 'unavailable' as const,
      loginUiReachable: false,
      virtualDisplayReady: false,
      checkedAt: '2026-07-17T00:00:00.000Z',
    },
  };

  it.each(['no_display_session', 'wayland_unsupported', 'x11_connect_failed', 'x11_auth_failed'])(
    'accepts Linux reason %s',
    (reason) => {
      const parsed = heartbeatSchema.parse({
        ...base,
        desktopAccess: { ...base.desktopAccess, reason },
      });
      expect(parsed.desktopAccess?.reason).toBe(reason);
    },
  );

  it('keeps the object but drops an unknown reason (forward-compat)', () => {
    const parsed = heartbeatSchema.parse({
      ...base,
      desktopAccess: { ...base.desktopAccess, reason: 'totally_new_reason' },
    });
    expect(parsed.desktopAccess).toBeDefined();
    expect(parsed.desktopAccess?.reason).toBeUndefined();
  });
});

// #4072 — agentEdition is offer-load-bearing: a reported edition is the
// capability signal agentAcceptsServedEdition keys on, and a value swallowed
// at this layer makes the agent look silent (offers withheld from ≥0.105.0
// builds on a hosted server). Pin both directions of the wire contract here,
// where the REAL schema runs (heartbeat.test.ts stubs the validator).
describe('heartbeatSchema — agentEdition passthrough (#4072)', () => {
  const minimal = {
    status: 'ok' as const,
    agentVersion: '0.109.0',
  };

  it.each(['self-host', 'hosted'] as const)('passes agentEdition %s through parse', (edition) => {
    const result = heartbeatSchema.safeParse({ ...minimal, agentEdition: edition });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.agentEdition).toBe(edition);
  });

  it('coerces an unknown edition to undefined WITHOUT rejecting the heartbeat (future edition must degrade to silent)', () => {
    const result = heartbeatSchema.safeParse({ ...minimal, agentEdition: 'enterprise' });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.agentEdition).toBeUndefined();
  });
});

// ---------------------------------------------------------------------
// #3207 W5 — scheduled-restart status
// ---------------------------------------------------------------------

describe('heartbeatSchema — rebootStatus (#3207 W5)', () => {
  const minimal = {
    status: 'ok' as const,
    agentVersion: '0.65.15',
  };
  const SCHEDULED_AT = '2026-09-02T13:00:00.000Z';

  function parse(rebootStatus: unknown) {
    const result = heartbeatSchema.safeParse(
      rebootStatus === undefined ? minimal : { ...minimal, rebootStatus },
    );
    expect(result.success).toBe(true);
    if (!result.success) throw new Error('unreachable');
    return result.data;
  }

  it('accepts a full snapshot', () => {
    const data = parse({
      scheduledAt: SCHEDULED_AT,
      deadline: '2026-09-02T16:00:00.000Z',
      source: 'patch_job',
      deferralsUsed: 1,
      maxDeferrals: 3,
    });
    expect(data.rebootStatus).toEqual({
      scheduledAt: SCHEDULED_AT,
      deadline: '2026-09-02T16:00:00.000Z',
      source: 'patch_job',
      deferralsUsed: 1,
      maxDeferrals: 3,
    });
  });

  it('keeps null distinguishable from absent', () => {
    // This is the whole reason the field is `.nullish()` and not `.optional()`:
    // absent means "no news" (a pre-#3207 agent) and must leave the console's
    // stored view alone, while null means "nothing is scheduled any more" and
    // must clear it. Collapsing the two silently strands a cancelled restart on
    // the device page forever.
    const explicitNull = parse(null);
    expect(explicitNull.rebootStatus).toBeNull();

    const absent = parse(undefined);
    expect(Object.hasOwn(absent, 'rebootStatus')).toBe(false);
  });

  it('drops the whole snapshot when scheduledAt is malformed', () => {
    // scheduledAt anchors the snapshot: storing a restart with no time is worse
    // than storing nothing. The rest of the heartbeat must still parse.
    const data = parse({ scheduledAt: 'not-a-date', deferralsUsed: 1 });
    expect(data.rebootStatus).toBeUndefined();
    expect(data.status).toBe('ok');
  });

  it('drops the whole snapshot when scheduledAt is missing', () => {
    const data = parse({ source: 'patch_job', deferralsUsed: 1 });
    expect(data.rebootStatus).toBeUndefined();
  });

  it('drops a source outside the bounded token pattern, keeping the schedule', () => {
    // The source is echoed back by the agent and rendered in the console, so a
    // markup- or newline-bearing value must never reach the column. Dropping
    // only that member keeps the restart itself visible.
    for (const source of ['<script>alert(1)</script>', 'Patch Job', 'a'.repeat(33), '']) {
      const data = parse({ scheduledAt: SCHEDULED_AT, source });
      expect(data.rebootStatus?.scheduledAt).toBe(SCHEDULED_AT);
      expect(data.rebootStatus?.source).toBeUndefined();
    }
  });

  it('accepts every source a server-side producer actually sends', () => {
    for (const source of ['patch_job', 'maintenance_window', 'manual']) {
      const data = parse({ scheduledAt: SCHEDULED_AT, source });
      expect(data.rebootStatus?.source).toBe(source);
    }
  });

  it('drops out-of-range or non-integer deferral counters independently', () => {
    for (const bad of [99, -1, 1.5, 'lots']) {
      const data = parse({ scheduledAt: SCHEDULED_AT, deferralsUsed: bad, maxDeferrals: bad });
      expect(data.rebootStatus?.scheduledAt).toBe(SCHEDULED_AT);
      expect(data.rebootStatus?.deferralsUsed).toBeUndefined();
      expect(data.rebootStatus?.maxDeferrals).toBeUndefined();
    }
  });

  it('keeps a zero deferral budget rather than treating it as absent', () => {
    // 0 means "this restart cannot be postponed" and NULL means "this agent
    // predates deferral reporting"; a falsy guard anywhere in the chain would
    // collapse the two.
    const data = parse({ scheduledAt: SCHEDULED_AT, deferralsUsed: 0, maxDeferrals: 0 });
    expect(data.rebootStatus?.deferralsUsed).toBe(0);
    expect(data.rebootStatus?.maxDeferrals).toBe(0);
  });

  it('drops a malformed deadline without dropping the schedule', () => {
    const data = parse({ scheduledAt: SCHEDULED_AT, deadline: 'soon' });
    expect(data.rebootStatus?.scheduledAt).toBe(SCHEDULED_AT);
    expect(data.rebootStatus?.deadline).toBeUndefined();
  });

  // #10190 W05 — the last decision the person at the keyboard made on the
  // restart prompt. Audit input only; never part of the stored schedule.
  it('accepts lastUserAction with each action and renderer', () => {
    for (const action of ['postponed', 'restart_now']) {
      for (const renderer of ['assist', 'native', 'headless']) {
        const data = parse({
          scheduledAt: SCHEDULED_AT,
          deferralsUsed: 1,
          maxDeferrals: 3,
          lastUserAction: { action, atUnixMs: 1_788_349_000_000, renderer },
        });
        expect(data.rebootStatus?.lastUserAction).toEqual({ action, atUnixMs: 1_788_349_000_000, renderer });
      }
    }
  });

  it('malformed lastUserAction does not fail heartbeat', () => {
    // An unknown action or renderer, a non-integer or negative time, a
    // missing member or a wrong type drops only lastUserAction: the heartbeat
    // still parses and the rest of the restart snapshot is kept.
    const malformed: unknown[] = [
      { action: 'snooze', atUnixMs: 1_788_349_000_000, renderer: 'assist' },
      { action: 'postponed', atUnixMs: 1_788_349_000_000, renderer: 'webview' },
      { action: 'postponed', atUnixMs: 1.5, renderer: 'assist' },
      { action: 'postponed', atUnixMs: -1, renderer: 'assist' },
      { action: 'postponed', atUnixMs: '1788349000000', renderer: 'assist' },
      { action: 'postponed', renderer: 'assist' },
      'postponed',
      null,
      42,
    ];
    for (const lastUserAction of malformed) {
      const data = parse({ scheduledAt: SCHEDULED_AT, deferralsUsed: 2, maxDeferrals: 3, lastUserAction });
      expect(data.status).toBe('ok');
      expect(data.rebootStatus?.scheduledAt).toBe(SCHEDULED_AT);
      expect(data.rebootStatus?.deferralsUsed).toBe(2);
      expect(data.rebootStatus?.lastUserAction).toBeUndefined();
    }
  });
});

// #8317 — the identity-sync fields are informational: a malformed value drops
// that field and the beat still parses (heartbeat.test.ts mocks zValidator out,
// so these cases live here).
describe('heartbeatSchema — identity sync tolerance (#8317)', () => {
  const minimal = { status: 'ok' as const, agentVersion: '0.65.15' };
  const identity = {
    deviceId: '00000000-0000-4000-8000-000000000004',
    orgId: '00000000-0000-4000-8000-0000000000a1',
    siteId: '00000000-0000-4000-8000-0000000000a2',
    nonce: '0123456789abcdef0123456789abcdef',
  };

  function parse(extra: Record<string, unknown>) {
    const result = heartbeatSchema.safeParse({ ...minimal, ...extra });
    expect(result.success).toBe(true);
    if (!result.success) throw new Error('unreachable');
    return result.data;
  }

  it('keeps a well-formed reported identity and capability', () => {
    const data = parse({ reportedIdentity: identity, securityCapabilities: { identitySyncProtocolVersion: 1 } });
    expect(data.reportedIdentity).toEqual(identity);
    expect(data.securityCapabilities?.identitySyncProtocolVersion).toBe(1);
  });

  it.each([
    ['a device id that is not a UUID', { deviceId: 'not-a-uuid' }],
    ['an org id that is not a UUID', { orgId: 'org-a' }],
    ['a short nonce', { nonce: 'short' }],
    ['an upper-case nonce', { nonce: '0123456789ABCDEF0123456789ABCDEF' }],
    ['a missing nonce', { nonce: undefined }],
  ])('drops the reported identity with %s', (_label, override) => {
    expect(parse({ reportedIdentity: { ...identity, ...override } }).reportedIdentity).toBeUndefined();
  });

  it('drops a malformed capability alone', () => {
    const data = parse({ securityCapabilities: { identitySyncProtocolVersion: 'one', outboundNetworkPolicyVersion: 1 } });
    expect(data.securityCapabilities?.identitySyncProtocolVersion).toBeUndefined();
    expect(data.securityCapabilities?.outboundNetworkPolicyVersion).toBe(1);
  });

  // #8382 — the agent's reason for refusing the last assertion.
  const rejection = { code: 'env_override', orgId: identity.orgId, siteId: identity.siteId };

  it.each(['env_override', 'gave_up', 'unpinned_key', 'invalid'])('keeps a well-formed %s rejection', (code) => {
    const data = parse({ reportedIdentity: identity, identityAssertionRejection: { ...rejection, code } });
    expect(data.identityAssertionRejection).toEqual({ ...rejection, code });
    expect(data.reportedIdentity).toEqual(identity);
  });

  it.each([
    ['a code outside the closed set', { code: 'nope' }],
    ['an upper-case code', { code: 'GAVE_UP' }],
    ['an org id that is not a UUID', { orgId: 'org-b' }],
    ['a missing site id', { siteId: undefined }],
    ['an extra field', { detail: 'free text from the agent' }],
  ])('drops the rejection alone with %s', (_label, override) => {
    const data = parse({ reportedIdentity: identity, identityAssertionRejection: { ...rejection, ...override } });
    expect(data.identityAssertionRejection).toBeUndefined();
    expect(data.reportedIdentity).toEqual(identity);
  });

  it('drops a rejection that is not an object', () => {
    expect(parse({ identityAssertionRejection: 'gave_up' }).identityAssertionRejection).toBeUndefined();
  });
});

// Log-shipping health W01 (#8608). The wire field is z.unknown() so a malformed
// object can never reject the beat; strict parsing lives in parseLogShipping.
describe('heartbeatSchema — logShipping tolerance (#8608)', () => {
  const minimal = { status: 'ok' as const, agentVersion: '0.65.15' };
  const valid = {
    schemaVersion: 1,
    lastAttemptAt: '2026-10-12T10:00:00Z',
    lastSuccessAt: '2026-10-12T09:59:00Z',
    lastAttemptOk: false,
    lastError: 'http 503',
    queueDepth: 412,
    droppedLogs: 0,
  };

  it('carries a well-formed logShipping object through untouched', () => {
    const r = heartbeatSchema.safeParse({ ...minimal, logShipping: valid });
    expect(r.success).toBe(true);
    if (r.success) expect((r.data as Record<string, unknown>).logShipping).toEqual(valid);
  });

  it('leaves logShipping undefined when absent (old agent)', () => {
    const r = heartbeatSchema.safeParse(minimal);
    expect(r.success).toBe(true);
    if (r.success) expect((r.data as Record<string, unknown>).logShipping).toBeUndefined();
  });

  it.each([
    ['a string', 'garbage'],
    ['a number', 42],
    ['null', null],
    ['wrong types', { schemaVersion: 'x', queueDepth: 'many' }],
    ['a 5KB lastError', { ...valid, lastError: 'x'.repeat(5000) }],
    ['negative ints', { ...valid, queueDepth: -1, droppedLogs: -1 }],
  ])('never rejects the heartbeat for %s', (_label, bad) => {
    expect(heartbeatSchema.safeParse({ ...minimal, logShipping: bad }).success).toBe(true);
  });

  it('new payload against the PRE-change schema snapshot parses and strips the key (new agent / old API)', () => {
    // The shape heartbeatSchema had before this wave: non-strict, no logShipping.
    const preChange = z.object({ status: z.enum(['ok', 'warning', 'error']), agentVersion: z.string() });
    const r = preChange.safeParse({ ...minimal, logShipping: valid });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data).not.toHaveProperty('logShipping');
  });
});

// Watchdog install retry W02 (#8620). The wire field is z.unknown().optional():
// old agents omit it and must still parse; a malformed object can never reject
// the beat. Strict parsing lives in parseWatchdogInstall.
describe('heartbeatSchema — watchdogInstall tolerance (#8620)', () => {
  const minimal = { status: 'ok' as const, agentVersion: '0.65.15' };
  const valid = { state: 'gave_up', attempts: 5, lastAttemptAt: '2026-12-26T10:00:00Z', lastErrorClass: 'signature' };

  it('an old agent that omits the field parses, and the key stays undefined', () => {
    const r = heartbeatSchema.safeParse(minimal);
    expect(r.success).toBe(true);
    if (r.success) expect((r.data as Record<string, unknown>).watchdogInstall).toBeUndefined();
  });

  it('carries a well-formed watchdogInstall object through untouched', () => {
    const r = heartbeatSchema.safeParse({ ...minimal, watchdogInstall: valid });
    expect(r.success).toBe(true);
    if (r.success) expect((r.data as Record<string, unknown>).watchdogInstall).toEqual(valid);
  });

  it.each([
    ['a string', 'garbage'],
    ['a number', 42],
    ['null', null],
    ['unknown state', { state: 'x' }],
    ['oversized attempts', { state: 'gave_up', attempts: 1_000_000 }],
    ['a 5KB state', { state: 'x'.repeat(5000) }],
  ])('never rejects the heartbeat for %s', (_label, bad) => {
    expect(heartbeatSchema.safeParse({ ...minimal, watchdogInstall: bad }).success).toBe(true);
  });
});

// Control-plane block episodes (#8868). Same contract as watchdogInstall: the
// wire field is z.unknown().optional(), so old agents omit it and a malformed
// object never rejects the beat. Strict parsing lives in parseControlPlaneBlock.
describe('heartbeatSchema — controlPlaneBlock tolerance (#8868)', () => {
  const minimal = { status: 'ok' as const, agentVersion: '0.65.15' };
  const valid = {
    kind: 'web_filter',
    host: 'cp.example',
    firstSeenAt: '2026-10-18T09:00:00Z',
    lastSeenAt: '2026-10-18T09:03:00Z',
    httpStatus: 302,
    locationHost: 'warn.filter-a.example',
  };

  it('an old agent that omits the field parses, and the key stays undefined', () => {
    const r = heartbeatSchema.safeParse(minimal);
    expect(r.success).toBe(true);
    if (r.success) expect((r.data as Record<string, unknown>).controlPlaneBlock).toBeUndefined();
  });

  it('carries a well-formed controlPlaneBlock object through untouched', () => {
    const r = heartbeatSchema.safeParse({ ...minimal, echActive: true, controlPlaneBlock: valid });
    expect(r.success).toBe(true);
    if (r.success) expect((r.data as Record<string, unknown>).controlPlaneBlock).toEqual(valid);
  });

  it.each([
    ['a string', 'garbage'],
    ['a number', 42],
    ['null', null],
    ['unknown kind', { ...valid, kind: 'isp_filter' }],
    ['markup in locationHost', { ...valid, locationHost: '<script>' }],
    ['a 5KB host', { ...valid, host: 'a'.repeat(5000) }],
  ])('never rejects the heartbeat for %s', (_label, bad) => {
    expect(heartbeatSchema.safeParse({ ...minimal, controlPlaneBlock: bad }).success).toBe(true);
  });
});

describe('heartbeatSchema — Hyper-V checkpoint capability (#13125 W05a)', () => {
  const base = { status: 'ok' as const, agentVersion: '0.65.15' };

  it('keeps a number and an explicit null; a malformed value reads as absent', () => {
    for (const v of [1, 0, null]) {
      const r = heartbeatSchema.safeParse({ ...base, backupHypervCheckpointProtocolVersion: v });
      expect(r.success).toBe(true);
      if (r.success) expect(r.data.backupHypervCheckpointProtocolVersion).toBe(v);
    }
    for (const bad of ['1', 1.5, true, {}]) {
      const r = heartbeatSchema.safeParse({ ...base, backupHypervCheckpointProtocolVersion: bad });
      expect(r.success).toBe(true);
      if (r.success) expect(r.data.backupHypervCheckpointProtocolVersion).toBeUndefined();
    }
  });

  // What a server without this wave does with the new field: the plain
  // z.object drops a key it does not know, and the beat still parses.
  it('the heartbeat schema strips a key it does not know', () => {
    const r = heartbeatSchema.parse({ ...base, backupWriteProtocolVersion: 2, backupFutureProtocolVersion: 1 });
    expect(Object.hasOwn(r, 'backupFutureProtocolVersion')).toBe(false);
    expect(r.backupWriteProtocolVersion).toBe(2);
  });
});

describe('heartbeatSchema — ECH keys (#8869)', () => {
  const base = { status: 'ok' as const, agentVersion: '0.65.15' };

  it('keeps echActive and a well-formed RFC 3339 filterSignatureSeenAt', () => {
    const r = heartbeatSchema.safeParse({ ...base, echActive: true, filterSignatureSeenAt: '2026-10-16T02:00:00.000Z' });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.echActive).toBe(true);
      expect(r.data.filterSignatureSeenAt).toBe('2026-10-16T02:00:00.000Z');
    }
  });

  it('accepts an offset timestamp', () => {
    const r = heartbeatSchema.safeParse({ ...base, filterSignatureSeenAt: '2026-10-16T02:00:00+02:00' });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.filterSignatureSeenAt).toBe('2026-10-16T02:00:00+02:00');
  });

  it('drops garbage filterSignatureSeenAt without rejecting the heartbeat', () => {
    for (const bad of ['garbage', 42, '', null, '2026-10-16']) {
      const r = heartbeatSchema.safeParse({ ...base, filterSignatureSeenAt: bad });
      expect(r.success).toBe(true);
      if (r.success) expect(r.data.filterSignatureSeenAt).toBeUndefined();
    }
  });

  it('drops a non-boolean echActive without rejecting the heartbeat', () => {
    for (const bad of ['yes', 1, null, {}]) {
      const r = heartbeatSchema.safeParse({ ...base, echActive: bad });
      expect(r.success).toBe(true);
      if (r.success) expect(r.data.echActive).toBeUndefined();
    }
  });

  it('is absent when not sent', () => {
    const r = heartbeatSchema.safeParse(base);
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.echActive).toBeUndefined();
      expect(r.data.filterSignatureSeenAt).toBeUndefined();
    }
  });
});

// Free-text fields stored per beat (device_metrics.interface_stats, the
// watchdog restart log row) carry a length bound like every other string.
describe('heartbeatSchema — stored string bounds', () => {
  const minimal = { status: 'ok' as const, agentVersion: '0.65.15' };
  const iface = (name: string) => ({
    name,
    inBytesPerSec: 1,
    outBytesPerSec: 1,
    inBytes: 1,
    outBytes: 1,
    inPackets: 1,
    outPackets: 1,
    inErrors: 0,
    outErrors: 0,
  });
  const withIfaces = (names: string[]) => ({
    ...minimal,
    metrics: {
      cpuPercent: 1,
      ramPercent: 1,
      ramUsedMb: 1,
      diskPercent: 1,
      diskUsedGb: 1,
      interfaceStats: names.map(iface),
    },
  });

  it('keeps interface stats with ordinary names', () => {
    const r = heartbeatSchema.safeParse(
      withIfaces(['Ethernet', 'Intel(R) Ethernet Connection (7) I219-V #2', 'x'.repeat(256)]),
    );
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.metrics?.interfaceStats).toHaveLength(3);
  });

  it('drops interface stats carrying a 10,000-character name and keeps the beat', () => {
    const r = heartbeatSchema.safeParse(withIfaces(['Ethernet', 'x'.repeat(10_000)]));
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.metrics).toBeDefined();
      expect(r.data.metrics?.interfaceStats).toBeUndefined();
    }
  });

  it('keeps every watchdog state the watchdog sends', () => {
    for (const state of ['CONNECTING', 'MONITORING', 'RECOVERING', 'STANDBY', 'FAILOVER']) {
      const r = heartbeatSchema.safeParse({ ...minimal, role: 'watchdog', watchdogState: state });
      expect(r.success).toBe(true);
      if (r.success) expect(r.data.watchdogState).toBe(state);
    }
  });

  it('drops a 10,000-character watchdog state and keeps the beat', () => {
    const r = heartbeatSchema.safeParse({ ...minimal, role: 'watchdog', watchdogState: 'F'.repeat(10_000) });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.watchdogState).toBeUndefined();
  });
});

describe('heartbeatSchema — rebootDropped (#12833)', () => {
  const minimal = { status: 'ok' as const, agentVersion: '0.65.15' };

  function parse(rebootDropped: unknown) {
    const result = heartbeatSchema.safeParse({ ...minimal, rebootDropped });
    expect(result.success).toBe(true);
    if (!result.success) throw new Error('unreachable');
    return result.data;
  }

  it('accepts both reasons', () => {
    for (const reason of ['expired', 'audit_log_disabled'] as const) {
      const value = { reason, scheduledAt: '2026-09-02T13:00:00.000Z', atUnixMs: 1_788_000_000_000 };
      expect(parse(value).rebootDropped).toEqual(value);
    }
  });

  it('degrades a malformed report to undefined without failing the beat', () => {
    expect(parse({ reason: 'cancelled', scheduledAt: '2026-09-02T13:00:00.000Z', atUnixMs: 1 }).rebootDropped)
      .toBeUndefined();
    expect(parse({ reason: 'expired', scheduledAt: 'soon', atUnixMs: 1 }).rebootDropped).toBeUndefined();
  });

  it('drops an atUnixMs past the Date range, here and on lastUserAction, and keeps the beat', () => {
    const atUnixMs = 8_640_000_000_000_001;
    expect(parse({ reason: 'expired', scheduledAt: '2026-09-02T13:00:00.000Z', atUnixMs }).rebootDropped)
      .toBeUndefined();
    const r = heartbeatSchema.safeParse({
      ...minimal,
      rebootStatus: { lastUserAction: { action: 'postponed', atUnixMs, renderer: 'assist' } },
    });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.rebootStatus?.lastUserAction).toBeUndefined();
  });
});
