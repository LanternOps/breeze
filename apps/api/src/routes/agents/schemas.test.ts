import { describe, it, expect, afterEach } from 'vitest';
import {
  submitChangesSchema,
  CHANGE_INGEST_MAX_ITEMS,
  __resolveChangeIngestMaxItemsForTests,
  agentWarrantyInfoSchema,
  enrollSchema,
  heartbeatSchema,
  submitEventLogsSchema,
  eventLogRowSchema,
  EVENT_LOG_EMPTY_MESSAGE_PLACEHOLDER,
} from './schemas';

// Build a minimal valid event-log entry the schema accepts.
function makeEvent(message: string) {
  return {
    timestamp: '2026-05-19T01:00:00.000Z',
    level: 'info' as const,
    category: 'system' as const,
    source: 'test',
    message,
  };
}

// Build a minimal valid change item the schema accepts.
function makeChange(suffix: number) {
  return {
    timestamp: new Date(Date.UTC(2026, 4, 19, 1, 0, suffix % 60)).toISOString(),
    changeType: 'software',
    changeAction: 'added',
    subject: `pkg-${suffix}`,
  };
}

describe('CHANGE_INGEST_MAX_ITEMS resolver — env validation', () => {
  const originalEnv = process.env.CHANGE_INGEST_MAX_ITEMS;
  afterEach(() => {
    if (originalEnv === undefined) delete process.env.CHANGE_INGEST_MAX_ITEMS;
    else process.env.CHANGE_INGEST_MAX_ITEMS = originalEnv;
  });

  it('defaults to 50000 when the env var is unset', () => {
    delete process.env.CHANGE_INGEST_MAX_ITEMS;
    expect(__resolveChangeIngestMaxItemsForTests()).toBe(50000);
  });

  it('parses a valid positive integer in range', () => {
    process.env.CHANGE_INGEST_MAX_ITEMS = '75000';
    expect(__resolveChangeIngestMaxItemsForTests()).toBe(75000);
  });

  it('falls back to default on a non-numeric value (would otherwise become NaN and reject every ingest)', () => {
    process.env.CHANGE_INGEST_MAX_ITEMS = 'abc';
    expect(__resolveChangeIngestMaxItemsForTests()).toBe(50000);
  });

  it('falls back to default on 0 (would otherwise reject every non-empty ingest)', () => {
    process.env.CHANGE_INGEST_MAX_ITEMS = '0';
    expect(__resolveChangeIngestMaxItemsForTests()).toBe(50000);
  });

  it('falls back to default on a negative integer', () => {
    process.env.CHANGE_INGEST_MAX_ITEMS = '-5';
    expect(__resolveChangeIngestMaxItemsForTests()).toBe(50000);
  });

  it('falls back to default on a value above the safety ceiling (200000)', () => {
    process.env.CHANGE_INGEST_MAX_ITEMS = '99999999';
    expect(__resolveChangeIngestMaxItemsForTests()).toBe(50000);
  });

  it('accepts the safety ceiling exactly', () => {
    process.env.CHANGE_INGEST_MAX_ITEMS = '200000';
    expect(__resolveChangeIngestMaxItemsForTests()).toBe(200000);
  });

  it('falls back to default on an empty string', () => {
    process.env.CHANGE_INGEST_MAX_ITEMS = '';
    expect(__resolveChangeIngestMaxItemsForTests()).toBe(50000);
  });
});

// #12321 — the agent's BitLocker restart events: items are validated one by
// one in the service, so the schema keeps any item and only bounds the array.
describe('heartbeatSchema — BitLocker restart events', () => {
  const minimal = { status: 'ok' as const, agentVersion: '0.65.15' };
  const item = { id: 'a'.repeat(32), outcome: 'suspended', atUnixMs: 1 };

  it('keeps up to 20 items, malformed ones included', () => {
    const parsed = heartbeatSchema.safeParse({ ...minimal, restartBitLockerEvents: [item, { id: 'x' }] });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.restartBitLockerEvents).toEqual([item, { id: 'x' }]);
  });

  it('drops an over-long array or a non-array without failing the beat', () => {
    for (const value of [Array.from({ length: 21 }, () => item), 'events', { 0: item }]) {
      const parsed = heartbeatSchema.safeParse({ ...minimal, restartBitLockerEvents: value });
      expect(parsed.success).toBe(true);
      if (parsed.success) expect(parsed.data.restartBitLockerEvents).toBeUndefined();
    }
  });
});

