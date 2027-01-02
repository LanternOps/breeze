import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ rows: [] as Array<{ id: string; orgId: string }>, fail: false, reads: 0, captured: [] as unknown[] }));

vi.mock('../../db', () => ({
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: async (fn: () => unknown) => fn(),
  db: { select: () => ({ from: () => ({ where: async () => {
    h.reads += 1;
    if (h.fail) throw new Error('connection reset');
    return h.rows;
  } }) }) },
}));
vi.mock('../sentry', () => ({ captureException: (e: unknown) => h.captured.push(e) }));
vi.mock('../aiTools', () => ({
  aiTools: new Map([
    ['one_device', { deviceArgs: ['deviceId'] }],
    ['many_devices', { deviceArgs: ['deviceId', 'deviceIds'] }],
    ['no_device', {}],
  ]),
}));

import {
  INTENT_DEVICES_OTHER_ORG, INTENT_DEVICES_SPAN_ORGS, decideIntentDeviceOrg, devicesBindOrg, resolveIntentDeviceTarget,
} from './intentDeviceTarget';
import { INTENT_ORG_OUT_OF_REACH, INTENT_ROW_UNREADABLE } from './intentTargetOrg';

const ORG_A = '00000000-0000-4000-8000-0000000000a1';
const ORG_B = '00000000-0000-4000-8000-0000000000b1';
const D1 = '00000000-0000-4000-8000-0000000000d1';
const D2 = '00000000-0000-4000-8000-0000000000d2';
const D3 = 'abcdef00-0000-4000-8000-0000000000d3';
const reach = (...orgIds: string[]) => ({ canAccessOrg: (id: string) => orgIds.includes(id) });

beforeEach(() => { h.rows = []; h.fail = false; h.reads = 0; h.captured = []; });

describe('resolveIntentDeviceTarget', () => {
  it('names the one org every device is in, over both argument forms', async () => {
    h.rows = [{ id: D1, orgId: ORG_B }, { id: D2, orgId: ORG_B }];
    expect(await resolveIntentDeviceTarget('many_devices', { deviceId: D1, deviceIds: [D2, D1] })).toEqual({ kind: 'one', orgId: ORG_B });
  });

  it('an id in capitals is the same device', async () => {
    h.rows = [{ id: D3, orgId: ORG_B }];
    expect(await resolveIntentDeviceTarget('one_device', { deviceId: D3.toUpperCase() })).toEqual({ kind: 'one', orgId: ORG_B });
  });

  it('names every org when they differ', async () => {
    h.rows = [{ id: D1, orgId: ORG_A }, { id: D2, orgId: ORG_B }];
    expect(await resolveIntentDeviceTarget('many_devices', { deviceIds: [D1, D2] })).toEqual({ kind: 'many', orgIds: [ORG_A, ORG_B] });
  });

  it('a missing device is unknown, and keeps the orgs of the devices that were found', async () => {
    h.rows = [{ id: D1, orgId: ORG_B }];
    expect(await resolveIntentDeviceTarget('many_devices', { deviceIds: [D1, D2] })).toEqual({ kind: 'unknown', orgIds: [ORG_B] });
  });

  it.each([[{ deviceId: 'pc-7' }], [{ deviceId: 42 }], [{ deviceIds: [D1, ''] }]])('a value that is no id is unknown, without a read: %j', async (input) => {
    expect(await resolveIntentDeviceTarget('many_devices', input)).toEqual({ kind: 'unknown', orgIds: [] });
    expect(h.reads).toBe(0);
  });

  it.each([['many_devices', {}], ['many_devices', { deviceIds: [] }], ['no_device', { deviceId: D1 }], ['not_registered', { deviceId: D1 }]])(
    '%s %j names no device', async (tool, input) => {
      expect(await resolveIntentDeviceTarget(tool, input)).toBeNull();
      expect(h.reads).toBe(0);
    });

  it('a failed read is reported and never reads as "no device"', async () => {
    h.fail = true;
    expect(await resolveIntentDeviceTarget('one_device', { deviceId: D1 })).toEqual({ kind: 'unreadable' });
    expect(h.captured).toHaveLength(1);
  });
});

