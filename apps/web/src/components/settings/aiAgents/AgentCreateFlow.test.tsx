import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const viewer = vi.hoisted(() => ({ user: null as { canManagePartnerWide: boolean } | null }));
vi.mock('../../../stores/auth', () => ({ useAuthStore: (select: (state: unknown) => unknown) => select(viewer), fetchWithAuth: vi.fn() }));

const orgState = {
  current: {
    currentOrgId: null as string | null,
    allOrgs: true,
    error: null as string | null,
    organizationsLoaded: true,
    organizations: [{ id: 'org-1', name: 'Acme' }],
  },
};
vi.mock('../../../stores/orgStore', () => ({
  useOrgStore: (sel?: (s: typeof orgState.current) => unknown) => (sel ? sel(orgState.current) : orgState.current),
}));

import { AI_AGENT_KINDS, AI_AGENT_TOOL_ALLOWLIST_MAX, type AgentToolCatalogDto, type AiAgentDto } from '@breeze/shared';
import AgentCreateFlow from './AgentCreateFlow';
import { fetchWithAuth } from '../../../stores/auth';
import { buildAgentSaveBody, draftFrom } from './agentDraft';

const fetchMock = vi.mocked(fetchWithAuth);

const json = (payload: unknown, ok = true, status = 200): Response =>
  ({ ok, status, statusText: 'OK', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const CATALOG: AgentToolCatalogDto = {
  capabilities: [
    { id: 'services_startup', tone: 'standard' },
    { id: 'scripts_commands', tone: 'standard' },
    { id: 'automations_reports', tone: 'standard' },
  ],
  tools: [
    {
      name: 'manage_services',
      capability: 'services_startup',
      tier: 3,
      readOnly: false,
      operations: [
        { key: 'manage_services:restart', action: 'restart', tier: 3, readOnly: false, policyDecidable: true, actEligible: true, actRequiresAuthorizedScripts: false },
        { key: 'manage_services:stop', action: 'stop', tier: 3, readOnly: false, policyDecidable: true, actEligible: false, actRequiresAuthorizedScripts: false },
      ],
    },
    {
      name: 'run_script',
      capability: 'scripts_commands',
      tier: 3,
      readOnly: false,
      operations: [{ key: 'run_script', action: null, tier: 3, readOnly: false, policyDecidable: false, actEligible: true, actRequiresAuthorizedScripts: true }],
    },
  ],
  presets: { triage: ['manage_services:restart'], patch: [], helpdesk: [], designer: [], research: [], troubleshoot: [] },
  unreachableTools: [],
};

/** `agents` fixture: `org-1` already owns a `patch` agent, so free-kind logic
 *  has something real to narrow. */
function makeAgents(): AiAgentDto[] {
  return [
    {
      id: 'a1',
      kind: 'patch',
      name: 'Org patcher',
      enabled: true,
      mode: 'shadow',
      orgId: 'org-1',
      partnerId: null,
      ownerScope: 'organization',
      allOrgs: false,
      supportedModes: ['off', 'shadow', 'act'],
      toolAllowlist: [],
      protectedResources: {},
      limits: {},
      triggers: { alertSeverities: ['critical'], respectMaintenanceWindows: true },
      recipients: { userIds: [], roleIds: [] },
      actAssets: { supervisedActionKeys: [] },
      instructions: null,
      cooldownSeconds: 900,
      disabledAt: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    } as unknown as AiAgentDto,
  ];
}

let flowsFixture: Array<Record<string, unknown>> = [];

function mockEndpoints(overrides: {
  registry?: Array<{ key: string; toolName: string; action: string | null; note: string }>;
  roles?: Array<{ id: string; name: string; scope?: 'partner' | 'organization'; activeUserCount?: number }>;
  rolesStatus?: number;
  preview?: unknown;
  createStatus?: number;
  createBody?: unknown;
  ceilingStatus?: number;
  catalogStatus?: number;
} = {}): void {
  const { registry = [], roles = [{ id: 'r-1', name: 'Org Admin' }], rolesStatus = 200, preview, createStatus = 201, createBody, ceilingStatus = 200, catalogStatus = 200 } = overrides;
  fetchMock.mockImplementation((url: string, init?: RequestInit) => {
    if (url === '/ai/agents/tool-catalog') {
      return Promise.resolve(catalogStatus === 200 ? json({ data: CATALOG }) : json({ error: 'boom' }, false, catalogStatus));
    }
    if (url.startsWith('/flows')) return Promise.resolve(json({ flows: flowsFixture, total: flowsFixture.length }));
    if (url.startsWith('/ai/agents/ceiling')) {
      return Promise.resolve(ceilingStatus === 200 ? json({ data: null }) : json({ error: 'boom' }, false, ceilingStatus));
    }
    if (url.startsWith('/scripts')) return Promise.resolve(json({ data: [], pagination: { total: 0 } }));
    if (url === '/ai/agents/policy-decidable-keys') return Promise.resolve(json({ data: registry }));
    if (url === '/roles') return Promise.resolve(json(rolesStatus === 200 ? { data: roles } : { error: 'nope' }, rolesStatus === 200, rolesStatus));
    if (url === '/ai/agents/preview') {
      return Promise.resolve(json({ data: preview ?? buildFakePreview() }));
    }
    if (url === '/ai/agents' && init?.method === 'POST') {
      return Promise.resolve(
        json(
          createBody ?? { data: { id: 'new-agent', ...JSON.parse(init.body as string) } },
          createStatus < 400,
          createStatus,
        ),
      );
    }
    return Promise.resolve(json({ data: [] }));
  });
}

function buildFakePreview() {
  return {
    mode: 'shadow',
    kind: 'triage',
    readOnlyToolCount: 3, authorizedScriptCount: 0,
    operations: [],
    unrecognised: [],
    triggers: { alertSeverities: ['critical', 'high'], respectMaintenanceWindows: true, ticketAutonomousWrites: false },
    protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
    limits: { maxDevicesPerRun: 5, maxRunsPerHour: 10, maxBudgetCentsPerDay: 1000, maxFleetPercentPerDay: 5, wallClockSeconds: 300 },
    cooldownSeconds: 900,
    recipients: { userIds: [], roleIds: [] },
  };
}

beforeEach(() => {
  viewer.user = null;
  fetchMock.mockReset();
  flowsFixture = [];
  orgState.current = {
    currentOrgId: null,
    allOrgs: true,
    error: null,
    organizationsLoaded: true,
    organizations: [{ id: 'org-1', name: 'Acme' }],
  };
});

function renderFlow(props: Partial<Parameters<typeof AgentCreateFlow>[0]> = {}) {
  const onCancel = vi.fn();
  const onCreated = vi.fn();
  render(
    <AgentCreateFlow
      agents={makeAgents()}
      partnerBaselineKinds={new Set()}
      showOwnerScope
      defaultOwnerScope="partner"
      onCancel={onCancel}
      onCreated={onCreated}
      {...props}
    />,
  );
  return { onCancel, onCreated };
}

const postBody = (): Record<string, unknown> => {
  const call = fetchMock.mock.calls.find(([url, init]) => url === '/ai/agents' && (init as RequestInit | undefined)?.method === 'POST');
  return JSON.parse((call?.[1] as RequestInit).body as string);
};

describe('AgentCreateFlow — header, footer and cancel', () => {
  it('renders the header title, the vertical stepper and Cancel; Cancel calls onCancel', async () => {
    mockEndpoints();
    const { onCancel } = renderFlow();

    expect(screen.getByTestId('agent-create-flow')).toBeInTheDocument();
    expect(screen.getByTestId('setup-stepper-vertical')).toBeInTheDocument();
    expect(screen.queryByTestId('agent-create-flow-back')).toBeNull(); // no Back on step 1

    fireEvent.click(screen.getByTestId('agent-create-flow-cancel'));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('Cancel asks before it discards what was entered', async () => {
    mockEndpoints();
    const { onCancel } = renderFlow();
    fireEvent.change(screen.getByTestId('ai-agent-name'), { target: { value: 'Night watch' } });
    fireEvent.click(screen.getByTestId('agent-create-flow-cancel'));
    expect(onCancel).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByTestId('agent-create-flow-discard-confirm'));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});

describe('AgentCreateFlow — flows as agent tools (#5220)', () => {
  it('agent picker lists a Tier-1 manual flow, and not a schedule flow or a flow an agent cannot start (#13208)', async () => {
    flowsFixture = [
      { id: 'f1', slug: 'restart-spooler', name: 'Restart spooler', status: 'enabled', effectiveTier: 1, triggerType: 'manual' },
      { id: 'f2', slug: 'nightly', name: 'Nightly', status: 'enabled', effectiveTier: 1, triggerType: 'schedule' },
      { id: 'f3', slug: 'wipe', name: 'Wipe', status: 'enabled', effectiveTier: 3, triggerType: 'manual' },
    ];
    mockEndpoints();
    renderFlow();
    fireEvent.change(screen.getByTestId('ai-agent-name'), { target: { value: 'Flow bot' } });
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    await screen.findByTestId('ai-agent-permissions');
    fireEvent.click(await screen.findByTestId('capability-toggle-automations_reports'));
    expect(await screen.findByTestId('operation-row-flow__restart-spooler')).toBeInTheDocument();
    expect(screen.queryByTestId('operation-row-flow__nightly')).toBeNull();
    expect(screen.queryByTestId('operation-row-flow__wipe')).toBeNull();
  });
});

describe('AgentCreateFlow — flow tools degrade safely (#5220 review)', () => {
  /** mockEndpoints(), but /flows answers with `flowsReply` instead of the fixture. */
  function withFlowsReply(flowsReply: Response): void {
    mockEndpoints();
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      url.startsWith('/flows') ? Promise.resolve(flowsReply) : base(url, init));
  }

  async function openPermissionsStep(): Promise<void> {
    renderFlow();
    fireEvent.change(screen.getByTestId('ai-agent-name'), { target: { value: 'Flow bot' } });
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    await screen.findByTestId('ai-agent-permissions');
  }

  it('asks /flows for enabled flows only', async () => {
    mockEndpoints();
    await openPermissionsStep();
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).startsWith('/flows'))).toBe(true));
    const url = String(fetchMock.mock.calls.find(([u]) => String(u).startsWith('/flows'))![0]);
    expect(url).toContain('status=enabled');
  });

  it.each([
    ['a 403', () => json({ error: 'forbidden' }, false, 403)],
    ['a 200 body without flows', () => json({ total: 0 })],
  ])('%s from /flows leaves the base catalog intact', async (_name, reply) => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    withFlowsReply(reply());
    await openPermissionsStep();
    fireEvent.click(await screen.findByTestId('capability-toggle-scripts_commands'));
    expect(await screen.findByTestId('operation-row-run_script')).toBeInTheDocument();
    await waitFor(() => expect(errSpy).toHaveBeenCalledWith('[useAgentToolCatalog] could not load flow tools', expect.anything()));
    expect(document.querySelector('[data-testid^="operation-row-flow__"]')).toBeNull();
    expect(screen.queryByTestId('ai-agent-catalog-unavailable')).toBeNull();
    errSpy.mockRestore();
  });
});

