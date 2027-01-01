import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import '@/lib/i18n';

// The open run is kept in the address: a reload reads it again from the server,
// and a fix in the history of a finding opens the same panel.

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200 })),
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));
vi.mock('@/stores/aiStore', () => ({ useAiStore: { getState: () => ({ setPageContext: vi.fn() }) } }));
const { getFindingMock, getRunMock } = vi.hoisted(() => ({ getFindingMock: vi.fn(), getRunMock: vi.fn() }));
vi.mock('@/services/fleetFindings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/fleetFindings')>()),
  listFindings: vi.fn(async () => ({ findings: [finding], total: 1 })),
  getFinding: getFindingMock,
  getRun: getRunMock,
}));
vi.mock('./FindingMembersList', () => ({ FindingMembersList: () => <div /> }));
vi.mock('./FixPickerModal', () => ({
  default: ({ onRunStarted }: { onRunStarted: (runId: string) => void }) => (
    <button type="button" data-testid="fix-picker-start" onClick={() => onRunStarted('run-2')}>start</button>
  ),
}));

import FleetOrchestrationPage from './FleetOrchestrationPage';
import { useOrgStore } from '../../stores/orgStore';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const FINDING_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const finding = {
  id: FINDING_ID, orgId: ORG_A, orgName: 'Org A', kind: 'reliability_offenders', semanticKey: 'k', status: 'open',
  severity: 'error', title: 'Repeat crashers', summary: null, evidence: {}, deviceCount: 1, revision: 1,
  firstSeenAt: '2026-12-01T10:00:00.000Z', lastSeenAt: '2026-12-07T10:00:00.000Z', acknowledgedAt: null,
  acknowledgedBy: null, dismissedAt: null, dismissedBy: null, dismissNotes: null, resolvedAt: null, resolutionReason: null,
};
const run = (id: string, over = {}) => ({
  id, orgId: ORG_A, findingId: FINDING_ID, findingRevision: 1, actionKind: 'command', scriptId: null,
  commandType: 'reboot', parameterSnapshot: {}, status: 'succeeded', targetCount: 1, succeededCount: 1, failedCount: 0,
  skippedCount: 0, createdAt: '2026-12-07T10:00:00.000Z', startedAt: null, completedAt: '2026-12-07T10:01:00.000Z',
  targets: [{ deviceId: 'dev-1', hostname: 'host-1', siteId: null, status: 'succeeded', skipReason: null, deviceCommandId: null, resultSummary: null, queuedAt: null, completedAt: null }],
  ...over,
});
const scope = (orgId: string | null) =>
  useOrgStore.setState((orgId ? { currentOrgId: orgId, allOrgs: false } : { currentOrgId: null, allOrgs: true }) as never);

beforeEach(() => {
  scope(null);
  getFindingMock.mockReset();
  getFindingMock.mockResolvedValue({ ...finding, members: [], runs: [run('run-1')] });
  getRunMock.mockReset();
  getRunMock.mockImplementation(async (id: string) => run(id));
  window.history.replaceState(null, '', `/fleet#${FINDING_ID}`);
});

describe('the open run', () => {
  it('is read again from the server after a reload, over its finding', async () => {
    window.history.replaceState(null, '', `/fleet#${FINDING_ID}&run=run-1`);
    render(<FleetOrchestrationPage />);
    const panel = await screen.findByRole('dialog', { name: 'Remediation run' });
    expect(await within(panel).findByText('host-1')).toBeInTheDocument();
    expect(getRunMock).toHaveBeenCalledWith('run-1');
    expect(await screen.findByTestId('finding-drawer')).toBeInTheDocument();
  });

  it('is put into the address when a fix starts, and leaves it when the panel closes', async () => {
    render(<FleetOrchestrationPage />);
    fireEvent.click(await screen.findByTestId('finding-remediate'));
    fireEvent.click(await screen.findByTestId('fix-picker-start'));
    await screen.findByRole('dialog', { name: 'Remediation run' });
    expect(window.location.hash).toBe(`#${FINDING_ID}&run=run-2`);
    fireEvent.click(screen.getByTestId('run-progress-close'));
    expect(screen.queryByTestId('run-progress')).toBeNull();
    expect(window.location.hash).toBe(`#${FINDING_ID}`);
  });

  it('opens from the history of the finding, and shows what happened on each device', async () => {
    render(<FleetOrchestrationPage />);
    fireEvent.click(await screen.findByTestId('finding-run-open-run-1'));
    const panel = await screen.findByRole('dialog', { name: 'Remediation run' });
    expect(await within(panel).findByRole('link', { name: 'host-1' })).toHaveAttribute('href', '/devices/dev-1');
    expect(window.location.hash).toBe(`#${FINDING_ID}&run=run-1`);
  });

  it('is in the history of the finding once its panel closes; a dismissal note being typed stays', async () => {
    getFindingMock.mockResolvedValueOnce({ ...finding, members: [], runs: [] });
    render(<FleetOrchestrationPage />);
    fireEvent.click(await screen.findByTestId('finding-dismiss'));
    fireEvent.change(screen.getByTestId('finding-dismiss-notes'), { target: { value: 'half a note' } });
    expect(screen.getByTestId('finding-runs-empty')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('finding-remediate'));
    fireEvent.click(await screen.findByTestId('fix-picker-start'));
    fireEvent.click(await screen.findByTestId('run-progress-close'));
    expect(await screen.findByTestId('finding-run-open-run-1')).toBeInTheDocument();
    expect(screen.getByTestId('finding-dismiss-notes')).toHaveValue('half a note');
  });

  it("closes when it turns out to be another organization's than the one in the header", async () => {
    scope(ORG_B);
    window.history.replaceState(null, '', '/fleet#run=run-1');
    render(<FleetOrchestrationPage />);
    await waitFor(() => expect(getRunMock).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByTestId('run-progress')).toBeNull());
    expect(window.location.hash).toBe('');
  });

  it('follows Back, and the history of the finding is read again then too', async () => {
    getFindingMock.mockResolvedValueOnce({ ...finding, members: [], runs: [] });
    render(<FleetOrchestrationPage />);
    fireEvent.click(await screen.findByTestId('finding-remediate'));
    fireEvent.click(await screen.findByTestId('fix-picker-start'));
    await screen.findByTestId('run-progress');
    act(() => {
      window.history.replaceState(null, '', `/fleet#${FINDING_ID}`);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(screen.queryByTestId('run-progress')).toBeNull();
    expect(screen.getByTestId('finding-drawer')).toBeInTheDocument();
    expect(await screen.findByTestId('finding-run-open-run-1')).toBeInTheDocument();
  });

  it('says so when the history could not be read again, and reads it on Retry', async () => {
    getFindingMock.mockResolvedValueOnce({ ...finding, members: [], runs: [] }).mockRejectedValueOnce(new Error('down'));
    render(<FleetOrchestrationPage />);
    fireEvent.click(await screen.findByTestId('finding-remediate'));
    fireEvent.click(await screen.findByTestId('fix-picker-start'));
    fireEvent.click(await screen.findByTestId('run-progress-close'));
    expect(await screen.findByTestId('finding-runs-stale')).toHaveTextContent('The latest remediation runs could not be read.');
    expect(screen.queryByTestId('finding-runs-empty')).toBeNull();
    fireEvent.click(screen.getByTestId('finding-runs-stale-retry'));
    expect(await screen.findByTestId('finding-run-open-run-1')).toBeInTheDocument();
    expect(screen.queryByTestId('finding-runs-stale')).toBeNull();
  });
});
