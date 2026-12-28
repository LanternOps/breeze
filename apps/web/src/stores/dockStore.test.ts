import { afterEach, describe, expect, it, vi } from 'vitest';
import { claimDock, registerDockTool, releaseDock, useDockStore } from './dockStore';

describe('dock registry', () => {
  afterEach(() => {
    useDockStore.setState({ active: null });
    vi.restoreAllMocks();
  });

  it('closes other tools synchronously before activating the claimant', ({ onTestFinished }) => {
    const close = vi.fn(() => useDockStore.getState().active);
    const keep = vi.fn();
    onTestFinished(registerDockTool('ai', { close }));
    onTestFinished(registerDockTool('help', { close: keep }));

    claimDock('help');

    expect(close).toHaveReturnedWith(null);
    expect(keep).not.toHaveBeenCalled();
    expect(useDockStore.getState().active).toBe('help');
  });

  it('ignores a release by a different tool', () => {
    claimDock('help');
    releaseDock('ai');
    expect(useDockStore.getState().active).toBe('help');
  });

  it('only unregisters the current handler object', ({ onTestFinished }) => {
    const close = vi.fn();
    const stale = registerDockTool('ai', { close });
    const unregister = registerDockTool('ai', { close });
    onTestFinished(unregister);
    stale();
    claimDock('help');
    expect(close).toHaveBeenCalledOnce();

    unregister();
    claimDock('help');
    expect(close).toHaveBeenCalledOnce();
  });

  it('continues closing tools and activates the claimant after a close fails', ({ onTestFinished }) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const close = vi.fn();
    onTestFinished(registerDockTool('ai', { close: () => { throw new Error('boom'); } }));
    onTestFinished(registerDockTool('help', { close }));

    claimDock('ticketReply');

    expect(log).toHaveBeenCalledWith('[dockStore] Failed to close ai:', expect.any(Error));
    expect(close).toHaveBeenCalledOnce();
    expect(useDockStore.getState().active).toBe('ticketReply');
  });
});
