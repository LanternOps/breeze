import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FLEET_DESIGNER_ENABLE_ERROR_CODES, type FleetDesignOutcome } from '@breeze/shared';
import en from '../../locales/en/fleetDesign.json';
import FleetDesignPage from './FleetDesignPage';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) }) }));

// usePermissions reads useAuthStore, which the auth mock above does not
// provide — stub the hook itself, with a per-test switch for ai_agents:write.
const canWriteAgentsMock = vi.fn(() => true);
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({
    permissions: [],
    can: (_resource: string, action: string) => (action === 'write' ? canWriteAgentsMock() : true),
  }),
}));

vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: { organizations: Array<{ id: string; name: string }>; currentOrgId: string | null }) => unknown) =>
    selector({
      organizations: [
        { id: 'org-1', name: 'Acme MSP Customer' },
        { id: 'org-2', name: 'Other Org' },
      ],
      currentOrgId: 'org-1',
    }),
}));

const exportReportMock = vi.hoisted(() => vi.fn());
vi.mock('../reports/reportExport', () => ({ exportReport: exportReportMock, getBrowserTimezone: () => 'UTC' }));

const listDesignsMock = vi.fn();
const getDesignMock = vi.fn();
const listAppliedMock = vi.fn();
const startDesignRunMock = vi.fn();
const rollbackMock = vi.fn();
const fileAsDocumentMock = vi.fn();
const getDesignerSetupMock = vi.fn();
const enableDesignerMock = vi.fn();
const fetchAllSitesMock = vi.fn();
vi.mock('@/lib/fetchAllSites', () => ({ fetchAllSites: (...args: unknown[]) => fetchAllSitesMock(...args) }));
const drawerHarness = vi.hoisted(() => ({ onApplied: () => {} }));

vi.mock('@/lib/api/fleetDesign', () => ({
  getDesignerSetup: (...args: unknown[]) => getDesignerSetupMock(...args),
  enableDesigner: (...args: unknown[]) => enableDesignerMock(...args),
  listDesigns: async (...args: unknown[]) => {
    const read = await listDesignsMock(...args);
    return Array.isArray(read) ? { items: read, truncated: false } : read;
  },
  getDesign: (...args: unknown[]) => getDesignMock(...args),
  listApplied: (...args: unknown[]) => listAppliedMock(...args),
  startDesignRun: (...args: unknown[]) => startDesignRunMock(...args),
  rollback: (...args: unknown[]) => rollbackMock(...args),
  fileAsDocument: (...args: unknown[]) => fileAsDocumentMock(...args),
}));

// The drawer has its own full test suite (ApplyDrawer.test.tsx) — stub it here
// so this page's tests exercise only list/select/viewer wiring.
vi.mock('./ApplyDrawer', () => ({
  default: ({ open, onApplied }: { open: boolean; onApplied: () => void }) => {
    drawerHarness.onApplied = onApplied;
    return open ? <div data-testid="apply-drawer-stub" /> : null;
  },
}));

const OUTCOME: FleetDesignOutcome = {
  schemaVersion: 1,
  generatedAt: '2026-09-01T00:00:00.000Z',
  markdown: '# Fleet Design',
  thresholds: { confidence: 0.6, precursors: { diskUsedPercent: 80, rebootPendingDays: 7, patchAgeDays: 30, certificateDays: 30, serviceRestartsPer30d: 2 } },
  sections: {
    found: { summary: ['12 devices assessed'], findings: [{ title: 'Domain controllers', deviceCount: 2, evidence: [] }] },
    functions: [
      { functionKey: 'shared_workstation', label: 'Workstation', deviceIds: ['d1', 'd2'], confidence: 0.9, evidence: [], itemRef: 'functions:shared_workstation' },
    ],
    monitoring: [
      {
        functionKey: 'shared_workstation',
        watches: [
          { watchType: 'service', name: 'spooler', alertOnStop: true, autoRestart: false, rationale: 'printing', itemRef: 'monitoring:shared_workstation:watch:0' },
        ],
        alertRules: [
          {
            name: 'High CPU',
            severity: 'high',
            kind: 'cpu',
            condition: { operator: 'gt', value: 90 },
            responses: [],
            deliveryMode: 'inherit',
            deliveryChannelIds: [],
            cooldownMinutes: 15,
            rationale: 'CPU pressure',
            action: 'none',
            paging: 'none',
            itemRef: 'monitoring:shared_workstation:rule:0',
          },
        ],
      },
    ],
    retired: [{ kind: 'watch', policyId: 'p1', policyName: 'Old Policy', itemName: 'Old Watch', reason: 'superseded', itemRef: 'retired:0' }],
    automation: [{ functionKey: 'shared_workstation', playbooks: [], scripts: [{ name: 'Cleanup', purpose: 'disk space', osTypes: ['windows'], language: 'powershell', content: '' }] }],
    legacy: [{ scriptId: 'sc-1', scriptName: 'old-cleanup.ps1', intent: 'disk cleanup', bucket: 'covered', notes: 'replaced by Cleanup' }],
    baseline: { notes: ['Alerts per 100 endpoints trending down'], numbers: { alertsPer100EndpointsPerMonth: 3, ticketsPerMonth: 5, precursors: [] } },
    unsure: {
      lowConfidenceFunctions: [],
      unreachableDevices: [],
      needsHuman: ['Confirm the print server role'],
      roleCorrections: [
        { deviceId: 'd3', currentRole: 'workstation', proposedRole: 'server', evidence: [], billingRelevant: true, itemRef: 'roleCorrections:d3' },
      ],
    },
  },
};

