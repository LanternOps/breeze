import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import type { Patch } from './PatchList';
import { PatchInstallChoice } from './PatchInstallChoice';

const PATCH = '22222222-2222-4222-8222-222222222222';
const chosen = (over: Partial<Patch> = {}) => ({ id: PATCH, title: 'Edge 131', outstandingDeviceCount: 2, ...over }) as Patch;
const loadDevices = vi.fn().mockResolvedValue({ devices: [], total: 0 });

describe('PatchInstallChoice', () => {
  beforeEach(() => window.history.replaceState(null, '', '/patches#compliance'));

  it('offers the same link to the list as the Patches tab, and says how to narrow the list', async () => {
    render(<PatchInstallChoice patches={[chosen()]} loadDevices={loadDevices} onDismiss={() => {}} />);
    expect(screen.getByTestId('patch-install-choice').textContent).toContain('The list below shows all devices.');
    expect(screen.getByTestId('patch-install-choice').textContent).not.toContain('cannot be filtered');
    fireEvent.click(screen.getByTestId(`patch-row-${PATCH}-devices`));
    const link = within(await screen.findByTestId('patch-devices-popover')).getByRole('link', { name: 'Open as a list' });
    expect(link.getAttribute('href')).toBe(`/patches#compliance&patch=${PATCH}`);
  });

  it('does not say the list shows all devices while it is narrowed to one patch', () => {
    render(<PatchInstallChoice patches={[chosen()]} loadDevices={loadDevices} onDismiss={() => {}} />);
    act(() => {
      window.history.replaceState(null, '', `/patches#compliance&patch=${PATCH}`);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(screen.getByTestId('patch-install-choice').textContent).not.toContain('shows all devices');
  });
});
