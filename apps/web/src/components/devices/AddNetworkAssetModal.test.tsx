import { hashAsks } from '@/lib/__tests__/windowAsks';
import { fireEvent, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// #5213 W02 — the create-network-asset form. Submits through runAction (every
// mutation handler must — CLAUDE.md), requires a label, and disables submit
// until at least one of IP/hostname/URL is present (mirrors the API's
// createNetworkAssetSchema .refine()).

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
}));

vi.mock('../../stores/orgStore', () => ({
  useOrgStore: vi.fn(),
}));

vi.mock('../shared/Toast', () => ({
  showToast: vi.fn(),
}));

const access = vi.hoisted(() => ({ monitors: true }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => access.monitors }) }));

import { navigateTo } from '@/lib/navigation';
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import { confirmLeave } from '@/lib/unsavedWork';
import AddNetworkAssetModal from './AddNetworkAssetModal';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

const fetchWithAuthMock = vi.mocked(fetchWithAuth);
const useOrgStoreMock = vi.mocked(useOrgStore);

const SITE_A = { id: 'site-aaa-111', orgId: 'org-111', name: 'HQ Office', createdAt: '2026-01-01', deviceCount: 5 };

function setOrgStore(overrides: Partial<ReturnType<typeof useOrgStore>> = {}) {
  useOrgStoreMock.mockReturnValue({
    currentPartnerId: 'partner-1',
    currentOrgId: 'org-111',
    sites: [SITE_A],
    isLoading: false,
    error: null,
    fetchSites: vi.fn(),
    ...overrides,
  } as ReturnType<typeof useOrgStore>);
}

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 201 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'Created' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

// Dialog (../shared/Dialog.tsx) auto-focuses its first focusable element via
// a `requestAnimationFrame` scheduled on open — asynchronous, so it can land
// AFTER a synchronous `userEvent.type()` has already started elsewhere,
// stealing focus mid-keystroke and depositing later characters into the
// (now-focused) label field instead. Waiting for that initial focus to
// settle before interacting with any field avoids the race.
async function waitForDialogFocus() {
  await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('asset-label')));
}