describe('AgentCreateFlow — step navigation persists state', () => {
  it('keeps the name typed on Purpose after navigating to What it does and back', async () => {
    mockEndpoints();
    renderFlow();

    fireEvent.change(screen.getByTestId('ai-agent-name'), { target: { value: 'Triage bot' } });
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    expect(await screen.findByTestId('ai-agent-permissions')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('setup-stepper-step-0'));
    expect(await screen.findByTestId('ai-agent-name')).toHaveValue('Triage bot');
  });

  it('Back returns to the previous step without losing state', async () => {
    mockEndpoints();
    renderFlow();
    fireEvent.change(screen.getByTestId('ai-agent-name'), { target: { value: 'Triage bot' } });
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    await screen.findByTestId('ai-agent-permissions');

    fireEvent.click(screen.getByTestId('agent-create-flow-back'));
    expect(await screen.findByTestId('ai-agent-name')).toHaveValue('Triage bot');
  });

  it('only a COMPLETED step is clickable in the stepper — step 2 cannot be reached before step 1 is', async () => {
    mockEndpoints();
    renderFlow();
    expect(screen.getByTestId('setup-stepper-step-1')).toBeDisabled();
  });

  it('after an Edit link from Review, every already-visited step stays reachable from the stepper (#5048 QA)', async () => {
    mockEndpoints();
    renderFlow();
    fireEvent.change(screen.getByTestId('ai-agent-name'), { target: { value: 'Triage bot' } });
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    await screen.findByTestId('ai-agent-permissions');
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    await screen.findByTestId('ai-agent-limit-runs');
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    await screen.findByTestId('agent-summary-card');

    fireEvent.click(screen.getByTestId('agent-summary-title-edit')); // back to Purpose
    await screen.findByTestId('ai-agent-name');
    expect(screen.getByTestId('setup-stepper-step-3')).not.toBeDisabled();

    fireEvent.click(screen.getByTestId('setup-stepper-step-3'));
    expect(await screen.findByTestId('agent-create-flow-start-enabled')).toBeInTheDocument();
  });

  it('a forward jump from the stepper still runs the current step\'s validation gate', async () => {
    mockEndpoints();
    renderFlow();
    fireEvent.change(screen.getByTestId('ai-agent-name'), { target: { value: 'Triage bot' } });
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    await screen.findByTestId('ai-agent-permissions');
    fireEvent.click(screen.getByTestId('setup-stepper-step-0'));
    await screen.findByTestId('ai-agent-name');

    fireEvent.change(screen.getByTestId('ai-agent-name'), { target: { value: '' } });
    fireEvent.click(screen.getByTestId('setup-stepper-step-1'));

    expect(await screen.findByTestId('ai-agent-issues')).toBeInTheDocument();
    expect(screen.queryByTestId('ai-agent-permissions')).toBeNull();
  });
});