describe('devicesBindOrg', () => {
  const row = { fromArgument: false, fromRow: true as const };
  it.each([
    ['nothing else named', null, true],
    ['an org argument', { orgId: ORG_B, partnerId: null, fromArgument: true }, true],
    ['a partner-wide row', { ...row, orgId: null, partnerId: 'p' }, true],
    ['a row with an org', { ...row, orgId: ORG_B, partnerId: null }, false],
    ['no such row', { ...row, orgId: null, partnerId: null }, false],
    ['an unreadable row', { ...row, orgId: null, partnerId: 'p', unreadable: true as const }, false],
  ])('%s', (_name, target, expected) => {
    expect(devicesBindOrg('one_device', {}, target)).toBe(expected);
  });

  it('never for an action that is partner-wide', () => {
    expect(devicesBindOrg('delete_tenant', {}, null)).toBe(false);
    expect(devicesBindOrg('manage_accounting_sync', { action: 'link_mapping' }, null)).toBe(false);
  });
});

describe('decideIntentDeviceOrg', () => {
  const options = { reach: reach(ORG_A, ORG_B), approvalScope: 'four_eyes' };
  const many = { kind: 'many' as const, orgIds: [ORG_A, ORG_B] };

  it('no device keeps the session org; one org in reach takes the intent', () => {
    expect(decideIntentDeviceOrg(null, options)).toEqual({ kind: 'session' });
    expect(decideIntentDeviceOrg({ kind: 'one', orgId: ORG_B }, options)).toEqual({ kind: 'target', orgId: ORG_B });
  });

  it('out of reach and unknown get the same refusal; a failed read has its own', () => {
    expect(decideIntentDeviceOrg({ kind: 'one', orgId: ORG_B }, { ...options, reach: reach(ORG_A) })).toEqual({ kind: 'refuse', error: INTENT_ORG_OUT_OF_REACH });
    expect(decideIntentDeviceOrg({ kind: 'unknown', orgIds: [ORG_A] }, options)).toEqual({ kind: 'refuse', error: INTENT_ORG_OUT_OF_REACH });
    expect(decideIntentDeviceOrg({ kind: 'unreadable' }, options)).toEqual({ kind: 'refuse', error: INTENT_ROW_UNREADABLE });
  });

  it('several orgs: refused for a second person, or when the scope is not known; kept for the requester', () => {
    expect(decideIntentDeviceOrg(many, options)).toEqual({ kind: 'refuse', error: INTENT_DEVICES_SPAN_ORGS });
    expect(decideIntentDeviceOrg(many, { ...options, approvalScope: undefined })).toEqual({ kind: 'refuse', error: INTENT_DEVICES_SPAN_ORGS });
    expect(decideIntentDeviceOrg(many, { ...options, approvalScope: 'supervised' })).toEqual({ kind: 'session' });
  });

  it('a supervised call with one org out of reach refuses', () => {
    expect(decideIntentDeviceOrg(many, { reach: reach(ORG_A), approvalScope: 'supervised' })).toEqual({ kind: 'refuse', error: INTENT_ORG_OUT_OF_REACH });
  });

  it('devices outside the org the call already belongs to refuse, supervised or not', () => {
    expect(decideIntentDeviceOrg({ kind: 'one', orgId: ORG_B }, { ...options, boundOrgId: ORG_A })).toEqual({ kind: 'refuse', error: INTENT_DEVICES_OTHER_ORG });
    expect(decideIntentDeviceOrg(many, { ...options, approvalScope: 'supervised', boundOrgId: ORG_A })).toEqual({ kind: 'refuse', error: INTENT_DEVICES_OTHER_ORG });
    expect(decideIntentDeviceOrg({ kind: 'one', orgId: ORG_B }, { ...options, boundOrgId: ORG_B.toUpperCase() })).toEqual({ kind: 'target', orgId: ORG_B });
  });
});
