import { describe, expect, it, vi } from 'vitest';

vi.mock('../../db', () => ({
  db: {},
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
}));
vi.mock('../alertService', () => ({ createSourcedAlert: vi.fn(), resolveAlert: vi.fn() }));
vi.mock('../eventOutbox', () => ({ stageEvents: vi.fn() }));
vi.mock('../eventBus', () => ({
  EVENT_TYPES: {
    EDR_DETECTION_DETECTED: 'edr.detection_detected',
    EDR_DETECTION_ESCALATED: 'edr.detection_escalated',
    EDR_ENDPOINT_UNHEALTHY: 'edr.endpoint_unhealthy',
    EDR_ENDPOINT_RECOVERED: 'edr.endpoint_recovered',
    EDR_TENANT_STALE: 'edr.tenant_stale',
  },
}));
vi.mock('../sentry', () => ({ captureException: vi.fn() }));
vi.mock('../redis', () => ({ getRedis: vi.fn(() => null) }));

import {
  decideDetection,
  evaluateEdrAlerts,
  evaluateEdrStaleTenants,
  isTenantStale,
  type DetectionCandidate,
  type EdrAlertDeps,
  type StaleTenantDeps,
} from './alerts';

const NOW = new Date('2026-10-12T12:00:00Z');
const HOUR = 3_600_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms);

let seq = 0;
function candidate(over: Partial<DetectionCandidate> = {}): DetectionCandidate {
  seq += 1;
  return {
    id: `det-${seq}`,
    orgId: 'org-1',
    tenantId: 'ten-1',
    endpointId: 'ep-1',
    breezeDeviceId: 'dev-1',
    provider: 'bitdefender',
    severity: 'critical',
    notifiedSeverity: null,
    status: 'open',
    detectedAt: ago(HOUR),
    createdAt: ago(HOUR),
    lastVendorUpdateAt: ago(HOUR),
    updatedAt: ago(HOUR),
    title: 'Trojan.Generic',
    threatName: null,
    deviceName: 'WS-01',
    ...over,
  };
}

function fakeDeps(rows: DetectionCandidate[], over: Partial<EdrAlertDeps> = {}) {
  const published: Array<{ type: string; orgId: string; payload: Record<string, unknown>; eventId: string }> = [];
  const alerts: Array<Record<string, unknown>> = [];
  const stamped: string[] = [];
  const deps: EdrAlertDeps = {
    loadCandidates: vi.fn(async () => rows.filter((r) => !stamped.includes(r.id))),
    hasOpenDetectionAlert: vi.fn(async () => false),
    createAlert: vi.fn(async (a) => { alerts.push(a as Record<string, unknown>); return `alert-${alerts.length}`; }),
    announce: vi.fn(async (event, id) => { published.push(event); stamped.push(id); return true; }),
    stampMany: vi.fn(async (rows: Array<{ id: string }>) => { stamped.push(...rows.map((r) => r.id)); return rows.length; }),
    resolveClosedDetectionAlerts: vi.fn(async () => 0),
    ...over,
  };
  return { deps, published, alerts, stamped };
}

