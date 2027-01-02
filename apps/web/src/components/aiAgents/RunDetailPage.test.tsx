import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/navigation')>()),
  navigateTo: vi.fn(),
}));
vi.mock('../reports/reportExport', () => ({
  exportReport: vi.fn().mockResolvedValue(undefined),
  getBrowserTimezone: () => 'UTC',
}));
// #12951: the Stop control is offered only to a viewer with `ai_agents:write`.
let mockCanWriteAgents = true;
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({
    permissions: [],
    can: (resource: string, action: string) => (resource === 'organizations' && action === 'read')
      || (resource === 'ai_agents' && action === 'write' && mockCanWriteAgents),
  }),
}));
vi.mock('../shared/Toast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../shared/Toast')>()),
  showToast: vi.fn(),
}));

import { PATCH_PLAN_REFUSAL_REASONS } from '@breeze/shared';
import RunDetailPage from './RunDetailPage';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { exportReport } from '../reports/reportExport';
import { showToast } from '../shared/Toast';
import { navigateTo } from '@/lib/navigation';
import * as dateTimeFormat from '@/lib/dateTimeFormat';
import { useOrgStore, type Organization } from '../../stores/orgStore';

const fetchMock = vi.mocked(fetchWithAuth);
/** Opens the menu with the actions of the run. */
const openMore = async () => { fireEvent.click(await screen.findByTestId('run-detail-more')); };
const exportReportMock = vi.mocked(exportReport);

const json = (payload: unknown, ok = true, status = 200): Response =>
  ({ ok, status, statusText: 'OK', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const RUN_DETAIL = {
  schemaVersion: 1 as const,
  id: 'run-1',
  agentId: 'a1',
  agentName: 'Triage',
  agentKind: 'triage' as const,
  orgId: 'org-1',
  deviceId: 'd1',
  deviceHostname: 'WKS-01',
  alertId: null,
  triggerKind: 'alert' as const,
  modeAtStart: 'shadow' as const,
  status: 'completed' as const,
  summary: 'Investigated high CPU and proposed a fix.',
  runVerdict: 'remediated' as const,
  turnCount: 4,
  costCents: 123,
  errorCode: null,
  queuedAt: '2026-08-20T10:00:00.000Z',
  startedAt: '2026-08-20T10:00:05.000Z',
  finishedAt: '2026-08-20T10:05:00.000Z',
  budgetExceeded: false,
  wallClockExceeded: false,
  maxTurnsExceeded: false,
  trace: [
    { kind: 'executed' as const, tool: 'diagnostics.processes', result: 'ok' as const, durationMs: 500 },
    {
      kind: 'proposed' as const,
      tool: 'scripts.run',
      action: 'restart-service',
      intentId: 'intent-1',
    },
    { kind: 'denied' as const, tool: 'files.delete', reason: 'protected path' },
    {
      kind: 'executed' as const,
      tool: 'manage_services',
      action: 'restart',
      result: 'ok' as const,
      durationMs: 250,
      actOpKey: 'service.restart',
      actTargetName: 'Spooler',
    },
  ],
  ledger: [
    {
      toolName: 'diagnostics.processes',
      status: 'completed' as const,
      durationMs: 500,
      createdAt: '2026-08-20T10:00:10.000Z',
      completedAt: '2026-08-20T10:00:10.500Z',
      errorMessage: null,
    },
  ],
  intents: [
    {
      id: 'intent-1',
      status: 'pending',
      actionName: 'scripts.run:restart-service',
      approvalScope: 'supervised' as const,
      decidedVia: null,
    },
  ],
};

const BUDGET = {
  schemaVersion: 1 as const,
  orgId: 'org-1',
  agentId: 'a1',
  distinctDevices: 3,
  contractDeviceCount: 100,
  maxFleetPercentPerDay: 10,
  allowance: 10,
  policyDecisionsToday: 2,
  maxPolicyDecisionsPerDay: 50,
  windowHours: 24 as const,
  recordedOnly: true as const,
  accountingMode: 'full' as const,
};

// Phase 2 wave P2-2 (#4189, Task 14) — a `sweep`-profile run's outcome
// projection (`AiAgentRunSweepDto`). Six findings, one per sweep kind, so the
// table exercises every kind label plus a proposal in each disposition.
const SWEEP = {
  scheduleId: 'sched-1',
  occurrenceKey: '2026-08-29T02:00',
  kinds: ['service_down', 'unpatched_critical', 'disk_pressure', 'stale_agents', 'pending_reboots', 'failed_backups'],
  summary: 'Six problems found across three devices.',
  evidenceTruncated: true,
  findings: [
    {
      kind: 'service_down',
      severity: 'critical',
      deviceId: 'd1',
      deviceHostname: 'WKS-01',
      title: 'Print Spooler is stopped',
      detail: 'The watched Spooler service has been stopped since 09:12.',
      evidence: { serviceName: 'Spooler', state: 'stopped' },
      proposal: {
        tool: 'manage_services',
        action: 'restart',
        disposition: 'intent_created',
        reason: null,
        intentId: 'intent-9',
      },
    },
    {
      kind: 'unpatched_critical',
      severity: 'high',
      deviceId: 'd2',
      deviceHostname: 'WKS-02',
      title: '3 critical CVEs unpatched',
      detail: 'Three critical vulnerabilities have no applied patch.',
      evidence: { cveCount: 3 },
      proposal: {
        tool: 'remediate_vulnerability',
        action: null,
        disposition: 'refused',
        reason: 'not_allowlisted',
        intentId: null,
      },
    },
    {
      kind: 'disk_pressure',
      severity: 'medium',
      deviceId: null,
      deviceHostname: null,
      title: 'Volume C: is 94% full',
      detail: 'Free space has fallen below the 10% floor.',
      evidence: { percentUsed: 94 },
      proposal: null,
    },
    {
      kind: 'stale_agents',
      severity: 'low',
      deviceId: 'd3',
      deviceHostname: 'SRV-03',
      title: 'Agent has not checked in for 6 days',
      detail: 'Last heartbeat was 2026-08-23.',
      evidence: { lastSeenDays: 6 },
      proposal: {
        tool: 'manage_services',
        action: 'restart',
        disposition: 'cap_reached',
        reason: 'max_actions_per_run',
        intentId: null,
      },
    },
    {
      kind: 'pending_reboots',
      severity: 'info',
      deviceId: 'd3',
      deviceHostname: 'SRV-03',
      title: 'Reboot pending since Tuesday',
      detail: 'A servicing operation is waiting on a restart.',
      evidence: { pendingSince: '2026-08-25' },
      proposal: {
        tool: 'manage_services',
        action: 'restart',
        disposition: 'error',
        reason: 'intent_error',
        intentId: null,
      },
    },
    {
      kind: 'failed_backups',
      severity: 'high',
      deviceId: 'd2',
      deviceHostname: 'WKS-02',
      title: 'Nightly backup failed twice',
      detail: 'The last two scheduled backup jobs ended in failure.',
      evidence: { failures: 2 },
      proposal: {
        tool: 'remediate_vulnerability',
        action: null,
        disposition: 'refused',
        reason: 'device_not_in_org',
        intentId: null,
      },
    },
  ],
};

// Phase 2 wave P2-3 (#4190) — a `narrative`-profile run's outcome projection
// (`AiAgentRunNarrativeDto`). All eight sections, in NARRATIVE_SECTION_KEYS
// order, with the server-attached titles the report itself uses.
const NARRATIVE = {
  headline: 'A quiet week: 3 alerts closed and every backup green.',
  sections: [
    { key: 'overview', title: 'Overview', bullets: ['12 devices monitored all week.'] },
    { key: 'alerts', title: 'Alerts', bullets: ['3 alerts raised, all closed.', 'No repeat offenders.'] },
    { key: 'sweeps_and_fixes', title: 'Sweeps & fixes', bullets: ['Spooler restarted on WKS-01.'] },
    { key: 'tickets', title: 'Tickets', bullets: ['2 tickets resolved.'] },
    { key: 'patching_and_security', title: 'Patching & security', bullets: ['No critical CVEs outstanding.'] },
    { key: 'backups', title: 'Backups', bullets: ['Every nightly job succeeded.'] },
    { key: 'fleet', title: 'Fleet', bullets: ['One device added.'] },
    { key: 'recommendations', title: 'Recommendations', bullets: ['Schedule the SRV-03 reboot.'] },
  ],
  reportRunId: 'rr-1',
  reportId: 'rep-1',
  downloadPath: '/api/reports/runs/rr-1/download',
  periodStart: '2026-08-17T00:00:00.000Z',
  periodEnd: '2026-08-24T00:00:00.000Z',
  contextTruncated: false,
};

// P2-4 (#4191, Task 12) — a `triage`-profile run's ticket proposal
// (`AiAgentRunTicketProposalDto`). Every field carries a DISTINCT value (not
// a uniform fixture) so a wrong-field bug — e.g. rendering `priority.value`
// under the `categoryId` label — cannot hide behind matching text.
const TICKET_PROPOSAL = {
  version: 1 as const,
  summary: 'Printer offline; the user needs the driver reinstalled.',
  fields: {
    categoryId: { value: 'cat-hardware-printer', confidence: 0.82 },
    priority: { value: 'high' as const, confidence: 0.65 },
  },
  device: { hostname: 'WKS-07', serial: 'SN-778812' },
  draftReply: 'Hi Jordan, we are dispatching a fix for the printer driver now.',
  draftResolutionNote: 'Reinstalled the HP LaserJet driver remotely; test page printed cleanly.',
  notes: ['User reported the issue at 08:12.', 'No other devices affected on this site.'],
  intentIds: ['intent-42'],
  draftsWritten: [{ kind: 'reply' as const, draftId: 'draft-91' }],
};

const TICKET_INTENT = {
  id: 'intent-42',
  status: 'approved',
  actionName: 'manage_tickets:update_fields',
  approvalScope: 'supervised' as const,
  decidedVia: 'policy',
};

function mockEndpoints(opts: {
  detail?: unknown;
  detailOk?: boolean;
  detailStatus?: number;
  budget?: unknown;
  /** 404 is the server's answer for no active agent policy. */
  budgetStatus?: number;
} = {}) {
  const { detail = RUN_DETAIL, detailOk = true, detailStatus = 200, budget = BUDGET, budgetStatus = 200 } = opts;
  fetchMock.mockImplementation((url: string) => {
    if (url.startsWith('/ai/agents/runs/')) {
      return Promise.resolve(json({ data: detail }, detailOk, detailStatus));
    }
    if (url.startsWith('/ai/agents/exposure-budget')) {
      return Promise.resolve(json({ data: budget }, budgetStatus === 200, budgetStatus));
    }
    return Promise.resolve(json({ data: [] }));
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  mockCanWriteAgents = true;
  vi.mocked(showToast).mockReset();
  exportReportMock.mockReset();
  exportReportMock.mockResolvedValue('pdf');
});

describe('RunDetailPage', () => {
  it('loads and renders run header fields', async () => {
    mockEndpoints();
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-header')).toBeInTheDocument());
    // UI critique finding #7 — the h1 now reads "<agent> run", not the bare
    // agent name (see the "document title and heading" describe block below
    // for the rest of that finding's coverage).
    expect(screen.getByRole('heading', { level: 1, name: 'Triage run' })).toBeInTheDocument();
    // The list of runs is the way up, as on every record page.
    expect(screen.getByRole('link', { name: 'Agent runs' })).toHaveAttribute('href', '/ai-agents/runs');
    expect(screen.getByText('WKS-01')).toBeInTheDocument();
  });

  it('renders trace entries by kind', async () => {
    mockEndpoints();
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-trace')).toBeInTheDocument());
    expect(screen.getByTestId('run-detail-trace-entry-0')).toBeInTheDocument();
    expect(screen.getByTestId('run-detail-trace-entry-1')).toBeInTheDocument();
    expect(screen.getByTestId('run-detail-trace-entry-2')).toBeInTheDocument();
  });

  it('names the act-mode op key and target on an executed entry', async () => {
    mockEndpoints();
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-trace-entry-3')).toBeInTheDocument());
    const entry = screen.getByTestId('run-detail-trace-entry-3');
    expect(entry).toHaveTextContent('service.restart');
    expect(entry).toHaveTextContent('Spooler');
  });

  it('links a proposed entry with an intent to Approvals', async () => {
    mockEndpoints();
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-trace-entry-1')).toBeInTheDocument());
    const link = screen.getByTestId('run-detail-intent-link-intent-1');
    expect(link).toHaveAttribute('href', '/approvals#intent-intent-1');
  });

  it('renders the ledger', async () => {
    mockEndpoints();
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-ledger')).toBeInTheDocument());
  });

  it('renders the exposure budget readout card', async () => {
    mockEndpoints();
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByText('3 of 10 devices')).toBeInTheDocument());
    expect(screen.getByText('2 of 50 policy decisions today')).toBeInTheDocument();
  });

  it('shows a not-found state on 404', async () => {
    mockEndpoints({ detailOk: false, detailStatus: 404 });
    render(<RunDetailPage runId="missing" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-not-found')).toBeInTheDocument());
  });

  it('renders a translated trigger label and a device-anomalies link for an anomaly-triggered run (wave 6 PR 4, #3828)', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, triggerKind: 'anomaly' as const, anomalyIncidentId: 'incident-1' } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-header')).toBeInTheDocument());
    expect(screen.getByText('Anomaly')).toBeInTheDocument();
    const link = screen.getByTestId('run-detail-anomaly-link');
    expect(link).toHaveAttribute('href', '/devices/d1#anomalies');
  });

  it('omits the device-anomalies link for a non-anomaly run', async () => {
    mockEndpoints();
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-header')).toBeInTheDocument());
    expect(screen.queryByTestId('run-detail-anomaly-link')).not.toBeInTheDocument();
  });

  it('never renders raw tool args/input/output anywhere on the page', async () => {
    // The SAFETY RULE: the DTO union has no such fields, but this test proves
    // it end to end — even if a future trace variant grew one of these keys,
    // this test would fail the moment it rendered.
    mockEndpoints();
    const { container } = render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-trace')).toBeInTheDocument());
    const html = container.innerHTML;
    for (const forbidden of ['toolInput', 'toolOutput', 'args', 'arguments']) {
      expect(html).not.toContain(forbidden);
    }
  });
});

// Phase 2 wave P2-2 (#4189, Task 14) — the sweep-findings section.
describe('RunDetailPage sweep findings', () => {
  it('renders nothing when the run carries no sweep outcome', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, sweep: null } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-header')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-agent-run-sweep')).not.toBeInTheDocument();
  });

  it('renders the summary, the evidence-truncated note and one row per finding', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, sweep: SWEEP } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep')).toBeInTheDocument());
    expect(screen.getByTestId('ai-agent-run-sweep-summary')).toHaveTextContent(
      'Six problems found across three devices.',
    );
    expect(screen.getByTestId('ai-agent-run-sweep-truncated')).toBeInTheDocument();
    for (let index = 0; index < 6; index += 1) {
      expect(screen.getByTestId(`ai-agent-run-sweep-finding-${index}`)).toBeInTheDocument();
    }
    expect(screen.queryByTestId('ai-agent-run-sweep-finding-6')).not.toBeInTheDocument();
  });

  it('omits the evidence-truncated note when nothing was truncated', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, sweep: { ...SWEEP, evidenceTruncated: false } } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-agent-run-sweep-truncated')).not.toBeInTheDocument();
  });

  it('translates the kind and severity and shows the hostname, title and detail', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, sweep: SWEEP } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-finding-0')).toBeInTheDocument());
    const row = screen.getByTestId('ai-agent-run-sweep-finding-0');
    expect(row).toHaveTextContent('Service down');
    expect(row).toHaveTextContent('Critical');
    expect(row).toHaveTextContent('WKS-01');
    expect(row).toHaveTextContent('Print Spooler is stopped');
    expect(row).toHaveTextContent('The watched Spooler service has been stopped since 09:12.');
  });

  it('renders evidence as a definition list of key/value pairs rather than a raw JSON blob or a flattened string', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, sweep: SWEEP } });
    const { container } = render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-finding-0')).toBeInTheDocument());
    const evidence = screen.getByTestId('ai-agent-run-sweep-finding-0-evidence');
    // A real <dl> with <dt>/<dd> pairs — not a flattened "k: v · k: v" string
    // — so a screen reader gets term/value structure.
    expect(evidence.tagName).toBe('DL');
    const terms = evidence.querySelectorAll('dt');
    const values = evidence.querySelectorAll('dd');
    // Critique finding #2: the terms are HUMAN labels, never the raw
    // camelCase field names the sweep loader happens to use.
    expect(Array.from(terms).map((el) => el.textContent)).toEqual(['Service name:', 'State:']);
    expect(Array.from(values).map((el) => el.textContent)).toEqual(['Spooler', 'stopped']);
    // A JSON dump would carry the object punctuation; the k/v rendering never does.
    expect(container.innerHTML).not.toContain('{&quot;serviceName&quot;');
  });

  it('falls back to an em dash for a fleet-wide finding with no hostname', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, sweep: SWEEP } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-finding-2')).toBeInTheDocument());
    expect(screen.getByTestId('ai-agent-run-sweep-finding-2-device')).toHaveTextContent('—');
  });

  it('links an intent_created proposal to Approvals', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, sweep: SWEEP } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-finding-0')).toBeInTheDocument());
    const link = screen.getByTestId('ai-agent-run-sweep-proposal-link-0');
    expect(link).toHaveAttribute('href', '/approvals#intent-intent-9');
    expect(link).toHaveTextContent('Approval requested');
  });

  it('shows a translated reason instead of a link for a refused proposal', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, sweep: SWEEP } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-finding-1')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-agent-run-sweep-proposal-link-1')).not.toBeInTheDocument();
    expect(screen.getByTestId('ai-agent-run-sweep-finding-1-proposal')).toHaveTextContent(
      'Tool not allowed for this agent',
    );
  });

  it('shows an em dash when a finding proposed nothing', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, sweep: SWEEP } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-finding-2')).toBeInTheDocument());
    expect(screen.getByTestId('ai-agent-run-sweep-finding-2-proposal')).toHaveTextContent('—');
  });

  it('translates every proposal reason rather than leaking the raw token', async () => {
    const reasons = [
      'device_not_in_evidence',
      'device_not_in_org',
      'not_allowlisted',
      'no_eligible_approvers',
      'intent_error',
      'max_actions_per_run',
    ];
    const findings = reasons.map((reason, index) => ({
      ...SWEEP.findings[1],
      title: `Finding ${index}`,
      proposal: { ...SWEEP.findings[1].proposal, reason },
    }));
    mockEndpoints({ detail: { ...RUN_DETAIL, sweep: { ...SWEEP, findings } } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-finding-5')).toBeInTheDocument());
    reasons.forEach((reason, index) => {
      const cell = screen.getByTestId(`ai-agent-run-sweep-finding-${index}-proposal`);
      expect(cell.textContent).not.toBe(reason);
      expect(cell.textContent?.trim().length).toBeGreaterThan(0);
      // The raw enum token must never reach the DOM — an untranslated key
      // renders as the key itself, which would contain the token.
      expect(cell.textContent).not.toContain(reason);
    });
  });

  it('names the sweep kinds it checked', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, sweep: SWEEP } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-kinds')).toBeInTheDocument());
    const kinds = screen.getByTestId('ai-agent-run-sweep-kinds');
    expect(kinds).toHaveTextContent('Service down');
    expect(kinds).toHaveTextContent('Failed backups');
    expect(kinds.textContent).not.toContain('service_down');
  });

  // Paper cut from the pre-release sweep: unlike sweepReasonLabel (guarded by
  // SWEEP_PROPOSAL_REASONS above), sweepKindLabel/sweepSeverityLabel had no
  // unknown-token guard — a kind/severity outside the closed registry leaked
  // the raw i18next key path (e.g. "aiAgentsPage.runs.sweep.kinds.foo")
  // straight into the DOM instead of a readable fallback.
  it('falls back instead of leaking the raw key path for an unrecognized sweep kind or severity', async () => {
    const findings = [{ ...SWEEP.findings[0], kind: 'bogus_kind', severity: 'bogus_severity' }];
    mockEndpoints({ detail: { ...RUN_DETAIL, sweep: { ...SWEEP, findings } } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-finding-0')).toBeInTheDocument());
    const row = screen.getByTestId('ai-agent-run-sweep-finding-0');
    expect(row.textContent).not.toContain('aiAgentsPage.runs.sweep.kinds.bogus_kind');
    expect(row.textContent).not.toContain('aiAgentsPage.runs.sweep.severities.bogus_severity');
    expect(row).toHaveTextContent('bogus_kind');
    expect(row).toHaveTextContent('bogus_severity');
  });
});

