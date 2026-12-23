import { describe, expect, it } from 'vitest';

import { buildConnectMenu, compactItems, type ConnectMenuInput } from './connectMenuModel';

const RUSTDESK = { id: 'rustdesk', label: 'RustDesk', kind: 'protocol' as const };
const SCREENCONNECT = { id: 'sc', label: 'ScreenConnect', kind: 'web' as const };

const menu = (input: Partial<ConnectMenuInput> = {}) => buildConnectMenu({
  providers: [],
  defaultProviderId: null,
  browser: { flag: true, preflight: 'ok' },
  os: 'windows',
  needsVnc: false,
  disabled: false,
  inFlight: false,
  ...input,
});
const kinds = (input?: Partial<ConnectMenuInput>) => menu(input).items.map((item) => (item.kind === 'provider' ? item.tool.id : item.kind));
const OFF = { flag: false, preflight: 'pending' as const };

describe('buildConnectMenu', () => {
  it('menu shows with no third-party tools when the flag is on', () => {
    expect(kinds()).toEqual(['builtin', 'browser']);
  });

  it("flag off: no browser item and today's menu", () => {
    expect(kinds({ browser: OFF })).toEqual([]);
    expect(kinds({ browser: OFF, providers: [RUSTDESK, SCREENCONNECT], defaultProviderId: 'rustdesk' })).toEqual(['sc', 'builtin']);
    expect(kinds({ browser: OFF, providers: [RUSTDESK, SCREENCONNECT] })).toEqual(['rustdesk', 'sc', 'builtin']);
    expect(menu({ browser: OFF, os: 'linux' }).primary).toBe('builtin');
  });

  it.each(['windows', 'macos', 'linux', null] as const)('third-party default stays primary on %s', (os) => {
    const result = menu({ os, providers: [RUSTDESK, SCREENCONNECT], defaultProviderId: 'rustdesk' });
    expect(result.primary).toBe('provider');
    expect(result.items.map((item) => item.kind)).toEqual(['provider', 'builtin', 'browser']);
  });

  it('Linux, no default tool, flag on → primary browser', () => {
    expect(menu({ os: 'linux' }).primary).toBe('browser');
    expect(menu({ os: 'linux', providers: [RUSTDESK] }).primary).toBe('browser');
  });

  it('Linux: an unanswered media check counts as not unsupported', () => {
    const result = menu({ os: 'linux', browser: { flag: true, preflight: 'pending' } });
    expect(result.primary).toBe('browser');
    expect(result.items.at(-1)).toMatchObject({ kind: 'browser', disabled: false, unsupported: false });
  });

  it('Linux: a default tool that is not known, or not in the list, keeps the route that asks the server', () => {
    expect(menu({ os: 'linux', defaultProviderId: undefined }).primary).toBe('builtin');
    expect(menu({ os: 'linux', defaultProviderId: 'gone' }).primary).toBe('builtin');
  });

  it.each(['windows', 'macos', null] as const)('%s → primary builtin, browser in menu', (os) => {
    expect(menu({ os }).primary).toBe('builtin');
    expect(kinds({ os })).toContain('browser');
  });

  it('preflight unsupported → browser item disabled with reason, Linux primary falls back to builtin', () => {
    const result = menu({ os: 'linux', browser: { flag: true, preflight: 'unsupported' } });
    expect(result.primary).toBe('builtin');
    expect(result.items.at(-1)).toMatchObject({ kind: 'browser', disabled: true, unsupported: true });
  });

  it('needsVnc keeps the VNC route and offers no browser, which has no VNC', () => {
    expect(menu({ os: 'linux', needsVnc: true })).toEqual({ primary: 'vnc', items: [], sessionOptions: [] });
    expect(kinds({ needsVnc: true, providers: [RUSTDESK] })).toEqual(['rustdesk', 'builtin']);
  });

  it('a disabled button has no menu', () => {
    expect(kinds({ disabled: true, providers: [RUSTDESK] })).toEqual([]);
  });

  it('a connect in flight disables every item, without calling the browser unsupported', () => {
    const { items } = menu({ inFlight: true, providers: [RUSTDESK] });
    expect(items.map((item) => item.disabled)).toEqual([true, true, true]);
    expect(items.at(-1)).toMatchObject({ unsupported: false });
  });

  it('separates the built-in viewer from the tools above it only when there are some', () => {
    const builtin = (input: Partial<ConnectMenuInput>) => menu(input).items.find((item) => item.kind === 'builtin');
    expect(builtin({})).toMatchObject({ separatorBefore: false });
    expect(builtin({ providers: [RUSTDESK], defaultProviderId: 'rustdesk' })).toMatchObject({ separatorBefore: false });
    expect(builtin({ providers: [RUSTDESK] })).toMatchObject({ separatorBefore: true });
  });

  it('sessionOptions is empty', () => {
    expect(menu().sessionOptions).toEqual([]);
  });
});

describe('compactItems', () => {
  const compact = (input?: Partial<ConnectMenuInput>) => compactItems(menu(input)).map((item) => item.kind);

  it('adds the browser beside the built-in viewer, and the built-in viewer beside the browser', () => {
    expect(compact()).toEqual(['browser']);
    expect(compact({ os: 'linux' })).toEqual(['builtin']);
    expect(compact({ os: 'linux', browser: { flag: true, preflight: 'unsupported' } })).toEqual(['browser']);
  });

  it('lists no third-party tool, and nothing with the flag off', () => {
    expect(compact({ providers: [RUSTDESK] })).toEqual(['browser']);
    expect(compact({ browser: OFF })).toEqual([]);
    expect(compact({ browser: OFF, providers: [RUSTDESK] })).toEqual([]);
  });
});
