import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { PatchDevicesPopover, type PatchDevice } from './PatchDevicesPopover';

const device = (over: Partial<PatchDevice> = {}): PatchDevice => ({
  deviceId: 'd1', hostname: 'HOST-1', status: 'online', lastCheckedAt: null, ...over,
});
const open = async (...devices: PatchDevice[]) => {
  render(<PatchDevicesPopover patchId="p1" patchTitle="Edge" count={devices.length} loadDevices={vi.fn(async () => ({ devices, total: devices.length }))} />);
  fireEvent.click(screen.getByTestId('patch-row-p1-devices'));
  return within(await screen.findByRole('list')).findAllByRole('listitem');
};

beforeEach(() => window.history.replaceState({}, '', '/patches#patches'));

it('names a device as the device list does, with its site and its organization, and links to each', async () => {
  const [item] = await open(device({ displayName: 'Front desk', siteId: 's1', siteName: 'Berlin', orgId: 'o1', orgName: 'Contoso' }));
  const row = within(item!);
  expect(row.getByRole('link', { name: 'Front desk' })).toHaveAttribute('href', '/devices/d1#patches');
  expect(item).toHaveTextContent('HOST-1');
  expect(row.getByRole('link', { name: 'Berlin' })).toHaveAttribute('href', '/settings/sites/s1');
  expect(row.getByRole('link', { name: 'Contoso' })).toHaveAttribute('href', '/organizations/o1');
});

it('a device without a display name is named by its host name, once', async () => {
  const [item] = await open(device({ displayName: null, siteId: null, siteName: null, orgId: 'o1', orgName: 'Contoso' }));
  expect(item!.textContent!.match(/HOST-1/g)).toHaveLength(1);
  expect(within(item!).getAllByRole('link').map((link) => link.textContent)).toEqual(['HOST-1', 'Contoso']);
});
