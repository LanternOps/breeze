import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createElement, useState } from 'react';
import { render, renderHook, waitFor } from '@testing-library/react';
import { useQueueKeyboard } from './useQueueKeyboard';
import { QUEUE_SHORTCUTS } from './queueShortcuts';
import { resetTypingCadence } from '@/lib/keyboard/bareKeyGuard';
import { useUiStore } from '@/stores/uiStore';
import { useAuthStore } from '@/stores/auth';

function press(key: string, target: EventTarget = window) {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
}

describe('useQueueKeyboard', () => {
  const handlers = {
    onMove: vi.fn(),
    onOpen: vi.fn(),
    onAssignMe: vi.fn(),
    onFocusReply: vi.fn(),
    onFocusInternal: vi.fn(),
    onResolve: vi.fn(),
    onToggleBulk: vi.fn(),
    onEscape: vi.fn()
  };

  beforeEach(() => {
    Object.values(handlers).forEach((h) => h.mockClear());
    vi.useFakeTimers();
    resetTypingCadence();
    useUiStore.setState({ dirtyFormCount: 0 });
  });
  afterEach(() => { document.body.innerHTML = ''; vi.useRealTimers(); });

  it('j/k move selection', () => {
    renderHook(() => useQueueKeyboard(handlers));
    press('j');
    expect(handlers.onMove).toHaveBeenCalledWith(1);
    press('k');
    expect(handlers.onMove).toHaveBeenCalledWith(-1);
  });

  it('maps a/r/n/e/Escape/Enter', () => {
    renderHook(() => useQueueKeyboard(handlers));
    const gap = () => vi.advanceTimersByTime(700);
    press('a'); expect(handlers.onAssignMe).toHaveBeenCalled(); gap();
    press('r'); expect(handlers.onFocusReply).toHaveBeenCalled(); gap();
    press('n'); expect(handlers.onFocusInternal).toHaveBeenCalled(); gap();
    press('e'); expect(handlers.onResolve).toHaveBeenCalled(); gap();
    press('Escape'); expect(handlers.onEscape).toHaveBeenCalled();
    press('Enter'); expect(handlers.onOpen).toHaveBeenCalled();
  });

  it('is suspended while an input is focused', () => {
    renderHook(() => useQueueKeyboard(handlers));
    const ta = document.createElement('textarea');
    document.body.appendChild(ta);
    ta.focus();
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    expect(handlers.onMove).not.toHaveBeenCalled();
  });

  it('ignores modified keys (Cmd+R etc.)', () => {
    renderHook(() => useQueueKeyboard(handlers));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', metaKey: true, bubbles: true }));
    expect(handlers.onFocusReply).not.toHaveBeenCalled();
  });

  it('a 50ms after another printable key does not assign; alone it does', () => {
    renderHook(() => useQueueKeyboard(handlers));
    press('x'); vi.advanceTimersByTime(50); press('a');
    expect(handlers.onAssignMe).not.toHaveBeenCalled();
    vi.advanceTimersByTime(700); press('a');
    expect(handlers.onAssignMe).toHaveBeenCalledTimes(1);
  });

  it('typing "need" does not resolve or open the composer', () => {
    renderHook(() => useQueueKeyboard(handlers));
    for (const k of ['n', 'e', 'e', 'd']) { press(k); vi.advanceTimersByTime(50); }
    expect(handlers.onFocusInternal).toHaveBeenCalledTimes(1); // the leading n is a lone key
    expect(handlers.onResolve).not.toHaveBeenCalled();
  });

  it('held j keeps moving the selection', () => {
    renderHook(() => useQueueKeyboard(handlers));
    press('j'); vi.advanceTimersByTime(50); press('j'); vi.advanceTimersByTime(50); press('j');
    expect(handlers.onMove).toHaveBeenCalledTimes(3);
  });

  it('is suspended while a role=textbox element is focused', () => {
    renderHook(() => useQueueKeyboard(handlers));
    const el = document.createElement('div');
    el.setAttribute('role', 'textbox');
    el.tabIndex = 0;
    document.body.appendChild(el);
    el.focus();
    press('a', el);
    expect(handlers.onAssignMe).not.toHaveBeenCalled();
  });

  it('x toggles the active ticket into the bulk selection', () => {
    renderHook(() => useQueueKeyboard(handlers));
    press('x');
    expect(handlers.onToggleBulk).toHaveBeenCalledTimes(1);
  });

  // The `?` cheat sheet is generated from QUEUE_SHORTCUTS; every key it
  // advertises must reach a handler, so the card can never list a dead key.
  it.each(QUEUE_SHORTCUTS.flatMap((s) => s.keys.map((key) => [s.action, key] as const)))(
    'the advertised %s key "%s" dispatches',
    (action, key) => {
      renderHook(() => useQueueKeyboard(handlers));
      press(key);
      // Escape is advertised as "back"; for every other key it must not be the one that fired.
      const fired = Object.entries(handlers).filter(([name, h]) => (action === 'back' || name !== 'onEscape') && h.mock.calls.length > 0);
      expect(fired).toHaveLength(1);
    }
  );

  // A widget that handled the key itself (a queue row's own Enter opening its
  // ticket) marks it handled; the page shortcut must not act on it a second time.
  it('stands aside when a widget already handled the key', () => {
    renderHook(() => useQueueKeyboard(handlers));
    const row = document.createElement('div');
    row.setAttribute('role', 'option');
    row.tabIndex = 0;
    row.addEventListener('keydown', (e) => e.preventDefault());
    document.body.appendChild(row);
    row.focus();
    row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(handlers.onOpen).not.toHaveBeenCalled();
  });

  // Enter is a button's (and link's) own activation key. The page-level
  // "open full page" binding used to swallow it everywhere (preventDefault on
  // keydown cancels the click), so no button on the tickets page could be
  // pressed with Enter.
  it('leaves Enter to a focused button, link or radio', () => {
    renderHook(() => useQueueKeyboard(handlers));
    for (const make of [
      () => document.createElement('button'),
      () => Object.assign(document.createElement('a'), { href: '/x' }),
      () => { const el = document.createElement('div'); el.setAttribute('role', 'radio'); el.tabIndex = 0; return el; },
    ]) {
      const el = make();
      document.body.appendChild(el);
      el.focus();
      const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      el.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(false);
    }
    expect(handlers.onOpen).not.toHaveBeenCalled();
  });

  it('still opens on Enter from a queue row', () => {
    renderHook(() => useQueueKeyboard(handlers));
    const row = document.createElement('div');
    row.setAttribute('role', 'option');
    row.tabIndex = 0;
    document.body.appendChild(row);
    row.focus();
    press('Enter', row);
    expect(handlers.onOpen).toHaveBeenCalledTimes(1);
  });

  // #14905: the setting is for letters, digits and signs (WCAG 2.1.4). The
  // list is one tab stop, so without the arrows its other rows are out of reach.
  it('with the character-key shortcuts off, arrows and Enter still work and letters do not', () => {
    const before = useAuthStore.getState().user;
    useAuthStore.setState({ user: { preferences: { characterKeyShortcuts: false } } as never });
    try {
      renderHook(() => useQueueKeyboard(handlers));
      press('ArrowDown');
      press('ArrowUp');
      expect(handlers.onMove.mock.calls).toEqual([[1], [-1]]);
      press('Enter');
      expect(handlers.onOpen).toHaveBeenCalledTimes(1);
      for (const key of ['j', 'k', 'o', 'a', 'r', 'n', 'e', 'x']) { press(key); vi.advanceTimersByTime(700); }
      for (const [name, h] of Object.entries(handlers)) {
        expect(h, name).toHaveBeenCalledTimes(name === 'onMove' ? 2 : name === 'onOpen' ? 1 : 0);
      }
      const ta = document.createElement('textarea');
      document.body.appendChild(ta);
      ta.focus();
      press('ArrowDown', ta);
      expect(handlers.onMove).toHaveBeenCalledTimes(2);
    } finally {
      useAuthStore.setState({ user: before });
    }
  });

  it('leaves arrow keys to a radio group or tab list that owns them', () => {
    renderHook(() => useQueueKeyboard(handlers));
    for (const role of ['radiogroup', 'tablist', 'menu']) {
      const group = document.createElement('div');
      group.setAttribute('role', role);
      const item = document.createElement('button');
      group.appendChild(item);
      document.body.appendChild(group);
      item.focus();
      press('ArrowDown', item);
      press('ArrowUp', item);
    }
    expect(handlers.onMove).not.toHaveBeenCalled();
  });

  it('is suspended while a dirty form is registered', () => {
    renderHook(() => useQueueKeyboard(handlers));
    useUiStore.setState({ dirtyFormCount: 1 });
    press('a');
    expect(handlers.onAssignMe).not.toHaveBeenCalled();
  });
});

