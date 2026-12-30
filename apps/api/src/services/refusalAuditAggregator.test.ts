import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const { createAuditLogAsyncMock, drainAuditRetryQueueMock, getTrustedClientIpMock, waitForRunningCorrectionsMock } = vi.hoisted(() => ({
  waitForRunningCorrectionsMock: vi.fn(async (_limitMs: number): Promise<void> => undefined),
  createAuditLogAsyncMock: vi.fn(async (_params: unknown): Promise<void> => undefined),
  drainAuditRetryQueueMock: vi.fn(async () => ({ attempted: 0, successful: 0, dropped: 0 })),
  getTrustedClientIpMock: vi.fn(() => '198.51.100.20'),
}));

vi.mock('./auditService', () => ({
  createAuditLogAsync: createAuditLogAsyncMock,
  drainAuditRetryQueue: drainAuditRetryQueueMock,
}));
vi.mock('./auditCorrections', () => ({ waitForRunningCorrections: waitForRunningCorrectionsMock }));
vi.mock('./clientIp', () => ({
  getTrustedClientIp: getTrustedClientIpMock,
  getTrustedClientIpOrUndefined: vi.fn(() => undefined),
  rateLimitIpKey: (ip: string) => (ip.includes(':') ? `${ip.split(':').slice(0, 4).join(':')}::/64` : ip),
}));

import {
  REFUSAL_AUDIT_FLUSH_CONCURRENCY,
  REFUSAL_AUDIT_FLUSH_INTERVAL_MS,
  REFUSAL_AUDIT_MAX_SOURCES,
  REFUSAL_AUDIT_MAX_SUBJECTS,
  REFUSAL_AUDIT_OVERFLOW_SOURCE_SAMPLE,
  REFUSAL_AUDIT_REMEMBERED_VALUES,
  REFUSAL_AUDIT_REPEAT_INTERVAL_MS,
  REFUSAL_AUDIT_SAMPLE_MAX_CHARS,
  REFUSAL_AUDIT_VALUES_PER_SUBJECT,
  __resetRefusalAuditAggregatorForTests,
  drainAuditWritesForShutdown,
  flushAggregatedRefusals,
  recordAggregatedRefusal,
} from './refusalAuditAggregator';

const c = { req: { header: (name: string) => (name.toLowerCase() === 'user-agent' ? 'probe/1.0' : undefined) } };

const enrollRefusal = (overrides: Partial<Parameters<typeof recordAggregatedRefusal>[1]> = {}) => ({
  action: 'agent.enroll',
  reason: 'rate_limit',
  resourceType: 'device',
  errorMessage: 'Agent enrollment rate limit exceeded',
  sample: { hostname: 'host-1' },
  ...overrides,
});

