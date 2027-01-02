import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const h = vi.hoisted(() => ({
  granted: new Set<string>(),
  // undefined = /users/me has not answered yet.
  permissions: [] as unknown[] | undefined,
  scope: 'partner' as 'partner' | 'organization',
}));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: h.permissions, can: (r: string, a: string) => h.granted.has(`${r}:${a}`) }),
  hasPermission: (_p: unknown, r: string, a: string) => h.granted.has(`${r}:${a}`),
}));

vi.mock('../../components/shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./PatchComplianceDeviceList', () => ({ PatchComplianceDeviceList: () => null }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: null }) }));
vi.mock('../../stores/orgStore', () => {
  const read = () => ({ currentOrgId: null, organizations: [{ id: 'org-1', name: 'Acme Corp' }] });
  return { useOrgStore: Object.assign(read, { getState: read }) };
});
vi.mock('../../lib/authScope', () => {
  const claims = () => ({ scope: h.scope, partnerId: h.scope === 'partner' ? 'p1' : null, orgId: h.scope === 'organization' ? 'org-1' : null });
  return { getJwtClaims: claims, useJwtClaims: () => ({ status: 'resolved' as const, claims: claims() }) };
});

import PatchesPage from './PatchesPage';
import { deleteItem, editButton } from './ringListTestKit';
import { withCatalog } from './patchCatalogTestKit';
import { fetchWithAuth } from '../../stores/auth';

const fetchMock = withCatalog(vi.mocked(fetchWithAuth));
const json = (payload: unknown, ok = true, status = ok ? 200 : 500) =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERROR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

describe('PatchesPage Run Scan is permission-gated (#7215)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.granted.clear();
    window.history.replaceState({}, '', '/#patches');
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/update-rings') return json({ data: [] });
      if (url === '/patches?view=catalog') return json({ data: [] });
      if (url === '/patches/compliance') {
        return json({ data: { totalDevices: 0, compliantDevices: 0, devicesNeedingPatches: [] } });
      }
      if (url === '/devices?limit=200') return json({ devices: [] });
      return json({}, false, 404);
    });
  });

  it('hides Run Scan without devices:execute while the page still renders', async () => {
    render(<PatchesPage />);
    expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByTestId('patch-run-scan')).toBeNull();
  });

  it('shows Run Scan with devices:execute', async () => {
    h.granted.add('devices:execute');
    render(<PatchesPage />);
    expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();
    expect(await screen.findByTestId('patch-run-scan')).toBeInTheDocument();
  });
});

// Deploy starts an install (POST /devices/patches/install), which requires devices.execute.
describe('PatchesPage Deploy follows devices:execute', () => {
  const ROWS = [
    { id: 'patch-1', title: 'Pending Update', approvalStatus: 'pending', severity: 'critical', source: 'microsoft', os: 'windows', releaseDate: '2026-04-01T00:00:00.000Z' },
    { id: 'patch-2', title: 'Approved Update', approvalStatus: 'approved', severity: 'critical', source: 'microsoft', os: 'windows', releaseDate: '2026-04-01T00:00:00.000Z' },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    h.granted.clear();
    h.permissions = [];
    h.scope = 'partner';
    window.history.replaceState({}, '', '/#patches');
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/update-rings') return json({ data: [] });
      if (url === '/patches?view=catalog') return json({ data: ROWS });
      if (url === '/patches/compliance') {
        return json({ data: { totalDevices: 0, compliantDevices: 0, devicesNeedingPatches: [] } });
      }
      return json({}, false, 404);
    });
  });

  it.each([
    ['devices:read and devices:execute', ['devices:read', 'devices:execute'], [], true],
    ['devices:read alone', ['devices:read'], [], false],
    ['permissions still loading', [], undefined, false],
  ] as const)('%s', async (_name, grants, permissions, offered) => {
    for (const grant of grants) h.granted.add(grant);
    h.permissions = permissions as unknown[] | undefined;
    render(<PatchesPage />);
    const table = within(await screen.findByTestId('responsive-table-desktop'));
    // Every row stays readable and opens, whatever the permission.
    expect(await table.findByText('Pending Update')).toBeInTheDocument();
    expect(table.getByText('Approved Update')).toBeInTheDocument();
    expect(table.getByTestId('patch-row-patch-1-details')).toBeEnabled();
    expect(table.getByTestId('patch-row-patch-2-details')).toBeEnabled();
    expect(table.queryByTestId('patch-row-patch-2-deploy') !== null).toBe(offered);

    fireEvent.click(table.getByRole('button', { name: 'Select Approved Update' }));
    expect(await screen.findByTestId('patch-bulk-decline')).toBeInTheDocument();
    expect(screen.queryByTestId('patch-bulk-deploy') !== null).toBe(offered);
  });
});

