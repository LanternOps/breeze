import '@/lib/i18n';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fetchWithAuth } from '@/stores/auth';
import { showToast } from '@/components/shared/Toast';
import { NetworkAssetWebUiButton } from './NetworkAssetWebUiButton';

const code = vi.hoisted(() => ({ loads: 0, refuse: 0, wait: undefined as Promise<void> | undefined }));
vi.mock('./ProxyConnectPopover', async (importOriginal) => {
  code.loads += 1;
  await code.wait;
  if (code.refuse-- > 0) throw new Error('the file is gone');
  return importOriginal();
});
vi.mock('@/stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const res = (data: unknown): Response => ({ ok: true, status: 200, json: async () => ({ data }) }) as unknown as Response;
let openPorts: unknown;
beforeEach(() => {
  openPorts = [{ port: 80, service: 'http' }];
  vi.mocked(fetchWithAuth).mockImplementation(async (url) => url === '/discovery/assets/a1'
    ? res({ id: 'a1', orgId: 'org-1', siteId: 'site-1', assetType: 'switch', ipAddress: '192.0.2.2', openPorts })
    : res([{ id: 'dev-1', hostname: 'pc-1', status: 'online' }]));
});
afterEach(() => vi.restoreAllMocks());

const button = () => screen.getByTestId('network-row-open-web-ui-a1');

// In this order: a module that arrived is loaded once for the whole file.
it('a list that nobody presses in does not load the panel', async () => {
  render(<NetworkAssetWebUiButton assetId="a1" />);
  await act(async () => {});
  expect(code.loads).toBe(0);
});

it('an asset without a page gets its own message, not one about the panel that did not arrive', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  code.refuse = 1;
  openPorts = [{ port: 443, service: 'https', web: null }];
  render(<NetworkAssetWebUiButton assetId="a1" />);
  await userEvent.click(button());
  await waitFor(() => expect(button()).toHaveAttribute('aria-busy', 'false'));
  expect(vi.mocked(showToast).mock.calls.map(([toast]) => toast.message)).toEqual(['No web page was found on this asset']);
});

it('says when the panel could not be loaded, keeps the focus, and the next press opens it', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  code.refuse = 1;
  render(<NetworkAssetWebUiButton assetId="a1" />);
  await userEvent.click(button());
  await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
  expect(vi.mocked(showToast).mock.calls[0]![0]).toMatchObject({
    type: 'error',
    message: 'This could not be loaded. Breeze may have been updated since this page was opened. If it fails again, reload the page.',
  });
  expect(button()).toHaveAttribute('aria-busy', 'false');
  expect(button()).toHaveFocus();

  let arrive!: () => void;
  code.wait = new Promise((resolve) => { arrive = resolve; });
  await userEvent.click(button());
  // The asset is read by then: only the panel is still on its way.
  await act(async () => { await new Promise((done) => setTimeout(done, 50)); });
  expect(button()).toHaveAttribute('aria-busy', 'true');
  expect(button()).toHaveFocus();
  await act(async () => arrive());
  expect(await screen.findByRole('dialog')).toBeInTheDocument();
  expect(screen.getByTestId('proxy-popover-bridge-select')).toHaveFocus();
});
