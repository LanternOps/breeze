import { afterEach, describe, expect, it, vi } from 'vitest';
import { flowPrefillKeyOf, putFlowPrefill, readListSelection } from './flowPrefill';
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

  const choice = { owner: { scope: 'partner' as const }, script: { id: 's', name: 'S' }, target: { type: 'devices' as const, items: [] }, flowName: 'S', from: '/devices' };
  /** A storage with this much room for texts. */
  const quota = (chars: number) => {
    const real = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, slot: string, text: string) {
      const others = Object.keys(this).filter((key) => key !== slot).reduce((sum, key) => sum + this.getItem(key)!.length, 0);
      if (others + text.length > chars) throw new DOMException('full', 'QuotaExceededError');
      real.call(this, slot, text);
    });
  };

  it('gives back 500 ticked rows with their facts, and the entry takes them', () => {
    const selection = { v: 1, resetKey: 'k', mode: 'ids', rows: Array.from({ length: 500 }, (_, i) => row(i)) };
    expect(storableSelection(selection, 'u')).toBe(selection);
    expect(window.sessionStorage.length).toBe(0);
    const key = putFlowPrefill(choice, { userId: 'u', listSelection: selection });
    expect(readListSelection(key, 'u')).toEqual(selection);
  });

  it('gives nothing for a selection above the limit', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(storableSelection({ text: 'x'.repeat(LIST_SELECTION_MAX_CHARS) }, 'u')).toBeUndefined();
  });

  it('gives nothing when the browser has no room for it, and leaves nothing in the storage', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    quota(400_000);
    expect(storableSelection({ text: 'x'.repeat(300_000) }, 'u')).toBeUndefined();
    expect(storableSelection({ text: 'x'.repeat(100_000) }, 'u')).toBeDefined();
    expect(window.sessionStorage.length).toBe(0);
  });

  it('older choices make room for it, as for the choice itself', () => {
    quota(1_000_000);
    const old = [1, 2].map((at) => putFlowPrefill(choice, { userId: 'u', listSelection: 'x'.repeat(400_000) }, Date.now() - 1000 + at));
    const selection = { text: 'x'.repeat(300_000) };
    expect(storableSelection(selection, 'u')).toBe(selection);
    expect(old.map((key) => readListSelection(key, 'u') !== null)).toEqual([false, true]);
  });

  it('gives nothing for nothing', () => {
    expect(storableSelection(undefined, 'u')).toBeUndefined();
    expect(storableSelection(null, 'u')).toBeUndefined();
  });
});