describe('AgentCreateFlow — default owner scope (#5048 QA)', () => {
  it('defaults a partner-scope draft to partner-wide when no baseline exists for the kind, even with an org focused', async () => {
    // Org-only overrides a baseline; with none, the org-only default the hook
    // chose for a focused org would produce an agent that does nothing.
    orgState.current = { ...orgState.current, currentOrgId: 'org-1', allOrgs: false };
    mockEndpoints();
    renderFlow({ defaultOwnerScope: 'organization', partnerBaselineKinds: new Set() });

    expect(screen.getByTestId('ai-agent-owner-partner')).toBeChecked();
    expect(screen.queryByTestId('ai-agent-no-baseline-hint')).toBeNull();
  });

  it('keeps the org-only default once a partner baseline exists for the kind', async () => {
    orgState.current = { ...orgState.current, currentOrgId: 'org-1', allOrgs: false };
    mockEndpoints();
    renderFlow({ defaultOwnerScope: 'organization', partnerBaselineKinds: new Set(['triage']) });

    expect(screen.getByTestId('ai-agent-owner-org')).toBeChecked();
  });
});

describe('AgentCreateFlow — provisioned research kind (W2)', () => {
  it('with all four ordinary kinds taken partner-wide, the flow does not auto-select research and shows the exhausted state', async () => {
    mockEndpoints();
    const taken = ['triage', 'patch', 'helpdesk', 'designer'].map((kind) => ({ ...makeAgents()[0]!, id: `p-${kind}`, kind, ownerScope: 'partner', orgId: null }) as unknown as AiAgentDto);
    renderFlow({ agents: taken, defaultOwnerScope: 'partner' });
    expect(screen.queryByTestId('ai-agent-kind-card-research')).toBeNull();
    expect(await screen.findByTestId('ai-agent-kinds-exhausted')).toBeTruthy();
  });
});

describe('AgentCreateFlow — recipients (#5048 QA)', () => {
  async function advanceToSafety() {
    fireEvent.change(screen.getByTestId('ai-agent-name'), { target: { value: 'Act bot' } });
    fireEvent.click(screen.getByTestId('ai-agent-mode-act'));
    fireEvent.click(screen.getByTestId('ai-agent-act-ack'));
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    await screen.findByTestId('ai-agent-permissions');
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    await screen.findByTestId('ai-agent-limit-runs');
  }

  it('marks a role with no active members so the operator is not steered into an unreachable recipient', async () => {
    mockEndpoints({ roles: [{ id: 'r-empty', name: 'Partner Technician', scope: 'partner', activeUserCount: 0 }, { id: 'r-1', name: 'Partner Admin', scope: 'partner', activeUserCount: 1 }] });
    renderFlow();
    await advanceToSafety();
    expect(screen.getByTestId('ai-agent-role-r-empty-no-members')).toBeInTheDocument();
    expect(screen.queryByTestId('ai-agent-role-r-1-no-members')).toBeNull();
  });

  it('explains a recipient 422 as "no active members" when a role WAS selected, and carries it to Safety via Edit', async () => {
    mockEndpoints({
      roles: [{ id: 'r-empty', name: 'Partner Technician', scope: 'partner', activeUserCount: 0 }],
      createStatus: 422,
      createBody: { error: 'act_prerequisites_not_met: recipient', code: 'act_prerequisites_not_met', missing: ['recipient'] },
    });
    renderFlow();
    await advanceToSafety();
    fireEvent.click(screen.getByTestId('ai-agent-role-r-empty'));
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    fireEvent.click(await screen.findByTestId('agent-create-flow-create'));

    const issues = await screen.findByTestId('ai-agent-issues');
    expect(issues.textContent).toMatch(/no active members/i);
    expect(issues.textContent).not.toMatch(/Add at least one/i);

    // The Edit link back to Safety must keep the reason in view (a backward
    // move never clears issues — #5064 review). The card arrives after the
    // debounced preview, so wait for its Edit link rather than assume it.
    fireEvent.click(await screen.findByTestId('agent-summary-row-approvers-edit', {}, { timeout: 2000 }));
    await screen.findByTestId('ai-agent-limit-runs');
    expect(screen.getByTestId('ai-agent-issues').textContent).toMatch(/no active members/i);
  });
});

describe('AgentCreateFlow — the daily budget is in dollars', () => {
  it('takes a budget with cents in dollars and creates the agent with it in cents', async () => {
    mockEndpoints();
    renderFlow();
    fireEvent.change(screen.getByTestId('ai-agent-name'), { target: { value: 'Budget bot' } });
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    await screen.findByTestId('ai-agent-permissions');
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    const budget = await screen.findByLabelText('Daily budget ($)');
    expect(budget).toHaveDisplayValue('10.00');
    fireEvent.change(budget, { target: { value: '12.50' } });
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    fireEvent.click(await screen.findByTestId('agent-create-flow-create'));
    await waitFor(() => expect(postBody().limits).toMatchObject({ maxBudgetCentsPerDay: 1250 }));
  });
});

describe('AgentCreateFlow — forward jumps (#5064 review)', () => {
  it('lands on the first failing step when a stepper jump skips over an invalid one, so the issue names a control on screen', async () => {
    mockEndpoints();
    renderFlow();
    fireEvent.change(screen.getByTestId('ai-agent-name'), { target: { value: 'Triage bot' } });
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    await screen.findByTestId('ai-agent-permissions');
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    await screen.findByTestId('ai-agent-limit-runs');
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    await screen.findByTestId('agent-summary-card');

    // Back to What it does, clear the severities, back to Purpose, then jump to Review.
    fireEvent.click(screen.getByTestId('agent-summary-row-mayPropose-edit'));
    await screen.findByTestId('ai-agent-permissions');
    fireEvent.click(screen.getByTestId('ai-agent-severity-critical'));
    fireEvent.click(screen.getByTestId('ai-agent-severity-high'));
    fireEvent.click(screen.getByTestId('setup-stepper-step-0'));
    await screen.findByTestId('ai-agent-name');
    fireEvent.click(screen.getByTestId('setup-stepper-step-3'));

    expect(await screen.findByTestId('ai-agent-issues')).toHaveTextContent(/severity/i);
    expect(screen.getByTestId('ai-agent-permissions')).toBeInTheDocument(); // step 2, where the control lives
    expect(screen.queryByTestId('agent-summary-card')).toBeNull();
  });
});

