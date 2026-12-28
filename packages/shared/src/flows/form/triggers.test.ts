import { describe, expect, it } from 'vitest';
import {
  FLOW_V1_TRIGGER_ID,
  flowDocumentSchema,
  flowDocumentV1Schema,
  flowDocumentV2InputSchema,
  flowDocumentV2Schema,
  flowQuietPeriodMinutes,
  flowTriggersOf,
  flowWebhookTriggerOf,
  type FlowDocumentV1,
} from '../../validators/flows';
import { compileFlowForm, FlowFormTargetError } from './compile';
import { decodeFlowForm } from './decode';
import { recognizeFlowForm } from './recognize';
import { FORM_CASES, GROUP, SCRIPT, TRIGGER_A, TRIGGER_B } from './testCases';
import { formNeedsTarget, triggersAllowTriggerDevice, type FlowFormTrigger, type FlowFormValues } from './types';

const byLabel = (label: string): FlowFormValues => structuredClone(FORM_CASES.find(([l]) => l === label)![1]);

/**
 * The document the form compiled before #13824 B2b, for the same values with a
 * single v1 trigger: the steps are what they always were, only the trigger
 * field differs. Built here from today's compile so the steps stay in step.
 */
function v1Doc(values: FlowFormValues, trigger: FlowDocumentV1['trigger']): FlowDocumentV1 {
  const { triggers: _t, quietPeriodMinutes: _q, version: _v, ...rest } = compileFlowForm(values) as Record<string, unknown>;
  return flowDocumentV1Schema.parse({ version: 1, ...rest, trigger });
}

/** Stored shape: what the server keeps after minting ids for triggers sent without one. */
function withMintedIds(doc: ReturnType<typeof compileFlowForm>) {
  let n = 0;
  return flowDocumentV2Schema.parse({
    ...doc,
    triggers: doc.triggers.map((t) => ({ ...t, id: t.id ?? `77777777-7777-4777-8777-${String(++n).padStart(12, '0')}` })),
  });
}

const withoutId = <T extends { id?: string }>(t: T): Omit<T, 'id'> => {
  const { id: _id, ...rest } = t;
  return rest;
};

describe('compileFlowForm writes a version 2 document', () => {
  it('holds the triggers list and the quiet period', () => {
    const doc = compileFlowForm(byLabel('schedule, event and webhook with stored ids on a group'));
    expect(doc.version).toBe(2);
    expect('trigger' in doc).toBe(false);
    expect(doc.quietPeriodMinutes).toBe(90);
    expect(doc.triggers).toEqual([
      { id: TRIGGER_A, kind: 'schedule', cron: '15 6 * * *', timezone: 'Europe/London' },
      { id: TRIGGER_B, kind: 'event', eventType: 'device.online', filter: {} },
      { id: '66666666-6666-4666-8666-66666666660c', kind: 'webhook', auth: 'token' },
    ]);
  });

  it('a trigger without an id is sent without one (the server mints it)', () => {
    const doc = compileFlowForm(byLabel('scheduled script on a group'));
    expect(doc.triggers).toEqual([{ kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }]);
  });

  it('an on-demand form has an empty list', () => {
    expect(compileFlowForm(byLabel('on demand script then notify (counts suffix)')).triggers).toEqual([]);
  });

  it('carries every webhook field: auth, resolver and device path', () => {
    const doc = compileFlowForm(byLabel('webhook with a device path and a Breeze organization resolver'));
    expect(doc.triggers).toEqual([{ kind: 'webhook', auth: 'hmac', orgResolver: { path: 'body.org', kind: 'breeze_org_id' }, devicePath: 'body.devices' }]);
  });

  for (const [label, values] of FORM_CASES) {
    it(`passes the v2 input schema, and the stored schema once ids are minted — ${label}`, () => {
      const doc = compileFlowForm(values);
      expect(flowDocumentV2InputSchema.safeParse(doc).success).toBe(true);
      expect(flowDocumentSchema.safeParse(withMintedIds(doc)).success).toBe(true);
    });
  }

  it('does not hold the values by reference', () => {
    const values = byLabel('two event triggers on the triggering device, no quiet period');
    const doc = compileFlowForm(values);
    (doc.triggers[1] as { filter: Record<string, unknown> }).filter.siteName = 'changed';
    expect(values.triggers[1]).toEqual({ kind: 'event', eventType: 'device.enrolled', filter: { siteName: 'HQ' } });
  });
});

