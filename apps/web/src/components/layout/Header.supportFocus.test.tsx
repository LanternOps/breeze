import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => {
  const state = { user: { id: 'u1', name: 'Sam Example', email: 'sam@example.com', permissions: [] }, isAuthenticated: true, tokens: null };
  const useAuthStore = Object.assign(
    (selector?: (s: typeof state) => unknown) => (selector ? selector(state) : state),
    { getState: () => state, subscribe: () => () => undefined },
  );
  return { useAuthStore, fetchWithAuth, registerOrgIdProvider: vi.fn(), apiLogout: vi.fn(), apiPrepareCfTerminalLogout: vi.fn() };
});
vi.mock('../../stores/featuresStore', () => ({
  useFeaturesStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector({ features: { support: true }, load: vi.fn() }),
    { getState: () => ({ cfAccessLogin: { enabled: false } }) },
  ),
}));
vi.mock('./OrgSwitcher', () => ({ default: () => null }));
vi.mock('./NotificationCenter', () => ({ default: () => null }));
vi.mock('../time/TimerWidget', () => ({ default: () => null }));
vi.mock('./CommandPalette', () => ({ default: () => null }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../lib/avatarBlobCache', () => ({ useAvatarBlobUrl: () => null }));

import Header from './Header';

const supportWindow = () => screen.queryByRole('dialog', { name: 'Contact support' });
const fill = () => {
  fireEvent.change(screen.getByLabelText('Subject'), { target: { value: 'Printer' } });
  fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'It is on fire' } });
};
/** A browser focuses a button that is pressed; `fireEvent.click` alone does not. */
const press = (button: HTMLElement) => {
  act(() => button.focus());
  fireEvent.click(button);
};

// The menu item that opened the window is gone when it closes, so the focus
// would be nowhere. It goes to the button of the menu.
describe('Header: focus after the support window', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
    });
    fetchWithAuth.mockImplementation(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    render(<Header />);
    press(screen.getByTestId('account-menu-button'));
    press(screen.getByRole('button', { name: 'Contact support' }));
    // The focus is in the window first.
    await waitFor(() => expect(supportWindow()).toContainElement(document.activeElement as HTMLElement));
  });

  it.each([
    ['Escape', () => fireEvent.keyDown(document.activeElement!, { key: 'Escape' })],
    ['Cancel', () => press(screen.getByRole('button', { name: 'Cancel' }))],
    ['Discard', () => {
      fill();
      press(screen.getByRole('button', { name: 'Cancel' }));
      press(screen.getByTestId('settings-discard-confirm'));
    }],
    ['sending', () => {
      fill();
      press(screen.getByRole('button', { name: 'Send' }));
    }],
  ])('goes to the button of the account menu after %s', async (_way, leave) => {
    leave();
    await waitFor(() => expect(supportWindow()).toBeNull());
    expect(screen.getByTestId('account-menu-button')).toHaveFocus();
    expect(screen.getByTestId('account-menu-button')).toHaveAttribute('aria-expanded', 'false');
  });
});
