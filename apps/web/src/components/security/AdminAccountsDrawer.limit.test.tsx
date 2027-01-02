import '@/lib/i18n';
import { act, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/stores/auth')>()), fetchWithAuth }));
import AdminAccountsDrawer from './AdminAccountsDrawer';

afterEach(() => { vi.useRealTimers(); });

it('has two minutes to go through the devices, then says that it failed', async () => {
  vi.useFakeTimers();
  // Each page takes 20 seconds and holds no such account.
  fetchWithAuth.mockImplementation(() => new Promise((resolve) => {
    setTimeout(() => resolve({ ok: true, status: 200, json: async () => ({ data: [], pagination: { total: 10_000, totalPages: 100 } }) }), 20_000);
  }));
  const none = () => {};
  render(<AdminAccountsDrawer issue="all" system="" search="" pages={1} onChoose={none} onPages={none} onClose={none} />);
  await act(async () => { await vi.advanceTimersByTimeAsync(119_000); });
  expect(fetchWithAuth).toHaveBeenCalledTimes(6);
  expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();
});
