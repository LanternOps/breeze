import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { DeviceListQuery, FilterCondition } from '@breeze/shared';

import '../../../lib/i18n';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { factsNamed, factsNotFound, filterHash, securityStatusFixture } from '../../security/securityTestFixtures';
import { DeviceListView } from '../list/DeviceListView';
import { serveDeviceList, summary } from '../list/deviceListTestKit';
import { forgetDeviceFacts } from './useDeviceFacts';

// The real security family on a list that is not a security page (#15690).

vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../deviceAttentionCounts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../deviceAttentionCounts')>()),
  useDeviceAttentionCounts: vi.fn(() => () => ({ state: 'loading' })),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const LIST = 'devices-list-v2';
const COLUMNS = ['Antivirus status', 'Firewall', 'Encryption', 'Password policy'];
const UNENCRYPTED: FilterCondition = { field: 'securityStatus.encryptionStatus', operator: 'equals', value: 'unencrypted' };
const FIREWALL_OFF: FilterCondition = { field: 'securityStatus.firewallEnabled', operator: 'equals', value: false };

const header = (name: string) => screen.queryByRole('columnheader', { name: new RegExp(`^${name}$`) });

async function open(hash: string, facts: (url: string) => Response | undefined) {
  window.history.replaceState(null, '', `/devices${hash}`);
  const status = securityStatusFixture({ firewallEnabled: false, encryptionStatus: 'unencrypted', passwordPolicyCompliant: null });
  const rows = (query: DeviceListQuery) => [summary(1, query.include ? { projections: { securityStatus: status } } : {})];
  const server = serveDeviceList(fetchMock, (query) => ({ rows: rows(query), total: 1 }), facts);
  render(<DeviceListView listId="facts.security.test" context={{ scope: 'all' }} handlers={{}} messagingEnabled={false} defaultColumns={['hostname', 'status']} />);
  await screen.findAllByText('host-1');
  return server;
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  forgetDeviceFacts();
  window.localStorage.clear();
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
});

it('show=security puts the facts beside any list\'s own columns, and two facts filter together', async () => {
  const server = await open(`${filterHash(UNENCRYPTED, FIREWALL_OFF)}&show=security&sort=securityStatus.firewallEnabled.asc`, factsNamed);
  await waitFor(() => expect(header('Firewall')).not.toBeNull());
  for (const name of COLUMNS) expect(header(name), name).not.toBeNull();
  expect(server.queries.at(-1)).toMatchObject({
    include: [{ name: 'securityStatus', args: {} }],
    filter: { operator: 'AND', conditions: [UNENCRYPTED, FIREWALL_OFF] },
    sort: { key: 'securityStatus.firewallEnabled', dir: 'asc' },
  });
  const table = screen.getByTestId(`${LIST}-table`);
  expect(table).toHaveTextContent('Protected');
  expect(table).toHaveTextContent('Unencrypted');
  expect(table).toHaveTextContent('Off');
  expect(table).toHaveTextContent('Unknown');
});

it('a list that no link or person gave the facts offers them and reads none', async () => {
  const server = await open('', factsNamed);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  expect(header('Firewall')).toBeNull();
  expect(server.queries).toHaveLength(1);
  expect(server.queries[0]).not.toHaveProperty('include');
  fireEvent.click(screen.getByTestId(`${LIST}-columns-trigger`));
  expect(screen.getByTestId(`${LIST}-columns-option-firewallEnabled`)).toHaveTextContent('Firewall');
  expect(screen.getByTestId(`${LIST}-columns-option-threatsDetected`)).toBeInTheDocument();
});

it('an older server leaves the list as it was: no fact is offered or asked for', async () => {
  const server = await open('', factsNotFound);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  expect(server.queries).toHaveLength(1);
  expect(server.queries[0]).not.toHaveProperty('include');
  fireEvent.click(screen.getByTestId(`${LIST}-columns-trigger`));
  expect(screen.queryByTestId(`${LIST}-columns-option-firewallEnabled`)).toBeNull();
  fireEvent.click(screen.getByTestId('filter-more-button'));
  expect(screen.queryByTestId('filter-add-field-securityStatus.firewallEnabled')).toBeNull();
});

it('any list offers the encryption method as a choice, by the names the column shows', async () => {
  const server = await open('', factsNamed);
  fireEvent.click(await screen.findByTestId('filter-more-button'));
  fireEvent.click(await screen.findByTestId('filter-add-field-securityStatus.encryptionMethod'));
  await waitFor(() => expect(server.queries.at(-1)?.filter).toEqual({
    operator: 'AND', conditions: [{ field: 'securityStatus.encryptionMethod', operator: 'equals', value: 'bitlocker' }],
  }));
  const chip = await screen.findByTestId('filter-chip-securityStatus.encryptionMethod');
  expect(chip).toHaveTextContent('Encryption method is BitLocker');
  fireEvent.click(chip);
  const select = await screen.findByTestId('value-enum-select');
  expect([...select.querySelectorAll('option')].map((option) => option.textContent)).toEqual(['BitLocker', 'FileVault', 'LUKS', 'ZFS', 'None', 'Unknown']);
});
