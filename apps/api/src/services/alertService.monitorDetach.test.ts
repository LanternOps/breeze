/**
 * #13081 — detaching a monitor from a device resolves its open alerts there,
 * `source_retired`, in the same transaction that closes the episode.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const calls: string[] = [];
  const sets: Record<string, unknown>[] = [];
  const openAlerts: { current: Array<{ id: string; subjectKey: string | null }> } = { current: [] };
  const updateReturnResults: unknown[][] = [];
  const dbMock = {
    select: vi.fn(() => ({
      from: () => ({
        where: () => {
          calls.push('select open alerts');
          return Promise.resolve(openAlerts.current);
        },
      }),
    })),
    update: vi.fn(() => ({
      set: (s: Record<string, unknown>) => {
        sets.push(s);
        return {
          where: () => {
            const result = { returning: () => Promise.resolve(updateReturnResults.shift() ?? []) };
            return Object.assign(Promise.resolve(), result);
          },
        };
      },
    })),
  };
  return {
    calls,
    sets,
    openAlerts,
    updateReturnResults,
    dbMock,
    detachMock: vi.fn(async () => { calls.push('detach episode'); }),
    stageMock: vi.fn(async (id: string) => { calls.push(`stage ${id}`); }),
    publishEventMock: vi.fn(async (..._args: unknown[]) => 'evt'),
    isolatedMock: vi.fn(async (fn: () => Promise<unknown>) => {
      calls.push('open transaction');
      const out = await fn();
      calls.push('commit');
      return out;
    }),
  };
});

vi.mock('../db', () => ({
  db: h.dbMock,
  withSystemDbAccessContextIsolated: h.isolatedMock,
  withSystemDbAccessContext: async (fn: () => Promise<unknown>) => fn(),
  withDbTransaction: async (fn: () => Promise<unknown>) => fn(),
}));
vi.mock('../db/schema', () => ({
  alerts: {
    id: 'alerts.id', status: 'alerts.status', orgId: 'alerts.orgId', deviceId: 'alerts.deviceId',
    monitorId: 'alerts.monitorId', subjectKey: 'alerts.subjectKey', context: 'alerts.context',
  },
  alertRules: { id: 'alert_rules.id', templateId: 'alert_rules.templateId' },
  alertTemplates: { id: 'alert_templates.id' },
  alertCorrelations: {}, devices: {}, deviceGroups: {}, deviceGroupMemberships: {}, sites: {}, configPolicyAlertRules: {},
}));
vi.mock('./monitors/episodeService', () => ({
  detachMonitorFromDevice: h.detachMock,
  recordMonitorEvaluation: vi.fn(),
  recordRecoveryObservation: vi.fn(),
  linkEpisodeAlert: vi.fn(),
  allocateSubjectEpisode: vi.fn(),
  recordEpisodeResponse: vi.fn(),
}));
vi.mock('./hardwareHealth/retirementOutbox', () => ({ stageRetiredSubjectResolution: h.stageMock }));
vi.mock('./alertConditions', () => ({ evaluateConditions: vi.fn(), evaluateAutoResolveConditions: vi.fn(), interpolateTemplate: vi.fn((t: string) => t) }));
vi.mock('./alertCooldown', () => ({
  isCooldownActive: vi.fn(async () => false), setCooldown: vi.fn(async () => undefined),
  recordStateTransition: vi.fn(async () => undefined), isFlapping: vi.fn(async () => false),
}));
vi.mock('./eventBus', () => ({ publishEvent: h.publishEventMock }));
vi.mock('./deviceSiteResolver', () => ({ resolveDeviceSiteId: vi.fn(async () => 'site-1') }));
vi.mock('./alertCorrelationQueue', () => ({ enqueueAlertCorrelation: vi.fn() }));

import { detachMonitorAndRetireAlerts, MONITOR_DETACHED_RESOLUTION_NOTE } from './alertService';

const MONITOR = 'monitor-1';
const DEVICE = 'device-1';

const resolvedRow = (over: Record<string, unknown> = {}) => ({
  id: 'alert-1', orgId: 'org-1', ruleId: null, deviceId: DEVICE, subjectKey: null,
  triggeredAt: new Date('2026-11-01T00:00:00Z'), resolvedAt: new Date('2026-12-06T00:00:00Z'),
  resolvedBy: null, resolvedByPrincipalId: null, resolutionReason: 'source_retired', ...over,
});

beforeEach(() => {
  h.calls.length = 0;
  h.sets.length = 0;
  h.updateReturnResults.length = 0;
  h.openAlerts.current = [];
  vi.clearAllMocks();
});

describe('detachMonitorAndRetireAlerts (#13081)', () => {
  it('closes the episode and resolves the open device-level alert source_retired, in one transaction', async () => {
    h.openAlerts.current = [{ id: 'alert-1', subjectKey: null }];
    h.updateReturnResults.push([resolvedRow()]);

    const result = await detachMonitorAndRetireAlerts(MONITOR, DEVICE);

    expect(result).toEqual({ resolved: 1 });
    expect(h.detachMock).toHaveBeenCalledWith(MONITOR, DEVICE, expect.any(Date));
    expect(h.sets[0]).toMatchObject({
      status: 'resolved',
      resolutionReason: 'source_retired',
      resolutionNote: MONITOR_DETACHED_RESOLUTION_NOTE,
      resolvedBy: null,
    });
    expect(h.publishEventMock).toHaveBeenCalledWith(
      'alert.resolved', 'org-1',
      expect.objectContaining({ alertId: 'alert-1', resolutionReason: 'source_retired' }),
      'alert-service', expect.anything(),
    );
    expect(h.stageMock).not.toHaveBeenCalled();
    expect(h.calls).toEqual(['open transaction', 'detach episode', 'select open alerts', 'commit']);
  });

  it('defers a subject alert\'s recovery to the retirement outbox, staged in the same transaction', async () => {
    h.openAlerts.current = [{ id: 'alert-2', subjectKey: 'disk:C' }];
    h.updateReturnResults.push([resolvedRow({ id: 'alert-2', subjectKey: 'disk:C' })]);

    const result = await detachMonitorAndRetireAlerts(MONITOR, DEVICE);

    expect(result).toEqual({ resolved: 1 });
    expect(h.publishEventMock).not.toHaveBeenCalled();
    expect(h.stageMock).toHaveBeenCalledWith('alert-2');
    expect(h.calls.indexOf('stage alert-2')).toBeLessThan(h.calls.indexOf('commit'));
  });

  it('skips an alert another caller resolved first', async () => {
    h.openAlerts.current = [{ id: 'alert-3', subjectKey: 'disk:D' }, { id: 'alert-4', subjectKey: null }];
    h.updateReturnResults.push([], [resolvedRow({ id: 'alert-4' })]);

    const result = await detachMonitorAndRetireAlerts(MONITOR, DEVICE);

    expect(result).toEqual({ resolved: 1 });
    expect(h.stageMock).not.toHaveBeenCalled();
    expect(h.publishEventMock).toHaveBeenCalledTimes(1);
  });

  it('closes the episode even when the monitor left no open alert', async () => {
    const result = await detachMonitorAndRetireAlerts(MONITOR, DEVICE);
    expect(result).toEqual({ resolved: 0 });
    expect(h.detachMock).toHaveBeenCalledTimes(1);
    expect(h.dbMock.update).not.toHaveBeenCalled();
  });

  it('resolves nothing when closing the episode fails, so the next sweep retries the pair', async () => {
    h.openAlerts.current = [{ id: 'alert-1', subjectKey: null }];
    h.detachMock.mockRejectedValueOnce(new Error('episode close failed'));

    await expect(detachMonitorAndRetireAlerts(MONITOR, DEVICE)).rejects.toThrow('episode close failed');
    expect(h.dbMock.update).not.toHaveBeenCalled();
    expect(h.publishEventMock).not.toHaveBeenCalled();
  });
});