// Phase 2 wave P2-3 (#4190) — the weekly-narrative section.
describe('RunDetailPage narrative', () => {
  it('renders nothing when the run produced no narrative', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, narrative: null } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-header')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-agent-run-narrative')).not.toBeInTheDocument();
  });

  it('renders the headline and all eight sections with their bullets', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, narrative: NARRATIVE } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-narrative')).toBeInTheDocument());
    expect(screen.getByTestId('ai-agent-run-narrative-headline')).toHaveTextContent(
      'A quiet week: 3 alerts closed and every backup green.',
    );
    for (const section of NARRATIVE.sections) {
      const block = screen.getByTestId(`ai-agent-run-narrative-section-${section.key}`);
      expect(block).toHaveTextContent(section.title);
      for (const bullet of section.bullets) expect(block).toHaveTextContent(bullet);
    }
  });

  it('renders a model-authored bullet as text, never as markup', async () => {
    const injected = '<img src=x onerror="alert(1)"> and **not bold**';
    const narrative = {
      ...NARRATIVE,
      sections: NARRATIVE.sections.map((section, index) =>
        index === 0 ? { ...section, bullets: [injected] } : section),
    };
    mockEndpoints({ detail: { ...RUN_DETAIL, narrative } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-narrative')).toBeInTheDocument());
    const block = screen.getByTestId('ai-agent-run-narrative-section-overview');
    // The literal characters survive as text; no element was created from them.
    expect(block).toHaveTextContent(injected);
    expect(block.querySelector('img')).toBeNull();
  });

  it('links to the generated report and offers the download as a button, never a raw API anchor', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, narrative: NARRATIVE } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-narrative')).toBeInTheDocument());
    // The run of the report this agent run wrote, not the list of all reports.
    expect(screen.getByTestId('ai-agent-run-narrative-report-link')).toHaveAttribute('href', '/reports#run/rep-1/rr-1');

    // The download route answers JSON and authenticates from the Authorization
    // header only, so an <a href> to it is dead in a browser. It must be a
    // button that fetches + renders client-side.
    const download = screen.getByTestId('ai-agent-run-narrative-download');
    expect(download.tagName).toBe('BUTTON');
    expect(download).not.toHaveAttribute('href');
  });

  // #4248 W03 (Task 10, OD-7 B) — the email delivery summary. Counts and the
  // reason CLASS only; never a recipient's name or address.
  it('shows the undelivered line with the reason CLASS, naming no single cause and no recipient', async () => {
    mockEndpoints({
      detail: {
        ...RUN_DETAIL,
        narrative: NARRATIVE,
        narrativeDelivery: { total: 4, sent: 2, refused: 2, pending: 0, unknown: 0, recipientsUnresolved: false },
      },
    });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-narrative')).toBeInTheDocument());
    const el = screen.getByTestId('narrative-delivery-summary');
    expect(el).toHaveTextContent('Emailed to 2 of 4 recipients');
    const refused = screen.getByTestId('narrative-delivery-refused');
    expect(refused).toHaveTextContent('2 recipients were not emailed');
    // Three different causes land in `refused`; the copy must not assert one.
    expect(refused.textContent).toMatch(/report authority/);
    expect(refused.textContent).toMatch(/missing address/);
    expect(refused.textContent).toMatch(/provider refused/);
    expect(el.textContent).not.toMatch(/@/); // never name or email a recipient
    expect(screen.queryByTestId('narrative-delivery-unknown')).not.toBeInTheDocument();
  });

  it('keeps not-yet-delivered separate from permanently refused', async () => {
    mockEndpoints({
      detail: {
        ...RUN_DETAIL,
        narrative: NARRATIVE,
        narrativeDelivery: { total: 3, sent: 1, refused: 0, pending: 2, unknown: 0, recipientsUnresolved: false },
      },
    });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('narrative-delivery-summary')).toBeInTheDocument());
    expect(screen.queryByTestId('narrative-delivery-refused')).not.toBeInTheDocument();
    expect(screen.getByTestId('narrative-delivery-pending')).toHaveTextContent('will be retried');
  });

  it('surfaces ambiguous (unknown) deliveries as their own line', async () => {
    mockEndpoints({
      detail: {
        ...RUN_DETAIL,
        narrative: NARRATIVE,
        narrativeDelivery: { total: 3, sent: 2, refused: 0, pending: 0, unknown: 1, recipientsUnresolved: false },
      },
    });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('narrative-delivery-summary')).toBeInTheDocument());
    expect(screen.getByTestId('narrative-delivery-unknown')).toHaveTextContent('1 delivery could not be confirmed');
  });

  // The failure this whole surface exists to make visible: the lookup threw,
  // so there are ZERO delivery rows and nobody was emailed.
  it('says so when the recipient lookup failed, even with zero delivery rows', async () => {
    mockEndpoints({
      detail: {
        ...RUN_DETAIL,
        narrative: NARRATIVE,
        narrativeDelivery: { total: 0, sent: 0, refused: 0, pending: 0, unknown: 0, recipientsUnresolved: true },
      },
    });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('narrative-delivery-summary')).toBeInTheDocument());
    expect(screen.getByTestId('narrative-delivery-unresolved'))
      .toHaveTextContent('The recipient lookup failed, so nobody was emailed');
    // Never claims "0 of 0 sent" — that would read like a successful no-op.
    expect(screen.queryByTestId('narrative-delivery-sent')).not.toBeInTheDocument();
  });

  it('renders no delivery summary for an org that simply has no recipients', async () => {
    mockEndpoints({
      detail: {
        ...RUN_DETAIL,
        narrative: NARRATIVE,
        narrativeDelivery: { total: 0, sent: 0, refused: 0, pending: 0, unknown: 0, recipientsUnresolved: false },
      },
    });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-narrative')).toBeInTheDocument());
    expect(screen.queryByTestId('narrative-delivery-summary')).not.toBeInTheDocument();
  });

  // #5806 — a run whose narrative payload is null (e.g. outcome lost/{}) must
  // still surface delivery evidence: it must not be gated behind run.narrative.
  it('renders the delivery summary when narrative is null but deliveries exist', async () => {
    mockEndpoints({
      detail: {
        ...RUN_DETAIL,
        narrative: null,
        narrativeDelivery: { total: 2, sent: 1, refused: 1, pending: 0, unknown: 0, recipientsUnresolved: false },
      },
    });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('narrative-delivery-summary')).toBeInTheDocument());
    expect(screen.getByTestId('narrative-delivery-sent')).toHaveTextContent('Emailed to 1 of 2 recipients');
    expect(screen.queryByTestId('ai-agent-run-narrative')).not.toBeInTheDocument();
  });

  it('renders the recipient-lookup-failed line when narrative is null and the lookup failed', async () => {
    mockEndpoints({
      detail: {
        ...RUN_DETAIL,
        narrative: null,
        narrativeDelivery: { total: 0, sent: 0, refused: 0, pending: 0, unknown: 0, recipientsUnresolved: true },
      },
    });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('narrative-delivery-summary')).toBeInTheDocument());
    expect(screen.getByTestId('narrative-delivery-unresolved')).toBeInTheDocument();
  });

  it('fetches the stored snapshot and hands the narrative summary to exportReport', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, narrative: NARRATIVE } });
    const snapshot = {
      type: 'ai_org_narrative',
      format: 'pdf',
      data: { rows: [], summary: { narrative: { headline: NARRATIVE.headline, sections: NARRATIVE.sections, generatedAt: '2026-11-04T09:30:00.000Z', orgName: 'Acme Corp' } } },
    };
    render(<RunDetailPage runId="run-1" />);
    await waitFor(() => expect(screen.getByTestId('ai-agent-run-narrative')).toBeInTheDocument());

    fetchMock.mockImplementation((url: string) =>
      Promise.resolve(url.startsWith('/reports/runs/') ? json(snapshot) : json({ data: [] })));
    fireEvent.click(screen.getByTestId('ai-agent-run-narrative-download'));

    await waitFor(() => expect(exportReportMock).toHaveBeenCalledTimes(1));
    // Bearer-authenticated fetch against the API-relative path, not the raw
    // /api/... downloadPath a browser navigation would have used.
    expect(fetchMock).toHaveBeenCalledWith('/reports/runs/rr-1/download');
    expect(exportReportMock).toHaveBeenCalledWith([], expect.objectContaining({
      format: 'pdf',
      reportType: 'ai_org_narrative',
      generatedAt: '2026-11-04T09:30:00.000Z', orgName: 'Acme Corp',
      summary: snapshot.data.summary,
    }));
    expect(screen.queryByTestId('ai-agent-run-narrative-download-error')).not.toBeInTheDocument();
  });

  it('surfaces an inline error when the snapshot fetch fails, and never calls exportReport', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, narrative: NARRATIVE } });
    render(<RunDetailPage runId="run-1" />);
    await waitFor(() => expect(screen.getByTestId('ai-agent-run-narrative')).toBeInTheDocument());

    fetchMock.mockImplementation((url: string) =>
      Promise.resolve(url.startsWith('/reports/runs/')
        ? json({ error: 'nope' }, false, 404)
        : json({ data: [] })));
    fireEvent.click(screen.getByTestId('ai-agent-run-narrative-download'));

    await waitFor(() =>
      expect(screen.getByTestId('ai-agent-run-narrative-download-error')).toBeInTheDocument());
    expect(exportReportMock).not.toHaveBeenCalled();
  });

  it('omits both links for a narrative that never reached a report run', async () => {
    const narrative = { ...NARRATIVE, reportRunId: null, reportId: null, downloadPath: null };
    mockEndpoints({ detail: { ...RUN_DETAIL, narrative } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-narrative')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-agent-run-narrative-report-link')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ai-agent-run-narrative-download')).not.toBeInTheDocument();
  });

  it('says so when the run\'s context was cut short, and stays quiet when it was not', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, narrative: { ...NARRATIVE, contextTruncated: true } } });
    const { unmount } = render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-narrative-truncated')).toBeInTheDocument());
    unmount();

    mockEndpoints({ detail: { ...RUN_DETAIL, narrative: NARRATIVE } });
    render(<RunDetailPage runId="run-1" />);
    await waitFor(() => expect(screen.getByTestId('ai-agent-run-narrative')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-agent-run-narrative-truncated')).not.toBeInTheDocument();
  });

  it('names the reporting window it covers', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, narrative: NARRATIVE } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-narrative-period')).toBeInTheDocument());
    const period = screen.getByTestId('ai-agent-run-narrative-period');
    // Formatted through the locale date formatter, never the raw ISO string.
    expect(period.textContent).not.toContain('2026-08-17T00:00:00.000Z');
    expect(period.textContent).toContain('2026');
  });
});

// Fleet Designer (W01) — the `fleetDesign` section: a `design`-profile run's
// safe projection (`AiAgentRunFleetDesignDto`). Same "renders nothing when
// absent" contract as the sweep/narrative sections above — `fleetDesign` is
// null for every non-design run.
const FLEET_DESIGN = {
  reportRunId: 'frr-1',
  reportId: 'frep-1',
  downloadPath: '/api/reports/runs/frr-1/download',
  generatedAt: '2026-09-01T00:00:00.000Z',
  functionCount: 12,
  watchCount: 34,
  ruleCount: 9,
  evidenceTruncated: false,
};

describe('RunDetailPage fleetDesign', () => {
  it('renders nothing when the run produced no fleet design', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, fleetDesign: null } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-header')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-agent-run-fleet-design')).not.toBeInTheDocument();
  });

  it('renders the function/watch/rule counts and generated-at date', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, fleetDesign: FLEET_DESIGN } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-fleet-design')).toBeInTheDocument());
    const counts = screen.getByTestId('ai-agent-run-fleet-design-counts');
    expect(counts).toHaveTextContent('12');
    expect(counts).toHaveTextContent('34');
    expect(counts).toHaveTextContent('9');
    const generatedAt = screen.getByTestId('ai-agent-run-fleet-design-generated-at');
    expect(generatedAt.textContent).not.toContain('2026-09-01T00:00:00.000Z');
    expect(generatedAt.textContent).toContain('2026');
  });

  it('says so when the evidence was truncated, and stays quiet when it was not', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, fleetDesign: { ...FLEET_DESIGN, evidenceTruncated: true } } });
    const { unmount } = render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-fleet-design-truncated')).toBeInTheDocument());
    unmount();

    mockEndpoints({ detail: { ...RUN_DETAIL, fleetDesign: FLEET_DESIGN } });
    render(<RunDetailPage runId="run-1" />);
    await waitFor(() => expect(screen.getByTestId('ai-agent-run-fleet-design')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-agent-run-fleet-design-truncated')).not.toBeInTheDocument();
  });

  it('links to the Fleet Design page (scoped to this report run) and offers the download as a button, never a raw API anchor', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, fleetDesign: FLEET_DESIGN } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-fleet-design')).toBeInTheDocument());
    expect(screen.getByTestId('ai-agent-run-fleet-design-report-link')).toHaveAttribute(
      'href',
      '/ai-agents/fleet-design#frr-1',
    );

    const download = screen.getByTestId('ai-agent-run-fleet-design-download');
    expect(download.tagName).toBe('BUTTON');
    expect(download).not.toHaveAttribute('href');
  });

  it('fetches the stored snapshot and hands it to exportReport as ai_fleet_design', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, fleetDesign: FLEET_DESIGN } });
    const snapshot = {
      type: 'ai_fleet_design',
      format: 'pdf',
      data: { rows: [], summary: { fleetDesign: { generatedAt: '2026-11-04T09:30:00.000Z', orgName: 'Acme Corp' } } },
    };
    render(<RunDetailPage runId="run-1" />);
    await waitFor(() => expect(screen.getByTestId('ai-agent-run-fleet-design')).toBeInTheDocument());

    fetchMock.mockImplementation((url: string) =>
      Promise.resolve(url.startsWith('/reports/runs/') ? json(snapshot) : json({ data: [] })));
    fireEvent.click(screen.getByTestId('ai-agent-run-fleet-design-download'));

    await waitFor(() => expect(exportReportMock).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith('/reports/runs/frr-1/download');
    expect(exportReportMock).toHaveBeenCalledWith([], expect.objectContaining({
      format: 'pdf',
      reportType: 'ai_fleet_design',
      generatedAt: '2026-11-04T09:30:00.000Z', orgName: 'Acme Corp',
      summary: snapshot.data.summary,
    }));
    expect(screen.queryByTestId('ai-agent-run-fleet-design-download-error')).not.toBeInTheDocument();
  });

  it('surfaces an inline error when the snapshot fetch fails, and never calls exportReport', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, fleetDesign: FLEET_DESIGN } });
    render(<RunDetailPage runId="run-1" />);
    await waitFor(() => expect(screen.getByTestId('ai-agent-run-fleet-design')).toBeInTheDocument());

    fetchMock.mockImplementation((url: string) =>
      Promise.resolve(url.startsWith('/reports/runs/')
        ? json({ error: 'nope' }, false, 404)
        : json({ data: [] })));
    fireEvent.click(screen.getByTestId('ai-agent-run-fleet-design-download'));

    await waitFor(() =>
      expect(screen.getByTestId('ai-agent-run-fleet-design-download-error')).toBeInTheDocument());
    expect(exportReportMock).not.toHaveBeenCalled();
  });

  it('omits both links for a fleet design that never reached a report run', async () => {
    const fleetDesign = { ...FLEET_DESIGN, reportRunId: null, reportId: null, downloadPath: null };
    mockEndpoints({ detail: { ...RUN_DETAIL, fleetDesign } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-fleet-design')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-agent-run-fleet-design-report-link')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ai-agent-run-fleet-design-download')).not.toBeInTheDocument();
  });
});

