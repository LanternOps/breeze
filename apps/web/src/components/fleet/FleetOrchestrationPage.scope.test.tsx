/**
 * #13852 — the Fleet page follows the organization switcher: its stat strip
 * reloads for the switcher's organization, drops a late answer for the previous
 * one, and the remediation overlays of another organization's finding close.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  feedProps: null as null | { onRemediate?: (f: unknown) => void },
}));

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: h.fetchWithAuth,
  registerOrgIdProvider: () => {},
  useAuthStore: (selector: (s: { user: { permissions: Array<{ resource: string; action: string }> } }) => unknown) =>
    selector({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));
vi.mock('@/stores/aiStore', () => ({ useAiStore: { getState: () => ({ setPageContext: vi.fn() }) } }));
vi.mock('./FindingsFeed', () => ({
  default: (props: { onRemediate?: (f: unknown) => void }) => {
    h.feedProps = props;
    return <div>Findings</div>;
  },
}));
vi.mock('./FixPickerModal', () => ({
  default: ({ finding, onRunStarted }: { finding: { id: string }; onRunStarted: (id: string) => void }) => (
    <div data-testid="fix-picker" data-finding={finding.id}>
      <button type="button" data-testid="fix-picker-start" onClick={() => onRunStarted('run-1')} />
    </div>
  ),
}));
vi.mock('./RunProgressPanel', () => ({
  default: ({ runId }: { runId: string }) => <div data-testid="run-panel" data-run={runId} />,
}));

import FleetOrchestrationPage from './FleetOrchestrationPage';
import { useOrgStore } from '../../stores/orgStore';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';

function setSwitcher(orgId: string | null) {
  act(() => {
    useOrgStore.setState(
      (orgId ? { currentOrgId: orgId, allOrgs: false } : { currentOrgId: null, allOrgs: true }) as never
    );
  });
}

function json(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200 });
}

beforeEach(() => {
  h.fetchWithAuth.mockReset();
  h.feedProps = null;
  useOrgStore.setState({ currentOrgId: ORG_A, allOrgs: false, error: null } as never);
});

describe('Fleet page stat strip follows the switcher', () => {
  it('reloads the stat strip when the switcher moves to another organization', async () => {
    h.fetchWithAuth.mockImplementation(async () => json({ data: [] }));
    render(<FleetOrchestrationPage />);
    await waitFor(() => expect(screen.queryByTestId('fleet-stats-loading')).not.toBeInTheDocument());
    const firstRound = h.fetchWithAuth.mock.calls.length;
    expect(firstRound).toBeGreaterThan(0);

    setSwitcher(ORG_B);

    await waitFor(() => expect(h.fetchWithAuth.mock.calls.length).toBe(firstRound * 2));
    // No stat request leaves the switcher's organization out: fetchWithAuth adds
    // it (no skipOrgIdInjection / orgIdOverride), and the policy reads name it.
    h.fetchWithAuth.mock.calls.forEach(([path, options], i) => {
      if (!String(path).startsWith('/configuration-policies')) return expect(options).toBeUndefined();
      expect(options).toEqual({ skipOrgIdInjection: true });
      expect(String(path)).toContain(`appliesToOrgId=${i < firstRound ? ORG_A : ORG_B}`);
    });
  });

  it('waits for the switcher to resolve before loading the stat strip', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: false, error: null, organizationsLoaded: false } as never);
    h.fetchWithAuth.mockImplementation(async () => json({ data: [] }));
    render(<FleetOrchestrationPage />);
    await waitFor(() => expect(h.feedProps).not.toBeNull());
    expect(h.fetchWithAuth).not.toHaveBeenCalled();

    setSwitcher(ORG_A);

    await waitFor(() => expect(screen.queryByTestId('fleet-stats-loading')).not.toBeInTheDocument());
    // One round of the ten stat reads (maintenance included: one org is picked).
    expect(h.fetchWithAuth).toHaveBeenCalledTimes(10);
  });

  it('drops a late stat answer for the previous organization', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });
    let round = 0;
    h.fetchWithAuth.mockImplementation(async (path: string) => {
      const mine = path === '/groups' ? ++round : round;
      if (path === '/groups' && mine === 1) {
        await firstGate;
        return json({ data: [], total: 7 }); // org A: 7 groups
      }
      if (path === '/groups') return json({ data: [], total: 2 }); // org B: 2 groups
      return json({ data: [] });
    });
    render(<FleetOrchestrationPage />);
    await waitFor(() => expect(round).toBe(1));

    setSwitcher(ORG_B);
    await waitFor(() => expect(screen.getByTestId('fleet-stat-groups').textContent).toContain('2'));

    await act(async () => { releaseFirst(); await firstGate; });
    await new Promise((r) => setTimeout(r, 0));

    expect(screen.getByTestId('fleet-stat-groups').textContent).toContain('2');
    expect(screen.getByTestId('fleet-stat-groups').textContent).not.toContain('7');
  });
});

describe('Fleet page remediation overlays follow the switcher', () => {
  async function openPickerFor(orgId: string) {
    h.fetchWithAuth.mockImplementation(async () => json({ data: [] }));
    render(<FleetOrchestrationPage />);
    await waitFor(() => expect(h.feedProps).not.toBeNull());
    act(() => h.feedProps!.onRemediate!({ id: 'finding-1', orgId, members: [], runs: [] }));
    await waitFor(() => expect(screen.getByTestId('fix-picker')).toBeInTheDocument());
  }

  it("closes the fix picker when the switcher moves to another organization than the finding's", async () => {
    setSwitcher(null);
    await openPickerFor(ORG_A);

    setSwitcher(ORG_B);

    await waitFor(() => expect(screen.queryByTestId('fix-picker')).not.toBeInTheDocument());
  });

  it("keeps the fix picker when the switcher moves to the finding's own organization", async () => {
    setSwitcher(null);
    await openPickerFor(ORG_A);

    setSwitcher(ORG_A);

    expect(screen.getByTestId('fix-picker')).toBeInTheDocument();
  });

  it("closes the run progress panel when the switcher moves to another organization than the run's", async () => {
    setSwitcher(null);
    await openPickerFor(ORG_A);
    fireEvent.click(screen.getByTestId('fix-picker-start'));
    await waitFor(() => expect(screen.getByTestId('run-panel')).toBeInTheDocument());

    setSwitcher(ORG_B);

    await waitFor(() => expect(screen.queryByTestId('run-panel')).not.toBeInTheDocument());
  });
});
