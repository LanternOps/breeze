import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getFindingMock, patchFindingMock } = vi.hoisted(() => ({
  getFindingMock: vi.fn(),
  patchFindingMock: vi.fn(),
}));

vi.mock('@/services/fleetFindings', () => ({
  listFindings: vi.fn(),
  getFinding: getFindingMock,
  patchFinding: patchFindingMock,
}));

const { handleActionErrorMock } = vi.hoisted(() => ({ handleActionErrorMock: vi.fn() }));
vi.mock('@/lib/runAction', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/runAction')>();
  return { ...actual, handleActionError: handleActionErrorMock };
});

// The members list is the shared device list (FindingDrawer.members.test.tsx);
// here it is a marker of the finding and organization it lists.
vi.mock('./FindingMembersList', () => ({
  FindingMembersList: ({ findingId, orgId }: { findingId: string; orgId: string }) => (
    <div data-testid="finding-members-stub" data-finding={findingId} data-org={orgId} />
  ),
}));

import FindingDrawer from './FindingDrawer';
import { useAuthStore } from '@/stores/auth';
import type { FleetFindingDetail } from '@/services/fleetFindings';

const FINDING_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DEVICE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const RUN_ID = 'rrrrrrrr-rrrr-4rrr-8rrr-rrrrrrrrrrrr';

function detail(overrides: Partial<FleetFindingDetail> = {}): FleetFindingDetail {
  return {
    id: FINDING_ID,
    orgId: '11111111-1111-4111-8111-111111111111',
    orgName: 'Acme Corp',
    kind: 'reliability_offenders',
    semanticKey: 'crash_loop',
    status: 'open',
    severity: 'error',
    title: 'Repeat crashers in the fleet',
    summary: 'Three devices crashed more than five times this week.',
    evidence: { window: '7d', crashThreshold: 5 },
    deviceCount: 3,
    revision: 2,
    firstSeenAt: '2026-08-01T10:00:00.000Z',
    lastSeenAt: '2026-08-07T10:00:00.000Z',
    acknowledgedAt: null,
    acknowledgedBy: null,
    dismissedAt: null,
    dismissedBy: null,
    dismissNotes: null,
    resolvedAt: null,
    resolutionReason: null,
    members: [
      {
        deviceId: DEVICE_ID,
        hostname: 'WS-ACME-01',
        displayName: null,
        siteId: '33333333-3333-4333-8333-333333333333',
        sourceKind: 'reliability_score',
        osType: 'windows',
        memberEvidence: { crashes: 9 },
        firstSeenAt: '2026-08-01T10:00:00.000Z',
        lastSeenAt: '2026-08-07T10:00:00.000Z',
      },
    ],
    runs: [
      {
        id: RUN_ID,
        actionKind: 'command',
        scriptId: null,
        commandType: 'restart_service',
        status: 'partial',
        targetCount: 3,
        succeededCount: 2,
        failedCount: 1,
        skippedCount: 0,
        createdAt: '2026-08-06T10:00:00.000Z',
        startedAt: '2026-08-06T10:00:05.000Z',
        completedAt: '2026-08-06T10:02:00.000Z',
      },
    ],
    ...overrides,
  };
}

const may = (...permissions: Array<[string, string]>) =>
  useAuthStore.setState({ user: { id: 'u1', email: 'u@example.com', name: 'U', permissions: permissions.map(([resource, action]) => ({ resource, action })) } } as never);

beforeEach(() => {
  may(['*', '*']);
  getFindingMock.mockResolvedValue(detail());
  patchFindingMock.mockImplementation(async (id: string, action: string) =>
    detail({ id, status: action === 'acknowledge' ? 'acknowledged' : 'dismissed' })
  );
});

