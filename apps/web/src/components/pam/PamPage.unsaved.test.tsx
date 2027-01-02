import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PamPage from './PamPage';
import { confirmLeave } from '@/lib/unsavedWork';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { giveTabsRoom } from '../../testUtils/tabWidths';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(
    (pick: (s: unknown) => unknown) => pick({ user: { permissions: [{ resource: '*', action: '*' }] } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../hooks/useEventStream', () => ({
  useEventStream: () => ({ connected: true, subscribe: vi.fn(), unsubscribe: vi.fn() }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
giveTabsRoom();

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '#rules');
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, organizations: [{ id: 'org-1', name: 'Acme' }] as never, organizationsLoaded: true, error: null });
  fetchMock.mockImplementation(async (input) => ({
    ok: true,
    status: 200,
    json: async () => (String(input) === '/pam/config'
      ? { config: { defaultUnmatchedVerdict: 'require_approval' } }
      : { requests: [], active: [], rules: [], data: [], pagination: { page: 1, limit: 50, total: 0 } }),
  }) as unknown as Response);
});

const select = () => screen.findByTestId('pam-default-unmatched-verdict');
const question = () => screen.findByTestId('settings-discard-dialog');

async function chooseAutoDeny() {
  const user = userEvent.setup();
  render(<PamPage />);
  await user.selectOptions(await select(), 'auto_deny');
  return user;
}

describe('A default verdict that is not saved, and another tab', () => {
  it('asks at the tab strip: staying keeps the choice, leaving gives it up', async () => {
    const user = await chooseAutoDeny();
    await user.click(screen.getByTestId('pam-tab-audit'));
    await question();
    expect(window.location.hash).toBe('#rules');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await select()).toHaveValue('auto_deny');

    await user.click(screen.getByTestId('pam-tab-audit'));
    await question();
    await user.click(screen.getByTestId('settings-discard-confirm'));
    await waitFor(() => expect(window.location.hash).toBe('#audit'));
    expect(screen.getByTestId('pam-tab-audit')).toHaveAttribute('aria-selected', 'true');
    // Answered once: the change of the hash that follows is no second question.
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
    expect(confirmLeave()).toBe(true);
  });

  it.each(['back', 'forward'] as const)('asks at %s, and goes there once it is confirmed', async (way) => {
    window.history.replaceState(null, '', '#audit');
    if (way === 'back') window.history.pushState(null, '', '#rules');
    else {
      window.history.replaceState(null, '', '#rules');
      window.history.pushState(null, '', '#audit');
      window.history.back();
      await waitFor(() => expect(window.location.hash).toBe('#rules'));
    }
    const user = await chooseAutoDeny();
    act(() => window.history[way]());
    await question();
    expect(window.location.hash).toBe('#rules');
    expect(await select()).toHaveValue('auto_deny');
    await user.click(screen.getByTestId('settings-discard-confirm'));
    await waitFor(() => expect(window.location.hash).toBe('#audit'));
    await waitFor(() => expect(screen.getByTestId('pam-tab-audit')).toHaveAttribute('aria-selected', 'true'));
  });

  it('asks at a switch of the organization and at a reload, and not without a choice', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const reload = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const user = userEvent.setup();
    render(<PamPage />);
    await select();
    expect(confirmLeave()).toBe(true);
    expect(reload()).toBe(false);
    await user.selectOptions(await select(), 'auto_deny');
    // The organization switcher asks through `confirmLeave`.
    expect(confirmLeave()).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(reload()).toBe(true);
  });

  it('another tab opens without a question when nothing was chosen', async () => {
    const user = userEvent.setup();
    render(<PamPage />);
    await select();
    await user.click(screen.getByTestId('pam-tab-audit'));
    expect(window.location.hash).toBe('#audit');
    expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
  });
});
