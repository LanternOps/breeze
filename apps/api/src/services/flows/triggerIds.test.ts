import { describe, expect, it } from 'vitest';
import { flowDocumentV2Schema, type FlowJobTrigger } from '@breeze/shared';
import { adoptFlowTriggerIds, storedFlowTriggers } from './triggerIds';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const FOREIGN = '99999999-9999-4999-8999-999999999999';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const daily = { kind: 'schedule', cron: '15 6 * * *', timezone: 'UTC' } as const;
const online = { kind: 'event', eventType: 'device.online' } as const;
const previous: FlowJobTrigger[] = [{ id: A, ...daily }, { id: B, ...online, filter: {} }];
const doc = (triggers: unknown[]) => ({ version: 2, name: 'x', triggers, steps: [{ id: 'look', tool: 'list_devices' }] });
const idsOf = (d: unknown) => (d as { triggers: Array<{ id: string }> }).triggers.map((t) => t.id);

describe('adoptFlowTriggerIds', () => {
  it('keeps an id that names one of the flow\'s own triggers, also when its schedule changed', () => {
    expect(idsOf(adoptFlowTriggerIds(doc([{ id: A.toUpperCase(), ...daily, cron: '0 7 * * *' }, { id: B, ...online }]), previous))).toEqual([A, B]);
  });

  it('gives a trigger sent without an id the id of the same schedule or event', () => {
    expect(idsOf(adoptFlowTriggerIds(doc([online, daily]), previous))).toEqual([B, A]);
  });

  it('knows a zone under its other name, and takes the same spelling first', () => {
    const at = (id: string, timezone: string): FlowJobTrigger => ({ id, ...daily, timezone });
    const sent = (timezone: string) => doc([{ ...daily, timezone }]);
    expect(idsOf(adoptFlowTriggerIds(sent('America/Chicago'), [at(A, 'US/Central')]))).toEqual([A]);
    expect(idsOf(adoptFlowTriggerIds(sent('America/Chicago'), [at(A, 'US/Central'), at(B, 'America/Chicago')]))).toEqual([B]);
    expect(idsOf(adoptFlowTriggerIds(sent('America/Denver'), [at(A, 'US/Central')]))).not.toEqual([A]);
    // The same spelling counts first, also when it is sent second.
    const two = idsOf(adoptFlowTriggerIds(doc([{ ...daily, timezone: 'America/Chicago' }, { ...daily, timezone: 'US/Central' }]), [at(A, 'US/Central')]));
    expect(two[1]).toBe(A);
    expect(two[0]).not.toBe(A);
    // Two names that nobody knows are two zones.
    expect(idsOf(adoptFlowTriggerIds(sent('Nowhere/One'), [at(A, 'Nowhere/Two')]))).not.toEqual([A]);
  });

  it('mints an id for a new trigger and for an id that is not this flow\'s', () => {
    const ids = idsOf(adoptFlowTriggerIds(doc([{ kind: 'webhook' }, { id: FOREIGN, kind: 'event', eventType: 'device.offline' }]), previous));
    for (const id of ids) expect(id).toMatch(UUID);
    expect(new Set([...ids, A, B, FOREIGN]).size).toBe(5);
  });

  it('never gives one id to two triggers', () => {
    const ids = idsOf(adoptFlowTriggerIds(doc([daily, { id: A, kind: 'schedule', cron: '0 1 * * *', timezone: 'UTC' }]), previous));
    expect(ids[1]).toBe(A);
    expect(ids[0]).not.toBe(A);
  });

  it('leaves a document the schema must judge as it was sent', () => {
    const v1 = { version: 1, trigger: { type: 'manual' } };
    expect(adoptFlowTriggerIds(v1, previous)).toBe(v1);
    expect(adoptFlowTriggerIds(null, previous)).toBeNull();
    expect(adoptFlowTriggerIds({ version: 2, triggers: 'x' }, previous)).toEqual({ version: 2, triggers: 'x' });
    const bad = adoptFlowTriggerIds(doc(['x', { id: 'not-a-uuid', ...online }]), []);
    expect(flowDocumentV2Schema.safeParse(bad).success).toBe(false);
  });

  it('a repeated own id stays repeated, so the schema refuses it', () => {
    expect(idsOf(adoptFlowTriggerIds(doc([{ id: A, ...daily }, { id: A, ...online }]), previous))).toEqual([A, A]);
  });
});

describe('storedFlowTriggers', () => {
  it('reads a stored v2 document only: a v1 trigger has no id to carry over', () => {
    expect(storedFlowTriggers({ ...doc(previous) })).toEqual(previous);
    expect(storedFlowTriggers({ version: 1, name: 'x', trigger: { type: 'event', event: 'device.online' }, steps: [{ id: 'a', tool: 'b' }] })).toEqual([]);
    expect(storedFlowTriggers({})).toEqual([]);
  });
});
