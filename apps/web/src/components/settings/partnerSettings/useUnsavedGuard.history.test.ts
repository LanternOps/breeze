/**
 * Browser Back / Forward with unsaved edits asks once. The router stand-in does
 * what Astro's `onPopState` does with a step onto one of its own entries: it
 * raises `astro:before-preparation` and answers a cancelled one with a full
 * page load, for which the browser raises `beforeunload`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { useUnsavedGuard } from './useUnsavedGuard';

const HOOK = readFileSync(join(process.cwd(), 'public/same-page-history.js'), 'utf8');
type HookWindow = typeof window & { __breezeSamePageHistory?: unknown };

let confirm: MockInstance<typeof window.confirm>;
let left: string[];
let browserPrompts: number;
const router = (event: PopStateEvent) => {
  if (event.state === null) return;
  const nav = new Event('astro:before-preparation', { cancelable: true });
  document.dispatchEvent(nav);
  if (nav.defaultPrevented) {
    const unload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unload);
    if (unload.defaultPrevented) browserPrompts += 1;
  }
  left.push(location.pathname);
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

beforeEach(() => {
  delete (window as HookWindow).__breezeSamePageHistory;
  // eslint-disable-next-line no-new-func -- executes the shipped script from disk
  new Function(HOOK)();
  window.addEventListener('popstate', router);
  confirm = vi.spyOn(window, 'confirm');
  left = [];
  browserPrompts = 0;
  history.pushState({ index: 1 }, '', '/reports');
  history.pushState({ index: 2 }, '', '/devices');
  history.pushState({ index: 3 }, '', '/reports/r-1/edit');
  history.pushState({ index: 4 }, '', '/alerts');
  history.replaceState({ index: 4 }, '', '/alerts');
});
afterEach(() => {
  window.removeEventListener('popstate', router);
  delete (window as HookWindow).__breezeSamePageHistory;
});

async function openEditPage(dirty = true) {
  history.back();
  await settle();
  expect(location.pathname).toBe('/reports/r-1/edit');
  left = [];
  return renderHook(({ isDirty }) => useUnsavedGuard(isDirty, 'Leave?'), { initialProps: { isDirty: dirty } });
}

describe('useUnsavedGuard and the browser history', () => {
  it.each([
    ['Back', () => history.back()], ['two steps back', () => history.go(-2)], ['Forward', () => history.forward()],
  ])('%s, answered with Stay, asks once and stays on the page', async (_name, step) => {
    const { unmount } = await openEditPage();
    confirm.mockReturnValue(false);
    step();
    await settle();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(browserPrompts).toBe(0);
    expect(left).toEqual([]);
    expect(location.pathname).toBe('/reports/r-1/edit');
    expect(history.state).toEqual({ index: 3 });

    // The next attempt asks again, once.
    step();
    await settle();
    expect(confirm).toHaveBeenCalledTimes(2);
    unmount();
  });

  it('Back, answered with Leave, asks once and leaves', async () => {
    const { unmount } = await openEditPage();
    confirm.mockReturnValue(true);
    history.back();
    await settle();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(browserPrompts).toBe(0);
    expect(left).toEqual(['/devices']);
    unmount();
  });

  it('does not ask without edits, nor for a step within the page', async () => {
    const { rerender, unmount } = await openEditPage(false);
    history.pushState({ index: 4 }, '', '/reports/r-1/edit#schedule');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    rerender({ isDirty: true });
    // The router leaves a step to a fragment of the same page alone.
    window.removeEventListener('popstate', router);
    history.back();
    await settle();
    expect(confirm).not.toHaveBeenCalled();
    expect(location.hash).toBe('');

    window.addEventListener('popstate', router);
    rerender({ isDirty: false });
    history.back();
    await settle();
    expect(confirm).not.toHaveBeenCalled();
    expect(left).toEqual(['/devices']);
    unmount();
  });

  it('asks nobody after the page is gone', async () => {
    const { unmount } = await openEditPage();
    unmount();
    history.back();
    await settle();
    expect(confirm).not.toHaveBeenCalled();
    expect(left).toEqual(['/devices']);
  });
});
