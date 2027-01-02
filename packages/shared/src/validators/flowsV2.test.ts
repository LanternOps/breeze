import { describe, expect, it } from 'vitest';
import {
  FLOW_DOCUMENT_VERSION,
  FLOW_V1_TRIGGER_ID,
  flowDocumentSchema,
  flowDocumentV1Schema,
  flowDocumentV2InputSchema,
  flowDocumentV2Schema,
  flowQuietPeriodMinutes,
  flowTriggersOf,
  flowTriggerViews,
  flowWebhookTriggerOf,
  type FlowDocument,
  type FlowDocumentV1,
} from './flows';
import { MAX_SCHEDULE_TRIGGERS, MAX_TRIGGERS } from './automationTriggers';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const id = (n: number) => `${String(n).repeat(8)}-0000-4000-8000-000000000000`;
const STEP = { id: 'look', tool: 'list_devices', input: {} };

const v1 = (trigger: unknown) => ({ version: 1, name: 'V1', trigger, steps: [STEP] });
const v2 = (triggers: unknown[], over: Record<string, unknown> = {}) => ({ version: 2, name: 'V2', triggers, steps: [STEP], ...over });
const schedule = (tid: string, cron = '15 6 * * *') => ({ id: tid, kind: 'schedule', cron, timezone: 'UTC' });
const event = (tid: string, eventType = 'device.online') => ({ id: tid, kind: 'event', eventType });
const webhook = (tid: string, over: Record<string, unknown> = {}) => ({ id: tid, kind: 'webhook', ...over });

describe('flow document v1 read as a triggers list', () => {
  it('the current document version is 2', () => {
    expect(FLOW_DOCUMENT_VERSION).toBe(2);
  });

  it.each([
    ['schedule', { type: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }, { kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }],
    ['event', { type: 'event', event: 'device.offline', filter: { severity: 'critical' } }, { kind: 'event', eventType: 'device.offline', filter: { severity: 'critical' } }],
    ['webhook', { type: 'webhook', auth: 'token' }, { kind: 'webhook', auth: 'token' }],
  ])('a v1 document parses as a one-item triggers list (%s)', (_name, trigger, expected) => {
    const doc = flowDocumentSchema.parse(v1(trigger));
    expect(flowTriggersOf(doc)).toEqual([{ id: FLOW_V1_TRIGGER_ID, ...expected }]);
  });

  it('a v1 manual document has an empty triggers list', () => {
    expect(flowTriggersOf(flowDocumentSchema.parse(v1({ type: 'manual' })))).toEqual([]);
  });

  it('a v1 document has no quiet period and keeps its own shape when parsed', () => {
    const raw = v1({ type: 'event', event: 'device.online' });
    const doc = flowDocumentSchema.parse(raw);
    expect(flowQuietPeriodMinutes(doc)).toBe(0);
    expect(doc).toEqual(flowDocumentV1Schema.parse(raw));
    expect(doc).not.toHaveProperty('triggers');
    expect(doc).not.toHaveProperty('quietPeriodMinutes');
  });

  it('a document mixes neither shape', () => {
    expect(flowDocumentSchema.safeParse({ ...v1({ type: 'manual' }), triggers: [] }).success).toBe(false);
    expect(flowDocumentSchema.safeParse(v2([], { trigger: { type: 'manual' } })).success).toBe(false);
    expect(flowDocumentSchema.safeParse({ ...v2([]), version: 3 }).success).toBe(false);
  });
});

