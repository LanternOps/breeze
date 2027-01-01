import '@/lib/i18n';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** What the AI pages offer a person whose role may read them, but not change what they show. */

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
  registerOrgIdProvider: vi.fn(),
}));
const claims = vi.hoisted(() => ({ scope: 'partner', orgId: null as string | null, partnerId: 'p-1' as string | null }));
vi.mock('@/lib/authScope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/authScope')>()),
  useJwtClaims: () => ({ status: 'resolved', claims }),
  getJwtClaims: () => claims,
}));
const orgState = vi.hoisted(() => ({
  currentOrgId: 'org-1' as string | null, allOrgs: false, error: null, organizationsLoaded: true,
  organizations: [{ id: 'org-1', name: 'Acme' }],
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: Object.assign((select?: (s: unknown) => unknown) => (select ? select(orgState) : orgState), { getState: () => orgState, subscribe: () => () => {} }),
}));
vi.mock('./WispPartnerSettingsCard', () => ({ default: () => null }));

import { useAuthStore } from '../../stores/auth';
import AiAgentGraduationPanel from './AiAgentGraduationPanel';
import AiAgentSchedulesSection from './AiAgentSchedulesSection';
import AiAgentsPage from './AiAgentsPage';
import ScriptAuthoringPage from './ScriptAuthoringPage';

const signIn = (grants: string[], canManagePartnerWide = true) => useAuthStore.setState({
  user: { id: 'u-1', canManagePartnerWide, permissions: grants.map((g) => ({ resource: g.split(':')[0], action: g.split(':')[1] })) } as never,
});
const READ = 'ai_agents:read';
const WRITE = 'ai_agents:write';

let answers: Array<[part: string, body: unknown]>;
beforeEach(() => {
  window.history.replaceState({}, '', '/settings/ai-agents');
  answers = [];
  fetchWithAuth.mockReset().mockImplementation(async (url: string) =>
    new Response(JSON.stringify(answers.find(([part]) => url.includes(part))?.[1] ?? { data: [] }), { status: 200 }));
});

const agent = (over: Record<string, unknown>) => ({
  id: 'a1', kind: 'patch', name: 'Patcher', enabled: true, mode: 'shadow', orgId: 'org-1', partnerId: null,
  ownerScope: 'organization', allOrgs: false, hasPartnerBaseline: true, supportedModes: ['off', 'shadow'], disabledAt: null,
  triggers: { alertSeverities: [], respectMaintenanceWindows: true }, recipients: { userIds: [], roleIds: [] },
  ...over,
});
const wide = (over: Record<string, unknown>) => agent({ orgId: null, partnerId: 'p-1', ownerScope: 'partner', allOrgs: true, ...over });
const circuit = { orgId: 'org-1', orgName: 'Acme', openedAt: null, openedReason: null };