describe('FindingDrawer content', () => {
  it('renders the summary, evidence, members and run history', async () => {
    render(<FindingDrawer findingId={FINDING_ID} onClose={vi.fn()} />);

    await waitFor(() => expect(screen.getByTestId('finding-drawer')).toBeTruthy());
    expect(screen.getByText('Repeat crashers in the fleet')).toBeTruthy();
    expect(screen.getByText(/Three devices crashed/)).toBeTruthy();

    expect(screen.getByTestId('finding-evidence').textContent).toContain('crashThreshold');

    const members = screen.getByTestId('finding-members-stub');
    expect(members.getAttribute('data-finding')).toBe(FINDING_ID);
    expect(members.getAttribute('data-org')).toBe('11111111-1111-4111-8111-111111111111');

    const run = screen.getByTestId(`finding-run-${RUN_ID}`);
    expect(run.textContent).toContain('2');
    expect(run.textContent).toContain('1');
  });

  it.each([['an empty object', {}], ['an empty array', []]])(
    'shows no Evidence section for %s (never raw braces)',
    async (_label, evidence) => {
      getFindingMock.mockResolvedValue(detail({ evidence: evidence as Record<string, unknown> }));
      render(<FindingDrawer findingId={FINDING_ID} onClose={vi.fn()} />);

      await waitFor(() => expect(screen.getByTestId('finding-drawer')).toBeTruthy());
      expect(screen.queryByTestId('finding-evidence')).toBeNull();
      expect(screen.queryByText('Evidence')).toBeNull();
    }
  );

  it("never shows the previous finding's details or members while another finding loads", async () => {
    const OTHER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    let release: (d: FleetFindingDetail) => void = () => undefined;
    const view = render(<FindingDrawer findingId={FINDING_ID} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('finding-members-stub')).toBeTruthy());

    getFindingMock.mockImplementation(() => new Promise<FleetFindingDetail>((resolve) => { release = resolve; }));
    view.rerender(<FindingDrawer findingId={OTHER_ID} onClose={vi.fn()} />);
    expect(screen.getByTestId('finding-drawer-loading')).toBeTruthy();
    expect(screen.queryByText('Repeat crashers in the fleet')).toBeNull();
    expect(screen.queryByTestId('finding-members-stub')).toBeNull();
    // The lifecycle buttons act on the open id, so none is offered for the old details.
    expect(screen.queryByTestId('finding-ack')).toBeNull();

    release(detail({ id: OTHER_ID, title: 'Another finding' }));
    await waitFor(() => expect(screen.getByTestId('finding-members-stub').getAttribute('data-finding')).toBe(OTHER_ID));
    expect(screen.getByText('Another finding')).toBeTruthy();
  });

  it('surfaces a load failure instead of rendering an empty drawer', async () => {
    getFindingMock.mockRejectedValue(new Error('nope'));
    render(<FindingDrawer findingId={FINDING_ID} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('finding-drawer-error')).toBeTruthy());
  });

  it('renders a remediate button carrying the device count and invokes onRemediate', async () => {
    const onRemediate = vi.fn();
    render(<FindingDrawer findingId={FINDING_ID} onClose={vi.fn()} onRemediate={onRemediate} />);

    await waitFor(() => expect(screen.getByTestId('finding-remediate')).toBeTruthy());
    const button = screen.getByTestId('finding-remediate');
    expect(button.textContent).toContain('3');

    fireEvent.click(button);
    expect(onRemediate).toHaveBeenCalledTimes(1);
    expect(onRemediate.mock.calls[0][0]).toMatchObject({ id: FINDING_ID });
  });
});

