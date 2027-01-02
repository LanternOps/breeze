import { afterEach, describe, expect, it, vi } from 'vitest';
import { flowPrefillKeyOf, putFlowPrefill, readListSelection } from './flowPrefill';
import { DEVICES_LIST_PATH, LIST_SELECTION_MAX_CHARS, returnAddress, storableSelection, withReturnKey } from './listReturn';

const KEY = 'a'.repeat(32);
const OLD = 'b'.repeat(32);

afterEach(() => {
  vi.restoreAllMocks();
  window.sessionStorage.clear();
});

describe('withReturnKey', () => {
  it('adds the key beside the keys of the list, which stay as they are', () => {
    const next = withReturnKey('/devices?x=1#filters=%7B%7D&page=2', KEY);
    expect(next).toBe(`/devices?x=1#filters=%7B%7D&page=2&from=@${KEY}`);
    expect(flowPrefillKeyOf(next.split('#')[1]!)).toBe(KEY);
  });

  it('takes the place of an earlier key, also one written encoded', () => {
    expect(withReturnKey(`/devices#from=@${OLD}&page=2`, KEY)).toBe(`/devices#page=2&from=@${KEY}`);
    expect(withReturnKey(`/devices#from=%40${OLD}&page=2`, null)).toBe('/devices#page=2');
  });

  it('works on an address without a hash, and leaves none behind', () => {
    expect(withReturnKey('/devices', KEY)).toBe(`/devices#from=@${KEY}`);
    expect(withReturnKey(`/devices#from=@${KEY}`, null)).toBe('/devices');
  });
});

describe('returnAddress', () => {
  it('gives the key to the inventory, for the drawer of an application', () => {
    for (const path of ['/software-inventory', '/software-inventory/', '/software-policies']) {
      expect(returnAddress(`${path}#inventory&app=Chrome`, KEY)).toBe(`${path}#inventory&app=Chrome&from=@${KEY}`);
    }
  });

  it('gives the key to no other page', () => {
    expect(returnAddress(`${DEVICES_LIST_PATH}#q=pc`, KEY)).toBe(`/devices#q=pc&from=@${KEY}`);
    expect(returnAddress('/devices', KEY)).toBe(`/devices#from=@${KEY}`);
    for (const other of ['/devices/abc#scripts', '/devices/groups', '/software#devices', '/flows']) {
      expect(returnAddress(other, KEY)).toBe(other);
    }
  });
});

describe('storableSelection', () => {
  const row = (i: number) => ({ row: { rowId: `agent:${i}`, note: 'x'.repeat(1500) }, facts: { class: 'agent', status: 'online' } });

  it('gives back 500 ticked rows with their facts, and the entry takes them', () => {
    const selection = { v: 1, resetKey: 'k', mode: 'ids', rows: Array.from({ length: 500 }, (_, i) => row(i)) };
    expect(storableSelection(selection)).toBe(selection);
    const choice = { owner: { scope: 'partner' as const }, script: { id: 's', name: 'S' }, target: { type: 'devices' as const, items: [] }, flowName: 'S', from: '/devices' };
    const key = putFlowPrefill(choice, { userId: 'u', listSelection: selection });
    expect(readListSelection(key, 'u')).toEqual(selection);
  });

  it('writes and deletes nothing', () => {
    const set = vi.spyOn(Storage.prototype, 'setItem');
    const remove = vi.spyOn(Storage.prototype, 'removeItem');
    storableSelection({ text: 'x'.repeat(1000) });
    expect(set).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('gives nothing for a selection above the limit', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(storableSelection({ text: 'x'.repeat(LIST_SELECTION_MAX_CHARS) })).toBeUndefined();
  });

  it('gives nothing for nothing', () => {
    expect(storableSelection(undefined)).toBeUndefined();
    expect(storableSelection(null)).toBeUndefined();
  });
});
