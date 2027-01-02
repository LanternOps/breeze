import { afterEach, describe, expect, it, vi } from 'vitest';
import { en } from './en';
import {
  ENGLISH, formatViewerString, viewerStrings, type ViewerStringOverrides, type ViewerStrings,
} from './types';
import { TunnelRequestError, createVncTunnel } from '../tunnel';
import { AgentSessionError, RelayRequiredError, SessionEndedError } from '../webrtc';
import { errorText, ViewerTextError } from './viewerText';

describe('formatViewerString', () => {
  it('fills in every placeholder', () => {
    expect(formatViewerString(ENGLISH.pasting, { current: 3, total: 40 })).toBe('Pasting 3/40');
  });

  it('fills in a placeholder that a translation uses twice', () => {
    const { fps } = viewerStrings({ fps: '{fps} ({fps})' });
    expect(formatViewerString(fps, { fps: 0 })).toBe('0 (0)');
  });

  it('takes a value as it is', () => {
    const values = { transport: 'VNC', reason: '{transport} $& $1' };
    expect(formatViewerString(ENGLISH.switchRefused, values)).toBe('Could not switch to VNC: {transport} $& $1');
  });

  it('leaves a placeholder that nobody knows, also one with the name of an object method', () => {
    const { fps } = viewerStrings({ fps: '{fps} {frames} {toString}' });
    expect(formatViewerString(fps, { fps: 5 })).toBe('5 {frames} {toString}');
  });
});

// The exact words of a changed user, and of two texts that "every text of the
// remote session" cannot reach; see NEVER_SEEN there.
it('says a change of the user that failed, and the texts that no recorded state shows', () => {
  expect(formatViewerString(ENGLISH.switchRestored, { name: 'max' })).toBe('Failed to switch to max. Restored previous session.');
  expect(formatViewerString(ENGLISH.switchNotRestored, { name: 'max' }))
    .toBe('Failed to switch to max and could not restore previous session');
  expect(ENGLISH.physicalKeysNotConnected).toBe('Not connected');
  expect(ENGLISH.physicalKeysNotOnVnc).toBe('Keyboard mode does not apply to VNC sessions: VNC sends keys its own way.');
});

describe('viewerStrings', () => {
  it('puts the texts of the host over the English ones, and an undefined one does not count', () => {
    expect(viewerStrings({ close: 'Schließen', retry: undefined })).toEqual({ ...en, close: 'Schließen' });
  });

  it('keeps a text that the host left empty on purpose', () => {
    expect(viewerStrings({ close: '' }).close).toBe('');
  });
});

describe('errorText', () => {
  const german = viewerStrings({ switchNoAnswer: 'Keine Antwort.' });

  it('takes the text from the catalog in use, and logs English', () => {
    const err = new ViewerTextError((s) => s.switchNoAnswer);
    expect(errorText(err, german)).toBe('Keine Antwort.');
    expect(err.message).toBe('The server did not answer in time.');
  });

  it('shows what the API or the agent said as it is', () => {
    expect(errorText(new ViewerTextError('E_API 1'), german)).toBe('E_API 1');
    expect(errorText(new Error('E_API 2'), german)).toBe('E_API 2');
    expect(errorText('E_API 3', german)).toBe('E_API 3');
  });

  it('takes a reply of the API whose text is no string, like every other error does', () => {
    const err = new ViewerTextError({ code: 'E_API 4' } as unknown as string);
    expect(errorText(err, german)).toBe('[object Object]');
    expect(err.message).toBe('[object Object]');
  });
});

describe('a server that gives no reason', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each([
    ['SessionEndedError', SessionEndedError, 'sessionEnded'],
    ['AgentSessionError', AgentSessionError, 'agentStartFailed'],
    ['RelayRequiredError', RelayRequiredError, 'relayRequired'],
  ] as const)('%s takes the text of the catalog for an empty or blank one, and any other as it is', (_name, Failure, key) => {
    const other = viewerStrings({ [key]: 'Anders.' });
    for (const blank of ['', ' \n ']) {
      expect(errorText(new Failure(blank), other)).toBe('Anders.');
      expect(new Failure(blank).message).toBe(en[key]);
    }
    expect(errorText(new Failure('E_API 1'), other)).toBe('E_API 1');
    expect(errorText(new Failure((s) => s.close), other)).toBe('Close');
  });

  it.each(['', '  '])('nor does a refused tunnel: "%s"', async (error) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error }), { status: 502 })));
    const err = await createVncTunnel('d1', { apiUrl: 'https://api.example.test', accessToken: 't' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TunnelRequestError);
    expect(errorText(err, ENGLISH)).toBe('Tunnel create failed (502)');
  });
});

// Checked by the typecheck: an unused @ts-expect-error is an error.
describe('types', () => {
  it('refuse a key or a value that is missing or unknown', () => {
    const { closee, ...rest } = { ...ENGLISH, closee: '' };
    const { close: _close, ...withoutClose } = rest;
    // @ts-expect-error a key is missing
    const incomplete: ViewerStrings = withoutClose;
    // @ts-expect-error an unknown key
    const unknown: ViewerStringOverrides = { closee };
    // @ts-expect-error an unknown key
    void ENGLISH.closee;
    // @ts-expect-error a text with a placeholder is not shown as it is
    const shown: string = ENGLISH.fps;
    // @ts-expect-error the value of a placeholder is missing
    formatViewerString(ENGLISH.pasting, { current: 1 });
    // @ts-expect-error an unknown placeholder
    formatViewerString(ENGLISH.fps, { fps: 1, frames: 1 });
    // @ts-expect-error a text without a placeholder has nothing to fill in
    expect(() => formatViewerString(ENGLISH.close, {})).not.toThrow();
    expect([incomplete, unknown, shown]).toHaveLength(3);
  });
});
