import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
  registerOrgIdProvider: vi.fn(),
}));

import AccountDeletionRequestsList from './AccountDeletionRequestsList';

function request(n: number) {
  return {
    requestId: `r${n}`, status: 'pending', requestedAt: '2026-12-01T00:00:00Z', processBy: '2026-12-31T00:00:00Z',
    processedAt: null, processedBy: null, reason: null, adminNote: null, orgId: null,
    user: { id: `u${n}`, email: `u${n}@example.test`, name: `Member ${n}`, joinedAt: null },
  };
}

/** A server that holds `held.count` requests and pages over them. */
function serve(held: { count: number }) {
  fetchWithAuth.mockImplementation(async (url: string) => {
    const params = new URL(url, 'http://x').searchParams;
    const limit = Number(params.get('limit'));
    const offset = Number(params.get('offset'));
    const all = Array.from({ length: held.count }, (_, i) => request(i + 1));
    return {
      ok: true, status: 200,
      json: async () => ({ requests: all.slice(offset, offset + limit), total: held.count, limit, offset }),
    };
  });
}

const next = () => screen.getByRole('button', { name: 'Next' });

describe('AccountDeletionRequestsList pages', () => {
  beforeEach(() => { fetchWithAuth.mockReset(); });

  it('says how many requests there are and reaches the last one', async () => {
    serve({ count: 60 });
    render(<AccountDeletionRequestsList />);
    expect(await screen.findByText('Showing 1–50 of 60')).toBeInTheDocument();
    fireEvent.click(next());
    expect(await screen.findByText('Showing 51–60 of 60')).toBeInTheDocument();
    expect(screen.getByText('Member 60')).toBeInTheDocument();
    expect(next()).toBeDisabled();
  });

  it('offers no further page when the last page is exactly full', async () => {
    serve({ count: 50 });
    render(<AccountDeletionRequestsList />);
    await screen.findByText('Member 50');
    expect(screen.queryByRole('button', { name: 'Next' })).toBeNull();
  });

  it('goes back to the last page that has requests when the open page has none left', async () => {
    const held = { count: 51 };
    serve(held);
    render(<AccountDeletionRequestsList />);
    await screen.findByText('Member 50');
    fireEvent.click(next());
    await screen.findByText('Member 51');

    held.count = 50;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('Member 50')).toBeInTheDocument();
    await waitFor(() => expect(fetchWithAuth.mock.lastCall![0]).toContain('offset=0'));
  });

  it('a late answer for the filter before changes neither the rows nor the page', async () => {
    let late: ((response: unknown) => void) | null = null;
    serve({ count: 120 });
    const route = fetchWithAuth.getMockImplementation()!;
    render(<AccountDeletionRequestsList />);
    await screen.findByText('Member 50');
    fireEvent.click(next());
    await screen.findByText('Member 100');
    fetchWithAuth.mockImplementation((url: string) => url.includes('status=pending')
      ? new Promise((resolve) => { late = resolve; })
      : route(url));
    fireEvent.click(next());
    await waitFor(() => expect(late).not.toBeNull());
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'completed' } });
    expect(await screen.findByText('Showing 1–50 of 120')).toBeInTheDocument();

    await act(async () => {
      late!({ ok: true, status: 200, json: async () => ({ requests: [], total: 51, limit: 50, offset: 100 }) });
    });
    await act(async () => {});
    expect(screen.getByText('Showing 1–50 of 120')).toBeInTheDocument();
    expect(fetchWithAuth.mock.lastCall![0]).toContain('status=completed&limit=50&offset=0');
  });
});
