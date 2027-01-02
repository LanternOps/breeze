import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const ORGS = Array.from({ length: 200 }, (_, i) => ({ id: `o-${i}`, name: `Customer ${String(i).padStart(3, '0')}` }));

vi.mock('@monaco-editor/react', () => ({ __esModule: true, default: () => null, loader: { config: vi.fn() } }));
vi.mock('@/stores/scriptAiStore', () => ({ useScriptAiStore: () => ({ panelOpen: false, togglePanel: vi.fn() }) }));
vi.mock('@/lib/authScope', async () => ({
  ...(await vi.importActual<object>('@/lib/authScope')),
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', partnerId: 'p-1', orgId: null } }),
}));
vi.mock('@/stores/orgStore', async () => ({
  ...(await vi.importActual<object>('@/stores/orgStore')),
  useOrgStore: (pick?: (state: unknown) => unknown) => {
    const state = { organizations: ORGS, partners: [], sites: [] };
    return pick ? pick(state) : state;
  },
}));
vi.mock('@/stores/auth', async () => ({
  ...(await vi.importActual<object>('@/stores/auth')),
  fetchWithAuth: vi.fn(async () => new Response('{"data":[]}')),
}));

import ScriptForm from './ScriptForm';
import { useAuthStore } from '@/stores/auth';

const draft = { name: 'Clean up', content: 'echo 1', availability: 'org' as const, orgId: '' };
beforeEach(() => { useAuthStore.setState({ user: { id: 'u-1', permissions: [{ resource: '*', action: '*' }] } } as never); });

describe('the organization of a script among 200', () => {
  it('is found by typing, and is saved with the script', async () => {
    const onSubmit = vi.fn();
    const onDirtyChange = vi.fn();
    render(<ScriptForm isNew defaultValues={draft} onSubmit={onSubmit} onDirtyChange={onDirtyChange} submitLabel="Save it" />);
    fireEvent.click(screen.getByLabelText('Organization'));
    fireEvent.change(screen.getByTestId('script-org-search'), { target: { value: '173' } });
    fireEvent.keyDown(screen.getByTestId('script-org-search'), { key: 'Enter' });
    expect(screen.getByLabelText('Organization')).toHaveTextContent('Customer 173');
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(true));
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save it' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]![0]).toMatchObject({ availability: 'org', orgId: 'o-173' });
  });

  it('takes the focus when the server asks for it, until another one is chosen', async () => {
    render(<ScriptForm isNew defaultValues={draft} ownerError="Choose an organization." />);
    await waitFor(() => expect(screen.getByLabelText('Organization')).toHaveFocus());
    expect(screen.getByLabelText('Organization')).toBeInvalid();
    expect(screen.getByLabelText('Organization')).toHaveAccessibleDescription('Choose an organization.');
    fireEvent.click(screen.getByLabelText('Organization'));
    fireEvent.click(screen.getByTestId('script-org-option-o-3'));
    expect(screen.getByLabelText('Organization')).toBeValid();
    expect(screen.queryByText('Choose an organization.')).toBeNull();
  });

  it('can be taken back to none', () => {
    render(<ScriptForm isNew defaultValues={{ ...draft, orgId: 'o-3' }} />);
    expect(screen.getByLabelText('Organization')).toHaveTextContent('Customer 003');
    fireEvent.click(screen.getByLabelText('Organization'));
    fireEvent.click(screen.getByTestId('script-org-option-'));
    expect(screen.getByLabelText('Organization')).not.toHaveTextContent('Customer');
  });
});
