import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import DeviceHardwareInventory from './DeviceHardwareInventory';

vi.mock('./AssetCircuitCard', () => ({ default: () => null }));
vi.mock('./hardware/StorageHealthSection', () => ({ default: () => null }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(async () => new Response('{}', { status: 500 })) }));

beforeEach(async () => {
  await loadLocale('de-DE');
  await i18n.changeLanguage('de-DE');
});
afterEach(async () => { await i18n.changeLanguage('en'); });

it('says in the language of the page that the hardware could not be read', async () => {
  render(<DeviceHardwareInventory deviceId="22222222-2222-4222-8222-222222222222" />);
  const text = i18n.t('devices:deviceHardwareInventory.failedToFetchHardwareInventory');
  expect(text).not.toBe('Failed to fetch hardware inventory');
  expect(await screen.findByText(text)).toBeInTheDocument();
});

it('follows the language that arrives after the failure', async () => {
  await i18n.changeLanguage('en');
  render(<DeviceHardwareInventory deviceId="22222222-2222-4222-8222-222222222222" />);
  expect(await screen.findByText('Failed to fetch hardware inventory')).toBeInTheDocument();
  await act(async () => { await i18n.changeLanguage('de-DE'); });
  expect(screen.queryByText('Failed to fetch hardware inventory')).toBeNull();
  expect(screen.getByText(i18n.t('devices:deviceHardwareInventory.failedToFetchHardwareInventory'))).toBeInTheDocument();
});

it.each<[string, () => Promise<Response>, string]>([
  ['is not JSON', async () => new Response('<!doctype html>', { status: 200 }), 'common:loadErrors.invalidResponse'],
  ['never comes', async () => { throw new DOMException('Request timed out after 30s', 'TimeoutError'); }, 'common:loadErrors.timeout'],
])('says it in words when the answer %s', async (_name, read, key) => {
  vi.mocked(fetchWithAuth).mockImplementation(read);
  render(<DeviceHardwareInventory deviceId="22222222-2222-4222-8222-222222222222" />);
  expect(await screen.findByText(i18n.t(key))).toBeInTheDocument();
  expect(screen.queryByText(/Unexpected token|timed out/)).toBeNull();
});
