import { describe, expect, it } from 'vitest';
import { buildBrowserDesktopUrl, parseBrowserDesktopFragment } from './remoteDesktopUrls';

describe('buildBrowserDesktopUrl', () => {
  it('names the device, and the Windows session in the fragment only', () => {
    expect(buildBrowserDesktopUrl('d1')).toBe('/remote/desktop/d1');
    expect(buildBrowserDesktopUrl('d1', { targetSessionId: 3 })).toBe('/remote/desktop/d1#ws=3');
    expect(buildBrowserDesktopUrl('d1', { targetSessionId: 0 })).toBe('/remote/desktop/d1#ws=0');
    expect(buildBrowserDesktopUrl('a/b?c#d')).toBe('/remote/desktop/a%2Fb%3Fc%23d');
  });

  it('reads back what it wrote', () => {
    const { hash } = new URL(buildBrowserDesktopUrl('d1', { targetSessionId: 12 }), 'https://breeze.example.test');
    expect(parseBrowserDesktopFragment(hash)).toEqual({ targetSessionId: 12 });
  });
});

describe('parseBrowserDesktopFragment', () => {
  it('ignores unknown keys', () => {
    expect(parseBrowserDesktopFragment('#code=secret&ws=2&later=1')).toEqual({ targetSessionId: 2 });
    expect(parseBrowserDesktopFragment('#code=secret')).toEqual({});
  });

  it.each(['', '#', '#ws=', '#ws=abc', '#ws=1.5', '#ws=-1', '#ws=1e3', '#ws=0x10', '#ws= 1', '#ws=99999999999999999999'])(
    'ignores %j, which is no session number', (hash) => {
      expect(parseBrowserDesktopFragment(hash)).toEqual({});
    });
});