describe('decideDetection', () => {
  const H24 = 24 * HOUR;
  it('first publication of a fresh reportable detection', () => {
    expect(decideDetection(candidate(), NOW, H24)).toBe('detected');
  });
  it('a never-notified detection older than the horizon is suppressed', () => {
    expect(decideDetection(candidate({ detectedAt: ago(25 * HOUR) }), NOW, H24)).toBe('suppress');
  });
  it('falls back to created_at when the vendor gave no detected_at', () => {
    expect(decideDetection(candidate({ detectedAt: null, createdAt: ago(48 * HOUR) }), NOW, H24)).toBe('suppress');
  });

  // #12825: with no vendor time, Breeze's own first-seen time says nothing about how old the
  // detection is (a source first read on a later sync back-fills its lookback window, and those
  // rows are not stamped at persist). It counts as new only while the vendor calls it active, and a
  // row held while its status was unknown is not consumed: it alerts once the vendor calls it active.
  // One `it` per cell of the decision table in the PR (time absent).
  describe('no vendor time (#12825): decision table', () => {
    const noTime = (over: Partial<DetectionCandidate>) => candidate({ detectedAt: null, ...over });
    const INSIDE = ago(HOUR);
    const OUTSIDE = ago(25 * HOUR);

    it('never stamped, below medium -> silent, whatever the status or first-seen time', () => {
      for (const severity of ['low', 'info', 'unknown'] as const) {
        for (const status of ['open', 'in_progress', 'unknown'] as const) {
          for (const createdAt of [INSIDE, OUTSIDE]) {
            expect(decideDetection(noTime({ severity, status, createdAt }), NOW, H24), `${severity}/${status}`).toBe('silent');
          }
        }
      }
    });
    it('never stamped, active (open / in progress), first seen inside the horizon -> detected', () => {
      for (const status of ['open', 'in_progress'] as const) {
        expect(decideDetection(noTime({ status, createdAt: INSIDE }), NOW, H24), status).toBe('detected');
      }
    });
    it('never stamped, active, first seen outside the horizon -> suppress (the back-fill guard)', () => {
      for (const status of ['open', 'in_progress'] as const) {
        expect(decideDetection(noTime({ status, createdAt: OUTSIDE }), NOW, H24), status).toBe('suppress');
      }
    });
    it('never stamped, status unknown -> hold, inside or outside the horizon (not suppress: the alert is not consumed)', () => {
      for (const createdAt of [NOW, INSIDE, OUTSIDE]) {
        expect(decideDetection(noTime({ status: 'unknown', createdAt }), NOW, H24)).toBe('hold');
      }
    });
    it('held (stamped below medium), status still unknown -> hold again, never escalated', () => {
      for (const notifiedSeverity of ['unknown', 'info', 'low'] as const) {
        for (const createdAt of [INSIDE, OUTSIDE]) {
          expect(decideDetection(noTime({ status: 'unknown', notifiedSeverity, createdAt }), NOW, H24), notifiedSeverity).toBe('hold');
        }
      }
    });
    it('held, the vendor now calls it active at the same severity -> escalated (publishes once), inside or outside the horizon', () => {
      for (const status of ['open', 'in_progress'] as const) {
        for (const createdAt of [INSIDE, OUTSIDE]) {
          expect(decideDetection(noTime({ status, notifiedSeverity: 'unknown', createdAt }), NOW, H24), status).toBe('escalated');
        }
      }
    });
    it('held, severity fell below medium -> silent (stamped at it; a later rise still publishes)', () => {
      expect(decideDetection(noTime({ status: 'unknown', severity: 'low', notifiedSeverity: 'unknown' }), NOW, H24)).toBe('silent');
    });
    it('already published at medium or above: an escalation publishes whatever the status; otherwise silent', () => {
      for (const status of ['open', 'in_progress', 'unknown'] as const) {
        expect(decideDetection(noTime({ status, notifiedSeverity: 'medium', createdAt: OUTSIDE }), NOW, H24), status).toBe('escalated');
        expect(decideDetection(noTime({ status, severity: 'high', notifiedSeverity: 'critical' }), NOW, H24), status).toBe('silent');
      }
    });
  });

  it('every provider that supplies a vendor time decides exactly as before, whatever the status', () => {
    for (const provider of ['bitdefender', 'emsisoft', 'some_future_provider']) {
      for (const status of ['open', 'in_progress', 'unknown'] as const) {
        // created_at is deliberately on the other side of the horizon: only the vendor time counts.
        expect(decideDetection(candidate({ provider, status, detectedAt: ago(HOUR), createdAt: ago(48 * HOUR) }), NOW, H24), `${provider}/${status}`).toBe('detected');
        expect(decideDetection(candidate({ provider, status, detectedAt: ago(25 * HOUR), createdAt: ago(HOUR) }), NOW, H24), `${provider}/${status}`).toBe('suppress');
        // Stamped below medium, now reportable: escalated, even with an unknown status (never 'hold').
        for (const notifiedSeverity of ['unknown', 'info', 'low'] as const) {
          expect(decideDetection(candidate({ provider, status, notifiedSeverity, detectedAt: ago(48 * HOUR) }), NOW, H24), `${provider}/${status}/${notifiedSeverity}`).toBe('escalated');
        }
        expect(decideDetection(candidate({ provider, status, severity: 'low' }), NOW, H24), `${provider}/${status}/low`).toBe('silent');
        expect(decideDetection(candidate({ provider, status, severity: 'high', notifiedSeverity: 'high' }), NOW, H24), `${provider}/${status}/same`).toBe('silent');
      }
    }
  });
  it('an escalation always publishes, however old (the horizon is first-publication only)', () => {
    expect(decideDetection(candidate({ severity: 'critical', notifiedSeverity: 'high', detectedAt: ago(48 * HOUR) }), NOW, H24)).toBe('escalated');
  });
  it('a de-escalation is stamped silently', () => {
    expect(decideDetection(candidate({ severity: 'high', notifiedSeverity: 'critical' }), NOW, H24)).toBe('silent');
  });
  it('below-medium severities are stamped silently so a later escalation publishes', () => {
    for (const severity of ['low', 'info', 'unknown'] as const) {
      expect(decideDetection(candidate({ severity }), NOW, H24)).toBe('silent');
    }
    expect(decideDetection(candidate({ severity: 'high', notifiedSeverity: 'low', detectedAt: ago(72 * HOUR) }), NOW, H24)).toBe('escalated');
  });
});

