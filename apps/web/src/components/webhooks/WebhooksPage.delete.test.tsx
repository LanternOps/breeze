import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// This suite drives webhook writes, so the caller can read webhooks and manage
// them (organizations:write). Read-only behaviour is covered in
// WebhooksPage.permissions.test.tsx.
const GRANTED = vi.hoisted(() => new Set(['webhooks:read', 'organizations:write']));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => GRANTED.has(`${r}:${a}`) }),
}));
vi.mock('../../stores/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../stores/auth')>();
  return { ...actual, fetchWithAuth: vi.fn(), handleSessionExpired: vi.fn() };
});
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import WebhooksPage from './WebhooksPage';
import { chooseInRow } from './rowMenu.testutil';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

const fetchMock = vi.mocked(fetchWithAuth);
const toastMock = vi.mocked(showToast);

const jsonResponse = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: 'X', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const WEBHOOK = {
  id: 'wh-1',
  orgId: 'org-1',
  name: 'Alert relay',
  url: 'https://hooks.example.com/alerts',
  events: ['alert.triggered'],
  status: 'active',
  hasSecret: true,
};

function routeFetch(mutation: { status: number; payload: unknown }) {
  fetchMock.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (!init?.method && String(url).startsWith('/webhooks?')) return jsonResponse({ data: [WEBHOOK] });
    if (!init?.method && url.includes('/deliveries')) return jsonResponse({ data: [], pagination: { total: 0 } });
    return jsonResponse(mutation.payload, mutation.status);
  });
}

const listFetches = () =>
  fetchMock.mock.calls.filter(([url, init]) => String(url).startsWith('/webhooks?') && !init?.method).length;

async function openDeleteDialog() {
  render(<WebhooksPage />);
  await screen.findAllByText('Alert relay');
  await chooseInRow('delete');
  const heading = await screen.findByRole('heading', { name: 'Delete Webhook' });
  return within(heading.parentElement as HTMLElement).getByRole('button', { name: 'Delete' });
}

beforeEach(() => {
  fetchMock.mockReset();
  toastMock.mockReset();
});

describe('WebhooksPage delete confirmation (#3531)', () => {
  it('delete failure: toasts, keeps the modal open, does not refetch the list', async () => {
    routeFetch({ status: 500, payload: { error: 'Delete blew up' } });
    const confirm = await openDeleteDialog();
    expect(listFetches()).toBe(1);

    fireEvent.click(confirm);

    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Delete blew up' })),
    );
    expect(fetchMock).toHaveBeenCalledWith('/webhooks/wh-1', expect.objectContaining({ method: 'DELETE' }));
    expect(screen.getByRole('heading', { name: 'Delete Webhook' })).toBeInTheDocument();
    expect(listFetches()).toBe(1);
  });

  it('delete success: refetches and closes the modal', async () => {
    routeFetch({ status: 200, payload: { success: true } });
    fireEvent.click(await openDeleteDialog());

    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Delete Webhook' })).toBeNull());
    expect(listFetches()).toBe(2);
    expect(toastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    // #9950: delete used to close the modal with no success toast.
    expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success', message: 'Webhook "Alert relay" deleted' }),
    );
  });

  it('delete 404 (already gone): toasts, closes the modal, and refetches the list (sweep A2)', async () => {
    routeFetch({ status: 404, payload: { error: 'Webhook not found' } });
    const confirm = await openDeleteDialog();
    expect(listFetches()).toBe(1);

    fireEvent.click(confirm);

    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Webhook not found' })),
    );
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Delete Webhook' })).toBeNull());
    expect(listFetches()).toBe(2);
  });
});
