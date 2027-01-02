import { describe, it, expect, vi, afterEach } from 'vitest';
import { detectOS, getViewerDownloadInfo, getAllViewerDownloads, isPhoneOrTablet } from './viewerDownload';

describe('getViewerDownloadInfo', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('returns macOS info for Mac platform', () => {
    vi.stubGlobal('navigator', { userAgentData: { platform: 'macOS' }, platform: '', userAgent: '' });
    const info = getViewerDownloadInfo();
    expect(info).not.toBeNull();
    expect(info!.os).toBe('macos');
    expect(info!.label).toBe('macOS');
    expect(info!.filename).toBe('breeze-viewer-macos.dmg');
    expect(info!.url).toContain('/api/v1/viewers/download/macos');
  });

  it('returns Windows info for Windows platform', () => {
    vi.stubGlobal('navigator', { userAgentData: { platform: 'Windows' }, platform: '', userAgent: '' });
    const info = getViewerDownloadInfo();
    expect(info).not.toBeNull();
    expect(info!.os).toBe('windows');
    expect(info!.label).toBe('Windows');
    expect(info!.filename).toBe('breeze-viewer-windows.msi');
    expect(info!.url).toContain('/api/v1/viewers/download/windows');
  });

  it('returns Linux info for Linux platform', () => {
    vi.stubGlobal('navigator', { userAgentData: undefined, platform: 'Linux x86_64', userAgent: '' });
    const info = getViewerDownloadInfo();
    expect(info).not.toBeNull();
    expect(info!.os).toBe('linux');
    expect(info!.label).toBe('Linux');
    expect(info!.filename).toBe('breeze-viewer-linux.AppImage');
    expect(info!.url).toContain('/api/v1/viewers/download/linux');
  });

  it('falls back to navigator.platform when userAgentData unavailable', () => {
    vi.stubGlobal('navigator', { userAgentData: undefined, platform: 'MacIntel', userAgent: '' });
    const info = getViewerDownloadInfo();
    expect(info).not.toBeNull();
    expect(info!.os).toBe('macos');
  });

  it('falls through userAgentData to navigator.platform when platform is unrecognized', () => {
    vi.stubGlobal('navigator', { userAgentData: { platform: 'ChromeOS' }, platform: 'Win32', userAgent: '' });
    const info = getViewerDownloadInfo();
    expect(info).not.toBeNull();
    expect(info!.os).toBe('windows');
  });

  it('falls back to navigator.userAgent as last resort', () => {
    vi.stubGlobal('navigator', { userAgentData: undefined, platform: '', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' });
    const info = getViewerDownloadInfo();
    expect(info).not.toBeNull();
    expect(info!.os).toBe('windows');
  });

  it('returns null for unknown OS', () => {
    vi.stubGlobal('navigator', { userAgentData: undefined, platform: 'UnknownOS', userAgent: 'SomeBot/1.0' });
    const info = getViewerDownloadInfo();
    expect(info).toBeNull();
  });

  it('returns null gracefully when navigator throws', () => {
    vi.stubGlobal('navigator', { get userAgentData() { throw new Error('blocked'); }, platform: '', userAgent: '' });
    const info = getViewerDownloadInfo();
    expect(info).toBeNull();
  });
});

describe('a phone or a tablet, which the viewer does not run on', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const SAFARI = 'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4';
  const MAC_UA = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${SAFARI} Safari/605.1.15`;
  const LINUX_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

  it.each([
    ['iPhone', { platform: 'iPhone', maxTouchPoints: 5, userAgent: `Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) ${SAFARI} Mobile/15E148` }],
    ['iPad', { platform: 'iPad', maxTouchPoints: 5, userAgent: `Mozilla/5.0 (iPad; CPU OS 12_2 like Mac OS X) ${SAFARI} Mobile/15E148` }],
    ['iPad that calls itself a Mac', { platform: 'MacIntel', maxTouchPoints: 5, userAgent: MAC_UA }],
    ['Android phone in Chrome', { userAgentData: { platform: 'Android', mobile: true }, platform: 'Linux armv81', maxTouchPoints: 5, userAgent: 'Mozilla/5.0 (Linux; Android 10; K) Chrome/125.0.0.0 Mobile Safari/537.36' }],
    ['Android tablet in Chrome', { userAgentData: { platform: 'Android', mobile: false }, platform: 'Linux armv81', maxTouchPoints: 5, userAgent: LINUX_UA }],
    ['Android phone in Firefox', { platform: 'Linux armv81', maxTouchPoints: 5, userAgent: 'Mozilla/5.0 (Android 14; Mobile; rv:126.0) Gecko/126.0 Firefox/126.0' }],
  ])('%s: no system, no single download', (_name, nav) => {
    vi.stubGlobal('navigator', nav);
    expect(isPhoneOrTablet()).toBe(true);
    expect(detectOS()).toBeNull();
    expect(getViewerDownloadInfo()).toBeNull();
  });

  it.each([
    ['macos', { platform: 'MacIntel', maxTouchPoints: 0, userAgent: MAC_UA }],
    ['windows', { userAgentData: { platform: 'Windows', mobile: false }, platform: 'Win32', maxTouchPoints: 10, userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }],
    ['linux', { userAgentData: { platform: 'Linux', mobile: false }, platform: 'Linux x86_64', maxTouchPoints: 10, userAgent: LINUX_UA }],
  ])('a computer keeps its download, also with a touch screen (%s)', (os, nav) => {
    vi.stubGlobal('navigator', nav);
    expect(isPhoneOrTablet()).toBe(false);
    expect(detectOS()).toBe(os);
  });
});

describe('getAllViewerDownloads', () => {
  it('returns entries for all three platforms', () => {
    const all = getAllViewerDownloads();
    expect(all).toHaveLength(3);
    const osValues = all.map(d => d.os);
    expect(osValues).toContain('macos');
    expect(osValues).toContain('windows');
    expect(osValues).toContain('linux');
  });

  it('each entry has correct structure and API download URL', () => {
    const all = getAllViewerDownloads();
    for (const entry of all) {
      expect(entry.os).toBeTruthy();
      expect(entry.label).toBeTruthy();
      expect(entry.filename).toBeTruthy();
      expect(entry.url).toMatch(/\/api\/v1\/viewers\/download\/(macos|windows|linux)$/);
    }
  });
});
