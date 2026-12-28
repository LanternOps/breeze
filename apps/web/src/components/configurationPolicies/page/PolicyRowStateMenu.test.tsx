import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(), fetchWithAuth: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));

import { fetchWithAuth } from '../../../stores/auth';
import { showToast } from '../../shared/Toast';
import { i18n } from '@/lib/i18n';
import PolicyRowStateMenu from './PolicyRowStateMenu';
import type { PolicyStatus } from './PolicyHeader';

const fetchMock = vi.mocked(fetchWithAuth);
const show = (status: PolicyStatus, props: { needsTarget?: boolean } = {}) => {
  const onChanged = vi.fn();
  render(
    <PolicyRowStateMenu
      policy={{ id: 'p1', name: 'Workstations', status }}
      reach={{ direct: 7, throughChildren: 0, organizations: 1 }}
      childPolicyCount={0}
      needsTarget={false}
      onChanged={onChanged}
      {...props}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'More actions for Workstations' }));
  return onChanged;
};
const sent = () => fetchMock.mock.calls.map(([url, init]) => [url, JSON.parse(String((init as RequestInit).body))]);

describe('PolicyRowStateMenu', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({}) } as Response);
    await i18n.changeLanguage('en');
  });

  it('Deactivate asks first, by the name of the policy and with its devices', async () => {
    const onChanged = show('active');
    fireEvent.click(screen.getByTestId('config-policy-row-deactivate'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Deactivate “Workstations”?');
    expect(dialog).toHaveTextContent('7 devices');
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('config-policy-deactivate-confirm'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(sent()).toEqual([['/configuration-policies/p1', { status: 'inactive' }]]);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Policy deactivated' }));
  });

  it('an inactive policy can be activated, with its reach in the label, or archived', async () => {
    const onChanged = show('inactive');
    expect(screen.getByTestId('config-policy-row-activate')).toHaveTextContent('Activate · reaches 7 devices');
    fireEvent.click(screen.getByTestId('config-policy-row-archive'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(sent()).toEqual([['/configuration-policies/p1', { status: 'archived' }]]);
  });

  it('a policy that applies nowhere is not activated from the row: its page asks where first', () => {
    show('inactive', { needsTarget: true });
    const item = screen.getByTestId('config-policy-row-activate');
    expect(item).toHaveTextContent('Open to activate');
    expect(item).toHaveAttribute('href', '/configuration-policies/p1');
  });
});
