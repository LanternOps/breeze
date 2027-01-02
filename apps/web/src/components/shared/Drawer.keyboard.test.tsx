import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';

// The CommandPalette's own reads; the palette is real.
const fetchWithAuthMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchWithAuthMock,
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn(async () => 'soft' as const) }));

import '../../lib/i18n';
import { Drawer } from './Drawer';
import CommandPalette from '../layout/CommandPalette';
import { useUiStore } from '../../stores/uiStore';

// Keyboard focus around the shared Drawer, moved the way a browser moves it
// (user-event's Tab follows document tab order and honours preventDefault),
// with page controls before and after the drawer so an escape is visible.

let pageAfter: HTMLButtonElement | null = null;

/** A page control after the drawer in document order (the drawer is portaled
 *  to the end of the body, so this is appended once it is open). */
function appendPageAfter() {
  pageAfter = document.createElement('button');
  pageAfter.type = 'button';
  pageAfter.textContent = 'page after';
  pageAfter.setAttribute('data-testid', 'page-after');
  document.body.appendChild(pageAfter);
  return pageAfter;
}

afterEach(() => {
  pageAfter?.remove();
  pageAfter = null;
  useUiStore.setState({ isCommandPaletteOpen: false });
});

const panel = () => screen.getByTestId('my-drawer');
const inPanel = () => panel().contains(document.activeElement);

describe('Drawer keyboard: the panel itself is an edge of the trap', () => {
  it('Shift+Tab and Tab from the panel stay inside, also with no tabbable body control', async () => {
    const user = userEvent.setup();
    render(
      <>
        <button type="button" data-testid="page-before">page before</button>
        <Drawer open onClose={() => {}} title="T" dataTestId="my-drawer">
          <p>Nothing to focus in the body.</p>
        </Drawer>
      </>,
    );
    appendPageAfter();
    // Nothing focusable in the body: the open-time frame focuses the panel.
    await waitFor(() => expect(document.activeElement).toBe(panel()));
    const close = screen.getByTestId('my-drawer-close');

    await user.tab({ shift: true });
    expect(document.activeElement).toBe(close);
    panel().focus();
    await user.tab();
    expect(document.activeElement).toBe(close);
    // The close button is the only stop: both directions wrap onto it.
    await user.tab();
    expect(document.activeElement).toBe(close);
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(close);
  });

  it('after the focused control unmounts and focus is recovered, Shift+Tab goes to the last control', async () => {
    const user = userEvent.setup();
    function Body() {
      const [shown, setShown] = useState(true);
      return (
        <>
          <button type="button">stays</button>
          {shown && <button type="button" onClick={() => setShown(false)}>goes</button>}
          <button type="button">last</button>
        </>
      );
    }
    render(
      <>
        <button type="button" data-testid="page-before">page before</button>
        <Drawer open onClose={() => {}} title="T" dataTestId="my-drawer">
          <Body />
        </Drawer>
      </>,
    );
    appendPageAfter();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByText('stays')));
    await user.click(screen.getByText('goes'));
    await waitFor(() => expect(document.activeElement).toBe(panel()));
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(screen.getByText('last'));
    panel().focus();
    await user.tab();
    expect(inPanel()).toBe(true);
  });

  it('with focus on the page body, Tab and Shift+Tab land inside and Escape closes', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <>
        <button type="button" data-testid="page-before">page before</button>
        <Drawer open onClose={onClose} title="T" dataTestId="my-drawer">
          <button type="button">first body</button>
          <button type="button">last body</button>
        </Drawer>
      </>,
    );
    appendPageAfter();
    await waitFor(() => expect(inPanel()).toBe(true));
    (document.activeElement as HTMLElement).blur();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByTestId('my-drawer-close'));
    (document.activeElement as HTMLElement).blur();
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(screen.getByText('last body'));
    (document.activeElement as HTMLElement).blur();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('Drawer keyboard: a layer that is not portaled after it (the command palette)', () => {
  it('leaves Escape and Tab to the palette when focus is in it', async () => {
    fetchWithAuthMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ results: [] }) });
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <>
        <CommandPalette />
        <Drawer open onClose={onClose} title="T" dataTestId="my-drawer">
          <button type="button">inner</button>
        </Drawer>
      </>,
    );
    await waitFor(() => expect(inPanel()).toBe(true));
    act(() => { useUiStore.getState().openCommandPalette(); });
    const search = await screen.findByRole('searchbox');
    await waitFor(() => expect(document.activeElement).toBe(search));
    const palette = search.closest('[role="dialog"]')!;

    // Tab moves on inside the palette, not into the drawer.
    await user.tab();
    expect(palette.contains(document.activeElement)).toBe(true);
    expect(inPanel()).toBe(false);

    search.focus();
    await user.keyboard('{Escape}');
    expect(useUiStore.getState().isCommandPaletteOpen).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('Drawer keyboard: a form that is locked as a whole', () => {
  it.each(['first', 'last'])('keeps the focus in the drawer when the locked form stands %s', async (place) => {
    const user = userEvent.setup();
    const locked = <fieldset disabled><button type="button">Save</button></fieldset>;
    render(
      <Drawer open onClose={() => {}} title="Locked" dataTestId="my-drawer">
        {place === 'first' && locked}
        <button type="button">Copy</button>
        {place === 'last' && locked}
      </Drawer>,
    );
    appendPageAfter();
    await waitFor(() => expect(inPanel()).toBe(true));
    for (let i = 0; i < 4; i += 1) {
      await user.tab();
      expect(inPanel()).toBe(true);
    }
    for (let i = 0; i < 4; i += 1) {
      await user.tab({ shift: true });
      expect(inPanel()).toBe(true);
    }
  });
});