describe('AgentCreateFlow — validation gates', () => {
  it('blocks leaving Purpose with an empty name, and shows the issue', async () => {
    mockEndpoints();
    renderFlow();
    fireEvent.change(screen.getByTestId('ai-agent-name'), { target: { value: '' } });
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));

    expect(await screen.findByTestId('ai-agent-issues')).toBeInTheDocument();
    expect(screen.queryByTestId('ai-agent-permissions')).toBeNull();
  });

  it('blocks leaving "What it does" with no severities selected for a triage agent', async () => {
    mockEndpoints();
    renderFlow();
    fireEvent.change(screen.getByTestId('ai-agent-name'), { target: { value: 'Triage bot' } });
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    await screen.findByTestId('ai-agent-permissions');

    // Defaults are critical + high; clear both.
    fireEvent.click(screen.getByTestId('ai-agent-severity-critical'));
    fireEvent.click(screen.getByTestId('ai-agent-severity-high'));
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));

    expect(await screen.findByTestId('ai-agent-issues')).toBeInTheDocument();
    expect(screen.queryByTestId('ai-agent-policy-decide')).toBeNull(); // never reached Safety
  });

  it('does not leave Purpose while entering act mode until the acknowledgement is checked', async () => {
    mockEndpoints();
    renderFlow();
    fireEvent.change(screen.getByTestId('ai-agent-name'), { target: { value: 'Act bot' } });
    fireEvent.click(screen.getByTestId('ai-agent-mode-act'));

    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    expect(screen.queryByTestId('agent-step-does')).toBeNull();
    fireEvent.click(screen.getByTestId('ai-agent-act-ack'));
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    expect(screen.getByTestId('agent-step-does')).toBeInTheDocument();
    expect(screen.queryByTestId('ai-agent-issues')).toBeNull();
  });
});

describe('AgentCreateFlow — kind cards and owner scope (moved from AiAgentsPage.test.tsx)', () => {
  it('disables a kind card already taken for the current owner scope, and re-evaluates on owner-scope switch', async () => {
    // org-1 (via orgState) already owns `patch`; the partner-wide `triage`
    // agent from PARTNER_AGENT-style fixtures does not exist here, so only
    // `patch` is taken on the ORG axis.
    orgState.current = { ...orgState.current, currentOrgId: 'org-1', allOrgs: false };
    mockEndpoints();
    // A triage baseline exists, so the org-owned default holds (#5048 QA
    // flips it to partner-wide only when there is no baseline for the kind).
    renderFlow({ defaultOwnerScope: 'organization', partnerBaselineKinds: new Set(['triage']) });

    expect(screen.getByTestId('ai-agent-kind-card-patch')).toBeDisabled();
    expect(screen.getByTestId('ai-agent-kind-card-triage')).not.toBeDisabled();

    fireEvent.click(screen.getByTestId('ai-agent-owner-partner'));
    // Partner axis: nothing is taken there in this fixture.
    expect(screen.getByTestId('ai-agent-kind-card-patch')).not.toBeDisabled();
  });

  it('shows the no-baseline hint for an org draft of a kind with no partner-wide baseline', async () => {
    orgState.current = { ...orgState.current, currentOrgId: 'org-1', allOrgs: false };
    mockEndpoints();
    renderFlow({ defaultOwnerScope: 'organization', partnerBaselineKinds: new Set() });
    // With no baseline the flow starts partner-wide (#5048 QA); the hint
    // appears once the operator explicitly picks "This organization only".
    expect(screen.queryByTestId('ai-agent-no-baseline-hint')).toBeNull();
    fireEvent.click(screen.getByTestId('ai-agent-owner-org'));
    expect(screen.getByTestId('ai-agent-no-baseline-hint')).toBeInTheDocument();
  });

  // Ported from AiAgentForm.test.tsx (Task 10, #5051 review): the hint is
  // create-only and no longer rendered by the drawer at all now that it only
  // ever edits — this is its sole remaining coverage.
  it('does not warn when a partner baseline already exists for the selected kind', async () => {
    mockEndpoints();
    renderFlow({ defaultOwnerScope: 'organization', partnerBaselineKinds: new Set(['triage']) });
    await screen.findByTestId('ai-agent-kind-card-triage');
    expect(screen.queryByTestId('ai-agent-no-baseline-hint')).toBeNull();
  });

  it('does not warn when creating a partner-wide agent', async () => {
    mockEndpoints();
    renderFlow({ partnerBaselineKinds: new Set() }); // defaultOwnerScope defaults to 'partner'
    await screen.findByTestId('ai-agent-kind-card-triage');
    expect(screen.queryByTestId('ai-agent-no-baseline-hint')).toBeNull();
  });

  it('does not leave Purpose once every kind is already taken for the current owner', async () => {
    orgState.current = { ...orgState.current, currentOrgId: 'org-1', allOrgs: false };
    const allKindsTaken: AiAgentDto[] = AI_AGENT_KINDS.map((kind, i) => ({
      ...makeAgents()[0]!,
      id: `taken-${i}`,
      kind,
    }));
    mockEndpoints();
    renderFlow({ defaultOwnerScope: 'organization', agents: allKindsTaken, partnerBaselineKinds: new Set(AI_AGENT_KINDS) });

    expect(screen.getByTestId('ai-agent-kinds-exhausted')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('ai-agent-name'), { target: { value: 'Night watch' } });
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    expect(screen.queryByTestId('agent-step-does')).toBeNull();

    // Switching to the partner axis frees it up again (nothing taken there).
    fireEvent.click(screen.getByTestId('ai-agent-owner-partner'));
    expect(screen.queryByTestId('ai-agent-kinds-exhausted')).toBeNull();
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    expect(screen.getByTestId('agent-step-does')).toBeInTheDocument();
  });
});

