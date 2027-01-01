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
import { useAuthStore } from '../../stores/auth';

beforeEach(() => {
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'devices', action: 'execute' }, { resource: 'devices', action: 'write' }] } } as never);
  fetchWithAuth.mockReset().mockImplementation(async () => new Response(JSON.stringify({ data: [] })));
});
afterEach(() => { window.location.hash = ''; });

/** Without a layout the strip keeps only the active tab and puts the others into its menu. */
const chooseScans = () => {
  fireEvent.click(screen.getByTestId('sensitive-data-tab-more'));
  fireEvent.click(screen.getByTestId('sensitive-data-tab-scans'));
};

it('asks before a policy that is being written is lost to another tab, and keeps it on Cancel', async () => {
  window.location.hash = '#policies';
  render(<SensitiveDataPage />);
  fireEvent.click(await screen.findByRole('button', { name: 'New Policy' }));
  const name = () => screen.getByPlaceholderText('Policy name');
  fireEvent.change(name(), { target: { value: 'Cards' } });
  chooseScans();
  await screen.findByTestId('settings-discard-dialog');
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
  expect(name()).toHaveValue('Cards');
  expect(window.location.hash).toMatch(/^#policies\b/);
  chooseScans();
  fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
  await waitFor(() => expect(window.location.hash).toMatch(/^#scans\b/));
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