// P2-4 (#4191, Task 12) — the ticket-triage proposal section: a
// `triage`-profile run's outcome (`AiAgentRunTicketProposalDto`). Same
// "renders nothing when absent" contract as the sweep/narrative sections
// above — `ticketProposal` is null for every other profile.
describe('RunDetailPage ticket triage proposal', () => {
  it('renders nothing when the run carries no ticket proposal', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, ticketProposal: null } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-page')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-agent-run-triage')).not.toBeInTheDocument();
    expect(screen.queryByTestId('run-detail-profile-triage')).not.toBeInTheDocument();
  });

  it('badges the run as triage in the header and renders the proposal summary', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, ticketProposal: TICKET_PROPOSAL, intents: [TICKET_INTENT] } });
    render(<RunDetailPage runId="run-1" />);

    expect(await screen.findByTestId('run-detail-profile-triage')).toBeInTheDocument();
    expect(screen.getByTestId('ai-agent-run-triage-summary')).toHaveTextContent(TICKET_PROPOSAL.summary);
  });

  it('renders each proposed field with its OWN confidence — not the sibling field\'s', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, ticketProposal: TICKET_PROPOSAL, intents: [TICKET_INTENT] } });
    render(<RunDetailPage runId="run-1" />);

    const categoryRow = await screen.findByTestId('ai-agent-run-triage-field-categoryId');
    // Critique finding #6: the DTO carries no resolved category NAME, only a
    // raw internal category UUID (`fields.categoryId.value`) — that id must
    // never reach the DOM. Only its confidence is shown.
    expect(categoryRow).not.toHaveTextContent('cat-hardware-printer');
    expect(categoryRow).toHaveTextContent('82');

    const priorityRow = screen.getByTestId('ai-agent-run-triage-field-priority');
    expect(priorityRow).toHaveTextContent('High');
    expect(priorityRow).toHaveTextContent('65');
    // Cross-contamination guard: the category row must not carry priority's
    // confidence value, and vice versa.
    expect(categoryRow).not.toHaveTextContent('65');
    expect(priorityRow).not.toHaveTextContent('82');
  });

  it('names the suggested category when the answer carries its name', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, ticketProposal: { ...TICKET_PROPOSAL, categoryName: 'Hardware' } } });
    render(<RunDetailPage runId="run-1" />);
    const categoryRow = await screen.findByTestId('ai-agent-run-triage-field-categoryId');
    expect(categoryRow).toHaveTextContent('Hardware');
    expect(categoryRow).not.toHaveTextContent('not available');
    expect(categoryRow).toHaveTextContent('82');
  });

  it('renders the proposed device identifiers, notes, and both drafts', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, ticketProposal: TICKET_PROPOSAL, intents: [TICKET_INTENT] } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => screen.getByTestId('ai-agent-run-triage'));
    expect(screen.getByTestId('ai-agent-run-triage-device')).toHaveTextContent('WKS-07');
    expect(screen.getByTestId('ai-agent-run-triage-device')).toHaveTextContent('SN-778812');
    expect(screen.getByTestId('ai-agent-run-triage-notes')).toHaveTextContent('User reported the issue at 08:12.');
    expect(screen.getByTestId('ai-agent-run-triage-notes')).toHaveTextContent('No other devices affected on this site.');
    expect(screen.getByTestId('ai-agent-run-triage-draft-reply')).toHaveTextContent(TICKET_PROPOSAL.draftReply);
    expect(screen.getByTestId('ai-agent-run-triage-draft-resolution')).toHaveTextContent(TICKET_PROPOSAL.draftResolutionNote);
  });

  it('links a proposal intent to its live status from the run\'s intents array, and lists the draft written', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, ticketProposal: TICKET_PROPOSAL, intents: [TICKET_INTENT] } });
    render(<RunDetailPage runId="run-1" />);

    const intentRow = await screen.findByTestId('ai-agent-run-triage-intent-intent-42');
    expect(intentRow).toHaveTextContent('manage_tickets:update_fields');
    // Critique finding #2: the intent status is translated, never the raw
    // `action_intents.status` token.
    expect(intentRow).toHaveTextContent('Approved');
    expect(intentRow.textContent).not.toContain('approved');

    expect(screen.getByTestId('ai-agent-run-triage-draft-draft-91')).toBeInTheDocument();
  });

  // #4468: no link repeated once per row to the same inbox; each opens its own request.
  it('opens the approval of each proposed change, not the inbox in general', async () => {
    const secondIntent = { ...TICKET_INTENT, id: 'intent-43', actionName: 'manage_tickets:add_note', status: 'pending' };
    mockEndpoints({
      detail: {
        ...RUN_DETAIL,
        ticketProposal: { ...TICKET_PROPOSAL, intentIds: ['intent-42', 'intent-43'] },
        intents: [TICKET_INTENT, secondIntent],
      },
    });
    render(<RunDetailPage runId="run-1" />);

    const intentsSection = await screen.findByTestId('ai-agent-run-triage-intents');
    expect(within(intentsSection).getAllByRole('link').map((link) => link.getAttribute('href')))
      .toEqual(['/approvals#intent-intent-42', '/approvals#intent-intent-43']);
    expect(within(screen.getByTestId('ai-agent-run-triage-intent-intent-43')).getByRole('link'))
      .toHaveTextContent('manage_tickets:add_note');
  });

  it('never renders raw tool args/input/output anywhere in the triage section', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, ticketProposal: TICKET_PROPOSAL, intents: [TICKET_INTENT] } });
    const { container } = render(<RunDetailPage runId="run-1" />);

    await waitFor(() => screen.getByTestId('ai-agent-run-triage'));
    const html = container.innerHTML;
    for (const forbidden of ['toolInput', 'toolOutput', 'args', 'arguments']) {
      expect(html).not.toContain(forbidden);
    }
  });

  // Issue #4462 — the per-field skip reasons `persistTicketTriage` computes
  // (ticketTriageFindings.ts) were previously console-only; this asserts
  // they now render on the run detail once the DTO carries them.
  it('renders per-field skip reasons when the proposal carries them', async () => {
    mockEndpoints({
      detail: {
        ...RUN_DETAIL,
        ticketProposal: {
          ...TICKET_PROPOSAL,
          skipped: [
            { item: 'fields', reason: 'below_confidence_floor' },
            { item: 'link', reason: 'device_already_linked' },
          ],
        },
        intents: [TICKET_INTENT],
      },
    });
    render(<RunDetailPage runId="run-1" />);

    const skippedSection = await screen.findByTestId('ai-agent-run-triage-skipped');
    expect(skippedSection).toHaveTextContent(/confidence/i);
    expect(screen.getByTestId('ai-agent-run-triage-skipped-fields')).toBeInTheDocument();
    expect(screen.getByTestId('ai-agent-run-triage-skipped-link')).toBeInTheDocument();
  });

  it('omits the skipped section when the proposal carries no skips', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, ticketProposal: TICKET_PROPOSAL, intents: [TICKET_INTENT] } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => screen.getByTestId('ai-agent-run-triage'));
    expect(screen.queryByTestId('ai-agent-run-triage-skipped')).not.toBeInTheDocument();
  });
});

// Critique finding #5 — the document outline must run h1 → h2 → h3 with no
// skipped level. The exposure-budget card used to be an h3 sandwiched
// between the page h1 and the next section's h2.
describe('RunDetailPage heading order', () => {
  it('keeps every top-level section at h2, sibling to the exposure-budget card', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, sweep: SWEEP } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-budget-card')).toBeInTheDocument());

    const h1s = screen.getAllByRole('heading', { level: 1 });
    expect(h1s).toHaveLength(1);

    const budgetHeading = screen.getByText('Action budget');
    expect(budgetHeading.tagName).toBe('H2');

    const sweepHeading = screen.getByText('Sweep findings');
    expect(sweepHeading.tagName).toBe('H2');

    const traceHeading = screen.getByText('Execution trace');
    expect(traceHeading.tagName).toBe('H2');
  });
});

// Critique finding #6 — the ledger must never print the raw AiToolStatus
// enum token; it goes through i18n first.
describe('RunDetailPage ledger status labels', () => {
  it('translates the ledger status instead of printing the raw enum', async () => {
    mockEndpoints();
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-ledger')).toBeInTheDocument());
    const row = screen.getByTestId('run-detail-ledger').querySelector('tbody tr');
    expect(row).not.toBeNull();
    // RUN_DETAIL.ledger[0].status is the raw enum 'completed' — the cell
    // must show the translated label, not the bare lowercase token.
    expect(row).toHaveTextContent('Completed');
  });

  it('labels a platform-refused ledger row Stopped, not with the raw token (#10411)', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, ledger: [{ ...RUN_DETAIL.ledger[0], status: 'refused' as never }] } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-ledger')).toBeInTheDocument());
    const row = screen.getByTestId('run-detail-ledger').querySelector('tbody tr');
    expect(row).toHaveTextContent('Stopped');
    expect(row).not.toHaveTextContent(/\brefused\b/);
  });
});

// Critique finding #3 — bare muted <p> empty states become a structured
// EmptyState with a description of what will appear.
describe('RunDetailPage empty states', () => {
  it('renders a not-found EmptyState with a description and a way back to the list', async () => {
    mockEndpoints({ detailOk: false, detailStatus: 404 });
    render(<RunDetailPage runId="missing" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-not-found')).toBeInTheDocument());
    expect(screen.getByText('This agent run was not found')).toBeInTheDocument();
    expect(screen.getByText(/deleted|out of date/i)).toBeInTheDocument();
    expect(screen.getByText('Back to runs')).toHaveAttribute('href', '/ai-agents/runs');
  });

  it('a refusal is neither gone nor a failed load, and has a way back', async () => {
    mockEndpoints({ detailOk: false, detailStatus: 403 });
    render(<RunDetailPage runId="run-1" />);
    expect(await screen.findByTestId('run-detail-forbidden')).toBeInTheDocument();
    expect(screen.queryByTestId('run-detail-error')).not.toBeInTheDocument();
    expect(screen.getByTestId('run-detail-forbidden-action')).toHaveAttribute('href', '/ai-agents/runs');
  });

  it('a run that could not be read can be asked for again', async () => {
    mockEndpoints({ detailOk: false, detailStatus: 500 });
    render(<RunDetailPage runId="run-1" />);
    const box = await screen.findByTestId('run-detail-error');
    expect(box).toHaveTextContent('Could not load this run.');
    mockEndpoints();
    fireEvent.click(within(box).getByRole('button'));
    expect(await screen.findByTestId('run-detail-page')).toBeInTheDocument();
  });

  it('renders a description in the empty trace/ledger/intents sections instead of a bare line', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, trace: [], ledger: [], intents: [] } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-header')).toBeInTheDocument());
    expect(screen.getByText('No trace entries recorded.')).toBeInTheDocument();
    expect(screen.getByText('Tool calls the agent proposes or executes will be listed here.')).toBeInTheDocument();
    expect(screen.getByText('No tool executions recorded.')).toBeInTheDocument();
    expect(screen.getByText('No linked approvals.')).toBeInTheDocument();
  });
});

// Critique finding #1 — an in-flight run must update on its own; the page
// polls silently (no full-page reload flicker) while status is non-terminal,
// stops once terminal, and pauses while the tab is hidden.
describe('RunDetailPage live polling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  });

  it('polls every 5s while the run is running and reflects the updated status', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, status: 'running' as const } });
    render(<RunDetailPage runId="run-1" />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('run-detail-header')).toHaveTextContent('Running');
    expect(screen.getByTestId('run-live-indicator')).toBeInTheDocument();

    mockEndpoints({ detail: { ...RUN_DETAIL, status: 'completed' as const } });
    await act(async () => {
      vi.advanceTimersByTime(5_000);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByTestId('run-detail-header')).toHaveTextContent('Completed');
    expect(screen.queryByTestId('run-live-indicator')).not.toBeInTheDocument();
  });

  it('says how old the run is when an update fails, until one works again', async () => {
    vi.setSystemTime(new Date('2026-10-20T12:00:00.000Z'));
    mockEndpoints({ detail: { ...RUN_DETAIL, status: 'running' as const } });
    render(<RunDetailPage runId="run-1" />);
    const settle = () => act(async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); });
    await settle();
    expect(screen.queryByTestId('run-detail-refresh-failed')).not.toBeInTheDocument();
    fetchMock.mockImplementation(() => Promise.reject(new Error('offline')));
    await act(async () => { vi.advanceTimersByTime(5_000); });
    await settle();
    expect(screen.getByTestId('run-detail-refresh-failed')).toHaveTextContent('2026');
    expect(screen.getByTestId('run-detail-header')).toHaveTextContent('Running');
    mockEndpoints({ detail: { ...RUN_DETAIL, status: 'running' as const } });
    await act(async () => { vi.advanceTimersByTime(5_000); });
    await settle();
    expect(screen.queryByTestId('run-detail-refresh-failed')).not.toBeInTheDocument();
  });

  it.each([[404, 'run-detail-not-found'], [403, 'run-detail-forbidden']])(
    'an update answered with %i takes the run from the screen, says so and ends the polling',
    async (status, state) => {
      mockEndpoints({ detail: { ...RUN_DETAIL, status: 'running' as const } });
      render(<RunDetailPage runId="run-1" />);
      const settle = () => act(async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); });
      await settle();
      mockEndpoints({ detailOk: false, detailStatus: status });
      await act(async () => { vi.advanceTimersByTime(5_000); });
      await settle();
      expect(screen.getByTestId(state)).toBeInTheDocument();
      expect(screen.queryByTestId('run-detail-page')).not.toBeInTheDocument();
      const calls = fetchMock.mock.calls.length;
      await act(async () => { vi.advanceTimersByTime(15_000); });
      await settle();
      expect(fetchMock.mock.calls.length).toBe(calls);
    },
  );

  it('never flips the page back to the full-page loading state while polling', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, status: 'running' as const } });
    render(<RunDetailPage runId="run-1" />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('run-detail-page')).toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(5_000);
      await Promise.resolve();
      await Promise.resolve();
    });

    // The header/page stayed mounted throughout — a naive poll that reused
    // `load()` would have flipped `loading` and replaced this with
    // `run-detail-loading` on every tick.
    expect(screen.queryByTestId('run-detail-loading')).not.toBeInTheDocument();
    expect(screen.getByTestId('run-detail-page')).toBeInTheDocument();
  });

  it('stops polling once the run is already terminal on first load', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, status: 'completed' as const } });
    render(<RunDetailPage runId="run-1" />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const callsAfterLoad = fetchMock.mock.calls.length;

    await act(async () => {
      vi.advanceTimersByTime(30_000);
      await Promise.resolve();
    });

    expect(fetchMock.mock.calls.length).toBe(callsAfterLoad);
  });

  it('pauses polling while the document is hidden', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, status: 'running' as const } });
    render(<RunDetailPage runId="run-1" />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    const callsAfterLoad = fetchMock.mock.calls.length;

    await act(async () => {
      vi.advanceTimersByTime(5_000);
      await Promise.resolve();
    });

    expect(fetchMock.mock.calls.length).toBe(callsAfterLoad);
  });

  const settle = () => act(async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); });
  const tick = async () => { await act(async () => { vi.advanceTimersByTime(5_000); }); await settle(); };
  /** Each read of the run waits until the test answers it. */
  function slowReads() {
    const answers: Array<(response: Response) => void> = [];
    fetchMock.mockImplementation((url: string) => {
      if (url === '/ai/agents/runs/run-1') return new Promise<Response>((resolve) => { answers.push(resolve); });
      if (url === '/ai/agents/runs/run-1/cancel') {
        return Promise.resolve(json({ data: { runId: 'run-1', status: 'cancelled', previousStatus: 'running' } }));
      }
      return Promise.resolve(json({ data: [] }));
    });
    return answers;
  }
  const showRunning = async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, status: 'running' as const, finishedAt: null } });
    render(<RunDetailPage runId="run-1" />);
    await settle();
    expect(screen.getByTestId('run-detail-header')).toHaveTextContent('Running');
  };

  it.each([
    ['the end of the run', json({ data: RUN_DETAIL }), () => expect(screen.getByTestId('run-detail-header')).toHaveTextContent('Completed')],
    ['a refusal', json({}, false, 403), () => expect(screen.getByTestId('run-detail-forbidden')).toBeInTheDocument()],
  ])('shows %s also when the answer takes longer than the time between two updates', async (_what, answer, shown) => {
    await showRunning();
    const answers = slowReads();
    await tick();
    await tick();
    await tick();
    // One read at a time: an update waits for the one before it.
    expect(answers).toHaveLength(1);
    answers[0]!(answer);
    await settle();
    shown();
  });

  it('goes on with the next update once a slow one has answered', async () => {
    await showRunning();
    const answers = slowReads();
    await tick();
    await tick();
    answers[0]!(json({ data: { ...RUN_DETAIL, status: 'running', finishedAt: null } }));
    await settle();
    await tick();
    expect(answers).toHaveLength(2);
  });

  // Review finding P2-2 (#4187 critique): answers apply in the order of the requests, not of their arrival.
  it('the read after a Stop goes at once, and wins over an update that was under way', async () => {
    await showRunning();
    const answers = slowReads();
    await tick();
    expect(answers).toHaveLength(1);
    fireEvent.click(screen.getByTestId('run-detail-more'));
    fireEvent.click(screen.getByTestId('run-stop-button'));
    fireEvent.click(screen.getByTestId('run-stop-confirm'));
    await settle();
    expect(answers).toHaveLength(2);
    // The update that was overtaken answers first: the newer read is still under way.
    answers[0]!(json({ data: { ...RUN_DETAIL, status: 'running', finishedAt: null } }));
    await settle();
    await tick();
    expect(answers).toHaveLength(2);
    answers[1]!(json({ data: { ...RUN_DETAIL, status: 'cancelled' } }));
    await settle();
    expect(screen.getByTestId('run-detail-status')).toHaveTextContent('Cancelled');
  });

  it('reads a change of the state out once, and says nothing when the run is first shown', async () => {
    await showRunning();
    expect(document.querySelector('[data-status-change]')).toBeEmptyDOMElement();
    mockEndpoints({ detail: RUN_DETAIL });
    await tick();
    expect(document.querySelector('[data-status-change]')).toHaveTextContent(/^Completed$/);
    expect(document.querySelectorAll('[data-testid="run-detail-page"] [aria-live="polite"]')).toHaveLength(1);
  });
});