describe('AgentCreateFlow — Safety step (moved from AiAgentsPage.test.tsx)', () => {
  async function advanceToSafety(name = 'Triage bot') {
    fireEvent.change(screen.getByTestId('ai-agent-name'), { target: { value: name } });
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    await screen.findByTestId('ai-agent-permissions');
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    await screen.findByTestId('ai-agent-limit-runs');
  }

  it('says roles could not be loaded rather than claiming none exist', async () => {
    mockEndpoints({ rolesStatus: 403 });
    renderFlow();
    await advanceToSafety();
    expect(screen.getByTestId('ai-agent-roles-failed')).toBeInTheDocument();
    expect(screen.queryByTestId('ai-agent-roles-empty')).toBeNull();
  });

  it('falls back a cleared numeric limit to its minimum, never 0 (Number(\'\') is 0, not NaN)', async () => {
    // The old guard only checked `Number.isFinite(next)` on the theory that
    // clearing the box yields `'' -> NaN` — it does not, `Number('')` is `0`,
    // which IS finite, so the guard never fired and a cleared limit silently
    // stored 0 rather than falling back at all.
    mockEndpoints();
    renderFlow();
    await advanceToSafety();

    fireEvent.change(screen.getByTestId('ai-agent-limit-runs'), { target: { value: '' } });
    expect(screen.getByTestId('ai-agent-limit-runs')).toHaveValue(1); // this field's min
    expect(screen.queryByTestId('ai-agent-limit-devices')).toBeNull(); // #12955: no dead input

    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    fireEvent.click(await screen.findByTestId('agent-create-flow-create'));

    const limits = () => postBody().limits as { maxRunsPerHour: number; maxDevicesPerRun: number };
    await waitFor(() => expect(limits().maxRunsPerHour).toBeTypeOf('number'));
    expect(limits().maxRunsPerHour).toBe(1);
    // #12955: the input is gone but the web still sends the stored value.
    expect(limits().maxDevicesPerRun).toBe(1);
  });

  it('shows no unattended-authorization registry for an organization-owned act-mode CREATE draft — it holds no keys and the grant path lives in the drawer (#5063 review)', async () => {
    orgState.current = { ...orgState.current, currentOrgId: 'org-1', allOrgs: false };
    mockEndpoints({ registry: [{ key: 'manage_services:restart', toolName: 'manage_services', action: 'restart', note: '' }] });
    renderFlow({ defaultOwnerScope: 'organization', partnerBaselineKinds: new Set(['triage']) });
    expect(screen.getByTestId('ai-agent-owner-org')).toBeChecked();
    fireEvent.change(screen.getByTestId('ai-agent-name'), { target: { value: 'Org act bot' } });
    fireEvent.click(screen.getByTestId('ai-agent-mode-act'));
    fireEvent.click(screen.getByTestId('ai-agent-act-ack'));
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    await screen.findByTestId('ai-agent-permissions');
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    await screen.findByTestId('ai-agent-limit-runs');

    expect(screen.queryByTestId('ai-agent-policy-decide')).toBeNull();
    expect(screen.queryByTestId('ai-agent-supervised-keys-grant-only-hint')).toBeNull();
    // Scripts are NOT grant-only (#5065): an org act-mode draft authorizes
    // them right here on the create flow (#5089 review).
    expect(screen.getByTestId('ai-agent-scripts')).toBeInTheDocument();
  });

  it('locks the script picker and says why when an org draft\'s ceiling cannot be loaded, instead of offering an unrestricted choice (#5089 review)', async () => {
    orgState.current = { ...orgState.current, currentOrgId: 'org-1', allOrgs: false };
    mockEndpoints({ ceilingStatus: 500 });
    renderFlow({ defaultOwnerScope: 'organization', partnerBaselineKinds: new Set(['triage']) });
    fireEvent.change(screen.getByTestId('ai-agent-name'), { target: { value: 'Org act bot' } });
    fireEvent.click(screen.getByTestId('ai-agent-mode-act'));
    fireEvent.click(screen.getByTestId('ai-agent-act-ack'));
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    await screen.findByTestId('ai-agent-permissions');
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    await screen.findByTestId('ai-agent-limit-runs');

    expect(await screen.findByTestId('ai-agent-scripts-ceiling-unavailable')).toBeInTheDocument();
  });

  it('collapses a partner draft\'s supervised-key registry behind a summary while shadow/off, mirroring the drawer', async () => {
    mockEndpoints();
    renderFlow(); // defaultOwnerScope: 'partner', mode defaults to 'shadow'
    await advanceToSafety();

    const details = await screen.findByTestId('ai-agent-policy-keys-details');
    expect(details.tagName).toBe('DETAILS');
    expect(details).not.toHaveAttribute('open');

    // Entering act mode unwraps the registry entirely — go back to Purpose,
    // switch to act, and return.
    fireEvent.click(screen.getByTestId('setup-stepper-step-0'));
    fireEvent.click(screen.getByTestId('ai-agent-mode-act'));
    fireEvent.click(screen.getByTestId('ai-agent-act-ack'));
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    await screen.findByTestId('ai-agent-permissions');
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    await screen.findByTestId('ai-agent-limit-runs');

    expect(screen.queryByTestId('ai-agent-policy-keys-details')).toBeNull();
    expect(screen.getByTestId('ai-agent-policy-decide')).toBeInTheDocument();
  });
});

describe('AgentCreateFlow — Create posts the same body buildAgentSaveBody would (moved from AiAgentsPage.test.tsx)', () => {
  it('posts a partner-wide create with no orgId and the selected role recipients', async () => {
    mockEndpoints();
    renderFlow();

    fireEvent.change(screen.getByTestId('ai-agent-name'), { target: { value: 'Triage bot' } });
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    await screen.findByTestId('ai-agent-permissions');
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    await screen.findByTestId('ai-agent-role-r-1');
    fireEvent.click(screen.getByTestId('ai-agent-role-r-1'));
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    fireEvent.click(await screen.findByTestId('agent-create-flow-create'));

    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url, init]) => url === '/ai/agents' && (init as RequestInit | undefined)?.method === 'POST')).toBe(true),
    );
    const body = postBody();
    expect(body.ownerScope).toBe('partner');
    expect(body.orgId).toBeUndefined();
    expect(body.recipients).toEqual({ roleIds: ['r-1'] });
  });

  it('the final POST body matches buildAgentSaveBody for the same draft (drawer/flow parity)', async () => {
    mockEndpoints();
    renderFlow();

    fireEvent.change(screen.getByTestId('ai-agent-name'), { target: { value: 'Parity bot' } });
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    await screen.findByTestId('ai-agent-permissions');
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    await screen.findByTestId('ai-agent-limit-runs');
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    fireEvent.click(await screen.findByTestId('agent-create-flow-create'));

    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url, init]) => url === '/ai/agents' && (init as RequestInit | undefined)?.method === 'POST')).toBe(true),
    );
    const draft = { ...draftFrom(null, { ownerScope: 'partner', kind: 'triage' }), name: 'Parity bot' };
    // #13236 W2: catalog loaded and a partner draft (no ceiling question), so
    // the flow sends the live chosen set: nothing ticked, [].
    const expected = buildAgentSaveBody(draft, { isCreate: true, orgId: null, toolCapabilitiesChosen: draft.toolCapabilitiesChosen });
    expect(expected.toolCapabilitiesChosen).toEqual([]);
    expect(postBody()).toEqual(expected);
  });
});

