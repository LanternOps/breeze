// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const bridge = vi.hoisted(() => ({ invoke: vi.fn(), inTauri: true }));
vi.mock('../lib/helperFetch', () => ({
  getTauriInvoke: vi.fn(async () => (bridge.inTauri ? bridge.invoke : null)),
}));

import { captureAvailable, captureScreen } from './screenCapture';

beforeEach(() => {
  bridge.invoke.mockReset();
  bridge.inTauri = true;
});

describe('captureAvailable', () => {
  it('asks Rust, and is true only for a plain true', async () => {
    bridge.invoke.mockResolvedValueOnce(true);
    expect(await captureAvailable()).toBe(true);
    expect(bridge.invoke).toHaveBeenCalledWith('capture_available');
    for (const answer of [false, 'true', 1, null, undefined, {}]) {
      bridge.invoke.mockResolvedValueOnce(answer);
      expect(await captureAvailable()).toBe(false);
    }
  });

  it('is false when the probe fails or there is no Tauri', async () => {
    bridge.invoke.mockRejectedValueOnce(new Error('nope'));
    expect(await captureAvailable()).toBe(false);
    bridge.inTauri = false;
    expect(await captureAvailable()).toBe(false);
  });
});

describe('captureScreen', () => {
  it('turns the accepted image into a PNG file, with no arguments sent to Rust', async () => {
    bridge.invoke.mockResolvedValueOnce({ outcome: 'image', dataBase64: btoa('\x89PNGdata'), contentType: 'image/png' });
    const result = await captureScreen();
    expect(bridge.invoke).toHaveBeenCalledWith('capture_screen');
    expect(result.outcome).toBe('image');
    if (result.outcome !== 'image') return;
    expect(result.file).toBeInstanceOf(File);
    expect(result.file.type).toBe('image/png');
    expect(result.file.size).toBe(8);
  });

  it('passes the plain outcomes through', async () => {
    for (const outcome of ['cancelled', 'unavailable', 'failed', 'busy'] as const) {
      bridge.invoke.mockResolvedValueOnce({ outcome });
      expect(await captureScreen()).toEqual({ outcome });
    }
  });

  it('reads anything unexpected as failed', async () => {
    for (const answer of [
      null,
      'image',
      { outcome: 'image' },
      { outcome: 'image', dataBase64: 'AAAA', contentType: 'image/jpeg' },
      { outcome: 'image', dataBase64: '***not base64***', contentType: 'image/png' },
      { outcome: 'deleted' },
    ]) {
      bridge.invoke.mockResolvedValueOnce(answer);
      expect(await captureScreen()).toEqual({ outcome: 'failed' });
    }
    bridge.invoke.mockRejectedValueOnce(new Error('ipc'));
    expect(await captureScreen()).toEqual({ outcome: 'failed' });
  });

  it('is unavailable outside Tauri', async () => {
    bridge.inTauri = false;
    expect(await captureScreen()).toEqual({ outcome: 'unavailable' });
  });
});
