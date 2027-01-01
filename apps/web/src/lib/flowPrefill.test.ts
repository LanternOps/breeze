import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runLogoutHooks } from '../stores/logoutHooks';
import { writeHashKeys } from './hashParams';
import {
  FLOW_PREFILL_NAME_MAX,
  FLOW_PREFILL_STORAGE_PREFIX,
  FLOW_PREFILL_TTL_MS,
  FlowPrefillError,
  dropFlowPrefill,
  dropListSelection,
  flowPrefillKeyOf,
  flowPrefillPath,
  putFlowPrefill,
  readFlowPrefill,
  readListSelection,
  updateFlowPrefill,
  type FlowPrefill,
  type FlowPrefillDraft,
} from './flowPrefill';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ME = 'user-1';
const by = { userId: ME };

function choice(over: Partial<FlowPrefill> = {}): FlowPrefill {
  return {
    owner: { scope: 'organization', orgId: 'org-1' },
    script: { id: 'script-1', name: 'Clean temp files' },
    parameters: { days: 7, path: 'C:\\Temp', deep: false },
    runAs: 'user',
    target: { type: 'devices', items: [{ id: uuid(1), name: 'PC-1' }, { id: uuid(2), name: 'PC-2' }] },
    siteId: 'site-1',
    flowName: 'Clean temp files on 2 devices',
    from: '/devices#list&search=pc',
    ...over,
  };
}

const slot = (key: string) => `${FLOW_PREFILL_STORAGE_PREFIX}${key}`;
const stored = (key: string) => window.sessionStorage.getItem(slot(key));

/** Changes the stored entry the way another version of the page would have written it. */
function rewrite(key: string, change: (entry: any) => void): void {
  const entry = JSON.parse(stored(key)!);
  change(entry);
  window.sessionStorage.setItem(slot(key), JSON.stringify(entry));
}

function refuseWrites() {
  return vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('full', 'QuotaExceededError');
  });
}