describe('heartbeatSchema — PAM reconciliation telemetry', () => {
  const minimal = { status: 'ok' as const, agentVersion: '0.65.15' };

  it('accepts reset support while normal PAM admission is unavailable', () => {
    const parsed = heartbeatSchema.safeParse({
      ...minimal,
      securityCapabilities: { pamLifetimeProtocolVersion: 0, pamReconciliationResetProtocolVersion: 1 },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.securityCapabilities?.pamReconciliationResetProtocolVersion).toBe(1);
  });

  // #8928
  it('accepts the PAM user-notify capability and drops a malformed one without failing the beat', () => {
    const ok = heartbeatSchema.safeParse({ ...minimal, securityCapabilities: { pamUserNotifyProtocolVersion: 1 } });
    expect(ok.success).toBe(true);
    if (ok.success) expect(ok.data.securityCapabilities?.pamUserNotifyProtocolVersion).toBe(1);
    const bad = heartbeatSchema.safeParse({ ...minimal, securityCapabilities: { pamUserNotifyProtocolVersion: 'yes' } });
    expect(bad.success).toBe(true);
    if (bad.success) expect(bad.data.securityCapabilities?.pamUserNotifyProtocolVersion).toBeUndefined();
  });

  it('accepts exact bounded reconciliation status', () => {
    const parsed = heartbeatSchema.safeParse({
      ...minimal,
      securityCapabilities: {
        pamLifetimeProtocolVersion: 2,
        pamReconciliation: {
          unresolvedCount: 2,
          quarantinedCount: 1,
          awaitingAcknowledgementCount: 3,
          receivedObservationPendingCount: 1,
          blockingReason: 'received_observation_transport',
        },
      },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.securityCapabilities?.pamReconciliation).toEqual({
        unresolvedCount: 2,
        quarantinedCount: 1,
        awaitingAcknowledgementCount: 3,
        receivedObservationPendingCount: 1,
        blockingReason: 'received_observation_transport',
      });
    }
  });

  it.each([
    { unresolvedCount: -1, quarantinedCount: 0, awaitingAcknowledgementCount: 0 },
    { unresolvedCount: 0.5, quarantinedCount: 0, awaitingAcknowledgementCount: 0 },
    { unresolvedCount: 0, quarantinedCount: 0, awaitingAcknowledgementCount: 0, receivedObservationPendingCount: -1 },
    { unresolvedCount: 0, quarantinedCount: 0, awaitingAcknowledgementCount: 0, receivedObservationPendingCount: 'one' },
    { unresolvedCount: 0, quarantinedCount: 0, awaitingAcknowledgementCount: 0, blockingReason: 'unknown_reason' },
    { unresolvedCount: 0, quarantinedCount: 0, awaitingAcknowledgementCount: 0, blockingReason: 'x'.repeat(65) },
  ])('drops an invalid reconciliation object without rejecting the heartbeat: %#', (pamReconciliation) => {
    const parsed = heartbeatSchema.safeParse({
      ...minimal,
      securityCapabilities: { pamLifetimeProtocolVersion: 2, pamReconciliation },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.securityCapabilities?.pamLifetimeProtocolVersion).toBe(2);
      expect(parsed.data.securityCapabilities?.pamReconciliation).toBeUndefined();
    }
  });
});

describe('submitChangesSchema — array length boundary', () => {
  it('accepts N=CHANGE_INGEST_MAX_ITEMS items', () => {
    const changes = Array.from({ length: CHANGE_INGEST_MAX_ITEMS }, (_, i) => makeChange(i));
    const parsed = submitChangesSchema.safeParse({ changes });
    expect(parsed.success).toBe(true);
  });

  it('rejects N=CHANGE_INGEST_MAX_ITEMS + 1 items', () => {
    const changes = Array.from({ length: CHANGE_INGEST_MAX_ITEMS + 1 }, (_, i) => makeChange(i));
    const parsed = submitChangesSchema.safeParse({ changes });
    expect(parsed.success).toBe(false);
  });

  it('accepts an empty changes array (default)', () => {
    expect(submitChangesSchema.safeParse({}).success).toBe(true);
    expect(submitChangesSchema.safeParse({ changes: [] }).success).toBe(true);
  });
});

describe('agentWarrantyInfoSchema — coverageKind acceptance', () => {
  const base = { source: 'agent_plist', manufacturer: 'Apple' };

  it("accepts coverageKind: '' (the value the agent sends for unclassified labels) — must NOT 400 and drop the whole update (#1320)", () => {
    const parsed = agentWarrantyInfoSchema.safeParse({ ...base, coverageKind: '' });
    expect(parsed.success).toBe(true);
    // '' survives validation; upsertAgentWarranty treats it as fixed-term.
    expect(parsed.success && parsed.data.coverageKind).toBe('');
  });

  it("accepts coverageKind: 'subscription'", () => {
    const parsed = agentWarrantyInfoSchema.safeParse({ ...base, coverageKind: 'subscription' });
    expect(parsed.success).toBe(true);
  });

  it("accepts coverageKind: 'fixed'", () => {
    const parsed = agentWarrantyInfoSchema.safeParse({ ...base, coverageKind: 'fixed' });
    expect(parsed.success).toBe(true);
  });

  it('accepts an omitted coverageKind', () => {
    const parsed = agentWarrantyInfoSchema.safeParse({ ...base });
    expect(parsed.success).toBe(true);
  });

  it("still rejects an unknown non-empty coverageKind (e.g. 'lease')", () => {
    const parsed = agentWarrantyInfoSchema.safeParse({ ...base, coverageKind: 'lease' });
    expect(parsed.success).toBe(false);
  });
});

// Issue #1387 — orthogonal virtualization attribute validation.
describe('virtualization attribute — enrollSchema (strict)', () => {
  const base = {
    enrollmentKey: 'k',
    hostname: 'host-1',
    osType: 'windows' as const,
    osVersion: 'Windows 11 Pro',
    architecture: 'amd64',
    agentVersion: '0.65.0',
  };

  it('accepts isVirtual + a known virtualizationPlatform', () => {
    const parsed = enrollSchema.safeParse({ ...base, isVirtual: true, virtualizationPlatform: 'vmware' });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.isVirtual).toBe(true);
      expect(parsed.data.virtualizationPlatform).toBe('vmware');
    }
  });

  it('treats the virtualization fields as optional (absent → undefined)', () => {
    const parsed = enrollSchema.safeParse(base);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.isVirtual).toBeUndefined();
      expect(parsed.data.virtualizationPlatform).toBeUndefined();
    }
  });

  it('REJECTS an unrecognized platform (strict enroll path)', () => {
    const parsed = enrollSchema.safeParse({ ...base, isVirtual: true, virtualizationPlatform: 'totally-made-up' });
    expect(parsed.success).toBe(false);
  });
});

