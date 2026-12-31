import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BreezeEvent } from '../eventBus';
import { metricsRegistry } from '../metricsRegistry';

/**
 * Tool catalog W04 (#5219), plan Task A9 — the durable event trigger.
 * The candidate-flow read is a fake select queue; run creation and the
 * trigger scope are mocked. The owner predicate against real rows is
 * flowTriggers.integration.test.ts.
 */

const { selects, selectCalls } = vi.hoisted(() => ({
  selects: [] as unknown[],
  selectCalls: [] as Array<Array<{ op: string; args: unknown[] }>>,
}));

vi.mock('../../db', () => {
  function chain() {
    const ops: Array<{ op: string; args: unknown[] }> = [];
    selectCalls.push(ops);
    const proxy: unknown = new Proxy(() => {}, {
      get(_t, prop) {
        if (prop === 'then') {
          const value = selects.shift();
          return (res: (v: unknown) => void, rej: (e: unknown) => void) =>
            (value instanceof Error ? Promise.reject(value) : Promise.resolve(value ?? [])).then(res, rej);
        }
        return (...args: unknown[]) => { ops.push({ op: String(prop), args }); return proxy; };
      },
    });
    return proxy;
  }
  return {
    db: { select: () => chain() },
    runOutsideDbContext: (fn: () => unknown) => fn(),
    withSystemDbAccessContext: (fn: () => unknown) => fn(),
  };
});
vi.mock('../../config/env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config/env')>()),
  flowsEnabled: vi.fn(() => true),
}));
vi.mock('./runService', () => ({ createFlowRun: vi.fn() }));
vi.mock('./triggerScope', () => ({ buildTriggerScope: vi.fn() }));
vi.mock('./flowTriggerMetrics', () => ({
  recordFlowChainDepthRefused: vi.fn(), recordFlowScheduleAdmissionRefused: vi.fn(), recordFlowEventAdmissionRefused: vi.fn(),
  recordFlowEventCovered: vi.fn(), recordFlowEventRateLimited: vi.fn(),
}));
vi.mock('./quietPeriod', () => ({ claimFlowDevices: vi.fn(), takeFlowEventRunSlot: vi.fn() }));

import { flowsEnabled } from '../../config/env';
import { createFlowRun, type OccurrenceClaimedResult } from './runService';
import { buildTriggerScope } from './triggerScope';
import { recordFlowChainDepthRefused, recordFlowEventAdmissionRefused, recordFlowEventCovered, recordFlowEventRateLimited } from './flowTriggerMetrics';
import { claimFlowDevices, takeFlowEventRunSlot } from './quietPeriod';
import { eventMatchesFilter, flowEventTriggerSubscriber } from './eventTrigger';

const ORG = '11111111-1111-4111-8111-111111111111';
const PARTNER = '22222222-2222-4222-8222-222222222222';
const FLOW_A = '33333333-3333-4333-8333-333333333333';
const FLOW_B = '33333333-3333-4333-8333-444444444444';
const RUN_X = '88888888-8888-4888-8888-888888888888';
const EVENT_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
/** The org-owned-flow liveness read (organizations: active/trial, not deleted) — the event's org is live. */
const LIVE = [{ id: ORG }];

function event(over: Partial<BreezeEvent> = {}): BreezeEvent {
  return {
    id: EVENT_ID, type: 'alert.triggered', orgId: ORG, source: 'test', priority: 'normal',
    payload: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', severity: 'critical', alert: { ruleId: 'r1' } },
    metadata: { timestamp: '2026-10-25T10:00:00.000Z' },
    ...over,
  } as BreezeEvent;
}
function candidate(over: Record<string, unknown> = {}) {
  return {
    id: FLOW_A, orgId: ORG, partnerId: null,
    trigger: { type: 'event', event: 'alert.triggered', filter: { severity: 'critical' } },
    inputs: [{ name: 'note', type: 'string', required: false }],
    ...over,
  };
}
const handle = (e: BreezeEvent) => flowEventTriggerSubscriber.handler(e);

