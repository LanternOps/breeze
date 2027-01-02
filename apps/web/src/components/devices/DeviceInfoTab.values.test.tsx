// What the Details tab shows for a stored value.
import { i18n, loadLocale } from '@/lib/i18n';

import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceInfoTab from './DeviceInfoTab';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('./time/DeviceTimeSection', () => ({ default: () => null }));

const ID = '11111111-1111-1111-1111-111111111111';
const zone = process.env.TZ;

let hardware: Record<string, unknown>;
beforeEach(() => {
  hardware = {};
  vi.mocked(fetchWithAuth).mockImplementation(async (input) => {
    const url = String(input);
    if (url === `/devices/${ID}`) {
      return Response.json({
        id: ID, hostname: 'edge-01', osType: 'windows', status: 'online', tags: [], hardware, customFields: { audited: '2027-03-04' },
      });
    }
    if (url.startsWith('/custom-fields')) {
      return Response.json({ data: [{ id: 'f1', name: 'Audited on', fieldKey: 'audited', type: 'date', options: null, required: false, defaultValue: null, deviceTypes: null }] });
    }
    return Response.json({}, { status: 404 });
  });
});
afterEach(async () => {
  process.env.TZ = zone;
  await act(async () => { await i18n.changeLanguage('en'); });
});

describe('a custom field of the type date', () => {
  it.each(['America/New_York', 'UTC', 'Asia/Tokyo'])('shows the chosen day without a time in %s', async (tz) => {
    process.env.TZ = tz;
    expect(new Date(2027, 2, 4).toISOString()).toMatch(tz === 'Asia/Tokyo' ? /^2027-03-03T15/ : tz === 'UTC' ? /T00/ : /T05/);
    render(<DeviceInfoTab deviceId={ID} />);
    expect(await screen.findByTestId('device-custom-field-value-audited')).toHaveTextContent(/^3\/4\/2027$/);
  });
});

describe('the cores and threads', () => {
  it.each([
    ['en', { cpuCores: 8, cpuThreads: 16 }, '8 cores / 16 threads'],
    ['en', { cpuCores: 1, cpuThreads: 1 }, '1 core / 1 thread'],
    ['en', { cpuCores: 4, cpuThreads: null }, '4 cores'],
    ['de-DE', { cpuCores: 8, cpuThreads: 16 }, '8 Kerne / 16 Threads'],
    ['es-419', { cpuCores: 8, cpuThreads: 16 }, '8 núcleos / 16 hilos'],
  ] as const)('are said in the language of the page: %s %j', async (language, given, words) => {
    hardware = given;
    await loadLocale(language);
    await act(async () => { await i18n.changeLanguage(language); });
    render(<DeviceInfoTab deviceId={ID} />);
    expect(await screen.findByText(words)).toBeInTheDocument();
  });
});
