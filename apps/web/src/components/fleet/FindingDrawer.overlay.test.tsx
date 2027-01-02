import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/lib/i18n';

// The finding drawer as an overlay on the shared Drawer (#13852): width,
// Escape order under the run-progress panel, focus trap and return, backdrop,
// and the scrolling body.

const { getFindingMock, getRunMock, patchFindingMock } = vi.hoisted(() => ({
  getFindingMock: vi.fn(),
  getRunMock: vi.fn(),
  patchFindingMock: vi.fn(),
}));
vi.mock('@/services/fleetFindings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/fleetFindings')>()),
  listFindings: vi.fn(),
  getFinding: getFindingMock,
  patchFinding: patchFindingMock,
  getRun: getRunMock,
}));

vi.mock('./FindingMembersList', () => ({
  FindingMembersList: ({ findingId }: { findingId: string }) => (
    <div data-testid="finding-members-stub" data-finding={findingId}>
      <button type="button" data-testid="member-control">member</button>
    </div>
  ),
}));

import FindingDrawer from './FindingDrawer';
import { useAuthStore } from '@/stores/auth';
import RunProgressPanel from './RunProgressPanel';
import type { FleetFindingDetail } from '@/services/fleetFindings';

const FINDING_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function detail(over: Partial<FleetFindingDetail> = {}): FleetFindingDetail {
  return {
    id: FINDING_ID,
    orgId: '11111111-1111-4111-8111-111111111111',
    orgName: 'Org One',
    kind: 'reliability_offenders',
    semanticKey: 'crash_loop',
    status: 'open',
    severity: 'error',
    title: 'Repeat crashers in the fleet',
    summary: 'Three devices crashed this week.',
    evidence: { window: '7d' },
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
    members: [],
    runs: [],
    ...over,
  } as FleetFindingDetail;
}

beforeEach(() => {
  useAuthStore.setState({ user: { id: 'u1', email: 'u@example.com', name: 'U', permissions: [{ resource: '*', action: '*' }] } } as never);
  getFindingMock.mockReset();
  getFindingMock.mockResolvedValue(detail());
  getRunMock.mockReset();
  getRunMock.mockReturnValue(new Promise(() => undefined));
});

const drawer = () => screen.getByTestId('finding-drawer');

let pageAfter: HTMLButtonElement | null = null;
/** A page control after the drawer in document order (the drawer is portaled
 *  to the end of the body, so this is appended once it is open). */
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

/** Walks the whole cycle both ways with real Tab moves: every stop is inside
 *  the drawer, never the page before or after it. */
async function expectTabsStayInside(user: ReturnType<typeof userEvent.setup>) {
  for (const shift of [true, false]) {
    for (let i = 0; i < 8; i += 1) {
      await user.tab({ shift });
      expect(drawer().contains(document.activeElement)).toBe(true);
    }
  }
}
const loaded = () => screen.findByTestId('finding-remediate');