/** Every bound value in a drizzle where clause. */
function sqlValues(v: unknown, out: unknown[] = [], seen = new WeakSet<object>()): unknown[] {
  if (v === null || v === undefined) return out;
  if (typeof v !== 'object') { out.push(v); return out; }
  if (seen.has(v as object)) return out;
  seen.add(v as object);
  const name = (v as { constructor?: { name?: string } }).constructor?.name;
  if (name === 'StringChunk') return out;
  if (name === 'Param') { out.push((v as { value: unknown }).value); return out; }
  if (Array.isArray(v)) { for (const c of v) sqlValues(c, out, seen); return out; }
  const chunks = (v as { queryChunks?: unknown[] }).queryChunks;
  if (Array.isArray(chunks)) for (const c of chunks) sqlValues(c, out, seen);
  return out;
}

beforeEach(() => {
  selects.length = 0;
  selectCalls.length = 0;
  vi.mocked(flowsEnabled).mockReset().mockReturnValue(true);
  vi.mocked(createFlowRun).mockReset().mockResolvedValue({ created: true, runId: RUN_X, preApprovalsHonored: true });
  vi.mocked(buildTriggerScope).mockReset().mockImplementation(async ({ kind, orgId, event: e }) => ({
    kind, orgId, firedAt: '2026-10-25T10:00:00.000Z', event: { id: e!.id, type: e!.type }, payload: e!.payload as never,
  }));
  vi.mocked(recordFlowChainDepthRefused).mockReset();
  vi.mocked(recordFlowEventAdmissionRefused).mockReset();
  vi.mocked(claimFlowDevices).mockReset().mockImplementation(async (i) => ({ allowed: [...i.deviceIds], covered: [], release: async () => {} }));
  vi.mocked(takeFlowEventRunSlot).mockReset().mockResolvedValue(true);
});

