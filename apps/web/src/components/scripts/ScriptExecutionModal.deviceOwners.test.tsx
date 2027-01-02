import { i18n, loadLocale } from '@/lib/i18n';

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SUPPORTED_LOCALES, type DeviceOption } from '@breeze/shared';

import ScriptExecutionModal, { type Site } from './ScriptExecutionModal';
import type { Script } from './ScriptList';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  getAmbientOrgId: () => null,
  fetchWithAuth: vi.fn(),
  useAuthStore: (selector: (s: { user: null }) => unknown) => selector({ user: null }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const NORTH = 'Association of Independent Municipal Waterworks, Northern Region';
const SOUTH = 'Association of Independent Municipal Waterworks, Southern Region';
const script: Script = {
  id: 'sc-1', name: 'Clean up', language: 'powershell', category: 'Maintenance', osTypes: ['windows'],
  createdAt: '2026-08-13T00:00:00.000Z', updatedAt: '2026-08-13T00:00:00.000Z',
};
const desk = (id: string, orgId?: string): DeviceOption =>
  ({ id, orgId, hostname: 'FRONTDESK-01', displayName: null, osType: 'windows', status: 'online', siteId: `s-${id}`, siteName: 'Archive' });
let devices: DeviceOption[];

beforeEach(() => {
  vi.clearAllMocks();
  devices = [desk('a', 'south'), desk('b', 'north'), desk('c', 'north')];
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [{ id: 'south', name: SOUTH }, { id: 'north', name: NORTH }] } as never);
  vi.mocked(fetchWithAuth).mockImplementation(async (url: string) => new Response(JSON.stringify(url.startsWith('/devices/options')
    ? { data: devices, page: { nextCursor: null, returned: devices.length, total: devices.length, hasMore: false, observedAt: '' } }
    : { data: [] }), { status: 200 }));
});
afterEach(async () => { await act(() => i18n.changeLanguage('en')); });

const open = (sites?: Site[]) => render(<ScriptExecutionModal script={script} sites={sites} isOpen onClose={vi.fn()} onExecute={vi.fn()} />);
const ask = async (...indexes: number[]) => {
  await waitFor(() => expect(screen.getAllByRole('checkbox', { name: /FRONTDESK-01/ })).toHaveLength(devices.length));
  for (const index of indexes) fireEvent.click(screen.getAllByRole('checkbox', { name: /FRONTDESK-01/ })[index]!);
  fireEvent.click(screen.getByRole('button', { name: 'Execute' }));
  return screen.findByTestId('device-confirm-text');
};

describe('the run dialog says whose devices are chosen', () => {
  it('names the one device and its organization', async () => {
    open();
    expect(await ask(1)).toHaveTextContent(`Run “Clean up” on FRONTDESK-01 of ${NORTH} as System.`);
    expect(screen.getByRole('button', { name: 'Confirm Execute' })).toHaveAccessibleDescription(expect.stringContaining(NORTH));
  });

  it('says of how many organizations several devices are', async () => {
    open();
    expect(await ask(0, 1, 2)).toHaveTextContent('Run “Clean up” on 3 devices of 2 organizations as System.');
  });

  it('gives the number alone for several devices of one organization', async () => {
    open();
    expect(await ask(1, 2)).toHaveTextContent('Run “Clean up” on 2 devices as System.');
  });

  it('says nothing wrong where an organization is not known', async () => {
    devices = [desk('a', 'gone'), desk('b')];
    const { unmount } = open();
    expect(await ask(0)).toHaveTextContent('Run “Clean up” on FRONTDESK-01 as System.');
    unmount();
    open();
    expect(await ask(0, 1)).toHaveTextContent('Run “Clean up” on 2 devices as System.');
  });

  it('names no organization where the person sees only one', async () => {
    useOrgStore.setState({ organizations: [{ id: 'north', name: NORTH }] } as never);
    open([{ id: 's-1', name: 'Yard', orgId: 'north' }, { id: 's-2', name: 'Archive', orgId: 'north' }]);
    expect(await ask(1)).toHaveTextContent('Run “Clean up” on FRONTDESK-01 as System.');
    expect(within(screen.getByRole('combobox', { name: 'Site' })).getAllByRole('option').slice(1).map((o) => o.textContent)).toEqual(['Yard', 'Archive']);
  });

  it('names the organization of each site, in the order of organization and site', async () => {
    open([
      { id: 's-1', name: 'Archive', orgId: 'south' }, { id: 's-2', name: 'Yard', orgId: 'north' },
      { id: 's-3', name: 'Archive', orgId: 'north' }, { id: 's-4', name: 'Archive', orgId: 'gone' },
    ]);
    const options = within(screen.getByRole('combobox', { name: 'Site' })).getAllByRole<HTMLOptionElement>('option').slice(1);
    expect(options.map((o) => o.textContent)).toEqual([`${NORTH} · Archive`, `${NORTH} · Yard`, `${SOUTH} · Archive`, 'Archive']);
    expect(options.map((o) => o.value)).toEqual(['s-3', 's-2', 's-1', 's-4']);
    await waitFor(() => expect(screen.getAllByRole('checkbox', { name: /FRONTDESK-01/ })).toHaveLength(3));
  });

  it.each(SUPPORTED_LOCALES)('every value stands in the questions in %s', async (locale) => {
    await loadLocale(locale);
    const t = i18n.getFixedT(locale, 'scripts');
    const values = { name: 'SCRIPT', device: 'DEVICE', organization: 'CUSTOMER', devices: 12, organizations: 3, runAs: 'SYSTEM' };
    for (const [key, held] of [
      ['questionDevice', ['SCRIPT', 'DEVICE', 'SYSTEM']],
      ['questionDeviceOf', ['SCRIPT', 'DEVICE', 'CUSTOMER', 'SYSTEM']],
      ['questionOrganizations', ['SCRIPT', '12', '3', 'SYSTEM']],
    ] as const) {
      const text = t(`scriptExecutionModal.confirm.${key}`, values);
      for (const value of held) expect(text).toContain(value);
      expect(text).not.toMatch(/\{\{/);
    }
  });
});
