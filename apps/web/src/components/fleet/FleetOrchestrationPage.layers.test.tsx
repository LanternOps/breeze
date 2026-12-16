import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import '@/lib/i18n';

// The run-progress panel opens over the finding drawer (#13852): it is the
// top layer, a click on its backdrop closes it alone, and Escape closes it
// before the drawer.

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200 })),
  useAuthStore: (selector: (s: { user: { permissions: Array<{ resource: string; action: string }> } }) => unknown) =>
    selector({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));
vi.mock('@/hooks/useOrgScope', () => ({ getOrgScope: () => ({ scope: 'all' }) }));
vi.mock('@/stores/aiStore', () => ({ useAiStore: { getState: () => ({ setPageContext: vi.fn() }) } }));

const { listFindingsMock, getFindingMock, getRunMock } = vi.hoisted(() => ({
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
import type { FleetFinding } from '@/services/fleetFindings';

const FINDING_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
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

beforeEach(() => {
  window.history.replaceState(null, '', `/fleet#${FINDING_ID}`);
  listFindingsMock.mockResolvedValue({ findings: [finding], total: 1 });
  getFindingMock.mockResolvedValue({ ...finding, members: [], runs: [] });
  getRunMock.mockReturnValue(new Promise(() => undefined));
});

async function openRunOverDrawer() {
  render(<FleetOrchestrationPage />);
  const remediate = await screen.findByTestId('finding-remediate');
  // A real click focuses the button; the remediation dialog hands focus back
  // to it when the run starts.
  remediate.focus();
  fireEvent.click(remediate);
  fireEvent.click(await screen.findByTestId('fix-picker-start'));
  await screen.findByTestId('run-progress-backdrop');
  return remediate;
}

const escape = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

const findRunPanel = () => document.querySelector('[role="dialog"][aria-label="Remediation run"]');
const runPanel = () => {
  const el = findRunPanel();
  if (!el) throw new Error('no run-progress panel');
  return el;
};
const follows = (a: Element, b: Element) => Boolean(b.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING);

describe('the run-progress panel over the finding drawer', () => {
  it('is layered above the drawer: later in the body, at the same layer', async () => {
    await openRunOverDrawer();
    const drawerLayer = screen.getByTestId('finding-drawer-backdrop');
    const backdrop = screen.getByTestId('run-progress-backdrop');
    expect(backdrop.parentElement).toBe(document.body);
    expect(follows(backdrop, drawerLayer)).toBe(true);
    expect(follows(runPanel(), drawerLayer)).toBe(true);
    for (const el of [drawerLayer, backdrop, runPanel()]) expect(el.className).toContain('z-50');
  });

  it('a click on its backdrop closes the panel and leaves the drawer open', async () => {
    await openRunOverDrawer();
    fireEvent.click(screen.getByTestId('run-progress-backdrop'));
    expect(screen.queryByTestId('run-progress-backdrop')).toBeNull();
    expect(screen.getByTestId('finding-drawer')).toBeInTheDocument();
  });

  it('takes focus when it opens, so the keyboard reaches it', async () => {
    await openRunOverDrawer();
    expect(document.activeElement).toBe(runPanel());
  });

  it('Escape closes the panel first and the drawer next', async () => {
    const remediate = await openRunOverDrawer();
    expect(runPanel()).toBeInTheDocument();
    escape();
    expect(findRunPanel()).toBeNull();
    expect(screen.getByTestId('finding-drawer')).toBeInTheDocument();
    // Focus is back where it was, inside the drawer.
    expect(document.activeElement).toBe(remediate);
    escape();
    await waitFor(() => expect(screen.queryByTestId('finding-drawer')).toBeNull());
  });

  it('after a backdrop click closes the panel, Escape still closes the drawer', async () => {
    const remediate = await openRunOverDrawer();
    fireEvent.click(screen.getByTestId('run-progress-backdrop'));
    expect(findRunPanel()).toBeNull();
    expect(document.activeElement).toBe(remediate);
    escape();
    await waitFor(() => expect(screen.queryByTestId('finding-drawer')).toBeNull());
  });

  it('keeps Tab and Shift+Tab inside the panel while it is open, then hands the drawer its trap back', async () => {
    // A failed read gives the panel two controls: Close and Retry.
    getRunMock.mockRejectedValue(new Error('read failed'));
    const remediate = await openRunOverDrawer();
    const close = await screen.findByTestId('run-progress-close');
    const retry = await screen.findByTestId('run-progress-retry');
    expect(document.activeElement).toBe(runPanel());

    // From the panel itself, Shift+Tab goes to its last control, not into the drawer.
    expect(fireEvent.keyDown(runPanel(), { key: 'Tab', shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(retry);
    expect(fireEvent.keyDown(retry, { key: 'Tab' })).toBe(false);
    expect(document.activeElement).toBe(close);
    expect(fireEvent.keyDown(close, { key: 'Tab', shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(retry);

    // The drawer under it does not take the keyboard: its trap is off.
    const drawerLast = screen.getByTestId('finding-dismiss');
    expect(fireEvent.keyDown(drawerLast, { key: 'Tab' })).toBe(true);

    fireEvent.click(close);
    expect(findRunPanel()).toBeNull();
    expect(document.activeElement).toBe(remediate);
    // Its trap works again.
    drawerLast.focus();
    expect(fireEvent.keyDown(drawerLast, { key: 'Tab' })).toBe(false);
    expect(document.activeElement).toBe(screen.getByTestId('finding-drawer-close'));
  });
});
