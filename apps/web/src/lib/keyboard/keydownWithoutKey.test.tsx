/** A browser sends a `keydown` without `key` when a suggestion is taken or a field is filled in by itself. */
import { render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import CommandPalette from '../../components/layout/CommandPalette';
import HelpPanel from '../../components/help/HelpPanel';
import { useQueueKeyboard } from '../../components/tickets/useQueueKeyboard';
import { useUiStore } from '../../stores/uiStore';
import { useHelpStore } from '../../stores/helpStore';
import { isPrintableKey } from './bareKeyGuard';
import { useGlobalShortcuts } from './useGlobalShortcuts';

const thrown = vi.fn((event: ErrorEvent) => event.preventDefault());

function keydownWithoutKey(held: Partial<Pick<KeyboardEvent, 'ctrlKey' | 'shiftKey'>> = {}) {
  const event = Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), held);
  document.body.dispatchEvent(event);
  return event as KeyboardEvent;
}

beforeEach(() => {
  thrown.mockClear();
  window.addEventListener('error', thrown);
  useUiStore.setState({ isCommandPaletteOpen: false });
  useHelpStore.setState({ isOpen: false });
});
afterEach(() => window.removeEventListener('error', thrown));

describe('a keydown without a key', () => {
  it('is no printable key', () => {
    expect(isPrintableKey(keydownWithoutKey())).toBe(false);
  });

  it('throws nothing in the shortcuts of every page and of the ticket list', () => {
    const nothing = vi.fn();
    renderHook(() => useGlobalShortcuts());
    renderHook(() => useQueueKeyboard({
      onMove: nothing, onOpen: nothing, onAssignMe: nothing, onFocusReply: nothing, onFocusInternal: nothing, onResolve: nothing, onEscape: nothing,
    }));
    keydownWithoutKey();
    expect(thrown).not.toHaveBeenCalled();
    expect(nothing).not.toHaveBeenCalled();
  });

  it('throws nothing in the search and in the help, and opens neither', () => {
    render(<><CommandPalette /><HelpPanel /></>);
    keydownWithoutKey({ ctrlKey: true, shiftKey: true });
    expect(thrown).not.toHaveBeenCalled();
    expect(useUiStore.getState().isCommandPaletteOpen).toBe(false);
    expect(useHelpStore.getState().isOpen).toBe(false);
  });
});