describe('flowEventTriggerSubscriber', () => {
  it('is the durable subscriber the enable gate looks for', () => {
    expect(flowEventTriggerSubscriber.id).toBe('flow-event-trigger');
    expect(flowEventTriggerSubscriber.eventTypes).toBe('*');
    expect(flowEventTriggerSubscriber.retry).toEqual({ attempts: 5, backoffMs: 30_000 });
  });

  it.each([
    ['org-owned', {}],
    ['partner-wide', { orgId: null, partnerId: PARTNER }],
  ])('skips a %s flow for a device-less alert before target resolution', async (_name, ownership) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const metric = metricsRegistry.getSingleMetric('alert_device_consumer_skipped_total');
      const before = (await metric?.get())?.values.find(v => v.labels.consumer === 'flow')?.value ?? 0;
      selects.push([candidate(ownership)], LIVE);
      await handle(event({ payload: {
        severity: 'critical', alertId: 'alert-1', deviceId: null,
        owner: { kind: 'backup_workload', ref: 'workload-1' },
      } }));
      expect(createFlowRun).not.toHaveBeenCalled();
      expect(buildTriggerScope).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(FLOW_A), expect.objectContaining({
        reason: 'alert_has_no_device', alertId: 'alert-1', eventId: EVENT_ID, orgId: ORG,
        owner: { kind: 'backup_workload', ref: 'workload-1' },
      }));
      expect((await metricsRegistry.getSingleMetric('alert_device_consumer_skipped_total')?.get())?.values
        .find(v => v.labels.consumer === 'flow')?.value).toBe(before + 1);
    } finally {
      warn.mockRestore();
    }
  });

  it('matching filter creates a run', async () => {
    selects.push([candidate()], LIVE);
    await handle(event());
    expect(createFlowRun).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createFlowRun).mock.calls[0]![0]).toEqual({
      triggerKind: 'event', flowId: FLOW_A, orgId: ORG, dedupeKey: `event:${EVENT_ID}`, chainDepth: 0, causedByRunId: null,
      inputs: { note: null },
      scope: { firedAt: '2026-10-25T10:00:00.000Z', event: { id: EVENT_ID, type: 'alert.triggered' }, payload: event().payload },
      // #5221 B2: the cross-engine occurrence (consulted only for a converted flow).
      occurrence: { keys: [`event:${EVENT_ID}`], at: new Date('2026-10-25T10:00:00.000Z') },
    });
    expect(buildTriggerScope).toHaveBeenCalledWith({ kind: 'event', orgId: ORG, event: event() });
  });

  describe('occurrence claims (#5221 B2)', () => {
    const LEGACY_RUN = '99999999-9999-4999-8999-999999999999';
    // vi.mocked types createFlowRun by its LAST overload (no occurrence), which
    // cannot return `occurrence_claimed`; the event path uses the first one.
    const CLAIMED_BY_LEGACY = {
      created: false, reason: 'occurrence_claimed', claimedBy: { engine: 'legacy', legacyRunId: LEGACY_RUN, flowRunId: null },
    } satisfies OccurrenceClaimedResult as never;

    it('redelivery of a legacy-admitted event is a flow duplicate', async () => {
      // The legacy engine claimed `event:<id>` when it admitted the event; the
      // flow's claim inside createFlowRun conflicts and names that run. A
      // handled outcome: no throw (the queue would retry), no refusal metric.
      vi.mocked(createFlowRun).mockResolvedValue(CLAIMED_BY_LEGACY);
      selects.push([candidate()], LIVE);
      await expect(handle(event())).resolves.toBeUndefined();
      // The key is the one legacy writes for the same event (`event:${eventId}`).
      expect(vi.mocked(createFlowRun).mock.calls[0]![0]).toMatchObject({ occurrence: { keys: [`event:${EVENT_ID}`] } });
      expect(recordFlowEventAdmissionRefused).not.toHaveBeenCalled();
    });

    it('pre-claim legacy run history is honoured', async () => {
      // A legacy run admitted before the conversion existed has no claim row,
      // only automation_runs (automation_id, 'event:<id>'); claimOccurrence
      // reads it in the run transaction and the result is the same duplicate.
      vi.mocked(createFlowRun).mockResolvedValue(CLAIMED_BY_LEGACY);
      selects.push([candidate()], LIVE);
      await expect(handle(event())).resolves.toBeUndefined();
      expect(createFlowRun).toHaveBeenCalledTimes(1);
      // The history lookup needs the exact legacy spelling and the event's instant.
      expect(vi.mocked(createFlowRun).mock.calls[0]![0]).toMatchObject({
        occurrence: { keys: [`event:${EVENT_ID}`], at: new Date('2026-10-25T10:00:00.000Z') },
      });
      expect(recordFlowEventAdmissionRefused).not.toHaveBeenCalled();
    });

    it('an event without a usable timestamp carries no instant; one whose id is not a uuid carries no key', async () => {
      selects.push([candidate()], LIVE);
      await handle(event({ metadata: { timestamp: 'later' } } as Partial<BreezeEvent>));
      expect(vi.mocked(createFlowRun).mock.calls[0]![0]).toMatchObject({ occurrence: { keys: [`event:${EVENT_ID}`], at: null } });
      selects.push([candidate()], LIVE);
      await handle(event({ id: 'evt-not-a-uuid' }));
      expect(vi.mocked(createFlowRun).mock.calls[1]![0]).toMatchObject({ occurrence: { keys: [] } });
    });
  });

  it('non-matching filter creates none', async () => {
    selects.push([candidate({ trigger: { type: 'event', event: 'alert.triggered', filter: { severity: 'low' } } })]);
    await handle(event());
    expect(createFlowRun).not.toHaveBeenCalled();
    expect(buildTriggerScope).not.toHaveBeenCalled();
  });

  it('partner-wide flow matches events of its partner\'s orgs only', async () => {
    selects.push([candidate({ orgId: null, partnerId: PARTNER })]);
    await handle(event());
    // The owner predicate is in the candidate read: the event's own org, or a
    // partner-wide flow of the event org's partner (resolved in SQL from
    // organizations — never from the event).
    const where = selectCalls[0]!.find((o) => o.op === 'where')!.args[0];
    const values = sqlValues(where);
    expect(values).toContain(ORG);
    expect(values).toContain('alert.triggered');
    expect(values).not.toContain(PARTNER);
    expect(vi.mocked(createFlowRun).mock.calls[0]![0]).toMatchObject({ flowId: FLOW_A, orgId: ORG });
  });

  it('partner-wide flows only match events from orgs the schedule fan-out would reach (one shared predicate)', async () => {
    selects.push([]);
    await handle(event());
    // The candidate read (and its organizations subquery): every where clause built.
    const values = selectCalls.flatMap((ops) => ops.filter((o) => o.op === 'where').flatMap((o) => sqlValues(o.args[0])));
    expect(values).toContain(ORG);
    // loadPartnerOrgIds' live-org rule: not quick_support, not the holding
    // (unassigned_pool) org, not deleted, status active/trial.
    expect(values).toEqual(expect.arrayContaining(['quick_support', 'unassigned_pool', 'active', 'trial']));
  });

  it('redelivered event creates no second run', async () => {
    selects.push([candidate()], LIVE, [candidate()], LIVE);
    vi.mocked(createFlowRun)
      .mockResolvedValueOnce({ created: true, runId: RUN_X, preApprovalsHonored: true })
      .mockResolvedValueOnce({ created: false, reason: 'duplicate', runId: RUN_X, preApprovalsHonored: true });
    await handle(event());
    await expect(handle(event())).resolves.toBeUndefined();
    const keys = vi.mocked(createFlowRun).mock.calls.map(([i]) => i.dedupeKey);
    expect(keys).toEqual([`event:${EVENT_ID}`, `event:${EVENT_ID}`]);
  });

  it('own flow.run event is ignored', async () => {
    selects.push(
      [candidate({ trigger: { type: 'event', event: 'flow.run.completed', filter: {} } })],
      [{ flowId: FLOW_A, chainDepth: 0 }],
    );
    await handle(event({
      type: 'flow.run.completed' as BreezeEvent['type'],
      payload: { flowId: FLOW_A, runId: RUN_X, chainDepth: 0, status: 'completed' },
      metadata: { timestamp: '2026-10-25T10:00:00.000Z', flowRunId: RUN_X, flowChainDepth: 0 },
    }));
    expect(createFlowRun).not.toHaveBeenCalled();
  });

  it('another flow listening for flow.run.* inherits depth + 1 from the payload when metadata is absent', async () => {
    selects.push(
      [candidate({ id: FLOW_B, trigger: { type: 'event', event: 'flow.run.failed', filter: { status: 'failed' } } })],
      [{ flowId: FLOW_A, chainDepth: 1 }],
      LIVE,
    );
    await handle(event({
      type: 'flow.run.failed' as BreezeEvent['type'],
      payload: { flowId: FLOW_A, runId: RUN_X, chainDepth: 1, status: 'failed' },
      metadata: { timestamp: '2026-10-25T10:00:00.000Z' },
    }));
    expect(vi.mocked(createFlowRun).mock.calls[0]![0]).toMatchObject({ flowId: FLOW_B, chainDepth: 2, causedByRunId: RUN_X });
  });

  it('chain depth 4 is refused', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    selects.push([candidate({ id: FLOW_B })], [{ flowId: FLOW_A, chainDepth: 3 }]);
    await handle(event({ metadata: { timestamp: '2026-10-25T10:00:00.000Z', flowRunId: RUN_X, flowChainDepth: 3 } }));
    expect(createFlowRun).not.toHaveBeenCalled();
    expect(recordFlowChainDepthRefused).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('alert event published by a flow step inherits its depth', async () => {
    selects.push([candidate({ id: FLOW_B, trigger: { type: 'event', event: 'alert.resolved', filter: {} } })], [{ flowId: FLOW_A, chainDepth: 1 }], LIVE);
    await handle(event({
      type: 'alert.resolved',
      metadata: { timestamp: '2026-10-25T10:00:00.000Z', flowRunId: RUN_X, flowChainDepth: 1 },
    }));
    expect(vi.mocked(createFlowRun).mock.calls[0]![0]).toMatchObject({ flowId: FLOW_B, chainDepth: 2, causedByRunId: RUN_X });
  });

  it('event from the flow\'s own run is ignored whatever its type', async () => {
    selects.push([candidate({ trigger: { type: 'event', event: 'alert.resolved', filter: {} } })], [{ flowId: FLOW_A, chainDepth: 0 }]);
    await handle(event({
      type: 'alert.resolved',
      metadata: { timestamp: '2026-10-25T10:00:00.000Z', flowRunId: RUN_X, flowChainDepth: 0 },
    }));
    expect(createFlowRun).not.toHaveBeenCalled();
  });

  it('ancestry with a depth but no run id is refused (never reset to 0)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    selects.push([candidate()]);
    await handle(event({ metadata: { timestamp: '2026-10-25T10:00:00.000Z', flowChainDepth: 2 } }));
    expect(createFlowRun).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('DB failure throws for retry', async () => {
    selects.push(new Error('connection terminated'));
    await expect(handle(event())).rejects.toThrow('connection terminated');
  });

  it('a createFlowRun failure throws after the other flows were tried', async () => {
    selects.push([candidate(), candidate({ id: FLOW_B })], LIVE);
    vi.mocked(createFlowRun).mockRejectedValueOnce(new Error('insert failed')).mockResolvedValueOnce({ created: true, runId: RUN_X, preApprovalsHonored: true });
    await expect(handle(event())).rejects.toThrow('insert failed');
    expect(createFlowRun).toHaveBeenCalledTimes(2);
  });

  it('a full queue is logged, counted, not retried', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    selects.push([candidate()], LIVE);
    vi.mocked(createFlowRun).mockResolvedValue({ created: false, reason: 'flow_queue_full' });
    await expect(handle(event())).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    expect(recordFlowEventAdmissionRefused).toHaveBeenCalledTimes(1);
    expect(recordFlowEventAdmissionRefused).toHaveBeenCalledWith('flow_queue_full');
    warn.mockRestore();
  });

  it.each(['flow_monthly_cap_reached', 'owner_monthly_cap_reached'] as const)(
    'monthly cap refusal (%s) is handled, not retried (W5)',
    async (reason) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      selects.push([candidate()], LIVE);
      vi.mocked(createFlowRun).mockResolvedValue({ created: false, reason });
      await expect(handle(event())).resolves.toBeUndefined();
      expect(recordFlowEventAdmissionRefused).toHaveBeenCalledWith(reason);
      expect(warn.mock.calls.map((c) => c.join(' ')).join('\n')).toContain(reason);
      warn.mockRestore();
    },
  );

  it('a malformed trigger filter is skipped with a warn naming the flow', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    warn.mockClear();
    selects.push([candidate({ trigger: { type: 'event', event: 'alert.triggered', filter: ['severity'] } })]);
    await handle(event());
    expect(createFlowRun).not.toHaveBeenCalled();
    expect(warn.mock.calls.map((c) => c.join(' ')).join('\n')).toContain(FLOW_A);
    warn.mockRestore();
  });

  // Review finding: liveness applies to the org of EVERY flow, org-owned included.
  it('a suspended (or deleted) org\'s own event flow does not fire', async () => {
    selects.push([candidate()], []);
    await expect(handle(event())).resolves.toBeUndefined();
    expect(createFlowRun).not.toHaveBeenCalled();
    // The liveness read is the event org under the shared live-org predicate,
    // without the partner-wide type exclusions.
    // (selectCalls[1] is the candidate read's organizations subquery.)
    const where = selectCalls.at(-1)!.find((o) => o.op === 'where')!.args[0];
    const values = sqlValues(where);
    expect(values).toEqual(expect.arrayContaining([ORG, 'active', 'trial']));
    expect(values).not.toContain('quick_support');
  });

  it('a non-live org skips its own flows but a partner-wide candidate is decided by the candidate read alone', async () => {
    selects.push([candidate(), candidate({ id: FLOW_B, orgId: null, partnerId: PARTNER })], []);
    await handle(event());
    expect(vi.mocked(createFlowRun).mock.calls.map(([i]) => i.flowId)).toEqual([FLOW_B]);
  });

  it('a liveness read failure throws for retry', async () => {
    selects.push([candidate()], new Error('connection terminated'));
    await expect(handle(event())).rejects.toThrow('connection terminated');
    expect(createFlowRun).not.toHaveBeenCalled();
  });

  it('flag off returns without reading', async () => {
    vi.mocked(flowsEnabled).mockReturnValue(false);
    await handle(event());
    expect(selectCalls).toHaveLength(0);
    expect(createFlowRun).not.toHaveBeenCalled();
  });
});

