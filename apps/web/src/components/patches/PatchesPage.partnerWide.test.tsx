import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import './wideTabsTestKit';
import '@/lib/i18n';

// #14047: patch approvals and update ring writes are partner-wide, so the API
// refuses them (403) for a partner user whose org access is "selected
// organizations" (canManagePartnerWidePolicies). /users/me reports the same
// check as `canManagePartnerWide`; the page must disable those controls, say
// why, and send no request, while still showing the read-only lists.

const desktop = () => within(screen.getByTestId('responsive-table-desktop'));

vi.mock('../../components/shared/Toast', () => ({ showToast: vi.fn() }));

const h = vi.hoisted(() => ({
  canManagePartnerWide: undefined as boolean | undefined,
  scope: 'partner' as 'partner' | 'organization',
}));
vi.mock('./PatchComplianceDeviceList', () => ({ PatchComplianceDeviceList: () => null }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { canManagePartnerWide: h.canManagePartnerWide } }),
}));
vi.mock('../../stores/orgStore', () => {
  const read = () => ({ currentOrgId: null, organizations: [] });
  return { useOrgStore: Object.assign(read, { getState: read }) };
});
vi.mock('../../lib/authScope', () => {
  const claims = () => ({
    scope: h.scope,
    partnerId: h.scope === 'partner' ? 'p1' : null,
    orgId: h.scope === 'organization' ? 'org-1' : null,
  });
  return { getJwtClaims: claims, useJwtClaims: () => ({ status: 'resolved' as const, claims: claims() }) };
});
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
  hasPermission: () => true,
}));

import PatchesPage from './PatchesPage';
import { deleteItem, editButton } from './ringListTestKit';
import { withCatalog } from './patchCatalogTestKit';
import { fetchWithAuth } from '../../stores/auth';

const fetchMock = withCatalog(vi.mocked(fetchWithAuth));
const json = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: 'X', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const APPROVALS_HINT = 'Approving, declining or deferring patches requires access to all organizations.';
const RINGS_HINT = 'Creating, editing or deleting update rings requires access to all organizations.';

const patchRow = (id: string, title: string, approvalStatus: string) => ({
  id,
  title,
  severity: 'critical',
  source: 'microsoft',
  os: 'windows',
  releaseDate: '2026-04-01T00:00:00.000Z',
  approvalStatus,
});

beforeEach(() => {
  vi.clearAllMocks();
  h.scope = 'partner';
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    const method = (init as RequestInit | undefined)?.method ?? 'GET';
    if (url === '/update-rings' && method === 'GET') {
      return json({ data: [{ id: 'ring-1', name: 'Pilot', ringOrder: 1, deferralDays: 0, enabled: true }] });
    }
    if (url === '/patches?view=catalog') {
      return json({ data: [patchRow('patch-1', 'Pending Update', 'pending'), patchRow('patch-2', 'Approved Update', 'approved')] });
    }
    if (url === '/patches/bulk-approve') return json({ approved: ['patch-1'], failed: [] });
    if (url === '/update-rings/ring-1/linked-policies') return json({ linkedPolicies: [], linkedPolicyCount: 0 });
    return json({}, false, 404);
  });
});

const mutations = () =>
  fetchMock.mock.calls.filter(([, init]) => {
    const method = (init as RequestInit | undefined)?.method;
    return method !== undefined && method !== 'GET';
  });

async function openPatchesTabAndSelectAll() {
  window.history.replaceState({}, '', '/#patches');
  render(<PatchesPage />);
  await screen.findAllByText('Pending Update');
  fireEvent.click(desktop().getByRole('button', { name: 'Select Pending Update' }));
  fireEvent.click(desktop().getByRole('button', { name: 'Select Approved Update' }));
}