describe('AI agents', () => {
  const AGENTS = () => [
    agent({ id: 'own', openCircuits: [circuit] }),
    wide({ id: 'wide', kind: 'helpdesk', name: 'Helpdesk' }),
    agent({ id: 'off', kind: 'designer', name: 'Designer', enabled: false, disabledAt: '2026-09-01T00:00:00Z' }),
    wide({ id: 'wide-off', kind: 'triage', name: 'Triage', enabled: false, disabledAt: '2026-09-01T00:00:00Z' }),
  ];
  const open = async () => {
    cleanup();
    answers = [['/ai/agents', { data: AGENTS(), partnerBaselineKinds: [] }]];
    render(<AiAgentsPage />);
    await screen.findByTestId('ai-agent-row-own');
  };

  it('offers no change without ai_agents:write, and an agent can still be looked at', async () => {
    signIn([READ]);
    await open();
    expect(screen.getByTestId('settings-read-only')).toBeTruthy();
    for (const id of ['ai-agent-create-button', 'ai-agent-run-now-own', 'ai-agent-circuit-reset-own-org-1', 'ai-agent-reenable-off', 'ai-agent-reenable-wide-off']) {
      expect(screen.queryByTestId(id), id).toBeNull();
    }
    fireEvent.click(screen.getByTestId('ai-agent-edit-own'));
    expect(screen.getByTestId('ai-agent-edit-own').textContent).toBe('View');
    await screen.findByTestId('ai-agent-editor');
    expect(screen.getByTestId('ai-agent-name').matches(':disabled')).toBe(true);
    expect(screen.queryByTestId('ai-agent-save')).toBeNull();
    expect(screen.queryByTestId('ai-agent-disable')).toBeNull();
    expect(screen.getByTestId('ai-agent-cancel').matches(':disabled')).toBe(false);

    signIn([READ, WRITE]);
    await open();
    for (const id of ['ai-agent-create-button', 'ai-agent-run-now-own', 'ai-agent-circuit-reset-own-org-1', 'ai-agent-reenable-off', 'ai-agent-reenable-wide-off']) {
      expect(screen.getByTestId(id), id).toBeTruthy();
    }
    fireEvent.click(screen.getByTestId('ai-agent-edit-own'));
    await screen.findByTestId('ai-agent-editor');
    expect(screen.getByTestId('ai-agent-name').matches(':disabled')).toBe(false);
    expect(screen.getByTestId('ai-agent-save')).toBeTruthy();
  });

  it('an agent that is only read opens as "View agent" and is left with "Close"; one that may be changed as before', async () => {
    const words = async () => {
      fireEvent.click(screen.getByTestId('ai-agent-edit-own'));
      const drawer = await screen.findByTestId('ai-agent-editor-drawer');
      return [within(drawer).getByRole('heading', { name: /agent$/ }).textContent, screen.getByTestId('ai-agent-cancel').textContent];
    };
    signIn([READ]);
    await open();
    expect(await words()).toEqual(['View agent', 'Close']);
    expect(screen.getByTestId('ai-agent-name').closest('.locked-fields')).not.toBeNull();
    fireEvent.click(screen.getByTestId('ai-agent-cancel'));
    await waitFor(() => expect(screen.queryByTestId('ai-agent-editor-drawer')).toBeNull());

    signIn([READ, WRITE]);
    await open();
    expect(await words()).toEqual(['Edit agent', 'Cancel']);
    expect(screen.getByTestId('ai-agent-name').closest('.locked-fields')).toBeNull();
  });

  it('a reader opens and searches what an agent may do and its scripts, and changes nothing', async () => {
    const op = (key: string, over = {}) => ({ key, action: key.split(':')[1] ?? null, tier: 3, readOnly: false, policyDecidable: false, actEligible: true, actRequiresAuthorizedScripts: false, ...over });
    const catalog = {
      capabilities: [{ id: 'services_startup', tone: 'standard' }, { id: 'scripts_commands', tone: 'standard' }],
      tools: [
        { name: 'manage_services', capability: 'services_startup', tier: 3, readOnly: false, operations: [op('manage_services:restart'), op('manage_services:stop')] },
        { name: 'run_script', capability: 'scripts_commands', tier: 3, readOnly: false, operations: [op('run_script')] },
      ],
      presets: { triage: [], patch: ['manage_services:stop'], helpdesk: [], designer: [], research: [], troubleshoot: [] },
      unreachableTools: [],
    };
    const EDITS = ['ai-agent-respect-maintenance', 'capability-checkbox-scripts_commands', 'operation-checkbox-manage_services:stop', 'capability-picker-recommended-apply',
      'capability-ungranted-ops-stop-services_startup', 'capability-picker-unrecognised-remove-gone_tool', 'ai-agent-alert-categories',
      'ai-agent-script-s-1', 'ai-agent-limit-runs', 'ai-agent-services', 'ai-agent-role-r-1', 'ai-agent-instructions'];
    const READS = ['capability-ungranted-ops-review-services_startup', 'capability-toggle-services_startup', 'capability-toggle-scripts_commands',
      'capability-picker-show-names', 'capability-picker-search', 'ai-agent-scripts-search'];
    for (const [grants, may] of [[[READ], false], [[READ, WRITE], true]] as const) {
      cleanup();
      signIn([...grants]);
      answers = [
        ['/ai/agents/tool-catalog', { data: catalog }],
        ['/ai/agents/ceiling', { data: { toolAllowlist: ['manage_services', 'manage_services:restart', 'manage_services:stop', 'run_script'], supervisedActionKeys: [], scriptIds: Array.from({ length: 9 }, (_, i) => `s-${i}`) } }],
        ['/scripts', { data: Array.from({ length: 9 }, (_, i) => ({ id: `s-${i}`, name: `Script ${i}`, orgId: 'org-1' })), pagination: { total: 9 } }],
        ['/roles', { data: [{ id: 'r-1', name: 'Technician', scope: 'partner' }] }],
        ['/ai/agents', { data: [agent({
          id: 'own', mode: 'act', supportedModes: ['off', 'shadow', 'act'], toolAllowlist: ['manage_services:restart', 'run_script', 'gone_tool'],
          toolCapabilitiesChosen: ['services_startup'],
        })], partnerBaselineKinds: [] }],
      ];
      render(<AiAgentsPage />);
      fireEvent.click(await screen.findByTestId('ai-agent-edit-own'));
      await screen.findByTestId('capability-ungranted-ops-services_startup');
      await screen.findByTestId('ai-agent-scripts-search');

      // Opening, searching and looking something up is for everybody.
      fireEvent.click(screen.getByTestId('capability-ungranted-ops-review-services_startup'));
      expect(screen.getByTestId('operation-row-manage_services:stop')).toBeTruthy();
      fireEvent.click(screen.getByTestId('capability-toggle-services_startup'));
      expect(screen.queryByTestId('operation-row-manage_services:stop')).toBeNull();
      fireEvent.click(screen.getByTestId('capability-toggle-services_startup'));
      const names = screen.getByTestId('capability-picker-show-names');
      fireEvent.click(names);
      expect(names.getAttribute('aria-checked')).toBe('true');
      for (const id of READS) expect(screen.getByTestId(id).matches(':disabled'), id).toBe(false);
      fireEvent.change(screen.getByTestId('ai-agent-scripts-search'), { target: { value: 'Script 1' } });
      expect(screen.queryByTestId('ai-agent-script-s-2')).toBeNull();

      for (const id of EDITS) expect(screen.getByTestId(id).matches(':disabled'), `${may} ${id}`).toBe(!may);
    }
  });

  it('an agent for all organizations is only read without the right to change what holds for all of them', async () => {
    signIn([READ, WRITE], false);
    await open();
    expect(screen.queryByTestId('settings-read-only')).toBeNull();
    expect(screen.getByTestId('ai-agent-reenable-off')).toBeTruthy();
    expect(screen.queryByTestId('ai-agent-reenable-wide-off')).toBeNull();
    expect(screen.getByTestId('ai-agent-edit-own').textContent).toBe('Edit');
    fireEvent.click(screen.getByTestId('ai-agent-edit-wide'));
    await screen.findByTestId('ai-agent-editor');
    expect(screen.queryByTestId('ai-agent-save')).toBeNull();
  });

  it('a new agent starts for one organization when it may not be made for all', async () => {
    signIn([READ, WRITE], false);
    orgState.currentOrgId = null; orgState.allOrgs = true;
    try {
      await open();
      fireEvent.click(screen.getByTestId('ai-agent-create-button'));
      expect((await screen.findByTestId('ai-agent-owner-partner')).matches(':disabled')).toBe(true);
      expect((screen.getByTestId('ai-agent-owner-org') as HTMLInputElement).checked).toBe(true);
    } finally { orgState.currentOrgId = 'org-1'; orgState.allOrgs = false; }
  });

  it('the first agent is offered only with ai_agents:write', async () => {
    signIn([READ]);
    answers = [['/ai/agents', { data: [], partnerBaselineKinds: [] }]];
    render(<AiAgentsPage />);
    await screen.findByTestId('ai-agents-empty');
    expect(screen.queryByTestId('ai-agents-empty-create')).toBeNull();
  });

  it('with every agent disabled there is no way back to offer without ai_agents:write', async () => {
    signIn([READ]);
    answers = [['/ai/agents', { data: [agent({ enabled: false, disabledAt: '2026-09-01T00:00:00Z' })], partnerBaselineKinds: [] }]];
    render(<AiAgentsPage />);
    await screen.findByTestId('ai-agents-all-disabled');
    expect(screen.queryByTestId('ai-agents-all-disabled-create')).toBeNull();
    expect(screen.queryByTestId('ai-agents-all-disabled-reenable')).toBeNull();
  });
});

