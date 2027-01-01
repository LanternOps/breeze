import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuthMock = vi.hoisted(() => vi.fn());
const navigateToMock = vi.hoisted(() => vi.fn(async () => 'soft' as const));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchWithAuthMock,
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: navigateToMock }));

import CommandPalette from './CommandPalette';
import { useRecentsStore } from '../../stores/recentsStore';
import { useAuthStore } from '../../stores/auth';
import { useUiStore } from '../../stores/uiStore';
import { i18n } from '../../lib/i18n';

// Ctrl+K with real key presses: one marked row, and Enter opens that one.

beforeEach(async () => {
  localStorage.clear();
  const recents = useRecentsStore.getState();
  recents.hydrate('u1');
  for (const name of ['charlie', 'bravo', 'alpha']) recents.recordDevice({ id: `id-${name}`, name });
  useUiStore.setState({ isCommandPaletteOpen: false, isShortcutsHelpOpen: false });
  fetchWithAuthMock.mockReset();
  fetchWithAuthMock.mockReturnValue(new Promise(() => {}));
  navigateToMock.mockClear();
  await i18n.changeLanguage('en');
});

const field = () => screen.getByRole('searchbox');
const row = (name: string) =>
  screen.getAllByTestId('palette-item-title').find((title) => title.textContent === name)!.closest('button')!;
const markedRows = () => screen.getAllByRole('option').filter((option) => option.getAttribute('aria-selected') === 'true');
const readOut = () => document.getElementById(field().getAttribute('aria-activedescendant') ?? '');

async function openPalette() {
  const user = userEvent.setup();
  render(
    <>
      <button type="button">page before</button>
      <CommandPalette />
      <button type="button">page after</button>
    </>,
  );
  const opener = screen.getByRole('button', { name: 'page before' });
  opener.focus();
  await user.keyboard('{Control>}k{/Control}');
  await waitFor(() => expect(field()).toHaveFocus());
  return { user, opener };
}

describe('CommandPalette: the keyboard', () => {
  it('has a name', async () => {
    await openPalette();
    expect(screen.getByRole('dialog', { name: 'Search Breeze' })).toBeInTheDocument();
  });

  it('Enter opens the row that Tab is on', async () => {
    const { user } = await openPalette();
    await user.tab();
    await user.tab();
    await user.tab();
    expect(row('charlie')).toHaveFocus();
    expect(markedRows()).toHaveLength(1);
    expect(markedRows()[0]).toContainElement(row('charlie'));
    await user.keyboard('{Enter}');
    expect(navigateToMock).toHaveBeenCalledTimes(1);
    expect(navigateToMock).toHaveBeenCalledWith('/devices/id-charlie');
  });

  it('the field reads out the row that the arrow keys mark', async () => {
    const { user } = await openPalette();
    expect(readOut()).toHaveTextContent('alpha');
    await user.keyboard('{ArrowDown}');
    expect(field()).toHaveFocus();
    expect(readOut()).toHaveTextContent('bravo');
    expect(markedRows()).toEqual([readOut()]);
    expect(document.getElementById(field().getAttribute('aria-controls')!)).toContainElement(readOut());
    await user.keyboard('{Enter}');
    expect(navigateToMock).toHaveBeenCalledWith('/devices/id-bravo');
  });

  it('the arrow keys go on from the row that Tab is on, back in the field', async () => {
    const { user } = await openPalette();
    await user.tab();
    await user.tab();
    await user.keyboard('{ArrowDown}');
    expect(field()).toHaveFocus();
    expect(readOut()).toHaveTextContent('charlie');
  });

  it('the mouse takes the mark and the focus from a row that Tab is on', async () => {
    const { user } = await openPalette();
    await user.tab();
    await user.pointer({ target: row('charlie') });
    expect(field()).toHaveFocus();
    expect(readOut()).toHaveTextContent('charlie');
    await user.keyboard('{Enter}');
    expect(navigateToMock).toHaveBeenCalledWith('/devices/id-charlie');
  });

  it('Tab does not leave the window', async () => {
    const { user } = await openPalette();
    const dialog = screen.getByRole('dialog');
    await user.tab({ shift: true });
    const last = within(dialog).getAllByRole('button').at(-1)!;
    expect(last).toHaveFocus();
    await user.tab();
    expect(field()).toHaveFocus();
  });

  it('Escape gives the focus back to where it was', async () => {
    const { user, opener } = await openPalette();
    await user.tab();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(opener).toHaveFocus();
  });

  it('an answer that arrives late does not move the mark off the row that Tab is on', async () => {
    let answer!: (value: unknown) => void;
    useAuthStore.setState({
      user: { id: 'u1', email: 'a@example.com', name: 'A', isPlatformAdmin: false, permissions: [{ resource: '*', action: '*' }] },
    } as never);
    fetchWithAuthMock.mockImplementation((url: string) => url.startsWith('/search?')
      ? new Promise((resolve) => { answer = resolve; })
      : new Promise(() => {}));
    const { user } = await openPalette();
    // A page of the menu stands below the devices that the server finds.
    await user.keyboard('patch');
    await waitFor(() => expect(answer).toBeDefined());
    const pages = within(screen.getByTestId('palette-section-pages'));
    const target = pages.getAllByRole('button')[0]!;
    while (document.activeElement !== target) await user.tab();
    await act(async () => {
      answer({ ok: true, status: 200, json: async () => ({ results: [{ id: 'd1', type: 'devices', title: 'patch-server' }] }) });
    });
    expect(row('patch-server')).toBeInTheDocument();
    expect(target).toHaveFocus();
    expect(markedRows()).toHaveLength(1);
    expect(markedRows()[0]).toContainElement(target);
    await user.keyboard('{Enter}');
    expect(navigateToMock).not.toHaveBeenCalledWith('/devices/d1');
    expect(navigateToMock).toHaveBeenCalledTimes(1);
  });
});