describe('PatchesPage without full organization access (canManagePartnerWide: false)', () => {
  beforeEach(() => {
    h.canManagePartnerWide = false;
  });

  it('disables bulk approve and decline with the reason, and sends nothing', async () => {
    await openPatchesTabAndSelectAll();

    const approve = screen.getByTestId('patch-bulk-approve');
    const decline = screen.getByTestId('patch-bulk-decline');
    // Not `disabled`: the keyboard gets to them, and a press does nothing.
    expect(approve).toHaveAttribute('aria-disabled', 'true');
    expect(decline).toHaveAttribute('aria-disabled', 'true');
    expect(approve).toHaveAttribute('title', APPROVALS_HINT);
    expect(decline).toHaveAttribute('title', APPROVALS_HINT);
    expect(screen.getByTestId('patches-partner-wide-notice')).toHaveTextContent(APPROVALS_HINT);

    fireEvent.click(approve);
    fireEvent.click(decline);
    expect(mutations()).toEqual([]);
  });

  it('disables the row Unapprove action and the review modal submit, and sends nothing', async () => {
    await openPatchesTabAndSelectAll();

    const unapprove = desktop().getByTestId('patch-row-patch-2-unapprove');
    expect(unapprove).toBeDisabled();
    expect(unapprove).toHaveAttribute('title', APPROVALS_HINT);

    // Review stays available (it is how the patch is inspected); the modal says why it cannot submit.
    fireEvent.click(desktop().getByTestId('patch-row-patch-1-review'));
    const submit = await screen.findByTestId('patch-approval-submit');
    expect(submit).toBeDisabled();
    expect(submit).toHaveAttribute('title', APPROVALS_HINT);
    expect(screen.getByTestId('patch-approval-scope-notice')).toHaveTextContent(APPROVALS_HINT);
    fireEvent.click(submit);
    expect(mutations()).toEqual([]);
  });

  it('keeps the Update Rings list readable but disables new, edit and delete with the reason', async () => {
    window.history.replaceState({}, '', '/#rings');
    render(<PatchesPage />);
    const edit = await editButton('ring-1');
    expect(edit).toHaveAccessibleName('Edit Pilot');
    const del = await deleteItem('ring-1');

    const newRing = screen.getByTestId('patch-new-ring');
    expect(newRing).toBeDisabled();
    expect(newRing).toHaveAttribute('title', RINGS_HINT);
    for (const control of [edit, del]) expect(control).toHaveAttribute('aria-disabled', 'true');
    expect(edit).toHaveAccessibleDescription(RINGS_HINT);
    expect(del).toHaveTextContent(RINGS_HINT);
    expect(screen.getByTestId('rings-partner-wide-notice')).toHaveTextContent(RINGS_HINT);

    fireEvent.click(newRing);
    fireEvent.click(edit);
    fireEvent.click(del);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalledWith('/update-rings/ring-1/linked-policies');
    expect(mutations()).toEqual([]);
  });
});

describe.each([
  ['true', true],
  ['absent (session from before the field)', undefined],
])('PatchesPage with canManagePartnerWide %s', (_label, value) => {
  beforeEach(() => {
    h.canManagePartnerWide = value;
  });

  it('keeps bulk approve enabled and sends the request', async () => {
    await openPatchesTabAndSelectAll();

    expect(screen.queryByTestId('patches-partner-wide-notice')).toBeNull();
    expect(desktop().getByTestId('patch-row-patch-2-unapprove')).toBeEnabled();
    const approve = screen.getByTestId('patch-bulk-approve');
    expect(approve).toBeEnabled();
    expect(screen.getByTestId('patch-bulk-decline')).toBeEnabled();
    fireEvent.click(approve);
    fireEvent.click(await screen.findByTestId('confirm-bulk-approve'));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/patches/bulk-approve', expect.objectContaining({ method: 'POST' })),
    );
  });

  it('keeps the ring controls enabled', async () => {
    window.history.replaceState({}, '', '/#rings');
    render(<PatchesPage />);
    expect(await editButton('ring-1')).not.toHaveAttribute('aria-disabled');

    expect(screen.queryByTestId('rings-partner-wide-notice')).toBeNull();
    expect(screen.getByTestId('patch-new-ring')).toBeEnabled();
    const del = await deleteItem('ring-1');
    expect(del).not.toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(del);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/update-rings/ring-1/linked-policies'));
  });
});

describe('PatchesPage for an org-scope user with canManagePartnerWide: false', () => {
  beforeEach(() => {
    h.canManagePartnerWide = false;
    h.scope = 'organization';
  });

  it('keeps the existing partner-level gating instead of the partner-wide notice', async () => {
    await openPatchesTabAndSelectAll();

    // Org users already never see the rings tab; the new note is only for partner users.
    expect(screen.queryByTestId('patch-tab-rings')).toBeNull();
    expect(screen.queryByTestId('patches-partner-wide-notice')).toBeNull();
    expect(screen.getByTestId('patch-bulk-approve')).toHaveAttribute('title', 'Patch approvals are managed at the partner level');

    fireEvent.click(desktop().getByTestId('patch-row-patch-1-review'));
    expect(await screen.findByTestId('patch-approval-scope-notice')).toHaveTextContent(
      'Patch approvals are managed at the partner level',
    );
  });
});
