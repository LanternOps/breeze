import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceSummary } from '@breeze/shared';

import '@/lib/i18n';
import { json, serveDeviceList, summary, uuid } from '../devices/list/deviceListTestKit';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';

// The compliance tab narrowed to the devices missing one patch (F13).

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import { PatchComplianceDeviceList } from './PatchComplianceDeviceList';

const fetchMock = vi.mocked(fetchWithAuth);
const LIST = 'patch-compliance-list';
const PATCH = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const LOCK = (id: string) => ({ field: 'patch.missing', operator: 'equals', value: id });

const device = (n: number): DeviceSummary =>
  summary(n, {
    orgId: 'org-a', orgName: 'Alpha Org',
    projections: { patch: {
      pending: 1, approved: 1, awaitingApproval: 0, failed: 0, critical: 0, important: 0, os: 1, thirdParty: 0,
      staleImages: 0, compliant: false, installable: true, lastInstalledAt: null, lastScannedAt: null, lastActivity: null,
    } },
  });

function serve(opts: { rows?: DeviceSummary[]; total?: number; patch?: (id: string) => Response; other?: (url: string, body: unknown) => Response | undefined } = {}) {
  const rows = opts.rows ?? [device(1), device(2)];
  return serveDeviceList(fetchMock, () => ({ rows, total: opts.total ?? rows.length }), (url, body) => {
    const own = opts.other?.(url, body);
    if (own) return own;
    const detail = /^\/patches\/([0-9a-f-]{36})$/.exec(url);
    if (detail) return opts.patch?.(detail[1]!) ?? json({ id: detail[1], title: detail[1] === PATCH ? 'Edge 131' : 'Chrome 140' });
    if (url.startsWith('/patches/compliance')) {
      return json({ data: { totalDevices: 9, compliantDevices: 4, devicePercent: 44,
        deviceCounts: { all: 9, compliant: 4, needsPatches: 5, failed: 2, critical: 3, reboot: 1, thirdParty: 2 },
        outstandingTotals: { critical: 3, approved: 2, unapproved: 3, failed: 1 }, devices: [] } });
    }
    return json({ data: [] });
  });
}

const open = (hash: string) => window.history.replaceState(null, '', `/patches${hash}`);
const follow = (hash: string) => act(() => {
  open(hash);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
});
const last = (server: ReturnType<typeof serve>) => server.queries[server.queries.length - 1];
const section = () => screen.getByTestId('missing-patch');

beforeEach(() => {
  fetchMock.mockReset();
  window.localStorage.clear();
  open('');
  useAuthStore.setState({ user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] } } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [{ id: 'org-a', name: 'Alpha Org' }, { id: 'org-b', name: 'Beta Org' }] } as never);
});

