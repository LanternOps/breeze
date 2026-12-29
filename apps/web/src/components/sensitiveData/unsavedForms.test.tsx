import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
}));

vi.mock('../../hooks/useDeviceOptions', () => ({
  useDeviceOptions: () => ({
    options: [{ id: 'dev-1', hostname: 'alpha-pc', displayName: 'Alpha PC', status: 'online', osType: 'windows', siteId: null, siteName: null }],
    page: { hasMore: false }, state: 'ready', error: null, canSubmit: true, loadMore: async () => {}, retry: () => {},
  }),
}));

import SensitiveDataPage from './SensitiveDataPage';

beforeEach(() => {
  fetchWithAuth.mockReset().mockImplementation(async () => new Response(JSON.stringify({ data: [] })));
});
afterEach(() => { window.location.hash = ''; });

it('asks before a policy that is being written is lost to another tab, and keeps it on Cancel', async () => {
  window.location.hash = '#policies';
  render(<SensitiveDataPage />);
  fireEvent.click(await screen.findByRole('button', { name: 'New Policy' }));
  const name = () => screen.getByPlaceholderText('Policy name');
  fireEvent.change(name(), { target: { value: 'Cards' } });
  fireEvent.click(screen.getByRole('button', { name: 'Scans' }));
  await screen.findByTestId('settings-discard-dialog');
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
  expect(name()).toHaveValue('Cards');
  expect(window.location.hash).toBe('#policies');
  fireEvent.click(screen.getByRole('button', { name: 'Scans' }));
  fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
  await waitFor(() => expect(window.location.hash).toBe('#scans'));
});

it('asks before the devices chosen for a scan are lost', async () => {
  window.location.hash = '#scans';
  render(<SensitiveDataPage />);
  fireEvent.click(await screen.findByRole('button', { name: 'New Scan' }));
  fireEvent.click(await screen.findByRole('checkbox', { name: /Alpha PC/ }));
  window.location.hash = '#policies';
  expect(await screen.findByTestId('settings-discard-confirm')).toBeInTheDocument();
  expect(screen.getByRole('checkbox', { name: /Alpha PC/ })).toBeChecked();
});