describe('AgentCreateFlow — review step preview and onCreated', () => {
  async function advanceToReview() {
    fireEvent.change(screen.getByTestId('ai-agent-name'), { target: { value: 'Triage bot' } });
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    await screen.findByTestId('ai-agent-permissions');
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    await screen.findByTestId('ai-agent-limit-runs');
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
  }

  it('fires POST /ai/agents/preview with the draft body on reaching Review, and renders the summary card', async () => {
    mockEndpoints();
    renderFlow();
    await advanceToReview();

    await waitFor(
      () => expect(fetchMock.mock.calls.some(([url, init]) => url === '/ai/agents/preview' && (init as RequestInit | undefined)?.method === 'POST')).toBe(true),
      { timeout: 2000 },
    );
    expect(await screen.findByTestId('agent-summary-card')).toBeInTheDocument();

    const previewCall = fetchMock.mock.calls.find(([url]) => url === '/ai/agents/preview')!;
    const previewBody = JSON.parse((previewCall[1] as RequestInit).body as string);
    expect(previewBody.name).toBe('Triage bot');
    expect(previewBody.kind).toBe('triage');
  });

  it('shows an inline error on a failed preview but still allows Create', async () => {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/ai/agents/tool-catalog') return Promise.resolve(json({ data: CATALOG }));
      if (url.startsWith('/ai/agents/ceiling')) return Promise.resolve(json({ data: null }));
      if (url === '/ai/agents/policy-decidable-keys') return Promise.resolve(json({ data: [] }));
      if (url === '/roles') return Promise.resolve(json({ data: [] }));
      if (url === '/ai/agents/preview') return Promise.resolve(json({ error: 'nope' }, false, 500));
      if (url === '/ai/agents' && init?.method === 'POST') {
        return Promise.resolve(json({ data: { id: 'new-agent', ...JSON.parse(init.body as string) } }, true, 201));
      }
      return Promise.resolve(json({ data: [] }));
    });
    renderFlow();
    await advanceToReview();

    expect(await screen.findByTestId('agent-create-flow-preview-error', {}, { timeout: 2000 })).toBeInTheDocument();
    expect(screen.getByTestId('agent-create-flow-create')).not.toBeDisabled();
  });

  it('calls onCreated with the server response on a successful Create', async () => {
    mockEndpoints();
    const { onCreated } = renderFlow();
    await advanceToReview();
    fireEvent.click(await screen.findByTestId('agent-create-flow-create'));

    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(onCreated.mock.calls[0][0]).toMatchObject({ id: 'new-agent' });
  });

  it('onEdit from the summary card jumps back to the right step', async () => {
    mockEndpoints();
    renderFlow();
    await advanceToReview();
    await screen.findByTestId('agent-summary-card');

    fireEvent.click(screen.getByTestId('agent-summary-row-mayPropose-edit')); // "does" section
    expect(await screen.findByTestId('ai-agent-permissions')).toBeInTheDocument();
  });

  it('the "Start enabled" switch defaults to off and drives the created body\'s enabled field', async () => {
    mockEndpoints();
    renderFlow();
    await advanceToReview();
    await screen.findByTestId('agent-summary-card');

    expect(screen.getByTestId('agent-create-flow-start-enabled')).not.toBeChecked();
    fireEvent.click(screen.getByTestId('agent-create-flow-start-enabled'));
    fireEvent.click(screen.getByTestId('agent-create-flow-create'));

    await waitFor(() => expect(postBody().enabled).toBe(true));
  });
});

describe('AgentCreateFlow — research override (W2)', () => {
  it('collapses to name + caps, then review, and posts only the projected body', async () => {
    mockEndpoints();
    orgState.current = { ...orgState.current, currentOrgId: 'org-1', allOrgs: false };
    const baseline = { ...makeAgents()[0]!, id: 'rb', kind: 'research', ownerScope: 'partner', orgId: null, partnerId: 'p-1' } as unknown as AiAgentDto;
    renderFlow({ agents: [baseline], defaultOwnerScope: 'organization', showOwnerScope: false, partnerBaselineKinds: new Set(['research']) });

    fireEvent.click(await screen.findByTestId('ai-agent-kind-card-research'));
    expect(screen.getByTestId('ai-agent-research-caps')).toBeInTheDocument();
    expect(screen.queryByTestId('ai-agent-instructions')).toBeNull();
    fireEvent.change(screen.getByTestId('ai-agent-name'), { target: { value: 'Acme research' } });
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    fireEvent.click(await screen.findByTestId('agent-create-flow-create'));

    await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) => url === '/ai/agents' && (init as RequestInit | undefined)?.method === 'POST')).toBe(true));
    expect(Object.keys(postBody()).sort()).toEqual(['enabled', 'kind', 'limits', 'mode', 'name', 'orgId', 'ownerScope']);
    expect(postBody()).toMatchObject({ kind: 'research', ownerScope: 'organization', mode: 'act' });
  });
});

// #13113 — the create flow reads a save refusal through the same mapping as
// the edit drawer. The picker cannot build a list over the cap, so the one way
// a create sends one is the plain-text fallback shown when the catalog fails.
describe('AgentCreateFlow — tool permission cap (#13113)', () => {
  it('renders the cap sentence, not the zod text, when the server refuses the list', async () => {
    const MAX = AI_AGENT_TOOL_ALLOWLIST_MAX;
    const zodTooBig = `Too big: expected array to have <=${MAX} items`;
    mockEndpoints({
      catalogStatus: 500,
      createStatus: 400,
      createBody: {
        error: `toolAllowlist: ${zodTooBig}`,
        details: { formErrors: [], fieldErrors: { toolAllowlist: [zodTooBig] } },
      },
    });
    renderFlow();
    fireEvent.change(screen.getByTestId('ai-agent-name'), { target: { value: 'Triage bot' } });
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    const lines = Array.from({ length: MAX + 1 }, (_, i) => `tool_${i}`).join('\n');
    fireEvent.change(await screen.findByTestId('ai-agent-toolallowlist'), { target: { value: lines } });
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    await screen.findByTestId('ai-agent-limit-runs');
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    fireEvent.click(await screen.findByTestId('agent-create-flow-create'));

    expect(await screen.findByTestId('ai-agent-issues')).toHaveTextContent(
      `This agent can have at most ${MAX} tool permissions. You selected ${MAX + 1}. Untick capabilities this agent doesn't need.`,
    );
    expect((postBody().toolAllowlist as string[]).length).toBe(MAX + 1);
    expect(screen.queryByText(/Too big/)).toBeNull();
  });
});