describe('virtualization attribute — heartbeatSchema (tolerant)', () => {
  const base = { status: 'ok' as const, agentVersion: '0.65.0' };

  it('accepts isVirtual + a known virtualizationPlatform', () => {
    const parsed = heartbeatSchema.safeParse({ ...base, isVirtual: true, virtualizationPlatform: 'hyperv' });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.isVirtual).toBe(true);
      expect(parsed.data.virtualizationPlatform).toBe('hyperv');
    }
  });

  it('DROPS an unrecognized platform to undefined (does not reject the heartbeat)', () => {
    const parsed = heartbeatSchema.safeParse({ ...base, isVirtual: true, virtualizationPlatform: 'totally-made-up' });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.isVirtual).toBe(true);
      expect(parsed.data.virtualizationPlatform).toBeUndefined();
    }
  });

  it('drops a non-boolean isVirtual to undefined rather than rejecting', () => {
    const parsed = heartbeatSchema.safeParse({ ...base, isVirtual: 'yes' as unknown as boolean });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.isVirtual).toBeUndefined();
    }
  });
});

describe('helperLifecycleMode — heartbeatSchema (tolerant)', () => {
  const base = { status: 'ok' as const, agentVersion: '0.65.0' };

  it('accepts and passes through helperLifecycleMode', () => {
    const parsed = heartbeatSchema.safeParse({ ...base, helperLifecycleMode: 'on-demand' });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.helperLifecycleMode).toBe('on-demand');
    }
  });

  it('drops an invalid helperLifecycleMode instead of failing the heartbeat', () => {
    const parsed = heartbeatSchema.safeParse({ ...base, helperLifecycleMode: 'bogus' });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.helperLifecycleMode).toBeUndefined();
    }
  });
});