// Critique finding #1 — the run summary is the agent's own account of what it
// found. It leads the header (above the machine-derived metadata grid), reads
// at body weight, and renders a safe markdown subset instead of literal
// asterisks and un-listed "1." lines.
describe('RunDetailPage summary', () => {
  it('leads the header with the summary, above the machine-derived metadata grid', async () => {
    mockEndpoints();
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-summary')).toBeInTheDocument());
    expect(screen.getByText('What the agent found')).toBeInTheDocument();

    const summary = screen.getByTestId('run-detail-summary');
    const meta = screen.getByTestId('run-detail-meta');
    // The summary must come FIRST in document order — the metadata grid is
    // supporting detail, not the headline.
    // eslint-disable-next-line no-bitwise
    expect(summary.compareDocumentPosition(meta) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('renders markdown emphasis and ordered lists instead of literal asterisks', async () => {
    const summary = '**WKS-01** is degraded.\n\n1. **Failed backup** (high)\n2. Disk at 94%\n';
    mockEndpoints({ detail: { ...RUN_DETAIL, summary } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-summary')).toBeInTheDocument());
    const block = screen.getByTestId('run-detail-summary');
    expect(block.querySelector('strong')?.textContent).toBe('WKS-01');
    expect(block.querySelectorAll('ol > li')).toHaveLength(2);
    // The raw markup must be GONE, not merely styled around it.
    expect(block.textContent).not.toContain('**');
  });

  it('renders inline code without leaking backticks', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, summary: 'Restarted `Spooler` on WKS-01.' } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-summary')).toBeInTheDocument());
    const block = screen.getByTestId('run-detail-summary');
    expect(block.querySelector('code')?.textContent).toBe('Spooler');
    expect(block.textContent).not.toContain('`');
  });

  it('never turns raw HTML in a model-authored summary into markup', async () => {
    const summary = '<img src=x onerror="alert(1)"> <script>alert(2)</script> **bold**';
    mockEndpoints({ detail: { ...RUN_DETAIL, summary } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-summary')).toBeInTheDocument());
    const block = screen.getByTestId('run-detail-summary');
    expect(block.querySelector('img')).toBeNull();
    expect(block.querySelector('script')).toBeNull();
    // Review finding #7: `skipHtml` drops the raw tag source entirely rather
    // than converting it to literal escaped text — the earlier comment's
    // claim that it was already "dropped" was wrong for react-markdown 10
    // (which turns it into text without `skipHtml`), so this is now the
    // property that actually keeps the tag soup off the screen.
    expect(block.textContent).not.toContain('<img');
    expect(block.textContent).not.toContain('<script');
    // The safe subset still applied to the parts that were markdown.
    expect(block.querySelector('strong')?.textContent).toBe('bold');
  });

  // Review finding #7 — a fenced code block is common in a tool-output
  // summary; `pre` was missing from the allowlist, so `unwrapDisallowed`
  // dropped the wrapping element and left only the bare inline text.
  it('renders a fenced code block as a pre element', async () => {
    const summary = 'Ran:\n\n```\nGet-Service Spooler\n```';
    mockEndpoints({ detail: { ...RUN_DETAIL, summary } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-summary')).toBeInTheDocument());
    const block = screen.getByTestId('run-detail-summary');
    expect(block.querySelector('pre')).not.toBeNull();
    expect(block.querySelector('pre')?.textContent).toContain('Get-Service Spooler');
  });

  it('keeps only http(s) links and renders any other scheme as plain text', async () => {
    const summary = 'See [the runbook](https://example.com/runbook) or [this](javascript:alert(1)).';
    mockEndpoints({ detail: { ...RUN_DETAIL, summary } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-summary')).toBeInTheDocument());
    const block = screen.getByTestId('run-detail-summary');
    const links = Array.from(block.querySelectorAll('a'));
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute('href', 'https://example.com/runbook');
    // The rejected link keeps its label as text, so no content is lost.
    expect(block.textContent).toContain('this');
    expect(block.innerHTML).not.toContain('javascript:');
  });

  it('omits the whole summary block when the run wrote none', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, summary: null } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-header')).toBeInTheDocument());
    expect(screen.queryByTestId('run-detail-summary')).not.toBeInTheDocument();
  });
});

// Critique finding #1c — a `no_action` verdict on a run that DID produce
// findings/proposals must not claim "No action needed" as the headline.
describe('RunDetailPage verdict vs findings', () => {
  it('badges the count of findings to review instead of claiming no action', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, runVerdict: 'no_action' as const, sweep: SWEEP, findingsToReview: 7 } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-header')).toBeInTheDocument());
    const badge = screen.getByTestId('run-detail-findings-badge');
    // 6 sweep findings + 1 proposed trace entry — the denied trace entry is a
    // guardrail refusing a tool the model attempted, not a finding to review
    // (review finding #6).
    expect(badge).toHaveTextContent('7 findings to review');
    expect(badge.className).toContain('amber');
    // Review finding #7: `run-detail-verdict-badge` is a stable wrapper that
    // survives the override — it's present here too, wrapping the findings
    // badge, so a consumer that always looks for "the verdict badge" never
    // sees it disappear.
    expect(screen.getByTestId('run-detail-verdict-badge')).toContainElement(badge);
    // The verdict itself survives, demoted to secondary text.
    expect(screen.getByTestId('run-detail-verdict-secondary')).toHaveTextContent('No action needed');
  });

  // Review finding #6 — a guardrail DENIAL is the system working as
  // intended, not something left for a human to review; it must never bump
  // the findings count.
  it('does not count a denied trace entry as a finding to review', async () => {
    mockEndpoints({
      detail: {
        ...RUN_DETAIL,
        runVerdict: 'no_action' as const,
        sweep: null,
        trace: [{ kind: 'denied' as const, tool: 'files.delete', reason: 'protected path' }],
      },
    });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-header')).toBeInTheDocument());
    // A denial alone must not trip the findings-override — the plain verdict
    // badge stands.
    expect(screen.getByTestId('run-detail-verdict-badge')).toHaveTextContent('No action needed');
    expect(screen.queryByTestId('run-detail-findings-badge')).not.toBeInTheDocument();
  });

  it.each([null, 'no_action' as const])('#13285: a failed run (stored verdict %s) shows "No verdict", never "No action needed"', async (verdict) => {
    mockEndpoints({
      detail: { ...RUN_DETAIL, status: 'failed' as const, runVerdict: verdict, sweep: null, trace: [], findingsToReview: 0 },
    });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-header')).toBeInTheDocument());
    expect(screen.getByTestId('run-detail-verdict-badge')).toHaveTextContent('No verdict');
    expect(screen.queryByText('No action needed')).not.toBeInTheDocument();
  });

  it('keeps the plain verdict badge when a no-action run really found nothing', async () => {
    mockEndpoints({
      detail: { ...RUN_DETAIL, runVerdict: 'no_action' as const, sweep: null, trace: [] },
    });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-header')).toBeInTheDocument());
    expect(screen.getByTestId('run-detail-verdict-badge')).toHaveTextContent('No action needed');
    expect(screen.queryByTestId('run-detail-findings-badge')).not.toBeInTheDocument();
    expect(screen.queryByTestId('run-detail-verdict-secondary')).not.toBeInTheDocument();
  });

  it('leaves a non-no_action verdict alone even when findings exist', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, runVerdict: 'needs_attention' as const, sweep: SWEEP } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-header')).toBeInTheDocument());
    expect(screen.getByTestId('run-detail-verdict-badge')).toHaveTextContent('Needs attention');
    expect(screen.queryByTestId('run-detail-findings-badge')).not.toBeInTheDocument();
  });
});

// Critique finding #2 — no machine internals on a reading surface.
describe('RunDetailPage evidence rendering', () => {
  const withEvidence = (evidence: Record<string, string | number | boolean | null>) => ({
    ...RUN_DETAIL,
    sweep: { ...SWEEP, findings: [{ ...SWEEP.findings[0], evidence }] },
  });

  it('renders booleans as words rather than true/false', async () => {
    mockEndpoints({ detail: withEvidence({ knownExploited: true, autoRestartAttempted: false }) });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-finding-0-evidence')).toBeInTheDocument());
    const evidence = screen.getByTestId('ai-agent-run-sweep-finding-0-evidence');
    expect(evidence).toHaveTextContent('Yes');
    expect(evidence).toHaveTextContent('No');
    expect(evidence.textContent).not.toContain('true');
    expect(evidence.textContent).not.toContain('false');
  });

  it('formats ISO timestamps through the locale formatter instead of printing them raw', async () => {
    mockEndpoints({ detail: withEvidence({ checkedAt: '2026-08-20T10:00:00.000Z', pendingSince: '2026-08-25' }) });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-finding-0-evidence')).toBeInTheDocument());
    const evidence = screen.getByTestId('ai-agent-run-sweep-finding-0-evidence');
    expect(evidence.textContent).not.toContain('2026-08-20T10:00:00.000Z');
    expect(evidence.textContent).not.toContain('2026-08-25');
    expect(evidence.textContent).toContain('2026');
  });

  it('drops opaque uuid identifiers rather than showing them to an operator', async () => {
    const uuid = '3f2504e0-4f89-11d3-9a0c-0305e82c3301';
    mockEndpoints({
      detail: withEvidence({ deviceVulnerabilityId: uuid, deviceId: 'd1', cveCount: 3 }),
    });
    const { container } = render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-finding-0-evidence')).toBeInTheDocument());
    expect(container.innerHTML).not.toContain(uuid);
    // The device id is already the Device column's link target, so it is not
    // repeated as an evidence row either.
    const evidence = screen.getByTestId('ai-agent-run-sweep-finding-0-evidence');
    expect(evidence.textContent).not.toContain('deviceVulnerabilityId');
    expect(evidence).toHaveTextContent('CVE count');
  });

  it('sentence-cases an unmapped key instead of printing camelCase', async () => {
    mockEndpoints({ detail: withEvidence({ pendingSince: 'soon', watchType: 'service' }) });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-finding-0-evidence')).toBeInTheDocument());
    const evidence = screen.getByTestId('ai-agent-run-sweep-finding-0-evidence');
    expect(evidence).toHaveTextContent('Pending since');
    expect(evidence).toHaveTextContent('Watch type');
    expect(evidence.textContent).not.toContain('pendingSince');
    expect(evidence.textContent).not.toContain('watchType');
  });

  // Review finding — a critical-CVE row used to render "Cve id:" / "Cvss
  // score:" because only the plural/aggregate keys (`cveIds`, `cveCount`)
  // were curated, not the singular per-finding pair.
  it('curates labels for cveId and cvssScore instead of sentence-casing the acronyms away', async () => {
    mockEndpoints({ detail: withEvidence({ cveId: 'CVE-2026-12345', cvssScore: 9.8 }) });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-finding-0-evidence')).toBeInTheDocument());
    const evidence = screen.getByTestId('ai-agent-run-sweep-finding-0-evidence');
    const terms = Array.from(evidence.querySelectorAll('dt')).map((dt) => dt.textContent);
    expect(terms).toContain('CVE:');
    expect(terms).toContain('CVSS score:');
    expect(terms).not.toContain('Cve id:');
    expect(terms).not.toContain('Cvss score:');
  });

  // Review finding — `sentenceCaseKey`'s fallback (for evidence keys with no
  // curated label at all) must keep a known acronym word upper-cased rather
  // than folding it into ordinary sentence case.
  it('keeps known acronym words upper-cased in the sentence-case fallback for keys with no curated label', async () => {
    mockEndpoints({
      detail: withEvidence({ ipAddress: '10.0.0.5', macAddress: '00:11:22:33:44:55', smartStatus: 'failing', kev: true }),
    });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-finding-0-evidence')).toBeInTheDocument());
    const evidence = screen.getByTestId('ai-agent-run-sweep-finding-0-evidence');
    const terms = Array.from(evidence.querySelectorAll('dt')).map((dt) => dt.textContent);
    expect(terms).toContain('IP address:');
    expect(terms).toContain('MAC address:');
    expect(terms).toContain('SMART status:');
    expect(terms).toContain('KEV:');
  });

  it('links the finding device to its device page', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, sweep: SWEEP } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-finding-0-device')).toBeInTheDocument());
    const link = screen.getByTestId('ai-agent-run-sweep-finding-0-device').querySelector('a');
    expect(link).toHaveAttribute('href', '/devices/d1');
    expect(link).toHaveTextContent('WKS-01');
  });

  it('soft-navigates to the device from the finding row and the finding card', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, sweep: SWEEP } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-finding-0-device')).toBeInTheDocument());
    for (const testId of ['ai-agent-run-sweep-finding-0-device', 'ai-agent-run-sweep-finding-card-0-device']) {
      vi.mocked(navigateTo).mockClear();
      fireEvent.click(within(screen.getByTestId(testId)).getByRole('link', { name: 'WKS-01' }));
      expect(navigateTo).toHaveBeenCalledWith('/devices/d1');
    }
  });

  it('translates a linked-approval status instead of printing the raw enum token', async () => {
    mockEndpoints({
      detail: { ...RUN_DETAIL, intents: [{ ...RUN_DETAIL.intents[0], status: 'pending_approval' }] },
    });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-intents')).toBeInTheDocument());
    const list = screen.getByTestId('run-detail-intents');
    expect(list).toHaveTextContent('Awaiting approval');
    expect(list.textContent).not.toContain('pending_approval');
  });

  // #4461: this "view all" link used to be a bare `/approvals`.
  it('deep-links the intents-list "view all" link to the specific intent', async () => {
    mockEndpoints();
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-intents')).toBeInTheDocument());
    const list = screen.getByTestId('run-detail-intents');
    const link = list.querySelector('a');
    expect(link).toHaveAttribute('href', '/approvals#intent-intent-1');
  });
});

// Critique finding #3 — the one actionable finding must not be a dead end.
describe('RunDetailPage sweep proposal affordances', () => {
  it("links a not-allowlisted proposal to the agent's permissions", async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, sweep: SWEEP } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-finding-1-proposal')).toBeInTheDocument());
    const cell = screen.getByTestId('ai-agent-run-sweep-finding-1-proposal');
    expect(cell).toHaveTextContent('Tool not allowed for this agent');
    const link = screen.getByTestId('ai-agent-run-sweep-permissions-link-1');
    expect(link).toHaveAttribute('href', '/settings/ai-agents#agent=a1');
    // Warning tone, not muted: this is the one thing the operator can fix.
    expect(cell.className).toContain('amber');
  });

  it('leaves a non-permissions reason unlinked but still in warning tone', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, sweep: SWEEP } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-finding-3-proposal')).toBeInTheDocument());
    const cell = screen.getByTestId('ai-agent-run-sweep-finding-3-proposal');
    expect(cell).toHaveTextContent('Action limit reached for this run');
    expect(screen.queryByTestId('ai-agent-run-sweep-permissions-link-3')).not.toBeInTheDocument();
    expect(cell.className).toContain('amber');
  });
});