describe('eventMatchesFilter', () => {
  const payload = { severity: 'critical', count: 3, ok: false, nested: { a: { b: 'x' } }, nul: null };

  it('matches own-property dot paths with strict equality', () => {
    expect(eventMatchesFilter({}, payload)).toBe(true);
    expect(eventMatchesFilter({ severity: 'critical', 'nested.a.b': 'x', count: 3, ok: false }, payload)).toBe(true);
    expect(eventMatchesFilter({ count: '3' }, payload)).toBe(false);
    expect(eventMatchesFilter({ 'nested.a.b': 'y' }, payload)).toBe(false);
    expect(eventMatchesFilter({ 'nested.a': 'x' }, payload)).toBe(false);
  });

  it('null matches a missing or null value only', () => {
    expect(eventMatchesFilter({ missing: null }, payload)).toBe(true);
    expect(eventMatchesFilter({ 'nested.zz.q': null }, payload)).toBe(true);
    expect(eventMatchesFilter({ nul: null }, payload)).toBe(true);
    expect(eventMatchesFilter({ severity: null }, payload)).toBe(false);
    expect(eventMatchesFilter({ missing: 'x' }, payload)).toBe(false);
  });

  it('eventMatchesFilter never resolves inherited properties', () => {
    const own = JSON.parse('{"__proto__": {"x": 1}, "constructor": "c"}');
    for (const filter of [
      { '__proto__.x': 1 }, { constructor: null }, { constructor: 'c' }, { toString: null }, { 'severity.length': 8 },
      { 'nested.constructor': null }, { 'nested.a.hasOwnProperty': null }, { 'a.prototype': null },
    ]) {
      expect(eventMatchesFilter(filter as unknown as Record<string, null>, payload), JSON.stringify(filter)).toBe(false);
      expect(eventMatchesFilter(filter as unknown as Record<string, null>, own), JSON.stringify(filter)).toBe(false);
    }
    expect(eventMatchesFilter({ toString: 'x' }, {})).toBe(false);
  });

  it('a non-object payload matches only an empty or all-null filter', () => {
    expect(eventMatchesFilter({}, null)).toBe(true);
    expect(eventMatchesFilter({ a: null }, 'str')).toBe(true);
    expect(eventMatchesFilter({ a: 1 }, [1])).toBe(false);
  });
});