describe('FindingDrawer lifecycle', () => {
  it('acknowledges an open finding and reports the new status upward', async () => {
    const onStatusChange = vi.fn();
    render(
      <FindingDrawer findingId={FINDING_ID} onClose={vi.fn()} onStatusChange={onStatusChange} />
    );
    await waitFor(() => expect(screen.getByTestId('finding-ack')).toBeTruthy());

    fireEvent.click(screen.getByTestId('finding-ack'));

    await waitFor(() => expect(patchFindingMock).toHaveBeenCalledWith(FINDING_ID, 'acknowledge'));
    await waitFor(() =>
      expect(onStatusChange).toHaveBeenCalledWith(expect.objectContaining({ status: 'acknowledged' }))
    );
    await waitFor(() => expect(screen.queryByTestId('finding-ack')).toBeNull());
  });

  it('requires notes before a dismiss can be confirmed', async () => {
    render(<FindingDrawer findingId={FINDING_ID} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('finding-dismiss')).toBeTruthy());

    fireEvent.click(screen.getByTestId('finding-dismiss'));

    const confirm = screen.getByTestId('finding-dismiss-confirm') as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(confirm);
    expect(patchFindingMock).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId('finding-dismiss-notes'), {
      target: { value: 'Known false positive on the lab subnet' },
    });
    expect((screen.getByTestId('finding-dismiss-confirm') as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByTestId('finding-dismiss-confirm'));
    await waitFor(() =>
      expect(patchFindingMock).toHaveBeenCalledWith(
        FINDING_ID,
        'dismiss',
        'Known false positive on the lab subnet'
      )
    );
  });

  it('offers reopen for a dismissed finding and not for an open one', async () => {
    getFindingMock.mockResolvedValue(detail({ status: 'dismissed', dismissNotes: 'not real' }));
    render(<FindingDrawer findingId={FINDING_ID} onClose={vi.fn()} />);

    await waitFor(() => expect(screen.getByTestId('finding-reopen')).toBeTruthy());
    expect(screen.queryByTestId('finding-ack')).toBeNull();

    fireEvent.click(screen.getByTestId('finding-reopen'));
    await waitFor(() => expect(patchFindingMock).toHaveBeenCalledWith(FINDING_ID, 'reopen'));
  });

  it('does not offer lifecycle actions on a resolved finding', async () => {
    getFindingMock.mockResolvedValue(detail({ status: 'resolved', resolvedAt: '2026-08-07T00:00:00.000Z' }));
    render(<FindingDrawer findingId={FINDING_ID} onClose={vi.fn()} />);

    await waitFor(() => expect(screen.getByTestId('finding-drawer')).toBeTruthy());
    expect(screen.queryByTestId('finding-ack')).toBeNull();
    expect(screen.queryByTestId('finding-dismiss')).toBeNull();
    expect(screen.queryByTestId('finding-reopen')).toBeNull();
  });

  it('hides remediate on a resolved finding and explains the closed state', async () => {
    getFindingMock.mockResolvedValue(
      detail({
        status: 'resolved',
        resolvedAt: '2026-08-07T00:00:00.000Z',
        resolutionReason: 'crash rate returned to baseline',
      })
    );
    render(<FindingDrawer findingId={FINDING_ID} onClose={vi.fn()} />);

    await waitFor(() => expect(screen.getByTestId('finding-resolved-note')).toBeTruthy());
    expect(screen.queryByTestId('finding-remediate')).toBeNull();
    expect(screen.getByTestId('finding-resolved-reason').textContent).toContain(
      'crash rate returned to baseline'
    );
  });

  it('hides remediate on a dismissed finding', async () => {
    getFindingMock.mockResolvedValue(detail({ status: 'dismissed', dismissNotes: 'not real' }));
    render(<FindingDrawer findingId={FINDING_ID} onClose={vi.fn()} />);

    await waitFor(() => expect(screen.getByTestId('finding-reopen')).toBeTruthy());
    expect(screen.queryByTestId('finding-remediate')).toBeNull();
    expect(screen.queryByTestId('finding-resolved-note')).toBeNull();
  });

  it('disables remediate and explains why when a finding has zero devices left', async () => {
    getFindingMock.mockResolvedValue(detail({ status: 'open', deviceCount: 0, members: [] }));
    render(<FindingDrawer findingId={FINDING_ID} onClose={vi.fn()} />);

    await waitFor(() => expect(screen.getByTestId('finding-remediate')).toBeTruthy());
    const button = screen.getByTestId('finding-remediate') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute('aria-describedby')).toBe('finding-remediate-disabled-reason');
    expect(screen.getByTestId('finding-remediate-disabled-reason')).toBeTruthy();
  });

  it("a lifecycle answer for a finding left meanwhile does not replace the open finding's details", async () => {
    const OTHER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    let answer: (d: FleetFindingDetail) => void = () => undefined;
    patchFindingMock.mockImplementation(() => new Promise<FleetFindingDetail>((resolve) => { answer = resolve; }));
    const onStatusChange = vi.fn();
    const view = render(<FindingDrawer findingId={FINDING_ID} onClose={vi.fn()} onStatusChange={onStatusChange} />);
    await waitFor(() => expect(screen.getByTestId('finding-ack')).toBeTruthy());
    fireEvent.click(screen.getByTestId('finding-ack'));

    getFindingMock.mockResolvedValue(detail({ id: OTHER_ID, title: 'Another finding' }));
    view.rerender(<FindingDrawer findingId={OTHER_ID} onClose={vi.fn()} onStatusChange={onStatusChange} />);
    await waitFor(() => expect(screen.getByText('Another finding')).toBeTruthy());

    answer(detail({ id: FINDING_ID, status: 'acknowledged' }));
    // The feed still hears about the finding that changed.
    await waitFor(() => expect(onStatusChange).toHaveBeenCalledWith(expect.objectContaining({ id: FINDING_ID })));
    expect(screen.getByText('Another finding')).toBeTruthy();
    expect(screen.getByTestId('finding-members-stub').getAttribute('data-finding')).toBe(OTHER_ID);
    expect(screen.getByTestId('finding-ack')).toBeTruthy();
  });

  it('routes a lifecycle failure through handleActionError rather than swallowing it', async () => {
    patchFindingMock.mockRejectedValue(new Error('server said no'));
    render(<FindingDrawer findingId={FINDING_ID} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('finding-ack')).toBeTruthy());

    fireEvent.click(screen.getByTestId('finding-ack'));

    await waitFor(() => expect(handleActionErrorMock).toHaveBeenCalledTimes(1));
    // the finding stays in its pre-mutation state
    expect(screen.getByTestId('finding-ack')).toBeTruthy();
  });
});