// Critique finding #4 — duration belongs in the status row, and a sub-second
// tool call must not read as "0s".
describe('RunDetailPage duration', () => {
  it('shows the run duration in the status row', async () => {
    mockEndpoints();
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-header')).toBeInTheDocument());
    expect(screen.getByTestId('run-detail-header-duration')).toHaveTextContent('4m 55s');
  });

  it('renders a sub-second tool call in milliseconds rather than 0s', async () => {
    mockEndpoints();
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-trace-entry-3')).toBeInTheDocument());
    // trace[3].durationMs is 250 — `Math.round(250/1000)` floored it to "0s".
    const entry = screen.getByTestId('run-detail-trace-entry-3');
    expect(entry).toHaveTextContent('250ms');
    expect(entry.textContent).not.toContain('0s');
  });

  // Review finding #7 — `formatDuration` fell through to `Math.round(NaN / 1000)`
  // and rendered the literal string "NaNs" for any non-numeric input; a run
  // with no `startedAt` (queued but never dequeued) hits this via the header,
  // and a ledger entry with a missing `durationMs` hits it directly.
  it('shows a dash rather than "NaNs" for a run with no startedAt', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, startedAt: null } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-header-duration')).toBeInTheDocument());
    const duration = screen.getByTestId('run-detail-header-duration');
    expect(duration).toHaveTextContent('—');
    expect(duration.textContent).not.toContain('NaN');
  });

  it('shows a dash rather than "NaNs" for a ledger entry with an undefined durationMs', async () => {
    mockEndpoints({
      detail: {
        ...RUN_DETAIL,
        ledger: [{ ...RUN_DETAIL.ledger[0], durationMs: undefined as unknown as number }],
      },
    });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-ledger')).toBeInTheDocument());
    const table = screen.getByTestId('run-detail-ledger');
    expect(table.textContent).not.toContain('NaN');
  });
});

// Critique finding #5 — an exposure readout of "0 of 0 devices" is noise.
describe('RunDetailPage exposure budget gating', () => {
  it('hides the card entirely for a run that targeted no device, and never fetches the budget for it', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, deviceId: null, deviceHostname: null, sweep: null } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-header')).toBeInTheDocument());
    expect(screen.queryByTestId('run-detail-budget-card')).not.toBeInTheDocument();
    // Review finding: the card being hidden must mean the request never
    // fired, not just that the response was discarded after a 404.
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).startsWith('/ai/agents/exposure-budget')),
    ).toBe(false);
  });

  it('still shows the card for a device-less sweep run that touched devices', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, deviceId: null, deviceHostname: null, sweep: SWEEP } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-budget-card')).toBeInTheDocument());
  });

  const NO_POLICY = "No active agent policy for this run's organization.";

  it('says that there is no active policy only when the server says so', async () => {
    mockEndpoints({ budgetStatus: 404 });
    render(<RunDetailPage runId="run-1" />);
    expect(await screen.findByText(NO_POLICY)).toBeInTheDocument();
    expect(screen.queryByTestId('run-detail-budget-error')).toBeNull();
  });

  it('says that the budget could not be loaded when the read fails, and reads it again', async () => {
    mockEndpoints({ budgetStatus: 500 });
    render(<RunDetailPage runId="run-1" />);
    expect(await screen.findByTestId('run-detail-budget-error')).toHaveTextContent('The budget could not be loaded.');
    expect(screen.queryByText(NO_POLICY)).toBeNull();

    mockEndpoints();
    fireEvent.click(screen.getByTestId('run-detail-budget-error-retry'));
    expect(await screen.findByText('3 of 10 devices')).toBeInTheDocument();
    expect(screen.queryByTestId('run-detail-budget-error')).toBeNull();
  });

  it('says that access is missing on a refusal, without a Retry', async () => {
    mockEndpoints({ budgetStatus: 403 });
    render(<RunDetailPage runId="run-1" />);
    expect(await screen.findByTestId('run-detail-budget-error')).toHaveTextContent('Access denied');
    expect(screen.queryByText(NO_POLICY)).toBeNull();
    expect(screen.queryByTestId('run-detail-budget-error-retry')).toBeNull();
  });

  it('hides the card when the readout itself is 0 of 0', async () => {
    mockEndpoints({ budget: { ...BUDGET, distinctDevices: 0, allowance: 0 } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-header')).toBeInTheDocument());
    await waitFor(() => expect(screen.queryByTestId('run-detail-budget-loading')).not.toBeInTheDocument());
    expect(screen.queryByTestId('run-detail-budget-card')).not.toBeInTheDocument();
  });
});

// Critique finding #6 — the findings table needs an accessible caption, and
// the two trace-shaped sections must say how they differ.
describe('RunDetailPage accessibility', () => {
  it('gives the sweep findings table a visually-hidden caption', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, sweep: SWEEP } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-findings')).toBeInTheDocument());
    const caption = screen.getByTestId('ai-agent-run-sweep-findings').querySelector('caption');
    expect(caption).not.toBeNull();
    expect(caption?.className).toContain('sr-only');
    expect(caption?.textContent?.trim().length).toBeGreaterThan(0);
  });

  it('explains how the execution trace and the tool-execution ledger differ', async () => {
    mockEndpoints();
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-trace')).toBeInTheDocument());
    const traceDescription = screen.getByTestId('run-detail-trace-description');
    const ledgerDescription = screen.getByTestId('run-detail-ledger-description');
    expect(traceDescription.textContent?.trim().length).toBeGreaterThan(0);
    expect(ledgerDescription.textContent?.trim().length).toBeGreaterThan(0);
    // Two sections that render the same single row must not carry the same
    // explanation, or the reader learns nothing about the difference.
    expect(traceDescription.textContent).not.toBe(ledgerDescription.textContent);
  });
});

// Critique finding #7 — at 390px the six-column findings table degraded into
// two visible columns and ~250px-tall empty rows. Stacked cards below `md`.
describe('RunDetailPage findings at narrow widths', () => {
  it('renders one stacked card per finding below md, and keeps the table from md up', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, sweep: SWEEP } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-finding-cards')).toBeInTheDocument());
    const cards = screen.getByTestId('ai-agent-run-sweep-finding-cards');
    expect(cards.className).toContain('md:hidden');
    for (let index = 0; index < 6; index += 1) {
      expect(screen.getByTestId(`ai-agent-run-sweep-finding-card-${index}`)).toBeInTheDocument();
    }
    expect(screen.queryByTestId('ai-agent-run-sweep-finding-card-6')).not.toBeInTheDocument();

    const tableWrapper = screen.getByTestId('ai-agent-run-sweep-findings-table-wrapper');
    expect(tableWrapper.className).toContain('hidden');
    expect(tableWrapper.className).toContain('md:block');
  });

  it('carries the full finding on a card — severity, device, title, detail, evidence and proposal', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, sweep: SWEEP } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-finding-card-0')).toBeInTheDocument());
    const card = screen.getByTestId('ai-agent-run-sweep-finding-card-0');
    expect(card).toHaveTextContent('Critical');
    expect(card).toHaveTextContent('WKS-01');
    expect(card).toHaveTextContent('Print Spooler is stopped');
    expect(card).toHaveTextContent('The watched Spooler service has been stopped since 09:12.');
    expect(screen.getByTestId('ai-agent-run-sweep-finding-card-0-evidence')).toBeInTheDocument();
    expect(screen.getByTestId('ai-agent-run-sweep-card-proposal-link-0')).toHaveAttribute('href', '/approvals#intent-intent-9');
  });

  // Review finding — the card's proposal line rendered as a bare, unlabelled
  // fact (just "Approval requested" or a reason, with no name for what kind
  // of fact it was); a null proposal rendered as a bare, unexplained "—".
  it('labels the proposal line, and omits it entirely when the finding has no proposal', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, sweep: SWEEP } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-finding-card-0')).toBeInTheDocument());
    const labelledCard = screen.getByTestId('ai-agent-run-sweep-finding-card-0');
    expect(screen.getByTestId('ai-agent-run-sweep-finding-card-0-proposal')).toHaveTextContent('Proposal:');
    expect(labelledCard).toHaveTextContent('Proposal:');

    // Finding index 2 (disk_pressure) carries `proposal: null` in the SWEEP
    // fixture above.
    expect(screen.queryByTestId('ai-agent-run-sweep-finding-card-2-proposal')).not.toBeInTheDocument();
  });
});

// Impeccable UI pass (fix/4187-ai-agents-ui-critique-3) — finding #1: the
// header card ran ~660px of dead space beside a max-w-prose summary at `lg`
// (~1120px card, prose capped ~660px). Two-column the header body at `lg`:
// summary left, metadata dl right. Below `lg` the two stack as before.
describe('RunDetailPage hero layout at lg', () => {
  it('two-columns the header body at lg when a summary is present', async () => {
    mockEndpoints();
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-header-body')).toBeInTheDocument());
    const body = screen.getByTestId('run-detail-header-body');
    expect(body.className).toContain('lg:flex');
    expect(body).toContainElement(screen.getByTestId('run-detail-summary'));
    expect(body).toContainElement(screen.getByTestId('run-detail-meta'));
    // The metadata grid gets a bounded width at lg so it reads as a distinct
    // second column rather than stretching across the newly-freed space.
    expect(screen.getByTestId('run-detail-meta').closest('.lg\\:w-72')).not.toBeNull();
  });

  it('does not force the two-column body when there is no summary to sit beside', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, summary: null } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-meta')).toBeInTheDocument());
    expect(screen.getByTestId('run-detail-meta').closest('.lg\\:w-72')).toBeNull();
  });

  it('caps the sweep summary at a readable measure', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, sweep: SWEEP } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-summary')).toBeInTheDocument());
    expect(screen.getByTestId('ai-agent-run-sweep-summary').className).toContain('max-w-prose');
  });

  it('renders the checked kinds as wrapped chips instead of one long comma sentence', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, sweep: SWEEP } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-kinds')).toBeInTheDocument());
    const container = screen.getByTestId('ai-agent-run-sweep-kinds');
    expect(container.className).toContain('flex-wrap');
    // One chip element per kind rather than a single ~220ch run of text.
    const chips = container.querySelectorAll('span');
    expect(chips.length).toBeGreaterThanOrEqual(SWEEP.kinds.length);
    expect(container).toHaveTextContent('Service down');
    expect(container).toHaveTextContent('Failed backups');
    expect(container.textContent).not.toContain('service_down');
  });
});

// Finding #2 — "Execution trace" and "Tool executions" can render the same
// single row under two different status vocabularies. When every ledger row
// matches an `executed` trace entry 1:1 in order, the ledger collapses under
// the trace instead of repeating it.
describe('RunDetailPage ledger/trace duplication collapse', () => {
  it('collapses the ledger under the trace when every ledger row matches an executed trace entry in order', async () => {
    const trace = [
      { kind: 'executed' as const, tool: 'diagnostics.processes', result: 'ok' as const, durationMs: 500 },
      {
        kind: 'executed' as const,
        tool: 'manage_services',
        action: 'restart',
        result: 'ok' as const,
        durationMs: 250,
      },
    ];
    const ledger = [
      {
        toolName: 'diagnostics.processes',
        status: 'completed' as const,
        durationMs: 500,
        createdAt: '2026-08-20T10:00:10.000Z',
        completedAt: '2026-08-20T10:00:10.500Z',
        errorMessage: null,
      },
      {
        toolName: 'manage_services',
        status: 'completed' as const,
        durationMs: 250,
        createdAt: '2026-08-20T10:00:11.000Z',
        completedAt: '2026-08-20T10:00:11.250Z',
        errorMessage: null,
      },
    ];
    mockEndpoints({ detail: { ...RUN_DETAIL, trace, ledger } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-ledger-details')).toBeInTheDocument());
    const details = screen.getByTestId('run-detail-ledger-details');
    expect(details.tagName).toBe('DETAILS');
    expect(details).toHaveTextContent('Tool executions (2)');
    expect(details).toHaveTextContent('same as the trace above');
    // The data itself is still there, just collapsed under a <details>.
    expect(screen.getByTestId('run-detail-ledger')).toBeInTheDocument();
  });

  it('renders the ledger as its own section when it does not match the trace 1:1', async () => {
    mockEndpoints();
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-ledger')).toBeInTheDocument());
    expect(screen.queryByTestId('run-detail-ledger-details')).not.toBeInTheDocument();
    expect(screen.getByTestId('run-detail-ledger-description')).toBeInTheDocument();
  });
});

// Finding #3 — the ledger's error cell was unconditionally destructive-toned,
// so a healthy row's em dash read as an error too.
describe('RunDetailPage ledger error cell tone', () => {
  it('only applies destructive tone to a row that actually carries an error', async () => {
    mockEndpoints({
      detail: {
        ...RUN_DETAIL,
        ledger: [
          {
            toolName: 'a',
            status: 'completed' as const,
            durationMs: 100,
            createdAt: '2026-08-20T10:00:10.000Z',
            completedAt: null,
            errorMessage: null,
          },
          {
            toolName: 'b',
            status: 'failed' as const,
            durationMs: 100,
            createdAt: '2026-08-20T10:00:11.000Z',
            completedAt: null,
            errorMessage: 'boom',
          },
        ],
      },
    });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-ledger')).toBeInTheDocument());
    const rows = screen.getByTestId('run-detail-ledger').querySelectorAll('tbody tr');
    const okCell = rows[0].querySelectorAll('td')[4];
    const errorCell = rows[1].querySelectorAll('td')[4];
    expect(okCell.className).not.toContain('text-destructive');
    expect(okCell).toHaveTextContent('—');
    expect(errorCell.className).toContain('text-destructive');
    expect(errorCell).toHaveTextContent('boom');
  });
});

// Finding #4 — a literal string "null"/"undefined"/empty in an evidence value
// (not a real JS null) leaked as visible text ("Error count: null"). And the
// Device column showed an em dash even when the evidence carried a name.
describe('RunDetailPage evidence absent-string leak and device fallback', () => {
  const withEvidence = (evidence: Record<string, string | number | boolean | null>) => ({
    ...RUN_DETAIL,
    sweep: { ...SWEEP, findings: [{ ...SWEEP.findings[0], evidence }] },
  });

  it('omits a row whose value is the literal string "null", "undefined", or empty', async () => {
    mockEndpoints({ detail: withEvidence({ errorCount: 'null', note: 'undefined', blank: '', cveCount: 3 }) });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-finding-0-evidence')).toBeInTheDocument());
    const evidence = screen.getByTestId('ai-agent-run-sweep-finding-0-evidence');
    expect(evidence.textContent).not.toContain('null');
    expect(evidence.textContent).not.toContain('undefined');
    expect(evidence.querySelectorAll('dt')).toHaveLength(1);
    expect(evidence).toHaveTextContent('CVE count');
  });

  it('names the finding\'s device by its display name, else the hostname (#14589)', async () => {
    mockEndpoints({
      detail: {
        ...RUN_DETAIL,
        sweep: {
          ...SWEEP,
          findings: [
            { ...SWEEP.findings[0], deviceId: 'd1', deviceHostname: 'WKS-01', deviceDisplayName: 'Front desk' },
            { ...SWEEP.findings[1], deviceId: 'd2', deviceHostname: 'WKS-02', deviceDisplayName: null },
          ],
        },
      },
    });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-finding-0-device')).toBeInTheDocument());
    const first = screen.getByTestId('ai-agent-run-sweep-finding-0-device');
    expect(first).toHaveTextContent('Front desk');
    expect(first.querySelector('a')).toHaveTextContent('Front desk');
    expect(first.querySelector('a')).toHaveAttribute('href', '/devices/d1');
    expect(within(first).getByText('WKS-01')).toHaveAttribute('title', 'WKS-01');
    expect(screen.getByTestId('ai-agent-run-sweep-finding-1-device')).toHaveTextContent('WKS-02');
  });

  it('falls back to the evidence deviceName when deviceHostname is null', async () => {
    mockEndpoints({
      detail: {
        ...RUN_DETAIL,
        sweep: {
          ...SWEEP,
          findings: [
            { ...SWEEP.findings[0], deviceHostname: null, deviceId: 'd9', evidence: { deviceName: 'WKS-99' } },
          ],
        },
      },
    });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-finding-0-device')).toBeInTheDocument());
    const cell = screen.getByTestId('ai-agent-run-sweep-finding-0-device');
    expect(cell).toHaveTextContent('WKS-99');
    expect(cell.querySelector('a')).toHaveAttribute('href', '/devices/d9');
  });

  it('falls back to the evidence hostname when neither deviceHostname nor deviceName is present', async () => {
    mockEndpoints({
      detail: {
        ...RUN_DETAIL,
        sweep: {
          ...SWEEP,
          findings: [
            { ...SWEEP.findings[0], deviceHostname: null, deviceId: null, evidence: { hostname: 'SRV-05' } },
          ],
        },
      },
    });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-finding-0-device')).toBeInTheDocument());
    expect(screen.getByTestId('ai-agent-run-sweep-finding-0-device')).toHaveTextContent('SRV-05');
    expect(screen.getByTestId('ai-agent-run-sweep-finding-0-device').querySelector('a')).toBeNull();
  });
});

// Finding #5 [P1 share] — the ledger had no mobile layout at all, unlike the
// sweep findings table which already splits into cards below `md`.
describe('RunDetailPage ledger at narrow widths', () => {
  it('renders one stacked card per ledger entry below md and keeps the table from md up', async () => {
    mockEndpoints();
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-ledger-cards')).toBeInTheDocument());
    const cards = screen.getByTestId('run-detail-ledger-cards');
    expect(cards.className).toContain('md:hidden');
    expect(screen.getByTestId('run-detail-ledger-card-0')).toBeInTheDocument();

    const tableWrapper = screen.getByTestId('run-detail-ledger-table-wrapper');
    expect(tableWrapper.className).toContain('hidden');
    expect(tableWrapper.className).toContain('md:block');
  });

  it('carries the tool name, status, duration and error on a ledger card', async () => {
    mockEndpoints({
      detail: {
        ...RUN_DETAIL,
        ledger: [
          {
            toolName: 'diagnostics.processes',
            status: 'failed' as const,
            durationMs: 500,
            createdAt: '2026-08-20T10:00:10.000Z',
            completedAt: null,
            errorMessage: 'timed out',
          },
        ],
      },
    });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-ledger-card-0')).toBeInTheDocument());
    const card = screen.getByTestId('run-detail-ledger-card-0');
    expect(card).toHaveTextContent('diagnostics.processes');
    expect(card).toHaveTextContent('Failed');
    expect(card).toHaveTextContent('500ms');
    expect(card).toHaveTextContent('timed out');
  });
});

// Finding #6 (craft-floor "nested cards are always wrong") — an EmptyState's
// own dashed-border card was nested inside the section's already-bordered
// card. The trace/ledger/intents in-card empties render as plain text now.
describe('RunDetailPage in-card empty states are plain, not nested cards', () => {
  it('renders the trace/ledger/intents empties without a nested dashed border', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, trace: [], ledger: [], intents: [] } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-trace-empty')).toBeInTheDocument());
    for (const testId of ['run-detail-trace-empty', 'run-detail-ledger-empty', 'run-detail-intents-empty']) {
      const el = screen.getByTestId(testId);
      expect(el.className).not.toContain('border-dashed');
    }
    expect(screen.getByText('No linked approvals.')).toBeInTheDocument();
  });
});

