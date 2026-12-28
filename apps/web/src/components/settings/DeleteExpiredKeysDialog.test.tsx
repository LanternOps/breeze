import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../../lib/i18n';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
import { fetchWithAuth } from '../../stores/auth';
import DeleteExpiredKeysDialog, { deleteExpiredRequest } from './DeleteExpiredKeysDialog';

const fetchMock = vi.mocked(fetchWithAuth);
const PREVIEW = { total: 2, expiredBefore: '2026-12-01T00:00:00.000Z', organizations: [{ orgId: 'org-1', name: 'Alpha', count: 2 }] };
const ALPHA = { id: 'org-1', name: 'Alpha' };

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response(JSON.stringify(PREVIEW), { status: 200 }));
});

describe('DeleteExpiredKeysDialog', () => {
  const onConfirm = vi.fn();
  const dialog = (organization: { id: string; name: string } | null) => (
    <DeleteExpiredKeysDialog onClose={vi.fn()} onConfirm={onConfirm} organization={organization} canChooseAll isLoading={false} />
  );

  it('"this organization" without an organization is an error: nothing is asked and nothing can be deleted', async () => {
    onConfirm.mockClear();
    const { rerender } = render(dialog(ALPHA));
    await screen.findByText(/2 expired enrollment keys of Alpha/);
    fetchMock.mockClear();

    rerender(dialog(null));
    expect(await screen.findByTestId('delete-expired-load-error')).toBeInTheDocument();
    expect(screen.getByTestId('confirm-delete-expired-keys')).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(screen.getByTestId('confirm-delete-expired-keys'));
    fireEvent.click(screen.getByTestId('delete-expired-load-error-retry'));
    expect(await screen.findByTestId('delete-expired-load-error')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('passes on the scope that was chosen, never one inferred from a missing organization', async () => {
    onConfirm.mockClear();
    const { unmount } = render(dialog(ALPHA));
    await screen.findByText(/2 expired enrollment keys of Alpha/);
    fireEvent.click(screen.getByTestId('confirm-delete-expired-keys'));
    expect(onConfirm).toHaveBeenLastCalledWith({ scope: 'organization', orgId: 'org-1', expiredBefore: PREVIEW.expiredBefore });
    // One dialog confirms once.
    unmount();

    render(dialog(ALPHA));
    fireEvent.click(screen.getByTestId('delete-expired-scope-all'));
    await screen.findByTestId('delete-expired-organizations');
    fireEvent.click(screen.getByTestId('confirm-delete-expired-keys'));
    expect(onConfirm).toHaveBeenLastCalledWith({ scope: 'all', expiredBefore: PREVIEW.expiredBefore });
  });

  it('refuses a request for one organization that names none', async () => {
    await expect((async () => deleteExpiredRequest('POST', { scope: 'organization', orgId: '' }))()).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