describe('FindingDrawer for a person with fewer permissions', () => {
  const OFFERED = ['finding-remediate', 'finding-ack', 'finding-dismiss', 'finding-reopen'];
  const offered = () => OFFERED.filter((id) => screen.queryByTestId(id));

  it.each<[string, Array<[string, string]>, string, string[]]>([
    ['read only', [['devices', 'read']], 'open', []],
    ['read only, a dismissed finding', [['devices', 'read']], 'dismissed', []],
    ['write, not execute', [['devices', 'read'], ['devices', 'write']], 'open', ['finding-ack', 'finding-dismiss']],
    ['write, not execute, an acknowledged finding', [['devices', 'read'], ['devices', 'write']], 'acknowledged', ['finding-dismiss', 'finding-reopen']],
    ['execute, not write', [['devices', 'read'], ['devices', 'execute']], 'open', ['finding-remediate']],
  ])('%s: only what the server would do', async (_name, permissions, status, expected) => {
    may(...permissions);
    getFindingMock.mockResolvedValue(detail({ status: status as FleetFindingDetail['status'] }));
    render(<FindingDrawer findingId={FINDING_ID} onClose={vi.fn()} />);
    await screen.findByTestId('finding-members-stub');
    expect(offered()).toEqual(expected);
  });

  it('a note being typed goes with the permission', async () => {
    render(<FindingDrawer findingId={FINDING_ID} onClose={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('finding-dismiss'));
    expect(screen.getByTestId('finding-dismiss-confirm')).toBeTruthy();
    act(() => may(['devices', 'read']));
    expect(screen.queryByTestId('finding-dismiss-confirm')).toBeNull();
  });
});

describe('the fix of a run', () => {
  it.each([
    ['command', 'restart_service', 'Restart a service'],
    ['command', 'reboot', 'Reboot devices'],
    ['script', null, 'Run a script'],
    ['command', 'made_up_later', 'made_up_later'],
  ])('%s %s reads "%s" in the history', async (actionKind, commandType, words) => {
    const [run] = detail().runs;
    getFindingMock.mockResolvedValue(detail({ runs: [{ ...run!, actionKind, commandType } as never] }));
    render(<FindingDrawer findingId={FINDING_ID} onClose={vi.fn()} />);
    expect(await screen.findByTestId(`finding-run-${RUN_ID}`)).toHaveTextContent(words);
  });
});

describe('reading the history of runs again', () => {
  const OTHER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const drawer = (id: string, runsRevision: number) => <FindingDrawer findingId={id} onClose={vi.fn()} runsRevision={runsRevision} />;
  /** The finding is open and its history could not be read again. */
  const failed = async () => {
    const view = render(drawer(FINDING_ID, 0));
    await screen.findByTestId(`finding-run-${RUN_ID}`);
    getFindingMock.mockRejectedValueOnce(new Error('down'));
    view.rerender(drawer(FINDING_ID, 1));
    await screen.findByTestId('finding-runs-stale');
    return view;
  };

  it('Retry shows that it waits, takes no second press, and can be pressed again after another failure', async () => {
    await failed();
    let refuse!: (cause: Error) => void;
    getFindingMock.mockImplementationOnce(() => new Promise((_, reject) => { refuse = reject; }));
    const reads = getFindingMock.mock.calls.length;
    const retry = screen.getByTestId('finding-runs-stale-retry');
    expect(retry).not.toHaveAttribute('aria-disabled');
    fireEvent.click(retry);
    expect(retry).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(retry);
    expect(getFindingMock).toHaveBeenCalledTimes(reads + 1);

    await act(async () => refuse(new Error('down')));
    expect(screen.getByTestId('finding-runs-stale-retry')).not.toHaveAttribute('aria-disabled');
  });

  it('a finding opened while another one is read does not wait for it', async () => {
    const view = await failed();
    getFindingMock.mockImplementationOnce(() => new Promise(() => {}));
    fireEvent.click(screen.getByTestId('finding-runs-stale-retry'));
    expect(screen.getByTestId('finding-runs-stale-retry')).toHaveAttribute('aria-disabled', 'true');
    view.rerender(drawer(OTHER_ID, 1));
    // What was known of this finding stands again until its own read is answered.
    let answer!: (read: ReturnType<typeof detail>) => void;
    getFindingMock.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    view.rerender(drawer(FINDING_ID, 1));
    expect(screen.getByTestId('finding-runs-stale-retry')).not.toHaveAttribute('aria-disabled');
    await act(async () => answer(detail()));
    expect(screen.queryByTestId('finding-runs-stale')).toBeNull();
  });

  it('an older answer does not take away that a later read of the runs failed', async () => {
    let answer!: (read: ReturnType<typeof detail>) => void;
    const view = render(drawer(OTHER_ID, 0));
    await act(async () => {});
    getFindingMock.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    view.rerender(drawer(FINDING_ID, 0));
    getFindingMock.mockRejectedValueOnce(new Error('down'));
    await act(async () => view.rerender(drawer(FINDING_ID, 1)));
    await act(async () => answer(detail()));
    expect(screen.getByTestId('finding-runs-stale')).toBeInTheDocument();
  });

  it('a finding that was read whole again does not say that its latest runs are missing', async () => {
    const view = await failed();
    view.rerender(drawer(OTHER_ID, 1));
    await waitFor(() => expect(screen.queryByTestId('finding-runs-stale')).toBeNull());
    await act(async () => {});
    view.rerender(drawer(FINDING_ID, 1));
    await screen.findByTestId(`finding-run-${RUN_ID}`);
    await act(async () => {});
    expect(screen.queryByTestId('finding-runs-stale')).toBeNull();
  });
});
