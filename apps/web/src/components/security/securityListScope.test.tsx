import type React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceListQuery } from '@breeze/shared';

import '@/lib/i18n';
import { json, serveDeviceList, summary, uuid } from '../devices/list/deviceListTestKit';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';

// #14434: the security pages list agent devices only, whatever the org's
// manual or network assets or a stale class in the URL say. #14436: "Not
// reported" is one of the page's status choices, not a second filter.

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
vi.mock('@/lib/downloadBlob', () => ({ downloadBlob: vi.fn() }));
vi.mock('./RecoveryKeysPanel', () => ({ default: () => null }));

import EncryptionPage from './EncryptionPage';
import FirewallPage from './FirewallPage';
import PasswordPolicyPage from './PasswordPolicyPage';
import AntivirusPage from './AntivirusPage';
import AdminAuditPage from './AdminAuditPage';
import { countsAnswer, countsCalls, securityStatusFixture } from './securityTestFixtures';

const fetchMock = vi.mocked(fetchWithAuth);
const ORG_A = 'org-a';
const NOT_REPORTED = { field: 'securityStatus.reported', operator: 'equals', value: false };

interface Page {
  name: string;
  Component: React.ComponentType;
  list: string;
  /** A status quick filter's label and its condition. */
  status: { label: string; condition: Record<string, unknown> };
  /** The page has this one status chip; every other page has several. */
  oneChip?: true;
}

const PAGES: Page[] = [
  { name: 'Encryption', Component: EncryptionPage, list: 'encryption-list', status: { label: 'Encrypted', condition: { field: 'securityStatus.encryptionStatus', operator: 'equals', value: 'encrypted' } } },
  { name: 'Firewall', Component: FirewallPage, list: 'firewall-list', status: { label: 'Enabled', condition: { field: 'securityStatus.firewallEnabled', operator: 'equals', value: true } } },
  { name: 'Password policy', Component: PasswordPolicyPage, list: 'password-policy-list', status: { label: 'Compliant', condition: { field: 'securityStatus.passwordPolicyCompliant', operator: 'equals', value: true } } },
  { name: 'Antivirus', Component: AntivirusPage, list: 'antivirus-list', status: { label: 'Protected', condition: { field: 'securityStatus.antivirusStatus', operator: 'equals', value: 'protected' } } },
  { name: 'Admin audit', Component: AdminAuditPage, list: 'admin-audit-list', status: { label: 'More than 2 administrators', condition: { field: 'securityStatus.adminAccounts', operator: 'greaterThan', value: 2 } }, oneChip: true },
];

const rows = () => [1, 2, 3].map((n) => summary(n, { orgId: ORG_A, orgName: 'Alpha Org', projections: { securityStatus: securityStatusFixture() } }));

function serve() {
  return serveDeviceList(
    fetchMock,
    () => ({ rows: rows(), total: 300, classCounts: { agent: 14, network: 0, manual: 2 } }),
    (url, body) => {
      const counts = countsAnswer({})(url, body);
      if (counts) return counts;
      if (url === '/devices/query/targets') {
        const b = body as { countOnly?: boolean; actions?: string[] };
        if (b.countOnly) return json({ counts: Object.fromEntries((b.actions ?? []).map((id) => [id, { eligible: 300, overCap: false, blockReason: null }])) });
        return json({ eligibleIds: [uuid(1)], eligibleCount: 1, maxTargets: 500, overCap: false, blockReason: null, skipped: {}, deviceReportedFields: [] });
      }
      if (url === '/devices/query/export') return new Response('Device\r\nhost-1\r\n', { status: 200, headers: { 'Content-Type': 'text/csv' } });
      return json({ data: [] });
    },
  );
}

beforeEach(() => {
  fetchMock.mockReset();
  window.localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [{ id: ORG_A, name: 'Alpha Org' }] } as never);
});