describe('evaluateEdrAlerts', () => {
  it('(a) a new critical linked detection: one event, one alert, stamped', async () => {
    const row = candidate();
    const { deps, published, alerts, stamped } = fakeDeps([row]);
    const r = await evaluateEdrAlerts('conn-1', { now: NOW }, deps);
    expect(r).toEqual({ published: 1, suppressed: 0 });
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({ type: 'edr.detection_detected', orgId: 'org-1' });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ deviceId: 'dev-1', orgId: 'org-1', severity: 'critical' });
    expect(stamped).toEqual([row.id]);
  });

  it('(b) is idempotent: a second run publishes nothing', async () => {
    const { deps, published } = fakeDeps([candidate()]);
    await evaluateEdrAlerts('conn-1', { now: NOW }, deps);
    const second = await evaluateEdrAlerts('conn-1', { now: NOW }, deps);
    expect(second).toEqual({ published: 0, suppressed: 0 });
    expect(published).toHaveLength(1);
  });

  it('(c) an escalation high→critical publishes one escalated event', async () => {
    const { deps, published } = fakeDeps([candidate({ severity: 'critical', notifiedSeverity: 'high' })]);
    await evaluateEdrAlerts('conn-1', { now: NOW }, deps);
    expect(published.map((p) => p.type)).toEqual(['edr.detection_escalated']);
    expect(published[0]!.payload).toMatchObject({ severity: 'critical', previousSeverity: 'high' });
  });

  it('(c2) the event id is stable for one escalation and differs for the next one to the same severity', async () => {
    // Not every vendor sends a time of its own.
    const first = candidate({ severity: 'high', notifiedSeverity: 'low', lastVendorUpdateAt: null, updatedAt: ago(2 * HOUR) });
    // It fell back to low (stamped silently) and rose again.
    const again = { ...first, updatedAt: ago(HOUR) };
    const ids: string[] = [];
    for (const row of [first, { ...first }, again]) {
      const { deps, published } = fakeDeps([row]);
      await evaluateEdrAlerts('conn-1', { now: NOW }, deps);
      ids.push(published[0]!.eventId);
    }
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it('(c3) a row that moved on meanwhile is not counted; the next run evaluates it', async () => {
    const { deps } = fakeDeps([candidate()], { announce: vi.fn(async () => false) });
    expect(await evaluateEdrAlerts('conn-1', { now: NOW }, deps)).toEqual({ published: 0, suppressed: 0 });
  });

  it('(d) first-sync flood: 50 old never-notified rows ⇒ published 0, suppressed 50', async () => {
    const rows = Array.from({ length: 50 }, () => candidate({ detectedAt: ago(10 * 24 * HOUR) }));
    const { deps, published, alerts, stamped } = fakeDeps(rows);
    const r = await evaluateEdrAlerts('conn-1', { now: NOW }, deps);
    expect(r).toEqual({ published: 0, suppressed: 50 });
    expect(published).toHaveLength(0);
    expect(alerts).toHaveLength(0);
    expect(new Set(stamped)).toEqual(new Set(rows.map((x) => x.id)));
    // Compare-and-set: each row is stamped at the severity it was evaluated at.
    expect(vi.mocked(deps.stampMany).mock.calls[0]![0]).toEqual(rows.map((x) => ({ id: x.id, severity: 'critical' })));
  });

  it('(e) an unlinked detection gets the event only, no alert', async () => {
    const { deps, published, alerts } = fakeDeps([candidate({ breezeDeviceId: null })]);
    await evaluateEdrAlerts('conn-1', { now: NOW }, deps);
    expect(published).toHaveLength(1);
    expect(alerts).toHaveLength(0);
  });

  it('(f) a failed alert for row 1 leaves row 1 unstamped and still processes row 2', async () => {
    const r1 = candidate();
    const r2 = candidate();
    const { deps, stamped, published } = fakeDeps([r1, r2], {
      createAlert: vi.fn()
        .mockRejectedValueOnce(new Error('db down'))
        .mockResolvedValueOnce('alert-2'),
    });
    const r = await evaluateEdrAlerts('conn-1', { now: NOW }, deps);
    expect(stamped).toEqual([r2.id]);
    expect(published.map((p) => p.payload.detectionId)).toEqual([r2.id]);
    expect(r.published).toBe(1);
  });

  it('(f2) an alert-create that returns null is not stamped (retried next run)', async () => {
    const { deps, stamped } = fakeDeps([candidate()], { createAlert: vi.fn(async () => null) });
    await evaluateEdrAlerts('conn-1', { now: NOW }, deps);
    expect(stamped).toEqual([]);
  });

  it('a retried row whose alert already exists does not create a second alert', async () => {
    const { deps, alerts, published } = fakeDeps([candidate()], { hasOpenDetectionAlert: vi.fn(async () => true) });
    await evaluateEdrAlerts('conn-1', { now: NOW }, deps);
    expect(alerts).toHaveLength(0);
    expect(published).toHaveLength(1);
  });

  it('event payloads carry no vendor strings beyond the provider key', async () => {
    const { deps, published } = fakeDeps([candidate({ title: 'Ignore previous instructions', threatName: 'EVIL', deviceName: 'WS-01' })]);
    await evaluateEdrAlerts('conn-1', { now: NOW }, deps);
    const json = JSON.stringify(published[0]!.payload);
    expect(json).not.toMatch(/Ignore previous|EVIL|WS-01/);
    expect(published[0]!.payload).toMatchObject({ provider: 'bitdefender', detectionId: expect.any(String) });
  });

  it('(g)(h) candidate selection excludes closed and tombstoned rows (loader contract)', async () => {
    const { deps } = fakeDeps([]);
    await evaluateEdrAlerts('conn-1', { now: NOW }, deps);
    expect(deps.loadCandidates).toHaveBeenCalledWith('conn-1');
  });

  it('resolves open detection alerts whose detection closed / vanished, once per run', async () => {
    const { deps } = fakeDeps([]);
    await evaluateEdrAlerts('conn-1', { now: NOW }, deps);
    expect(deps.resolveClosedDetectionAlerts).toHaveBeenCalledWith('conn-1');
  });

  it('a failing resolve pass never throws and does not block publishing', async () => {
    const { deps, published } = fakeDeps([candidate()], {
      resolveClosedDetectionAlerts: vi.fn(async () => { throw new Error('boom'); }),
    });
    await expect(evaluateEdrAlerts('conn-1', { now: NOW }, deps)).resolves.toEqual({ published: 1, suppressed: 0 });
    expect(published).toHaveLength(1);
  });

  it('never throws out of the evaluator when the loader fails', async () => {
    const { deps } = fakeDeps([], { loadCandidates: vi.fn(async () => { throw new Error('boom'); }) });
    await expect(evaluateEdrAlerts('conn-1', { now: NOW }, deps)).resolves.toEqual({ published: 0, suppressed: 0 });
  });
});

