import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import { ManualAssetLinkPicker } from './ManualAssetLinkPicker';
import { loadDevicePage } from '@/lib/deviceList/deviceListClient';

vi.mock('@/lib/deviceList/deviceListClient', () => ({ loadDevicePage: vi.fn() }));
const load = vi.mocked(loadDevicePage);
const page = { rows: [{ id: 'dev-1', hostname: 'HOST-1' }], total: 1 } as never;
const link = () => screen.getByTestId('manual-asset-link-device-button');
const picker = (busy: boolean, onLink = vi.fn()) => <ManualAssetLinkPicker kind="device" orgId="org-1" busy={busy} onLink={onLink} />;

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