// Finding #7 — the h1 was the bare agent name and document.title was a
// static "Run Detail" no matter which run was open.
describe('RunDetailPage document title and heading', () => {
  it('sets document.title once the run loads, and names the h1 "<agent> run"', async () => {
    mockEndpoints();
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-header')).toBeInTheDocument());
    const h1 = screen.getByRole('heading', { level: 1 });
    expect(h1).toHaveTextContent('Triage run');
    expect(document.title).toContain('Triage run');
    expect(document.title).toContain('2026');
  });

  it('shows the started time as visible secondary text next to the h1', async () => {
    mockEndpoints();
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-header-started')).toBeInTheDocument());
    expect(screen.getByTestId('run-detail-header-started').textContent?.trim().length).toBeGreaterThan(0);
    expect(screen.getByTestId('run-detail-header-started').textContent).not.toContain('—');
  });

  it('shows a dash for the header started text when the run has not started', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, startedAt: null } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-header-started')).toBeInTheDocument());
    expect(screen.getByTestId('run-detail-header-started')).toHaveTextContent('—');
  });
});

// Finding #8 — the verdict badge and the findings-override badge sat on
// adjacent lines with no connective, reading as two unrelated facts.
describe('RunDetailPage machine verdict prefix', () => {
  it('prefixes the demoted verdict with "Machine verdict:" once the findings override fires', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, runVerdict: 'no_action' as const, sweep: SWEEP, findingsToReview: 7 } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-verdict-secondary')).toBeInTheDocument());
    expect(screen.getByTestId('run-detail-verdict-secondary')).toHaveTextContent('Machine verdict:');
    expect(screen.getByTestId('run-detail-verdict-secondary')).toHaveTextContent('No action needed');
  });
});

// `findingsToReview` is server-computed by the same helper the runs list
// uses, and the override rule mirrors the list's `findingsOverrideActive`:
// any verdict that is not already attention-toned understates a run that
// left findings behind.
describe('RunDetailPage findingsToReview from the server', () => {
  it('renders the DTO findingsToReview count rather than recomputing it client-side', async () => {
    mockEndpoints({
      detail: {
        ...RUN_DETAIL,
        runVerdict: 'no_action' as const,
        sweep: SWEEP,
        findingsToReview: 42,
      },
    });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-findings-badge')).toBeInTheDocument());
    expect(screen.getByTestId('run-detail-findings-badge')).toHaveTextContent('42 findings to review');
  });

  it('also overrides a remediated verdict that left findings behind, matching the runs list', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, runVerdict: 'remediated' as const, sweep: SWEEP, findingsToReview: 2 } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-findings-badge')).toBeInTheDocument());
    expect(screen.getByTestId('run-detail-findings-badge')).toHaveTextContent('2 findings to review');
    expect(screen.getByTestId('run-detail-verdict-secondary')).toHaveTextContent('Machine verdict:');
  });

  it('leaves an attention-toned verdict alone even with findings', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, runVerdict: 'needs_attention' as const, sweep: SWEEP, findingsToReview: 2 } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-header')).toBeInTheDocument());
    expect(screen.queryByTestId('run-detail-findings-badge')).toBeNull();
  });
});