// #13236 W2 (T2.12) — a header ticked to "all" in the guided flow is recorded
// as chosen in full, and the create body carries it.
describe('AgentCreateFlow — toolCapabilitiesChosen (#13236 W2)', () => {
  async function tickHeaderAndCreate(): Promise<void> {
    fireEvent.change(screen.getByTestId('ai-agent-name'), { target: { value: 'Triage bot' } });
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    fireEvent.click(await screen.findByTestId('capability-checkbox-services_startup'));
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    await screen.findByTestId('ai-agent-limit-runs');
    fireEvent.click(screen.getByTestId('agent-create-flow-next'));
    fireEvent.click(await screen.findByTestId('agent-create-flow-create'));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url, init]) => url === '/ai/agents' && (init as RequestInit | undefined)?.method === 'POST')).toBe(true),
    );
  }

  it('the create body carries the capability id after a header tick', async () => {
    mockEndpoints();
    renderFlow();
    await tickHeaderAndCreate();
    const body = postBody();
    expect(body.toolAllowlist).toEqual(['manage_services:restart', 'manage_services:stop']);
    expect(body.toolCapabilitiesChosen).toEqual(['services_startup']);
  });

  it('an organization draft whose ceiling failed to load sends no toolCapabilitiesChosen key', async () => {
    orgState.current = { ...orgState.current, currentOrgId: 'org-1', allOrgs: false };
    mockEndpoints({ ceilingStatus: 500 });
    renderFlow({ defaultOwnerScope: 'organization', partnerBaselineKinds: new Set(['triage']) });
    await tickHeaderAndCreate();
    const body = postBody();
    expect(body.ownerScope).toBe('organization');
    expect(body).not.toHaveProperty('toolCapabilitiesChosen');
  });
});

