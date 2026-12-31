import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connected, deepLink, fakeHost, renderViewer, stubWebRTC, type Log } from '../__tests__/viewerHarness';

const mocks = vi.hoisted(() => {
  // Read once, when the component's module loads.
  Object.defineProperty(navigator, 'userAgent', {
    value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)', configurable: true,
  });
  return { exchangeDesktop: vi.fn(), connectWebRTC: vi.fn() };
});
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

const NATIVE = { kind: 'tauri', transports: { websocketFallback: true, vncSwitch: true } } as const;

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('RTCPeerConnection', class {});
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 1; });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function session(
  { osType = 'windows', mode = 'text', typeText = true }: { osType?: string | null; mode?: string; typeText?: boolean } = {},
  Viewer = DesktopViewer,
) {
  mocks.exchangeDesktop.mockResolvedValue({ accessToken: 'tok', hostname: 'PC-1', osType });
  const log: Log = [];
  const peers = stubWebRTC(mocks.connectWebRTC, log);
  const prefs = { get: vi.fn(async () => ({ keyboardMode: mode })), set: vi.fn(async () => {}) };
  const view = await renderViewer(Viewer, { connection: deepLink(), host: fakeHost({ ...NATIVE, prefs }).host });
  await connected(peers[0]);
  await act(async () => {
    peers[0].control.receive({ type: 'input_capabilities', typeText, keyCodes: true, releasesHeldInput: true });
  });
  const { control, input } = peers[0];
  control.sent.length = 0;
  input.sent.length = 0;
  /** Everything the device got, in order: keys, mouse and text. */
  const got = () => {
    const [c, i] = [[...control.sent], [...input.sent]];
    return log.filter((l) => /key_|mouse_|type_text/.test(l)).map((l) => {
      const m = (l.startsWith('control:') ? c : i).shift()!;
      return [m.type, m.key ?? m.text ?? m.button, ...((m.modifiers as string[] | undefined) ?? [])].filter((x) => x !== undefined).join(' ');
    });
  };
  const target = () => (screen.queryByTestId('ime-capture') ?? view.video()) as HTMLElement;
  return { view, got, target };
}

const ALT = { altKey: true };
const down = (el: Element, key: string, code: string, init: object = {}) => fireEvent.keyDown(el, { key, code, ...init });
const up = (el: Element, key: string, code: string, init: object = {}) => fireEvent.keyUp(el, { key, code, ...init });
const optionDown = (el: Element, init: object = {}) => down(el, 'Alt', 'AltLeft', { ...ALT, ...init });
const optionUp = (el: Element, init: object = {}) => up(el, 'Alt', 'AltLeft', init);
const insert = (el: Element, data: string) =>
  el.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data, cancelable: true, bubbles: true }));

/** Option+E, then E, as a dead key that opens a composition. */
function typeAcute(el: Element, { keydownFirst = true, optionUpLast = false } = {}) {
  optionDown(el);
  if (keydownFirst) down(el, 'Dead', 'KeyE', ALT);
  fireEvent.compositionStart(el);
  if (!keydownFirst) down(el, 'Dead', 'KeyE', { ...ALT, keyCode: 229, isComposing: true });
  up(el, 'Dead', 'KeyE', ALT);
  if (!optionUpLast) optionUp(el);
  down(el, 'e', 'KeyE', { keyCode: 229, isComposing: true });
  fireEvent.compositionEnd(el, { data: 'é' });
  up(el, 'e', 'KeyE');
  if (optionUpLast) optionUp(el);
}