describe('round trip: decode(compile(x)) = x', () => {
  for (const [label, values] of FORM_CASES) {
    it(label, () => {
      const decoded = decodeFlowForm(compileFlowForm(values));
      expect(decoded).toEqual(values);
      const r = recognizeFlowForm(compileFlowForm(values));
      expect(r.formShaped).toBe(true);
      if (r.formShaped) expect(r.values).toEqual(values);
    });
  }

  it('a stored document (ids minted by the server) reopens with those ids', () => {
    const stored = withMintedIds(compileFlowForm(byLabel('scheduled script on a group')));
    const r = recognizeFlowForm(stored);
    expect(r.formShaped && r.values.triggers).toEqual([{ id: '77777777-7777-4777-8777-000000000001', kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }]);
  });

  it('a stored v2 document that omits the quiet period reopens with the default of 60', () => {
    const doc = compileFlowForm(byLabel('scheduled script on a group')) as Record<string, unknown>;
    delete doc.quietPeriodMinutes;
    const r = recognizeFlowForm(doc);
    expect(r.formShaped && r.values.quietPeriodMinutes).toBe(60);
  });

  it('a stored v2 document holding every trigger field opens in the form and saves back unchanged, field by field', () => {
    const stored = flowDocumentV2Schema.parse({
      ...compileFlowForm(byLabel('scheduled script on a group')),
      quietPeriodMinutes: 15,
      triggers: [
        { id: TRIGGER_A, kind: 'schedule', cron: '15 6 * * 1-5', timezone: 'Europe/London' },
        { id: TRIGGER_B, kind: 'event', eventType: 'alert.triggered', filter: { severity: 'critical', count: 3, acknowledged: false } },
        { id: '66666666-6666-4666-8666-66666666660c', kind: 'webhook', auth: 'token', orgResolver: { path: 'body.org', kind: 'breeze_org_id' }, devicePath: 'body.devices' },
      ],
    });
    const r = recognizeFlowForm(stored);
    expect(r.formShaped).toBe(true);
    if (!r.formShaped) return;
    const saved = compileFlowForm(r.values);
    const [s0, s1, s2] = saved.triggers as Array<Record<string, unknown>>;
    const [o0, o1, o2] = stored.triggers as Array<Record<string, unknown>>;
    expect(saved.triggers.map((t) => t.id)).toEqual(stored.triggers.map((t) => t.id));
    expect([s0!.cron, s0!.timezone]).toEqual([o0!.cron, o0!.timezone]);
    expect(s1!.filter).toEqual(o1!.filter);
    expect(s2!.auth).toBe('token');
    expect(s2!.orgResolver).toEqual(o2!.orgResolver);
    expect(s2!.devicePath).toBe('body.devices');
    expect(saved.quietPeriodMinutes).toBe(15);
    expect(flowDocumentV2Schema.parse(saved)).toEqual(stored);
  });

  it('a list with two webhooks is not a document the form can open or save', () => {
    const doc = compileFlowForm(byLabel('webhook with token auth'));
    const twice = { ...doc, triggers: [...doc.triggers, { kind: 'webhook', auth: 'hmac' }] };
    expect(flowDocumentV2InputSchema.safeParse(twice).success).toBe(false);
    expect(recognizeFlowForm(twice)).toEqual({ formShaped: false, reason: 'invalid_document' });
  });

  it('a start kind this version does not know keeps the form read-only', () => {
    const doc = compileFlowForm(byLabel('webhook with token auth'));
    const newer = { ...doc, triggers: [...doc.triggers, { kind: 'once', at: '2027-01-14T22:00', timezone: 'Europe/Paris' }] };
    expect(recognizeFlowForm(newer)).toEqual({ formShaped: false, reason: 'invalid_document' });
  });

  it('a v2 event filter with a null value has no form control: not decodable', () => {
    const doc = compileFlowForm(byLabel('event on the triggering device'));
    (doc.triggers[0] as { filter: Record<string, unknown> }).filter = { severity: null };
    expect(recognizeFlowForm(doc)).toEqual({ formShaped: false, reason: 'not_decodable' });
  });

  it('a v2 document with limits is still edited in the Document tab only', () => {
    const doc = { ...compileFlowForm(byLabel('scheduled script on a group')), limits: { monthlyRuns: 10 } };
    expect(recognizeFlowForm(doc)).toEqual({ formShaped: false, reason: 'differs_after_recompile' });
  });

  it('an invalid v2 document is invalid_document', () => {
    const doc = compileFlowForm(byLabel('scheduled script on a group')) as Record<string, unknown>;
    expect(recognizeFlowForm({ ...doc, triggers: 'nope' })).toEqual({ formShaped: false, reason: 'invalid_document' });
    expect(recognizeFlowForm({ ...doc, quietPeriodMinutes: 5000 })).toEqual({ formShaped: false, reason: 'invalid_document' });
  });
});

