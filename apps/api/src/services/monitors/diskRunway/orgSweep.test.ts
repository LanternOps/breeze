import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const state = { held: false, contexts: [] as string[], results: [] as unknown[][], events: [] as string[] };
  return {
    state,
    execute: vi.fn(async (_query?: unknown) => {
      if (!state.held) throw new Error('query outside a DB context');
      return state.results.shift() ?? [];
    }),
    evaluateDevice: vi.fn(),
    resolveAlert: vi.fn(),
    stage: vi.fn(),
    drain: vi.fn(),
    capture: vi.fn(),
  };
});

vi.mock('../../../db', () => ({
  db: { execute: mocks.execute },
  hasDbAccessContext: () => mocks.state.held,
  withSystemDbAccessContext: async (fn: () => Promise<unknown>, label?: string) => {
    mocks.state.contexts.push(label ?? '?');
    mocks.state.held = true;
    try { return await fn(); } finally { mocks.state.held = false; }
  },
}));
vi.mock('../../alertService', () => ({
  evaluateDiskRunwayAlertsForDevice: mocks.evaluateDevice,
  resolveAlert: mocks.resolveAlert,
  RESOLVABLE_ALERT_STATUSES: ['active', 'acknowledged', 'suppressed'],
}));
vi.mock('../../hardwareHealth/retirementOutbox', () => ({ stageRetiredSubjectResolution: mocks.stage }));
vi.mock('../../subjectAlertOutbox', () => ({ drainSubjectAlertOutbox: mocks.drain }));
vi.mock('../../sentry', () => ({ captureException: mocks.capture }));

import { evaluateDiskRunwayAlertsForOrg } from './orgSweep';

const ORG = '00000000-0000-4000-8000-0000000000a1';
const TODAY = '2027-03-01';
const D1 = '00000000-0000-4000-8000-0000000000d1';
const D2 = '00000000-0000-4000-8000-0000000000d2';
const D3 = '00000000-0000-4000-8000-0000000000d3';

function gate(o: { status?: string; type?: string; hasMonitor?: boolean; hasOpenAlert?: boolean } | null) {
  mocks.state.results.push(o === null ? [] : [{
    status: o.status ?? 'active',
    type: o.type ?? 'customer',
    has_monitor: o.hasMonitor ?? true,
    has_open_alert: o.hasOpenAlert ?? false,
  }]);
}
const retirable = (rows: Array<{ id: string; device_id: string }>) => mocks.state.results.push(rows);
const candidates = (ids: string[]) => mocks.state.results.push(ids.map((device_id) => ({ device_id })));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.state.held = false;
  mocks.state.contexts.length = 0;
  mocks.state.results.length = 0;
  mocks.state.events.length = 0;
  mocks.evaluateDevice.mockImplementation(async (deviceId: string) => {
    if (mocks.state.held) throw new Error('evaluated inside a held context');
    mocks.state.events.push(`evaluate:${deviceId}`);
    return [`alert-${deviceId}`];
  });
  mocks.drain.mockImplementation(async (deviceId: string) => {
    if (mocks.state.held) throw new Error('drained inside a held context');
    mocks.state.events.push(`drain:${deviceId}`);
  });
  mocks.resolveAlert.mockResolvedValue(true);
  mocks.stage.mockResolvedValue(undefined);
});