describe('RunDetailPage live progress', () => {
  it('renders the live progress step list in ordinal order', async () => {
    mockEndpoints({
      detail: {
        ...RUN_DETAIL,
        status: 'running' as const,
        progress: [
          { step: 'admitted', label: 'Run admitted', ordinal: 1, at: '2026-09-13T10:00:00.000Z' },
          { step: 'export', label: 'Exported 1 200 event_logs rows', ordinal: 2, at: '2026-09-13T10:00:06.000Z' },
        ],
      },
    });
    render(<RunDetailPage runId="run-1" />);

    const list = await screen.findByTestId('run-detail-progress');
    expect(list).toBeInTheDocument();
    expect(screen.getByTestId('run-detail-progress-1')).toHaveTextContent('Run admitted');
    expect(screen.getByTestId('run-detail-progress-2')).toHaveTextContent('Exported 1 200 event_logs rows');
  });

  it('omits the progress section entirely when there are no beats', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, status: 'completed' as const, progress: [] } });
    render(<RunDetailPage runId="run-1" />);

    await screen.findByTestId('run-detail-ledger-table-wrapper');
    expect(screen.queryByTestId('run-detail-progress')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// AI patch agent W01 (#5747), Task 12 — the patch-plan section. W01 mints no
// intents, so every item is a PROPOSAL; an item the persister refused is still
// shown, with the reason, rather than quietly dropped.
// ---------------------------------------------------------------------------
describe('RunDetailPage — patch plan', () => {
  const PATCH = {
    scheduleId: 'sched-2',
    occurrenceKey: '2026-09-15T02:00',
    summary: 'Two servers are behind on critical updates.',
    posture: { compliancePct: 82, devicesAtRisk: 2, oldestOutstandingDays: 41 },
    items: [
      {
        index: 0,
        class: 'install' as const,
        severity: 'critical' as const,
        deviceId: 'd1',
        deviceHostname: 'WKS-01',
        patchCount: 3,
        title: 'Install three critical updates',
        detail: 'KB5000001, KB5000002 and KB5000003 have been outstanding for 41 days.',
        disposition: 'recorded' as const,
        reason: null,
        intentId: null,
        droppedPatchIds: [],
      },
      {
        index: 1,
        class: 'reboot_plan' as const,
        severity: 'high' as const,
        deviceId: 'd2',
        deviceHostname: null,
        patchCount: 0,
        title: 'Schedule a reboot',
        detail: 'A reboot is pending from last month.',
        disposition: 'refused' as const,
        reason: 'device_not_in_evidence' as const,
        intentId: null,
        droppedPatchIds: [],
      },
    ],
    recordedCount: 1,
    refusedCount: 1,
    intentCreatedCount: 0,
    suppressedCount: 0,
    evidenceTruncated: true,
  };

  const PATCH_RUN = { ...RUN_DETAIL, agentKind: 'patch' as const, sweep: null, patch: PATCH };

  it('renders every plan item with its class, severity, device and detail', async () => {
    mockEndpoints({ detail: PATCH_RUN });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-patch')).toBeInTheDocument());
    expect(screen.getByTestId('ai-agent-run-patch-summary')).toHaveTextContent('Two servers are behind');

    const first = screen.getByTestId('ai-agent-run-patch-item-0');
    expect(within(first).getByRole('link', { name: PATCH.items[0].deviceHostname! })).toHaveAttribute('href', `/devices/${PATCH.items[0].deviceId}`);
    expect(first).toHaveTextContent('Install three critical updates');
    expect(first).toHaveTextContent('WKS-01');
    expect(first).toHaveTextContent('KB5000001');
  });

  it('shows the refusal reason for a refused item instead of dropping it', async () => {
    mockEndpoints({ detail: PATCH_RUN });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-patch')).toBeInTheDocument());
    const refused = screen.getByTestId('ai-agent-run-patch-item-1');
    // The token itself must never reach the operator.
    expect(refused).not.toHaveTextContent('device_not_in_evidence');
    expect(screen.getByTestId('ai-agent-run-patch-item-1-reason')).toBeInTheDocument();
  });

  it('flags truncated evidence', async () => {
    mockEndpoints({ detail: PATCH_RUN });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-patch')).toBeInTheDocument());
    expect(screen.getByTestId('ai-agent-run-patch-truncated')).toBeInTheDocument();
  });

  it('renders an empty-plan sentence rather than an empty list', async () => {
    mockEndpoints({ detail: { ...PATCH_RUN, patch: { ...PATCH, items: [], recordedCount: 0, refusedCount: 0 } } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-patch')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-agent-run-patch-item-0')).toBeNull();
    expect(screen.getByTestId('ai-agent-run-patch-empty')).toBeInTheDocument();
  });

  it('omits the whole section for a run that produced no plan', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, patch: null } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-header')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-agent-run-patch')).toBeNull();
  });

  // Review finding (silent-failure hunter, PR #5792): when the finalizer's
  // membership read throws, the run still finishes `completed` carrying
  // `errorCode: 'patch_plan_persist_failed'` and a plan whose items have NO
  // disposition. Rendering those identically to a recorded item told the
  // technician the plan was confirmed when nothing had been re-validated.
  const UNCONFIRMED = {
    ...PATCH,
    items: PATCH.items.map((item) => ({ ...item, disposition: null, reason: null })),
    recordedCount: 0,
    refusedCount: 0,
  };

  it('warns that the plan was never confirmed when persistence failed', async () => {
    mockEndpoints({ detail: { ...PATCH_RUN, errorCode: 'patch_plan_persist_failed', patch: UNCONFIRMED } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-patch')).toBeInTheDocument());
    expect(screen.getByTestId('ai-agent-run-patch-unconfirmed')).toBeInTheDocument();
  });

  it('marks an item with no disposition as unconfirmed, never as recorded', async () => {
    mockEndpoints({ detail: { ...PATCH_RUN, errorCode: 'patch_plan_persist_failed', patch: UNCONFIRMED } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-patch')).toBeInTheDocument());
    expect(screen.getByTestId('ai-agent-run-patch-item-0-unconfirmed')).toBeInTheDocument();
    // A confirmed plan must NOT grow the warning — otherwise the banner is
    // decoration rather than a signal.
    expect(screen.queryByTestId('ai-agent-run-patch-item-0-reason')).toBeNull();
  });

  it('shows no unconfirmed warning for a normally persisted plan', async () => {
    mockEndpoints({ detail: PATCH_RUN });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-patch')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-agent-run-patch-unconfirmed')).toBeNull();
    expect(screen.queryByTestId('ai-agent-run-patch-item-0-unconfirmed')).toBeNull();
  });

  // ---------------------------------------------------------------------------
  // AI patch agent W02 (#5748), Task 5 — install items can now mint a pending
  // approval card, be suppressed against an existing/recent one, hit the run's
  // action cap, or error while minting. Each disposition must render as ITSELF,
  // never silently collapse into the W01 refused/recorded states.
  // ---------------------------------------------------------------------------
  const MINTED = {
    ...PATCH,
    items: [
      {
        ...PATCH.items[0],
        disposition: 'intent_created' as const,
        intentId: 'intent-abc123',
      },
      PATCH.items[1],
    ],
    intentCreatedCount: 1,
    suppressedCount: 0,
  };

  it("links a minted install item to its approval card", async () => {
    mockEndpoints({ detail: { ...PATCH_RUN, patch: MINTED } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-patch')).toBeInTheDocument());
    const link = screen.getByTestId('ai-agent-run-patch-item-0-intent');
    expect(link).toBeInTheDocument();
    expect(link.getAttribute('href')).toContain('intent-abc123');
  });

  it.each([
    ['rejected', 'Denied'],
    ['approved', 'Approved'],
    ['expired', 'Expired'],
    ['failed', 'Failed'],
    ['drifted', 'drifted'],
    ['cancelled', 'Cancelled'],
    ['executing', 'Executing'],
    ['completed', 'Completed'],
  ])('shows the linked intent live status %s without an inbox link', async (status, label) => {
    mockEndpoints({ detail: {
      ...PATCH_RUN,
      patch: MINTED,
      intents: [
        { ...RUN_DETAIL.intents[0], status: 'pending_approval' },
        { ...RUN_DETAIL.intents[0], id: 'intent-abc123', status },
      ],
    } });
    render(<RunDetailPage runId="run-1" />);

    const intent = await screen.findByTestId('ai-agent-run-patch-item-0-intent');
    expect(intent).toHaveTextContent(label);
    expect(intent.tagName).not.toBe('A');
    expect(intent).not.toHaveAttribute('href');
    expect(intent).not.toHaveTextContent('open card');
    expect(screen.getByTestId('run-detail-intents')).toHaveTextContent(label);
  });

  it('keeps the open-card link for a pending linked intent', async () => {
    mockEndpoints({ detail: {
      ...PATCH_RUN,
      patch: MINTED,
      intents: [{ ...RUN_DETAIL.intents[0], id: 'intent-abc123', status: 'pending_approval' }],
    } });
    render(<RunDetailPage runId="run-1" />);

    const intent = await screen.findByTestId('ai-agent-run-patch-item-0-intent');
    expect(intent).toHaveTextContent('Awaiting approval — open card');
    expect(intent).toHaveAttribute('href', '/approvals#intent-intent-abc123');
  });

  it('renders the dropped patches and their ineligibility reasons, not the raw patch id', async () => {
    const DROPPED = {
      ...PATCH,
      items: [
        {
          ...PATCH.items[0],
          disposition: 'intent_created' as const,
          intentId: 'intent-abc123',
          droppedPatchIds: [
            { patchId: 'patch-kb5000002', reason: 'superseded' as const },
            { patchId: 'patch-kb5000003', reason: 'held_by_deferral' as const },
          ],
        },
        PATCH.items[1],
      ],
      intentCreatedCount: 1,
      suppressedCount: 0,
    };
    mockEndpoints({ detail: { ...PATCH_RUN, patch: DROPPED } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-patch')).toBeInTheDocument());
    const dropped = screen.getByTestId('ai-agent-run-patch-item-0-dropped');
    expect(dropped).toBeInTheDocument();
    expect(dropped).toHaveTextContent('2 updates were left out of the card');
    expect(dropped).toHaveTextContent('Superseded by a newer update');
    expect(dropped).toHaveTextContent('Held by the deferral window');
    expect(dropped).not.toHaveTextContent('patch-kb5000002');
    expect(dropped).not.toHaveTextContent('patch-kb5000003');
  });

  it('flags an intent_created item whose card id is missing instead of rendering it as a plain success', async () => {
    const DESYNC = {
      ...PATCH,
      items: [{ ...PATCH.items[0], disposition: 'intent_created' as const, intentId: null }, PATCH.items[1]],
      intentCreatedCount: 1,
      suppressedCount: 0,
    };
    mockEndpoints({ detail: { ...PATCH_RUN, patch: DESYNC } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-patch')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-agent-run-patch-item-0-intent')).toBeNull();
    expect(screen.getByTestId('ai-agent-run-patch-item-0-unconfirmed')).toBeInTheDocument();
  });

  it('renders a suppressed item with its suppression reason, not as a silent gap', async () => {
    const SUPPRESSED = {
      ...PATCH,
      items: [
        {
          ...PATCH.items[0],
          disposition: 'suppressed' as const,
          reason: 'live_intent_exists' as const,
        },
        PATCH.items[1],
      ],
      intentCreatedCount: 0,
      suppressedCount: 1,
    };
    mockEndpoints({ detail: { ...PATCH_RUN, patch: SUPPRESSED } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-patch')).toBeInTheDocument());
    const suppressed = screen.getByTestId('ai-agent-run-patch-item-0-suppressed');
    expect(suppressed).toBeInTheDocument();
    expect(suppressed).toHaveTextContent('Already proposed: An approval card for this update is already open');
    expect(suppressed).not.toHaveTextContent('live_intent_exists');
  });

  it('renders an advisory item with no approve control at all', async () => {
    const ADVISORY = {
      ...PATCH,
      items: [
        {
          index: 0,
          class: 'approval_advisory' as const,
          severity: 'medium' as const,
          deviceId: null,
          deviceHostname: null,
          patchCount: 0,
          title: 'Manual approval needed',
          detail: 'A ring requires manual sign-off for this update.',
          disposition: 'recorded' as const,
          reason: null,
          intentId: null,
          droppedPatchIds: [],
        },
      ],
    };
    mockEndpoints({ detail: { ...PATCH_RUN, patch: ADVISORY } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-patch')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-agent-run-patch-item-0-intent')).toBeNull();
  });

  it('shows the counts summary when items were minted or suppressed', async () => {
    const COUNTS = { ...MINTED, suppressedCount: 2 };
    mockEndpoints({ detail: { ...PATCH_RUN, patch: COUNTS } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-patch')).toBeInTheDocument());
    expect(screen.getByTestId('ai-agent-run-patch-counts')).toHaveTextContent('1 awaiting approval · 2 already proposed');
  });

  it('omits the counts summary when nothing was minted or suppressed', async () => {
    mockEndpoints({ detail: PATCH_RUN });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-patch')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-agent-run-patch-counts')).toBeNull();
  });

  // ---------------------------------------------------------------------------
  // AI patch agent W03 (#5749), Task 5 — chase items carry the evidence's
  // failure class and attempt count; escalation items are recorded, never
  // minted; every W03 refusal reason has real copy.
  // ---------------------------------------------------------------------------
  const CHASE = {
    ...PATCH,
    items: [
      {
        ...PATCH.items[0],
        class: 'chase' as const,
        title: 'Retry KB5000001 on WKS-01',
        disposition: 'intent_created' as const,
        intentId: 'intent-chase1',
        failureClass: 'transient' as const,
        attemptCount: 1,
      },
      {
        index: 1,
        class: 'escalation' as const,
        severity: 'high' as const,
        deviceId: 'd2',
        deviceHostname: 'SRV-02',
        patchCount: 1,
        title: 'KB5000002 keeps failing on SRV-02',
        detail: 'Two failed installs with a vendor not-applicable error; a technician must look.',
        disposition: 'recorded' as const,
        reason: null,
        intentId: null,
        droppedPatchIds: [],
        failureClass: 'permanent' as const,
        attemptCount: 2,
      },
    ],
    recordedCount: 1,
    refusedCount: 0,
    intentCreatedCount: 1,
    suppressedCount: 0,
    escalationCount: 1,
  };

  it('renders the failure class and attempt count on a chase item', async () => {
    mockEndpoints({ detail: { ...PATCH_RUN, patch: CHASE } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-patch')).toBeInTheDocument());
    expect(screen.getByTestId('ai-agent-run-patch-item-0-class')).toHaveTextContent('Transient');
    expect(screen.getByTestId('ai-agent-run-patch-item-0-attempts')).toHaveTextContent('1 failed attempt');
    expect(screen.getByTestId('ai-agent-run-patch-item-0')).not.toHaveTextContent('transient');
    expect(screen.getByTestId('ai-agent-run-patch-item-0-intent')).toBeInTheDocument();
  });

  it('renders an escalation item with its class and attempts and no approve control', async () => {
    mockEndpoints({ detail: { ...PATCH_RUN, patch: CHASE } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-patch')).toBeInTheDocument());
    const item = screen.getByTestId('ai-agent-run-patch-item-1');
    expect(within(item).getByTestId('ai-agent-run-patch-item-1-class')).toHaveTextContent('Permanent');
    expect(within(item).getByTestId('ai-agent-run-patch-item-1-attempts')).toHaveTextContent('2 failed attempts');
    expect(within(item).getByTestId('ai-agent-run-patch-item-1-escalation')).toBeInTheDocument();
    expect(screen.queryByTestId('ai-agent-run-patch-item-1-intent')).toBeNull();
    expect(item.querySelector('button')).toBeNull();
    expect(item).not.toHaveTextContent('permanent');
  });

  it('states the escalation count in the section rollup', async () => {
    mockEndpoints({ detail: { ...PATCH_RUN, patch: CHASE } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-patch')).toBeInTheDocument());
    expect(screen.getByTestId('ai-agent-run-patch-counts')).toHaveTextContent('1 escalation');
  });

  it('omits the class/attempt line on an item that quotes neither', async () => {
    mockEndpoints({ detail: PATCH_RUN });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-patch')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-agent-run-patch-item-0-class')).toBeNull();
    expect(screen.queryByTestId('ai-agent-run-patch-item-0-attempts')).toBeNull();
  });

  it('renders every refusal reason with real copy, never a raw enum token', async () => {
    const items = PATCH_PLAN_REFUSAL_REASONS.map((reason, index) => ({
      ...PATCH.items[1],
      index,
      class: 'chase' as const,
      disposition: 'refused' as const,
      reason,
    }));
    mockEndpoints({ detail: { ...PATCH_RUN, patch: { ...PATCH, items, recordedCount: 0, refusedCount: items.length } } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-patch')).toBeInTheDocument());
    for (const [index, reason] of PATCH_PLAN_REFUSAL_REASONS.entries()) {
      const el = screen.getByTestId(`ai-agent-run-patch-item-${index}-reason`);
      expect(el, reason).not.toHaveTextContent(reason);
      expect(el.textContent, reason).toMatch(/Not recorded: \S/);
    }
  });

  // ---------------------------------------------------------------------------
  // W04 (#5750), Task 6 — reboot_plan items carry the resolved window and
  // redundancy group the evidence attached to them.
  // ---------------------------------------------------------------------------
  it('renders a reboot plan item with its window and redundancy group', async () => {
    const items = [
      {
        ...PATCH.items[1],
        index: 0,
        disposition: 'recorded' as const,
        reason: null,
        windowId: 'mw-1@2026-09-20T02:00:00.000Z',
        windowStartsAt: '2026-09-20T02:00:00.000Z',
        windowEndsAt: '2026-09-20T04:00:00.000Z',
        redundancyGroup: 'domain-controller',
      },
    ];
    mockEndpoints({ detail: { ...PATCH_RUN, patch: { ...PATCH, items, recordedCount: 1, refusedCount: 0 } } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-patch')).toBeInTheDocument());
    const windowLine = screen.getByTestId('ai-agent-run-patch-item-0-window');
    expect(windowLine).toHaveTextContent('Window:');
    const redundancyLine = screen.getByTestId('ai-agent-run-patch-item-0-redundancy');
    expect(redundancyLine).toHaveTextContent('domain-controller');
  });

  it('renders nothing for the window/redundancy lines when the item carries neither', async () => {
    const items = [{ ...PATCH.items[1], index: 0, disposition: 'recorded' as const, reason: null }];
    mockEndpoints({ detail: { ...PATCH_RUN, patch: { ...PATCH, items, recordedCount: 1, refusedCount: 0 } } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-patch')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-agent-run-patch-item-0-window')).toBeNull();
    expect(screen.queryByTestId('ai-agent-run-patch-item-0-redundancy')).toBeNull();
  });

  it('renders each reboot refusal reason as real copy', async () => {
    const REBOOT_REASONS = ['reboot_policy_not_window_gated', 'redundancy_unknown', 'redundancy_collision'] as const;
    const COPY: Record<(typeof REBOOT_REASONS)[number], string> = {
      reboot_policy_not_window_gated:
        "The device's reboot policy reboots outside maintenance windows, so a window plan would not be honoured",
      redundancy_unknown: "The device's redundancy group is unknown, so ordering could not be checked",
      redundancy_collision: 'Another device in the same redundancy group is already planned for this window',
    };
    const items = REBOOT_REASONS.map((reason, index) => ({
      ...PATCH.items[1],
      index,
      disposition: 'refused' as const,
      reason,
    }));
    mockEndpoints({ detail: { ...PATCH_RUN, patch: { ...PATCH, items, recordedCount: 0, refusedCount: items.length } } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-patch')).toBeInTheDocument());
    for (const [index, reason] of REBOOT_REASONS.entries()) {
      const el = screen.getByTestId(`ai-agent-run-patch-item-${index}-reason`);
      expect(el.textContent, reason).toContain(COPY[reason]);
    }
  });
});

// #4442 W05 — act-mode outcomes on the run detail. Before this wave every
// created proposal rendered the same "Approval requested" link to /approvals;
// act mode makes the interesting outcomes non-pending, so a proposal that ran
// unattended must say so rather than sending the operator to an empty inbox.
describe('RunDetailPage — sweep act outcomes (#4442 W05)', () => {
  const ACT_SWEEP = {
    ...SWEEP,
    actSummary: { devicesActed: 1, devicesProposed: 2, stoppedBy: 'occurrence_cap' },
    findings: [
      {
        ...SWEEP.findings[0],
        proposal: {
          ...SWEEP.findings[0].proposal,
          outcome: 'auto_executing',
          cohort: true,
          stoppedBy: 'occurrence_cap',
        },
      },
      {
        ...SWEEP.findings[0],
        deviceId: 'd9',
        deviceHostname: 'WKS-09',
        title: 'W32Time is stopped',
        proposal: {
          ...SWEEP.findings[0].proposal,
          intentId: 'intent-10',
          outcome: 'pending',
          cohort: false,
          stoppedBy: 'occurrence_cap',
        },
      },
    ],
  };

  it('an auto-executed proposal renders the outcome, not a generic /approvals link', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, sweep: ACT_SWEEP } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-finding-0')).toBeInTheDocument());
    const cell = screen.getByTestId('ai-agent-run-sweep-finding-0-proposal');
    expect(cell).toHaveTextContent('Running unattended');
    expect(screen.queryByTestId('ai-agent-run-sweep-proposal-link-0')).not.toBeInTheDocument();
  });

  it('a proposal outside the canary cohort renders "waiting for approval" and names the cap that stopped it', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, sweep: ACT_SWEEP } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-finding-1')).toBeInTheDocument());
    // Still a link to the approvals inbox — it IS waiting for a human.
    expect(screen.getByTestId('ai-agent-run-sweep-proposal-link-1')).toBeInTheDocument();
    const cell = screen.getByTestId('ai-agent-run-sweep-finding-1-proposal');
    expect(cell).toHaveTextContent('per-sweep device cap');
  });

  it('shows the per-device act roll-up above the findings', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, sweep: ACT_SWEEP } });
    render(<RunDetailPage runId="run-1" />);

    const rollup = await screen.findByTestId('ai-agent-run-sweep-act-summary');
    expect(rollup).toHaveTextContent('1');
    expect(rollup).toHaveTextContent('2');
  });

  it('a pre-act-mode run (no actSummary, no cohort field) still renders exactly as before', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, sweep: SWEEP } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-finding-0')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-agent-run-sweep-act-summary')).not.toBeInTheDocument();
    expect(screen.getByTestId('ai-agent-run-sweep-proposal-link-0')).toBeInTheDocument();
  });

  it('an UNRECOGNISED outcome renders "outcome unknown", never the approvals link', async () => {
    // Review fix: an outcome this build has never heard of (API/web deploy
    // skew, or a new intent status) must not fall through to the approvals
    // link — that link is an instruction, and telling an operator to approve
    // something that may already have auto-executed is worse than saying
    // nothing. Same convention as the narrative-delivery `unknown` bucket.
    const skewed = {
      ...ACT_SWEEP,
      actSummary: null,
      findings: [{
        ...ACT_SWEEP.findings[0],
        proposal: { ...ACT_SWEEP.findings[0].proposal, outcome: 'quarantined_pending_review' },
      }],
    };
    mockEndpoints({ detail: { ...RUN_DETAIL, sweep: skewed } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-finding-0')).toBeInTheDocument());
    expect(screen.getByTestId('ai-agent-run-sweep-proposal-outcome-0')).toHaveTextContent('Outcome unknown');
    expect(screen.queryByTestId('ai-agent-run-sweep-proposal-link-0')).not.toBeInTheDocument();
  });

  it('an explicit `pending` outcome still renders the approvals link — it is recognised, not unknown', async () => {
    const pendingOnly = {
      ...ACT_SWEEP,
      actSummary: null,
      findings: [{
        ...ACT_SWEEP.findings[0],
        proposal: { ...ACT_SWEEP.findings[0].proposal, outcome: 'pending', cohort: true, stoppedBy: null },
      }],
    };
    mockEndpoints({ detail: { ...RUN_DETAIL, sweep: pendingOnly } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-sweep-finding-0')).toBeInTheDocument());
    expect(screen.getByTestId('ai-agent-run-sweep-proposal-link-0')).toBeInTheDocument();
    expect(screen.queryByTestId('ai-agent-run-sweep-proposal-outcome-0')).not.toBeInTheDocument();
  });
});

// Wisp W07 (#9920) — "Wisp for <user>" provenance. `wisp` is the additive
// run-detail field (null for every run not admitted under a Wisp grant).
describe('RunDetailPage Wisp provenance', () => {
  const WISP = {
    grantId: '7d0c1e2f-0000-4000-8000-000000000001',
    grantorUserId: '3f2a1b9c-0000-4000-8000-000000000002',
    grantorName: 'Todd',
    depth: 0 as const,
    requestedByRunId: null,
  };

  it('renders "Wisp for Todd" in the meta grid when run.wisp is set', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, wisp: WISP } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-wisp')).toBeInTheDocument());
    expect(screen.getByTestId('run-detail-wisp')).toHaveTextContent('Wisp for Todd');
    expect(within(screen.getByTestId('run-detail-meta')).getByTestId('run-detail-wisp')).toBeInTheDocument();
  });

  it('falls back to the grantor id prefix when the name is not visible', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, wisp: { ...WISP, grantorName: null } } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-wisp')).toBeInTheDocument());
    expect(screen.getByTestId('run-detail-wisp')).toHaveTextContent('Wisp for 3f2a1b9c');
  });

  it('renders nothing wisp-related when run.wisp is null', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, wisp: null } });
    render(<RunDetailPage runId="run-1" />);

    await waitFor(() => expect(screen.getByTestId('run-detail-meta')).toBeInTheDocument());
    expect(screen.queryByTestId('run-detail-wisp')).toBeNull();
    expect(screen.queryByText(/Wisp for/)).toBeNull();
  });
});

describe('RunDetailPage analysis chain and scope (W06)', () => {
  const CHAIN = [
    { id: 'r0', step: 1, continuedFromRunId: null, goal: 'export inventory', status: 'completed' as const, costCents: 35, queuedAt: '2026-08-20T09:00:00.000Z' },
    { id: 'run-1', step: 2, continuedFromRunId: 'r0', goal: null, status: 'completed' as const, costCents: 12, queuedAt: '2026-08-20T10:00:00.000Z' },
  ];

  it('renders the scope line and the chain section when the API sends them', async () => {
    mockEndpoints({
      detail: {
        ...RUN_DETAIL,
        analysisScope: { kind: 'org', siteId: null, siteName: null, deviceCount: 412 },
        chain: CHAIN,
      },
    });
    render(<RunDetailPage runId="run-1" />);
    await waitFor(() => expect(screen.getByTestId('run-detail-scope')).toBeInTheDocument());
    expect(screen.getByTestId('run-detail-scope').textContent).toContain('412');
    expect(screen.getByTestId('run-detail-chain')).toBeInTheDocument();
    expect(screen.getByTestId('run-detail-chain-current')).toBeInTheDocument();
  });

  it('renders neither and does not throw for a run without the new fields', async () => {
    mockEndpoints();
    render(<RunDetailPage runId="run-1" />);
    await waitFor(() => expect(screen.getByTestId('run-detail-header')).toBeInTheDocument());
    expect(screen.queryByTestId('run-detail-scope')).toBeNull();
    expect(screen.queryByTestId('run-detail-chain')).toBeNull();
  });
});