describe('schedules of an agent', () => {
  const schedule = {
    id: 's-1', agentId: 'a1', kind: 'sweep', cron: '0 6 * * *', timezone: 'UTC', enabled: true, sweepKinds: ['disk'],
    override: null, actMode: false, effective: { enabled: true, sweepKinds: ['disk'], actMode: false }, lastRunAt: null, nextRunAt: null, lastRunSummary: null,
  };
  const open = async () => {
    cleanup();
    answers = [['schedules', { data: [schedule] }]];
    render(<AiAgentSchedulesSection agentId="a1" agentOwnerScope="partner" agentKind="triage" isPartnerScope orgId="org-1" onDirtyChange={() => {}} />);
    await screen.findByTestId('ai-agent-schedules-list');
  };
  it('are changed with ai_agents:write: the baseline for all organizations, the exception for one', async () => {
    signIn([READ]);
    await open();
    for (const id of ['ai-agent-schedule-add', 'ai-agent-schedule-edit-s-1', 'ai-agent-schedule-override-s-1']) expect(screen.queryByTestId(id), id).toBeNull();

    signIn([READ, WRITE], false);
    await open();
    expect(screen.queryByTestId('ai-agent-schedule-add')).toBeNull();
    expect(screen.queryByTestId('ai-agent-schedule-edit-s-1')).toBeNull();
    expect(screen.getByTestId('ai-agent-schedule-override-s-1')).toBeTruthy();

    signIn([READ, WRITE]);
    await open();
    for (const id of ['ai-agent-schedule-add', 'ai-agent-schedule-edit-s-1', 'ai-agent-schedule-override-s-1']) expect(screen.getByTestId(id), id).toBeTruthy();
  });
});