describe('evaluateDiskRunwayAlertsForOrg (#13090)', () => {
  it('refuses to run inside a held DB context', async () => {
    mocks.state.held = true;
    await expect(evaluateDiskRunwayAlertsForOrg(ORG, TODAY)).rejects.toThrow(/no DB context/);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('rejects a day that is not a calendar day before reading anything', async () => {
    await expect(evaluateDiskRunwayAlertsForOrg(ORG, '2027-02-30')).rejects.toThrow(RangeError);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it.each([
    ['an inactive org', { status: 'suspended' }],
    ['a Quick Support org', { type: 'quick_support' }],
    ['a holding org', { type: 'unassigned_pool' }],
  ])('skips %s without reading devices', async (_name, o) => {
    gate({ ...o, hasMonitor: true, hasOpenAlert: true });
    const r = await evaluateDiskRunwayAlertsForOrg(ORG, TODAY);
    expect(r).toMatchObject({ gated: false, candidates: 0, retired: 0 });
    expect(mocks.execute).toHaveBeenCalledTimes(1);
    expect(mocks.evaluateDevice).not.toHaveBeenCalled();
  });

  it('skips an org that no longer exists', async () => {
    gate(null);
    expect(await evaluateDiskRunwayAlertsForOrg(ORG, TODAY)).toMatchObject({ gated: false });
    expect(mocks.execute).toHaveBeenCalledTimes(1);
  });

  it('returns gated:false and evaluates nothing when neither a definition nor an open alert exists: one read', async () => {
    gate({ hasMonitor: false, hasOpenAlert: false });
    const r = await evaluateDiskRunwayAlertsForOrg(ORG, TODAY);
    expect(r).toMatchObject({ orgId: ORG, today: TODAY, gated: false, candidates: 0, devicesEvaluated: 0, retired: 0, alertIds: [] });
    expect(mocks.execute).toHaveBeenCalledTimes(1);
    expect(mocks.state.contexts).toEqual(['disk-runway.gate']);
    expect(mocks.evaluateDevice).not.toHaveBeenCalled();
    expect(mocks.drain).not.toHaveBeenCalled();
  });

  it('the gate counts a partner-wide definition and passes the org\'s own partner', async () => {
    gate({ hasMonitor: true });
    retirable([]);
    candidates([]);
    await evaluateDiskRunwayAlertsForOrg(ORG, TODAY);
    const gateSql = JSON.stringify(mocks.execute.mock.calls[0]![0]);
    expect(gateSql).toContain('org_id IS NULL');
    expect(gateSql).toContain('partner_id');
    expect(gateSql).toContain('disk_runway');
  });

  it('an open alert alone passes the gate, so a removed monitor\'s alerts can still be retired', async () => {
    gate({ hasMonitor: false, hasOpenAlert: true });
    retirable([{ id: 'alert-old', device_id: D1 }]);
    candidates([]);
    const r = await evaluateDiskRunwayAlertsForOrg(ORG, TODAY);
    expect(r).toMatchObject({ gated: true, retired: 1, candidates: 0 });
    expect(mocks.resolveAlert).toHaveBeenCalledWith('alert-old', 'Volume no longer has a storage forecast', undefined, true, 'source_retired');
    expect(mocks.stage).toHaveBeenCalledWith('alert-old');
  });

  it('retires in its own transaction, never inside the per-device pass', async () => {
    gate({});
    retirable([{ id: 'a1', device_id: D1 }, { id: 'a2', device_id: D1 }]);
    candidates([D2]);
    mocks.resolveAlert.mockImplementation(async () => {
      expect(mocks.state.held).toBe(true);
      return true;
    });
    const r = await evaluateDiskRunwayAlertsForOrg(ORG, TODAY);
    expect(r.retired).toBe(2);
    expect(mocks.state.contexts).toEqual(['disk-runway.gate', 'disk-runway.retire', 'disk-runway.candidates']);
  });

  it('an alert another caller resolved first is not staged or counted', async () => {
    gate({});
    retirable([{ id: 'a1', device_id: D1 }]);
    candidates([]);
    mocks.resolveAlert.mockResolvedValueOnce(false);
    const r = await evaluateDiskRunwayAlertsForOrg(ORG, TODAY);
    expect(r.retired).toBe(0);
    expect(mocks.stage).not.toHaveBeenCalled();
  });

  it('a failed retirement is reported and the evaluation still runs', async () => {
    gate({});
    retirable([{ id: 'a1', device_id: D1 }]);
    candidates([D2]);
    mocks.stage.mockRejectedValueOnce(new Error('no envelope'));
    const r = await evaluateDiskRunwayAlertsForOrg(ORG, TODAY);
    expect(r).toMatchObject({ retirementFailed: true, retired: 0, devicesEvaluated: 1 });
    expect(mocks.capture).toHaveBeenCalledWith(expect.any(Error), undefined,
      expect.objectContaining({ area: 'monitors', issue: 'disk_runway_retire_failed', orgId: ORG }));
    // Nothing was retired, so only the candidate is drained.
    expect(mocks.drain.mock.calls.map(([id]) => id)).toEqual([D2]);
  });

  it('hands every candidate the day it was given, with no context held', async () => {
    gate({});
    retirable([]);
    candidates([D1, D2]);
    const r = await evaluateDiskRunwayAlertsForOrg(ORG, TODAY);
    expect(mocks.evaluateDevice.mock.calls).toEqual([[D1, TODAY], [D2, TODAY]]);
    expect(r).toMatchObject({ gated: true, candidates: 2, devicesEvaluated: 2, devicesFailed: 0, alertIds: [`alert-${D1}`, `alert-${D2}`] });
  });

  it('one device failure is reported and does not stop the others', async () => {
    gate({});
    retirable([]);
    candidates([D1, D2, D3]);
    mocks.evaluateDevice.mockImplementation(async (deviceId: string) => {
      if (deviceId === D2) throw new RangeError('not a calendar day');
      return [`alert-${deviceId}`];
    });
    const r = await evaluateDiskRunwayAlertsForOrg(ORG, TODAY);
    expect(r).toMatchObject({ candidates: 3, devicesEvaluated: 2, devicesFailed: 1, alertIds: [`alert-${D1}`, `alert-${D3}`] });
    expect(mocks.capture).toHaveBeenCalledWith(expect.any(RangeError), undefined,
      expect.objectContaining({ area: 'monitors', issue: 'disk_runway_device_failed', orgId: ORG, deviceId: D2 }));
    // A failed device is still drained: another of its rules may have staged a dispatch.
    expect(mocks.drain.mock.calls.map(([id]) => id)).toEqual([D1, D2, D3]);
  });

  it('drains every evaluated device and every retired device after commit', async () => {
    gate({});
    retirable([{ id: 'a1', device_id: D1 }, { id: 'a2', device_id: D3 }]);
    candidates([D1, D2]);
    await evaluateDiskRunwayAlertsForOrg(ORG, TODAY);
    expect(mocks.state.events).toEqual([
      `evaluate:${D1}`, `drain:${D1}`, `evaluate:${D2}`, `drain:${D2}`, `drain:${D3}`,
    ]);
  });

  it('a failed drain is reported and counted; the minute tick retries it', async () => {
    gate({});
    retirable([]);
    candidates([D1, D2]);
    mocks.drain.mockRejectedValueOnce(new Error('redis down'));
    const r = await evaluateDiskRunwayAlertsForOrg(ORG, TODAY);
    expect(r).toMatchObject({ devicesEvaluated: 2, devicesFailed: 0, drainsFailed: 1 });
    expect(mocks.capture).toHaveBeenCalledWith(expect.any(Error), undefined,
      expect.objectContaining({ issue: 'disk_runway_drain_failed', deviceId: D1 }));
  });

  it('a failed gate or candidate read fails the org (the job is retried)', async () => {
    mocks.execute.mockRejectedValueOnce(new Error('db down'));
    await expect(evaluateDiskRunwayAlertsForOrg(ORG, TODAY)).rejects.toThrow('db down');

    gate({});
    retirable([]);
    mocks.execute
      .mockImplementationOnce(async () => mocks.state.results.shift() ?? [])
      .mockImplementationOnce(async () => mocks.state.results.shift() ?? [])
      .mockRejectedValueOnce(new Error('candidates failed'));
    await expect(evaluateDiskRunwayAlertsForOrg(ORG, TODAY)).rejects.toThrow('candidates failed');
    expect(mocks.evaluateDevice).not.toHaveBeenCalled();
  });

  it('throws on a candidate id that is not a string', async () => {
    gate({});
    retirable([]);
    mocks.state.results.push([{ device_id: 42 }]);
    await expect(evaluateDiskRunwayAlertsForOrg(ORG, TODAY)).rejects.toThrow(TypeError);
  });
});