// #12951 — a person can stop a queued or running run.
describe('RunDetailPage stop control', () => {
  const CANCEL_URL = '/ai/agents/runs/run-1/cancel';

  function mockStop(opts: {
    initial: Record<string, unknown>;
    afterStop: Record<string, unknown>;
    cancel: Response;
  }) {
    let stopped = false;
    fetchMock.mockImplementation((url: string) => {
      if (url === CANCEL_URL) {
        stopped = true;
        return Promise.resolve(opts.cancel);
      }
      if (url.startsWith('/ai/agents/runs/')) {
        return Promise.resolve(json({ data: stopped ? opts.afterStop : opts.initial }));
      }
      if (url.startsWith('/ai/agents/exposure-budget')) return Promise.resolve(json({ data: BUDGET }));
      return Promise.resolve(json({ data: [] }));
    });
  }

  const detailGets = () =>
    fetchMock.mock.calls.filter(([url, init]) => url === '/ai/agents/runs/run-1' && (init?.method ?? 'GET') === 'GET');

  it.each(['queued', 'running', 'awaiting_approval'] as const)('offers Stop for a %s run', async (status) => {
    mockEndpoints({ detail: { ...RUN_DETAIL, status, finishedAt: null } });
    render(<RunDetailPage runId="run-1" />);
    await waitFor(() => expect(screen.getByTestId('run-detail-header')).toBeInTheDocument());
    await openMore();
    expect(screen.getByTestId('run-stop-button')).toHaveTextContent('Stop');
    // Beside the title, in the menu that every record page has.
    expect(screen.getByTestId('run-detail-more')).toHaveAttribute('aria-haspopup', 'menu');
  });

  it.each(['completed', 'failed', 'cancelled'] as const)('offers no Stop for a %s run', async (status) => {
    mockEndpoints({ detail: { ...RUN_DETAIL, status } });
    render(<RunDetailPage runId="run-1" />);
    await waitFor(() => expect(screen.getByTestId('run-detail-header')).toBeInTheDocument());
    expect(screen.queryByTestId('run-detail-more')).not.toBeInTheDocument();
  });

  it('offers no Stop to a viewer without ai_agents:write', async () => {
    mockCanWriteAgents = false;
    mockEndpoints({ detail: { ...RUN_DETAIL, status: 'running', finishedAt: null } });
    render(<RunDetailPage runId="run-1" />);
    await waitFor(() => expect(screen.getByTestId('run-detail-header')).toBeInTheDocument());
    expect(screen.queryByTestId('run-detail-more')).not.toBeInTheDocument();
  });

  it('asks first, then POSTs the cancel and re-reads the run', async () => {
    mockStop({
      initial: { ...RUN_DETAIL, status: 'running', finishedAt: null },
      afterStop: { ...RUN_DETAIL, status: 'cancelled', errorCode: 'stopped_by_user' },
      cancel: json({ data: { runId: 'run-1', status: 'cancelled', previousStatus: 'running' } }),
    });
    render(<RunDetailPage runId="run-1" />);
    await openMore();

    fireEvent.click(screen.getByTestId('run-stop-button'));
    // Nothing is sent until the person confirms.
    expect(fetchMock.mock.calls.some(([url]) => url === CANCEL_URL)).toBe(false);
    const dialog = await screen.findByTestId('run-stop-dialog');
    expect(dialog).toHaveTextContent('next step');
    expect(dialog).not.toHaveTextContent('approver');
    const getsBefore = detailGets().length;

    fireEvent.click(screen.getByTestId('run-stop-confirm'));

    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === CANCEL_URL)).toBe(true));
    const cancelCall = fetchMock.mock.calls.find(([url]) => url === CANCEL_URL);
    expect(cancelCall?.[1]?.method).toBe('POST');
    await waitFor(() => expect(detailGets().length).toBeGreaterThan(getsBefore));
    await waitFor(() => expect(screen.queryByTestId('run-detail-more')).not.toBeInTheDocument());
    expect(screen.getByTestId('run-detail-stop-reason')).toHaveTextContent('Stopped by a person');
  });

  it('takes the question away when the run is gone by the next update', async () => {
    vi.useFakeTimers();
    try {
      const settle = () => act(async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); });
      mockEndpoints({ detail: { ...RUN_DETAIL, status: 'running', finishedAt: null } });
      render(<RunDetailPage runId="run-1" />);
      await settle();
      fireEvent.click(screen.getByTestId('run-detail-more'));
      fireEvent.click(screen.getByTestId('run-stop-button'));
      await settle();
      expect(screen.getByTestId('run-stop-dialog')).toBeInTheDocument();
      mockEndpoints({ detailOk: false, detailStatus: 404 });
      await act(async () => { vi.advanceTimersByTime(5_000); });
      await settle();
      expect(screen.getByTestId('run-detail-not-found')).toBeInTheDocument();
      expect(screen.queryByTestId('run-stop-dialog')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  describe('while the question is open', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });
    const settle = () => act(async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); });
    const becomes = async (over: Record<string, unknown>) => {
      mockEndpoints({ detail: { ...RUN_DETAIL, finishedAt: null, ...over } });
      await act(async () => { vi.advanceTimersByTime(5_000); });
      await settle();
    };
    const ask = async () => {
      mockEndpoints({ detail: { ...RUN_DETAIL, status: 'running', finishedAt: null } });
      render(<RunDetailPage runId="run-1" />);
      await settle();
      fireEvent.click(screen.getByTestId('run-detail-more'));
      fireEvent.click(screen.getByTestId('run-stop-button'));
      await settle();
      expect(screen.getByTestId('run-stop-dialog')).not.toHaveTextContent('approver');
    };

    it('closes when the run ends', async () => {
      await ask();
      await becomes({ status: 'completed' });
      expect(screen.getByTestId('run-detail-page')).toBeInTheDocument();
      expect(screen.queryByTestId('run-stop-dialog')).not.toBeInTheDocument();
    });

    it('speaks of the approver once the run waits for an approval', async () => {
      await ask();
      await becomes({ status: 'awaiting_approval' });
      expect(screen.getByTestId('run-stop-dialog')).toHaveTextContent('approver');
    });
  });

  it('tells the person that pending approvals are left for an approver', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, status: 'awaiting_approval', finishedAt: null } });
    render(<RunDetailPage runId="run-1" />);
    await openMore();
    fireEvent.click(screen.getByTestId('run-stop-button'));
    expect(await screen.findByTestId('run-stop-dialog')).toHaveTextContent('approver');
  });

  it('re-reads the run without an error toast when it was already stopped (409 run_not_live)', async () => {
    mockStop({
      initial: { ...RUN_DETAIL, status: 'queued', finishedAt: null, startedAt: null },
      afterStop: { ...RUN_DETAIL, status: 'cancelled', errorCode: 'agent_disabled' },
      cancel: json({ error: 'Run is not live', code: 'run_not_live', status: 'cancelled' }, false, 409),
    });
    render(<RunDetailPage runId="run-1" />);
    await openMore();
    const getsBefore = detailGets().length;
    fireEvent.click(screen.getByTestId('run-stop-button'));
    fireEvent.click(await screen.findByTestId('run-stop-confirm'));

    await waitFor(() => expect(detailGets().length).toBeGreaterThan(getsBefore));
    await waitFor(() => expect(screen.queryByTestId('run-detail-more')).not.toBeInTheDocument());
    expect(vi.mocked(showToast).mock.calls.some(([toast]) => toast.type === 'error')).toBe(false);
    expect(screen.getByTestId('run-detail-stop-reason')).toHaveTextContent('Stopped because the agent was switched off');
  });

  it.each([
    ['failed', 'stalled', 'Why this run failed', 'It stopped responding and was ended.'],
    ['failed', 'some_new_code', 'Why this run failed', 'Error code: some_new_code'],
    ['failed', null, 'Why this run failed', 'No reason was recorded.'],
    ['blocked', 'model_refused', 'Why this run was blocked', 'The AI model turned this request down.'],
  ])('a %s run with code %s says why', async (status, errorCode, title, reason) => {
    mockEndpoints({ detail: { ...RUN_DETAIL, status, errorCode } });
    render(<RunDetailPage runId="run-1" />);
    const box = await screen.findByTestId('run-detail-failure-reason');
    expect(box).toHaveTextContent(title);
    expect(box).toHaveTextContent(reason);
  });

  it('a completed run shows no failure reason', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, status: 'completed', errorCode: null } });
    render(<RunDetailPage runId="run-1" />);
    await screen.findByTestId('run-detail-page');
    expect(screen.queryByTestId('run-detail-failure-reason')).not.toBeInTheDocument();
  });

  it('shows no stop reason for a run that ended any other way', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, status: 'failed', errorCode: 'provider_error' } });
    render(<RunDetailPage runId="run-1" />);
    await waitFor(() => expect(screen.getByTestId('run-detail-header')).toBeInTheDocument());
    expect(screen.queryByTestId('run-detail-stop-reason')).not.toBeInTheDocument();
  });
});

describe('a file of the run', () => {
  it('goes to a ticket of the run\'s organization', async () => {
    const file = {
      id: 'f1', runId: 'run-1', sessionId: null, kind: 'output', name: 'results.csv', contentType: 'text/csv', bytes: 10, sha256: 'f'.repeat(64),
      headPreview: '', tailPreview: '', sourceDeviceId: null, createdByTool: 'workspace_collect',
      expiresAt: '2026-10-13T00:00:00.000Z', createdAt: '2026-09-13T10:03:00.000Z', downloadPath: '/api/v1/ai/artifacts/f1',
    };
    fetchMock.mockImplementation(async (url) => (String(url).startsWith('/tickets')
      ? json({ data: [], pagination: { total: 0 } })
      : json({ data: { ...RUN_DETAIL, orgId: 'org-7', artifacts: [file] } })));
    render(<RunDetailPage runId="run-1" />);
    fireEvent.click(await screen.findByTestId('attach-artifact-open-f1'));
    fireEvent.change(screen.getByTestId('attach-artifact-ticket-f1-search'), { target: { value: 'printer' } });
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/tickets?'))).toBe(true));
    const search = String(fetchMock.mock.calls.find(([url]) => String(url).startsWith('/tickets?'))![0]);
    expect(new URL(search, 'http://x').searchParams.get('orgId')).toBe('org-7');
  });
});

describe('RunDetailPage records', () => {
  it('links the ticket that started the run, and its device', async () => {
    mockEndpoints({ detail: {
      ...RUN_DETAIL, triggerKind: 'ticket',
      triggerRecord: { kind: 'ticket', id: 'ti-1', number: 'T-1042', title: 'Printer is offline' },
    } });
    render(<RunDetailPage runId="run-1" />);
    const meta = await screen.findByTestId('run-detail-meta');
    expect(within(meta).getByRole('link', { name: 'T-1042 Printer is offline' })).toHaveAttribute('href', '/tickets/ti-1');
    expect(within(meta).getByRole('link', { name: 'WKS-01' })).toHaveAttribute('href', '/devices/d1');
  });

  it('shows the kind alone when the record is not named', async () => {
    mockEndpoints({ detail: { ...RUN_DETAIL, triggerRecord: null } });
    render(<RunDetailPage runId="run-1" />);
    const meta = await screen.findByTestId('run-detail-meta');
    expect(meta).toHaveTextContent('Alert');
    expect(within(meta).getAllByRole('link')).toHaveLength(1);
  });
});

describe('RunDetailPage names and times', () => {
  it('names and links the organization of the run', async () => {
    useOrgStore.setState({ organizations: [{ id: 'org-1', name: 'Example Dental' } as Organization] });
    // The header links an organization only for one who may open it.
    useAuthStore.setState({ tokens: { accessToken: `h.${btoa(JSON.stringify({ scope: 'partner' }))}.s` } as never });
    mockEndpoints({ detail: RUN_DETAIL });
    render(<RunDetailPage runId="run-1" />);
    const link = within(await screen.findByTestId('run-detail-header')).getByRole('link', { name: /Example Dental/ });
    expect(link).toHaveAttribute('href', '/organizations/org-1');
  });

  it('writes the priority of a proposal as a word of the ticket pages', async () => {
    mockEndpoints({
      detail: { ...RUN_DETAIL, ticketProposal: { ...TICKET_PROPOSAL, fields: { priority: { value: 'urgent', confidence: 0.9 } } } },
    });
    render(<RunDetailPage runId="run-1" />);
    expect(await screen.findByTestId('ai-agent-run-triage-field-priority')).toHaveTextContent('Priority: Urgent');
  });

  it('writes the times of the progress steps in the clock the person chose', async () => {
    const at = '2026-09-13T15:04:05.000Z';
    mockEndpoints({
      detail: { ...RUN_DETAIL, status: 'running' as const, progress: [{ step: 'admitted', label: 'Run admitted', ordinal: 1, at }] },
    });
    vi.spyOn(dateTimeFormat, 'formatTime');
    render(<RunDetailPage runId="run-1" />);
    const step = await screen.findByTestId('run-detail-progress-1');
    expect(step).toHaveTextContent(dateTimeFormat.formatTime(at, { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
    expect(dateTimeFormat.formatTime).toHaveBeenCalledWith(at, expect.objectContaining({ second: '2-digit' }));
  });
});

describe('RunDetailPage run again', () => {
  const TRIGGER_URL = '/ai/agents/a1/runs';
  const FAILED = { ...RUN_DETAIL, status: 'failed' as const, profile: 'full' as const, errorCode: 'model_error' };

  function mockAgain(answer: Response, detail: Record<string, unknown> = FAILED) {
    fetchMock.mockImplementation((url: string) => {
      if (url === TRIGGER_URL) return Promise.resolve(answer);
      if (url.startsWith('/ai/agents/runs/')) return Promise.resolve(json({ data: detail }));
      if (url.startsWith('/ai/agents/exposure-budget')) return Promise.resolve(json({ data: BUDGET }));
      return Promise.resolve(json({ data: [] }));
    });
  }
  beforeEach(() => vi.mocked(navigateTo).mockClear());
  const triggers = () => fetchMock.mock.calls.filter(([url]) => url === TRIGGER_URL);

  it('asks with the agent and the device, starts a new run, and opens it', async () => {
    mockAgain(json({ data: { runId: 'run-2', status: 'queued' } }, true, 202));
    render(<RunDetailPage runId="run-1" />);
    fireEvent.click(await screen.findByTestId('run-again-button'));
    const dialog = await screen.findByTestId('run-again-dialog');
    expect(dialog).toHaveTextContent('Triage');
    expect(dialog).toHaveTextContent('WKS-01');
    expect(dialog).toHaveTextContent('does not carry over an alert or an AI task');
    expect(dialog).not.toHaveTextContent('anomaly');
    expect(triggers()).toHaveLength(0);

    fireEvent.click(screen.getByTestId('run-again-confirm'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/ai-agents/runs/run-2'));
    expect(triggers()).toHaveLength(1);
    expect(triggers()[0]![1]).toMatchObject({ method: 'POST', body: JSON.stringify({ deviceId: 'd1' }) });
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('says the same of a manual run, which an AI task may have started, and reads well without a device name', async () => {
    mockAgain(json({}), { ...FAILED, triggerKind: 'manual', deviceHostname: null });
    render(<RunDetailPage runId="run-1" />);
    fireEvent.click(await screen.findByTestId('run-again-button'));
    const dialog = await screen.findByTestId('run-again-dialog');
    expect(dialog).toHaveTextContent('AI task');
    expect(dialog).toHaveTextContent('Triage starts a new run on the same device now');
  });

  it.each([
    ['circuit_open', 'circuit breaker'],
    ['mode_off', 'turned off'],
    ['max_concurrent_runs', 'as many runs as it may'],
    ['org_budget_exceeded', 'budget'],
    ['max_runs_per_hour', 'in one hour'],
    ['model_unavailable', 'AI model'],
    ['device_not_in_org', 'does not belong to this organization any more'],
    ['something_new', 'The run was not started.'],
  ])('says why the run was refused (%s)', async (reason, words) => {
    mockAgain(json({ error: 'run_skipped', reason }, false, 409));
    render(<RunDetailPage runId="run-1" />);
    fireEvent.click(await screen.findByTestId('run-again-button'));
    fireEvent.click(await screen.findByTestId('run-again-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', message: expect.stringContaining(words) }),
    ));
    expect(JSON.stringify(vi.mocked(showToast).mock.calls)).not.toContain(reason);
    expect(navigateTo).not.toHaveBeenCalled();
  });

  async function pressAgain() {
    render(<RunDetailPage runId="run-1" />);
    fireEvent.click(await screen.findByTestId('run-again-button'));
    fireEvent.click(await screen.findByTestId('run-again-confirm'));
  }

  it('says that the agent waits between two runs on a device, and links to where the time is set', async () => {
    mockAgain(json({ error: 'run_skipped', reason: 'cooldown' }, false, 409));
    await pressAgain();
    const refusal = await screen.findByTestId('run-again-refused');
    expect(refusal).toHaveTextContent('waits between two runs on the same device');
    expect(within(refusal).getByRole('link', { name: 'Open the agent' })).toHaveAttribute('href', '/settings/ai-agents#agent=a1');
    expect(showToast).not.toHaveBeenCalled();
    // Once the time is over the same question can be answered again.
    expect(screen.getByTestId('run-again-confirm')).not.toHaveAttribute('aria-disabled', 'true');
  });

  it.each([
    ['no answer', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a server error', () => Promise.resolve(json({ error: 'Internal Server Error' }, false, 500))],
  ])('says after %s that the run may have started, leads to the runs, and does not start a second one', async (_name, answer) => {
    mockAgain(json({}));
    const rest = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => (url === TRIGGER_URL ? answer() : rest(url, init)));
    await pressAgain();
    const unsure = await screen.findByTestId('run-again-unsure');
    expect(unsure).toHaveTextContent('not known whether the run started');
    expect(within(unsure).getByRole('link', { name: 'Open the list of runs' })).toHaveAttribute('href', '/ai-agents/runs');
    expect(showToast).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('run-again-confirm'));
    expect(triggers()).toHaveLength(1);
  });

  it('does not doubt a run that the server says it could not queue', async () => {
    mockAgain(json({ error: 'run_enqueue_failed', code: 'enqueue_failed', runId: 'run-2' }, false, 503));
    await pressAgain();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', message: 'Could not start a new run.' }),
    ));
    expect(screen.queryByTestId('run-again-unsure')).not.toBeInTheDocument();
  });

  it.each([
    ['another machine code', json({ error: 'kind_not_device_triggerable' }, false, 400), 'Could not start a new run.'],
    ['an agent or device that is gone', json({ error: 'Agent not found' }, false, 404), 'This agent or its device is no longer available to you, so no run was started.'],
    ['a text without a code', json({ error: 'Some server text' }, false, 403), 'Could not start a new run.'],
  ])('uses its own words for %s', async (_name, answer, words) => {
    mockAgain(answer);
    await pressAgain();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: words })));
  });

  it.each([
    ['a run that did not fail', { ...FAILED, status: 'completed', errorCode: null }],
    ['a run an anomaly started, which only reads', { ...FAILED, triggerKind: 'anomaly' }],
    ['a run without a device', { ...FAILED, deviceId: null, deviceHostname: null }],
    ['a design run', { ...FAILED, agentKind: 'designer' }],
    ['a research run', { ...FAILED, agentKind: 'research' }],
    ['a troubleshooting run', { ...FAILED, agentKind: 'troubleshoot' }],
    ['a run a ticket started', { ...FAILED, triggerKind: 'ticket' }],
    ['a verdict on an alert, which only reads', { ...FAILED, profile: 'verdict' }],
    ['a scheduled run', { ...FAILED, triggerKind: 'schedule' }],
  ])('is not offered for %s', async (_name, detail) => {
    mockEndpoints({ detail });
    render(<RunDetailPage runId="run-1" />);
    await screen.findByTestId('run-detail-header');
    expect(screen.queryByTestId('run-again-button')).not.toBeInTheDocument();
    // Nor an empty row of actions under the title.
    expect(screen.queryByTestId('run-detail-actions')).not.toBeInTheDocument();
  });

  it('is not offered to a viewer without ai_agents:write', async () => {
    mockCanWriteAgents = false;
    mockEndpoints({ detail: FAILED });
    render(<RunDetailPage runId="run-1" />);
    await screen.findByTestId('run-detail-header');
    expect(screen.queryByTestId('run-again-button')).not.toBeInTheDocument();
  });
});
