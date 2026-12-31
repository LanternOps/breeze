import { describe, expect, it } from 'vitest';
import { isExecutionRefusedFilterField } from './filterEngine';
import { checkJobTargetFilter, refusedFilterFieldsReason, refusedTargetFilterFields, sameTargetFilter } from './targetFilterRefusal';

const cond = (field: string, value: unknown = 'x') => ({ field, operator: 'contains', value });
const target = (...conditions: unknown[]) => ({ type: 'filter', filter: { operator: 'AND', conditions } });
const usable = target({ field: 'osType', operator: 'equals', value: 'windows' }, { field: 'siteId', operator: 'equals', value: 's1' });

describe('refusedTargetFilterFields', () => {
  it.each([
    'hostname', 'displayName', 'tags', 'deviceRole', 'lastUser', 'agentVersion',
    'software.installed', 'software.notInstalled', 'software.version', 'software.vendor', 'custom.rack',
  ])('names %s, a field the run refuses', (field) => {
    expect(isExecutionRefusedFilterField(field)).toBe(true);
    expect(refusedTargetFilterFields(target(cond('osType'), cond(field)))).toEqual([field]);
  });

  it('finds a field in a nested group, each once', () => {
    expect(refusedTargetFilterFields(target({ operator: 'OR', conditions: [cond('hostname'), { operator: 'AND', conditions: [cond('tags'), cond('hostname', 'y')] }] })))
      .toEqual(['hostname', 'tags']);
  });

  it.each([
    ['a filter on other fields', usable],
    ['no target', undefined],
    ['null', null],
    ['a condition list', [{ type: 'tag', value: 'x' }]],
    ['another kind of target that carries a filter', { ...target(cond('hostname')), type: 'all' }],
    ['a filter that cannot be read', { type: 'filter', filter: { operator: 'AND', conditions: [null] } }],
    ['a filter target without a filter', { type: 'filter' }],
  ])('names none for %s', (_name, value) => {
    expect(refusedTargetFilterFields(value)).toEqual([]);
  });

  it('does not walk a stored filter nested past the limit', () => {
    let deep: unknown = cond('hostname');
    for (let i = 0; i < 5000; i += 1) deep = { operator: 'AND', conditions: [deep] };
    expect(refusedTargetFilterFields({ type: 'filter', filter: deep })).toEqual([]);
  });
});

describe('refusedFilterFieldsReason', () => {
  it('names the fields and what to use instead', () => {
    const reason = refusedFilterFieldsReason(['hostname', 'tags']);
    expect(reason).toContain('(hostname, tags)');
    expect(reason).toMatch(/site or operating system/);
    expect(reason).toMatch(/device group/);
  });
});

describe('sameTargetFilter', () => {
  it('compares the filters as stored, whatever the key order', () => {
    expect(sameTargetFilter(target(cond('hostname')), { filter: { conditions: [{ value: 'x', operator: 'contains', field: 'hostname' }], operator: 'AND' }, type: 'filter' })).toBe(true);
    expect(sameTargetFilter(target(cond('hostname')), target(cond('hostname', 'y')))).toBe(false);
    expect(sameTargetFilter(target(cond('hostname')), { type: 'all' })).toBe(false);
    expect(sameTargetFilter({ type: 'all' }, { type: 'all' })).toBe(false);
  });
});

describe('checkJobTargetFilter', () => {
  const byHost = target(cond('hostname'));
  const refused = { ok: false, code: 'TARGET_FILTER_REFUSED', fields: ['hostname'], error: refusedFilterFieldsReason(['hostname']) };

  it.each([
    ['a new Job, off', { sent: byHost, stored: undefined, turnsOn: false }, refused],
    ['a Job whose target becomes such a filter', { sent: byHost, stored: { type: 'all' }, turnsOn: false }, refused],
    ['another filter of the same kind', { sent: byHost, stored: target(cond('hostname', 'y')), turnsOn: false }, refused],
    ['turning on a Job that has one', { sent: undefined, stored: byHost, turnsOn: true }, refused],
    ['turning it on with the same filter sent back', { sent: byHost, stored: byHost, turnsOn: true }, refused],
  ])('refuses %s', (_name, input, answer) => {
    expect(checkJobTargetFilter(input)).toEqual(answer);
  });

  it('keeps the stored filter sent back unchanged, with a warning', () => {
    expect(checkJobTargetFilter({ sent: byHost, stored: byHost, turnsOn: false })).toEqual({ ok: true, warnings: [refused.error], fields: ['hostname'] });
  });

  it.each([
    ['an edit that does not touch the target', { sent: undefined, stored: byHost, turnsOn: false }],
    ['a change to a filter a run can use, turned on in the same save', { sent: usable, stored: byHost, turnsOn: true }],
    ['a change to all devices', { sent: { type: 'all' }, stored: byHost, turnsOn: true }],
    ['a new Job with a filter a run can use', { sent: usable, stored: undefined, turnsOn: true }],
    ['a Job without a target', { sent: undefined, stored: null, turnsOn: true }],
  ])('allows %s', (_name, input) => {
    expect(checkJobTargetFilter(input)).toEqual({ ok: true });
  });
});
