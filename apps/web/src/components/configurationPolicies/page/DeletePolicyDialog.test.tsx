import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(), fetchWithAuth: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));

import { fetchWithAuth } from '../../../stores/auth';
import { showToast } from '../../shared/Toast';
import { i18n } from '@/lib/i18n';
import DeletePolicyDialog from './DeletePolicyDialog';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (status: number, body: unknown) =>
  ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) }) as unknown as Response;
const policy = { id: 'p1', name: 'Workstations', status: 'active' as const };
const reach = (direct: number) => json(200, { data: { p1: { direct, throughChildren: 0, organizations: 1 } } });

const open = (props: Partial<Parameters<typeof DeletePolicyDialog>[0]> = {}) => {
  const onDeleted = vi.fn();
  const onClose = vi.fn();
  render(<DeletePolicyDialog policy={policy} onClose={onClose} onDeleted={onDeleted} {...props} />);
  return { onDeleted, onClose };
};

describe('DeletePolicyDialog', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('en');
  });

  it('names the policy and says how many devices stop receiving its settings', async () => {
    fetchMock.mockResolvedValue(reach(12));
    open();
    expect(screen.getByTestId('config-policy-delete-modal')).toHaveTextContent('Delete “Workstations”?');
    expect(await screen.findByTestId('config-policy-delete-impact')).toHaveTextContent('It targets 12 devices directly: they stop receiving its settings.');
  });

  it('says so when the number of devices could not be read, and claims no number', async () => {
    fetchMock.mockResolvedValue(json(500, {}));
    open();
    expect(await screen.findByTestId('config-policy-delete-impact')).toHaveTextContent('The number of devices it applies to could not be read.');
  });

  it('an inactive policy takes nothing from a device', () => {
    fetchMock.mockResolvedValue(reach(12));
    open({ policy: { ...policy, status: 'inactive' } });
    expect(screen.getByTestId('config-policy-delete-impact')).toHaveTextContent('It is not active');
  });

  it('says that the policy was deleted', async () => {
    fetchMock.mockImplementation(async (_url, init) => ((init as RequestInit | undefined)?.method === 'DELETE' ? json(200, {}) : reach(1)));
    const { onDeleted } = open();
    fireEvent.click(screen.getByTestId('config-policy-delete-confirm'));
    await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1));
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Policy “Workstations” deleted.' }));
  });

  it('names the policies that block it as links, and can be tried again', async () => {
    let refused = true;
    fetchMock.mockImplementation(async (_url, init) => {
      if ((init as RequestInit | undefined)?.method !== 'DELETE') return reach(1);
      return refused ? json(409, { error: 'POLICY_HAS_CHILDREN', children: [{ id: 'c1', name: 'Child' }] }) : json(200, {});
    });
    const { onDeleted } = open();
    fireEvent.click(screen.getByTestId('config-policy-delete-confirm'));
    expect(await screen.findByRole('link', { name: 'Child' })).toHaveAttribute('href', '/configuration-policies/c1');
    expect(onDeleted).not.toHaveBeenCalled();
    refused = false;
    fireEvent.click(screen.getByTestId('config-policy-delete-confirm'));
    await waitFor(() => expect(onDeleted).toHaveBeenCalled());
  });
});
