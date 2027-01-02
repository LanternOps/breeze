import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import '@/lib/i18n';

// Remediate from the finding drawer through the real FixPickerModal (shared
// Dialog) (#13852): focus goes into the dialog, back to Remediate when the run
// starts and the dialog closes, into the run-progress panel, and back to
// Remediate when the panel closes.

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200 })),
  useAuthStore: (selector: (s: { user: { permissions: Array<{ resource: string; action: string }> } }) => unknown) =>
    selector({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));
vi.mock('@/hooks/useOrgScope', () => ({
  getOrgScope: () => ({ scope: 'all' }),
  useOrgScope: () => ({ ready: true, status: 'resolved', scope: 'all', orgId: null, org: null, error: null }),
  orgScopeKey: () => 'scope:all',
}));
vi.mock('@/stores/aiStore', () => ({ useAiStore: { getState: () => ({ setPageContext: vi.fn() }) } }));

const { listFindingsMock, getFindingMock, getRunMock, remediateFindingMock } = vi.hoisted(() => ({
  remediateFindingMock: vi.fn(),
  listFindingsMock: vi.fn(),
  getFindingMock: vi.fn(),
  getRunMock: vi.fn(),
}));
vi.mock('@/services/fleetFindings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/fleetFindings')>()),
  listFindings: listFindingsMock,
  getFinding: getFindingMock,
  patchFinding: vi.fn(),
  getRun: getRunMock,
  remediateFinding: remediateFindingMock,
}));
vi.mock('./FindingMembersList', () => ({
  FindingMembersList: () => <div data-testid="finding-members-stub" />,
}));

import FleetOrchestrationPage from './FleetOrchestrationPage';
import type { FleetFinding } from '@/services/fleetFindings';

const FINDING_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DEVICE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddda1';
const finding = {
  id: FINDING_ID,
  orgId: '11111111-1111-4111-8111-111111111111',
  orgName: 'Org One',
  kind: 'reliability_offenders',
  semanticKey: 'crash_loop',
  status: 'open',
  severity: 'error',
  title: 'Repeat crashers in the fleet',
  summary: null,
  evidence: {},
  deviceCount: 1,
  revision: 1,
  firstSeenAt: '2026-12-01T10:00:00.000Z',
  lastSeenAt: '2026-12-07T10:00:00.000Z',
  acknowledgedAt: null,
  acknowledgedBy: null,
  dismissedAt: null,
  dismissedBy: null,
  dismissNotes: null,
  resolvedAt: null,
  resolutionReason: null,
} as FleetFinding;
const member = {
  deviceId: DEVICE_ID,
  hostname: 'host-1',
  displayName: null,
  siteId: '33333333-3333-4333-8333-333333333333',
  sourceKind: 'reliability_score',
  osType: 'windows',
  memberEvidence: {},
  firstSeenAt: '2026-12-01T10:00:00.000Z',
  lastSeenAt: '2026-12-07T10:00:00.000Z',
};

beforeEach(() => {
  window.history.replaceState(null, '', `/fleet#${FINDING_ID}`);
  listFindingsMock.mockResolvedValue({ findings: [finding], total: 1 });
  getFindingMock.mockResolvedValue({ ...finding, members: [member], runs: [] });
  getRunMock.mockReturnValue(new Promise(() => undefined));
  remediateFindingMock.mockResolvedValue({ runId: 'run-1', targetCount: 1, skipped: [] });
});

const runPanel = () => screen.queryByRole('dialog', { name: 'Remediation run' });

describe('Remediate through the real remediation dialog', () => {
  it('hands focus back to Remediate after the dialog closes, through the run panel and back', async () => {
    render(<FleetOrchestrationPage />);
    const remediate = await screen.findByTestId('finding-remediate');
    remediate.focus();
    fireEvent.click(remediate);
    const picker = await screen.findByTestId('fix-picker');
    // The dialog takes focus.
    await waitFor(() => expect(picker.closest('[role="dialog"]')!.contains(document.activeElement)).toBe(true));

    fireEvent.click(screen.getByTestId('fix-picker-action-reboot'));
    fireEvent.click(screen.getByTestId('fix-picker-next'));
    fireEvent.click(screen.getByTestId('fix-picker-next'));
    fireEvent.click(screen.getByTestId('fix-picker-confirm'));
    await waitFor(() => expect(remediateFindingMock).toHaveBeenCalledTimes(1));

    // The dialog has closed and the run panel is up, holding focus.
    await waitFor(() => expect(runPanel()).not.toBeNull());
    expect(screen.queryByTestId('fix-picker')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(runPanel()));

    // Escape closes the panel; focus is back on Remediate, inside the drawer.
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(runPanel()).toBeNull();
    expect(document.activeElement).toBe(remediate);
    expect(screen.getByTestId('finding-drawer').contains(document.activeElement)).toBe(true);

    // The drawer's own keyboard works from there.
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('finding-drawer')).toBeNull());
  });
});
