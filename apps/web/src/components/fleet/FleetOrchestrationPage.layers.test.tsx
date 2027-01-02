import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
vi.mock('@/hooks/useOrgScope', () => ({
  getOrgScope: () => ({ scope: 'all' }),
  useOrgScope: () => ({ ready: true, status: 'resolved', scope: 'all', orgId: null, org: null, error: null }),
  orgScopeKey: () => 'scope:all',
}));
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
  // The drawer takes the focus one frame after it opens. No person starts a run before that.
  await waitFor(() => expect(screen.getByTestId('finding-drawer')).toContainElement(document.activeElement as HTMLElement));
  // A real click focuses the button; the remediation dialog hands focus back
  // to it when the run starts.
  remediate.focus();
  fireEvent.click(remediate);
  fireEvent.click(await screen.findByTestId('fix-picker-start'));
  await screen.findByTestId('run-progress-backdrop');
  // The shared Drawer takes the focus one frame after it opens.
  await waitFor(() => expect(runPanel()).toContainElement(document.activeElement as HTMLElement));
  return remediate;
}

const escape = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

const findRunPanel = () => screen.queryByRole('dialog', { name: 'Remediation run' });
const runPanel = () => {
  const el = findRunPanel();
  if (!el) throw new Error('no run-progress panel');
  return el;
};
let pageAfter: HTMLButtonElement | null = null;
/** A page control after every overlay in document order. */
function appendPageAfter() {
  pageAfter = document.createElement('button');
  pageAfter.type = 'button';
  pageAfter.textContent = 'page after';
  document.body.appendChild(pageAfter);
}
afterEach(() => {
  pageAfter?.remove();
  pageAfter = null;
});

/** Real Tab moves both ways: every stop is inside the given layer. */
async function expectCycleWithin(user: ReturnType<typeof userEvent.setup>, layer: () => Element) {
  for (const shift of [true, false]) {
    for (let i = 0; i < 6; i += 1) {
      await user.tab({ shift });
      expect(layer().contains(document.activeElement)).toBe(true);
    }
  }
}

const follows = (a: Element, b: Element) => Boolean(b.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING);

describe('the run-progress panel over the finding drawer', () => {
  it('is layered above the drawer: later in the body, at the same layer', async () => {
    await openRunOverDrawer();
    const drawerLayer = screen.getByTestId('finding-drawer-backdrop');
    const backdrop = screen.getByTestId('run-progress-backdrop');
    expect(backdrop.parentElement).toBe(document.body);
    expect(follows(backdrop, drawerLayer)).toBe(true);
    expect(follows(runPanel(), drawerLayer)).toBe(true);
    for (const el of [drawerLayer, backdrop]) expect(el.className).toContain('z-50');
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
    const user = userEvent.setup();
    // A failed read gives the panel two controls: Close and Retry.
    getRunMock.mockRejectedValue(new Error('read failed'));
    const remediate = await openRunOverDrawer();
    appendPageAfter();
    const close = await screen.findByTestId('run-progress-close');
    await screen.findByTestId('run-progress-retry');

    // Both ways round, from the panel itself: never the drawer under it, never the page.
    await expectCycleWithin(user, runPanel);
    (runPanel() as HTMLElement).focus();
    await expectCycleWithin(user, runPanel);

    await user.click(close);
    expect(findRunPanel()).toBeNull();
    expect(document.activeElement).toBe(remediate);
    // The drawer's trap holds again.
    await expectCycleWithin(user, () => screen.getByTestId('finding-drawer'));
  });

  it('after a successful Retry unmounts the focused button, Tab and Shift+Tab stay in the panel', async () => {
    const user = userEvent.setup();
    // The first read fails; Retry's read succeeds with a finished run, so the
    // error banner (and the focused Retry button) unmounts.
    getRunMock.mockRejectedValueOnce(new Error('read failed')).mockResolvedValue({
      id: 'run-1',
      orgId: finding.orgId,
      findingId: FINDING_ID,
      findingRevision: 1,
      actionKind: 'command',
      scriptId: null,
      commandType: 'reboot',
      parameterSnapshot: {},
      status: 'succeeded',
      targetCount: 0,
      succeededCount: 0,
      failedCount: 0,
      skippedCount: 0,
      createdAt: '2026-12-07T10:00:00.000Z',
      startedAt: '2026-12-07T10:00:01.000Z',
      completedAt: '2026-12-07T10:01:00.000Z',
      targets: [],
    });
    await openRunOverDrawer();
    appendPageAfter();
    const retry = await screen.findByTestId('run-progress-retry');
    await user.click(retry);
    await waitFor(() => expect(screen.queryByTestId('run-progress-retry')).toBeNull());
    // Focus is back in the panel, not on the page body.
    await waitFor(() => expect(runPanel().contains(document.activeElement)).toBe(true));
    await expectCycleWithin(user, runPanel);
    // And from the page body too.
    for (const shift of [false, true]) {
      (document.activeElement as HTMLElement).blur();
      await user.tab({ shift });
      expect(runPanel().contains(document.activeElement)).toBe(true);
    }
  });
});