describe('flowEventTriggerSubscriber — document v2 (#13824)', () => {
  const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const TRIGGER = '11111111-1111-4111-8111-000000000001';
  const v2 = (over: Record<string, unknown> = {}) => candidate({
    trigger: null,
    triggers: [
      { id: '11111111-1111-4111-8111-000000000002', kind: 'schedule', cron: '15 6 * * *', timezone: 'UTC' },
      { id: '11111111-1111-4111-8111-000000000003', kind: 'event', eventType: 'device.offline', filter: {} },
      { id: TRIGGER, kind: 'event', eventType: 'alert.triggered', filter: { severity: 'critical' } },
    ],
    quietPeriodMinutes: 60,
    ...over,
  });
  const inScope = () => vi.mocked(buildTriggerScope).mockImplementation(async ({ kind, orgId, event: e }) => ({
    kind, orgId, firedAt: '2026-10-25T10:00:00.000Z', event: { id: e!.id, type: e!.type }, device: { id: DEVICE, hostname: 'h', siteId: null },
  }));
  const claimMock = (over: Record<string, unknown>) => {
    const release = vi.fn(async () => {});
    vi.mocked(claimFlowDevices).mockResolvedValue({ allowed: [DEVICE], covered: [], release, ...over } as never);
    return release;
  };

  it('event discovery finds v1 and v2 flows', async () => {
    selects.push([candidate({ id: FLOW_B }), v2()], LIVE);
    inScope();
    await handle(event());
    expect(vi.mocked(createFlowRun).mock.calls.map(([i]) => i.flowId)).toEqual([FLOW_B, FLOW_A]);
    // The candidate read names the event type for both document shapes.
    const where = selectCalls[0]!.find((o) => o.op === 'where')!.args[0];
    const bound = sqlValues(where).filter((v) => typeof v === 'string');
    expect(bound).toContain('alert.triggered');
    expect(bound).toContain(JSON.stringify([{ kind: 'event', eventType: 'alert.triggered' }]));
  });

  it('uses the filter of the trigger for this event type and records which trigger fired', async () => {
    selects.push([v2()], LIVE);
    inScope();
    await handle(event());
    const input = vi.mocked(createFlowRun).mock.calls[0]![0];
    expect(input).toMatchObject({ dedupeKey: `event:${EVENT_ID}`, scope: { id: TRIGGER } });

    vi.mocked(createFlowRun).mockClear();
    selects.push([v2()], LIVE);
    await handle(event({ payload: { deviceId: DEVICE, severity: 'low' } }));
    expect(createFlowRun).not.toHaveBeenCalled();
  });

  it('a v1 flow takes no quiet period and no rate limit, and its run scope names no trigger', async () => {
    selects.push([candidate()], LIVE);
    inScope();
    await handle(event());
    expect(createFlowRun).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createFlowRun).mock.calls[0]![0].scope).not.toHaveProperty('id');
    expect(claimFlowDevices).not.toHaveBeenCalled();
    expect(takeFlowEventRunSlot).not.toHaveBeenCalled();
  });

  it('claims the event\'s device under the run\'s own dedupe key before the run is created', async () => {
    selects.push([v2({ quietPeriodMinutes: 15 })], LIVE);
    inScope();
    await handle(event());
    expect(claimFlowDevices).toHaveBeenCalledWith({
      flowId: FLOW_A, orgId: ORG, token: `event:${EVENT_ID}`, deviceIds: [DEVICE], quietMinutes: 15, now: new Date('2026-10-25T10:00:00.000Z'),
    });
    expect(vi.mocked(claimFlowDevices).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(createFlowRun).mock.invocationCallOrder[0]!);
  });

  it('a covered device starts no run and is counted', async () => {
    selects.push([v2()], LIVE);
    inScope();
    claimMock({ allowed: [], covered: [{ deviceId: DEVICE, by: 'schedule:x' }] });
    await handle(event());
    expect(createFlowRun).not.toHaveBeenCalled();
    expect(takeFlowEventRunSlot).not.toHaveBeenCalled();
    expect(recordFlowEventCovered).toHaveBeenCalledTimes(1);
  });

  it('an event with no device in the org claims nothing and still starts the run', async () => {
    selects.push([v2()], LIVE);
    await handle(event());
    expect(claimFlowDevices).not.toHaveBeenCalled();
    expect(createFlowRun).toHaveBeenCalledTimes(1);
  });

  it('past the rate limit the event is dropped, counted, its claim given back, and not retried', async () => {
    selects.push([v2()], LIVE);
    inScope();
    const release = claimMock({});
    vi.mocked(takeFlowEventRunSlot).mockResolvedValue(false);
    await expect(handle(event())).resolves.toBeUndefined();
    expect(createFlowRun).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
    expect(recordFlowEventRateLimited).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['created', { created: true, runId: RUN_X, preApprovalsHonored: true }, 0],
    ['duplicate', { created: false, reason: 'duplicate', runId: RUN_X, preApprovalsHonored: true }, 0],
    ['refused at admission', { created: false, reason: 'flow_queue_full' }, 1],
    ['not enabled any more', { created: false, reason: 'not_enabled' }, 1],
  ])('run %s: the claim is given back only when no run has the device', async (_name, result, releases) => {
    selects.push([v2()], LIVE);
    inScope();
    const release = claimMock({});
    vi.mocked(createFlowRun).mockResolvedValue(result as never);
    await handle(event());
    expect(release).toHaveBeenCalledTimes(releases);
  });

  it('a failed creation gives the claim back and is retried', async () => {
    selects.push([v2()], LIVE);
    inScope();
    const release = claimMock({});
    vi.mocked(createFlowRun).mockRejectedValue(new Error('db down'));
    await expect(handle(event())).rejects.toThrow('db down');
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('a claim that cannot be decided is retried, and the other flows still run', async () => {
    selects.push([v2(), candidate({ id: FLOW_B })], LIVE);
    inScope();
    vi.mocked(claimFlowDevices).mockRejectedValue(new Error('Redis is unavailable'));
    await expect(handle(event())).rejects.toThrow('Redis');
    expect(vi.mocked(createFlowRun).mock.calls.map(([i]) => i.flowId)).toEqual([FLOW_B]);
  });
});
