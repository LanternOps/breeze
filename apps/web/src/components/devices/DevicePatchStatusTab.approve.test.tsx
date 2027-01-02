import '@/lib/i18n';

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({
  state: {} as { user: { permissions?: { resource: string; action: string }[]; canManagePartnerWide?: boolean }; tokens: { accessToken: string } | null },
  fetch: vi.fn(),
}));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: auth.fetch,
  useAuthStore: Object.assign((selector: (s: unknown) => unknown) => selector(auth.state), { getState: () => auth.state }),
  registerOrgIdProvider: vi.fn(),
}));

import DevicePatchStatusTab from './DevicePatchStatusTab';

const deviceId = '11111111-1111-1111-1111-111111111111';
const token = (scope: string) => ({ accessToken: `x.${btoa(JSON.stringify({ scope }))}.x` });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const needsApproval = { state: 'needs_approval', reason: 'awaiting_manual_approval', holdUntil: null };
const row = (id: string, extra: Record<string, unknown> = {}) => ({
  id, title: `Update ${id}`, source: 'microsoft', category: 'security', status: 'pending',
  approvalStatus: 'pending', effectiveApproval: needsApproval, ...extra,
});

const server = {
  evaluation: {} as unknown,
  pending: [] as unknown[],
  rings: (): Response => json({ data: [{ id: 'ring-1', deviceCount: 12 }] }),
};

beforeEach(() => {
  auth.state = { user: { permissions: [{ resource: 'devices', action: 'execute' }], canManagePartnerWide: true }, tokens: token('partner') };
  server.evaluation = { available: true, ring: { id: 'ring-1', name: 'Workstations' } };
  server.pending = [row('p-1')];
  server.rings = () => json({ data: [{ id: 'ring-1', deviceCount: 12 }] });
  auth.fetch.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/update-rings') return server.rings();
    if (init?.method === 'POST') {
      server.pending = [row('p-1', { approvalStatus: 'approved', effectiveApproval: { state: 'approved', reason: 'manual', holdUntil: null } })];
      return json({ id: 'p-1', status: 'approved' });
    }
    if (url.startsWith(`/devices/${deviceId}/patches`)) {
      return json({ data: { compliancePercent: 0, approvalEvaluation: server.evaluation, pending: server.pending, installed: [] } });
    }
    return json({});
  });
});

const show = () => render(<DevicePatchStatusTab deviceId={deviceId} osType="windows" />);
const posts = () => auth.fetch.mock.calls.filter(([, init]) => init?.method === 'POST');
/** Opens the review of p-1 and answers it with Approve, up to the question for whom it counts. */
async function review(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByRole('button', { name: 'Approve Update p-1' }));
  fireEvent.click(await screen.findByTestId('patch-approval-submit'));
  return screen.findByTestId('confirm-fleet-action');
}

describe('Approve on a pending row (#15178)', () => {
  it('approves for the ring of the device after it said how far that goes, and then offers Install', async () => {
    show();
    const confirm = await review();
    expect(screen.getByText('Approve “Update p-1” on 12 devices across all organizations in ring Workstations?')).toBeInTheDocument();
    expect(posts()).toHaveLength(0);
    fireEvent.click(confirm);

    await waitFor(() => expect(screen.getByTestId('device-patch-p-1-approval').textContent).toBe('Approved'));
    const [url, init] = posts()[0]!;
    expect(url).toBe('/patches/p-1/approve');
    expect(JSON.parse(init.body)).toMatchObject({ ringId: 'ring-1' });
    expect(screen.queryByTestId('device-patch-p-1-approve')).toBeNull();
    const tableRow = screen.getByTestId('device-patch-p-1-approval').closest('tr')!;
    expect(within(tableRow).getByRole('button', { name: /install/i })).toBeEnabled();
  });

  it('names no number of devices when the ring cannot be read', async () => {
    server.rings = () => json({}, 500);
    show();
    await review();
    expect(screen.getByText('Approve “Update p-1” for every device in ring Workstations, across all organizations?')).toBeInTheDocument();
  });

  it('says that it counts for all organizations when the device follows no ring', async () => {
    server.evaluation = { available: true, ring: null };
    // The reason the API sends for a device without a ring.
    server.pending = [row('p-1', { effectiveApproval: { ...needsApproval, reason: 'no_ring_resolved' } })];
    show();
    const confirm = await review();
    expect(screen.getByText('Approve “Update p-1” for all organizations under your partner?')).toBeInTheDocument();
    fireEvent.click(confirm);
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(posts()[0]![1].body)).not.toHaveProperty('ringId');
  });

  it('is there only where the approval of a person is missing', async () => {
    server.pending = [
      row('wanted'),
      row('otherring', { approvalStatus: 'approved' }),
      row('auto', { effectiveApproval: { state: 'auto_approved', reason: 'ring_auto_approve', holdUntil: null } }),
      row('report', { effectiveApproval: { ...needsApproval, reason: 'awaiting_device_report' } }),
      row('peruser', { scope: 'user' }),
      row('restart', { awaitingRestart: { installedAt: '2026-12-01T00:00:00.000Z' } }),
    ];
    show();
    await screen.findByTestId('device-patch-wanted-approve');
    expect(screen.getAllByTestId(/^device-patch-.*-approve$/).map((b) => b.dataset.testid)).toEqual([
      'device-patch-wanted-approve', 'device-patch-otherring-approve',
    ]);
  });

  // Without the ring the approval would count for every organization.
  it('is not there while the ring of the device is unknown', async () => {
    server.evaluation = { available: false, ring: null };
    show();
    await screen.findByTestId('device-patch-p-1-approval');
    expect(screen.queryByTestId('device-patch-p-1-approve')).toBeNull();
  });

  it.each([
    ['an organization user', () => { auth.state.tokens = token('organization'); }],
    ['a role that may not run commands', () => { auth.state.user.permissions = [{ resource: 'devices', action: 'read' }]; }],
    ['a partner user with chosen organizations', () => { auth.state.user.canManagePartnerWide = false; }],
    ['a session whose scope is not known yet', () => { auth.state.tokens = null; }],
  ])('is not offered to %s', async (_who, change) => {
    change();
    show();
    await screen.findByTestId('device-patch-p-1-approval');
    expect(screen.queryByTestId('device-patch-p-1-approve')).toBeNull();
  });
});