describe('flowPrefill', () => {
  beforeEach(() => window.sessionStorage.clear());
  afterEach(() => vi.restoreAllMocks());

  describe('reading', () => {
    it('reads the same choice twice', () => {
      const key = putFlowPrefill(choice(), by);
      expect(key).toMatch(/^[0-9a-f]{32}$/);
      const expected = { prefill: choice(), draft: null, timezone: null };
      expect(readFlowPrefill(key, ME)).toEqual(expected);
      expect(readFlowPrefill(key, ME)).toEqual(expected);
    });

    it('carries a partner-wide choice of groups without the optional fields', () => {
      const partner: FlowPrefill = {
        owner: { scope: 'partner' },
        script: { id: 's', name: 'Check' },
        target: { type: 'groups', items: [{ id: 'g', name: 'Reception PCs' }] },
        flowName: 'Check on Reception PCs',
        from: '/devices/groups',
      };
      expect(readFlowPrefill(putFlowPrefill(partner, by), ME)?.prefill).toEqual(partner);
    });

    it('gives each choice its own key', () => {
      const a = putFlowPrefill(choice(), by);
      const b = putFlowPrefill(choice({ flowName: 'Other' }), by);
      expect(a).not.toBe(b);
      expect(readFlowPrefill(a, ME)?.prefill.flowName).toBe('Clean temp files on 2 devices');
      expect(readFlowPrefill(b, ME)?.prefill.flowName).toBe('Other');
    });

    it('is unknown to another person', () => {
      const key = putFlowPrefill(choice(), { userId: ME, listSelection: { v: 1 } });
      expect(readFlowPrefill(key, 'user-2')).toBeNull();
      expect(stored(key)).toBeNull();
      expect(readFlowPrefill(key, ME)).toBeNull();
    });

    it('does not lose the choice when it is read before the person is known', () => {
      const key = putFlowPrefill(choice(), by);
      expect(readFlowPrefill(key, '')).toBeNull();
      expect(readFlowPrefill(key, ME)).not.toBeNull();
    });

    it('is unknown after 24 hours, and put prunes old entries', () => {
      const now = 1_000_000;
      const key = putFlowPrefill(choice(), by, now);
      expect(readFlowPrefill(key, ME, now + FLOW_PREFILL_TTL_MS)).not.toBeNull();
      expect(readFlowPrefill(key, ME, now + FLOW_PREFILL_TTL_MS + 1)).toBeNull();
      expect(stored(key)).toBeNull();

      const old = putFlowPrefill(choice(), by, now);
      const others = putFlowPrefill(choice(), { userId: 'user-2' }, now + FLOW_PREFILL_TTL_MS);
      window.sessionStorage.setItem(slot('broken'), '{');
      window.sessionStorage.setItem('breeze.selectionHandoff.x', 'keep');
      const recent = putFlowPrefill(choice(), by, now + FLOW_PREFILL_TTL_MS);
      const fresh = putFlowPrefill(choice(), by, now + FLOW_PREFILL_TTL_MS + 1);
      expect(stored(old)).toBeNull();
      expect(stored(others)).toBeNull();
      expect(stored('broken')).toBeNull();
      expect(stored(recent)).not.toBeNull();
      expect(stored(fresh)).not.toBeNull();
      expect(window.sessionStorage.getItem('breeze.selectionHandoff.x')).toBe('keep');
    });

    it.each<[string, (entry: any) => void]>([
      ['another version', (e) => { e.v = 2; }],
      ['no time', (e) => { delete e.at; }],
      ['no person', (e) => { delete e.by; }],
      ['no choice', (e) => { delete e.prefill; }],
      ['an unknown owner', (e) => { e.prefill.owner = { scope: 'site', siteId: 's' }; }],
      ['an organization without an id', (e) => { e.prefill.owner = { scope: 'organization' }; }],
      ['a script without a name', (e) => { delete e.prefill.script.name; }],
      ['a parameter that is a list', (e) => { e.prefill.parameters.days = [7]; }],
      ['parameters that are a list', (e) => { e.prefill.parameters = ['a']; }],
      ['an identity a flow cannot use', (e) => { e.prefill.runAs = 'elevated'; }],
      ['an unknown target', (e) => { e.prefill.target.type = 'sites'; }],
      ['a device without an id', (e) => { delete e.prefill.target.items[1].id; }],
      ['a site that is not text', (e) => { e.prefill.siteId = 5; }],
      ['no flow name', (e) => { delete e.prefill.flowName; }],
      ['a draft of another shape', (e) => { e.draft = { text: {}, owner: { scope: 'partner' }, edited: true }; }],
      ['a draft with an unknown owner', (e) => { e.draft = { text: '', owner: {}, edited: true }; }],
      ['a draft without an owner field', (e) => { e.draft = { text: '', edited: true }; }],
      ['a choice whose owner is null', (e) => { e.prefill.owner = null; }],
      ['a time zone that is not text', (e) => { e.timezone = 1; }],
    ])('drops an entry whose shape is not known: %s', (_name, change) => {
      const key = putFlowPrefill(choice(), by);
      rewrite(key, change);
      expect(readFlowPrefill(key, ME)).toBeNull();
      expect(stored(key)).toBeNull();
    });

    it('drops an entry that is not JSON', () => {
      const key = 'a'.repeat(32);
      window.sessionStorage.setItem(slot(key), '{');
      expect(readFlowPrefill(key, ME)).toBeNull();
      expect(stored(key)).toBeNull();
    });

    it('is null for an unknown key, a key of another shape and storage that cannot be read', () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(readFlowPrefill('0'.repeat(32), ME)).toBeNull();
      expect(readFlowPrefill('../../etc', ME)).toBeNull();
      const key = putFlowPrefill(choice(), by);
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
      expect(readFlowPrefill(key, ME)).toBeNull();
      expect(readListSelection(key, ME)).toBeNull();
      expect(updateFlowPrefill(key, ME, { timezone: 'UTC' })).toBe(false);
    });
  });

  describe('writing', () => {
    it('throws FlowPrefillError when storage refuses', () => {
      refuseWrites();
      expect(() => putFlowPrefill(choice(), by)).toThrow(FlowPrefillError);
    });

    /** Refuses a new entry while more than `room` entries are stored. */
    function refuseAbove(room: number) {
      const write = Storage.prototype.setItem;
      return vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, slotName, value) {
        if (this.length > room) throw new DOMException('full', 'QuotaExceededError');
        write.call(this, slotName, value);
      });
    }

    it('makes room by deleting the oldest entry, and keeps the newer ones', () => {
      const now = Date.now();
      // Not stored in the order of their age.
      const newest = putFlowPrefill(choice(), by, now - 1000);
      const oldest = putFlowPrefill(choice(), by, now - 3000);
      const middle = putFlowPrefill(choice(), by, now - 2000);
      const writes = refuseAbove(2);
      const key = putFlowPrefill(choice({ flowName: 'New' }), by, now);
      expect(writes).toHaveBeenCalledTimes(2);
      expect(stored(oldest)).toBeNull();
      expect(readFlowPrefill(middle, ME)).not.toBeNull();
      expect(readFlowPrefill(newest, ME)).not.toBeNull();
      expect(readFlowPrefill(key, ME)?.prefill.flowName).toBe('New');
    });

    it('throws when the refusal never ends, after one try for each own entry', () => {
      const now = Date.now();
      putFlowPrefill(choice(), by, now - 2000);
      putFlowPrefill(choice(), by, now - 1000);
      window.sessionStorage.setItem('breeze.selectionHandoff.x', 'keep');
      const writes = refuseWrites();
      expect(() => putFlowPrefill(choice(), by, now)).toThrow(
        expect.objectContaining({ name: 'FlowPrefillError', message: expect.stringContaining('could not be stored') }),
      );
      expect(writes).toHaveBeenCalledTimes(3);
      expect(Object.keys(window.sessionStorage)).toEqual(['breeze.selectionHandoff.x']);
    });

    it('throws rather than store a choice that reading would refuse', () => {
      expect(() => putFlowPrefill(choice({ parameters: { days: Number.NaN } }), by)).toThrow(FlowPrefillError);
      expect(() => putFlowPrefill(choice(), { userId: '' })).toThrow(FlowPrefillError);
      expect(window.sessionStorage.length).toBe(0);
    });

    it('stores only the fields of the contract', () => {
      const key = putFlowPrefill({ ...choice(), targetSessionId: 3 } as FlowPrefill, by);
      expect(stored(key)).not.toContain('targetSessionId');
    });

    it('cuts the flow name at 120 characters and never through a character', () => {
      const long = putFlowPrefill(choice({ flowName: 'x'.repeat(300) }), by);
      expect(readFlowPrefill(long, ME)?.prefill.flowName).toBe('x'.repeat(FLOW_PREFILL_NAME_MAX));
      const emoji = putFlowPrefill(choice({ flowName: `${'x'.repeat(119)}\u{1F600}` }), by);
      expect(readFlowPrefill(emoji, ME)?.prefill.flowName).toBe('x'.repeat(119));
      const fits = putFlowPrefill(choice({ flowName: `${'x'.repeat(118)}\u{1F600}` }), by);
      expect(readFlowPrefill(fits, ME)?.prefill.flowName).toBe(`${'x'.repeat(118)}\u{1F600}`);
    });

    it.each([
      ['/devices#list&search=pc', '/devices#list&search=pc'],
      ['/scripts/1/executions?x=1#a', '/scripts/1/executions?x=1#a'],
      ['//host/devices', '/flows'],
      [`//${window.location.host}/devices`, '/flows'],
      [`/\\${window.location.host}/devices`, '/flows'],
      ['/\\host', '/flows'],
      ['/\t/host', '/flows'],
      ['https://host/devices', '/flows'],
      ['https:', '/flows'],
      ['javascript:alert(1)', '/flows'],
      ['devices', '/flows'],
      ['', '/flows'],
    ])('keeps only an own address in from: %j', (from, expected) => {
      const key = putFlowPrefill(choice({ from }), by);
      expect(readFlowPrefill(key, ME)?.prefill.from).toBe(expected);
      rewrite(key, (e) => { e.prefill.from = from; });
      expect(readFlowPrefill(key, ME)?.prefill.from).toBe(expected);
    });
  });

  describe('the draft', () => {
    const draft = (over: Partial<FlowPrefillDraft> = {}): FlowPrefillDraft => ({
      text: '{"version": 2, oops',
      owner: { scope: 'partner' },
      edited: true,
      ...over,
    });

    it('keeps an edited draft, also text that is not JSON', () => {
      const key = putFlowPrefill(choice(), { userId: ME, listSelection: { rows: [1] } });
      expect(updateFlowPrefill(key, ME, { draft: draft() })).toBe(true);
      expect(readFlowPrefill(key, ME)).toEqual({ prefill: choice(), draft: draft(), timezone: null });
      expect(readListSelection(key, ME)).toEqual({ rows: [1] });
    });

    it('keeps a draft whose organization was taken away without one', () => {
      const key = putFlowPrefill(choice(), by);
      expect(updateFlowPrefill(key, ME, { draft: draft({ owner: null }) })).toBe(true);
      const read = readFlowPrefill(key, ME);
      expect(read?.draft).toEqual(draft({ owner: null }));
      expect(read?.prefill.owner).toEqual({ scope: 'organization', orgId: 'org-1' });
    });

    it('changes only what it is given', () => {
      const key = putFlowPrefill(choice(), by);
      updateFlowPrefill(key, ME, { timezone: 'Europe/Paris' });
      updateFlowPrefill(key, ME, { draft: draft() });
      expect(readFlowPrefill(key, ME)).toMatchObject({ draft: draft(), timezone: 'Europe/Paris' });
      updateFlowPrefill(key, ME, { draft: draft({ text: '{}', edited: false }) });
      updateFlowPrefill(key, ME, { timezone: 'UTC' });
      expect(readFlowPrefill(key, ME)).toMatchObject({ draft: { text: '{}', edited: false }, timezone: 'UTC' });
    });

    it('does not make the entry live longer', () => {
      const start = Date.now() - FLOW_PREFILL_TTL_MS + 60_000;
      const key = putFlowPrefill(choice(), by, start);
      expect(updateFlowPrefill(key, ME, { draft: draft() })).toBe(true);
      expect(readFlowPrefill(key, ME, start + FLOW_PREFILL_TTL_MS + 1)).toBeNull();
    });

    it('answers false and keeps the earlier entry when storage refuses the change', () => {
      const other = putFlowPrefill(choice(), by);
      const key = putFlowPrefill(choice(), by);
      updateFlowPrefill(key, ME, { draft: draft({ text: 'first' }) });
      const refused = refuseWrites();
      expect(updateFlowPrefill(key, ME, { draft: draft({ text: 'second' }) })).toBe(false);
      refused.mockRestore();
      expect(readFlowPrefill(key, ME)?.draft?.text).toBe('first');
      // Only `putFlowPrefill` makes room.
      expect(readFlowPrefill(other, ME)).not.toBeNull();
    });

    it('answers false and keeps the earlier entry for a change that reading would refuse', () => {
      const key = putFlowPrefill(choice(), by);
      updateFlowPrefill(key, ME, { draft: draft({ text: 'first' }) });
      const noOrg = draft({ text: 'second', owner: { scope: 'organization', orgId: '' } });
      expect(updateFlowPrefill(key, ME, { draft: noOrg })).toBe(false);
      expect(readFlowPrefill(key, ME)?.draft?.text).toBe('first');
    });

    it('answers false for a dropped entry and does not bring it back', () => {
      const key = putFlowPrefill(choice(), by);
      dropFlowPrefill(key);
      expect(updateFlowPrefill(key, ME, { draft: draft() })).toBe(false);
      expect(stored(key)).toBeNull();
    });

    it('answers false for another person', () => {
      const key = putFlowPrefill(choice(), by);
      expect(updateFlowPrefill(key, 'user-2', { timezone: 'UTC' })).toBe(false);
    });
  });

  describe('the selection of the list', () => {
    it('comes back as it was given, more than once', () => {
      const listSelection = { v: 1, resetKey: 'r', mode: 'ids', rows: [{ id: uuid(1) }] };
      const key = putFlowPrefill(choice(), { userId: ME, listSelection });
      expect(readListSelection(key, ME)).toEqual(listSelection);
      expect(readListSelection(key, ME)).toEqual(listSelection);
    });

    it('is null when none was given, for another person and after 24 hours', () => {
      const now = 1_000_000;
      const none = putFlowPrefill(choice(), by, now);
      expect(readListSelection(none, ME, now)).toBeNull();
      expect(readFlowPrefill(none, ME, now)).not.toBeNull();
      const old = putFlowPrefill(choice(), { userId: ME, listSelection: [1] }, now);
      expect(readListSelection(old, ME, now + FLOW_PREFILL_TTL_MS + 1)).toBeNull();
      const other = putFlowPrefill(choice(), { userId: ME, listSelection: [1] }, now);
      expect(readListSelection(other, 'user-2', now)).toBeNull();
    });

    /** A storage with this much room for the texts of all slots. */
    function quota(chars: number) {
      const write = Storage.prototype.setItem;
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      return vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, name: string, text: string) {
        const others = Object.keys(this).filter((k) => k !== name).reduce((sum, k) => sum + this.getItem(k)!.length, 0);
        if (others + text.length > chars) throw new DOMException('full', 'QuotaExceededError');
        write.call(this, name, text);
      });
    }
    const ticks = (chars: number) => ({ text: 'x'.repeat(chars) });

    it('no earlier choice is deleted for the ticks: the choice is stored without them', () => {
      const now = Date.now();
      const open = putFlowPrefill(choice({ flowName: 'Open' }), { userId: ME, listSelection: ticks(5000) }, now - 1000);
      quota(9000);
      const key = putFlowPrefill(choice(), { userId: ME, listSelection: ticks(5000) }, now);
      expect(readFlowPrefill(key, ME, now)!.prefill).toEqual(choice());
      expect(readListSelection(key, ME, now)).toBeNull();
      expect(readFlowPrefill(open, ME, now)!.prefill.flowName).toBe('Open');
      expect(readListSelection(open, ME, now)).toEqual(ticks(5000));
    });

    it('the choice alone makes room as before, also when it came with ticks', () => {
      const now = Date.now();
      const old = [3, 2].map((age) => putFlowPrefill(choice({ parameters: { text: 'y'.repeat(4000) } }), by, now - age * 1000));
      quota(10_000);
      const long = choice({ parameters: { text: 'z'.repeat(4000) } });
      const key = putFlowPrefill(long, { userId: ME, listSelection: ticks(100) }, now);
      expect(readFlowPrefill(key, ME, now)!.prefill).toEqual(long);
      expect(old.map((k) => readFlowPrefill(k, ME, now) !== null)).toEqual([false, true]);
    });

    it('a long parameter beside the ticks does not stop the choice', () => {
      quota(350_000);
      const long = choice({ parameters: { text: 'z'.repeat(300_000) } });
      const key = putFlowPrefill(long, { userId: ME, listSelection: ticks(100_000) });
      expect(readFlowPrefill(key, ME)!.prefill).toEqual(long);
      expect(readListSelection(key, ME)).toBeNull();
    });

    it('ticks that are no JSON do not stop the choice', () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const key = putFlowPrefill(choice(), { userId: ME, listSelection: { n: 1n } });
      expect(readFlowPrefill(key, ME)).not.toBeNull();
    });

    it('make place for a draft that does not fit beside them', () => {
      const key = putFlowPrefill(choice(), { userId: ME, listSelection: ticks(5000) });
      quota(6000);
      const draft: FlowPrefillDraft = { text: 'd'.repeat(3000), owner: null, edited: true };
      expect(updateFlowPrefill(key, ME, { draft })).toBe(true);
      expect(readFlowPrefill(key, ME)).toMatchObject({ prefill: choice(), draft });
      expect(readListSelection(key, ME)).toBeNull();
    });

    it('can be dropped alone: the choice and the draft stay', () => {
      const key = putFlowPrefill(choice(), { userId: ME, listSelection: [1] });
      const draft: FlowPrefillDraft = { text: '{', owner: null, edited: true };
      updateFlowPrefill(key, ME, { draft, timezone: 'Europe/Berlin' });
      dropListSelection(key, ME);
      expect(readListSelection(key, ME)).toBeNull();
      expect(readFlowPrefill(key, ME)).toEqual({ prefill: choice(), draft, timezone: 'Europe/Berlin' });
      dropListSelection('f'.repeat(32), ME);
      expect(window.sessionStorage.length).toBe(1);
    });
  });

  describe('deleting', () => {
    it('drops one entry, and never fails', () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const a = putFlowPrefill(choice(), by);
      const b = putFlowPrefill(choice(), by);
      dropFlowPrefill(a);
      expect(stored(a)).toBeNull();
      expect(stored(b)).not.toBeNull();
      vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('blocked'); });
      expect(() => dropFlowPrefill(b)).not.toThrow();
    });

    it('sign-out drops every entry', () => {
      const a = putFlowPrefill(choice(), by);
      const b = putFlowPrefill(choice(), by);
      window.sessionStorage.setItem('breeze.selectionHandoff.x', 'keep');
      expect(window.sessionStorage).toHaveLength(3);
      runLogoutHooks();
      expect(stored(a)).toBeNull();
      expect(stored(b)).toBeNull();
      expect(window.sessionStorage.getItem('breeze.selectionHandoff.x')).toBe('keep');
    });
  });

  describe('the address', () => {
    it('has one length for 1 and for 200 devices', () => {
      const devices = (n: number) => choice({
        target: { type: 'devices', items: Array.from({ length: n }, (_, i) => ({ id: uuid(i), name: `PC-${i}` })) },
      });
      const one = putFlowPrefill(devices(1), by);
      const many = putFlowPrefill(devices(200), by);
      expect(flowPrefillPath(one)).toBe(`/flows/new#from=@${one}`);
      expect(flowPrefillPath(many)).toHaveLength(flowPrefillPath(one).length);
      expect(readFlowPrefill(many, ME)?.prefill.target.items).toHaveLength(200);
    });

    it('finds the key beside other hash keys, and rejects a key of another shape', () => {
      const key = 'a1'.repeat(16);
      expect(flowPrefillKeyOf(`#from=@${key}`)).toBe(key);
      expect(flowPrefillKeyOf(`from=@${key}`)).toBe(key);
      expect(flowPrefillKeyOf(`#document&from=@${key}`)).toBe(key);
      expect(flowPrefillKeyOf(`#search=a&from=@${key}&page=2`)).toBe(key);
      // `writeHashKeys` writes the @ as %40.
      expect(flowPrefillKeyOf(writeHashKeys('#document', { from: [`@${key}`] }, ['document']))).toBe(key);
      for (const hash of [
        '', '#', '#document', '#from=', '#from=@', `#from=${key}`, `#from=@${key}0`, `#from=@${key.toUpperCase()}`,
        '#from=@../../etc', `#other=@${key}`, `#from=@${key},@${key}`, '#from=%E0%A4%A',
      ]) {
        expect(flowPrefillKeyOf(hash), hash).toBeNull();
      }
    });
  });
});
