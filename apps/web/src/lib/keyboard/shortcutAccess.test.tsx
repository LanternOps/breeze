import { act, render, renderHook, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const navigateToMock = vi.hoisted(() => vi.fn(async () => 'soft' as const));
vi.mock('@/lib/navigation', () => ({ navigateTo: navigateToMock }));

import ChordIndicator from '../../components/layout/ChordIndicator';
import KeyboardShortcutsHelp from '../../components/layout/KeyboardShortcutsHelp';
import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { useUiStore } from '../../stores/uiStore';
import { QUEUE_SHORTCUTS } from '../../components/tickets/queueShortcuts';
import { i18n } from '../i18n';
import { PALETTE_VIEWS } from '../palettePages';
import { resetTypingCadence } from './bareKeyGuard';
import { CREATE_INTENT_STORAGE_KEY } from './createIntent';
import { CREATE_SHORTCUTS, GO_TO_SHORTCUTS } from './goToShortcuts';
import { useGlobalShortcuts } from './useGlobalShortcuts';

const token = (scope: string) => `h.${btoa(JSON.stringify({ scope, orgId: 'org-1', partnerId: 'partner-1' }))}.s`;

/** `grants` like `devices:read`; undefined while the permissions are not known. */
function signIn(grants: string[] | undefined, scope = 'partner') {
  useAuthStore.setState({
    user: {
      id: 'u1', email: 'user@example.com', name: 'User',
      permissions: grants?.map((grant) => {
        const [resource, action] = grant.split(':');
        return { resource, action };
      }),
    },
    tokens: { accessToken: token(scope), expiresInSeconds: 900 },
  } as never);
}

function press(key: string) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  act(() => { document.body.dispatchEvent(event); });
  return event;
}

/** The keys that lead somewhere, pressed one after the other. */
function working(prefix: 'g' | 'c', keys: readonly { key: string }[]) {
  const { unmount } = renderHook(() => useGlobalShortcuts());
  const out = keys.filter(({ key }) => {
    navigateToMock.mockClear();
    press(prefix);
    press(key);
    return navigateToMock.mock.calls.length > 0;
  }).map(({ key }) => key);
  unmount();
  return out.join('');
}

const shownKeys = (testId: string) =>
  screen.queryAllByTestId(testId).map((row) => row.querySelectorAll('kbd')[1]!.textContent).join('');

const TECHNICIAN = ['devices:read', 'scripts:read', 'scripts:write', 'tickets:read'];

beforeEach(async () => {
  navigateToMock.mockClear();
  resetTypingCadence();
  window.sessionStorage.clear();
  useOrgStore.setState({ serviceManagementMode: 'native' });
  useUiStore.setState({ isCommandPaletteOpen: false, isShortcutsHelpOpen: false, dirtyFormCount: 0 });
  await i18n.changeLanguage('en');
});

afterEach(() => useAuthStore.setState({ user: null, tokens: null } as never));

