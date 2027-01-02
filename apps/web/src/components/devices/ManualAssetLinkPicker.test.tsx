import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import '@/lib/i18n';
import { ManualAssetLinkPicker } from './ManualAssetLinkPicker';
import { loadDevicePage } from '@/lib/deviceList/deviceListClient';

vi.mock('@/lib/deviceList/deviceListClient', () => ({ loadDevicePage: vi.fn() }));
const load = vi.mocked(loadDevicePage);
const page = { rows: [{ id: 'dev-1', hostname: 'HOST-1' }], total: 1 } as never;
const link = () => screen.getByTestId('manual-asset-link-device-button');
const picker = (busy: boolean, onLink = vi.fn()) => <ManualAssetLinkPicker kind="device" orgId="org-1" siteId="site-1" busy={busy} onLink={onLink} />;

beforeEach(() => { load.mockReset(); });

it('the link button keeps the focus while the link runs, and links once (#14905)', async () => {
  load.mockResolvedValue(page);
  const onLink = vi.fn();
  const { rerender } = render(picker(false, onLink));
  await screen.findByRole('option', { name: 'HOST-1' });
  expect(link()).toBeDisabled();
  fireEvent.change(screen.getByTestId('manual-asset-link-device-select'), { target: { value: 'dev-1' } });
  expect(link()).toBeEnabled();
  link().focus();
  fireEvent.click(link());
  rerender(picker(true, onLink));
  // `disabled` would take the focus from it in a browser.
  expect(link()).toBeEnabled();
  expect(link()).toHaveAttribute('aria-disabled', 'true');
  expect(link()).toHaveFocus();
  fireEvent.click(link());
  expect(onLink).toHaveBeenCalledTimes(1);
  expect(onLink).toHaveBeenCalledWith('dev-1');
  rerender(picker(false, onLink));
  expect(link()).not.toHaveAttribute('aria-disabled');
});

it('the link button is off while the list is read', () => {
  load.mockReturnValue(new Promise(() => {}));
  render(picker(false));
  expect(link()).toBeDisabled();
});

it('asks only for the devices of the site of the asset: the server links no other (#14905)', async () => {
  load.mockResolvedValue(page);
  const { rerender } = render(picker(false));
  await screen.findByRole('option', { name: 'HOST-1' });
  expect(load.mock.calls[0]![0].scope).toEqual({ orgIds: ['org-1'], siteIds: ['site-1'] });
  fireEvent.change(screen.getByTestId('manual-asset-link-device-select'), { target: { value: 'dev-1' } });
  // The asset moved: what was chosen at its old site goes with the old list.
  load.mockResolvedValue({ rows: [{ id: 'dev-2', hostname: 'HOST-2' }], total: 1 } as never);
  rerender(<ManualAssetLinkPicker kind="device" orgId="org-1" siteId="site-2" busy={false} onLink={vi.fn()} />);
  await screen.findByRole('option', { name: 'HOST-2' });
  expect(load.mock.calls.at(-1)![0].scope).toEqual({ orgIds: ['org-1'], siteIds: ['site-2'] });
  expect(link()).toBeDisabled();
});

it('the search box shows one short word and keeps its full name (#14905)', () => {
  load.mockReturnValue(new Promise(() => {}));
  render(<ManualAssetLinkPicker kind="asset" orgId="org-1" siteId="site-1" busy={false} onLink={vi.fn()} />);
  const box = screen.getByRole('searchbox', { name: 'Search network assets' });
  expect(box).toHaveAttribute('placeholder', 'Search');
});
