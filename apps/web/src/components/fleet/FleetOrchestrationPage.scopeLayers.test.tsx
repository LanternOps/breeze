import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import '@/lib/i18n';

// #13852: the organization switcher (#14324) and the layered overlays
// (#14304) together. The finding drawer, with the run-progress panel open over
// it, belongs to one organization: a switch to another closes both, focus is
// left neither trapped nor in a closed layer, and the run itself is untouched.
// On "All organizations" both stay open.

const { fetchWithAuthMock } = vi.hoisted(() => ({ fetchWithAuthMock: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchWithAuthMock,
  useAuthStore: (selector: (s: { user: { permissions: Array<{ resource: string; action: string }> } }) => unknown) =>
    selector({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));
vi.mock('@/stores/aiStore', () => ({ useAiStore: { getState: () => ({ setPageContext: vi.fn() }) } }));

const { listFindingsMock, getFindingMock, getRunMock, patchFindingMock, remediateFindingMock } = vi.hoisted(() => ({
  listFindingsMock: vi.fn(),
  getFindingMock: vi.fn(),
  getRunMock: vi.fn(),
  patchFindingMock: vi.fn(),
  remediateFindingMock: vi.fn(),
}));
vi.mock('@/services/fleetFindings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/fleetFindings')>()),
  listFindings: listFindingsMock,
  getFinding: getFindingMock,
  patchFinding: patchFindingMock,
  getRun: getRunMock,
  remediateFinding: remediateFindingMock,
}));
vi.mock('./FindingMembersList', () => ({
  FindingMembersList: () => <div data-testid="finding-members-stub" />,
}));
// The remediation picker hands over a started run.
vi.mock('./FixPickerModal', () => ({
  default: ({ onRunStarted }: { onRunStarted: (runId: string) => void }) => (
    <button type="button" data-testid="fix-picker-start" onClick={() => onRunStarted('run-1')}>start</button>
  ),
}));

import FleetOrchestrationPage from './FleetOrchestrationPage';
import { useOrgStore } from '../../stores/orgStore';
import type { FleetFinding } from '@/services/fleetFindings';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const FINDING_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const finding = {
  id: FINDING_ID,
  orgId: ORG_A,
  orgName: 'Org A',
  kind: 'reliability_offenders',
  semanticKey: 'crash_loop',
  status: 'open',
  severity: 'error',
  title: 'Repeat crashers in the fleet',
  summary: null,
  evidence: {},
  deviceCount: 3,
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

function setSwitcher(orgId: string | null) {
  act(() => {
    useOrgStore.setState(
      (orgId ? { currentOrgId: orgId, allOrgs: false } : { currentOrgId: null, allOrgs: true }) as never,
    );
  });
}

const runPanel = () => document.querySelector('[role="dialog"][aria-label="Remediation run"]');
const writes = () =>
  fetchWithAuthMock.mock.calls.filter(([, init]) => {
    const method = (init as RequestInit | undefined)?.method?.toUpperCase();
    return method !== undefined && method !== 'GET';
  });

beforeEach(() => {
  fetchWithAuthMock.mockReset();
  fetchWithAuthMock.mockImplementation(async () => new Response(JSON.stringify({ data: [] }), { status: 200 }));
  listFindingsMock.mockReset();
  listFindingsMock.mockResolvedValue({ findings: [finding], total: 1 });
  getFindingMock.mockReset();
  getFindingMock.mockResolvedValue({ ...finding, members: [], runs: [] });
  getRunMock.mockReset();
  getRunMock.mockReturnValue(new Promise(() => undefined));
  patchFindingMock.mockReset();
  remediateFindingMock.mockReset();
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null } as never);
  window.history.replaceState(null, '', `/fleet#${FINDING_ID}`);
});

/** On "All organizations": the finding's drawer, then the run panel over it. */
async function openRunOverDrawer() {
  render(
    <>
      <button type="button" data-testid="page-before">page before</button>
      <FleetOrchestrationPage />
    </>,
  );
  const remediate = await screen.findByTestId('finding-remediate');
  remediate.focus();
  fireEvent.click(remediate);
  fireEvent.click(await screen.findByTestId('fix-picker-start'));
  await waitFor(() => expect(runPanel()).not.toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(runPanel()));
  return remediate;
}

describe('switching organization with the run panel open over the finding drawer', () => {
  it("closes both when the switcher moves to another organization, leaving focus free and the run untouched", async () => {
    const user = userEvent.setup();
    await openRunOverDrawer();
    const writesBefore = writes().length;

    setSwitcher(ORG_B);

    await waitFor(() => expect(runPanel()).toBeNull());
    await waitFor(() => expect(screen.queryByTestId('finding-drawer')).toBeNull());
    expect(screen.queryByTestId('run-progress-backdrop')).toBeNull();
    expect(document.querySelectorAll('[role="dialog"][aria-modal="true"]')).toHaveLength(0);

    // Focus is not left in a closed layer: whatever holds it is still in the page.
    const active = document.activeElement;
    expect(active === document.body || (active as Element).isConnected).toBe(true);
    expect(active?.closest('[data-testid="finding-drawer"], [aria-label="Remediation run"]') ?? null).toBeNull();

    // Nothing traps it any more: Tab from the page start reaches the page itself.
    (document.activeElement as HTMLElement | null)?.blur?.();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByTestId('page-before'));
    await user.tab();
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.closest('[role="dialog"]') ?? null).toBeNull();
    // And Escape reaches nothing closed (no layer comes back).
    await user.keyboard('{Escape}');
    expect(runPanel()).toBeNull();
    expect(screen.queryByTestId('finding-drawer')).toBeNull();

    // Closing the panel is only the view: no request changed the run or the finding.
    expect(writes().length).toBe(writesBefore);
    expect(patchFindingMock).not.toHaveBeenCalled();
    expect(remediateFindingMock).not.toHaveBeenCalled();
  });

  it('keeps both open on "All organizations" and the keyboard in the panel', async () => {
    const user = userEvent.setup();
    useOrgStore.setState({ currentOrgId: ORG_A, allOrgs: false, error: null } as never);
    const remediate = await openRunOverDrawer();

    setSwitcher(null);

    // Give the switch's effects a turn; nothing closes.
    await waitFor(() => expect(listFindingsMock.mock.calls.some(([q]) => !(q as { orgId?: string }).orgId)).toBe(true));
    expect(runPanel()).not.toBeNull();
    expect(screen.getByTestId('finding-drawer')).toBeInTheDocument();
    expect(runPanel()!.contains(document.activeElement)).toBe(true);

    // The panel's trap still holds, and closing it hands focus back to the drawer.
    for (const shift of [true, false]) {
      await user.tab({ shift });
      expect(runPanel()!.contains(document.activeElement)).toBe(true);
    }
    await user.keyboard('{Escape}');
    expect(runPanel()).toBeNull();
    expect(document.activeElement).toBe(remediate);
  });
});