describe('the shortcuts follow the menu', () => {
  it.each<[string, string[] | undefined, string, string, string]>([
    ['who may do everything', ['*:*'], 'partner', 'hodairspvjtqbc', 'tqics'],
    ['with a few permissions', TECHNICIAN, 'partner', 'hdspvt', 's'],
    ['of an organization, where quotes, invoices, contracts and the customers are not in the menu', ['*:*'], 'organization', 'hdairspvjt', 'ts'],
    ['who may write tickets but not read them', ['tickets:write'], 'partner', 'h', ''],
    ['whose permissions are not known yet', undefined, 'partner', 'h', ''],
  ])('for a person %s: the keys, the card and the hint say the same', (_name, grants, scope, goTo, create) => {
    signIn(grants, scope);
    expect(working('g', GO_TO_SHORTCUTS)).toBe(goTo);
    expect(working('c', CREATE_SHORTCUTS)).toBe(create);

    useUiStore.setState({ isShortcutsHelpOpen: true });
    const card = render(<KeyboardShortcutsHelp />);
    expect(shownKeys('shortcut-goto')).toBe(goTo);
    expect(shownKeys('shortcut-create')).toBe(create);
    // A section without a row goes with its heading.
    expect(!!screen.queryByRole('region', { name: 'Create' })).toBe(create !== '');
    card.unmount();

    for (const [prefix, keys] of [['g', goTo], ['c', create]] as const) {
      const hint = render(<ChordIndicator prefix={prefix} />);
      const box = screen.queryByTestId('chord-indicator');
      expect(box ? [...box.querySelectorAll('li kbd')].map((kbd) => kbd.textContent).join('') : '').toBe(keys);
      expect(!!box).toBe(keys !== '');
      hint.unmount();
    }
  });

  it('leaves out tickets and billing where the service module is off', () => {
    signIn(['*:*']);
    useOrgStore.setState({ serviceManagementMode: 'off' as never });
    expect(working('g', GO_TO_SHORTCUTS)).toBe('hodairspvj');
    expect(working('c', CREATE_SHORTCUTS)).toBe('s');
  });

  it('lists the keys of the ticket queue only to those who have the queue in the menu', () => {
    useUiStore.setState({ isShortcutsHelpOpen: true });
    signIn(['devices:read']);
    const { rerender } = render(<KeyboardShortcutsHelp />);
    expect(screen.queryAllByTestId('shortcut-queue')).toEqual([]);
    act(() => signIn(TECHNICIAN));
    rerender(<KeyboardShortcutsHelp />);
    expect(within(screen.getByRole('region', { name: 'Tickets queue' })).getAllByTestId('shortcut-queue').length).toBeGreaterThan(0);
  });

  it('names the keys that change a ticket only to those who may change tickets', () => {
    useUiStore.setState({ isShortcutsHelpOpen: true });
    const labels = () => screen.queryAllByTestId('shortcut-queue').map((row) => row.querySelector('dd')!.textContent);
    signIn(['tickets:read']);
    render(<KeyboardShortcutsHelp />);
    const reading = labels();
    expect(reading).toEqual(['Next ticket', 'Previous ticket', 'Open the ticket (after a resolve: the offered next one)', 'Back to the queue']);
    act(() => signIn(['tickets:read', 'tickets:write']));
    expect(labels()).toHaveLength(QUEUE_SHORTCUTS.length);
    expect(labels().slice(0, 4)).toEqual(reading);
  });

  it('a key that is not offered does nothing and says nothing: no page, no intent, and the page below does not get it', () => {
    signIn(TECHNICIAN);
    renderHook(() => useGlobalShortcuts());
    const below = vi.fn();
    window.addEventListener('keydown', below);
    try {
      press('g');
      below.mockClear();
      expect(press('a').defaultPrevented).toBe(true);
      expect(below).not.toHaveBeenCalled();
      press('c');
      below.mockClear();
      press('q');
      expect(below).not.toHaveBeenCalled();
      expect(navigateToMock).not.toHaveBeenCalled();
      expect(window.sessionStorage.getItem(CREATE_INTENT_STORAGE_KEY)).toBeNull();
      // The chord is over: the next key is an ordinary one again.
      press('d');
      expect(navigateToMock).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', below);
    }
  });

  it('takes up permissions that arrive, or go, while the page is open', () => {
    signIn(undefined);
    renderHook(() => useGlobalShortcuts());
    press('g');
    press('d');
    expect(navigateToMock).not.toHaveBeenCalled();
    act(() => signIn(['devices:read']));
    press('g');
    press('d');
    expect(navigateToMock).toHaveBeenCalledExactlyOnceWith('/devices');
    act(() => signIn(['scripts:read']));
    press('g');
    press('d');
    expect(navigateToMock).toHaveBeenCalledTimes(1);
  });

  it('asks for the same permission as the header search where that lists the same page', () => {
    for (const { href, requiredPermission } of CREATE_SHORTCUTS) {
      const page = PALETTE_VIEWS.find((entry) => entry.href === href);
      if (page) expect(requiredPermission, href).toEqual(page.requiredPermission);
    }
  });
});