describe('eventLogRowSchema — server-side message length cap (#2642)', () => {
  const MAX = 2000;

  it('accepts a message at the 2000-char cap', () => {
    expect(eventLogRowSchema.safeParse(makeEvent('a'.repeat(MAX))).success).toBe(true);
  });

  it('rejects a message one char over the cap — an unbounded agent message can no longer reach device_event_logs', () => {
    const parsed = eventLogRowSchema.safeParse(makeEvent('a'.repeat(MAX + 1)));
    // Mutation guard: this reds if the `.max()` is dropped from `message`.
    expect(parsed.success).toBe(false);
  });

  it.each(['', '   '])('coerces blank message %j to the placeholder', (message) => {
    expect(EVENT_LOG_EMPTY_MESSAGE_PLACEHOLDER).toBe('(no message text)');
    expect(eventLogRowSchema.parse(makeEvent(message)).message).toBe(EVENT_LOG_EMPTY_MESSAGE_PLACEHOLDER);
  });

  it('accepts mixed valid and invalid rows in the envelope for handler validation', () => {
    const events = [makeEvent('ok'), makeEvent('a'.repeat(MAX + 1)), makeEvent('')];
    expect(submitEventLogsSchema.safeParse({ events }).success).toBe(true);
  });

  it('rejects an envelope with 5001 entries', () => {
    const events = Array.from({ length: 5001 }, () => makeEvent('ok'));
    expect(submitEventLogsSchema.safeParse({ events }).success).toBe(false);
  });
});

describe('eventLogRowSchema — source is truncated to the varchar(255) column (#11279)', () => {
  const withSource = (source: string) => ({ ...makeEvent('m'), source });

  it('keeps a source of exactly 255 characters untouched', () => {
    expect(eventLogRowSchema.parse(withSource('s'.repeat(255))).source).toBe('s'.repeat(255));
  });

  it('truncates a 300-character source to 255 instead of rejecting the row', () => {
    const parsed = eventLogRowSchema.safeParse(withSource('s'.repeat(300)));
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.source).toBe('s'.repeat(255));
  });

  it('truncates on code-point boundaries, never splitting a surrogate pair', () => {
    const parsed = eventLogRowSchema.parse(withSource('😀'.repeat(300)));
    expect(Array.from(parsed.source)).toHaveLength(255);
    expect(parsed.source).toBe('😀'.repeat(255));
  });

  it('leaves an astral source untouched when it is over 255 UTF-16 units but within 255 code points', () => {
    const source = '😀'.repeat(200);
    expect(eventLogRowSchema.parse(withSource(source)).source).toBe(source);
  });

  it('still rejects an empty source', () => {
    expect(eventLogRowSchema.safeParse(withSource('')).success).toBe(false);
  });
});

describe('heartbeatSchema — WebSocket desktop start-fence capability', () => {
  const minimal = { status: 'ok' as const, agentVersion: '0.120.0' };

  it('declares the key, so a later gate can read it', () => {
    const parsed = heartbeatSchema.safeParse({
      ...minimal,
      securityCapabilities: { desktopFenceProtocolVersion: 1, desktopWsFenceProtocolVersion: 1 },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.securityCapabilities?.desktopWsFenceProtocolVersion).toBe(1);
      expect(parsed.data.securityCapabilities?.desktopFenceProtocolVersion).toBe(1);
    }
  });

  it('drops a malformed value alone without rejecting the beat or the other capabilities', () => {
    const parsed = heartbeatSchema.safeParse({
      ...minimal,
      securityCapabilities: { desktopFenceProtocolVersion: 1, desktopWsFenceProtocolVersion: 'yes' },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.securityCapabilities?.desktopWsFenceProtocolVersion).toBeUndefined();
      expect(parsed.data.securityCapabilities?.desktopFenceProtocolVersion).toBe(1);
    }
  });
});

describe('agentWarrantyInfoSchema entitlements (#5511 W01, D10)', () => {
  const base = { source: 'agent_cmsl', manufacturer: 'HP' };

  it('accepts a bounded entitlements array and normalises its dates', () => {
    const parsed = agentWarrantyInfoSchema.parse({
      ...base,
      entitlements: [
        {
          serviceLevelDescription: 'HP 3y Next Business Day Onsite',
          entitlementType: 'Hardware Support',
          startDate: '2024-03-01T00:00:00Z',
          endDate: '2027-02-28',
        },
      ],
    });

    expect(parsed.entitlements).toEqual([
      {
        serviceLevelDescription: 'HP 3y Next Business Day Onsite',
        entitlementType: 'Hardware Support',
        startDate: '2024-03-01',
        endDate: '2027-02-28',
      },
    ]);
  });

  it('rejects more than 25 entitlements', () => {
    const many = Array.from({ length: 26 }, () => ({ entitlementType: 'x' }));
    expect(() => agentWarrantyInfoSchema.parse({ ...base, entitlements: many })).toThrow();
  });

  it('accepts exactly 25', () => {
    const many = Array.from({ length: 25 }, () => ({ entitlementType: 'x' }));
    expect(agentWarrantyInfoSchema.parse({ ...base, entitlements: many }).entitlements).toHaveLength(25);
  });

  it('rejects a string field over 200 chars', () => {
    expect(() =>
      agentWarrantyInfoSchema.parse({
        ...base,
        entitlements: [{ serviceLevelDescription: 'x'.repeat(201) }],
      }),
    ).toThrow();
  });

  it('never accepts a client-supplied provider — the server derives it', () => {
    const parsed = agentWarrantyInfoSchema.parse({
      ...base,
      entitlements: [{ entitlementType: 'Hardware Support', provider: 'apple' }],
    });
    expect(parsed.entitlements![0]).not.toHaveProperty('provider');
  });

  it('still parses a payload with no entitlements at all (macOS plist collectors)', () => {
    const parsed = agentWarrantyInfoSchema.parse({
      source: 'agent_plist',
      manufacturer: 'Apple',
      coverageType: 'AppleCare+',
    });
    expect(parsed.entitlements).toBeUndefined();
  });
});