describe('the compliance list for one patch', () => {
  it('lists the devices missing the patch in the address, and names the patch above the list', async () => {
    open(`#compliance&patch=${PATCH}`);
    const server = serve();
    render(<PatchComplianceDeviceList ringId={null} />);
    await screen.findByTestId(`${LIST}-table`);
    // Never a first read without the filter.
    for (const query of server.queries) expect(query.filter).toEqual({ operator: 'AND', conditions: [LOCK(PATCH)] });
    expect(server.queries[0].include).toEqual([{ name: 'patch', args: {} }]);
    await waitFor(() => expect(within(section()).getByRole('heading').textContent).toBe('Devices missing Edge 131'));
    // "Install patches" installs what is approved; the named patch may not be.
    expect(section().textContent).toContain('This patch is installed only if it is approved.');
    const position = section().compareDocumentPosition(screen.getByTestId(`${LIST}-table`));
    expect(position & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The field exists in this list only: no link that would drop the filter.
    expect(screen.queryByTestId(`${LIST}-open-in-devices`)).toBeNull();
  });

  it('does not offer fleet totals as counts of the narrowed list', async () => {
    open(`#compliance&patch=${PATCH}`);
    serve();
    render(<PatchComplianceDeviceList ringId={null} />);
    await screen.findByTestId(`${LIST}-table`);
    await waitFor(() => expect(within(section()).getByRole('heading').textContent).toContain('Edge 131'));
    expect(screen.getByTestId(`${LIST}-filters`).textContent?.replace('3rd', '').replace('Edge 131', '')).not.toMatch(/\d/);
  });

  it.each(['section', 'chip'])('removing the filter in the %s shows every device and leaves the address', async (where) => {
    open(`#compliance&patch=${PATCH}&ring=11111111-1111-4111-8111-111111111111`);
    const server = serve();
    render(<PatchComplianceDeviceList ringId="11111111-1111-4111-8111-111111111111" />);
    await screen.findByTestId(`${LIST}-table`);
    fireEvent.click(where === 'section'
      ? within(section()).getByRole('button', { name: 'Show all devices' })
      : within(screen.getByTestId(`${LIST}-preset`)).getByRole('button'));
    await waitFor(() => expect(last(server).filter).toBeUndefined());
    expect(window.location.hash).toMatch(/^#compliance&ring=11111111-1111-4111-8111-111111111111(&devices\.|$)/);
    expect(window.location.hash).not.toContain('patch=');
    expect(screen.queryByTestId('missing-patch')).toBeNull();
    // The control that had focus is gone: focus stays with the list.
    expect(document.activeElement).toBe(screen.getByTestId('patch-compliance-devices'));
  });

  it('follows a link to another patch while the tab is open, and drops what was selected', async () => {
    open(`#compliance&patch=${PATCH}`);
    const server = serve();
    render(<PatchComplianceDeviceList ringId={null} />);
    await screen.findByTestId(`${LIST}-table`);
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-agent:${uuid(1)}`));
    fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-patch-install`));
    await screen.findByTestId('confirm-fleet-action');
    follow(`#compliance&patch=${OTHER}`);
    await waitFor(() => expect(last(server).filter).toEqual({ operator: 'AND', conditions: [LOCK(OTHER)] }));
    expect(screen.queryByTestId('confirm-fleet-action')).toBeNull();
    expect(screen.queryByTestId(`${LIST}-bulk`)).toBeNull();
    await waitFor(() => expect(within(section()).getByRole('heading').textContent).toBe('Devices missing Chrome 140'));
    await waitFor(() => expect(document.activeElement).toBe(within(section()).getByRole('heading')));
  });

  it('"all matching" and the export ask for the narrowed list', async () => {
    open(`#compliance&patch=${PATCH}`);
    const bodies: Array<{ url: string; body: any }> = [];
    serve({ total: 300, other: (url, body) => {
      if (url !== '/devices/query/targets') return undefined;
      bodies.push({ url, body });
      return (body as { countOnly?: boolean }).countOnly
        ? json({ counts: { 'patch-scan': { eligible: 300, overCap: false, blockReason: null }, 'patch-install': { eligible: 3, overCap: false, blockReason: null } } })
        : json({ eligibleIds: [uuid(1)], eligibleCount: 1, maxTargets: 500, overCap: false, blockReason: null, skipped: {}, deviceReportedFields: ['patch.missing'] });
    } });
    render(<PatchComplianceDeviceList ringId={null} />);
    await screen.findByTestId(`${LIST}-table`);
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-page`));
    fireEvent.click(await screen.findByTestId(`${LIST}-select-all-matching`));
    await waitFor(() => expect(screen.getByTestId(`${LIST}-bulk-action-patch-install`)).toBeEnabled());
    fireEvent.click(screen.getByTestId(`${LIST}-bulk-action-patch-install`));
    await waitFor(() => expect(bodies.length).toBeGreaterThan(1));
    for (const { body } of bodies) {
      expect(body.query.filter).toEqual({ operator: 'AND', conditions: [LOCK(PATCH)] });
      expect(body.query.include).toEqual([{ name: 'patch', args: {} }]);
    }
    // The confirmation names the field in words.
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(dialog.textContent).toContain('Missing patch'));
    expect(dialog.textContent).not.toContain('patch.missing');
  });

  it('says in its own words that no device is missing the patch any more', async () => {
    open(`#compliance&patch=${PATCH}`);
    serve({ rows: [] });
    render(<PatchComplianceDeviceList ringId={null} />);
    expect(await screen.findByText('No device is missing this patch any more.')).toBeTruthy();
  });

  it('names the organization in the header, and says when none of its devices is missing the patch', async () => {
    open(`#compliance&patch=${PATCH}`);
    useOrgStore.setState({ currentOrgId: 'org-b', allOrgs: false } as never);
    const server = serve({ rows: [] });
    render(<PatchComplianceDeviceList ringId={null} />);
    expect(await screen.findByText('No device of Beta Org is missing this patch.')).toBeTruthy();
    expect(server.queries[0].scope).toEqual({ orgIds: ['org-b'] });
    expect(section().textContent).toContain('Only devices of Beta Org are listed');
    act(() => useOrgStore.setState({ currentOrgId: 'org-a' } as never));
    await waitFor(() => expect(section().textContent).toContain('Only devices of Alpha Org are listed'));
    await waitFor(() => expect(last(server).scope).toEqual({ orgIds: ['org-a'] }));
    expect(last(server).filter).toEqual({ operator: 'AND', conditions: [LOCK(PATCH)] });
  });

  it('a patch that does not exist lists nothing and says so', async () => {
    open(`#compliance&patch=${PATCH}`);
    serve({ rows: [], patch: () => json({ error: 'Patch not found' }, 404) });
    render(<PatchComplianceDeviceList ringId={null} />);
    expect(await screen.findByText('This patch no longer exists, or none of your devices has reported it.')).toBeTruthy();
    expect(screen.queryByText('No device is missing this patch any more.')).toBeNull();
    fireEvent.click(within(section()).getByRole('button', { name: 'Show all devices' }));
    await screen.findByTestId(`${LIST}-filters`);
  });

  it('a link that names no patch reads no devices, not all of them', async () => {
    open('#compliance&patch=KB5034441');
    const server = serve();
    render(<PatchComplianceDeviceList ringId={null} />);
    expect(await screen.findByText('The link does not name a patch, so no devices are listed.')).toBeTruthy();
    expect(server.queries).toEqual([]);
    fireEvent.click(within(section()).getByRole('button', { name: 'Show all devices' }));
    await waitFor(() => expect(server.queries.length).toBeGreaterThan(0));
    expect(last(server).filter).toBeUndefined();
  });

  it('keeps the narrowed list when the patch\'s name cannot be read, and reads it again on request', async () => {
    open(`#compliance&patch=${PATCH}`);
    let fail = true;
    const server = serve({ patch: () => (fail ? json({ error: 'no' }, 500) : json({ id: PATCH, title: 'Edge 131' })) });
    render(<PatchComplianceDeviceList ringId={null} />);
    const failed = await screen.findByTestId('missing-patch-failed');
    await screen.findByTestId(`${LIST}-table`);
    expect(last(server).filter).toEqual({ operator: 'AND', conditions: [LOCK(PATCH)] });
    fail = false;
    fireEvent.click(within(failed).getByRole('button'));
    await waitFor(() => expect(within(section()).getByRole('heading').textContent).toBe('Devices missing Edge 131'));
  });
});
