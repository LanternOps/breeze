// apps/web/src/components/devices/networkDevice/settings/NetworkAssetSettingsModal.test.tsx
import '@/lib/i18n';

import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fetchWithAuth } from '@/stores/auth';
import { confirmLeave } from '@/lib/unsavedWork';
import { NetworkAssetSettingsModal } from './NetworkAssetSettingsModal';
import type { DiscoveredAsset } from '@/components/networkAssets/assetTypes';

vi.mock('@/stores/auth', async (original) => ({ ...(await original<typeof import('@/stores/auth')>()), fetchWithAuth: vi.fn().mockResolvedValue({
  ok: true, status: 200, json: vi.fn().mockResolvedValue({ data: [] }),
}),
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));

const asset: DiscoveredAsset = {
  id: 'asset-1',
  ip: '10.0.0.2',
  mac: 'aa:bb:cc:dd:ee:ff',
  hostname: 'core-sw-01',
  label: 'Main Switch',
  type: 'switch',
  approvalStatus: 'approved',
  isOnline: true,
  manufacturer: 'Cisco',
  typeSource: 'auto',
  tags: ['core'],
  notes: 'Closet A',
};

const baseProps = {
  open: true,
  section: 'identity' as const,
  assetId: asset.id,
  asset,
  extras: { siteId: 'site-1' },
  onSectionChange: vi.fn(),
  onClose: vi.fn(),
  onSaved: vi.fn(),
  onAnnounce: vi.fn(),
};

beforeEach(() => vi.clearAllMocks());

describe('NetworkAssetSettingsModal', () => {
  it('renders nothing when closed', () => {
    render(<NetworkAssetSettingsModal {...baseProps} open={false} section={null} />);
    expect(screen.queryByTestId('network-asset-settings-modal')).not.toBeInTheDocument();
  });

  it('renders nothing when open but no section is selected', () => {
    render(<NetworkAssetSettingsModal {...baseProps} section={null} />);
    expect(screen.queryByTestId('network-asset-settings-modal')).not.toBeInTheDocument();
  });

  it('renders the four-section rail and marks the active one', () => {
    render(<NetworkAssetSettingsModal {...baseProps} section="monitoring" />);

    for (const section of ['identity', 'monitoring', 'link', 'danger']) {
      expect(screen.getByTestId(`network-settings-nav-${section}`)).toBeInTheDocument();
    }
    expect(screen.getByTestId('network-settings-nav-monitoring')).toHaveAttribute('aria-current', 'true');
    expect(screen.getByTestId('network-settings-nav-identity')).not.toHaveAttribute('aria-current', 'true');
  });

  it('renders only the active section panel', () => {
    render(<NetworkAssetSettingsModal {...baseProps} section="identity" />);

    expect(screen.getByTestId('network-settings-panel-identity')).toBeInTheDocument();
    expect(screen.queryByTestId('network-settings-panel-danger')).not.toBeInTheDocument();
  });

  it('asks the page to change section instead of owning the selection', () => {
    render(<NetworkAssetSettingsModal {...baseProps} section="identity" />);

    fireEvent.click(screen.getByTestId('network-settings-nav-danger'));
    expect(baseProps.onSectionChange).toHaveBeenCalledWith('danger');
  });

  it('shows the asset name in the dialog title so the operator knows what they are editing', () => {
    render(<NetworkAssetSettingsModal {...baseProps} />);
    expect(screen.getByTestId('network-asset-settings-modal').textContent).toContain('Main Switch');
  });

  it('has a close button in its head that Tab reaches, while Cancel is still off', async () => {
    const user = userEvent.setup();
    render(<NetworkAssetSettingsModal {...baseProps} />);
    expect(screen.getByTestId('network-settings-identity-cancel')).toBeDisabled();
    const close = screen.getByRole('button', { name: 'Close' });
    expect(close.compareDocumentPosition(screen.getByTestId('network-settings-nav-identity')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    act(() => screen.getByTestId('network-settings-nav-identity').focus());
    await user.tab({ shift: true });
    expect(close).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(baseProps.onClose).toHaveBeenCalledTimes(1);
  });

  describe('what was entered', () => {
    const question = () => screen.queryByTestId('settings-discard-dialog');
    const held = () => {
      const leave = vi.spyOn(window, 'confirm').mockReturnValue(false);
      const stays = !confirmLeave();
      leave.mockRestore();
      return stays;
    };
    const notes = () => screen.getByTestId('network-settings-identity-notes');
    const open = async (props = {}) => {
      window.history.replaceState(null, '', '/devices/asset-1#overview/settings/identity');
      const view = render(<NetworkAssetSettingsModal {...baseProps} {...props} />);
      await act(() => new Promise((resolve) => { requestAnimationFrame(() => resolve(undefined)); }));
      return { user: userEvent.setup(), ...view };
    };

    it.each(['Escape', 'Close'])('asks once before %s drops it, and holds the page', async (way) => {
      const { user } = await open();
      expect(held()).toBe(false);
      await user.type(notes(), ', second shelf');
      expect(held()).toBe(true);
      if (way === 'Escape') await user.keyboard('{Escape}');
      else await user.click(screen.getByRole('button', { name: 'Close' }));
      expect(baseProps.onClose).not.toHaveBeenCalled();
      expect(notes()).toHaveValue('Closet A, second shelf');
      await user.click(screen.getByTestId('settings-discard-confirm'));
      expect(baseProps.onClose).toHaveBeenCalledTimes(1);
    });

    it('a change of the section asks too', async () => {
      const { user } = await open();
      await user.type(notes(), '!');
      await user.click(screen.getByTestId('network-settings-nav-danger'));
      expect(baseProps.onSectionChange).not.toHaveBeenCalled();
      expect(screen.getByRole('dialog', { name: 'Discard unsaved changes?' })).toHaveTextContent('What you entered in this section has not been saved.');
      await user.click(screen.getByTestId('settings-discard-confirm'));
      expect(baseProps.onSectionChange).toHaveBeenCalledWith('danger');
    });

    it('a change of the section in the address asks too, and the address stays', async () => {
      const { user } = await open();
      await user.type(notes(), '!');
      act(() => { window.location.hash = '#overview/settings/link'; });
      await waitFor(() => expect(question()).toBeInTheDocument());
      expect(window.location.hash).toBe('#overview/settings/identity');
      expect(notes()).toHaveValue('Closet A!');
    });

    it('stays while it is being saved; a save that went through is not asked about, also when the page could not be read again', async () => {
      let answer: (r: Response) => void = () => {};
      const { user } = await open({ onSaved: vi.fn().mockResolvedValue(false) });
      await user.type(notes(), '!');
      vi.mocked(fetchWithAuth).mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
      await user.click(screen.getByTestId('network-settings-identity-save'));
      await user.keyboard('{Escape}');
      expect(baseProps.onClose).not.toHaveBeenCalled();
      expect(question()).toBeNull();
      await act(async () => answer({ ok: true, status: 200, json: async () => ({ success: true }) } as Response));
      expect(held()).toBe(false);
      await user.keyboard('{Escape}');
      expect(question()).toBeNull();
      expect(baseProps.onClose).toHaveBeenCalledTimes(1);
    });

    it('keeps what was typed after a refusal, and asks', async () => {
      const { user } = await open();
      await user.type(notes(), '!');
      vi.mocked(fetchWithAuth).mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ error: 'No' }) } as Response);
      await user.click(screen.getByTestId('network-settings-identity-save'));
      await waitFor(() => expect(screen.getByTestId('network-settings-identity-save')).toBeEnabled());
      await user.keyboard('{Escape}');
      expect(question()).toBeInTheDocument();
      expect(notes()).toHaveValue('Closet A!');
    });

    it('the SNMP setup asks too, and not before something is changed in it', async () => {
      const { user } = await open({ section: 'monitoring' });
      const community = await screen.findByTestId('network-settings-snmp-community');
      expect(held()).toBe(false);
      await user.type(community, 'internal');
      await user.click(screen.getByRole('button', { name: 'Close' }));
      expect(question()).toBeInTheDocument();
      expect(baseProps.onClose).not.toHaveBeenCalled();
    });
  });
});