// A key pressed once a render is in the DOM must act on that render. React can
// run passive effects in a later task than the commit, so a listener
// re-subscribed from useEffect can still hold the previous render's handlers
// when the key arrives.
describe('useQueueKeyboard handler freshness', () => {
  const g = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  let actEnvironment: boolean | undefined;
  beforeEach(() => {
    resetTypingCadence();
    useUiStore.setState({ dirtyFormCount: 0 });
    actEnvironment = g.IS_REACT_ACT_ENVIRONMENT;
  });
  afterEach(() => { g.IS_REACT_ACT_ENVIRONMENT = actEnvironment; });

  it('a key pressed as soon as a render is in the DOM uses that render\'s handlers', async () => {
    const seen: number[] = [];
    let bump: () => void = () => {};
    function Probe() {
      const [version, setVersion] = useState(1);
      bump = () => setVersion(2);
      useQueueKeyboard({
        onMove: () => { seen.push(version); },
        onOpen: () => {},
        onAssignMe: () => {},
        onFocusReply: () => {},
        onFocusInternal: () => {},
        onResolve: () => {},
        onEscape: () => {},
      });
      return createElement('div', { 'data-testid': 'probe', 'data-version': version });
    }
    const { getByTestId, unmount } = render(createElement(Probe));

    // Press j at the earliest moment version 2 is in the DOM: the tightest case
    // of a user, or findBy* plus a key press, reacting to the rows appearing.
    const observer = new MutationObserver(() => { observer.disconnect(); press('j'); });
    observer.observe(getByTestId('probe'), { attributes: true });
    // bump() is not wrapped in act(), so React schedules the update as it would
    // for a fetch response. Clearing the flag only silences the "not wrapped in
    // act" warning (restored in afterEach).
    g.IS_REACT_ACT_ENVIRONMENT = false;
    bump();
    await waitFor(() => expect(seen).toHaveLength(1));

    expect(seen).toEqual([2]);
    unmount();
  });

  it('subscribes once across re-renders and unsubscribes on unmount', () => {
    const add = vi.spyOn(window, 'addEventListener');
    const onMove = vi.fn();
    const make = () => ({
      onMove, onOpen: () => {}, onAssignMe: () => {}, onFocusReply: () => {},
      onFocusInternal: () => {}, onResolve: () => {}, onEscape: () => {},
    });
    const { rerender, unmount } = renderHook(() => useQueueKeyboard(make()));
    rerender();
    rerender();
    expect(add.mock.calls.filter(([type]) => type === 'keydown')).toHaveLength(1);
    add.mockRestore();

    unmount();
    press('j');
    expect(onMove).not.toHaveBeenCalled();
  });
});