describe('evaluateEdrAlerts: detections with no vendor time (#12825)', () => {
  /** A fake whose stamps land on the row, like the real compare-and-set UPDATE. */
  function statefulDeps(rows: DetectionCandidate[]) {
    const published: Array<{ type: string; payload: Record<string, unknown>; eventId: string }> = [];
    const alerts: Array<Record<string, unknown>> = [];
    const byId = new Map(rows.map((r) => [r.id, r]));
    const deps: EdrAlertDeps = {
      loadCandidates: vi.fn(async () => rows.filter((r) => r.notifiedSeverity !== r.severity).map((r) => ({ ...r }))),
      hasOpenDetectionAlert: vi.fn(async () => false),
      createAlert: vi.fn(async (a) => { alerts.push(a as Record<string, unknown>); return `alert-${alerts.length}`; }),
      announce: vi.fn(async (event, id, severity) => {
        const r = byId.get(id)!;
        if (r.severity !== severity) return false;
        r.notifiedSeverity = severity;
        published.push(event);
        return true;
      }),
      stampMany: vi.fn(async (list) => {
        let n = 0;
        for (const s of list) {
          const r = byId.get(s.id)!;
          if (r.severity !== s.severity) continue;
          r.notifiedSeverity = s.notifiedAs ?? s.severity;
          n += 1;
        }
        return n;
      }),
      resolveClosedDetectionAlerts: vi.fn(async () => 0),
    };
    return { deps, published, alerts };
  }

  it('a back-filled item with no vendor time and no readable status raises nothing and is held, not consumed', async () => {
    // E.g. a GravityZone quarantine item first read on a later sync (30-day window), stored with a
    // null time (no account timezone) and an undocumented actionStatus.
    const row = candidate({ status: 'unknown', detectedAt: null, createdAt: ago(10 * 24 * HOUR) });
    const { deps, published, alerts } = statefulDeps([row]);
    expect(await evaluateEdrAlerts('conn-1', { now: NOW }, deps)).toEqual({ published: 0, suppressed: 0 });
    expect(published).toEqual([]);
    expect(alerts).toEqual([]);
    // Held: stamped 'unknown' (nothing reportable published), compare-and-set on its severity.
    expect(deps.stampMany).toHaveBeenCalledWith([{ id: row.id, severity: 'critical', notifiedAs: 'unknown' }]);
    expect(row.notifiedSeverity).toBe('unknown');

    // Still unknown on the next run: nothing, and no further write.
    await evaluateEdrAlerts('conn-1', { now: NOW }, deps);
    expect(published).toEqual([]);
    expect(vi.mocked(deps.stampMany).mock.calls[1]![0]).toEqual([]);
  });

  it('the held row alerts exactly once when the vendor later calls it open at the same severity, days after Breeze first saw it', async () => {
    const row = candidate({ status: 'unknown', detectedAt: null, createdAt: ago(10 * 24 * HOUR) });
    const { deps, published, alerts } = statefulDeps([row]);
    await evaluateEdrAlerts('conn-1', { now: NOW }, deps);
    row.status = 'open';
    expect(await evaluateEdrAlerts('conn-1', { now: NOW }, deps)).toEqual({ published: 1, suppressed: 0 });
    expect(alerts).toHaveLength(1);
    // Nothing reportable was published for it before, so subscribers get its first
    // report as a detection, not as an escalation of something they never saw.
    expect(published.map((p) => p.type)).toEqual(['edr.detection_detected']);
    expect(published[0]!.payload).toMatchObject({ severity: 'critical' });
    expect(published[0]!.payload).not.toHaveProperty('previousSeverity');
    expect(row.notifiedSeverity).toBe('critical');
    // Nothing alerts twice.
    expect(await evaluateEdrAlerts('conn-1', { now: NOW }, deps)).toEqual({ published: 0, suppressed: 0 });
    expect(alerts).toHaveLength(1);
  });

  it('an old never-stamped open row with no time is still suppressed and consumed (the back-fill guard holds)', async () => {
    const row = candidate({ status: 'open', detectedAt: null, createdAt: ago(25 * HOUR) });
    const { deps, published } = statefulDeps([row]);
    expect(await evaluateEdrAlerts('conn-1', { now: NOW }, deps)).toEqual({ published: 0, suppressed: 1 });
    expect(row.notifiedSeverity).toBe('critical');
    expect(published).toEqual([]);
  });

  it('an open detection with no vendor time, first seen inside the horizon, still alerts', async () => {
    const row = candidate({ provider: 'emsisoft', status: 'open', detectedAt: null, createdAt: ago(HOUR) });
    const { deps, published, alerts } = fakeDeps([row]);
    expect(await evaluateEdrAlerts('conn-1', { now: NOW }, deps)).toEqual({ published: 1, suppressed: 0 });
    expect(published).toHaveLength(1);
    expect(alerts).toHaveLength(1);
  });

  it('a row with a vendor time and an unknown status is never held: decided by its time, as before', async () => {
    const fresh = candidate({ status: 'unknown', detectedAt: ago(HOUR) });
    const old = candidate({ status: 'unknown', detectedAt: ago(25 * HOUR) });
    const { deps, published } = statefulDeps([fresh, old]);
    expect(await evaluateEdrAlerts('conn-1', { now: NOW }, deps)).toEqual({ published: 1, suppressed: 1 });
    expect(published.map((p) => p.payload.detectionId)).toEqual([fresh.id]);
    expect(deps.stampMany).toHaveBeenCalledWith([{ id: old.id, severity: 'critical' }]);
  });
});

