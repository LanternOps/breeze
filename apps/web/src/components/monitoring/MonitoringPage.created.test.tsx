import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { NetworkAssetListRow } from '@breeze/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { listPreferencesStorageKey } from '../shared/list/useListPreferences';
import { answerNetworkAssets, asset, ORG } from './networkAssetTestServer';

// #11824: a manual asset starts unmonitored and was never seen, so the list as
// it stands can hide it. After a create the page shows it as the first row.
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/listPreferences', () => ({ saveListPreferences: vi.fn((_id: string, prefs: unknown) => Promise.resolve(prefs)) }));
let rows: NetworkAssetListRow[];
let added = 0;
vi.mock('../devices/AddNetworkAssetModal', () => ({
  default: ({ onCreated, onClose }: { onCreated?: (id: string) => void; onClose: () => void }) => (
    <button
      type="button"
      data-testid="stand-in-created"
      onClick={() => {
        added += 1;
        const fresh = { monitoring: 'none', collection: 'not_configured', snmp: null, lastSeenAt: null, firstSeenAt: `2026-12-29T0${added}:00:00Z` } as const;
        rows = [...rows, asset(`new-${added}`, fresh)];
        onCreated?.(`new-${added}`);
        onClose();
      }}
    >
      created
    </button>
  ),
}));
vi.mock('../monitors/NetworkMonitorList', () => ({ default: () => null }));
vi.mock('../snmp/SNMPTemplateList', () => ({ default: () => null }));
vi.mock('../snmp/SNMPTemplateEditor', () => ({ default: () => null }));

import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import MonitoringPage from './MonitoringPage';

const rowIds = () => screen.queryAllByTestId(/^network-assets-table-row-/).map((tr) => tr.getAttribute('data-focus-row'));
const listReads = () => vi.mocked(fetchWithAuth).mock.calls.map(([url]) => String(url)).filter((url) => /^\/network\/assets(\?|$)/.test(url));
const create = () => fireEvent.click(screen.getByTestId('stand-in-created'));

beforeEach(() => {
  added = 0;
  rows = Array.from({ length: 70 }, (_, i) => asset(`old-${String(i).padStart(2, '0')}`));
  window.localStorage.clear();
  useAuthStore.setState({ user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] } } as never);
  useOrgStore.setState({ currentOrgId: ORG, allOrgs: false, error: null, organizationsLoaded: true, organizations: [{ id: ORG, name: 'Contoso' }] } as never);
  vi.mocked(fetchWithAuth).mockReset();
  vi.mocked(fetchWithAuth).mockImplementation(async (url) => {
    const { status, body } = answerNetworkAssets(rows, String(url)) ?? { status: 200, body: {} };
    return { ok: status < 400, status, json: async () => body } as unknown as Response;
  });
});

describe('MonitoringPage — after Add network asset (#11824)', () => {
  it('on page 3 in another order, with a filter that would hide it: the first row', async () => {
    window.history.pushState({}, '', '/monitoring#add-network-asset&type=switch&q=old&sort=name.asc&size=25&page=3');
    render(<MonitoringPage />);
    await waitFor(() => expect(rowIds()).toHaveLength(20));
    const before = listReads().length;

    create();
    await waitFor(() => expect(rowIds()[0]).toBe('new-1'));
    expect(listReads()).toHaveLength(before + 1);
    expect(window.location.hash).toBe('#assets&size=25&all=1&sort=lastSeen.desc');
    expect(screen.getByTestId('monitoring-assets-show-all')).toHaveAttribute('aria-pressed', 'true');

    // And again for the next one, with the address as the first left it.
    create();
    await waitFor(() => expect(rowIds()[0]).toBe('new-2'));
  });

  it('over an order the person saved', async () => {
    window.localStorage.setItem(listPreferencesStorageKey('u1', 'network-assets.monitoring'), JSON.stringify({
      v: 1, columns: [{ id: 'name', visible: true }], pageSize: 50, sort: { key: 'name', dir: 'asc' },
    }));
    window.history.pushState({}, '', '/monitoring#assets');
    render(<MonitoringPage />);
    await waitFor(() => expect(rowIds()[0]).toBe('old-00'));
    create();
    await waitFor(() => expect(rowIds()[0]).toBe('new-1'));
  });
});
