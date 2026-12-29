import { afterEach, describe, expect, it, vi } from 'vitest';
import { FLOW_PREFILL_STORAGE_PREFIX, flowPrefillKeyOf, putFlowPrefill, readListSelection } from './flowPrefill';
import { DEVICES_LIST_PATH, LIST_SELECTION_MAX_CHARS, returnAddress, storableSelection, withReturnKey } from './listReturn';

const KEY = 'a'.repeat(32);
const OLD = 'b'.repeat(32);

afterEach(() => window.sessionStorage.clear());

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
  it('gives the key to the Devices list only', () => {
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
    const key = putFlowPrefill({
      owner: { scope: 'partner' }, script: { id: 's', name: 'S' }, target: { type: 'devices', items: [] }, flowName: 'S', from: '/devices',
    }, { userId: 'u', listSelection: storableSelection(selection) });
    expect(readListSelection(key, 'u')).toEqual(selection);
  });

  it('gives nothing for a selection above the limit', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(storableSelection({ text: 'x'.repeat(LIST_SELECTION_MAX_CHARS) })).toBeUndefined();
  });

  it('gives nothing when the browser has no room for it, and leaves nothing in the storage', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
    expect(storableSelection({ a: 1 })).toBeUndefined();
    expect(set).toHaveBeenCalled();
    set.mockRestore();
    expect(storableSelection({ a: 1 })).toEqual({ a: 1 });
    expect(window.sessionStorage.length).toBe(0);
    expect(Object.keys(window.sessionStorage).some((slot) => slot.startsWith(FLOW_PREFILL_STORAGE_PREFIX))).toBe(false);
  });

  it('gives nothing for nothing', () => {
    expect(storableSelection(undefined)).toBeUndefined();
    expect(storableSelection(null)).toBeUndefined();
  });
});