describe('flow document v2', () => {
  it('accepts a schedule, an event and a webhook together and defaults the quiet period to 60 minutes', () => {
    const doc = flowDocumentV2Schema.parse(v2([schedule(A), event(B), webhook(C)]));
    expect(doc.quietPeriodMinutes).toBe(60);
    expect(flowQuietPeriodMinutes(doc)).toBe(60);
    expect(doc.triggers).toEqual([
      schedule(A),
      { ...event(B), filter: {} },
      { ...webhook(C), auth: 'hmac' },
    ]);
    expect(flowTriggersOf(doc)).toEqual(doc.triggers);
  });

  it('accepts an empty list: on demand only', () => {
    expect(flowDocumentV2Schema.parse(v2([])).triggers).toEqual([]);
  });

  it(`refuses more than ${MAX_TRIGGERS} triggers`, () => {
    const events = ['device.online', 'device.offline', 'alert.triggered', 'alert.resolved', 'device.enrolled', 'ticket.created'];
    expect(flowDocumentV2Schema.safeParse(v2(events.slice(0, 5).map((e, i) => event(id(i + 1), e)))).success).toBe(true);
    expect(flowDocumentV2Schema.safeParse(v2(events.map((e, i) => event(id(i + 1), e)))).success).toBe(false);
  });

  it(`refuses more than ${MAX_SCHEDULE_TRIGGERS} schedules`, () => {
    const four = [1, 2, 3, 4].map((n) => schedule(id(n), `${n} 6 * * *`));
    expect(flowDocumentV2Schema.safeParse(v2(four.slice(0, 3))).success).toBe(true);
    expect(flowDocumentV2Schema.safeParse(v2(four)).success).toBe(false);
  });

  it('a flow keeps one webhook', () => {
    const r = flowDocumentV2Schema.safeParse(v2([webhook(A), webhook(B)]));
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toContain('at most one webhook trigger');
  });

  it('refuses two triggers of one event type and a repeated id', () => {
    expect(flowDocumentV2Schema.safeParse(v2([event(A), event(B)])).success).toBe(false);
    expect(flowDocumentV2Schema.safeParse(v2([event(A), schedule(A)])).success).toBe(false);
  });

  it('refuses a cron the flow schedule cannot evaluate and a filter key that is not a path', () => {
    expect(flowDocumentV2Schema.safeParse(v2([schedule(A, '99 99 * * *')])).success).toBe(false);
    expect(flowDocumentV2Schema.safeParse(v2([schedule(A, '0 0 6 * * *')])).success).toBe(false);
    expect(flowDocumentV2Schema.safeParse(v2([{ ...event(A), filter: { '0bad': 1 } }])).success).toBe(false);
  });

  it.each([[0, true], [1440, true], [1441, false], [-1, false], [1.5, false]])('quietPeriodMinutes %s is valid: %s', (n, ok) => {
    expect(flowDocumentV2Schema.safeParse(v2([], { quietPeriodMinutes: n })).success).toBe(ok);
  });

  it('a webhook trigger takes a resolver and a device path into the body, nothing else', () => {
    expect(flowDocumentV2Schema.safeParse(v2([webhook(A, { auth: 'token', orgResolver: { path: 'body.org', kind: 'breeze_org_id' }, devicePath: 'body.device.id' })])).success).toBe(true);
    expect(flowDocumentV2Schema.safeParse(v2([webhook(A, { devicePath: 'headers.device' })])).success).toBe(false);
    expect(flowDocumentV2Schema.safeParse(v2([webhook(A, { target: 'all' })])).success).toBe(false);
  });

  it('a stored document needs every trigger id; a document as sent does not', () => {
    const { id: _id, ...noId } = schedule(A);
    expect(flowDocumentV2Schema.safeParse(v2([noId])).success).toBe(false);
    expect(flowDocumentV2InputSchema.safeParse(v2([noId])).success).toBe(true);
  });
});

describe('flowTriggerViews: either version in the single-trigger display shape', () => {
  it('a v1 document gives its own trigger', () => {
    const doc = flowDocumentSchema.parse(v1({ type: 'manual' })) as FlowDocumentV1;
    expect(flowTriggerViews(doc)).toEqual([doc.trigger]);
  });

  it('a v2 document gives one view per trigger, and manual for an empty list', () => {
    expect(flowTriggerViews(flowDocumentSchema.parse(v2([schedule(A), event(B), webhook(C, { auth: 'token' })])))).toEqual([
      { type: 'schedule', cron: '15 6 * * *', timezone: 'UTC' },
      { type: 'event', event: 'device.online', filter: {} },
      { type: 'webhook', auth: 'token' },
    ]);
    expect(flowTriggerViews(flowDocumentSchema.parse(v2([])))).toEqual([{ type: 'manual' }]);
  });

  // A newer server can send a kind this version cannot parse, so these documents skip the schema.
  const unparsed = (doc: unknown) => doc as FlowDocument;
  const once = { id: B, kind: 'once', at: '2027-01-14T22:00', timezone: 'Europe/Paris' };

  it('flowTriggerViews gives { type: \'unknown\', kind } for a kind it does not know', () => {
    expect(flowTriggerViews(unparsed(v2([once])))).toEqual([{ type: 'unknown', kind: 'once' }]);
    expect(flowTriggerViews(unparsed(v1({ type: 'once', at: '2027-01-14T22:00' })))).toEqual([{ type: 'unknown', kind: 'once' }]);
  });

  it('a known kind beside an unknown one keeps its line', () => {
    expect(flowTriggerViews(unparsed(v2([schedule(A), once, webhook(C, { auth: 'token' })])))).toEqual([
      { type: 'schedule', cron: '15 6 * * *', timezone: 'UTC' },
      { type: 'unknown', kind: 'once' },
      { type: 'webhook', auth: 'token' },
    ]);
  });

  it('a document of either version with an unknown kind has no webhook trigger', () => {
    expect(flowWebhookTriggerOf(unparsed(v1({ type: 'once' })))).toBeNull();
    expect(flowWebhookTriggerOf(unparsed(v2([once])))).toBeNull();
  });

  it('an unknown kind is still refused on save', () => {
    expect(flowDocumentSchema.safeParse(v2([once])).success).toBe(false);
    expect(flowDocumentV2InputSchema.safeParse(v2([once])).success).toBe(false);
  });
});