describe('AgentCreateFlow — keyboard and screen reader', () => {
  const next = () => screen.getByTestId('agent-create-flow-next');
  const heading = (name: string) => screen.getByRole('heading', { level: 3, name });
  const press = async (user: ReturnType<typeof userEvent.setup>, button: HTMLElement, keys = '{Enter}') => {
    button.focus();
    await user.keyboard(keys);
  };

  it('starts on the heading of the first step, as the button that opened the flow is gone', () => {
    mockEndpoints();
    renderFlow();
    expect(heading('Purpose and posture')).toHaveFocus();
  });

  it('leaves the focus where it is when something has it as the flow opens', () => {
    mockEndpoints();
    const other = document.body.appendChild(document.createElement('button'));
    other.focus();
    renderFlow();
    expect(other).toHaveFocus();
    other.remove();
  });

  it('Next without a name goes to the name and reads the problem out', async () => {
    mockEndpoints();
    const user = userEvent.setup();
    renderFlow();
    const region = screen.getByTestId('agent-create-flow-problems');
    expect(region).toHaveAttribute('role', 'alert');
    expect(region).toBeEmptyDOMElement();

    await press(user, next());
    expect(region).toHaveTextContent('Give the agent a name.');
    expect(screen.getByTestId('ai-agent-name')).toHaveFocus();
    expect(screen.getByTestId('ai-agent-name')).toBeInvalid();
    expect(screen.getByTestId('ai-agent-name')).toHaveAccessibleDescription('Give the agent a name.');

    // And again, for somebody who presses it once more.
    await press(user, next());
    expect(screen.getByTestId('ai-agent-name')).toHaveFocus();
  });

  it('Next, Back, the stepper and an Edit link put the focus on the heading of the step they open', async () => {
    mockEndpoints();
    const user = userEvent.setup();
    renderFlow();
    await user.type(screen.getByTestId('ai-agent-name'), 'Night watch');
    // A second Enter lands on the heading and does not skip a step.
    await press(user, next(), '{Enter}{Enter}');
    expect(heading('What it does')).toHaveFocus();
    await press(user, screen.getByTestId('agent-create-flow-back'));
    expect(heading('Purpose and posture')).toHaveFocus();
    await press(user, screen.getByTestId('setup-stepper-step-1'));
    expect(heading('What it does')).toHaveFocus();
    await press(user, next());
    expect(heading('Safety and oversight')).toHaveFocus();
    await press(user, next());
    expect(heading('Review and create')).toHaveFocus();
    await press(user, await screen.findByTestId('agent-summary-title-edit'));
    expect(heading('Purpose and posture')).toHaveFocus();
  });

  it('Next without a severity goes to the first of them', async () => {
    mockEndpoints();
    const user = userEvent.setup();
    renderFlow();
    await user.type(screen.getByTestId('ai-agent-name'), 'Night watch');
    await press(user, next());
    await user.click(screen.getByTestId('ai-agent-severity-critical'));
    await user.click(screen.getByTestId('ai-agent-severity-high'));
    expect(screen.getByRole('checkbox', { name: 'Critical' })).toBeValid();
    await press(user, next());
    expect(screen.getByTestId('agent-create-flow-problems')).toHaveTextContent('Select at least one alert severity.');
    expect(screen.getByRole('checkbox', { name: 'Critical' })).toHaveFocus();
    expect(screen.getByRole('checkbox', { name: 'Critical' })).toBeInvalid();
    await user.click(screen.getByRole('checkbox', { name: 'High' }));
    expect(screen.getByRole('checkbox', { name: 'Critical' })).toBeValid();
  });

  const ACK = 'Confirm the statement under “What this agent may do” first.';

  it.each([
    ['acting alone', undefined],
    ['making designs', 'designer'],
  ])('Next without the acknowledgement for %s can be reached and pressed, goes to it and says why', async (_what, kind) => {
    mockEndpoints();
    const user = userEvent.setup();
    renderFlow();
    await user.type(screen.getByTestId('ai-agent-name'), 'Night watch');
    await user.click(screen.getByTestId(kind ? `ai-agent-kind-card-${kind}` : 'ai-agent-mode-act'));
    expect(next()).toBeEnabled();
    expect(screen.getByTestId('ai-agent-act-ack')).toBeValid();
    for (const _again of [1, 2]) {
      await press(user, next());
      expect(screen.getByTestId('agent-create-flow-problems')).toHaveTextContent(ACK);
      expect(screen.getByTestId('ai-agent-act-ack')).toBeInvalid();
      expect(screen.getByTestId('ai-agent-act-ack')).toHaveFocus();
    }
    expect(screen.queryByTestId('agent-step-does')).toBeNull();

    await user.keyboard(' ');
    expect(screen.getByTestId('ai-agent-act-ack')).toBeValid();
    // Taken back before the next "Next": nobody asked for it again yet, and the words are gone too.
    await user.keyboard(' ');
    expect(screen.getByTestId('ai-agent-act-ack')).toBeValid();
    await user.keyboard(' ');
    await press(user, next());
    expect(heading('What it does')).toHaveFocus();
    expect(screen.getByTestId('agent-create-flow-problems')).toBeEmptyDOMElement();
  });

  it('with the acknowledgement and the name missing, it names both and goes to the first on the page', async () => {
    mockEndpoints();
    const user = userEvent.setup();
    renderFlow();
    await user.click(screen.getByTestId('ai-agent-mode-act'));
    await press(user, next());
    expect(within(screen.getByTestId('ai-agent-issues')).getAllByRole('listitem').map((item) => item.textContent)).toEqual([ACK, 'Give the agent a name.']);
    expect(screen.getByTestId('ai-agent-act-ack')).toHaveFocus();
    await user.keyboard(' ');
    // Given: only the name is still asked for.
    expect(within(screen.getByTestId('ai-agent-issues')).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Give the agent a name.']);
    await press(user, next());
    expect(screen.getByTestId('ai-agent-name')).toHaveFocus();
  });

  it('a jump ahead in the stepper asks for the acknowledgement too', async () => {
    mockEndpoints();
    const user = userEvent.setup();
    renderFlow();
    await user.type(screen.getByTestId('ai-agent-name'), 'Night watch');
    await press(user, next());
    await press(user, next());
    await press(user, screen.getByTestId('setup-stepper-step-0'));
    await user.click(screen.getByTestId('ai-agent-mode-act'));
    await press(user, screen.getByTestId('setup-stepper-step-2'));
    expect(screen.getByTestId('agent-create-flow-problems')).toHaveTextContent(ACK);
    expect(screen.getByTestId('ai-agent-act-ack')).toHaveFocus();
  });

  it.each([
    ['goes to whom the agent is for, where that can be chosen', true, true],
    ['goes to the heading where it is not shown', false, true],
    ['goes to the heading where only this organization can be chosen', true, false],
  ])('Next with every kind taken says so and %s', async (_where, showOwnerScope, canManagePartnerWide) => {
    viewer.user = { canManagePartnerWide };
    orgState.current = { ...orgState.current, currentOrgId: 'org-1', allOrgs: false };
    mockEndpoints();
    const user = userEvent.setup();
    renderFlow({
      showOwnerScope,
      defaultOwnerScope: 'organization',
      agents: AI_AGENT_KINDS.map((kind) => ({ ...makeAgents()[0]!, id: `taken-${kind}`, kind })),
      partnerBaselineKinds: new Set(AI_AGENT_KINDS),
    });
    expect(next()).toBeEnabled();
    await press(user, next());
    // Nothing else is asked for: a name would not help.
    expect(screen.getByTestId('agent-create-flow-problems').textContent).toBe(
      'Every agent kind already has an agent for this owner. Edit an existing agent instead.',
    );
    const canChoose = showOwnerScope && canManagePartnerWide;
    expect(canChoose ? screen.getByTestId('ai-agent-owner-org') : heading('Purpose and posture')).toHaveFocus();
    expect(screen.queryByTestId('agent-step-does')).toBeNull();

    // For another owner there is a free kind again: the reason is no longer true.
    if (!canChoose) return;
    await user.click(screen.getByTestId('ai-agent-owner-partner'));
    expect(screen.getByTestId('agent-create-flow-problems')).toBeEmptyDOMElement();
  });

  it('a jump that stops at an earlier step goes to the field that is missing there', async () => {
    mockEndpoints();
    const user = userEvent.setup();
    renderFlow();
    await user.type(screen.getByTestId('ai-agent-name'), 'Night watch');
    await press(user, next());
    await press(user, next());
    await press(user, screen.getByTestId('setup-stepper-step-0'));
    await user.clear(screen.getByTestId('ai-agent-name'));
    await press(user, screen.getByTestId('setup-stepper-step-2'));
    expect(screen.getByTestId('ai-agent-name')).toHaveFocus();
  });

  async function toReview(user: ReturnType<typeof userEvent.setup>) {
    await user.type(screen.getByTestId('ai-agent-name'), 'Night watch');
    await press(user, next());
    await press(user, next());
    await press(user, next());
    return screen.findByTestId('agent-create-flow-create');
  }
  const posts = () => fetchMock.mock.calls.filter(([url, init]) => url === '/ai/agents' && init?.method === 'POST');

  it('Create keeps the focus while it saves, sends once, and can be pressed again after a refusal', async () => {
    mockEndpoints();
    const base = fetchMock.getMockImplementation()!;
    let answer!: (response: Response) => void;
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      url === '/ai/agents' && init?.method === 'POST' ? new Promise((resolve) => { answer = resolve; }) : base(url, init));
    const user = userEvent.setup();
    const { onCreated } = renderFlow();
    const create = await toReview(user);
    await press(user, create, '{Enter}{Enter}');
    expect(posts()).toHaveLength(1);
    expect(create).toBeEnabled();
    expect(create).toHaveAttribute('aria-disabled', 'true');
    expect(create).toHaveFocus();

    await act(async () => answer(json({ error: 'nope' }, false, 500)));
    expect(onCreated).not.toHaveBeenCalled();
    expect(create).not.toHaveAttribute('aria-disabled', 'true');
    expect(create).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(posts()).toHaveLength(2);
  });

  it('puts a problem into the alert anew when Next is pressed again', async () => {
    mockEndpoints();
    const user = userEvent.setup();
    renderFlow();
    await press(user, next());
    const first = screen.getByTestId('ai-agent-issues');
    await press(user, next());
    expect(screen.getByTestId('ai-agent-issues')).not.toBe(first);
  });

  it('leaves the reading of a refusal to its toast, and describes Create with the list', async () => {
    mockEndpoints({
      createStatus: 422,
      createBody: { error: 'act_prerequisites_not_met', code: 'act_prerequisites_not_met', missing: ['recipient'] },
    });
    const user = userEvent.setup();
    renderFlow();
    const create = await toReview(user);
    await press(user, create);
    const list = await screen.findByTestId('ai-agent-issues');
    expect(screen.getByTestId('agent-create-flow-problems')).toBeEmptyDOMElement();
    expect(create).toHaveAccessibleDescription(list.textContent!);
    expect(create).toHaveFocus();
  });

  it('a double click on the last Next does not create the agent', async () => {
    mockEndpoints();
    const user = userEvent.setup();
    renderFlow();
    await user.type(screen.getByTestId('ai-agent-name'), 'Night watch');
    await press(user, next());
    await press(user, next());
    fireEvent.click(next(), { detail: 1 });
    fireEvent.click(screen.getByTestId('agent-create-flow-create'), { detail: 2 });
    expect(posts()).toHaveLength(0);
    fireEvent.click(screen.getByTestId('agent-create-flow-create'), { detail: 1 });
    await waitFor(() => expect(posts()).toHaveLength(1));
  });
});
