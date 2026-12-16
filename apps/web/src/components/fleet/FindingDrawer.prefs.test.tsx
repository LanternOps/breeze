import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LIST_ID_PATTERN } from '@breeze/shared';

import '@/lib/i18n';
import { json, serveDeviceList, summary } from '../devices/list/deviceListTestKit';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { showToast } from '../shared/Toast';
import type { FleetFindingDetail } from '@/services/fleetFindings';

// The members list's preference save, unmocked: the request goes out through
// `saveListPreferences` and the fake server validates the list id as the API
// does (`PATCH /users/me/preferences/lists/:listId`).

const { getFindingMock } = vi.hoisted(() => ({ getFindingMock: vi.fn() }));
vi.mock('@/services/fleetFindings', () => ({
  listFindings: vi.fn(),
  getFinding: getFindingMock,
  patchFinding: vi.fn(),
}));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import FindingDrawer from './FindingDrawer';

const fetchMock = vi.mocked(fetchWithAuth);
const FINDING = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG = '11111111-1111-4111-8111-111111111111';
const PREFS_PATH = '/users/me/preferences/lists/';

beforeEach(() => {
  fetchMock.mockReset();
  vi.mocked(showToast).mockReset();
  getFindingMock.mockResolvedValue({
    id: FINDING, orgId: ORG, orgName: 'Alpha Org', kind: 'reliability_offenders', semanticKey: 'crash_loop',
    status: 'open', severity: 'error', title: 'Repeat crashers', summary: null, evidence: {}, deviceCount: 1,
    revision: 1, firstSeenAt: '2026-12-01T10:00:00.000Z', lastSeenAt: '2026-12-10T10:00:00.000Z',
    acknowledgedAt: null, acknowledgedBy: null, dismissedAt: null, dismissedBy: null, dismissNotes: null,
    resolvedAt: null, resolutionReason: null, members: [], runs: [],
  } as FleetFindingDetail);
  window.history.replaceState(null, '', `/fleet#${FINDING}`);
  window.localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [{ id: ORG, name: 'Alpha Org' }] } as never);
});

describe('FindingDrawer members preferences', () => {
  it('saves a sort under the lowercase list id, and the server takes it', async () => {
    const rows = [summary(1, {
      orgId: ORG, orgName: 'Alpha Org',
      projections: { fleetFinding: { member: true, sourceKind: 'device_reliability', firstSeenAt: null, lastSeenAt: null } },
    })];
    const server = serveDeviceList(fetchMock, () => ({ rows, total: rows.length }), (url, body) => {
      if (url.startsWith(PREFS_PATH)) {
        const listId = decodeURIComponent(url.slice(PREFS_PATH.length));
        return LIST_ID_PATTERN.test(listId) ? json({ data: body }) : json({ error: 'Invalid list id' }, 400);
      }
      return json({ data: [] });
    });
    render(<FindingDrawer findingId={FINDING} onClose={vi.fn()} />);
    const table = await screen.findByTestId('finding-members-list-table');
    const header = within(table).getByRole('columnheader', { name: /^Source/ });
    fireEvent.click(within(header).getByRole('button'));

    await waitFor(() => expect(server.calls.some((c) => c.url.startsWith(PREFS_PATH))).toBe(true), { timeout: 3_000 });
    const saves = server.calls.filter((c) => c.url.startsWith(PREFS_PATH));
    expect(saves.map((c) => c.url)).toEqual([`${PREFS_PATH}fleet.finding-members`]);
    expect(saves[0]!.body).toMatchObject({ sort: { key: 'fleetFinding.sourceKind', dir: 'asc' } });
    // Control for the server above: the save was not refused.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(vi.mocked(showToast).mock.calls.filter(([arg]) => (arg as { type?: string }).type === 'error')).toEqual([]);
  });
});
