import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FleetDesignApplyPreview, FleetDesignApplyResult, FleetDesignOutcome, FleetDesignRollbackResult } from '@breeze/shared';
import { expectReady, expectWaiting, held } from '@/testUtils/waitingButton';
import { showToast } from '../shared/Toast';
import ApplyDrawer from './ApplyDrawer';

const previewApplyMock = vi.fn();
const applyMock = vi.fn();
const rollbackMock = vi.fn();

vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/api/fleetDesign', () => ({
  previewApply: (...args: unknown[]) => previewApplyMock(...args),
  apply: (...args: unknown[]) => applyMock(...args),
  rollback: (...args: unknown[]) => rollbackMock(...args),
}));

const jsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

function deferred() {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>((r) => { resolve = r; });
  return { promise, resolve };
}

const EMPTY_PREVIEW: FleetDesignApplyPreview = {
  functions: [],
  policies: [],
  retired: [],
  scripts: [],
  roleCorrections: [],
  alreadyApplied: [],
  blockers: [],
};

const EMPTY_BASE = { functions: [], monitoring: [], retired: [], automation: [], legacy: [], roleCorrections: [] };

describe('ApplyDrawer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('disables Confirm when nothing is selected', async () => {
    previewApplyMock.mockResolvedValue(jsonResponse(EMPTY_PREVIEW));
    render(
      <ApplyDrawer open reportRunId="run-1" approvalBase={EMPTY_BASE} onClose={vi.fn()} onApplied={vi.fn()} />,
    );

    await waitFor(() => expect(previewApplyMock).toHaveBeenCalled());
    expect(screen.getByTestId('fleet-design-apply-drawer-nothing-selected')).toBeTruthy();
    expect(screen.getByTestId('fleet-design-apply-drawer-confirm')).toHaveAttribute('aria-disabled', 'true');
  });

  // D8 (v0.116.0 sweep): the drawer hardcoded pct:100 for every function
  // instead of reading the report's actual confidence, and "1 rules"/"1
  // watches" was not pluralized.
  it('shows the real confidence from the report and pluralizes watch/rule counts (sweep D8)', async () => {
    const preview: FleetDesignApplyPreview = {
      ...EMPTY_PREVIEW,
      functions: [
        { functionKey: 'workstation', label: 'Workstation', groupId: null, groupName: 'Workstation', deviceCount: 3, devicesAdded: [], devicesRemoved: [], keptManual: 0, missingDevices: [] },
      ],
      policies: [
        { functionKey: 'workstation', policyName: 'Fleet Design: Workstation', watchCount: 1, ruleCount: 1, displaces: [] },
      ],
    };
    previewApplyMock.mockResolvedValue(jsonResponse(preview));
    const base = { ...EMPTY_BASE, functions: ['workstation'] };
    render(
      <ApplyDrawer
        open
        reportRunId="run-1"
        approvalBase={base}
        onClose={vi.fn()}
        onApplied={vi.fn()}
        functionConfidence={{ workstation: 0.62 }}
      />,
    );

    await waitFor(() => expect(previewApplyMock).toHaveBeenCalled());
    expect(screen.getByText(/62% confidence/)).toBeTruthy();
    expect(screen.queryByText(/100% confidence/)).toBeNull();
    expect(screen.getByText(/1 watch\b/)).toBeTruthy();
    expect(screen.getByText(/1 rule\b/)).toBeTruthy();
    expect(screen.queryByText(/1 rules/)).toBeNull();
    expect(screen.queryByText(/1 watches/)).toBeNull();
  });

  it('shows displacements and keeps Confirm disabled until every one is accepted', async () => {
    const preview: FleetDesignApplyPreview = {
      ...EMPTY_PREVIEW,
      policies: [
        {
          functionKey: 'workstation',
          policyName: 'Fleet Design: Workstation',
          watchCount: 1,
          ruleCount: 0,
          displaces: [
            { policyId: 'policy-a', policyName: 'Existing Monitors A', featureType: 'monitors', deviceCount: 4 },
            { policyId: 'policy-b', policyName: 'Existing Monitors B', featureType: 'monitors', deviceCount: 4 },
          ],
        },
      ],
    };
    previewApplyMock.mockResolvedValue(jsonResponse(preview));
    const base = { ...EMPTY_BASE, monitoring: ['monitoring:workstation:watch:0'], functions: ['workstation'] };
    render(<ApplyDrawer open reportRunId="run-1" approvalBase={base} onClose={vi.fn()} onApplied={vi.fn()} />);

    await waitFor(() => expect(screen.getByTestId('fleet-design-apply-drawer-accept-policy-a')).toBeTruthy());
    expect(screen.getByTestId('fleet-design-apply-drawer-confirm')).toHaveAttribute('aria-disabled', 'true');

    fireEvent.click(screen.getByTestId('fleet-design-apply-drawer-accept-policy-a'));
    expect(screen.getByTestId('fleet-design-apply-drawer-confirm')).toHaveAttribute('aria-disabled', 'true');

    fireEvent.click(screen.getByTestId('fleet-design-apply-drawer-accept-policy-b'));
    expectReady(screen.getByTestId('fleet-design-apply-drawer-confirm'));
  });

  it('posts the approval body with displacementsAccepted exactly matching what was checked', async () => {
    const preview: FleetDesignApplyPreview = {
      ...EMPTY_PREVIEW,
      policies: [
        {
          functionKey: 'workstation',
          policyName: 'Fleet Design: Workstation',
          watchCount: 1,
          ruleCount: 0,
          displaces: [{ policyId: 'policy-a', policyName: 'Existing Monitors A', featureType: 'monitors', deviceCount: 4 }],
        },
      ],
    };
    previewApplyMock.mockResolvedValue(jsonResponse(preview));
    const result: FleetDesignApplyResult = { applied: ['functions:workstation'], skipped: [], partial: null, rollbackAvailable: false };
    applyMock.mockResolvedValue(jsonResponse(result));

    const base = { ...EMPTY_BASE, monitoring: ['monitoring:workstation:watch:0'], functions: ['workstation'] };
    render(<ApplyDrawer open reportRunId="run-1" approvalBase={base} onClose={vi.fn()} onApplied={vi.fn()} />);

    await waitFor(() => expect(screen.getByTestId('fleet-design-apply-drawer-accept-policy-a')).toBeTruthy());
    fireEvent.click(screen.getByTestId('fleet-design-apply-drawer-accept-policy-a'));
    fireEvent.click(screen.getByTestId('fleet-design-apply-drawer-confirm'));

    await waitFor(() => expect(applyMock).toHaveBeenCalled());
    expect(applyMock).toHaveBeenCalledWith('run-1', {
      functions: ['workstation'],
      monitoring: ['monitoring:workstation:watch:0'],
      retired: [],
      automation: [],
      legacy: [],
      roleCorrections: [],
      displacementsAccepted: ['policy-a'],
    });
  });

  describe('an answer that comes after another design was opened', () => {
    const named = (groupName: string): FleetDesignApplyPreview => ({
      ...EMPTY_PREVIEW,
      functions: [{ functionKey: 'workstation', label: 'Workstation', groupId: null, groupName, deviceCount: 3, devicesAdded: [], devicesRemoved: [], keptManual: 0, missingDevices: [] }],
    });
    const drawerOf = (reportRunId: string, open = true, onApplied = vi.fn()) => (
      <ApplyDrawer open={open} reportRunId={reportRunId} approvalBase={{ ...EMPTY_BASE, functions: ['workstation'] }} onClose={vi.fn()} onApplied={onApplied} />
    );

    it.each([
      ['a preview', (first: ReturnType<typeof deferred>) => first.resolve(jsonResponse(named('First design')))],
      ['a refusal', (first: ReturnType<typeof deferred>) => first.resolve(jsonResponse({ error: 'scripts_write_required' }, false, 403))],
    ])('%s of the earlier one is dropped', async (_name, answer) => {
      const first = deferred();
      previewApplyMock.mockImplementation((id: string) => (id === 'run-1' ? first.promise : Promise.resolve(jsonResponse(named('Second design')))));
      const { rerender } = render(drawerOf('run-1'));
      rerender(drawerOf('run-1', false));
      rerender(drawerOf('run-2'));
      expect(await screen.findByText(/Second design/)).toBeInTheDocument();
      await act(async () => { answer(first); });
      expect(screen.getByText(/Second design/)).toBeInTheDocument();
      expect(screen.queryByText(/First design/)).toBeNull();
      expect(screen.queryByTestId('fleet-design-apply-drawer-scripts-write-required')).toBeNull();
      expect(showToast).not.toHaveBeenCalled();
    });

    it('the earlier one does not end the waiting for the later one', async () => {
      const first = deferred();
      previewApplyMock.mockImplementation((id: string) => (id === 'run-1' ? first.promise : new Promise(() => {})));
      const { rerender } = render(drawerOf('run-1'));
      rerender(drawerOf('run-2'));
      await act(async () => { first.resolve(jsonResponse(named('First design'))); });
      expect(screen.getByText('Checking what this will do…')).toBeInTheDocument();
      expect(screen.queryByText(/First design/)).toBeNull();
    });

    it('what was applied of the earlier one is not shown as the result of the later one', async () => {
      const applied = deferred();
      const onApplied = vi.fn();
      applyMock.mockReturnValue(applied.promise);
      previewApplyMock.mockImplementation(async (id: string) => jsonResponse(named(id === 'run-1' ? 'First design' : 'Second design')));
      const { rerender } = render(drawerOf('run-1', true, onApplied));
      await screen.findByText(/First design/);
      fireEvent.click(screen.getByTestId('fleet-design-apply-drawer-confirm'));
      // Back in the browser: the page shows another design under the open drawer.
      rerender(drawerOf('run-2', true, onApplied));
      await screen.findByText(/Second design/);
      await act(async () => { applied.resolve(jsonResponse({ applied: [], skipped: [], rollbackAvailable: true, partial: null })); });
      expect(screen.queryByTestId('fleet-design-apply-drawer-result')).toBeNull();
      expect(onApplied).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(screen.getByTestId('fleet-design-apply-drawer-confirm')).not.toHaveAttribute('aria-disabled', 'true'));
    });
  });

  it('links the device of a corrected role', async () => {
    previewApplyMock.mockResolvedValue(jsonResponse({
      ...EMPTY_PREVIEW,
      roleCorrections: [{ deviceId: 'dev-1', hostname: 'SRV-01', from: 'workstation', to: 'server' }],
    }));
    render(<ApplyDrawer open reportRunId="run-1" approvalBase={{ ...EMPTY_BASE, roleCorrections: ['dev-1'] }} onClose={vi.fn()} onApplied={vi.fn()} />);
    expect(await screen.findByRole('link', { name: 'SRV-01' })).toHaveAttribute('href', '/devices/dev-1');
  });

  it('offers a rollback button on a partial apply result', async () => {
    previewApplyMock.mockResolvedValue(jsonResponse(EMPTY_PREVIEW));
    const partialResult: FleetDesignApplyResult = {
      applied: ['functions:workstation'],
      skipped: [],
      partial: { failedStep: 3, reason: 'policy_create_failed' },
      rollbackAvailable: true,
    };
    applyMock.mockResolvedValue(jsonResponse(partialResult));
    const rollbackResult: FleetDesignRollbackResult = { rolledBack: ['functions:workstation'], refused: [] };
    rollbackMock.mockResolvedValue(jsonResponse(rollbackResult));

    const base = { ...EMPTY_BASE, functions: ['workstation'] };
    const onApplied = vi.fn();
    render(<ApplyDrawer open reportRunId="run-1" approvalBase={base} onClose={vi.fn()} onApplied={onApplied} />);

    await waitFor(() => expect(previewApplyMock).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('fleet-design-apply-drawer-confirm'));

    await waitFor(() => expect(screen.getByTestId('fleet-design-apply-drawer-rollback')).toBeTruthy());
    fireEvent.click(screen.getByTestId('fleet-design-apply-drawer-rollback'));
    expect(rollbackMock).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByTestId('fleet-design-apply-drawer-rollback-confirm'));

    await waitFor(() => expect(rollbackMock).toHaveBeenCalledWith('run-1'));
    await waitFor(() => expect(screen.getByTestId('fleet-design-apply-drawer-rollback-result')).toBeTruthy());
    expect(onApplied).toHaveBeenCalled();
  });

  it('tells the device group from the policy of the same function', async () => {
    previewApplyMock.mockResolvedValue(jsonResponse({
      ...EMPTY_PREVIEW,
      blockers: [
        { itemRef: 'functions:workstation', reason: 'modified_since_apply' },
        { itemRef: 'policy:workstation', reason: 'modified_since_apply' },
      ],
    }));
    render(<ApplyDrawer open reportRunId="run-1" approvalBase={{ ...EMPTY_BASE, functions: ['workstation'] }} onClose={vi.fn()} onApplied={vi.fn()} />);
    const items = within(await screen.findByTestId('fleet-design-apply-drawer-blockers')).getAllByRole('listitem').map((li) => li.textContent);
    expect(items[0]).toMatch(/^Device group “workstation”: /);
    expect(items[1]).toMatch(/^Policy “workstation”: /);
  });

  it.each([
    [1, 'the device groups'],
    [3, 'the monitoring policies'],
    [4, 'the scripts'],
    [5, 'the role corrections'],
    [9, 'could not be applied'],
  ])('says in words where an apply stopped (step %i), not in the text of the server', async (failedStep, words) => {
    previewApplyMock.mockResolvedValue(jsonResponse(EMPTY_PREVIEW));
    applyMock.mockResolvedValue(jsonResponse({
      applied: ['functions:workstation'], skipped: [], rollbackAvailable: true,
      partial: { failedStep, reason: 'insert or update on table "x" violates constraint' },
    }));
    render(<ApplyDrawer open reportRunId="run-1" approvalBase={{ ...EMPTY_BASE, functions: ['workstation'] }} onClose={vi.fn()} onApplied={vi.fn()} />);
    await waitFor(() => expect(previewApplyMock).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('fleet-design-apply-drawer-confirm'));
    const partial = await screen.findByTestId('fleet-design-apply-drawer-partial');
    expect(partial).toHaveTextContent('Only part of the design was applied');
    expect(partial).toHaveTextContent(words);
    expect(partial).not.toHaveTextContent('constraint');
  });

  it('blocks confirm and shows the reasons when preview reports blockers', async () => {
    const preview: FleetDesignApplyPreview = {
      ...EMPTY_PREVIEW,
      blockers: [{ itemRef: 'retired:0', reason: 'retired_item_not_found' }],
    };
    previewApplyMock.mockResolvedValue(jsonResponse(preview));
    const base = { ...EMPTY_BASE, retired: ['retired:0'] };
    render(<ApplyDrawer open reportRunId="run-1" approvalBase={base} onClose={vi.fn()} onApplied={vi.fn()} />);

    await waitFor(() => expect(screen.getByTestId('fleet-design-apply-drawer-blockers')).toBeTruthy());
    expect(screen.getByTestId('fleet-design-apply-drawer-confirm')).toHaveAttribute('aria-disabled', 'true');
  });

  it('says what stands in the way by its name and in words, and writes roles as roles', async () => {
    previewApplyMock.mockResolvedValue(jsonResponse({
      ...EMPTY_PREVIEW,
      roleCorrections: [{ deviceId: 'd3', hostname: 'FILE-01', from: 'workstation', to: 'access_point' }],
      blockers: [
        { itemRef: 'monitoring:custom:kiosk:watch:0', reason: 'function_not_approved' },
        { itemRef: 'monitoring:custom:kiosk:rule:0', reason: 'legacy_monitor_proposal' },
        { itemRef: 'automation:custom:kiosk:script:0', reason: 'script_secret_reference' },
        { itemRef: 'functions:custom:kiosk', reason: 'not_in_design' },
        { itemRef: 'roleCorrections:d9', reason: 'role_is_manual' },
        { itemRef: 'retired:7', reason: 'a_newer_reason' },
        { itemRef: 'roleCorrections:gone', reason: 'device_missing' },
      ],
    }));
    const outcome = {
      sections: {
        functions: [{ functionKey: 'custom:kiosk', label: 'Lobby kiosk', deviceIds: [], confidence: 1, evidence: [] }],
        monitoring: [{ functionKey: 'custom:kiosk', watches: [{ name: 'Spooler' }], alertRules: [{ name: 'Disk over 90%' }] }],
        automation: [{ functionKey: 'custom:kiosk', playbooks: [], scripts: [{ name: 'Clear temp' }] }],
        retired: [],
        unsure: { lowConfidenceFunctions: [] },
      },
    } as unknown as FleetDesignOutcome;
    render(
      <ApplyDrawer
        open reportRunId="run-1" onClose={vi.fn()} onApplied={vi.fn()} outcome={outcome} deviceNames={{ d9: 'LAB-02' }}
        approvalBase={{ ...EMPTY_BASE, functions: ['custom:kiosk'] }}
      />,
    );
    const items = within(await screen.findByTestId('fleet-design-apply-drawer-blockers')).getAllByRole('listitem').map((li) => li.textContent);
    expect(items[0]).toBe('Spooler: the function it belongs to is not selected');
    expect(items[1]).toMatch(/^Disk over 90%: it was written in an older format/);
    expect(items[2]).toMatch(/^Clear temp: .*secret/);
    expect(items[3]).toMatch(/^Device group “Lobby kiosk”: /);
    expect(items[4]).toBe('LAB-02: its role was set by hand');
    // Unknown to this version: as sent, never hidden.
    expect(items[5]).toBe('retired:7: a_newer_reason');
    // Its name is not sent: a device, never its id.
    expect(items[6]).toBe('A device: the device no longer exists');
    expect(screen.getByTestId('fleet-design-apply-drawer')).toHaveTextContent('FILE-01: Workstation → Access Point');
  });

  it('renders a "creates scripts" block listing preview.scripts, with a renamed note when a script already exists', async () => {
    const preview: FleetDesignApplyPreview = {
      ...EMPTY_PREVIEW,
      scripts: [
        { itemRef: 'automation:workstation:script:0', functionKey: 'workstation', name: 'Clear temp', language: 'powershell', osTypes: ['windows'], alreadyExists: false },
        { itemRef: 'automation:workstation:script:1', functionKey: 'workstation', name: 'Backup', language: 'bash', osTypes: ['linux', 'macos'], alreadyExists: true },
      ],
    };
    previewApplyMock.mockResolvedValue(jsonResponse(preview));
    const base = { ...EMPTY_BASE, automation: ['automation:workstation:script:0', 'automation:workstation:script:1'] };
    render(<ApplyDrawer open reportRunId="run-1" approvalBase={base} onClose={vi.fn()} onApplied={vi.fn()} />);

    const block = await screen.findByTestId('fleet-design-apply-drawer-scripts');
    expect(block.textContent).toContain('Clear temp');
    expect(block.textContent).toContain('Backup');
    // Only the already-existing script gets the renamed note.
    const renamedCount = (block.textContent?.match(/numbered suffix/g) ?? []).length;
    expect(renamedCount).toBe(1);
  });

  it('renders nothing for the scripts block when preview.scripts is empty', async () => {
    previewApplyMock.mockResolvedValue(jsonResponse(EMPTY_PREVIEW));
    const base = { ...EMPTY_BASE, functions: ['workstation'] };
    render(<ApplyDrawer open reportRunId="run-1" approvalBase={base} onClose={vi.fn()} onApplied={vi.fn()} />);

    await waitFor(() => expect(previewApplyMock).toHaveBeenCalled());
    expect(screen.queryByTestId('fleet-design-apply-drawer-scripts')).toBeNull();
  });

  it('shows the scripts_write_required message when the preview request is refused with 403', async () => {
    previewApplyMock.mockResolvedValue(jsonResponse({ error: 'scripts_write_required' }, false, 403));
    const base = { ...EMPTY_BASE, automation: ['automation:workstation:script:0'] };
    render(<ApplyDrawer open reportRunId="run-1" approvalBase={base} onClose={vi.fn()} onApplied={vi.fn()} />);

    await waitFor(() => expect(screen.getByTestId('fleet-design-apply-drawer-scripts-write-required')).toBeTruthy());
  });

  it('shows the scripts_write_required message when apply is refused with 403', async () => {
    previewApplyMock.mockResolvedValue(jsonResponse(EMPTY_PREVIEW));
    applyMock.mockResolvedValue(jsonResponse({ error: 'scripts_write_required' }, false, 403));
    const base = { ...EMPTY_BASE, functions: ['workstation'] };
    render(<ApplyDrawer open reportRunId="run-1" approvalBase={base} onClose={vi.fn()} onApplied={vi.fn()} />);

    await waitFor(() => expect(previewApplyMock).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('fleet-design-apply-drawer-confirm'));

    await waitFor(() => expect(screen.getByTestId('fleet-design-apply-drawer-scripts-write-required')).toBeTruthy());
  });

  it('names the policy on each box that accepts a displacement', async () => {
    previewApplyMock.mockResolvedValue(jsonResponse({
      ...EMPTY_PREVIEW,
      policies: [{
        functionKey: 'workstation', policyName: 'Fleet Design: Workstation', watchCount: 1, ruleCount: 0,
        displaces: [
          { policyId: 'policy-a', policyName: 'Existing Monitors A', featureType: 'monitors', deviceCount: 4 },
          { policyId: 'policy-b', policyName: 'Existing Monitors B', featureType: 'monitors', deviceCount: 4 },
        ],
      }],
    }));
    render(<ApplyDrawer open reportRunId="run-1" approvalBase={{ ...EMPTY_BASE, functions: ['workstation'] }} onClose={vi.fn()} onApplied={vi.fn()} />);
    const user = userEvent.setup();
    const second = await screen.findByRole('checkbox', { name: 'Accept displacement: Existing Monitors B' });
    screen.getByRole('checkbox', { name: 'Accept displacement: Existing Monitors A' }).focus();
    await user.tab();
    expect(second).toHaveFocus();
    await user.keyboard(' ');
    expect(second).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Accept displacement: Existing Monitors A' })).not.toBeChecked();
  });

  describe('what came of Confirm is read out', () => {
    const PARTIAL: FleetDesignApplyResult = {
      applied: ['functions:workstation', 'functions:server'], skipped: ['functions:printer'], rollbackAvailable: true,
      partial: { failedStep: 3, reason: 'x' },
    };
    /** Opens the drawer and presses Confirm by key; the answer comes when the test says so. */
    async function confirmByKey() {
      const slow = held<Response>();
      previewApplyMock.mockResolvedValue(jsonResponse(EMPTY_PREVIEW));
      applyMock.mockReturnValue(slow.promise);
      const onClose = vi.fn();
      render(<ApplyDrawer open reportRunId="run-1" approvalBase={{ ...EMPTY_BASE, functions: ['workstation'] }} onClose={onClose} onApplied={vi.fn()} />);
      const user = userEvent.setup();
      const confirm = screen.getByTestId('fleet-design-apply-drawer-confirm');
      await waitFor(() => expectReady(confirm));
      confirm.focus();
      await user.keyboard('{Enter}');
      const drawer = screen.getByTestId('fleet-design-apply-drawer');
      const status = within(drawer).getByRole('status');
      const alert = within(drawer).getByRole('alert');
      expect(status).toBeEmptyDOMElement();
      expect(alert).toBeEmptyDOMElement();
      return { user, slow, confirm, status, alert, onClose };
    }

    it('keeps the focus on Confirm meanwhile, and takes no second press', async () => {
      const { user, confirm, slow } = await confirmByKey();
      expectWaiting(confirm);
      await user.keyboard('{Enter}');
      expect(applyMock).toHaveBeenCalledTimes(1);
      await act(async () => slow.answer(jsonResponse({ error: 'site_restricted' }, false, 403)));
      expectReady(confirm);
      expect(confirm).toHaveFocus();
    });

    it('a whole design: what was applied, without an alert, and the focus on Close', async () => {
      const { user, slow, status, alert, onClose } = await confirmByKey();
      await act(async () => slow.answer(jsonResponse({ applied: ['functions:workstation'], skipped: [], partial: null, rollbackAvailable: false })));
      expect(status).toHaveTextContent('Applied 1 item.');
      expect(alert).toBeEmptyDOMElement();
      const close = within(screen.getByTestId('fleet-design-apply-drawer')).getAllByRole('button', { name: 'Close' }).at(-1)!;
      expect(close).toHaveFocus();
      await user.keyboard('{Enter}');
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('a part of it: what was applied, and what was not as an alert', async () => {
      const { user, slow, status, alert } = await confirmByKey();
      await act(async () => slow.answer(jsonResponse(PARTIAL)));
      expect(status).toHaveTextContent('Applied 2 items.');
      expect(status).toHaveTextContent('Skipped 1 item that was already applied.');
      expect(alert).toHaveTextContent('Only part of the design was applied. It stopped at the monitoring policies');
      expect(alert.querySelector('button')).toBeNull();
      await user.tab({ shift: true });
      expect(screen.getByTestId('fleet-design-apply-drawer-rollback')).toHaveFocus();
    });

    it('what could not be rolled back is an alert, and the focus stays in the drawer', async () => {
      const { user, slow, alert } = await confirmByKey();
      await act(async () => slow.answer(jsonResponse(PARTIAL)));
      rollbackMock.mockResolvedValue(jsonResponse({ rolledBack: [], refused: [{ itemRef: 'functions:workstation', reason: 'modified_since_apply' }] }));
      await user.tab({ shift: true });
      await user.keyboard('{Enter}');
      const yes = await screen.findByTestId('fleet-design-apply-drawer-rollback-confirm');
      yes.focus();
      await user.keyboard('{Enter}');
      await waitFor(() => expect(alert).toHaveTextContent('Some items could not be rolled back'));
      expect(alert).toHaveTextContent('Device group “workstation”');
      // Said before; not once more.
      expect(alert).not.toHaveTextContent('Only part of the design');
      await waitFor(() => expect(within(screen.getByTestId('fleet-design-apply-drawer')).getAllByRole('button', { name: 'Close' }).at(-1)).toHaveFocus());
    });
  });
});