describe('enrollSchema field bounds', () => {
  const base = {
    enrollmentKey: 'a'.repeat(64),
    hostname: 'host-1',
    osType: 'windows',
    osVersion: 'Windows 11 Pro',
    architecture: 'amd64',
    agentVersion: '0.62.24',
  };

  it.each([
    ['hostname', 255],
    ['osVersion', 100],
    ['architecture', 20],
    ['agentVersion', 50],
    ['enrollmentKey', 256],
    ['enrollmentSecret', 256],
  ] as const)('rejects %s longer than the %i characters it may hold, accepts exactly that many', (field, max) => {
    expect(enrollSchema.safeParse({ ...base, [field]: 'x'.repeat(max) }).success).toBe(true);
    const over = enrollSchema.safeParse({ ...base, [field]: 'x'.repeat(max + 1) });
    expect(over.success).toBe(false);
  });

  it.each([
    ['cpuModel', 255],
    ['gpuModel', 255],
    ['serialNumber', 100],
    ['manufacturer', 255],
    ['model', 255],
    ['motherboardManufacturer', 255],
    ['motherboardProduct', 255],
    ['motherboardVersion', 255],
    ['biosVersion', 100],
  ] as const)('drops a hardwareInfo.%s longer than its %i-character column instead of failing the enrollment', (field, max) => {
    const fits = enrollSchema.parse({ ...base, hardwareInfo: { [field]: 'x'.repeat(max) } });
    expect((fits.hardwareInfo as Record<string, unknown>)[field]).toBe('x'.repeat(max));
    const over = enrollSchema.parse({ ...base, hardwareInfo: { [field]: 'x'.repeat(max + 1) } });
    expect((over.hardwareInfo as Record<string, unknown>)[field]).toBeUndefined();
  });

  // The database counts characters, not UTF-16 units: a character outside
  // the basic plane is one character in a varchar but two units in JS.
  const ASTRAL = '\u{1F5A5}';

  it('measures an optional hardware string in characters, as its column does', () => {
    const fits = enrollSchema.parse({ ...base, hardwareInfo: { cpuModel: ASTRAL.repeat(255) } });
    expect(fits.hardwareInfo!.cpuModel).toBe(ASTRAL.repeat(255));
    const over = enrollSchema.parse({ ...base, hardwareInfo: { cpuModel: ASTRAL.repeat(256) } });
    expect(over.hardwareInfo!.cpuModel).toBeUndefined();
  });

  it('measures a required field in characters, as its column does', () => {
    expect(enrollSchema.safeParse({ ...base, hostname: ASTRAL.repeat(255) }).success).toBe(true);
    expect(enrollSchema.safeParse({ ...base, hostname: ASTRAL.repeat(256) }).success).toBe(false);
  });

  it('drops an oversized NIC mac or ip, and rejects an interface name past its bound', () => {
    const parsed = enrollSchema.parse({
      ...base,
      networkInfo: [{ name: 'eth0', mac: 'm'.repeat(65), ip: 'i'.repeat(46) }],
    });
    expect(parsed.networkInfo![0]).toEqual({ name: 'eth0', mac: undefined, ip: undefined });
    expect(enrollSchema.safeParse({ ...base, networkInfo: [{ name: 'n'.repeat(1024) }] }).success).toBe(true);
    expect(enrollSchema.safeParse({ ...base, networkInfo: [{ name: 'n'.repeat(1025) }] }).success).toBe(false);
  });
});