describe.each(PAGES)('$name page: agent devices only (#14434)', ({ Component, list }) => {
  it('draws no class segment although the organization has manual assets, and the list asks for agents', async () => {
    window.history.replaceState(null, '', '/security');
    const server = serve();
    render(<Component />);
    await screen.findByTestId(`${list}-table`);
    expect(screen.queryByTestId('device-class-segment')).toBeNull();
    expect(server.queries.every((q) => q.class === 'agent')).toBe(true);
  });

  it('a class in the URL does not widen the list, the tiles or "all matching"', async () => {
    window.history.replaceState(null, '', '/security#class=all');
    const server = serve();
    render(<Component />);
    await screen.findByTestId(`${list}-table`);
    expect(screen.queryByTestId('device-class-segment')).toBeNull();
    await waitFor(() => expect(countsCalls(server).length).toBeGreaterThan(0));
    expect(server.queries.every((q) => q.class === 'agent')).toBe(true);
    expect(countsCalls(server).every((c) => c.query.class === 'agent')).toBe(true);

    fireEvent.click(await screen.findByTestId(`${list}-table-select-page`));
    fireEvent.click(await screen.findByTestId(`${list}-select-all-matching`));
    const runScript = await screen.findByTestId(`${list}-bulk-action-run-script`);
    await waitFor(() => expect(runScript).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(runScript);
    await screen.findByTestId(`${list}-matching-confirm`);
    const targets = server.calls.filter((c) => c.url === '/devices/query/targets').map((c) => c.body as { query: DeviceListQuery });
    expect(targets.length).toBeGreaterThan(0);
    expect(targets.every((b) => b.query.class === 'agent')).toBe(true);
  });

  it('the export of everything matching asks for agents too', async () => {
    window.history.replaceState(null, '', '/security#class=all');
    const server = serve();
    render(<Component />);
    await screen.findByTestId(`${list}-table`);
    fireEvent.click(screen.getByTestId(`${list}-export`));
    fireEvent.click(await screen.findByTestId(`${list}-export-matching`));
    await waitFor(() => expect(server.calls.some((c) => c.url === '/devices/query/export')).toBe(true));
    const exported = server.calls.filter((c) => c.url === '/devices/query/export').map((c) => c.body as { query: DeviceListQuery });
    expect(exported.every((b) => b.query.class === 'agent')).toBe(true);
  });
});

describe.each(PAGES)('$name page: Not reported is one status choice (#14436)', ({ Component, status }) => {
  const chip = (name: string) => within(screen.getByTestId('quick-add-chips')).getByRole('button', { name });
  const only = (condition: Record<string, unknown>) => ({ operator: 'AND', conditions: [condition] });

  it('replaces the status filter, and the status filter replaces it', async () => {
    window.history.replaceState(null, '', '/security');
    const server = serve();
    const { list } = PAGES.find((p) => p.Component === Component)!;
    render(<Component />);
    await screen.findByTestId(`${list}-table`);
    const last = () => server.queries[server.queries.length - 1]!;

    fireEvent.click(chip(status.label));
    await waitFor(() => expect(last().filter).toEqual(only(status.condition)));
    fireEvent.click(chip('Not reported'));
    await waitFor(() => expect(last().filter).toEqual(only(NOT_REPORTED)));
    expect(chip(status.label)).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(chip(status.label));
    await waitFor(() => expect(last().filter).toEqual(only(status.condition)));
    expect(chip('Not reported')).toHaveAttribute('aria-pressed', 'false');
    // A chip on another field (the operating system) stays beside it.
    fireEvent.click(chip('Windows'));
    fireEvent.click(chip('Not reported'));
    await waitFor(() => expect(last().filter?.conditions).toEqual([{ field: 'osType', operator: 'equals', value: 'windows' }, NOT_REPORTED]));
  });
});


describe.each(PAGES)('$name page: chip sequences never leave a filter that matches nothing (#14446)', ({ Component, list, status, oneChip }) => {
  const chips = () => within(screen.getByTestId('quick-add-chips'));
  const chip = (name: string) => chips().getByRole('button', { name });
  const statusChipNames = () =>
    chips().getAllByRole('button').map((b) => b.textContent ?? '').filter((n) => !/^(Windows|macOS|Linux|Not reported)$/.test(n));

  it('every status chip, then Not reported, sends Not reported alone', async () => {
    window.history.replaceState(null, '', '/security');
    const server = serve();
    render(<Component />);
    await screen.findByTestId(`${list}-table`);
    const last = () => server.queries[server.queries.length - 1]!;
    const names = statusChipNames();
    expect(names).toContain(status.label);
    if (oneChip) expect(names).toHaveLength(1);
    else expect(names.length).toBeGreaterThan(1);
    for (const name of names) fireEvent.click(chip(name));
    fireEvent.click(chip('Not reported'));
    await waitFor(() => expect(last().filter).toEqual({ operator: 'AND', conditions: [NOT_REPORTED] }));
  });

  it('Not reported, then every status chip, sends the last chip without it', async () => {
    window.history.replaceState(null, '', '/security');
    const server = serve();
    render(<Component />);
    await screen.findByTestId(`${list}-table`);
    const last = () => server.queries[server.queries.length - 1]!;
    fireEvent.click(chip('Not reported'));
    for (const name of statusChipNames()) {
      fireEvent.click(chip(name));
      await waitFor(() => expect(chip(name)).toHaveAttribute('aria-pressed', 'true'));
    }
    await waitFor(() => expect(JSON.stringify(last().filter)).not.toContain('securityStatus.reported'));
  });
});

describe('Encryption page: chip-to-chip switching (#14446)', () => {
  const chip = (name: string) => within(screen.getByTestId('quick-add-chips')).getByRole('button', { name });
  const ESCROWED = { field: 'securityStatus.recoveryKeyEscrowed', operator: 'equals', value: true };
  const NOT_UNENCRYPTED = { field: 'securityStatus.encryptionStatus', operator: 'notEquals', value: 'unencrypted' };
  const NOT_LINUX = { field: 'osType', operator: 'notEquals', value: 'linux' };
  const sorted = (conditions: unknown[] | undefined) =>
    [...(conditions ?? [])].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

  async function open() {
    window.history.replaceState(null, '', '/security');
    const server = serve();
    render(<EncryptionPage />);
    await screen.findByTestId('encryption-list-table');
    return { last: () => server.queries[server.queries.length - 1]! };
  }

  it('Key missing, Key escrowed, Not reported keeps the escrowed key (no report needed) and drops the rest', async () => {
    const { last } = await open();
    fireEvent.click(chip('Key missing'));
    fireEvent.click(chip('Key escrowed'));
    await waitFor(() => expect(last().filter).toEqual({ operator: 'AND', conditions: [ESCROWED] }));
    fireEvent.click(chip('Not reported'));
    await waitFor(() => expect(sorted(last().filter?.conditions)).toEqual(sorted([ESCROWED, NOT_REPORTED])));
  });

  it('Key missing, Not reported sends Not reported alone', async () => {
    const { last } = await open();
    fireEvent.click(chip('Key missing'));
    fireEvent.click(chip('Not reported'));
    await waitFor(() => expect(last().filter).toEqual({ operator: 'AND', conditions: [NOT_REPORTED] }));
  });

  it('switching away from Key missing leaves the OS the user chose and drops what Key missing added', async () => {
    const { last } = await open();
    fireEvent.click(chip('Windows'));
    fireEvent.click(chip('Key missing'));
    await waitFor(() => expect(last().filter?.conditions).toContainEqual(NOT_LINUX));
    fireEvent.click(chip('Key escrowed'));
    await waitFor(() => expect(sorted(last().filter?.conditions)).toEqual(sorted([{ field: 'osType', operator: 'equals', value: 'windows' }, ESCROWED])));
    expect(JSON.stringify(last().filter)).not.toContain(NOT_UNENCRYPTED.operator);
  });
});