describe('refusalAuditAggregator', () => {
  beforeEach(() => {
    __resetRefusalAuditAggregatorForTests();
    createAuditLogAsyncMock.mockReset();
    createAuditLogAsyncMock.mockResolvedValue(undefined);
    drainAuditRetryQueueMock.mockClear();
    getTrustedClientIpMock.mockReturnValue('198.51.100.20');
  });

  afterEach(() => {
    vi.useRealTimers();
    __resetRefusalAuditAggregatorForTests();
  });

  it('a refused request costs no audit write when it happens', () => {
    for (let i = 0; i < 500; i++) recordAggregatedRefusal(c, enrollRefusal());
    expect(createAuditLogAsyncMock).not.toHaveBeenCalled();
  });

  it('flushes one denied row per action, reason and source, carrying the count and the window', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-05T10:00:00.000Z') });
    recordAggregatedRefusal(c, enrollRefusal());
    vi.setSystemTime(new Date('2026-12-05T10:00:30.000Z'));
    for (let i = 0; i < 9; i++) recordAggregatedRefusal(c, enrollRefusal({ sample: { hostname: `host-${i + 2}` } }));
    recordAggregatedRefusal(c, enrollRefusal({ reason: 'enrollment_key_not_found', errorMessage: 'Enrollment key not recognized' }));

    await flushAggregatedRefusals();

    expect(createAuditLogAsyncMock).toHaveBeenCalledTimes(2);
    const rows = createAuditLogAsyncMock.mock.calls.map((call) => (call as unknown[])[0] as Record<string, any>);
    const rateLimited = rows.find((r) => r.details.reason === 'rate_limit')!;
    expect(rateLimited).toMatchObject({
      orgId: undefined,
      partnerId: null,
      actorType: 'system',
      action: 'agent.enroll',
      resourceType: 'device',
      result: 'denied',
      errorMessage: 'Agent enrollment rate limit exceeded',
      ipAddress: '198.51.100.20',
      userAgent: 'probe/1.0',
    });
    expect(rateLimited.details).toMatchObject({
      reason: 'rate_limit',
      count: 10,
      firstAt: '2026-12-05T10:00:00.000Z',
      lastAt: '2026-12-05T10:00:30.000Z',
      sample: { hostname: 'host-1' },
    });
    expect(rows.find((r) => r.details.reason === 'enrollment_key_not_found')!.details.count).toBe(1);
  });

  it('a flush with nothing new since the last one writes nothing', async () => {
    recordAggregatedRefusal(c, enrollRefusal());
    await flushAggregatedRefusals();
    createAuditLogAsyncMock.mockClear();
    await flushAggregatedRefusals();
    expect(createAuditLogAsyncMock).not.toHaveBeenCalled();
  });

  it('keeps sources apart, and folds an IPv6 source to its /64', async () => {
    recordAggregatedRefusal(c, enrollRefusal());
    getTrustedClientIpMock.mockReturnValue('2001:db8:5:6::1');
    recordAggregatedRefusal(c, enrollRefusal());
    getTrustedClientIpMock.mockReturnValue('2001:db8:5:6::2');
    recordAggregatedRefusal(c, enrollRefusal());

    await flushAggregatedRefusals();

    const rows = createAuditLogAsyncMock.mock.calls.map((call) => (call as unknown[])[0] as Record<string, any>);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.details.source === '2001:db8:5:6::/64')!.details.count).toBe(2);
    expect(rows.find((r) => r.details.source === '198.51.100.20')!.details.count).toBe(1);
  });

  it('counts a known device\'s refusals in one row per interval that names the device and its tenant, whatever the source', async () => {
    const subject = {
      orgId: '22222222-2222-4222-8222-222222222222',
      actorType: 'agent' as const,
      actorId: 'agent-synthetic-1',
      resourceId: '11111111-1111-4111-8111-111111111111',
    };
    const cooldown = { action: 'agent.mtls.renew.denied', reason: 'attempt_rate_limited', resourceType: 'device', subject };
    for (let i = 0; i < 10; i++) {
      getTrustedClientIpMock.mockReturnValue(`203.0.113.${i + 1}`);
      recordAggregatedRefusal(c, cooldown);
    }
    // Another device's refusals stay in their own row.
    recordAggregatedRefusal(c, { ...cooldown, subject: { ...subject, resourceId: '33333333-3333-4333-8333-333333333333' } });

    await flushAggregatedRefusals();

    const rows = createAuditLogAsyncMock.mock.calls.map((call) => (call as unknown[])[0] as Record<string, any>);
    expect(rows).toHaveLength(2);
    const first = rows.find((r) => r.resourceId === subject.resourceId)!;
    expect(first).toMatchObject({
      orgId: subject.orgId,
      actorType: 'agent',
      action: 'agent.mtls.renew.denied',
      resourceType: 'device',
      result: 'denied',
    });
    expect(first.details).toMatchObject({
      reason: 'attempt_rate_limited',
      aggregated: true,
      count: 10,
      source: '203.0.113.1',
      rawActorId: 'agent-synthetic-1',
    });
  });

  describe('a refusal about a value that stays the same', () => {
    const subjectN = (n: number) => ({
      orgId: '22222222-2222-4222-8222-222222222222',
      actorType: 'agent' as const,
      actorId: `agent-${n}`,
      resourceId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    });
    const withheld = (n: number, reported: string) => ({
      action: 'device.role.self_reported_privileged_flip_blocked',
      reason: 'agent_reported_role_withheld',
      resourceType: 'device',
      subject: subjectN(n),
      value: `server->${reported}`,
      sample: { from: 'server', reported },
    });
    const rows = () => createAuditLogAsyncMock.mock.calls.map((call) => (call as unknown[])[0] as Record<string, any>);

    it('the same report over many intervals writes one row, when it first appears', async () => {
      for (let interval = 0; interval < 5; interval++) {
        for (let beat = 0; beat < 3; beat++) recordAggregatedRefusal(c, withheld(1, 'workstation'));
        await flushAggregatedRefusals();
      }
      expect(rows()).toHaveLength(1);
      expect(rows()[0]).toMatchObject({
        orgId: '22222222-2222-4222-8222-222222222222',
        action: 'device.role.self_reported_privileged_flip_blocked',
        resourceId: subjectN(1).resourceId,
      });
      expect(rows()[0]!.details).toMatchObject({ count: 1, sample: { from: 'server', reported: 'workstation' } });
    });

    it('a different value in a later interval writes a second row; a return to a value already written writes none', async () => {
      recordAggregatedRefusal(c, withheld(1, 'workstation'));
      await flushAggregatedRefusals();
      recordAggregatedRefusal(c, withheld(1, 'nas'));
      recordAggregatedRefusal(c, withheld(1, 'nas'));
      await flushAggregatedRefusals();
      recordAggregatedRefusal(c, withheld(1, 'workstation'));
      await flushAggregatedRefusals();
      expect(rows().map((r) => r.details.sample.reported)).toEqual(['workstation', 'nas']);
    });

    it('two different values within one interval each write their own row, naming that value', async () => {
      recordAggregatedRefusal(c, withheld(1, 'workstation'));
      recordAggregatedRefusal(c, withheld(1, 'unknown'));
      await flushAggregatedRefusals();
      expect(rows()).toHaveLength(2);
      expect(rows().map((r) => [r.resourceId, r.details.count, r.details.sample])).toEqual([
        [subjectN(1).resourceId, 1, { from: 'server', reported: 'workstation' }],
        [subjectN(1).resourceId, 1, { from: 'server', reported: 'unknown' }],
      ]);
      // A repeat of either value afterwards writes nothing.
      for (let interval = 0; interval < 3; interval++) {
        recordAggregatedRefusal(c, withheld(1, 'unknown'));
        recordAggregatedRefusal(c, withheld(1, 'workstation'));
        await flushAggregatedRefusals();
      }
      expect(rows()).toHaveLength(2);
    });

    it('holds at most a bounded number of values per device in one interval; a value past it is counted in the overflow row and written in a later interval', async () => {
      const roles = Array.from({ length: REFUSAL_AUDIT_VALUES_PER_SUBJECT + 2 }, (_, i) => `role-${i}`);
      for (const role of roles) recordAggregatedRefusal(c, withheld(1, role));
      await flushAggregatedRefusals();
      const own = rows().filter((r) => r.details.source !== 'other');
      expect(own.map((r) => r.details.sample.reported)).toEqual(roles.slice(0, REFUSAL_AUDIT_VALUES_PER_SUBJECT));
      const overflow = rows().find((r) => r.details.source === 'other')!;
      expect(overflow.details.count).toBe(2);
      expect(overflow.details.overflowSubjects).toEqual([{ orgId: subjectN(1).orgId, resourceId: subjectN(1).resourceId }]);

      createAuditLogAsyncMock.mockClear();
      for (const role of roles) recordAggregatedRefusal(c, withheld(1, role));
      await flushAggregatedRefusals();
      // The values already written are remembered; the two that were only counted in the overflow row get their own rows now.
      expect(rows().map((r) => r.details.sample.reported)).toEqual(roles.slice(REFUSAL_AUDIT_VALUES_PER_SUBJECT));
    });

    it('the device cap counts devices, not values: one device with many values does not push another device into the overflow row', async () => {
      for (let i = 0; i < REFUSAL_AUDIT_MAX_SUBJECTS - 2; i++) recordAggregatedRefusal(c, withheld(i, 'workstation'));
      for (let v = 0; v < REFUSAL_AUDIT_VALUES_PER_SUBJECT; v++) recordAggregatedRefusal(c, withheld(REFUSAL_AUDIT_MAX_SUBJECTS - 2, `role-${v}`));
      recordAggregatedRefusal(c, withheld(REFUSAL_AUDIT_MAX_SUBJECTS - 1, 'workstation'));
      await flushAggregatedRefusals();
      expect(rows().some((r) => r.details.source === 'other')).toBe(false);
      expect(rows().filter((r) => r.resourceId === subjectN(REFUSAL_AUDIT_MAX_SUBJECTS - 1).resourceId)).toHaveLength(1);
      expect(rows()).toHaveLength(REFUSAL_AUDIT_MAX_SUBJECTS - 1 + REFUSAL_AUDIT_VALUES_PER_SUBJECT);
    });

    it('a device past the device cap is counted in the overflow row and written in a later interval', async () => {
      for (let i = 0; i < REFUSAL_AUDIT_MAX_SUBJECTS + 1; i++) recordAggregatedRefusal(c, withheld(i, 'workstation'));
      await flushAggregatedRefusals();
      expect(rows().find((r) => r.details.source === 'other')!.details.overflowSubjects).toEqual([
        { orgId: subjectN(REFUSAL_AUDIT_MAX_SUBJECTS).orgId, resourceId: subjectN(REFUSAL_AUDIT_MAX_SUBJECTS).resourceId },
      ]);
      createAuditLogAsyncMock.mockClear();
      // (Device 0 first: remembering the new device's value forgets the oldest, device 0's.)
      recordAggregatedRefusal(c, withheld(0, 'workstation'));
      recordAggregatedRefusal(c, withheld(REFUSAL_AUDIT_MAX_SUBJECTS, 'workstation'));
      await flushAggregatedRefusals();
      expect(rows().map((r) => r.resourceId)).toEqual([subjectN(REFUSAL_AUDIT_MAX_SUBJECTS).resourceId]);
    });

    it('each device is remembered on its own', async () => {
      recordAggregatedRefusal(c, withheld(1, 'workstation'));
      recordAggregatedRefusal(c, withheld(2, 'workstation'));
      await flushAggregatedRefusals();
      recordAggregatedRefusal(c, withheld(1, 'workstation'));
      recordAggregatedRefusal(c, withheld(2, 'workstation'));
      await flushAggregatedRefusals();
      expect(rows()).toHaveLength(2);
    });

    it('writes the same value again once the repeat interval has passed', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.UTC(2026, 11, 1));
      recordAggregatedRefusal(c, withheld(1, 'workstation'));
      await flushAggregatedRefusals();
      vi.setSystemTime(Date.UTC(2026, 11, 1) + REFUSAL_AUDIT_REPEAT_INTERVAL_MS - 1);
      recordAggregatedRefusal(c, withheld(1, 'workstation'));
      await flushAggregatedRefusals();
      expect(rows()).toHaveLength(1);
      vi.setSystemTime(Date.UTC(2026, 11, 1) + REFUSAL_AUDIT_REPEAT_INTERVAL_MS);
      recordAggregatedRefusal(c, withheld(1, 'workstation'));
      await flushAggregatedRefusals();
      expect(rows()).toHaveLength(2);
    });

    it('remembers at most a bounded number of values; the oldest is forgotten first', async () => {
      for (let i = 0; i < REFUSAL_AUDIT_REMEMBERED_VALUES; i++) recordAggregatedRefusal(c, withheld(i, 'workstation'));
      await flushAggregatedRefusals();
      recordAggregatedRefusal(c, withheld(REFUSAL_AUDIT_REMEMBERED_VALUES, 'workstation'));
      await flushAggregatedRefusals();
      createAuditLogAsyncMock.mockClear();
      // The first device was forgotten to make room; the second was not.
      recordAggregatedRefusal(c, withheld(1, 'workstation'));
      recordAggregatedRefusal(c, withheld(0, 'workstation'));
      await flushAggregatedRefusals();
      expect(rows().map((r) => r.resourceId)).toEqual([subjectN(0).resourceId]);
    });

    it('refusals without a value are still counted on every interval', async () => {
      const cooldown = { action: 'agent.mtls.renew.denied', reason: 'attempt_rate_limited', resourceType: 'device', subject: subjectN(1) };
      recordAggregatedRefusal(c, cooldown);
      await flushAggregatedRefusals();
      recordAggregatedRefusal(c, cooldown);
      await flushAggregatedRefusals();
      expect(rows()).toHaveLength(2);
    });
  });

  describe('a device that moved to another organization', () => {
    const deviceId = '11111111-1111-4111-8111-111111111111';
    const subjectIn = (orgId: string) => ({ orgId, actorType: 'agent' as const, actorId: 'agent-synthetic-1', resourceId: deviceId });
    const orgA = '22222222-2222-4222-8222-222222222222';
    const orgB = '44444444-4444-4444-8444-444444444444';
    const rows = () => createAuditLogAsyncMock.mock.calls.map((call) => (call as unknown[])[0] as Record<string, any>);

    it('counts its refusals after the move in a row of the new organization, naming only the sources seen there', async () => {
      const cooldown = { action: 'agent.mtls.renew.denied', reason: 'attempt_rate_limited', resourceType: 'device' };
      getTrustedClientIpMock.mockReturnValue('203.0.113.1');
      recordAggregatedRefusal(c, { ...cooldown, subject: subjectIn(orgA) });
      getTrustedClientIpMock.mockReturnValue('203.0.113.2');
      recordAggregatedRefusal(c, { ...cooldown, subject: subjectIn(orgB) });
      await flushAggregatedRefusals();
      const byOrg = new Map(rows().map((r) => [r.orgId, r]));
      expect(rows()).toHaveLength(2);
      expect(byOrg.get(orgA)!.details.sources).toEqual(['203.0.113.1']);
      expect(byOrg.get(orgB)!.details.sources).toEqual(['203.0.113.2']);
    });

    it('writes a value it already wrote for the old organization again for the new one', async () => {
      const withheld = (orgId: string) => ({
        action: 'device.role.self_reported_privileged_flip_blocked',
        reason: 'agent_reported_role_withheld',
        resourceType: 'device',
        subject: subjectIn(orgId),
        value: 'server->workstation',
        sample: { from: 'server', reported: 'workstation' },
      });
      recordAggregatedRefusal(c, withheld(orgA));
      await flushAggregatedRefusals();
      recordAggregatedRefusal(c, withheld(orgB));
      await flushAggregatedRefusals();
      expect(rows().map((r) => r.orgId)).toEqual([orgA, orgB]);
    });
  });

  it('a full table of anonymous sources does not move a device\'s refusals into the overflow row', async () => {
    for (let i = 0; i < REFUSAL_AUDIT_MAX_SOURCES; i++) {
      getTrustedClientIpMock.mockReturnValue(`10.${Math.floor(i / 65536) % 256}.${Math.floor(i / 256) % 256}.${i % 256}`);
      recordAggregatedRefusal(c, enrollRefusal());
    }
    getTrustedClientIpMock.mockReturnValue('203.0.113.9');
    const subject = {
      orgId: '22222222-2222-4222-8222-222222222222',
      actorType: 'agent' as const,
      actorId: 'agent-synthetic-1',
      resourceId: '11111111-1111-4111-8111-111111111111',
    };
    recordAggregatedRefusal(c, { action: 'agent.mtls.renew.denied', reason: 'attempt_rate_limited', resourceType: 'device', subject });

    await flushAggregatedRefusals();

    const rows = createAuditLogAsyncMock.mock.calls.map((call) => (call as unknown[])[0] as Record<string, any>);
    const deviceRow = rows.find((r) => r.action === 'agent.mtls.renew.denied')!;
    expect(deviceRow).toMatchObject({ orgId: subject.orgId, resourceId: subject.resourceId });
    expect(deviceRow.details.count).toBe(1);
    expect(deviceRow.details.sources).toEqual(['203.0.113.9']);
  });

  it('names the distinct sources of a device\'s refusals, up to a bound', async () => {
    const subject = {
      orgId: '22222222-2222-4222-8222-222222222222',
      actorType: 'agent' as const,
      actorId: 'agent-synthetic-1',
      resourceId: '11111111-1111-4111-8111-111111111111',
    };
    for (let i = 0; i < 80; i++) {
      getTrustedClientIpMock.mockReturnValue(`203.0.113.${(i % 60) + 1}`);
      recordAggregatedRefusal(c, { action: 'agent.mtls.renew.denied', reason: 'attempt_rate_limited', resourceType: 'device', subject });
    }
    await flushAggregatedRefusals();
    const row = (createAuditLogAsyncMock.mock.calls[0] as unknown[])[0] as Record<string, any>;
    expect(row.details.count).toBe(80);
    expect(row.details.sources).toHaveLength(50);
    expect(row.details.sources[0]).toBe('203.0.113.1');
  });

  it('caps the devices it tracks; further devices are counted in one overflow row that names the first of them', async () => {
    const refusal = (n: number) => ({
      action: 'agent.mtls.renew.denied',
      reason: 'attempt_rate_limited',
      resourceType: 'device',
      subject: {
        orgId: '22222222-2222-4222-8222-222222222222',
        actorType: 'agent' as const,
        actorId: `agent-${n}`,
        resourceId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
      },
    });
    for (let i = 0; i < REFUSAL_AUDIT_MAX_SUBJECTS + 3; i++) recordAggregatedRefusal(c, refusal(i));
    recordAggregatedRefusal(c, refusal(REFUSAL_AUDIT_MAX_SUBJECTS));
    await flushAggregatedRefusals();
    const rows = createAuditLogAsyncMock.mock.calls.map((call) => (call as unknown[])[0] as Record<string, any>);
    expect(rows).toHaveLength(REFUSAL_AUDIT_MAX_SUBJECTS + 1);
    const overflow = rows.find((r) => r.details.source === 'other')!;
    expect(overflow.details.count).toBe(4);
    expect(overflow.details.overflowSubjects).toHaveLength(3);
    expect(overflow.details.overflowSubjects[0]).toEqual({
      orgId: '22222222-2222-4222-8222-222222222222',
      resourceId: `00000000-0000-4000-8000-${String(REFUSAL_AUDIT_MAX_SUBJECTS).padStart(12, '0')}`,
    });
  });

  it('stores each sample value cut to the bound, whatever length the caller sent', async () => {
    recordAggregatedRefusal(c, enrollRefusal({ sample: { hostname: 'h'.repeat(5000), path: 'p'.repeat(5000) } }));
    await flushAggregatedRefusals();
    const row = (createAuditLogAsyncMock.mock.calls[0] as unknown[])[0] as Record<string, any>;
    expect(row.details.sample.hostname).toHaveLength(REFUSAL_AUDIT_SAMPLE_MAX_CHARS);
    expect(row.details.sample.path).toHaveLength(REFUSAL_AUDIT_SAMPLE_MAX_CHARS);
    expect(row.resourceName).toBeUndefined();
  });

  it('caps the sources it tracks; refusals from further sources are counted in one overflow row', async () => {
    for (let i = 0; i < REFUSAL_AUDIT_MAX_SOURCES + 25; i++) {
      getTrustedClientIpMock.mockReturnValue(`10.${Math.floor(i / 65536) % 256}.${Math.floor(i / 256) % 256}.${i % 256}`);
      recordAggregatedRefusal(c, enrollRefusal());
    }
    await flushAggregatedRefusals();
    const rows = createAuditLogAsyncMock.mock.calls.map((call) => (call as unknown[])[0] as Record<string, any>);
    expect(rows).toHaveLength(REFUSAL_AUDIT_MAX_SOURCES + 1);
    const overflow = rows.find((r) => r.details.source === 'other')!;
    expect(overflow.details.count).toBe(25);
    expect(overflow.ipAddress).toBeUndefined();
    // Attribution is not lost: the overflow row names the sources it absorbed, up to a bound.
    expect(overflow.details.overflowSources).toHaveLength(25);
    expect(overflow.details.overflowSources).toContain(`10.0.${Math.floor(REFUSAL_AUDIT_MAX_SOURCES / 256)}.${REFUSAL_AUDIT_MAX_SOURCES % 256}`);
  });

  it('bounds the overflow source sample and counts every distinct source it saw up to that bound once', async () => {
    for (let i = 0; i < REFUSAL_AUDIT_MAX_SOURCES; i++) {
      getTrustedClientIpMock.mockReturnValue(`10.0.${Math.floor(i / 256) % 256}.${i % 256}`);
      recordAggregatedRefusal(c, enrollRefusal());
    }
    for (let i = 0; i < REFUSAL_AUDIT_OVERFLOW_SOURCE_SAMPLE + 40; i++) {
      getTrustedClientIpMock.mockReturnValue(`172.16.${Math.floor(i / 256)}.${i % 256}`);
      recordAggregatedRefusal(c, enrollRefusal());
      recordAggregatedRefusal(c, enrollRefusal());
    }
    await flushAggregatedRefusals();
    const rows = createAuditLogAsyncMock.mock.calls.map((call) => (call as unknown[])[0] as Record<string, any>);
    const overflow = rows.find((r) => r.details.source === 'other')!;
    expect(overflow.details.count).toBe(2 * (REFUSAL_AUDIT_OVERFLOW_SOURCE_SAMPLE + 40));
    expect(overflow.details.overflowSources).toHaveLength(REFUSAL_AUDIT_OVERFLOW_SOURCE_SAMPLE);
    expect(new Set(overflow.details.overflowSources).size).toBe(REFUSAL_AUDIT_OVERFLOW_SOURCE_SAMPLE);
  });

  it('flushes on its own interval once a refusal has been recorded', async () => {
    vi.useFakeTimers();
    recordAggregatedRefusal(c, enrollRefusal());
    expect(createAuditLogAsyncMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(REFUSAL_AUDIT_FLUSH_INTERVAL_MS);
    expect(createAuditLogAsyncMock).toHaveBeenCalledTimes(1);
    expect(REFUSAL_AUDIT_FLUSH_INTERVAL_MS).toBe(60_000);
  });

  it('an interval that ends while the previous flush is still writing starts no second flush beside it', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    createAuditLogAsyncMock.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    recordAggregatedRefusal(c, enrollRefusal());
    await vi.advanceTimersByTimeAsync(REFUSAL_AUDIT_FLUSH_INTERVAL_MS);
    expect(createAuditLogAsyncMock).toHaveBeenCalledTimes(1);

    getTrustedClientIpMock.mockReturnValue('198.51.100.21');
    recordAggregatedRefusal(c, enrollRefusal());
    await vi.advanceTimersByTimeAsync(REFUSAL_AUDIT_FLUSH_INTERVAL_MS);
    expect(createAuditLogAsyncMock).toHaveBeenCalledTimes(1);

    release();
    await vi.advanceTimersByTimeAsync(REFUSAL_AUDIT_FLUSH_INTERVAL_MS);
    expect(createAuditLogAsyncMock).toHaveBeenCalledTimes(2);
  });

  it('a flush of a thousand rows holds at most a few database writes at once, started in recording order', async () => {
    expect(REFUSAL_AUDIT_FLUSH_CONCURRENCY).toBeGreaterThanOrEqual(1);
    expect(REFUSAL_AUDIT_FLUSH_CONCURRENCY).toBeLessThanOrEqual(8);
    const recorded: string[] = [];
    for (let i = 0; i < REFUSAL_AUDIT_MAX_SOURCES; i++) {
      const ip = `10.1.${Math.floor(i / 256)}.${i % 256}`;
      recorded.push(ip);
      getTrustedClientIpMock.mockReturnValue(ip);
      recordAggregatedRefusal(c, enrollRefusal());
    }
    let inFlight = 0;
    let peak = 0;
    const started: string[] = [];
    createAuditLogAsyncMock.mockImplementation(async (params) => {
      started.push((params as { details: { source: string } }).details.source);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      inFlight -= 1;
    });

    await flushAggregatedRefusals();

    expect(createAuditLogAsyncMock).toHaveBeenCalledTimes(REFUSAL_AUDIT_MAX_SOURCES);
    expect(peak).toBeLessThanOrEqual(REFUSAL_AUDIT_FLUSH_CONCURRENCY);
    expect(started).toEqual(recorded);
  });

  it('one failed row does not stop the rest of the flush', async () => {
    for (let i = 0; i < 10; i++) {
      getTrustedClientIpMock.mockReturnValue(`10.2.0.${i}`);
      recordAggregatedRefusal(c, enrollRefusal());
    }
    createAuditLogAsyncMock.mockRejectedValueOnce(new Error('insert failed'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await flushAggregatedRefusals();
    error.mockRestore();
    expect(createAuditLogAsyncMock).toHaveBeenCalledTimes(10);
  });

  it('starts its interval timer outside the context of the request that first records a refusal', () => {
    const requestContext = new AsyncLocalStorage<string>();
    let contextAtTimerStart: string | undefined = 'not started';
    const realSetInterval = globalThis.setInterval;
    const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((...args: Parameters<typeof setInterval>) => {
      contextAtTimerStart = requestContext.getStore();
      return realSetInterval(...args);
    }) as typeof setInterval);
    try {
      requestContext.run('first-request', () => recordAggregatedRefusal(c, enrollRefusal()));
    } finally {
      spy.mockRestore();
    }
    expect(contextAtTimerStart).toBeUndefined();
  });

  describe('shutdown drain', () => {
    it('writes the pending counts, then drains the audit retry queue', async () => {
      const order: string[] = [];
      createAuditLogAsyncMock.mockImplementation(async () => {
        order.push('refusal-row');
      });
      drainAuditRetryQueueMock.mockImplementation(async () => {
        order.push('retry-drain');
        return { attempted: 0, successful: 0, dropped: 0 };
      });
      recordAggregatedRefusal(c, enrollRefusal());
      getTrustedClientIpMock.mockReturnValue('198.51.100.21');
      recordAggregatedRefusal(c, enrollRefusal());

      await drainAuditWritesForShutdown(5_000);

      expect(order).toEqual(['refusal-row', 'refusal-row', 'retry-drain']);
    });

    it('waits for running corrections before the drain, and leaves the drain half of the time (#14783)', async () => {
      const order: string[] = [];
      waitForRunningCorrectionsMock.mockImplementationOnce(async () => { order.push('corrections'); });
      drainAuditRetryQueueMock.mockImplementationOnce(async () => {
        order.push('retry-drain');
        return { attempted: 0, successful: 0, dropped: 0 };
      });
      await drainAuditWritesForShutdown(5_000);
      expect(order).toEqual(['corrections', 'retry-drain']);
      expect(waitForRunningCorrectionsMock).toHaveBeenLastCalledWith(2_500);
    });

    it('waits for an interval flush that is still writing before it drains the audit retry queue', async () => {
      const order: string[] = [];
      let finishRow: () => void = () => undefined;
      createAuditLogAsyncMock.mockImplementationOnce(() => new Promise<void>((resolve) => {
        finishRow = () => {
          order.push('refusal-row');
          resolve();
        };
      }));
      drainAuditRetryQueueMock.mockImplementation(async () => {
        order.push('retry-drain');
        return { attempted: 0, successful: 0, dropped: 0 };
      });
      recordAggregatedRefusal(c, enrollRefusal());
      const intervalFlush = flushAggregatedRefusals();

      const drained = drainAuditWritesForShutdown(5_000);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(drainAuditRetryQueueMock).not.toHaveBeenCalled();

      finishRow();
      await drained;
      await intervalFlush;
      expect(order).toEqual(['refusal-row', 'retry-drain']);
    });

    it('retries every queued audit row once at shutdown, whatever its backoff', async () => {
      await drainAuditWritesForShutdown(5_000);
      expect(drainAuditRetryQueueMock).toHaveBeenCalledWith({ nowMs: Number.MAX_SAFE_INTEGER });
    });

    it('still drains the retry queue when the final flush fails', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      createAuditLogAsyncMock.mockRejectedValue(new Error('pool closed'));
      recordAggregatedRefusal(c, enrollRefusal());
      await drainAuditWritesForShutdown(5_000);
      error.mockRestore();
      expect(drainAuditRetryQueueMock).toHaveBeenCalledTimes(1);
    });

    it('gives up at its time bound when the database does not answer', async () => {
      vi.useFakeTimers();
      createAuditLogAsyncMock.mockImplementation(() => new Promise<void>(() => undefined));
      recordAggregatedRefusal(c, enrollRefusal());
      let settled = false;
      void drainAuditWritesForShutdown(5_000).then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
    });

    it('waits for a flush already writing before it drains the retry queue', async () => {
      const order: string[] = [];
      let release!: () => void;
      createAuditLogAsyncMock.mockImplementationOnce(
        () => new Promise<void>((resolve) => {
          release = () => {
            order.push('refusal-row');
            resolve();
          };
        }),
      );
      drainAuditRetryQueueMock.mockImplementation(async () => {
        order.push('retry-drain');
        return { attempted: 0, successful: 0, dropped: 0 };
      });
      recordAggregatedRefusal(c, enrollRefusal());
      const running = flushAggregatedRefusals();

      const drained = drainAuditWritesForShutdown(5_000);
      await new Promise((resolve) => setImmediate(resolve));
      expect(order).toEqual([]);
      release();
      await Promise.all([running, drained]);

      expect(order).toEqual(['refusal-row', 'retry-drain']);
    });

    it('also writes counts recorded while an earlier flush was writing', async () => {
      let release!: () => void;
      createAuditLogAsyncMock.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
      recordAggregatedRefusal(c, enrollRefusal());
      const running = flushAggregatedRefusals();
      getTrustedClientIpMock.mockReturnValue('198.51.100.21');
      recordAggregatedRefusal(c, enrollRefusal());

      const drained = drainAuditWritesForShutdown(5_000);
      await new Promise((resolve) => setImmediate(resolve));
      release();
      await Promise.all([running, drained]);

      const sources = createAuditLogAsyncMock.mock.calls.map((call) => ((call as unknown[])[0] as Record<string, any>).details.source);
      expect(sources).toEqual(['198.51.100.20', '198.51.100.21']);
    });

    it('is the audit task of the drain phase of API shutdown', () => {
      const source = readFileSync(fileURLToPath(new URL('../index.ts', import.meta.url)), 'utf8');
      const task = source.slice(source.indexOf('const boundedAuditDrainTask'));
      expect(task.slice(0, 400)).toMatch(/drainAuditWritesForShutdown\(/);
      expect(source).toMatch(/name: 'drain', tasks: \[boundedAuditDrainTask/);
    });
  });
});