describe('FindingDrawer on the shared Drawer', () => {
  it('is the shared Drawer at max-w-4xl, named by the finding title', async () => {
    render(<FindingDrawer findingId={FINDING_ID} onClose={vi.fn()} />);
    await loaded();
    const panel = drawer();
    expect(panel).toHaveAttribute('role', 'dialog');
    expect(panel).toHaveAttribute('aria-modal', 'true');
    expect(panel.className).toContain('max-w-4xl');
    expect(panel.className).toContain('drawer-panel');
    expect(screen.getByRole('dialog', { name: 'Repeat crashers in the fleet' })).toBe(panel);
    // The header holds the title and the close button; the status line sits under it.
    expect(within(panel).getByTestId('finding-drawer-close')).toBeInTheDocument();
    expect(within(panel).getByTestId('finding-drawer-meta')).toHaveTextContent('Org One');
  });

  it('closes on Escape', async () => {
    const onClose = vi.fn();
    render(<FindingDrawer findingId={FINDING_ID} onClose={onClose} />);
    fireEvent.keyDown(await loaded(), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('while the run-progress panel is open, Escape closes that panel first and the drawer next', async () => {
    const onDrawerClose = vi.fn();
    function Harness() {
      const [runOpen, setRunOpen] = useState(true);
      return (
        <>
          <FindingDrawer findingId={FINDING_ID} onClose={onDrawerClose} />
          {runOpen && <RunProgressPanel runId="run-1" onClose={() => setRunOpen(false)} />}
        </>
      );
    }
    render(<Harness />);
    const remediate = await loaded();
    const panel = screen.getByTestId('run-progress');
    await waitFor(() => expect(panel.contains(document.activeElement)).toBe(true));
    // Pressed in the drawer before the panel has the focus: the drawer leaves it alone.
    fireEvent.keyDown(remediate, { key: 'Escape' });
    expect(onDrawerClose).not.toHaveBeenCalled();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByTestId('run-progress')).toBeNull();
    expect(onDrawerClose).not.toHaveBeenCalled();

    fireEvent.keyDown(remediate, { key: 'Escape' });
    expect(onDrawerClose).toHaveBeenCalledTimes(1);
  });

  it('traps Tab inside the drawer', async () => {
    render(<FindingDrawer findingId={FINDING_ID} onClose={vi.fn()} />);
    await loaded();
    const close = screen.getByTestId('finding-drawer-close');
    const lastControl = screen.getByTestId('finding-dismiss');
    lastControl.focus();
    fireEvent.keyDown(lastControl, { key: 'Tab' });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(lastControl);
  });

  it('returns focus to the control that opened it when it closes', async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" data-testid="opener" onClick={() => setOpen(true)}>open</button>
          {open && <FindingDrawer findingId={FINDING_ID} onClose={() => setOpen(false)} />}
        </>
      );
    }
    render(<Harness />);
    const opener = screen.getByTestId('opener');
    opener.focus();
    fireEvent.click(opener);
    await loaded();
    await waitFor(() => expect(drawer().contains(document.activeElement)).toBe(true));
    fireEvent.click(screen.getByTestId('finding-drawer-close'));
    expect(screen.queryByTestId('finding-drawer')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it('closes on a backdrop click and not on a click inside the panel', async () => {
    const onClose = vi.fn();
    render(<FindingDrawer findingId={FINDING_ID} onClose={onClose} />);
    await loaded();
    fireEvent.click(screen.getByTestId('finding-evidence'));
    fireEvent.click(drawer());
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('finding-drawer-backdrop'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('scrolls the members inside the body while the header and the finding actions stay put', async () => {
    render(<FindingDrawer findingId={FINDING_ID} onClose={vi.fn()} />);
    await loaded();
    const body = screen.getByTestId('finding-drawer-body');
    expect(body.className.split(' ')).toEqual(expect.arrayContaining(['flex-1', 'min-h-0', 'overflow-y-auto']));
    expect(body.parentElement?.closest('[data-testid="finding-drawer"]')).toBe(drawer());
    expect(body).toContainElement(screen.getByTestId('finding-members-stub'));
    // Header and actions are outside the scrolling body.
    expect(body).not.toContainElement(screen.getByTestId('finding-drawer-close'));
    expect(body).not.toContainElement(screen.getByTestId('finding-remediate'));
    // The list's bulk bar sticks to the top of the scrolling body.
    const members = screen.getByTestId('finding-drawer-members');
    expect(body).toContainElement(members);
    expect(members.className).toContain('[&_[data-testid=finding-members-list-bulk]]:sticky');
    expect(members.className).toContain('[&_[data-testid=finding-members-list-bulk]]:top-0');
  });

  it.each([
    ['Acknowledge', 'finding-ack', 'open', 'acknowledge'],
    ['Reopen', 'finding-reopen', 'dismissed', 'reopen'],
  ] as const)(
    'after %s resolves and its button unmounts, Tab and Shift+Tab stay inside and Escape closes',
    async (_name, testId, from, action) => {
      const user = userEvent.setup();
      getFindingMock.mockResolvedValue(detail({ status: from }));
      let settle: () => void = () => undefined;
      patchFindingMock.mockImplementation(
        () => new Promise((resolve) => {
          settle = () => resolve(detail({ status: action === 'acknowledge' ? 'acknowledged' : 'open' }));
        }),
      );
      const onClose = vi.fn();
      render(
        <>
          <button type="button" data-testid="page-before">page before</button>
          <FindingDrawer findingId={FINDING_ID} onClose={onClose} />
        </>,
      );
      const button = await screen.findByTestId(testId);
      appendPageAfter();
      await waitFor(() => expect(drawer().contains(document.activeElement)).toBe(true));
      await user.click(button);
      settle();
      await waitFor(() => expect(screen.queryByTestId(testId)).toBeNull());
      // Focus is back in the drawer, not on the page body.
      await waitFor(() => expect(drawer().contains(document.activeElement)).toBe(true));
      await expectTabsStayInside(user);
      await user.keyboard('{Escape}');
      expect(onClose).toHaveBeenCalledTimes(1);
    },
  );

  it('after the dismiss confirm resolves and unmounts, Tab stays inside, also from the page body, and Escape closes', async () => {
    const user = userEvent.setup();
    patchFindingMock.mockResolvedValue(detail({ status: 'dismissed', dismissNotes: 'noise' }));
    const onClose = vi.fn();
    render(
      <>
        <button type="button" data-testid="page-before">page before</button>
        <FindingDrawer findingId={FINDING_ID} onClose={onClose} />
      </>,
    );
    await user.click(await screen.findByTestId('finding-dismiss'));
    appendPageAfter();
    await user.type(screen.getByTestId('finding-dismiss-notes'), 'noise');
    await user.click(screen.getByTestId('finding-dismiss-confirm'));
    await waitFor(() => expect(screen.queryByTestId('finding-dismiss-confirm')).toBeNull());
    await waitFor(() => expect(drawer().contains(document.activeElement)).toBe(true));
    await expectTabsStayInside(user);
    // Even with focus knocked to the page body, the drawer still holds the keyboard.
    for (const shift of [false, true]) {
      (document.activeElement as HTMLElement).blur();
      await user.tab({ shift });
      expect(drawer().contains(document.activeElement)).toBe(true);
    }
    (document.activeElement as HTMLElement).blur();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
