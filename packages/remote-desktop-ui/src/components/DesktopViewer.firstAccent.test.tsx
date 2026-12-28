import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connected, deepLink, fakeHost, renderViewer, stubWebRTC } from '../__tests__/viewerHarness';

const mocks = vi.hoisted(() => ({ exchangeDesktop: vi.fn(), connectWebRTC: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  exchangeDesktopConnectCode: mocks.exchangeDesktop,
  endDesktopSession: vi.fn(async () => 'ended'),
}));
vi.mock('../transports/webrtc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../transports/webrtc')>()),
  connectWebRTC: mocks.connectWebRTC,
}));

import DesktopViewer from './DesktopViewer';

beforeEach(() => {
  mocks.exchangeDesktop.mockResolvedValue({ accessToken: 'tok', hostname: 'PC-1', osType: 'windows' });
  vi.stubGlobal('RTCPeerConnection', class {});
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/**
 * Pins what the viewer itself does with the first accent of a session (#15054):
 * the hidden input has the focus and the accent is captured from the first key.
 */
describe('the first dead key of a session (#15054)', () => {
  it.each([['before', true], ['after', false]])('is typed when the capabilities arrive %s the connection', async (_when, capsFirst) => {
    const peers = stubWebRTC(mocks.connectWebRTC);
    const native = { kind: 'tauri', transports: { websocketFallback: true, vncSwitch: true } } as const;
    await renderViewer(DesktopViewer, { connection: deepLink(), host: fakeHost(native).host });
    const capabilities = () => act(async () => {
      peers[0].control.receive({ type: 'input_capabilities', typeText: true, keyCodes: true });
    });
    if (capsFirst) await capabilities();
    await connected(peers[0]);
    if (!capsFirst) await capabilities();

    const input = screen.getByTestId('ime-capture');
    expect(document.activeElement).toBe(input);
    peers[0].input.sent.length = 0;
    // Chromium: the dead key, then the letter, whose text is the accented one.
    expect(fireEvent.keyDown(input, { key: 'Dead', code: 'Quote', keyCode: 222 })).toBe(true);
    fireEvent.keyUp(input, { key: 'Dead', code: 'Quote', keyCode: 222 });
    expect(fireEvent.keyDown(input, { key: 'e', code: 'KeyE', keyCode: 69 })).toBe(true);
    input.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data: 'é', cancelable: true, bubbles: true }));
    fireEvent.keyUp(input, { key: 'e', code: 'KeyE', keyCode: 69 });
    expect(peers[0].control.sent.slice(-1)).toEqual([{ type: 'type_text', text: 'é' }]);
    expect(peers[0].input.sent).toEqual([]);
  });
});