describe('AddNetworkAssetModal', () => {
  beforeEach(() => {
    access.monitors = true;
    vi.clearAllMocks();
    setOrgStore();
  });

  afterEach(() => {
    cleanup();
  });

  it('submits through runAction and posts to /devices/network', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        id: 'a1', deviceClass: 'network', assetType: 'printer', orgId: 'org-111', siteId: 'site-aaa-111',
        hostname: 'Warehouse printer', displayName: 'Warehouse printer', status: 'unknown',
        ipAddress: '10.4.4.4', source: 'manual', url: null,
      }),
    );
    const onCreated = vi.fn();
    const onClose = vi.fn();
    render(<AddNetworkAssetModal isOpen onClose={onClose} onCreated={onCreated} />);
    await waitForDialogFocus();

    await userEvent.type(screen.getByTestId('asset-label'), 'Warehouse printer');
    await userEvent.type(screen.getByTestId('asset-ip'), '10.4.4.4');
    await userEvent.click(screen.getByTestId('asset-submit'));

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledWith(
      '/devices/network',
      expect.objectContaining({ method: 'POST' }),
    ));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
  });

  it('blocks submit until one of IP / hostname / URL is present', async () => {
    render(<AddNetworkAssetModal isOpen onClose={vi.fn()} onCreated={vi.fn()} />);
    await waitForDialogFocus();

    await userEvent.type(screen.getByTestId('asset-label'), 'Nothing yet');
    expect(screen.getByTestId('asset-submit')).toBeDisabled();

    await userEvent.type(screen.getByTestId('asset-hostname'), 'printer.local');
    expect(screen.getByTestId('asset-submit')).not.toBeDisabled();
  });

  it('starts on defaultSiteId when the site list holds it, and still lets the user change it', async () => {
    setOrgStore({ sites: [SITE_A, { ...SITE_A, id: 'site-bbb-222', name: 'Depot' }] });
    render(<AddNetworkAssetModal isOpen defaultSiteId="site-bbb-222" onClose={vi.fn()} />);
    expect(screen.getByTestId('asset-site')).toHaveValue('site-bbb-222');
    await userEvent.selectOptions(screen.getByTestId('asset-site'), SITE_A.id);
    expect(screen.getByTestId('asset-site')).toHaveValue(SITE_A.id);
  });

  it('chooses no site when defaultSiteId is not in the site list', () => {
    setOrgStore({ sites: [SITE_A, { ...SITE_A, id: 'site-bbb-222', name: 'Depot' }] });
    render(<AddNetworkAssetModal isOpen defaultSiteId="site-gone" onClose={vi.fn()} />);
    expect(screen.getByTestId('asset-site')).toHaveValue('');
  });

  it('blocks submit until a label is present', async () => {
    render(<AddNetworkAssetModal isOpen onClose={vi.fn()} onCreated={vi.fn()} />);
    await waitForDialogFocus();

    await userEvent.type(screen.getByTestId('asset-ip'), '10.4.4.4');
    expect(screen.getByTestId('asset-submit')).toBeDisabled();
  });

  // #5258 review — the error path had zero coverage: a regression that moved
  // resetForm()/onClose() outside the try block, or left submit permanently
  // disabled after a failure, would have shipped untested.
  it('on a failed submit: shows the error, does not close or call onCreated, and re-enables submit', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({ error: 'An asset with this IP already exists in this organization' }, false, 409),
    );
    const onCreated = vi.fn();
    const onClose = vi.fn();
    render(<AddNetworkAssetModal isOpen onClose={onClose} onCreated={onCreated} />);
    await waitForDialogFocus();

    await userEvent.type(screen.getByTestId('asset-label'), 'dupe');
    await userEvent.type(screen.getByTestId('asset-ip'), '10.4.4.4');
    await userEvent.click(screen.getByTestId('asset-submit'));

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId('asset-submit')).not.toBeDisabled());

    expect(onCreated).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    // The form is NOT reset — the operator's input survives a failed submit.
    expect((screen.getByTestId('asset-label') as HTMLInputElement).value).toBe('dupe');
    expect(screen.getByText(/already exists/i)).toBeInTheDocument();
  });

  it('does not post the org-scoped source field — it is server-assigned', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ id: 'a1' }));
    render(<AddNetworkAssetModal isOpen onClose={vi.fn()} onCreated={vi.fn()} />);
    await waitForDialogFocus();

    await userEvent.type(screen.getByTestId('asset-label'), 'x');
    await userEvent.type(screen.getByTestId('asset-ip'), '10.4.4.4');
    await userEvent.click(screen.getByTestId('asset-submit'));

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    const call = fetchWithAuthMock.mock.calls[0]!;
    const body = JSON.parse((call[1] as RequestInit).body as string);
    expect(body).not.toHaveProperty('source');
    expect(body).not.toHaveProperty('approvalStatus');
  });

  // #5213 W03 — website/service targets. A URL is required outright (not
  // just "any of IP/hostname/URL"), and MAC doesn't apply to an IP-less
  // endpoint.
  describe.each(['website', 'service'] as const)('%s asset type', (assetType) => {
    it('hides the MAC field, swaps the identity hint, and requires a URL specifically — hostname alone is not enough', async () => {
      render(<AddNetworkAssetModal isOpen onClose={vi.fn()} onCreated={vi.fn()} />);
      await waitForDialogFocus();

      // Default (non-url-required) type shows the "any of IP/hostname/URL" hint.
      expect(screen.getByText(/provide at least one of/i)).toBeInTheDocument();

      await userEvent.type(screen.getByTestId('asset-label'), 'Shop');
      await userEvent.selectOptions(screen.getByTestId('asset-type'), assetType);

      expect(screen.queryByTestId('asset-mac')).not.toBeInTheDocument();
      expect(screen.getByText(/require a URL/i)).toBeInTheDocument();
      expect(screen.queryByText(/provide at least one of/i)).not.toBeInTheDocument();

      await userEvent.type(screen.getByTestId('asset-hostname'), 'shop.example');
      expect(screen.getByTestId('asset-submit')).toBeDisabled();

      await userEvent.type(screen.getByTestId('asset-url'), 'https://shop.example');
      expect(screen.getByTestId('asset-submit')).not.toBeDisabled();
    });

    it('never posts a stale MAC address typed while a different asset type was selected', async () => {
      fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ id: 'a1' }));
      render(<AddNetworkAssetModal isOpen onClose={vi.fn()} onCreated={vi.fn()} />);
      await waitForDialogFocus();

      await userEvent.type(screen.getByTestId('asset-label'), 'Shop');
      // Type a MAC while the type still shows the field...
      await userEvent.type(screen.getByTestId('asset-mac'), '00:11:22:33:44:55');
      // ...then switch to a type that hides it. The field unmounts, but the
      // React state behind it must not leak into the payload.
      await userEvent.selectOptions(screen.getByTestId('asset-type'), assetType);
      await userEvent.type(screen.getByTestId('asset-url'), 'https://shop.example');
      await userEvent.click(screen.getByTestId('asset-submit'));

      await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
      const call = fetchWithAuthMock.mock.calls[0]!;
      const body = JSON.parse((call[1] as RequestInit).body as string);
      expect(body.macAddress).toBeNull();
    });

    it('offers an HTTP-check hand-off after creating the asset instead of closing immediately', async () => {
      fetchWithAuthMock.mockResolvedValue(
        makeJsonResponse({ id: 'web-1', assetType, url: 'https://shop.example', source: 'manual' }),
      );
      const onCreated = vi.fn();
      const onClose = vi.fn();
      render(<AddNetworkAssetModal isOpen onClose={onClose} onCreated={onCreated} />);
      await waitForDialogFocus();

      await userEvent.type(screen.getByTestId('asset-label'), 'Shop');
      await userEvent.selectOptions(screen.getByTestId('asset-type'), assetType);
      await userEvent.type(screen.getByTestId('asset-url'), 'https://shop.example');
      await userEvent.click(screen.getByTestId('asset-submit'));

      await waitFor(() => expect(onCreated).toHaveBeenCalledWith('web-1'));
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByTestId('asset-post-create')).toBeInTheDocument();

      await userEvent.click(screen.getByTestId('asset-post-create-done'));
      expect(onClose).toHaveBeenCalled();
    });

    it('closes after the save for a person who may not create a monitor', async () => {
      access.monitors = false;
      fetchWithAuthMock.mockResolvedValueOnce(
        makeJsonResponse({ id: 'web-3', assetType, url: 'https://shop.example', source: 'manual' }),
      );
      const onClose = vi.fn();
      render(<AddNetworkAssetModal isOpen onClose={onClose} onCreated={vi.fn()} />);
      await waitForDialogFocus();

      await userEvent.type(screen.getByTestId('asset-label'), 'Shop');
      await userEvent.selectOptions(screen.getByTestId('asset-type'), assetType);
      await userEvent.type(screen.getByTestId('asset-url'), 'https://shop.example');
      await userEvent.click(screen.getByTestId('asset-submit'));

      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(screen.queryByTestId('asset-post-create')).not.toBeInTheDocument();
    });

    it('hands off the asset, HTTP type and URL to the monitor editor', async () => {
      fetchWithAuthMock.mockResolvedValueOnce(
        makeJsonResponse({ id: 'web-2', assetType, url: 'https://shop.example', source: 'manual' }),
      );
      render(<AddNetworkAssetModal isOpen onClose={vi.fn()} onCreated={vi.fn()} />);
      await waitForDialogFocus();

      await userEvent.type(screen.getByTestId('asset-label'), 'Shop');
      await userEvent.selectOptions(screen.getByTestId('asset-type'), assetType);
      await userEvent.type(screen.getByTestId('asset-url'), 'https://shop.example');
      await userEvent.click(screen.getByTestId('asset-submit'));

      await waitFor(() => expect(screen.getByTestId('asset-post-create-add-http-check')).toBeInTheDocument());
      await userEvent.click(screen.getByTestId('asset-post-create-add-http-check'));

      expect(navigateTo).toHaveBeenCalledWith('/alerts/monitors/new#kind=network_check&assetId=web-2&checkType=http_check&target=https%3A%2F%2Fshop.example');
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
    });
  });
});