describe('a v1 document opens as a one-item list and saves with the same trigger and steps', () => {
  const resolver = { path: 'body.customer.id', system: 'psa' } as const;
  const V1_CASES: Array<[string, FlowFormValues, FlowDocumentV1['trigger']]> = [
    ['schedule on a group', byLabel('scheduled script on a group'), { type: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }],
    ['event with a filter on the triggering device', byLabel('event on the triggering device'), { type: 'event', event: 'alert.triggered', filter: { severity: 'critical' } }],
    ['event, notify only', byLabel('event with a notify-only action list'), { type: 'event', event: 'device.offline', filter: {} }],
    ['webhook, hmac, partner-wide resolver', byLabel('webhook with a resolver (partner-wide)'), { type: 'webhook', auth: 'hmac', orgResolver: resolver }],
    ['webhook, token', byLabel('webhook with token auth'), { type: 'webhook', auth: 'token' }],
    ['manual', byLabel('on demand script then notify (counts suffix)'), { type: 'manual' }],
  ];

  for (const [label, values, trigger] of V1_CASES) {
    it(`${label}: same trigger, same targets, same webhook auth, no quiet period`, () => {
      const v1 = v1Doc(values, trigger);
      const r = recognizeFlowForm(v1);
      expect(r.formShaped).toBe(true);
      if (!r.formShaped) return;
      // No id: a v1 trigger has none to carry over, the server mints one on save.
      expect(r.values.triggers.every((t) => t.id === undefined)).toBe(true);
      // A v1 flow runs every occurrence; the saved v2 document keeps that.
      expect(r.values.quietPeriodMinutes).toBe(0);
      expect(r.values.target).toEqual(values.target);

      const saved = withMintedIds(compileFlowForm(r.values));
      const parsedV1 = flowDocumentSchema.parse(v1);
      expect(flowTriggersOf(saved).map(withoutId)).toEqual(flowTriggersOf(parsedV1).map(withoutId));
      expect(flowQuietPeriodMinutes(saved)).toBe(flowQuietPeriodMinutes(parsedV1));
      expect(saved.steps).toEqual(parsedV1.steps);
      const hook = flowWebhookTriggerOf(saved);
      const hookV1 = flowWebhookTriggerOf(parsedV1);
      expect(hook && withoutId(hook)).toEqual(hookV1 && withoutId(hookV1));
    });
  }

  it('the v1 trigger id the runtime reads with is never written back, for any trigger type', () => {
    for (const [label, values, trigger] of V1_CASES) {
      const r = recognizeFlowForm(v1Doc(values, trigger));
      expect(r.formShaped, label).toBe(true);
      expect(JSON.stringify(r.formShaped && compileFlowForm(r.values)), label).not.toContain(FLOW_V1_TRIGGER_ID);
    }
  });

  it('a v1 webhook with no auth reads as hmac, as the runtime does', () => {
    const v1 = v1Doc(byLabel('webhook with token auth'), { type: 'webhook', auth: 'token' }) as Record<string, unknown>;
    const raw = { ...v1, trigger: { type: 'webhook' } };
    const r = recognizeFlowForm(raw);
    expect(r.formShaped && r.values.triggers).toEqual([{ kind: 'webhook', auth: 'hmac' }]);
  });

  it('a v1 document still refuses the triggering device on a schedule', () => {
    const v1 = v1Doc(byLabel('event on the triggering device'), { type: 'schedule', cron: '0 2 * * *', timezone: 'UTC' });
    expect(recognizeFlowForm(v1)).toEqual({ formShaped: false, reason: 'not_decodable' });
  });
});

