import { beforeEach, describe, expect, it, vi } from 'vitest';

const run = vi.hoisted(() => vi.fn());
vi.mock('./mediaPreflight', () => ({ runMediaPreflight: run }));

// The answer is kept for the page load, so each case loads the module afresh.
const load = async () => {
  vi.resetModules();
  return import('./sharedPreflight');
};

beforeEach(() => run.mockReset());

describe('sharedPreflight', () => {
  it('runs nothing until asked, then once for everyone', async () => {
    run.mockResolvedValue({ ok: true, engine: 'chromium' });
    const { startSharedPreflight, useSharedPreflight } = await load();
    expect(run).not.toHaveBeenCalled();
    expect(useSharedPreflight.getState().state).toBe('pending');

    startSharedPreflight();
    startSharedPreflight();
    await vi.waitFor(() => expect(useSharedPreflight.getState().state).toBe('ok'));
    startSharedPreflight();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each(['no-h264', 'no-webrtc'] as const)('%s is unsupported', async (reason) => {
    run.mockResolvedValue({ ok: false, reason });
    const { startSharedPreflight, useSharedPreflight } = await load();
    startSharedPreflight();
    await vi.waitFor(() => expect(useSharedPreflight.getState().state).toBe('unsupported'));
  });
});