describe('what was typed', () => {
  const question = () => screen.queryByTestId('settings-discard-dialog');
  const open = async () => {
    access.monitors = true;
    vi.clearAllMocks();
    setOrgStore();
    const onClose = vi.fn();
    render(<AddNetworkAssetModal isOpen onClose={onClose} />);
    await waitForDialogFocus();
    return { user: userEvent.setup(), onClose };
  };

  it('closes without a question while nothing is typed, also with the one site filled in', async () => {
    const { user, onClose } = await open();
    await waitFor(() => expect(screen.getByTestId('asset-site')).toHaveValue(SITE_A.id));
    expect(confirmLeave()).toBe(true);
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(question()).toBeNull();
  });

  it.each(['Escape', 'Cancel'])('asks once before %s drops it, and holds the page', async (way) => {
    const { user, onClose } = await open();
    const leave = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await user.type(screen.getByTestId('asset-notes'), 'Closet A');
    expect(confirmLeave()).toBe(false);
    expect(leave).toHaveBeenCalledTimes(1);
    if (way === 'Escape') await user.keyboard('{Escape}');
    else await user.click(screen.getByRole('button', { name: /cancel/i }));
    expect(onClose).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('settings-discard-confirm'));
    expect(onClose).toHaveBeenCalledTimes(1);
    leave.mockRestore();
  });

  it('stays while the asset is being created, and asks nothing once it is', async () => {
    const { user, onClose } = await open();
    let answer: (r: Response) => void = () => {};
    fetchWithAuthMock.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    await user.type(screen.getByTestId('asset-label'), 'Shop');
    await user.selectOptions(screen.getByTestId('asset-type'), 'website');
    await user.type(screen.getByTestId('asset-url'), 'https://shop.example.com');
    await user.click(screen.getByTestId('asset-submit'));
    await user.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
    expect(question()).toBeNull();
    answer(makeJsonResponse({ id: 'asset-1' }));
    await screen.findByTestId('asset-post-create');
    expect(confirmLeave()).toBe(true);
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

it('Back asks only where it makes a new window, for another site: elsewhere the text is shown again', async () => {
  setOrgStore();
  render(<AddNetworkAssetModal isOpen onClose={vi.fn()} />);
  await waitForDialogFocus();
  fireEvent.change(screen.getByTestId('asset-notes'), { target: { value: 'Closet A' } });
  // The Devices page.
  expect(await hashAsks('add-network-asset', 'page=2')).toBe(false);
  expect(await hashAsks('add-network-asset', `add-device&site=${SITE_A.id}`)).toBe(false);
  // The Network page.
  expect(await hashAsks('add-network-asset', 'assets')).toBe(false);
  expect(await hashAsks('add-network-asset&site=a', 'assets&site=b')).toBe(true);
});