// #14309: approve, bulk-approve, decline and defer all require devices:execute.
describe('PatchesPage approvals follow devices:execute (#14309)', () => {
  const HINT = 'Approving, declining or deferring patches needs the permission to run commands on devices.';
  const desktop = () => within(screen.getByTestId('responsive-table-desktop'));
  const patchRow = (id: string, title: string, approvalStatus: string) => ({
    id, title, approvalStatus, severity: 'critical', source: 'microsoft', os: 'windows', releaseDate: '2026-04-01T00:00:00.000Z',
  });
  const mutations = () =>
    fetchMock.mock.calls.filter(([, init]) => ((init as RequestInit | undefined)?.method ?? 'GET') !== 'GET');

  beforeEach(() => {
    vi.clearAllMocks();
    h.granted.clear();
    h.granted.add('devices:read');
    h.permissions = [];
    h.scope = 'partner';
    window.history.replaceState({}, '', '/#patches');
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/update-rings') return json({ data: [] });
      if (url === '/patches?view=catalog') {
        return json({ data: [patchRow('patch-1', 'Pending Update', 'pending'), patchRow('patch-2', 'Approved Update', 'approved')] });
      }
      if (url === '/patches/bulk-approve') return json({ approved: ['patch-1'], failed: [] });
      return json({}, false, 404);
    });
  });

  async function selectBoth() {
    render(<PatchesPage />);
    await screen.findAllByText('Pending Update');
    fireEvent.click(desktop().getByRole('button', { name: 'Select Pending Update' }));
    fireEvent.click(desktop().getByRole('button', { name: 'Select Approved Update' }));
  }

  it('disables bulk approve, bulk decline and row Unapprove with the reason, and sends nothing', async () => {
    await selectBoth();
    for (const control of [
      screen.getByTestId('patch-bulk-approve'),
      screen.getByTestId('patch-bulk-decline'),
      desktop().getByTestId('patch-row-patch-2-unapprove'),
    ]) {
      // The bar keeps its buttons for the keyboard; the row's own action is off in the browser's way.
      if (control.dataset.testid?.startsWith('patch-bulk-')) expect(control).toHaveAttribute('aria-disabled', 'true');
      else expect(control).toBeDisabled();
      expect(control).toHaveAttribute('title', HINT);
      fireEvent.click(control);
    }
    expect(screen.getByTestId('patches-approval-permission-notice')).toHaveTextContent(HINT);
    expect(mutations()).toEqual([]);
  });

  it('keeps Review readable but disables its submit with the reason', async () => {
    await selectBoth();
    fireEvent.click(desktop().getByTestId('patch-row-patch-1-review'));
    const submit = await screen.findByTestId('patch-approval-submit');
    expect(submit).toBeDisabled();
    expect(submit).toHaveAttribute('title', HINT);
    expect(screen.getByTestId('patch-approval-scope-notice')).toHaveTextContent(HINT);
    fireEvent.click(submit);
    expect(mutations()).toEqual([]);
  });

  it('keeps every approval control enabled with devices:execute', async () => {
    h.granted.add('devices:execute');
    await selectBoth();
    expect(screen.queryByTestId('patches-approval-permission-notice')).toBeNull();
    expect(screen.getByTestId('patch-bulk-decline')).toBeEnabled();
    expect(desktop().getByTestId('patch-row-patch-2-unapprove')).toBeEnabled();
    const approve = screen.getByTestId('patch-bulk-approve');
    expect(approve).toBeEnabled();
    expect(approve).not.toHaveAttribute('title');
    fireEvent.click(desktop().getByTestId('patch-row-patch-1-review'));
    expect(await screen.findByTestId('patch-approval-submit')).toBeEnabled();
    fireEvent.click(approve);
    fireEvent.click(await screen.findByTestId('confirm-bulk-approve'));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/patches/bulk-approve', expect.objectContaining({ method: 'POST' })),
    );
  });

  it('offers New Ring, and Edit and Delete of a ring, only with devices:write', async () => {
    window.history.replaceState({}, '', '/#rings');
    const ring = { id: 'r-1', name: 'Pilot', ringOrder: 1, deferralDays: 0, deadlineDays: null, status: 'active' };
    fetchMock.mockImplementation(async (input) => (String(input) === '/update-rings' ? json({ data: [ring] }) : json({ data: [] })));
    const viewer = render(<PatchesPage />);
    expect((await screen.findAllByText('Pilot')).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('patch-new-ring')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit Pilot' })).toBeNull();
    expect(screen.queryByTestId('update-rings-menu-r-1')).toBeNull();
    viewer.unmount();

    h.granted.add('devices:write');
    render(<PatchesPage />);
    expect(await editButton('r-1')).not.toHaveAttribute('aria-disabled');
    expect(screen.getByTestId('patch-new-ring')).toBeEnabled();
    expect(await deleteItem('r-1')).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('claims no missing permission while the permissions are still loading', async () => {
    h.permissions = undefined;
    await selectBoth();
    expect(screen.queryByTestId('patches-approval-permission-notice')).toBeNull();
    expect(screen.getByTestId('patch-bulk-approve')).toBeEnabled();
  });

  // The routes take no organization session at all, whatever its role grants.
  it.each([
    ['Org Admin, Org Technician', ['devices:read', 'devices:execute']],
    ['Org Viewer', ['devices:read']],
  ])('tells an organization user (%s) before the press that the partner decides', async (_role, grants) => {
    const PARTNER_LEVEL = 'Patch approvals are managed at the partner level';
    for (const grant of grants) h.granted.add(grant);
    h.scope = 'organization';
    await selectBoth();
    for (const control of [
      screen.getByTestId('patch-bulk-approve'),
      screen.getByTestId('patch-bulk-decline'),
      desktop().getByTestId('patch-row-patch-2-unapprove'),
    ]) {
      // The bar keeps its buttons for the keyboard; the row's own action is off in the browser's way.
      if (control.dataset.testid?.startsWith('patch-bulk-')) expect(control).toHaveAttribute('aria-disabled', 'true');
      else expect(control).toBeDisabled();
      expect(control).toHaveAttribute('title', PARTNER_LEVEL);
      fireEvent.click(control);
    }
    expect(screen.getByTestId('patches-partner-level-notice')).toHaveTextContent(PARTNER_LEVEL);
    expect(screen.queryByTestId('patches-approval-permission-notice')).toBeNull();
    // Installing what is approved stays theirs.
    expect(screen.queryByTestId('patch-bulk-deploy') !== null).toBe(grants.includes('devices:execute'));
    fireEvent.click(desktop().getByTestId('patch-row-patch-1-review'));
    expect(await screen.findByTestId('patch-approval-scope-notice')).toHaveTextContent(PARTNER_LEVEL);
    expect(mutations()).toEqual([]);
  });
});