const LIST_ITEM = {
  reportRunId: 'run-1',
  reportId: 'report-1',
  orgId: 'org-1',
  generatedAt: '2026-09-01T00:00:00.000Z',
  runId: 'agent-run-1',
  appliedCount: 0,
  functionCount: 1,
  watchCount: 1,
  ruleCount: 1,
  evidenceTruncated: false,
};

const DETAIL = {
  reportRunId: 'run-1',
  reportId: 'report-1',
  orgId: 'org-1',
  summary: { fleetDesign: { outcome: OUTCOME } },
  markdown: '# Fleet Design',
  downloadPath: '/api/reports/runs/run-1/download',
};

describe('FleetDesignPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    listDesignsMock.mockResolvedValue([LIST_ITEM]);
    getDesignMock.mockResolvedValue(DETAIL);
    listAppliedMock.mockResolvedValue([]);
    getDesignerSetupMock.mockResolvedValue({ status: 'ready', agentId: 'agent-1', canEnable: false });
    canWriteAgentsMock.mockReturnValue(true);
    fetchAllSitesMock.mockResolvedValue([]);
  });

  it('shows nothing of the former design while the chosen one loads', async () => {
    const other = { ...DETAIL, reportRunId: 'run-2', summary: { fleetDesign: { outcome: { ...OUTCOME, sections: { ...OUTCOME.sections, functions: [
      { functionKey: 'shared_workstation', label: 'Kiosk', deviceIds: ['d9'], confidence: 0.8, evidence: [], itemRef: 'functions:shared_workstation' },
    ] } } } } };
    listDesignsMock.mockResolvedValue([LIST_ITEM, { ...LIST_ITEM, reportRunId: 'run-2' }]);
    let answer: (d: unknown) => void = () => {};
    getDesignMock.mockImplementation((id: string) => (id === 'run-2' ? new Promise((resolve) => { answer = resolve; }) : Promise.resolve(DETAIL)));
    render(<FleetDesignPage />);
    fireEvent.click(await screen.findByTestId('fleet-design-list-row-run-1'));
    fireEvent.click(await screen.findByText('2 devices · 90% confidence'));
    expect(await screen.findByTestId('fleet-design-devices-shared_workstation')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('fleet-design-list-row-run-2'));
    expect(screen.queryByTestId('fleet-design-devices-shared_workstation')).not.toBeInTheDocument();
    expect(screen.queryByTestId('fleet-design-section-functions')).not.toBeInTheDocument();
    expect(screen.queryByTestId('fleet-design-review-apply')).not.toBeInTheDocument();
    expect(screen.getByText('Loading design…')).toBeInTheDocument();

    await act(async () => answer(other));
    expect(await screen.findByText('1 device · 80% confidence')).toBeInTheDocument();
    // The list of the former design's role is not open here.
    expect(screen.queryByTestId('fleet-design-devices-shared_workstation')).not.toBeInTheDocument();
  });

  // #6214: the page bootstraps its own designer agent instead of dead-ending
  // on "No designer agent is configured" with no way forward.
  describe('designer setup banner', () => {
    it('shows nothing when a designer agent is ready', async () => {
      render(<FleetDesignPage />);
      await waitFor(() => expect(getDesignerSetupMock).toHaveBeenCalledWith('org-1'));
      expect(screen.queryByTestId('fleet-design-designer-setup')).not.toBeInTheDocument();
    });

    it('offers one-click enable when no designer exists and the user can create one', async () => {
      getDesignerSetupMock
        .mockResolvedValueOnce({ status: 'missing', agentId: null, canEnable: true })
        .mockResolvedValue({ status: 'ready', agentId: 'agent-1', canEnable: false });
      enableDesignerMock.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ data: { status: 'ready', agentId: 'agent-1', canEnable: false } }),
      });
      render(<FleetDesignPage />);

      const banner = await screen.findByTestId('fleet-design-designer-setup');
      expect(banner).toHaveAttribute('data-status', 'missing');
      expect(banner.textContent).toContain('No Fleet Designer agent');
      fireEvent.click(screen.getByTestId('fleet-design-enable-button'));

      await waitFor(() => expect(enableDesignerMock).toHaveBeenCalledWith('org-1'));
      await waitFor(() => expect(screen.queryByTestId('fleet-design-designer-setup')).not.toBeInTheDocument());
    });

    it('explains an off agent and offers to turn it on', async () => {
      getDesignerSetupMock.mockResolvedValue({ status: 'off', agentId: 'agent-1', canEnable: true });
      render(<FleetDesignPage />);

      const banner = await screen.findByTestId('fleet-design-designer-setup');
      expect(banner.textContent).toContain('turned off');
      expect(screen.getByTestId('fleet-design-enable-button')).toBeInTheDocument();
    });

    it('hides the button and names the remedy when the caller cannot enable (org token, partner baseline)', async () => {
      getDesignerSetupMock.mockResolvedValue({ status: 'missing', agentId: null, canEnable: false });
      render(<FleetDesignPage />);

      const banner = await screen.findByTestId('fleet-design-designer-setup');
      expect(screen.queryByTestId('fleet-design-enable-button')).not.toBeInTheDocument();
      expect(banner.textContent).toContain('partner administrator');
    });

    it('hides the button for a read-only user even when the server says it could be enabled', async () => {
      canWriteAgentsMock.mockReturnValue(false);
      getDesignerSetupMock.mockResolvedValue({ status: 'missing', agentId: null, canEnable: true });
      render(<FleetDesignPage />);

      await screen.findByTestId('fleet-design-designer-setup');
      expect(screen.queryByTestId('fleet-design-enable-button')).not.toBeInTheDocument();
    });

    it('has friendly copy for every enable error code the API can answer with', () => {
      const errors = (en as { page: { designerSetup: { errors: Record<string, string> } } }).page.designerSetup.errors;
      for (const code of FLEET_DESIGNER_ENABLE_ERROR_CODES) {
        const key = code.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
        expect(errors[key], `page.designerSetup.errors.${key}`).toBeTruthy();
      }
    });

    it('never offers enable for the platform kill switch', async () => {
      getDesignerSetupMock.mockResolvedValue({ status: 'kill_switch_off', agentId: 'agent-1', canEnable: false });
      render(<FleetDesignPage />);

      const banner = await screen.findByTestId('fleet-design-designer-setup');
      expect(banner.textContent).toContain('platform-wide');
      expect(screen.queryByTestId('fleet-design-enable-button')).not.toBeInTheDocument();
    });

    it('turns the run route\'s 404 no_designer_agent into the same inline reason as a skip', async () => {
      startDesignRunMock.mockResolvedValue({
        ok: false,
        status: 404,
        json: async () => ({ error: 'no_designer_agent' }),
      });
      render(<FleetDesignPage />);

      await waitFor(() => expect(listDesignsMock).toHaveBeenCalled());
      fireEvent.click(screen.getByTestId('fleet-design-start-button'));

      await waitFor(() => expect(screen.getByTestId('fleet-design-start-skip-reason')).toBeInTheDocument());
      expect(screen.getByTestId('fleet-design-start-skip-reason').textContent).toContain('No Fleet Designer agent');
      // The probe re-runs after a declined start so the banner catches up.
      await waitFor(() => expect(getDesignerSetupMock).toHaveBeenCalledTimes(2));
    });
  });

  it('lists designs, selects a row, and renders all eight sections of the outcome', async () => {
    render(<FleetDesignPage />);

    await waitFor(() => expect(listDesignsMock).toHaveBeenCalledWith('org-1'));
    await waitFor(() => expect(screen.getByTestId('fleet-design-list-row-run-1')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('fleet-design-list-row-run-1'));

    await waitFor(() => expect(getDesignMock).toHaveBeenCalledWith('run-1'));
    await waitFor(() => expect(screen.getByTestId('fleet-design-viewer')).toBeInTheDocument());

    for (const key of ['found', 'functions', 'monitoring', 'retired', 'automation', 'legacy', 'baseline', 'unsure']) {
      expect(screen.getByTestId(`fleet-design-section-${key}`)).toBeInTheDocument();
    }
    expect(window.location.hash).toBe('#run-1&orgId=org-1');
  });

  it('renders the drift banner and table when the design carries drift (W05)', async () => {
    getDesignMock.mockResolvedValue({
      ...DETAIL,
      summary: {
        fleetDesign: {
          outcome: OUTCOME,
          drift: {
            approvedReportRunId: 'run-0',
            appliedAt: '2026-06-01T10:00:00.000Z',
            missing: [{ functionKey: 'shared_workstation', kind: 'rule', name: 'High CPU' }],
            extra: [{ policyId: 'p9', policyName: 'Hand-made', kind: 'watch', name: 'Fax', deviceCount: 3 }],
            changed: [{ functionKey: 'shared_workstation', kind: 'watch', name: 'spooler', field: 'enabled', approved: 'true', live: 'false' }],
          },
        },
      },
    });
    window.location.hash = '#run-1';
    render(<FleetDesignPage />);

    await waitFor(() => expect(screen.getByTestId('fleet-design-drift')).toBeInTheDocument());
    const banner = screen.getByTestId('fleet-design-drift-banner');
    expect(banner.textContent).toContain('1 missing');
    expect(banner.textContent).toContain('1 extra');
    expect(banner.textContent).toContain('1 changed');
    expect(screen.getByTestId('fleet-design-drift-table').textContent).toContain('Hand-made');
    expect(screen.getByTestId('fleet-design-drift-table').textContent).toContain('High CPU');
    expect(screen.queryByTestId('fleet-design-section-approvedDesign-not-measured')).not.toBeInTheDocument();
    expect(screen.queryByTestId('fleet-design-section-drift-not-measured')).not.toBeInTheDocument();
  });

  it('files the design as an org document through runAction (W05)', async () => {
    fileAsDocumentMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ documentId: 'doc-1', alreadyFiled: false, evidence: null }),
    });
    window.location.hash = '#run-1';
    render(<FleetDesignPage />);
    await waitFor(() => expect(screen.getByTestId('fleet-design-file-document')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('fleet-design-file-document'));

    await waitFor(() => expect(fileAsDocumentMock).toHaveBeenCalledWith('run-1'));
  });

  it('surfaces failed drift evidence from the stored summary', async () => {
    getDesignMock.mockResolvedValue({
      ...DETAIL,
      summary: { fleetDesign: { outcome: OUTCOME, unavailable: ['approvedDesign', 'counts'] } },
    });
    render(<FleetDesignPage />);
    fireEvent.click(await screen.findByTestId('fleet-design-list-row-run-1'));
    expect(await screen.findByTestId('fleet-design-section-approvedDesign-not-measured')).toHaveTextContent('Not measured');
    expect(screen.getByTestId('fleet-design-section-counts-not-measured')).toHaveTextContent('Not measured');
    expect(screen.queryByTestId('fleet-design-drift')).not.toBeInTheDocument();
  });

  it('renders no drift block when the design has none', async () => {
    window.location.hash = '#run-1';
    render(<FleetDesignPage />);
    await waitFor(() => expect(screen.getByTestId('fleet-design-viewer')).toBeInTheDocument());
    expect(screen.queryByTestId('fleet-design-drift')).not.toBeInTheDocument();
  });

  it('selects the design named by the URL hash on load', async () => {
    window.location.hash = '#run-1';
    render(<FleetDesignPage />);

    await waitFor(() => expect(getDesignMock).toHaveBeenCalledWith('run-1'));
    await waitFor(() => expect(screen.getByTestId('fleet-design-viewer')).toBeInTheDocument());
  });

  it('shows an empty state when the organization has no designs', async () => {
    listDesignsMock.mockResolvedValue([]);
    render(<FleetDesignPage />);

    await waitFor(() => expect(listDesignsMock).toHaveBeenCalled());
    expect(screen.queryByTestId('fleet-design-list')).not.toBeInTheDocument();
  });

  it('surfaces the skip reason when starting a run is declined', async () => {
    startDesignRunMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ success: false, skipped: 'mode_off' }),
    });
    render(<FleetDesignPage />);

    await waitFor(() => expect(listDesignsMock).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('fleet-design-start-button'));

    await waitFor(() => expect(screen.getByTestId('fleet-design-start-skip-reason')).toBeInTheDocument());
    expect(screen.getByTestId('fleet-design-start-skip-reason').textContent).toContain('turned off');
  });

  it('shows a running indicator after starting a design run and clears it once the run finishes (paper cut 23)', async () => {
    startDesignRunMock.mockResolvedValue({
      ok: true,
      status: 202,
      json: async () => ({ runId: 'agent-run-9' }),
    });
    vi.mocked(fetchWithAuth).mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/ai/agents/runs/agent-run-9')) {
        return {
          ok: true,
          json: async () => ({ data: { status: 'completed', summary: null, computeCents: 0, costCents: 0, artifacts: [] } }),
        } as Response;
      }
      return { ok: false, json: async () => ({}) } as Response;
    });

    render(<FleetDesignPage />);
    await waitFor(() => expect(listDesignsMock).toHaveBeenCalled());

    fireEvent.click(screen.getByTestId('fleet-design-start-button'));

    await waitFor(() => expect(screen.getByTestId('fleet-design-running-row')).toBeInTheDocument());
    await waitFor(() => expect(screen.queryByTestId('fleet-design-running-row')).not.toBeInTheDocument());
    // The list is reloaded once the run lands, on top of the initial mount load.
    await waitFor(() => expect(listDesignsMock.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  describe('another organization is chosen', () => {
    const chooseOrg2 = () => fireEvent.change(screen.getByTestId('fleet-design-org-select'), { target: { value: 'org-2' } });

    it('takes the designs of the previous one away, also when the read fails, and Retry reads again', async () => {
      window.location.hash = '#run-1';
      render(<FleetDesignPage />);
      expect(await screen.findByTestId('fleet-design-list-row-run-1')).toBeInTheDocument();
      expect(await screen.findByTestId('fleet-design-section-found')).toBeInTheDocument();

      let fail = (_: Error) => {};
      listDesignsMock.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
      chooseOrg2();
      await waitFor(() => expect(screen.queryByTestId('fleet-design-list-row-run-1')).toBeNull());
      await waitFor(() => expect(screen.queryByTestId('fleet-design-section-found')).toBeNull());
      expect(window.location.hash).toBe('');

      await act(async () => fail(new Error('down')));
      expect(await screen.findByTestId('fleet-design-list-error')).toBeInTheDocument();
      expect(screen.queryByTestId('fleet-design-list-row-run-1')).toBeNull();

      listDesignsMock.mockResolvedValue([{ ...LIST_ITEM, reportRunId: 'run-2', orgId: 'org-2' }]);
      fireEvent.click(screen.getByTestId('fleet-design-list-error-retry'));
      expect(await screen.findByTestId('fleet-design-list-row-run-2')).toBeInTheDocument();
    });

    it('ignores a Start of the previous one that is answered late', async () => {
      let started = (_: unknown) => {};
      startDesignRunMock.mockImplementationOnce(() => new Promise((resolve) => { started = resolve; }));
      listDesignsMock.mockImplementation(async (orgId: string) =>
        orgId === 'org-2' ? [{ ...LIST_ITEM, reportRunId: 'run-2', orgId }] : [LIST_ITEM]);
      render(<FleetDesignPage />);
      await screen.findByTestId('fleet-design-list-row-run-1');
      fireEvent.click(screen.getByTestId('fleet-design-start-button'));
      chooseOrg2();
      await screen.findByTestId('fleet-design-list-row-run-2');
      await act(async () => started({ ok: true, status: 202, json: async () => ({ runId: 'agent-run-1' }) }));
      expect(screen.getByTestId('fleet-design-list-row-run-2')).toBeInTheDocument();
      expect(screen.queryByTestId('fleet-design-running-row')).toBeNull();
    });

    it('drops an answer for the previous one that comes late', async () => {
      let answerFirst = (_: unknown) => {};
      listDesignsMock.mockImplementationOnce(() => new Promise((resolve) => { answerFirst = resolve; }));
      listDesignsMock.mockResolvedValue([{ ...LIST_ITEM, reportRunId: 'run-2', orgId: 'org-2' }]);
      render(<FleetDesignPage />);
      chooseOrg2();
      expect(await screen.findByTestId('fleet-design-list-row-run-2')).toBeInTheDocument();
      await act(async () => answerFirst([LIST_ITEM]));
      expect(screen.getByTestId('fleet-design-list-row-run-2')).toBeInTheDocument();
      expect(screen.queryByTestId('fleet-design-list-row-run-1')).toBeNull();
    });
  });

  describe('an answer for a design that is no longer open', () => {
    const chooseOrg2 = () => fireEvent.change(screen.getByTestId('fleet-design-org-select'), { target: { value: 'org-2' } });
    const REFUSED = { rolledBack: [], refused: [{ itemRef: 'functions:x', reason: 'changed since' }] };
    beforeEach(() => {
      listAppliedMock.mockResolvedValue([{ itemRef: 'functions:shared_workstation', status: 'applied' }]);
      listDesignsMock.mockImplementation(async (orgId: string) =>
        orgId === 'org-2' ? [{ ...LIST_ITEM, reportRunId: 'run-2', orgId }] : [LIST_ITEM, { ...LIST_ITEM, reportRunId: 'run-3' }]);
      window.location.hash = '#run-1';
    });

    async function startRollback() {
      let answer = (_: unknown) => {};
      rollbackMock.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
      render(<FleetDesignPage />);
      fireEvent.click(await screen.findByTestId('fleet-design-header-rollback'));
      fireEvent.click(await screen.findByTestId('fleet-design-rollback-confirm'));
      return () => act(async () => answer({ ok: true, status: 200, json: async () => REFUSED }));
    }

    it('a rollback answered after an organization switch does not draw the former design', async () => {
      const answer = await startRollback();
      chooseOrg2();
      await screen.findByTestId('fleet-design-list-row-run-2');
      getDesignMock.mockClear();
      await answer();
      expect(getDesignMock).not.toHaveBeenCalled();
      expect(screen.queryByTestId('fleet-design-section-found')).toBeNull();

      // Nor does its result wait for the next design that is opened.
      fireEvent.click(screen.getByTestId('fleet-design-list-row-run-2'));
      await screen.findByTestId('fleet-design-section-found');
      expect(screen.queryByTestId('fleet-design-rollback-refused')).toBeNull();
    });

    it('a rollback answered after another design was opened says nothing under that one', async () => {
      const answer = await startRollback();
      fireEvent.click(screen.getByTestId('fleet-design-list-row-run-3'));
      await waitFor(() => expect(getDesignMock).toHaveBeenLastCalledWith('run-3'));
      await answer();
      expect(getDesignMock).toHaveBeenLastCalledWith('run-3');
      expect(screen.queryByTestId('fleet-design-rollback-refused')).toBeNull();
    });

    it('an apply answered after an organization switch does not draw the former design', async () => {
      render(<FleetDesignPage />);
      await screen.findByTestId('fleet-design-section-found');
      const { onApplied } = drawerHarness;
      chooseOrg2();
      await screen.findByTestId('fleet-design-list-row-run-2');
      getDesignMock.mockClear();
      await act(async () => onApplied());
      expect(getDesignMock).not.toHaveBeenCalled();
      expect(screen.queryByTestId('fleet-design-section-found')).toBeNull();
      expect(screen.getByTestId('fleet-design-list-row-run-2')).toBeInTheDocument();
    });
  });

  it.each([true, false])('says when the design was made from cut evidence (%s)', async (evidenceTruncated) => {
    getDesignMock.mockResolvedValue({ ...DETAIL, summary: { fleetDesign: { outcome: OUTCOME, evidenceTruncated } } });
    window.location.hash = '#run-1';
    render(<FleetDesignPage />);
    expect(await screen.findByTestId('fleet-design-section-found')).toBeInTheDocument();
    expect(screen.queryAllByTestId('fleet-design-evidence-truncated')).toHaveLength(evidenceTruncated ? 1 : 0);
  });

  it('shows how much of every design was applied, not only of the open one', async () => {
    listDesignsMock.mockResolvedValue([{ ...LIST_ITEM, appliedCount: 4 }, { ...LIST_ITEM, reportRunId: 'run-2', appliedCount: 0 }]);
    render(<FleetDesignPage />);
    expect(await screen.findByTestId('fleet-design-applied-run-1')).toHaveTextContent('4');
    expect(screen.getByTestId('fleet-design-applied-run-2')).toHaveTextContent('0');
  });

  it('says when the list ends at the newest designs, and only then', async () => {
    listDesignsMock.mockResolvedValue({ items: [LIST_ITEM], truncated: true });
    const { unmount } = render(<FleetDesignPage />);
    expect(await screen.findByTestId('fleet-design-list-truncated')).toHaveTextContent('newest');
    unmount();
    listDesignsMock.mockResolvedValue({ items: [LIST_ITEM], truncated: false });
    render(<FleetDesignPage />);
    await screen.findByTestId('fleet-design-list-row-run-1');
    expect(screen.queryByTestId('fleet-design-list-truncated')).toBeNull();
  });

  it('says that a started run failed and links to it', async () => {
    startDesignRunMock.mockResolvedValue({ ok: true, status: 202, json: async () => ({ runId: 'agent-run-9' }) });
    vi.mocked(fetchWithAuth).mockResolvedValue({ ok: true, json: async () => ({ data: { status: 'failed' } }) } as Response);
    render(<FleetDesignPage />);
    await screen.findByTestId('fleet-design-list-row-run-1');
    fireEvent.click(screen.getByTestId('fleet-design-start-button'));
    const failed = await screen.findByTestId('fleet-design-run-failed');
    expect(failed.querySelector('a')).toHaveAttribute('href', '/ai-agents/runs/agent-run-9');
    expect(screen.queryByTestId('fleet-design-running-row')).toBeNull();
  });

  it('asks before it rolls back', async () => {
    listAppliedMock.mockResolvedValue([{ itemRef: 'functions:shared_workstation', status: 'applied' }]);
    rollbackMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ rolledBack: [], refused: [] }) });
    window.location.hash = '#run-1';
    render(<FleetDesignPage />);
    fireEvent.click(await screen.findByTestId('fleet-design-header-rollback'));
    const confirm = await screen.findByTestId('fleet-design-rollback-confirm');
    expect(rollbackMock).not.toHaveBeenCalled();
    fireEvent.click(confirm);
    await waitFor(() => expect(rollbackMock).toHaveBeenCalledWith('run-1'));
  });

  it('reads the list again after a rollback, for its Applied column', async () => {
    listAppliedMock.mockResolvedValue([{ itemRef: 'functions:shared_workstation', status: 'applied' }]);
    rollbackMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ rolledBack: [], refused: [] }) });
    window.location.hash = '#run-1';
    render(<FleetDesignPage />);
    fireEvent.click(await screen.findByTestId('fleet-design-header-rollback'));
    const reads = listDesignsMock.mock.calls.length;
    fireEvent.click(await screen.findByTestId('fleet-design-rollback-confirm'));
    await waitFor(() => expect(listDesignsMock.mock.calls.length).toBe(reads + 1));
  });

  it('keeps what a rollback refused when the design cannot be read again, and offers Retry', async () => {
    listAppliedMock.mockResolvedValue([{ itemRef: 'functions:shared_workstation', status: 'applied' }]);
    rollbackMock.mockResolvedValue({
      ok: true, status: 200,
      json: async () => ({ rolledBack: [], refused: [{ itemRef: 'monitoring:shared_workstation:rule:0', reason: 'modified_since_apply' }] }),
    });
    window.location.hash = '#run-1';
    render(<FleetDesignPage />);
    fireEvent.click(await screen.findByTestId('fleet-design-header-rollback'));
    getDesignMock.mockRejectedValueOnce(new Error('down'));
    fireEvent.click(await screen.findByTestId('fleet-design-rollback-confirm'));

    expect(await screen.findByTestId('fleet-design-detail-error')).toHaveTextContent('may be out of date');
    expect(screen.getByTestId('fleet-design-rollback-refused')).toHaveTextContent('High CPU: it was changed after the design was applied');

    const reads = getDesignMock.mock.calls.length;
    fireEvent.click(screen.getByTestId('fleet-design-detail-retry'));
    await waitFor(() => expect(getDesignMock.mock.calls.length).toBe(reads + 1));
    await waitFor(() => expect(screen.queryByTestId('fleet-design-detail-error')).toBeNull());
    expect(screen.getByTestId('fleet-design-rollback-refused')).toBeInTheDocument();
  });

  it('offers Retry for a design that could not be read at all, and never shows another one in its place', async () => {
    listDesignsMock.mockResolvedValue([LIST_ITEM, { ...LIST_ITEM, reportRunId: 'run-3' }]);
    window.location.hash = '#run-1';
    render(<FleetDesignPage />);
    await screen.findByTestId('fleet-design-section-found');
    getDesignMock.mockRejectedValueOnce(new Error('down'));
    fireEvent.click(screen.getByTestId('fleet-design-list-row-run-3'));
    expect(await screen.findByTestId('fleet-design-detail-error')).toHaveTextContent('Failed to load this Fleet Design.');
    expect(screen.queryByTestId('fleet-design-section-found')).toBeNull();
    fireEvent.click(screen.getByTestId('fleet-design-detail-retry'));
    await screen.findByTestId('fleet-design-section-found');
    expect(getDesignMock).toHaveBeenLastCalledWith('run-3');
  });

  it('says which items a rollback left as they are, by name and with the reason in words', async () => {
    listAppliedMock.mockResolvedValue([{ itemRef: 'functions:shared_workstation', status: 'applied' }]);
    rollbackMock.mockResolvedValue({
      ok: true, status: 200,
      json: async () => ({ rolledBack: [], refused: [{ itemRef: 'monitoring:shared_workstation:rule:0', reason: 'modified_since_apply' }] }),
    });
    window.location.hash = '#run-1';
    render(<FleetDesignPage />);
    fireEvent.click(await screen.findByTestId('fleet-design-header-rollback'));
    fireEvent.click(await screen.findByTestId('fleet-design-rollback-confirm'));
    expect(await screen.findByTestId('fleet-design-rollback-refused')).toHaveTextContent('High CPU: it was changed after the design was applied');
  });

  it('says that the sites could not be read and reads them again', async () => {
    fetchAllSitesMock.mockRejectedValueOnce(new Error('down')).mockResolvedValue([{ id: 's1', name: 'Head office' }]);
    render(<FleetDesignPage />);
    fireEvent.click(await screen.findByTestId('fleet-design-sites-retry'));
    expect(await screen.findByTestId('fleet-design-site-select')).toHaveTextContent('Head office');
    expect(screen.queryByTestId('fleet-design-sites-error')).toBeNull();
  });

  it('never offers the sites of the previous organization', async () => {
    fetchAllSitesMock.mockImplementation((path: string) =>
      path.includes('org-1') ? Promise.resolve([{ id: 's1', name: 'Head office' }]) : new Promise(() => {}));
    startDesignRunMock.mockReturnValue(new Promise(() => {}));
    render(<FleetDesignPage />);
    fireEvent.change(await screen.findByTestId('fleet-design-site-select'), { target: { value: 's1' } });
    fireEvent.change(screen.getByTestId('fleet-design-org-select'), { target: { value: 'org-2' } });
    expect(screen.queryByTestId('fleet-design-site-select')).toBeNull();
    fireEvent.click(screen.getByTestId('fleet-design-start-button'));
    expect(startDesignRunMock).toHaveBeenCalledWith('org-2', undefined);
  });

  it('takes the buttons of the open design away while another one loads', async () => {
    listDesignsMock.mockResolvedValue([LIST_ITEM, { ...LIST_ITEM, reportRunId: 'run-3' }]);
    window.location.hash = '#run-1';
    render(<FleetDesignPage />);
    expect(await screen.findByTestId('fleet-design-review-apply')).toBeEnabled();
    getDesignMock.mockReturnValue(new Promise(() => {}));
    fireEvent.click(await screen.findByTestId('fleet-design-list-row-run-3'));
    for (const id of ['fleet-design-review-apply', 'fleet-design-download', 'fleet-design-file-document']) {
      expect(screen.queryByTestId(id)).not.toBeInTheDocument();
    }
  });

  it('downloads the design with the day it was made, not the day of the download', async () => {
    window.location.hash = '#run-1';
    render(<FleetDesignPage />);
    const button = await screen.findByTestId('fleet-design-download');
    const summary = { fleetDesign: { generatedAt: '2026-11-04T09:30:00.000Z', orgName: 'Acme Corp' } };
    vi.mocked(fetchWithAuth).mockResolvedValueOnce({ ok: true, json: async () => ({ type: 'ai_fleet_design', data: { rows: [], summary } }) } as Response);
    fireEvent.click(button);
    await waitFor(() => expect(exportReportMock).toHaveBeenCalledWith([], expect.objectContaining({ generatedAt: '2026-11-04T09:30:00.000Z', orgName: 'Acme Corp', summary })));
  });

  it('does not carry the open Apply drawer over to the next design', async () => {
    window.location.hash = '#run-1';
    render(<FleetDesignPage />);
    fireEvent.click(await screen.findByTestId('fleet-design-review-apply'));
    expect(screen.getByTestId('apply-drawer-stub')).toBeInTheDocument();
    getDesignMock.mockResolvedValue({ ...DETAIL, reportRunId: 'run-3' });
    act(() => { window.location.hash = '#run-3'; });
    await waitFor(() => expect(getDesignMock).toHaveBeenCalledWith('run-3'));
    expect(await screen.findByTestId('fleet-design-review-apply')).toBeInTheDocument();
    expect(screen.queryByTestId('apply-drawer-stub')).not.toBeInTheDocument();
  });

  it('opens a linked design under its own organization', async () => {
    getDesignMock.mockResolvedValue({ ...DETAIL, reportRunId: 'run-2', orgId: 'org-2' });
    window.location.hash = '#run-2'; // a link made before links named the organization
    render(<FleetDesignPage />);
    await waitFor(() => expect(screen.getByTestId('fleet-design-org-select')).toHaveValue('org-2'));
    expect(await screen.findByTestId('fleet-design-viewer')).toBeInTheDocument();
    expect(listDesignsMock).toHaveBeenLastCalledWith('org-2');
  });

  it('follows the organization in the link also when the design cannot be read', async () => {
    getDesignMock.mockRejectedValue(new Error('down'));
    window.location.hash = '#run-2&orgId=org-2';
    render(<FleetDesignPage />);
    await waitFor(() => expect(screen.getByTestId('fleet-design-org-select')).toHaveValue('org-2'));
    expect(getDesignMock).toHaveBeenCalledWith('run-2');
  });

  it('opens a row through a real link', async () => {
    render(<FleetDesignPage />);
    const row = await screen.findByTestId('fleet-design-list-row-run-1');
    expect(row.querySelector('a')).toHaveAttribute('href', '#run-1&orgId=org-1');
  });
});
