import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { DeviceListQuery, FilterCondition, FilterConditionGroup } from '@breeze/shared';

import { i18n } from '../../../lib/i18n';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { FACTS_URL, factsNamed, factsNotFound, filterHash, securityStatusFixture } from '../../security/securityTestFixtures';
import { DeviceListView } from '../list/DeviceListView';
import { json, serveDeviceList, summary } from '../list/deviceListTestKit';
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

/** Read from the report's JSON: filters of the projection, not facts every list has. Key, column id, name. */
const PAGE_FIELDS = [
  ['encryptionStatus', 'Encryption', 'encrypted'],
  ['encryptionMethod', 'Encryption method', 'bitlocker'],
  ['passwordPolicyCompliant', 'Password policy', true],
  ['localAccounts', 'Local accounts', 3],
  ['adminAccounts', 'Admin accounts', 2],
] as const;
const SECURITY_STATUS = [{ name: 'securityStatus', args: {} }];
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
const addField = (name: string) => screen.queryByTestId(`filter-add-field-securityStatus.${name}`);
/** A server whose group rules take the family's facts. */
const factsInRules = (url: string): Response | undefined => (url === FACTS_URL
  ? json({ families: { security: { list: true, group: true } }, searchAlso: [], limits: { projections: 3, exportProjectionColumns: 24, classAllSort: true } })
  : undefined);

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

it('a list that does not read the projection offers no filter on its page fields; one that shows a security column does', async () => {
  const server = await open('', factsNamed);
  await settle();
  fireEvent.click(screen.getByTestId('filter-more-button'));
  expect(addField('firewallEnabled')).toBeInTheDocument();
  for (const [name] of PAGE_FIELDS) expect(addField(name), name).toBeNull();
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });

  fireEvent.click(screen.getByTestId(`${LIST}-columns-trigger`));
  fireEvent.click(within(screen.getByTestId(`${LIST}-columns-option-firewallEnabled`)).getByRole('checkbox'));
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  await waitFor(() => expect(server.queries.at(-1)?.include).toEqual(SECURITY_STATUS));
  await settle();
  if (!addField('firewallEnabled')) fireEvent.click(screen.getByTestId('filter-more-button'));
  for (const [name, label] of PAGE_FIELDS) expect(addField(name), name).toHaveTextContent(label);
});

it.each(PAGE_FIELDS)('a request that filters by %s, or sorts by it, reads the projection, whatever columns are shown', async (name, label, value) => {
  const condition: FilterCondition = { field: `securityStatus.${name}`, operator: 'equals', value };
  const server = await open(filterHash(condition), factsNamed);
  await settle();
  expect(server.queries).toEqual([expect.objectContaining({ include: SECURITY_STATUS, filter: { operator: 'AND', conditions: [condition] } })]);
  expect(screen.getByTestId(`filter-chip-securityStatus.${name}`)).toHaveTextContent(label);
  cleanup();
  forgetDeviceFacts();
  const sorted = await open(`#sort=securityStatus.${name}.desc`, factsNamed);
  await settle();
  expect(sorted.queries).toEqual([expect.objectContaining({ include: SECURITY_STATUS, sort: { key: `securityStatus.${name}`, dir: 'desc' } })]);
});

it.each(PAGE_FIELDS)('showing the column of %s alone reads the projection', async (name) => {
  window.localStorage.setItem('breeze.list.u1.facts.security.test', JSON.stringify({ v: 1, pageSize: 50, columns: ['hostname', name].map((id) => ({ id, visible: true })) }));
  const server = await open('', factsNamed);
  await settle();
  expect(server.queries).toEqual([expect.objectContaining({ include: SECURITY_STATUS })]);
});

it.each(PAGE_FIELDS)('a filter by %s is never saved as a device group, also where rules take the facts, and says why', async (name, _label, value) => {
  const saveButton = async (...conditions: Array<FilterCondition | FilterConditionGroup>) => {
    await open(filterHash(...(conditions as FilterCondition[])), factsInRules);
    await settle();
    fireEvent.click(screen.getByTestId('device-group-menu-button'));
    return screen.findByTestId('device-group-menu-save-as-group');
  };
  const condition: FilterCondition = { field: `securityStatus.${name}`, operator: 'equals', value };
  // Beside a fact, and inside a nested group.
  for (const entry of [condition, { operator: 'OR', conditions: [FIREWALL_OFF, condition] } as FilterConditionGroup]) {
    const button = await saveButton(FIREWALL_OFF, entry);
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', i18n.t('devices:deviceGroupMenu.saveAsGroupPageFields'));
    cleanup();
    forgetDeviceFacts();
  }
  expect(await saveButton(FIREWALL_OFF)).toBeEnabled();
});

it('class All is not sorted by a page field, also where it is by a fact', async () => {
  const sortOf = async (name: string) => {
    const server = await open(`#class=all&sort=securityStatus.${name}.asc`, factsInRules);
    await settle();
    const { sort } = server.queries.at(-1)!;
    cleanup();
    forgetDeviceFacts();
    return sort?.key;
  };
  expect(await sortOf('firewallEnabled')).toBe('securityStatus.firewallEnabled');
  for (const [name] of PAGE_FIELDS) expect(await sortOf(name), name).toBeUndefined();
});

it('an older server is not asked for a page field: the link holds the list and names the field', async () => {
  window.history.replaceState(null, '', `/devices${filterHash(UNENCRYPTED)}`);
  const server = serveDeviceList(fetchMock, () => ({ rows: [], total: 0 }), factsNotFound);
  render(<DeviceListView listId="facts.security.test" context={{ scope: 'all' }} handlers={{}} messagingEnabled={false} defaultColumns={['hostname']} />);
  await settle();
  expect(server.queries).toEqual([]);
  expect(document.body).toHaveTextContent(i18n.t('common:filterBar.unknownField', { field: 'Encryption' }));
});

it('a list that shows the security columns offers the encryption method as a choice, by the names the column shows', async () => {
  const server = await open('#show=security', factsNamed);
  await waitFor(() => expect(header('Firewall')).not.toBeNull());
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