describe('the triggering device is a target only when every trigger is an event', () => {
  const ev = (eventType: string): FlowFormTrigger => ({ kind: 'event', eventType, filter: {} });
  const sched: FlowFormTrigger = { kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' };
  const hook: FlowFormTrigger = { kind: 'webhook', auth: 'hmac' };

  it('triggersAllowTriggerDevice', () => {
    expect(triggersAllowTriggerDevice([ev('device.online')])).toBe(true);
    expect(triggersAllowTriggerDevice([ev('device.online'), ev('device.offline')])).toBe(true);
    expect(triggersAllowTriggerDevice([])).toBe(false);
    expect(triggersAllowTriggerDevice([ev('device.online'), sched])).toBe(false);
    expect(triggersAllowTriggerDevice([ev('device.online'), hook])).toBe(false);
    expect(triggersAllowTriggerDevice([sched])).toBe(false);
  });

  it('compile refuses the triggering device with a list that is not all events', () => {
    const base = byLabel('event on the triggering device');
    for (const triggers of [[ev('alert.triggered'), sched], [hook, ev('alert.triggered')], [], [sched]]) {
      expect(() => compileFlowForm({ ...base, triggers })).toThrow(FlowFormTargetError);
    }
  });

  it('a document that binds the triggering device under a mixed list does not decode', () => {
    const doc = compileFlowForm(byLabel('event on the triggering device'));
    const mixed = { ...doc, triggers: [...doc.triggers, { kind: 'schedule' as const, cron: '0 2 * * *', timezone: 'UTC' }] };
    expect(recognizeFlowForm(mixed)).toEqual({ formShaped: false, reason: 'not_decodable' });
    const onDemand = { ...doc, triggers: [] };
    expect(recognizeFlowForm(onDemand)).toEqual({ formShaped: false, reason: 'not_decodable' });
  });

  it('a notify-only document reopens with the target its list implies', () => {
    const allEvents = byLabel('event with a notify-only action list');
    allEvents.triggers = [ev('device.offline'), ev('device.online')];
    const r1 = recognizeFlowForm(compileFlowForm(allEvents));
    expect(r1.formShaped && r1.values.target).toEqual({ kind: 'trigger_device' });

    // Any other list: no target was ever chosen, so none is assumed (#14538 review). Adding a
    // script or alert later asks the person to choose instead of starting on all devices.
    const mixed = byLabel('schedule with a notify-only action list');
    mixed.triggers = [sched, ev('device.offline')];
    const r2 = recognizeFlowForm(compileFlowForm(mixed));
    expect(r2.formShaped && r2.values.target).toEqual({ kind: 'unset' });
    const scheduleOnly = recognizeFlowForm(compileFlowForm(byLabel('schedule with a notify-only action list')));
    expect(scheduleOnly.formShaped && scheduleOnly.values.target).toEqual({ kind: 'unset' });
  });

  it('a mixed list with a group target compiles the group into every device step', () => {
    const doc = compileFlowForm(byLabel('schedule, event and webhook with stored ids on a group'));
    expect(doc.steps[0]!.input).toEqual({ scriptId: SCRIPT, whenOffline: 'queue', target: { type: 'groups', groupIds: [GROUP] } });
  });
});

describe('an unset target (#14538 review): the form never assumes all devices', () => {
  const ev: FlowFormTrigger = { kind: 'event', eventType: 'device.offline', filter: {} };
  const sched: FlowFormTrigger = { kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' };
  const selectorKeys = ['target', 'deviceIds', 'conditions', 'fleetFilter', 'fromStep'];

  it('formNeedsTarget: only an unset target with a script or alert action', () => {
    const script = byLabel('event on the triggering device');
    expect(formNeedsTarget({ ...script, target: { kind: 'unset' } })).toBe(true);
    expect(formNeedsTarget({ ...script, target: { kind: 'unset' }, actions: [{ type: 'create_alert', severity: 'high', title: 't', message: 'm' }] })).toBe(true);
    expect(formNeedsTarget(script)).toBe(false);
    expect(formNeedsTarget({ ...script, target: { kind: 'target', target: { type: 'all' } } })).toBe(false);
    const notifyOnly = byLabel('schedule with a notify-only action list');
    expect(formNeedsTarget({ ...notifyOnly, target: { kind: 'unset' } })).toBe(false);
  });

  it('compiles to device steps that name no devices at all, never to all devices', () => {
    const script = { ...byLabel('event on the triggering device'), triggers: [ev, sched], target: { kind: 'unset' } as const };
    const doc = compileFlowForm(script);
    const first = doc.steps[0]!.input as Record<string, unknown>;
    for (const k of selectorKeys) expect(first).not.toHaveProperty(k);
    expect(JSON.stringify(doc)).not.toContain('"type":"all"');

    const alert = compileFlowForm({ ...script, actions: [{ type: 'create_alert', severity: 'high', title: 't', message: 'm' }] });
    const targets = alert.steps.find((s) => s.id === 'targets')!;
    for (const k of selectorKeys) expect(targets.input).not.toHaveProperty(k);
  });

  it('an unset target reopens as unset, so the Document tab round trip keeps the hold', () => {
    for (const triggers of [[ev, sched], [ev], [sched], []]) {
      const values: FlowFormValues = { ...byLabel('event on the triggering device'), triggers, target: { kind: 'unset' } };
      const r = recognizeFlowForm(compileFlowForm(values));
      expect(r.formShaped && r.values.target).toEqual({ kind: 'unset' });
    }
  });
});