describe('Option on a Mac viewer, "Type what I see" (#15055)', () => {
  it.each([
    ['the key-down before the composition', {}],
    ['the composition before the key-down', { keydownFirst: false }],
    ['Option released last', { optionUpLast: true }],
  ])('Option+E, then E sends the accented letter and no Alt: %s', async (_what, order) => {
    const { got, target } = await session();
    typeAcute(target(), order);
    down(target(), 'a', 'KeyA');
    expect(got()).toEqual(['type_text é', 'key_down a']);
  });

  it('a dead key without a composition sends no Alt either', async () => {
    const { got, target } = await session();
    optionDown(target());
    down(target(), 'Dead', 'KeyE', ALT);
    optionUp(target());
    down(target(), 'e', 'KeyE');
    insert(target(), 'é');
    expect(got()).toEqual(['type_text é']);
  });

  it('a character typed with Option is text, also when it repeats and with Shift', async () => {
    const { got, target } = await session();
    optionDown(target());
    expect(down(target(), 'ß', 'KeyS', ALT)).toBe(true); // left to the browser
    insert(target(), 'ß');
    down(target(), 'ß', 'KeyS', { ...ALT, repeat: true });
    insert(target(), 'ß');
    up(target(), 'ß', 'KeyS', ALT);
    down(target(), 'Shift', 'ShiftLeft', { ...ALT, shiftKey: true });
    down(target(), '»', 'Backslash', { ...ALT, shiftKey: true });
    insert(target(), '»');
    up(target(), 'Shift', 'ShiftLeft', ALT);
    optionUp(target());
    expect(got()).toEqual(['type_text ß', 'type_text ß', 'key_down shift', 'type_text »', 'key_up shift']);
  });

  it('Shift let go just after Option went down does not press Alt before the accent', async () => {
    const { got, target } = await session();
    down(target(), 'Shift', 'ShiftLeft', { shiftKey: true });
    optionDown(target(), { shiftKey: true });
    up(target(), 'Shift', 'ShiftLeft', ALT);
    down(target(), 'Dead', 'KeyE', ALT);
    optionUp(target());
    expect(got()).toEqual(['key_down shift', 'key_up shift']);
  });

  it.each([
    ['F4', 'F4', 'f4'], ['Tab', 'Tab', 'tab'], ['ArrowLeft', 'ArrowLeft', 'left'],
    ['Enter', 'Enter', 'return'], ['\u00a0', 'Space', 'space'],
  ])('Alt shortcut with %s: as today, Alt first', async (key, code, name) => {
    const { got, target } = await session();
    optionDown(target());
    down(target(), key, code, ALT);
    up(target(), key, code, ALT);
    optionUp(target());
    expect(got()).toEqual(['key_down alt', `key_down ${name}`, `key_up ${name}`, 'key_up alt']);
  });

  it('Alt codes from the number pad: the digits go out under Alt, not as text', async () => {
    const { got, target } = await session();
    optionDown(target());
    for (const digit of ['0', '2', '3', '3']) {
      expect(down(target(), digit, `Numpad${digit}`, ALT)).toBe(false); // not left to the browser
      up(target(), digit, `Numpad${digit}`, ALT);
    }
    optionUp(target());
    expect(got()).toEqual([
      'key_down alt',
      ...['num0', 'num2', 'num3', 'num3'].flatMap((k) => [`key_down ${k}`, `key_up ${k}`]),
      'key_up alt',
    ]);
  });

  it('Alt+Tab, Tab under one Option: Alt goes down once and stays down', async () => {
    const { got, target } = await session();
    optionDown(target());
    for (let i = 0; i < 2; i++) {
      down(target(), 'Tab', 'Tab', ALT);
      up(target(), 'Tab', 'Tab', ALT);
    }
    optionUp(target());
    expect(got()).toEqual(['key_down alt', 'key_down tab', 'key_up tab', 'key_down tab', 'key_up tab', 'key_up alt']);
  });

  it('Alt+drag: Alt is down before the button', async () => {
    const { view, got, target } = await session();
    optionDown(target());
    fireEvent.mouseMove(view.video(), { clientX: 1, clientY: 1 });
    expect(got()).toEqual(['mouse_move']);
    fireEvent.mouseDown(view.video(), { button: 0 });
    fireEvent.mouseMove(view.video(), { clientX: 5, clientY: 5 });
    fireEvent.mouseUp(view.video(), { button: 0 });
    optionUp(target());
    expect(got()).toEqual([
      'mouse_move', 'key_down alt', 'mouse_down left', 'mouse_move', 'mouse_up left', 'key_up alt',
    ]);
  });

  it('Option pressed during a drag is Alt at once', async () => {
    const { view, got, target } = await session();
    fireEvent.mouseDown(view.video(), { button: 0 });
    optionDown(target());
    fireEvent.mouseMove(view.video(), { clientX: 5, clientY: 5 });
    fireEvent.mouseUp(view.video(), { button: 0 });
    optionUp(target());
    expect(got()).toEqual(['mouse_down left', 'key_down alt', 'mouse_move', 'mouse_up left', 'key_up alt']);
  });

  it('once Alt is down for a shortcut, a letter under the same Option joins it, as today', async () => {
    const { got, target } = await session();
    optionDown(target());
    down(target(), 'ArrowLeft', 'ArrowLeft', ALT);
    up(target(), 'ArrowLeft', 'ArrowLeft', ALT);
    down(target(), 'ß', 'KeyS', ALT);
    expect(got()).toEqual(['key_down alt', 'key_down left', 'key_up left', 'key_down s']);
  });

  it('Alt+wheel: Alt is down before the scroll', async () => {
    const { view, got, target } = await session();
    optionDown(target());
    fireEvent.wheel(view.video(), { deltaY: 200 });
    optionUp(target());
    expect(got()).toEqual(['key_down alt', 'mouse_scroll', 'key_up alt']);
  });

  it('Option pressed and released alone is still a press of Alt', async () => {
    const { got, target } = await session();
    optionDown(target());
    expect(got()).toEqual([]);
    optionUp(target());
    expect(got()).toEqual(['key_down alt', 'key_up alt']);
  });

  it('Option, then Shift, both released: the remote sees them together, as today', async () => {
    const { got, target } = await session();
    optionDown(target());
    down(target(), 'Shift', 'ShiftLeft', { ...ALT, shiftKey: true });
    up(target(), 'Shift', 'ShiftLeft', ALT);
    optionUp(target());
    expect(got()).toEqual(['key_down shift', 'key_down alt', 'key_up shift', 'key_up alt']);
  });

  it('with Cmd or Ctrl it is a shortcut: nothing is held back', async () => {
    const { got, target } = await session();
    const both = { ...ALT, ctrlKey: true };
    optionDown(target());
    down(target(), 'Control', 'ControlLeft', both);
    down(target(), 'å', 'KeyA', both);
    up(target(), 'Control', 'ControlLeft', ALT);
    optionUp(target());
    // Ctrl is sent as the remapped key, as today.
    expect(got()).toEqual(['key_down alt', 'key_down meta', 'key_press a meta alt', 'key_up meta', 'key_up alt']);
  });

  it('losing the focus forgets an Option that was never sent', async () => {
    const { got, target } = await session();
    optionDown(target());
    fireEvent.blur(window);
    optionUp(target());
    expect(got()).toEqual([]);
  });

  it('view-only sends nothing', async () => {
    const { got, target } = await session();
    await act(async () => { fireEvent.click(screen.getByTitle('More options')); });
    await act(async () => { fireEvent.click(screen.getByTestId('toggle-view-only')); });
    typeAcute(target());
    optionDown(target());
    down(target(), 'Tab', 'Tab', ALT);
    optionUp(target());
    expect(got()).toEqual([]);
  });
});