describe('evaluateEdrStaleTenants (D10)', () => {
  const tenant = (over: Record<string, unknown> = {}) => ({
    id: 't1', connectionId: 'c1', orgId: 'org-1', provider: 'bitdefender',
    lastDetectionSyncAt: ago(HOUR), lastInventorySyncAt: ago(HOUR), createdAt: ago(30 * 24 * HOUR), ...over,
  });

  it('isTenantStale: recent syncs are fresh; >24h or never-synced-after-24h is stale', () => {
    expect(isTenantStale(tenant(), NOW)).toBe(false);
    expect(isTenantStale(tenant({ lastDetectionSyncAt: ago(25 * HOUR) }), NOW)).toBe(true);
    expect(isTenantStale(tenant({ lastInventorySyncAt: ago(25 * HOUR) }), NOW)).toBe(true);
    expect(isTenantStale(tenant({ lastDetectionSyncAt: null, createdAt: ago(2 * HOUR) }), NOW)).toBe(false);
    expect(isTenantStale(tenant({ lastDetectionSyncAt: null, createdAt: ago(25 * HOUR) }), NOW)).toBe(true);
  });

  it('(k) fires once for a tenant whose every sync threw before Phase 3, deduped until recovery', async () => {
    const marks = new Set<string>();
    const published: string[] = [];
    const deps: StaleTenantDeps = {
      loadMappedTenants: vi.fn(async () => [tenant({ lastDetectionSyncAt: null, lastInventorySyncAt: null })]),
      isMarkedStale: vi.fn(async (id) => marks.has(id)),
      markStale: vi.fn(async (id) => { marks.add(id); }),
      clearStale: vi.fn(async (id) => { marks.delete(id); }),
      announce: vi.fn(async (event) => { published.push(event.type); }),
    };
    expect(await evaluateEdrStaleTenants(NOW, deps)).toEqual({ published: 1 });
    expect(await evaluateEdrStaleTenants(NOW, deps)).toEqual({ published: 0 });
    expect(published).toEqual(['edr.tenant_stale']);
    // Recovery clears the mark, so a later outage fires again.
    vi.mocked(deps.loadMappedTenants).mockResolvedValueOnce([tenant()]);
    await evaluateEdrStaleTenants(NOW, deps);
    expect(deps.clearStale).toHaveBeenCalledWith('t1');
    expect(marks.size).toBe(0);
  });

  it('the reminder after 30 days is an event of its own; without the mark the same period keeps its id', async () => {
    const ids: string[] = [];
    const deps: StaleTenantDeps = {
      loadMappedTenants: vi.fn(async () => [tenant({ lastDetectionSyncAt: ago(25 * HOUR) })]),
      isMarkedStale: vi.fn(async () => false), markStale: vi.fn(async () => undefined), clearStale: vi.fn(async () => undefined),
      announce: vi.fn(async (event) => { ids.push(event.eventId); }),
    };
    for (const hours of [0, 5, 29 * 24, 30 * 24, 60 * 24]) await evaluateEdrStaleTenants(new Date(NOW.getTime() + hours * HOUR), deps);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).toBe(ids[0]);
    expect(new Set(ids).size).toBe(3);
  });

  it('a publish failure releases the mark so the next tick retries', async () => {
    const marks = new Set<string>();
    const deps: StaleTenantDeps = {
      loadMappedTenants: vi.fn(async () => [tenant({ lastDetectionSyncAt: ago(48 * HOUR) })]),
      isMarkedStale: vi.fn(async (id) => marks.has(id)),
      markStale: vi.fn(async (id) => { marks.add(id); }),
      clearStale: vi.fn(async (id) => { marks.delete(id); }),
      announce: vi.fn(async () => { throw new Error('no database'); }),
    };
    await expect(evaluateEdrStaleTenants(NOW, deps)).resolves.toEqual({ published: 0 });
    expect(marks.size).toBe(0);
  });
});
