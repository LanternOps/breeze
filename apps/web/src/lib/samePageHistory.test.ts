import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { claimHashChange, claimSamePageHistory } from './samePageHistory';

// The hook is the shipped public script (loaded by every ClientRouter layout);
// execute the real file, mirroring monacoThemePersist.test.ts.
const SCRIPT_SOURCE = readFileSync(join(process.cwd(), 'public/same-page-history.js'), 'utf8');
type HookWindow = typeof window & { __breezeSamePageHistory?: unknown };

function installHook(): void {
  // Our own committed file read from disk: executes the shipped script under test.
  // eslint-disable-next-line no-new-func -- executes the trusted file under test
  new Function(SCRIPT_SOURCE)();
}

const popstate = (state: unknown = { index: 1 }) => window.dispatchEvent(new PopStateEvent('popstate', { state }));

describe('same-page history claims', () => {
  const cleanups: Array<() => void> = [];
  let router: Mock<(event: Event) => void>;

  beforeEach(() => {
    delete (window as HookWindow).__breezeSamePageHistory;
    router = vi.fn<(event: Event) => void>();
  });
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
    delete (window as HookWindow).__breezeSamePageHistory;
  });

  // Chromium runs window listeners in registration order, capture or not: the
  // hook (a classic script) is registered before the router module, which is
  // registered before any island. Here the "router" is even a capture
  // listener added after the hook, the strongest competitor jsdom allows.
  function installRouter() {
    window.addEventListener('popstate', router, true);
    cleanups.push(() => window.removeEventListener('popstate', router, true));
  }

  it('a claim that handles the step keeps the router (and every later listener) from seeing it', () => {
    installHook();
    installRouter();
    const claim = vi.fn(() => true);
    cleanups.push(claimSamePageHistory(claim));

    popstate();
    expect(claim).toHaveBeenCalledTimes(1);
    expect(router).not.toHaveBeenCalled();
  });

  it('a claim that declines leaves the step to the router', () => {
    installHook();
    installRouter();
    const claim = vi.fn(() => false);
    cleanups.push(claimSamePageHistory(claim));

    popstate();
    expect(claim).toHaveBeenCalledTimes(1);
    expect(router).toHaveBeenCalledTimes(1);
  });

  it('a claim made first runs before the older ones, which do not see a step it handled', () => {
    installHook();
    installRouter();
    const older = vi.fn(() => true);
    cleanups.push(claimSamePageHistory(older));
    const first = vi.fn(() => true);
    cleanups.push(claimSamePageHistory(first, { first: true }));

    popstate();
    expect(first).toHaveBeenCalledTimes(1);
    expect(older).not.toHaveBeenCalled();
    first.mockReturnValue(false);
    popstate();
    expect(older).toHaveBeenCalledTimes(1);
  });

  it('an unregistered claim is no longer asked', () => {
    installHook();
    installRouter();
    const claim = vi.fn(() => true);
    claimSamePageHistory(claim)();

    popstate();
    expect(claim).not.toHaveBeenCalled();
    expect(router).toHaveBeenCalledTimes(1);
  });

  it('a claim that throws is logged and does not stop the next claim or the router', () => {
    installHook();
    installRouter();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const next = vi.fn(() => false);
    cleanups.push(claimSamePageHistory(() => { throw new Error('boom'); }));
    cleanups.push(claimSamePageHistory(next));

    popstate();
    expect(error).toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
    expect(router).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });

  it('installs once, however often the script runs (a swap re-runs new head scripts)', () => {
    installHook();
    installHook();
    const claim = vi.fn(() => true);
    cleanups.push(claimSamePageHistory(claim));
    popstate();
    expect(claim).toHaveBeenCalledTimes(1);
  });

  it('without the hook (a layout that lacks it) the claim still runs, as an ordinary listener', () => {
    const claim = vi.fn(() => true);
    cleanups.push(claimSamePageHistory(claim));
    popstate();
    expect(claim).toHaveBeenCalledTimes(1);
  });
});

describe('hash change claims', () => {
  const cleanups: Array<() => void> = [];
  const hashchange = () => window.dispatchEvent(new HashChangeEvent('hashchange'));

  beforeEach(() => {
    delete (window as HookWindow).__breezeSamePageHistory;
  });
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
    delete (window as HookWindow).__breezeSamePageHistory;
  });

  // As above: a capture listener that was added before the claim stands for any listener in Chromium.
  function installPage() {
    const page = vi.fn();
    window.addEventListener('hashchange', page, true);
    cleanups.push(() => window.removeEventListener('hashchange', page, true));
    return page;
  }

  it('a claim that handles the change keeps it from a page that listened first', () => {
    installHook();
    const page = installPage();
    const claim = vi.fn(() => true);
    cleanups.push(claimHashChange(claim));

    hashchange();
    expect(claim).toHaveBeenCalledTimes(1);
    expect(page).not.toHaveBeenCalled();
    claim.mockReturnValue(false);
    hashchange();
    expect(page).toHaveBeenCalledTimes(1);
  });

  it('an unregistered claim is no longer asked, and a claim for Back never hears of it', () => {
    installHook();
    const page = installPage();
    const claim = vi.fn(() => true);
    const back = vi.fn(() => true);
    claimHashChange(claim)();
    cleanups.push(claimSamePageHistory(back));

    hashchange();
    expect(claim).not.toHaveBeenCalled();
    expect(back).not.toHaveBeenCalled();
    expect(page).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['without the hook', () => {}],
    ['with the hook of an older version', () => { (window as HookWindow).__breezeSamePageHistory = { claim: () => () => {} }; }],
  ])('%s the claim still runs, before the listeners that do not capture', (_name, prepare) => {
    prepare();
    const page = vi.fn();
    window.addEventListener('hashchange', page);
    cleanups.push(() => window.removeEventListener('hashchange', page));
    const claim = vi.fn(() => true);
    cleanups.push(claimHashChange(claim));

    hashchange();
    expect(claim).toHaveBeenCalledTimes(1);
    expect(page).not.toHaveBeenCalled();
  });
});