describe('graduation', () => {
  it('Promote and Revoke need ai_agents:write', async () => {
    const row = (opKey: string, state: string) => ({
      opKey, state, window: { verified: 9, failed: 0, recurred: 0, firstVerifiedAt: null }, blockedReason: null, demotedAt: null, demoteReason: null,
    });
    const open = async () => {
      cleanup();
      answers = [['/ai/agents/graduation', { rows: [row('x.one', 'eligible'), row('x.two', 'promoted')], actOpReliability: [], promoteThreshold: 5, policyDecideEnabled: true }]];
      render(<AiAgentGraduationPanel orgId="org-1" kind="patch" isPartnerScope />);
      await screen.findByText('x.one');
    };
    signIn([READ]);
    await open();
    expect(screen.queryByTestId(/graduation-(promote|revoke)-/)).toBeNull();
    signIn([READ, WRITE]);
    await open();
    expect(screen.getAllByTestId(/graduation-(promote|revoke)-/)).toHaveLength(2);
  });
});

describe('script authoring', () => {
  const effective = { proposingEnabled: true, unattendedEnabled: false, maxUnattendedRiskTier: 'low', unattendedAllowedClasses: ['temp_files'], maxUnattendedPerHour: 10 };
  const open = async () => {
    cleanup();
    answers = [
      ['/partner/ai/script-policy', { policy: { ...effective, protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] } }, canManage: true }],
      ['/ai/script-policy', { policy: null, effective, partnerCeilingPresent: true, laneState: { state: 'open', consecutiveFailedVerifications: 3, openedAt: null, openedReason: null, resetAt: null } }],
    ];
    render(<ScriptAuthoringPage />);
    await screen.findByTestId('script-authoring-org-card');
    await screen.findByTestId('script-unattended-enabled');
    await screen.findByTestId('script-mcp-ceiling-card');
  };
  const inCard = (card: string, id: string) => within(screen.getByTestId(card)).queryByTestId(id);

  it('is only read without ai_agents:write', async () => {
    signIn([READ]);
    await open();
    expect(screen.getByTestId('script-unattended-enabled').matches(':disabled')).toBe(true);
    expect(screen.getByTestId('script-authoring-save').matches(':disabled')).toBe(true);
    expect(inCard('script-authoring-org-card', 'settings-read-only')).toBeTruthy();
    expect(screen.queryByTestId('script-partner-save')).toBeNull();
    expect(screen.queryByTestId('script-mcp-ceiling-save')).toBeNull();
    expect(screen.queryByTestId('script-lane-reset')).toBeNull();
  });

  it('the lane is reset, and scripts are let run on their own, by a person who decides approvals', async () => {
    signIn([READ, WRITE]);
    await open();
    expect(screen.queryByTestId('script-lane-reset')).toBeNull();
    expect(screen.queryByTestId('script-mcp-ceiling-save')).toBeNull();
    expect(screen.getByTestId('script-partner-save')).toBeTruthy();
    expect(screen.getByTestId('script-authoring-save').matches(':disabled')).toBe(false);
    expect(screen.getByTestId('script-unattended-enabled').matches(':disabled')).toBe(true);

    signIn([READ, WRITE, 'approvals:decide']);
    await open();
    await waitFor(() => expect(screen.getByTestId('script-mcp-ceiling-save')).toBeTruthy());
    expect(screen.getByTestId('script-lane-reset')).toBeTruthy();
    expect(screen.getByTestId('script-unattended-enabled').matches(':disabled')).toBe(false);
  });
});
