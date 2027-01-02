import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';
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