describe('Option where nothing changes (#15055)', () => {
  it.each([
    ['a Mac device', { osType: 'macos' }],
    // Its agent cannot type a character outside ASCII: the text would be lost, and the shortcut with it.
    ['a Linux device', { osType: 'linux' }],
    ['a device whose OS is unknown', { osType: null }],
    ['Physical keys', { mode: 'physical' }],
    ['an agent that cannot take text', { typeText: false }],
  ])('%s: Option goes down at once, and Option with a letter is a chord', async (_what, options) => {
    const { got, target } = await session(options);
    optionDown(target());
    expect(got()).toEqual(['key_down alt']);
    down(target(), 'ß', 'KeyS', ALT);
    up(target(), 'ß', 'KeyS', ALT);
    optionUp(target());
    expect(got().filter((g) => g.startsWith('type_text'))).toEqual([]);
    expect(got()[1]).toMatch(/^key_(down|press) s/);
    expect(got().slice(-1)).toEqual(['key_up alt']);
  });

  it('a viewer that is not a Mac: Alt+S is Alt+S', async () => {
    vi.stubGlobal('navigator', Object.create(navigator, {
      platform: { value: 'Win32' }, userAgent: { value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
    }));
    vi.resetModules();
    const { default: WindowsViewer } = await import('./DesktopViewer');
    const { got, target } = await session({}, WindowsViewer);
    expect(target().tagName).toBe('TEXTAREA'); // capture is on, as on the Mac
    optionDown(target());
    expect(got()).toEqual(['key_down alt']);
    down(target(), 's', 'KeyS', ALT);
    up(target(), 's', 'KeyS', ALT);
    optionUp(target());
    expect(got()).toEqual(['key_down alt', 'key_down s', 'key_up s', 'key_up alt']);
  });
});
