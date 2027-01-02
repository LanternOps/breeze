import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  // #4442 W04: AiAgentSchedulesSection now reads the partner-wide capability
  // off the auth store to gate the act-mode arm switch, so this mock has to
  // carry it too. `undefined` user = the absent-means-capable default the
  // component (and CustomFieldsPage) already assume; the server gates for real.
  useAuthStore: (selector: (s: { user: undefined }) => unknown) => selector({ user: undefined }),
}));

// Partner scope comes from the JWT claims and the org context from the org
// store — the same pair `useDefaultOwnerScope` reads (#1724 / #2126).
const { getJwtClaimsMock, orgState } = vi.hoisted(() => ({
  getJwtClaimsMock: vi.fn<() => { scope: 'system' | 'partner' | 'organization' | null; partnerId: string | null; orgId: string | null }>(
    () => ({ scope: 'partner', partnerId: 'p-1', orgId: null }),
  ),
  orgState: {
    current: {
      currentOrgId: null as string | null,
      allOrgs: true,
      error: null as string | null,
      organizationsLoaded: true,
      organizations: [{ id: 'org-1', name: 'Acme' }],
    },
  },
}));
vi.mock('@/lib/authScope', async () => {
  const actual = await vi.importActual<typeof import('@/lib/authScope')>('@/lib/authScope');
  return { ...actual, getJwtClaims: getJwtClaimsMock, useJwtClaims: () => ({ status: 'resolved', claims: getJwtClaimsMock() }) };
});
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (sel?: (s: typeof orgState.current) => unknown) => (sel ? sel(orgState.current) : orgState.current),
}));
// Resolved relative to THIS file, the same module runAction.ts reaches via
// '../components/shared/Toast', so this intercepts runAction's own import too
// (established pattern: AiAgentSchedulesSection.test.tsx).
const showToast = vi.hoisted(() => vi.fn());
const navigateTo = vi.hoisted(() => vi.fn());
vi.mock('@/lib/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/navigation')>()),
  navigateTo: (...args: unknown[]) => navigateTo(...args),
}));
vi.mock('../shared/Toast', () => ({ showToast: (...args: unknown[]) => showToast(...args) }));

// W08 (#9921): the partner "Wisp enabled" card has its own suite; stubbed here so its reads stay out of these fetch assertions.
vi.mock('./WispPartnerSettingsCard', () => ({ default: () => <div data-testid="wisp-partner-switch-card-mock" /> }));

import AiAgentsPage from './AiAgentsPage';
import { fetchWithAuth } from '../../stores/auth';

const fetchMock = vi.mocked(fetchWithAuth);

const json = (payload: unknown, ok = true, status = 200): Response =>
  ({ ok, status, statusText: 'OK', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const PARTNER_AGENT = {
  id: 'a1',
  kind: 'triage' as const,
  name: 'Triage',
  enabled: true,
  mode: 'shadow' as const,
  orgId: null,
  partnerId: 'p-1',
  ownerScope: 'partner' as const,
  allOrgs: true,
  supportedModes: ['off', 'shadow'] as Array<'off' | 'shadow' | 'act'>,
  disabledAt: null,
  triggers: { alertSeverities: ['critical'], respectMaintenanceWindows: true },
  recipients: { userIds: [], roleIds: [] },
};

const ORG_AGENT = {
  ...PARTNER_AGENT,
  id: 'a2',
  kind: 'patch' as const,
  name: 'Org patcher',
  orgId: 'org-1',
  partnerId: null,
  ownerScope: 'organization' as const,
  allOrgs: false,
};

// P2-4 (#4191) review fix — ticket-triggered runs are admitted with
// `kind: 'helpdesk'` (ticketHelpdeskSubscriber.ts's `admitTriageRun`,
// `createAndEnqueueAgentRun({ kind: 'helpdesk', ... })`), and runService.ts
// resolves the effective policy off THAT kind — never `triage` (the
// scheduled-sweeps kind, a different gate entirely). `ticketAutonomousWrites`
// can therefore only ever take effect on a `helpdesk`-kind, ORG-owned row.
const ORG_HELPDESK_AGENT = {
  ...PARTNER_AGENT,
  id: 'a3',
  kind: 'helpdesk' as const,
  name: 'Org helpdesk',
  orgId: 'org-1',
  partnerId: null,
  ownerScope: 'organization' as const,
  allOrgs: false,
};

const PARTNER_HELPDESK_AGENT = {
  ...PARTNER_AGENT,
  id: 'a4',
  kind: 'helpdesk' as const,
  name: 'Partner helpdesk',
};

/** #5380 — both kill switches clear, the shape the page sees on a healthy
 *  server. Override per test to model a disabled subsystem. */
const SYSTEM_ENABLED = {
  enabled: true,
  envFlagEnabled: true,
  envFlagName: 'BREEZE_AI_AGENTS_ENABLED',
  killSwitchEngaged: false,
  skips: null,
};

function mockEndpoints(agents: unknown[] = [PARTNER_AGENT], system: unknown = SYSTEM_ENABLED) {
  fetchMock.mockImplementation((url: string) => {
    // Registered BEFORE the generic '/ai/agents' prefix check below — that
    // check's startsWith would otherwise swallow this literal path too and
    // hand the agents LIST back as the policy-key registry, since
    // '/ai/agents/policy-decidable-keys'.startsWith('/ai/agents') is true.
    if (url === '/ai/agents/policy-decidable-keys') return Promise.resolve(json({ data: [] }));
    // Same swallowing hazard as the line above, and the reason the schedules
    // section (P2-2, #4189) validates ROW shape and not just array shape:
    // '/ai/agents/schedules?agentId=…'.startsWith('/ai/agents') is true, so
    // without this the editor was handed the AGENTS list as its schedules.
    if (url.startsWith('/ai/agents/schedules')) return Promise.resolve(json({ data: [] }));
    if (url.startsWith('/ai/agents')) return Promise.resolve(json({ data: agents, system }));
    // The real route answers { data }, not { roles } — mocking the dead branch
    // is how the production branch stayed untested.
    if (url === '/roles') return Promise.resolve(json({ data: [{ id: 'r-1', name: 'Org Admin' }] }));
    return Promise.resolve(json({ data: [] }));
  });
}

/**
 * Opens the create form however the page currently offers it.
 *
 * While the first-run panel is showing, the header's "New agent" button is
 * deliberately absent — one create affordance at a time — so a test that
 * starts from an empty tenant reaches the panel's own CTA instead.
 */
async function openCreateForm(): Promise<void> {
  // Settle the initial load FIRST. The header button is present while the page
  // is still loading and is replaced by the panel's CTA the moment an empty
  // list arrives, so querying mid-flight can hand back a node that React has
  // already detached — a click on which does nothing at all.
  await waitFor(() => expect(screen.queryByTestId('ai-agents-loading')).toBeNull());
  fireEvent.click(
    screen.queryByTestId('ai-agent-create-button') ?? screen.getByTestId('ai-agents-empty-create'),
  );
}

beforeEach(() => {
  fetchMock.mockReset();
  showToast.mockReset();
  getJwtClaimsMock.mockReturnValue({ scope: 'partner', partnerId: 'p-1', orgId: null });
  orgState.current = {
    currentOrgId: null,
    allOrgs: true,
    error: null,
    organizationsLoaded: true,
    organizations: [{ id: 'org-1', name: 'Acme' }],
  };
});

// ---------------------------------------------------------------------------
// AI patch agent W01 (#5747), Task 12 — the next-occurrence cell and "Run now".
//
// "Enabled, shadow, last run yesterday" says nothing about whether the agent
// is going to run again; the occurrence the list route computes is what does.
// Run now posts through `runAction`, so a declined admission (HTTP 200
// `{success:false}`) surfaces as a failure toast rather than as silence.
// ---------------------------------------------------------------------------
describe('AiAgentsPage — patch agent next occurrence and Run now', () => {
  const PATCH_AGENT = {
    ...PARTNER_AGENT,
    id: 'p-agent',
    kind: 'patch' as const,
    name: 'Patcher',
    nextOccurrenceAt: '2026-09-15T02:00:00.000Z',
  };

  function selectOrg(orgId: string | null) {
    orgState.current = { ...orgState.current, currentOrgId: orgId, allOrgs: orgId === null };
  }

  it('shows the next occurrence beside the last run', async () => {
    mockEndpoints([PATCH_AGENT]);
    render(<AiAgentsPage />);

    const cell = await screen.findByTestId('ai-agent-next-occurrence-p-agent');
    expect(cell).toHaveTextContent('2026');
  });

  it('renders an em dash when the agent has no next occurrence', async () => {
    mockEndpoints([{ ...PATCH_AGENT, nextOccurrenceAt: null }]);
    render(<AiAgentsPage />);

    expect(await screen.findByTestId('ai-agent-next-occurrence-p-agent')).toHaveTextContent('—');
  });

  it('offers Run now only for a patch agent', async () => {
    mockEndpoints([PATCH_AGENT, PARTNER_AGENT]);
    selectOrg('org-1');
    render(<AiAgentsPage />);

    expect(await screen.findByTestId('ai-agent-run-now-p-agent')).toBeInTheDocument();
    expect(screen.queryByTestId(`ai-agent-run-now-${PARTNER_AGENT.id}`)).toBeNull();
  });

  it('posts the selected org through runAction and toasts success', async () => {
    mockEndpoints([PATCH_AGENT]);
    selectOrg('org-1');
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/ai/patch-plan/runs') return Promise.resolve(json({ runId: 'r-1' }, true, 202));
      if (url === '/ai/agents/policy-decidable-keys') return Promise.resolve(json({ data: [] }));
      if (url.startsWith('/ai/agents/schedules')) return Promise.resolve(json({ data: [] }));
      if (url.startsWith('/ai/agents')) return Promise.resolve(json({ data: [PATCH_AGENT] }));
      void init;
      return Promise.resolve(json({ data: [] }));
    });
    render(<AiAgentsPage />);

    fireEvent.click(await screen.findByTestId('ai-agent-run-now-p-agent'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/ai/patch-plan/runs',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ orgId: 'org-1' }) }),
    ));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success', action: expect.objectContaining({ label: 'Open run' }) }),
    ));
    const toast = showToast.mock.calls.map(([arg]) => arg).find((arg) => arg.type === 'success');
    toast.action.onClick();
    expect(navigateTo).toHaveBeenCalledWith('/ai-agents/runs/r-1');
  });

  it('surfaces a declined admission as a failure toast, not silence', async () => {
    selectOrg('org-1');
    fetchMock.mockImplementation((url: string) => {
      // The route's own "nothing was queued, here is why" shape.
      if (url === '/ai/patch-plan/runs') return Promise.resolve(json({ success: false, skipped: 'mode_off' }, true, 200));
      if (url === '/ai/agents/policy-decidable-keys') return Promise.resolve(json({ data: [] }));
      if (url.startsWith('/ai/agents/schedules')) return Promise.resolve(json({ data: [] }));
      if (url.startsWith('/ai/agents')) return Promise.resolve(json({ data: [PATCH_AGENT] }));
      return Promise.resolve(json({ data: [] }));
    });
    render(<AiAgentsPage />);

    fireEvent.click(await screen.findByTestId('ai-agent-run-now-p-agent'));

    await waitFor(() => expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error' }),
    ));
  });

  it('disables Run now — rather than guessing an org — when the page is on All organizations', async () => {
    mockEndpoints([PATCH_AGENT]);
    selectOrg(null);
    render(<AiAgentsPage />);

    const button = await screen.findByTestId('ai-agent-run-now-p-agent');
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title');
  });

  // jsdom measures nothing: this holds what puts the buttons below the text on a phone.
  it('keeps the three buttons of a row together, below a text that needs the width, and lets the organization be cut', async () => {
    mockEndpoints([{ ...PATCH_AGENT, orgId: 'org-1', partnerId: null, ownerScope: 'organization', allOrgs: false }]);
    render(<AiAgentsPage />);

    const buttons = (await screen.findByTestId('ai-agent-run-now-p-agent')).parentElement!;
    expect(buttons).toHaveClass('flex', 'flex-wrap');
    expect(buttons).toContainElement(screen.getByTestId('ai-agent-runs-link-p-agent'));
    expect(buttons).toContainElement(screen.getByTestId('ai-agent-edit-p-agent'));
    expect(buttons.previousElementSibling).toHaveClass('min-w-0', 'flex-1', 'basis-64');
    expect(screen.getByTestId('ai-agent-org-p-agent')).toHaveClass('min-w-0', 'max-w-full');
  });

  it('does the same in the row of a disabled agent', async () => {
    mockEndpoints([{ ...PATCH_AGENT, enabled: false, disabledAt: '2026-10-13T00:00:00.000Z', orgId: 'org-1', partnerId: null, ownerScope: 'organization', allOrgs: false }]);
    render(<AiAgentsPage />);

    const buttons = (await screen.findByTestId('ai-agent-disabled-runs-link-p-agent')).parentElement!;
    expect(buttons).toHaveClass('flex', 'flex-wrap');
    expect(buttons).toContainElement(screen.getByTestId('ai-agent-reenable-p-agent'));
    expect(buttons.previousElementSibling).toHaveClass('min-w-0', 'flex-1', 'basis-64');
    expect(screen.getByTestId('ai-agent-org-p-agent')).toHaveClass('min-w-0', 'max-w-full');
  });

  it.each([null, 'org-1'])('runs an agent of one organization for that organization, with %s selected', async (selected) => {
    mockEndpoints([{ ...PATCH_AGENT, orgId: 'org-2', partnerId: null, ownerScope: 'organization', allOrgs: false }]);
    selectOrg(selected);
    render(<AiAgentsPage />);

    const button = await screen.findByTestId('ai-agent-run-now-p-agent');
    expect(button).toBeEnabled();
    expect(button).not.toHaveAttribute('title');
    fireEvent.click(button);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/ai/patch-plan/runs',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ orgId: 'org-2' }) }),
    ));
  });
});

// ---------------------------------------------------------------------------
// #12347 — the circuit breaker on the agent card.
//
// An open circuit refuses every run for that (org, agent) until a human resets
// it — by design, never automatically. Nothing on this page used to say so:
// "Run now" toasted a generic failure and scheduled runs were skipped for
// weeks. The list route now reports `openCircuits`; the card shows each one
// with its reason and a Reset that goes through the existing MFA-gated route.
// ---------------------------------------------------------------------------
describe('AiAgentsPage — circuit breaker (#12347)', () => {
  const CIRCUIT_A = {
    orgId: 'org-1',
    orgName: 'Acme',
    openedAt: '2026-11-17T07:03:02.000Z',
    openedReason: '3 consecutive terminal failures (threshold 3); last failure: llm_unavailable',
    consecutiveFailures: 3,
  };
  const CIRCUIT_B = { ...CIRCUIT_A, orgId: 'org-2', orgName: 'Globex', openedReason: null };
  const TRIPPED = { ...PARTNER_AGENT, openCircuits: [CIRCUIT_A, CIRCUIT_B] };

  function routes(
    overrides: (url: string) => Response | undefined,
    agents: unknown[] = [TRIPPED],
  ) {
    fetchMock.mockImplementation((url: string) => {
      const hit = overrides(url);
      if (hit) return Promise.resolve(hit);
      if (url === '/ai/agents/policy-decidable-keys') return Promise.resolve(json({ data: [] }));
      if (url.startsWith('/ai/agents/schedules')) return Promise.resolve(json({ data: [] }));
      if (url.startsWith('/ai/agents')) return Promise.resolve(json({ data: agents, system: SYSTEM_ENABLED }));
      return Promise.resolve(json({ data: [] }));
    });
  }
  const listCalls = () => fetchMock.mock.calls.filter(([url]) => url === '/ai/agents?includeDisabled=1').length;

  it('shows each open circuit with its org, reason and a Reset control', async () => {
    mockEndpoints([TRIPPED]);
    render(<AiAgentsPage />);

    const a = await screen.findByTestId('ai-agent-circuit-open-a1-org-1');
    expect(a).toHaveTextContent('Acme');
    expect(a).toHaveTextContent('last failure: llm_unavailable');
    expect(screen.getByTestId('ai-agent-circuit-open-a1-org-2')).toHaveTextContent('Globex');
    expect(screen.getByTestId('ai-agent-circuit-reset-a1-org-1')).toBeInTheDocument();
  });

  it('shows nothing for an agent with no open circuit, or a server that did not report it', async () => {
    mockEndpoints([{ ...PARTNER_AGENT, openCircuits: [] }, { ...ORG_AGENT }]);
    render(<AiAgentsPage />);

    await screen.findByTestId('ai-agent-row-a1');
    expect(screen.queryByTestId(/^ai-agent-circuit-open-/)).toBeNull();
  });

  it('narrows to the selected org when one is selected', async () => {
    orgState.current = { ...orgState.current, currentOrgId: 'org-2', allOrgs: false };
    mockEndpoints([TRIPPED]);
    render(<AiAgentsPage />);

    expect(await screen.findByTestId('ai-agent-circuit-open-a1-org-2')).toBeInTheDocument();
    expect(screen.queryByTestId('ai-agent-circuit-open-a1-org-1')).toBeNull();
  });

  it('resets through the existing route with the circuit org and a reason, then reloads the list', async () => {
    routes((url) => (url === '/ai/agents/a1/circuit/reset'
      ? json({ data: { state: 'closed' } }, true, 200)
      : undefined));
    render(<AiAgentsPage />);

    fireEvent.click(await screen.findByTestId('ai-agent-circuit-reset-a1-org-2'));
    const confirm = await screen.findByTestId('ai-agent-circuit-reset-confirm');
    // The route requires a reason (3+ characters) for the audit row.
    // ConfirmDialog keeps the button focusable and gates it with aria-disabled.
    expect(confirm).toHaveAttribute('aria-disabled', 'true');
    fireEvent.change(screen.getByTestId('ai-agent-circuit-reset-reason'), {
      target: { value: 'gateway is back' },
    });
    expect(confirm).toHaveAttribute('aria-disabled', 'false');
    const before = listCalls();
    fireEvent.click(confirm);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/ai/agents/a1/circuit/reset',
      expect.objectContaining({
        method: 'POST',
        // The CIRCUIT's org, never the page's selected org.
        body: JSON.stringify({ orgId: 'org-2', reason: 'gateway is back' }),
      }),
    ));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    await waitFor(() => expect(listCalls()).toBeGreaterThan(before));
  });

  it('keeps Confirm gated on a reason the route would refuse (under 3 characters once trimmed)', async () => {
    mockEndpoints([TRIPPED]);
    render(<AiAgentsPage />);

    fireEvent.click(await screen.findByTestId('ai-agent-circuit-reset-a1-org-1'));
    const confirm = await screen.findByTestId('ai-agent-circuit-reset-confirm');
    const reason = screen.getByTestId('ai-agent-circuit-reset-reason');
    for (const value of ['ok', '     ', '  ab  ']) {
      fireEvent.change(reason, { target: { value } });
      expect(confirm).toHaveAttribute('aria-disabled', 'true');
    }
    fireEvent.change(reason, { target: { value: ' abc ' } });
    expect(confirm).toHaveAttribute('aria-disabled', 'false');
  });

  // A dialog left open on a circuit that then disappears from the list (an
  // other admin reset it) must not linger in state and pop back open, still
  // holding the old reason, the next time that circuit opens.
  it('drops a pending reset when its circuit leaves the list, and never reopens it by itself', async () => {
    let agents: unknown[] = [TRIPPED];
    fetchMock.mockImplementation((url: string) => {
      if (url === '/ai/agents/policy-decidable-keys') return Promise.resolve(json({ data: [] }));
      if (url.startsWith('/ai/agents/schedules')) return Promise.resolve(json({ data: [] }));
      if (url === '/ai/patch-plan/runs') {
        return Promise.resolve(json({ success: false, skipped: 'circuit_open', code: 'circuit_open' }, true, 200));
      }
      if (url.startsWith('/ai/agents')) return Promise.resolve(json({ data: agents, system: SYSTEM_ENABLED }));
      return Promise.resolve(json({ data: [] }));
    });
    const patchTripped = { ...TRIPPED, id: 'p-agent', kind: 'patch' as const };
    agents = [patchTripped];
    orgState.current = { ...orgState.current, currentOrgId: 'org-1', allOrgs: false };
    const { rerender } = render(<AiAgentsPage />);

    fireEvent.click(await screen.findByTestId('ai-agent-circuit-reset-p-agent-org-1'));
    fireEvent.change(await screen.findByTestId('ai-agent-circuit-reset-reason'), {
      target: { value: 'stale reason' },
    });
    // The circuit is gone on the next reload (Run now's circuit_open reload).
    agents = [{ ...patchTripped, openCircuits: [] }];
    fireEvent.click(screen.getByTestId('ai-agent-run-now-p-agent'));
    await waitFor(() => expect(screen.queryByTestId('ai-agent-circuit-open-p-agent-org-1')).toBeNull());
    expect(screen.queryByTestId('ai-agent-circuit-reset-confirm')).toBeNull();

    // It opens again later: the row is back, the dialog is not.
    agents = [patchTripped];
    fireEvent.click(screen.getByTestId('ai-agent-run-now-p-agent'));
    expect(await screen.findByTestId('ai-agent-circuit-open-p-agent-org-1')).toBeInTheDocument();
    rerender(<AiAgentsPage />);
    expect(screen.queryByTestId('ai-agent-circuit-reset-confirm')).toBeNull();
  });

  it('names the two-factor requirement when the session has not satisfied MFA', async () => {
    routes((url) => (url === '/ai/agents/a1/circuit/reset'
      ? json({ error: 'MFA required', code: 'MFA_REQUIRED' }, false, 403)
      : undefined));
    render(<AiAgentsPage />);

    fireEvent.click(await screen.findByTestId('ai-agent-circuit-reset-a1-org-1'));
    fireEvent.change(await screen.findByTestId('ai-agent-circuit-reset-reason'), {
      target: { value: 'gateway is back' },
    });
    fireEvent.click(screen.getByTestId('ai-agent-circuit-reset-confirm'));

    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error',
      message: expect.stringMatching(/two-factor/i),
    })));
  });

  // #12347 Strix round 2: the reset route refuses a site-restricted caller.
  // The page carries no ceiling data (its other write controls are not gated
  // on it either), so the refusal is the server's own words, toasted as-is,
  // and the dialog stays open rather than reporting a reset that did not
  // happen.
  it('shows the server refusal when a site-restricted caller tries to reset', async () => {
    const refusal = 'Site-restricted users cannot modify organization-wide settings. Ask an unrestricted administrator.';
    routes((url) => (url === '/ai/agents/a1/circuit/reset'
      ? json({ error: refusal }, false, 403)
      : undefined));
    render(<AiAgentsPage />);

    fireEvent.click(await screen.findByTestId('ai-agent-circuit-reset-a1-org-1'));
    fireEvent.change(await screen.findByTestId('ai-agent-circuit-reset-reason'), {
      target: { value: 'gateway is back' },
    });
    fireEvent.click(screen.getByTestId('ai-agent-circuit-reset-confirm'));

    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error',
      message: refusal,
    })));
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    expect(screen.getByTestId('ai-agent-circuit-reset-confirm')).toBeInTheDocument();
  });

  it('Run now on an open circuit says so, and reloads the list so the badge appears', async () => {
    orgState.current = { ...orgState.current, currentOrgId: 'org-1', allOrgs: false };
    const patchAgent = { ...PARTNER_AGENT, id: 'p-agent', kind: 'patch' as const, name: 'Patcher' };
    routes((url) => (url === '/ai/patch-plan/runs'
      ? json({ success: false, skipped: 'circuit_open', code: 'circuit_open' }, true, 200)
      : undefined), [patchAgent]);
    render(<AiAgentsPage />);

    const button = await screen.findByTestId('ai-agent-run-now-p-agent');
    const before = listCalls();
    fireEvent.click(button);

    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error',
      message: expect.stringMatching(/circuit breaker is open/i),
    })));
    await waitFor(() => expect(listCalls()).toBeGreaterThan(before));
  });
});

describe('AiAgentsPage', () => {
  it('badges the partner-wide agent and NOT the org-owned one', async () => {
    // Two rows on purpose: with a partner-wide-only fixture this passed even
    // with the `allOrgs &&` guard deleted, i.e. with every org-owned agent
    // mislabelled "All orgs".
    mockEndpoints([PARTNER_AGENT, ORG_AGENT]);
    render(<AiAgentsPage />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-row-a1')).toBeInTheDocument());
    expect(screen.getByTestId('ai-agent-allorgs-a1')).toBeInTheDocument();
    expect(screen.getByTestId('ai-agent-row-a2')).toBeInTheDocument();
    expect(screen.queryByTestId('ai-agent-allorgs-a2')).toBeNull();
  });

  // #4170 — an org-only row overrides a partner-wide baseline of the same
  // kind; with none, the resolver treats the row as if it did not exist even
  // though its own `enabled`/`mode` columns look live.
  it('badges an org-owned agent whose kind has no partner-wide baseline as inert', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url === '/ai/agents/policy-decidable-keys') return Promise.resolve(json({ data: [] }));
      if (url.startsWith('/ai/agents/schedules')) return Promise.resolve(json({ data: [] }));
      if (url.startsWith('/ai/agents')) {
        return Promise.resolve(json({
          data: [{ ...ORG_AGENT, hasPartnerBaseline: false }],
          partnerBaselineKinds: [],
        }));
      }
      return Promise.resolve(json({ data: [] }));
    });
    render(<AiAgentsPage />);

    const badge = await screen.findByTestId('ai-agent-inert-badge-a2');
    expect(badge).toBeInTheDocument();
    // Its own label prefix — NOT chipLabels.running, which the adjacent
    // enabled/mode badge already uses; a screen reader would otherwise hear
    // "Status: Running" then "Status: Inactive" for the same row (#5014 review).
    expect(badge).toHaveAttribute('aria-label', 'Partner baseline: Inactive');
    expect(screen.getByTestId('ai-agent-row-a2').querySelectorAll('[aria-label^="Status:"]')).toHaveLength(1);
  });

  it('does not badge an org-owned agent whose kind has an active partner-wide baseline', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url === '/ai/agents/policy-decidable-keys') return Promise.resolve(json({ data: [] }));
      if (url.startsWith('/ai/agents/schedules')) return Promise.resolve(json({ data: [] }));
      if (url.startsWith('/ai/agents')) {
        return Promise.resolve(json({
          data: [{ ...ORG_AGENT, hasPartnerBaseline: true }],
          partnerBaselineKinds: ['patch'],
        }));
      }
      return Promise.resolve(json({ data: [] }));
    });
    render(<AiAgentsPage />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-row-a2')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-agent-inert-badge-a2')).toBeNull();
  });

  it('never badges a partner-wide agent as inert, regardless of hasPartnerBaseline', async () => {
    mockEndpoints([{ ...PARTNER_AGENT, hasPartnerBaseline: false }]);
    render(<AiAgentsPage />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-row-a1')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-agent-inert-badge-a1')).toBeNull();
    // sweep E7: no row needs the "no partner-wide baseline" description, so
    // it must not sit orphaned in the DOM either — a screen reader stepping
    // through the page linearly used to hit it right above this very row,
    // which IS the partner-wide ("All orgs") baseline.
    expect(screen.queryByText(/No partner-wide baseline exists yet for this kind/)).toBeNull();
  });

  // The create form has no existing row for a not-yet-created kind to read
  // `hasPartnerBaseline` off of, so the page threads the LIST response's
  // top-level `partnerBaselineKinds` set through to it instead.
  it('passes partnerBaselineKinds from the list response into the create form', async () => {
    orgState.current = { ...orgState.current, currentOrgId: 'org-1', allOrgs: false };
    getJwtClaimsMock.mockReturnValue({ scope: 'organization', partnerId: 'p-1', orgId: 'org-1' });
    fetchMock.mockImplementation((url: string) => {
      if (url === '/ai/agents/policy-decidable-keys') return Promise.resolve(json({ data: [] }));
      if (url.startsWith('/ai/agents/schedules')) return Promise.resolve(json({ data: [] }));
      if (url.startsWith('/ai/agents')) return Promise.resolve(json({ data: [], partnerBaselineKinds: [] }));
      return Promise.resolve(json({ data: [] }));
    });
    render(<AiAgentsPage />);

    await openCreateForm();

    expect(await screen.findByTestId('ai-agent-no-baseline-hint')).toBeInTheDocument();
  });

  it('treats a malformed 200 body as an error, never as "no agents"', async () => {
    // A gateway error page or a shape change must not render as an empty
    // tenant — that also told the create form every kind was free.
    fetchMock.mockImplementation((url: string) =>
      url.startsWith('/ai/agents')
        ? Promise.resolve(json({ unexpected: true }))
        : Promise.resolve(json({ data: [] })),
    );
    render(<AiAgentsPage />);

    await waitFor(() => expect(screen.getByText('Could not load agents.')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-agents-empty')).toBeNull();
    expect(screen.queryByTestId('ai-agents-loading')).toBeNull();
  });

  it('surfaces a load failure instead of rendering an empty list', async () => {
    fetchMock.mockResolvedValue(json({ error: 'nope' }, false, 500));
    render(<AiAgentsPage />);

    await waitFor(() => expect(screen.getByText('Could not load agents.')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-agents-empty')).toBeNull();
  });

  it('reads the agents again on Retry', async () => {
    fetchMock.mockResolvedValue(json({ error: 'nope' }, false, 500));
    render(<AiAgentsPage />);
    const retry = await screen.findByTestId('ai-agents-error-retry');
    mockEndpoints();
    fireEvent.click(retry);
    expect(await screen.findByTestId('ai-agent-edit-a1')).toBeInTheDocument();
    expect(screen.queryByTestId('ai-agents-error')).toBeNull();
  });

  it('says that access is missing on a 403, without a Retry', async () => {
    fetchMock.mockResolvedValue(json({ error: 'forbidden' }, false, 403));
    render(<AiAgentsPage />);
    expect(await screen.findByTestId('ai-agents-error')).toHaveTextContent('Access denied');
    expect(screen.queryByTestId('ai-agents-error-retry')).toBeNull();
  });

  it("disables the 'act' mode option when the API does not list it", async () => {
    mockEndpoints();
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));

    expect(await screen.findByTestId('ai-agent-mode-act')).toBeDisabled();
  });

  it("enables the 'act' mode option once the API reports it in supportedModes (#3826 Task 8)", async () => {
    mockEndpoints([{ ...PARTNER_AGENT, supportedModes: ['off', 'shadow', 'act'] }]);
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));

    expect(await screen.findByTestId('ai-agent-mode-act')).not.toBeDisabled();
  });

  it("does NOT permanently disable the 'act' mode option on the CREATE form — falls back to SUPPORTED_AGENT_MODES, not [] (final-review fix, #3826)", async () => {
    // Create has no `agent` DTO yet (agent === null until the first save), so
    // there is no `supportedModes` to read from a real row — the form must
    // fall back to the shared `SUPPORTED_AGENT_MODES` constant, not an empty
    // array, or an operator can never create an act-mode agent through the UI
    // even once the API accepts one.
    mockEndpoints();
    render(<AiAgentsPage />);

    await openCreateForm();

    expect(await screen.findByTestId('ai-agent-mode-act')).not.toBeDisabled();
  });

  it('shows the act warning banner and requires acknowledgement before saving a transition into act mode', async () => {
    mockEndpoints([{ ...PARTNER_AGENT, supportedModes: ['off', 'shadow', 'act'] }]);
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));

    // Not shown before the operator has selected act.
    expect(screen.queryByTestId('ai-agent-act-warning')).toBeNull();

    fireEvent.click(await screen.findByTestId('ai-agent-mode-act'));

    expect(await screen.findByTestId('ai-agent-act-warning')).toBeInTheDocument();
    expect(screen.getByTestId('ai-agent-act-ack')).not.toBeChecked();
    expect(screen.getByTestId('ai-agent-save')).toBeDisabled();

    fireEvent.click(screen.getByTestId('ai-agent-act-ack'));
    expect(screen.getByTestId('ai-agent-save')).not.toBeDisabled();
  });

  it('does not require the acknowledgement to save an agent that is already in act mode', async () => {
    const actAgent = { ...PARTNER_AGENT, mode: 'act' as const, supportedModes: ['off', 'shadow', 'act'] as const };
    mockEndpoints([actAgent]);
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));

    expect(await screen.findByTestId('ai-agent-act-warning')).toBeInTheDocument();
    expect(screen.getByTestId('ai-agent-save')).not.toBeDisabled();
  });

  it('surfaces the act_prerequisites_not_met 422 body as structured issues', async () => {
    const actAgent = { ...PARTNER_AGENT, supportedModes: ['off', 'shadow', 'act'] as const };
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/ai/agents/a1' && init?.method === 'PATCH') {
        return Promise.resolve(
          json(
            {
              error: 'act_prerequisites_not_met: recipient, act_eligible_tool',
              code: 'act_prerequisites_not_met',
              missing: ['recipient', 'act_eligible_tool'],
            },
            false,
            422,
          ),
        );
      }
      if (url.startsWith('/ai/agents/schedules')) return Promise.resolve(json({ data: [] }));
      if (url.startsWith('/ai/agents')) return Promise.resolve(json({ data: [actAgent] }));
      if (url === '/roles') return Promise.resolve(json({ data: [{ id: 'r-1', name: 'Org Admin' }] }));
      return Promise.resolve(json({ data: [] }));
    });
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));

    fireEvent.click(await screen.findByTestId('ai-agent-mode-act'));
    fireEvent.click(screen.getByTestId('ai-agent-act-ack'));
    fireEvent.click(screen.getByTestId('ai-agent-save'));

    await waitFor(() => expect(screen.getByTestId('ai-agent-issues')).toBeInTheDocument());
    expect(
      screen.getByText('Add at least one notification recipient before enabling act mode.'),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        'Allow at least one act-eligible tool, or authorize a script, before enabling act mode.',
      ),
    ).toBeInTheDocument();
  });

  // Task 13 (#5051): create no longer opens this drawer at all — it opens
  // AgentCreateFlow instead (see the `AiAgentsPage create/edit wiring`
  // describe block below). The owner-scope selector's CREATE-side coverage
  // (offered on a partner draft, hidden entirely for an org-scope session,
  // only free kinds selectable) now lives in AgentCreateFlow.test.tsx, which
  // exercises the flow directly rather than through this page. This test
  // keeps only the half still true of the EDIT drawer.
  it('never offers the owner-scope selector on edit', async () => {
    mockEndpoints();
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));
    await waitFor(() => expect(screen.queryByTestId('ai-agent-ownerscope')).toBeNull());
  });

  it('does not carry a stale draft from one edit target to the next', async () => {
    // The draft is seeded once at mount. Without a key on the form, switching
    // edit targets kept the previous draft and PATCHed the newly-selected
    // agent with the old agent's policy — a silent config overwrite.
    mockEndpoints([PARTNER_AGENT, ORG_AGENT]);
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.change(await screen.findByTestId('ai-agent-name'), { target: { value: 'EDITED A1' } });

    fireEvent.click(screen.getByTestId('ai-agent-edit-a2'));
    await waitFor(() => expect(screen.getByTestId('ai-agent-name')).toHaveValue('Org patcher'));

    fireEvent.click(screen.getByTestId('ai-agent-save'));
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH'),
      ).toBe(true),
    );
    const patch = fetchMock.mock.calls.find(
      ([, init]) => (init as RequestInit | undefined)?.method === 'PATCH',
    );
    expect(patch?.[0]).toBe('/ai/agents/a2');
    expect(JSON.parse((patch?.[1] as RequestInit).body as string).name).toBe('Org patcher');
  });

  // Task 13 (#5051): "roles could not be loaded" and "a cleared numeric
  // limit stays a number" are now exercised on CREATE against
  // AgentCreateFlow.test.tsx directly instead — roles/limits live on its
  // Safety step (reached by advancing through the flow), which this page's
  // openCreateForm() helper can no longer reach in one render since create
  // no longer opens the single-page drawer.

  it('renders supervisedActionKeys grouped by tool from the registry, only in act mode, and includes selections in the save body (wave 5 Part B, #3827)', async () => {
    const actAgent = { ...PARTNER_AGENT, supportedModes: ['off', 'shadow', 'act'] as const };
    const registry = [
      { key: 'manage_services:restart', toolName: 'manage_services', action: 'restart', note: 'Restarts a service.' },
      { key: 'manage_services:stop', toolName: 'manage_services', action: 'stop', note: 'Stops a service.' },
      { key: 'security_scan:quarantine', toolName: 'security_scan', action: 'quarantine', note: 'Quarantines a threat.' },
    ];
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/ai/agents/policy-decidable-keys') return Promise.resolve(json({ data: registry }));
      if (url === '/ai/agents/a1' && init?.method === 'PATCH') return Promise.resolve(json({ data: actAgent }));
      if (url.startsWith('/ai/agents/schedules')) return Promise.resolve(json({ data: [] }));
      if (url.startsWith('/ai/agents')) return Promise.resolve(json({ data: [actAgent] }));
      if (url === '/roles') return Promise.resolve(json({ data: [] }));
      return Promise.resolve(json({ data: [] }));
    });
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));

    // Not offered before the operator has selected act — matches the
    // existing act-warning gating pattern.
    expect(screen.queryByTestId('ai-agent-supervised-key-manage_services:restart')).toBeNull();

    fireEvent.click(await screen.findByTestId('ai-agent-mode-act'));

    expect(await screen.findByTestId('ai-agent-supervised-key-manage_services:restart')).toBeInTheDocument();
    expect(screen.getByTestId('ai-agent-supervised-key-manage_services:stop')).toBeInTheDocument();
    expect(screen.getByTestId('ai-agent-supervised-key-security_scan:quarantine')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('ai-agent-supervised-key-manage_services:restart'));
    fireEvent.click(screen.getByTestId('ai-agent-act-ack'));
    fireEvent.click(screen.getByTestId('ai-agent-save'));

    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH')).toBe(true),
    );
    const patch = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH');
    const body = JSON.parse((patch?.[1] as RequestInit).body as string);
    expect(body.actAssets).toEqual({ supervisedActionKeys: ['manage_services:restart'], scriptIds: [] });
  });

  it('surfaces the invalid_supervised_action_keys 422 body as structured, per-key issues (wave 5 Part B, #3827)', async () => {
    const actAgent = { ...PARTNER_AGENT, supportedModes: ['off', 'shadow', 'act'] as const };
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/ai/agents/policy-decidable-keys') return Promise.resolve(json({ data: [] }));
      if (url === '/ai/agents/a1' && init?.method === 'PATCH') {
        return Promise.resolve(
          json(
            {
              error: 'invalid_supervised_action_keys: bogus_key',
              code: 'invalid_supervised_action_keys',
              rejected: [{ key: 'bogus_key', reason: 'not registered in POLICY_DECIDABLE_TIER3' }],
            },
            false,
            422,
          ),
        );
      }
      if (url.startsWith('/ai/agents/schedules')) return Promise.resolve(json({ data: [] }));
      if (url.startsWith('/ai/agents')) return Promise.resolve(json({ data: [actAgent] }));
      if (url === '/roles') return Promise.resolve(json({ data: [] }));
      return Promise.resolve(json({ data: [] }));
    });
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(await screen.findByTestId('ai-agent-mode-act'));
    fireEvent.click(screen.getByTestId('ai-agent-act-ack'));
    fireEvent.click(screen.getByTestId('ai-agent-save'));

    await waitFor(() => expect(screen.getByTestId('ai-agent-issues')).toBeInTheDocument());
    expect(screen.getByText('bogus_key: not registered in POLICY_DECIDABLE_TIER3')).toBeInTheDocument();
  });

  it('says the policy-decidable action list could not be loaded rather than rendering an empty registry', async () => {
    const actAgent = { ...PARTNER_AGENT, supportedModes: ['off', 'shadow', 'act'] as const };
    fetchMock.mockImplementation((url: string) => {
      if (url === '/ai/agents/policy-decidable-keys') return Promise.resolve(json({ error: 'nope' }, false, 500));
      if (url.startsWith('/ai/agents/schedules')) return Promise.resolve(json({ data: [] }));
      if (url.startsWith('/ai/agents')) return Promise.resolve(json({ data: [actAgent] }));
      if (url === '/roles') return Promise.resolve(json({ data: [] }));
      return Promise.resolve(json({ data: [] }));
    });
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(await screen.findByTestId('ai-agent-mode-act'));

    expect(await screen.findByTestId('ai-agent-policy-keys-failed')).toBeInTheDocument();
  });

  it('asks for confirmation in a dialog that names what stops and what is kept, not a relabelled button', async () => {
    // The old ceremony was a label swap ("Disable" -> "Confirm disable") that
    // stayed armed indefinitely and never said what disabling actually does.
    // Disable is a kill switch on an agent that may be running scheduled
    // sweeps for every org, so it gets the same dialog ceremony as revoke.
    mockEndpoints();
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));

    fireEvent.click(await screen.findByTestId('ai-agent-disable'));
    expect(
      fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'DELETE'),
    ).toBe(false);

    // The consequence sentence, not just a second click.
    expect(await screen.findByText(/future runs stop/i)).toBeInTheDocument();
    expect(screen.getByText(/run history and evidence are kept/i)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('ai-agent-disable-confirm'));
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'DELETE'),
      ).toBe(true),
    );
  });

  it('cancelling the disable dialog leaves the agent alone', async () => {
    mockEndpoints();
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(await screen.findByTestId('ai-agent-disable'));

    // Scoped to the confirm dialog: the form's own Cancel button carries the
    // same label, so a bare getByText would be ambiguous.
    const dialog = (await screen.findByTestId('ai-agent-disable-confirm')).closest('[role="dialog"]');
    fireEvent.click(within(dialog as HTMLElement).getByText('Cancel'));
    await waitFor(() => expect(screen.queryByTestId('ai-agent-disable-confirm')).toBeNull());
    expect(
      fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'DELETE'),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// #4187 UI critique — the mode control, the first-run panel, and the drawer.
// ---------------------------------------------------------------------------

const ACT_AGENT = { ...PARTNER_AGENT, supportedModes: ['off', 'shadow', 'act'] as const };

/** The three-key policy registry every act-mode test below shares. */
const REGISTRY = [
  { key: 'manage_services:restart', toolName: 'manage_services', action: 'restart', note: 'Restarts a service.' },
  { key: 'manage_services:stop', toolName: 'manage_services', action: 'stop', note: 'Stops a service.' },
  { key: 'security_scan:quarantine', toolName: 'security_scan', action: 'quarantine', note: 'Quarantines a threat.' },
];

function mockActEndpoints(agent: unknown = ACT_AGENT, registry: unknown[] = REGISTRY) {
  fetchMock.mockImplementation((url: string, init?: RequestInit) => {
    if (url === '/ai/agents/policy-decidable-keys') return Promise.resolve(json({ data: registry }));
    if (url === '/ai/agents/a1' && init?.method === 'PATCH') return Promise.resolve(json({ data: agent }));
    if (url.startsWith('/ai/agents/schedules')) return Promise.resolve(json({ data: [] }));
    if (url.startsWith('/ai/agents')) return Promise.resolve(json({ data: [agent] }));
    if (url === '/roles') return Promise.resolve(json({ data: [] }));
    return Promise.resolve(json({ data: [] }));
  });
}

function lastPatchBody() {
  const patch = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH');
  return JSON.parse((patch?.[1] as RequestInit).body as string) as Record<string, unknown>;
}

describe('AiAgentsPage mode radiogroup (#4187 UI critique)', () => {
  it('renders mode as a three-option radiogroup whose selection reflects the stored mode', async () => {
    mockActEndpoints();
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));

    const group = await screen.findByTestId('ai-agent-mode');
    expect(group).toHaveAttribute('role', 'radiogroup');
    const radios = within(group).getAllByRole('radio');
    expect(radios).toHaveLength(3);
    // PARTNER_AGENT is stored as `shadow`.
    expect(screen.getByTestId('ai-agent-mode-shadow')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('ai-agent-mode-off')).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByTestId('ai-agent-mode-act')).toHaveAttribute('aria-checked', 'false');
    // Roving tabindex: exactly one tab stop, on the selected option.
    expect(radios.filter((radio) => radio.getAttribute('tabindex') === '0')).toHaveLength(1);
  });

  it('moves the selection with the arrow keys, wrapping at both ends', async () => {
    mockActEndpoints();
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));
    const group = await screen.findByTestId('ai-agent-mode');

    fireEvent.keyDown(group, { key: 'ArrowRight' });
    expect(screen.getByTestId('ai-agent-mode-act')).toHaveAttribute('aria-checked', 'true');

    // Wraps forward from the last option back to the first.
    fireEvent.keyDown(group, { key: 'ArrowRight' });
    expect(screen.getByTestId('ai-agent-mode-off')).toHaveAttribute('aria-checked', 'true');

    fireEvent.keyDown(group, { key: 'ArrowLeft' });
    expect(screen.getByTestId('ai-agent-mode-act')).toHaveAttribute('aria-checked', 'true');

    fireEvent.keyDown(group, { key: 'Home' });
    expect(screen.getByTestId('ai-agent-mode-off')).toHaveAttribute('aria-checked', 'true');
  });

  // Review fix (#4187 UI critique, P3): `onModeKeyDown` moves selection AND
  // is documented as moving focus (the roving-tabindex pattern requires
  // both), but nothing previously asserted the focus half — a regression
  // that moved selection without calling `.focus()` would have passed every
  // other test here.
  it('moves DOM focus together with the selection on every arrow/Home/End key, wrapping at both ends', async () => {
    mockActEndpoints();
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));
    const group = await screen.findByTestId('ai-agent-mode');

    fireEvent.keyDown(group, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(screen.getByTestId('ai-agent-mode-act'));

    // Wraps forward from the last option back to the first.
    fireEvent.keyDown(group, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(screen.getByTestId('ai-agent-mode-off'));

    // Wraps backward from the first option to the last.
    fireEvent.keyDown(group, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(screen.getByTestId('ai-agent-mode-act'));

    fireEvent.keyDown(group, { key: 'Home' });
    expect(document.activeElement).toBe(screen.getByTestId('ai-agent-mode-off'));

    fireEvent.keyDown(group, { key: 'End' });
    expect(document.activeElement).toBe(screen.getByTestId('ai-agent-mode-act'));
  });

  // Review fix (#4187 UI critique, P3): a stale row can have its CHECKED
  // option itself disabled — an agent saved while `act` was supported, whose
  // partner later lost act eligibility, still stores `mode: 'act'`. The old
  // `tabIndex={selected ? 0 : -1}` left every radio at -1 in that case,
  // making the whole group unreachable by keyboard (Tab skips it entirely).
  it('falls back the roving tab stop to the first ENABLED option when the checked option is itself disabled', async () => {
    const staleActAgent = { ...PARTNER_AGENT, mode: 'act' as const, supportedModes: ['off', 'shadow'] as const };
    mockEndpoints([staleActAgent]);
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));

    const group = await screen.findByTestId('ai-agent-mode');
    expect(screen.getByTestId('ai-agent-mode-act')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('ai-agent-mode-act')).toBeDisabled();

    const radios = within(group).getAllByRole('radio');
    expect(radios.filter((radio) => radio.getAttribute('tabindex') === '0')).toHaveLength(1);
    expect(screen.getByTestId('ai-agent-mode-off')).toHaveAttribute('tabindex', '0');
    expect(screen.getByTestId('ai-agent-mode-act')).toHaveAttribute('tabindex', '-1');
  });

  it('never lands on the act option with the arrow keys when the API does not support it', async () => {
    // `PARTNER_AGENT.supportedModes` is ['off','shadow'] — the disabled card
    // has to be skipped by the keyboard too, not just unclickable.
    mockEndpoints();
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));
    const group = await screen.findByTestId('ai-agent-mode');

    fireEvent.keyDown(group, { key: 'ArrowRight' });
    expect(screen.getByTestId('ai-agent-mode-off')).toHaveAttribute('aria-checked', 'true');
    fireEvent.keyDown(group, { key: 'End' });
    expect(screen.getByTestId('ai-agent-mode-shadow')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('ai-agent-mode-act')).toHaveAttribute('aria-checked', 'false');
  });

  // Review fix (#4187 UI critique, P2): the ORIGINAL Riley bug was that
  // leaving act only HID the fieldset while Save still submitted keys the
  // operator could no longer see. The FIRST fix over-corrected — it cleared
  // `supervisedActionKeys` from the draft on the way out of act, so an
  // act -> shadow -> act round trip silently lost a persisted grant list the
  // operator never touched. The keys now stay in the draft the whole time;
  // only the SAVE PAYLOAD omits them while the mode isn't act.
  it('keeps supervisedActionKeys in the draft across an act -> shadow -> act round trip, and omits them from Save only while not in act', async () => {
    mockActEndpoints();
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));

    fireEvent.click(await screen.findByTestId('ai-agent-mode-act'));
    fireEvent.click(await screen.findByTestId('ai-agent-supervised-key-manage_services:restart'));
    fireEvent.click(screen.getByTestId('ai-agent-act-ack'));
    expect(screen.getByTestId('ai-agent-supervised-key-manage_services:restart')).toBeChecked();

    fireEvent.click(screen.getByTestId('ai-agent-mode-shadow'));

    // Announced: Save will not carry these keys while the mode stays shadow.
    expect(await screen.findByTestId('ai-agent-act-keys-cleared')).toBeInTheDocument();
    // The acknowledgement still resets — a genuine re-entry into act must ask
    // again — but the KEY SELECTION itself is restored, not re-blanked.
    fireEvent.click(screen.getByTestId('ai-agent-mode-act'));
    expect(screen.getByTestId('ai-agent-act-ack')).not.toBeChecked();
    expect(screen.getByTestId('ai-agent-supervised-key-manage_services:restart')).toBeChecked();
    // Mounted unconditionally (see the dedicated test below) — back in act
    // mode there is nothing to omit, so the text is empty rather than absent.
    expect(screen.getByTestId('ai-agent-act-keys-cleared')).toHaveTextContent('');

    // Saving from shadow omits the keys even though the draft still holds
    // them — the draft is a form of "remembered while not in effect", never
    // wire truth for a mode that cannot use them.
    fireEvent.click(screen.getByTestId('ai-agent-mode-shadow'));
    fireEvent.click(screen.getByTestId('ai-agent-save'));

    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH')).toBe(true),
    );
    const body = lastPatchBody();
    expect(body.mode).toBe('shadow');
    expect(body.actAssets).toEqual({ supervisedActionKeys: [], scriptIds: [] });
  });

  it('does not claim keys will be omitted when there were none to omit', async () => {
    mockActEndpoints();
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));

    fireEvent.click(await screen.findByTestId('ai-agent-mode-act'));
    fireEvent.click(screen.getByTestId('ai-agent-mode-off'));

    // Review fix (#4187 UI critique, P3): the status region is now mounted
    // UNCONDITIONALLY (see the radiogroup test below) so a screen reader
    // hears the FIRST announcement too — an aria-live region only announces
    // changes to content that was already in the DOM when it changed. So
    // "not shown" is now "present with no text", not "absent".
    const status = screen.getByTestId('ai-agent-act-keys-cleared');
    expect(status).toHaveTextContent('');
  });

  // Review fix (#4187 UI critique, P3): `role="status"` mounted only once
  // there was something to say, so the FIRST thing it ever announced was
  // never heard — an aria-live region has to already be in the accessibility
  // tree before its content changes for assistive tech to pick up the
  // change. The element must always be there; only its text toggles.
  it('mounts the act-keys status region unconditionally, gating only its text', async () => {
    mockActEndpoints();
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));

    // Present even before act mode has ever been touched.
    const status = await screen.findByTestId('ai-agent-act-keys-cleared');
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toHaveTextContent('');

    fireEvent.click(await screen.findByTestId('ai-agent-mode-act'));
    fireEvent.click(screen.getByTestId('ai-agent-supervised-key-manage_services:restart'));
    fireEvent.click(screen.getByTestId('ai-agent-mode-shadow'));

    expect(screen.getByTestId('ai-agent-act-keys-cleared')).toHaveTextContent(/.+/);
  });

  it('explains that `enabled` and the mode are two gates', async () => {
    mockEndpoints();
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));

    expect(await screen.findByTestId('ai-agent-enabled-hint')).toBeInTheDocument();
  });
});

describe('AiAgentsPage first run and drawer (#4187 UI critique)', () => {
  it('replaces the bare "no agents" line with a first-run panel that opens the create form', async () => {
    mockEndpoints([]);
    render(<AiAgentsPage />);

    const empty = await screen.findByTestId('ai-agents-empty');
    // Every kind is named, so an operator learns what is on offer before
    // being asked to pick one.
    expect(within(empty).getByText('Alert triage')).toBeInTheDocument();
    expect(within(empty).getByText('Patching')).toBeInTheDocument();
    expect(within(empty).getByText('Help desk')).toBeInTheDocument();

    // The glossary is a two-column definition list ABOVE the CTA, not a
    // trailing paragraph under it.
    const glossary = within(empty).getByTestId('ai-agents-kind-glossary');
    expect(glossary.tagName).toBe('DL');

    // Only the help desk term carries the ai_helpdesk Beta badge.
    const badges = within(glossary).getAllByTestId(/^maturity-badge-/);
    expect(badges.map((el) => el.getAttribute('data-testid'))).toEqual(['maturity-badge-ai_helpdesk']);
    expect(badges[0].closest('dt')).toHaveTextContent(/^Help desk/);

    // One create affordance while the empty state is showing, not two.
    expect(screen.queryByTestId('ai-agent-create-button')).toBeNull();

    // Task 13 (#5051): clicking the panel's CTA now opens the guided create
    // flow full-width, in place of the list, rather than the drawer.
    fireEvent.click(within(empty).getByTestId('ai-agents-empty-create'));
    expect(await screen.findByTestId('agent-create-flow')).toBeInTheDocument();
    expect(screen.queryByTestId('ai-agents-empty')).toBeNull();
    // New agents start in the safe mode the panel actually names — shadow,
    // where the agent proposes and a person approves. The form used to
    // default to `off` while the panel said "start in shadow mode".
    // ("Start enabled" defaults to off, and the create-only footer note
    // saying so, are covered by AgentCreateFlow.test.tsx — the drawer's
    // `enabled` checkbox no longer exists on the guided flow's first step;
    // spec §4.6 step 4 owns that choice instead.)
    expect(screen.getByTestId('ai-agent-mode-shadow')).toHaveAttribute('aria-checked', 'true');
  });

  it('does not show the create-only "starts switched off" hint when editing', async () => {
    mockEndpoints([PARTNER_AGENT]);
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));

    await screen.findByTestId('ai-agent-enabled');
    expect(screen.queryByTestId('ai-agent-enabled-create-hint')).toBeNull();
    // The stored value is what an edit shows — PARTNER_AGENT is enabled.
    expect(screen.getByTestId('ai-agent-enabled')).toBeChecked();
  });

  it('opens the editor in a drawer and leaves the agent list on screen', async () => {
    mockEndpoints([PARTNER_AGENT, ORG_AGENT]);
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    expect(screen.queryByTestId('ai-agent-editor-drawer')).toBeNull();

    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));

    expect(await screen.findByTestId('ai-agent-editor-drawer')).toBeInTheDocument();
    // The list is what the inline editor used to push below the fold.
    expect(screen.getByTestId('ai-agents-list')).toBeInTheDocument();
    expect(screen.getByTestId('ai-agent-row-a2')).toBeInTheDocument();
  });
});

// P2-4 (#4191, Task 12) — the `ticketAutonomousWrites` org-row-only opt-in
// toggle. Same "org override only" posture as `anomalyEnabled` (never
// surfaced on the web form at all): the partner baseline's own value is
// never consulted in either direction (effectivePolicy.ts's merge), so a
// partner-wide row must never let an operator believe toggling it does
// anything.
//
// Review fix (#4191): ticket-triggered runs are admitted with
// `kind: 'helpdesk'` (ticketHelpdeskSubscriber.ts's `admitTriageRun`), and
// runService.ts resolves the effective policy off THAT kind — never
// `triage` (a different, scheduled-sweeps-only gate). Every fixture below
// is `helpdesk`-kind for that reason, EXCEPT the first test, which proves
// a `triage`-kind agent — the exact kind this toggle was originally
// (wrongly) gated on — never renders it at all.
describe('AiAgentsPage ticketAutonomousWrites toggle (P2-4, #4191)', () => {
  it('hides the toggle entirely for a triage-kind agent — ticket runs are admitted as helpdesk, never triage', async () => {
    mockEndpoints([PARTNER_AGENT]);
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));

    await screen.findByTestId('ai-agent-editor');
    expect(screen.queryByTestId('ai-agent-ticket-autonomous-writes')).toBeNull();
  });

  it('renders the toggle DISABLED for a partner-wide helpdesk agent — it can never take effect there', async () => {
    mockEndpoints([PARTNER_HELPDESK_AGENT]);
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a4'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a4'));

    const checkbox = await screen.findByTestId('ai-agent-ticket-autonomous-writes');
    expect(checkbox).toBeDisabled();
  });

  it('renders the toggle CHECKED when the stored org-owned helpdesk agent already opted in', async () => {
    const preset = {
      ...ORG_HELPDESK_AGENT,
      triggers: { alertSeverities: ['critical'], respectMaintenanceWindows: true, ticketAutonomousWrites: true },
    };
    mockEndpoints([preset]);
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a3'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a3'));

    const checkbox = await screen.findByTestId('ai-agent-ticket-autonomous-writes');
    expect(checkbox).not.toBeDisabled();
    expect(checkbox).toBeChecked();
  });

  it('round-trips a toggle flip through to the PATCH body for an org-owned helpdesk agent', async () => {
    const orgAgent = { ...ORG_HELPDESK_AGENT, supportedModes: ['off', 'shadow', 'act'] as const };
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/ai/agents/policy-decidable-keys') return Promise.resolve(json({ data: [] }));
      if (url === '/ai/agents/a3' && init?.method === 'PATCH') return Promise.resolve(json({ data: orgAgent }));
      if (url.startsWith('/ai/agents/schedules')) return Promise.resolve(json({ data: [] }));
      if (url.startsWith('/ai/agents')) return Promise.resolve(json({ data: [orgAgent] }));
      if (url === '/roles') return Promise.resolve(json({ data: [] }));
      return Promise.resolve(json({ data: [] }));
    });
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a3'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a3'));

    const checkbox = await screen.findByTestId('ai-agent-ticket-autonomous-writes');
    expect(checkbox).not.toBeChecked();
    fireEvent.click(checkbox);
    fireEvent.click(screen.getByTestId('ai-agent-save'));

    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH')).toBe(true),
    );
    const patch = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH');
    const body = JSON.parse((patch?.[1] as RequestInit).body as string);
    expect(body.triggers.ticketAutonomousWrites).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// #4187 UI critique round 2 — disable is a real kill switch with a way back,
// rows lead to their runs, and the page is deep-linkable.
// ---------------------------------------------------------------------------

const DISABLED_AGENT = {
  ...PARTNER_AGENT,
  id: 'a9',
  kind: 'patch' as const,
  name: 'Retired patcher',
  enabled: false,
  disabledAt: '2026-08-01T10:00:00.000Z',
};

/** Like `mockEndpoints`, but answers the re-enable POST too. */
function mockEnableEndpoints(agents: unknown[], enableResponse: () => Promise<Response>) {
  fetchMock.mockImplementation((url: string, init?: RequestInit) => {
    if (url === '/ai/agents/policy-decidable-keys') return Promise.resolve(json({ data: [] }));
    if (url.endsWith('/enable') && init?.method === 'POST') return enableResponse();
    if (url.startsWith('/ai/agents/schedules')) return Promise.resolve(json({ data: [] }));
    if (url.startsWith('/ai/agents')) return Promise.resolve(json({ data: agents }));
    if (url === '/roles') return Promise.resolve(json({ data: [] }));
    return Promise.resolve(json({ data: [] }));
  });
}

describe('AiAgentsPage disabled agents (#4187 UI critique)', () => {
  it('asks the list endpoint for disabled rows too', async () => {
    mockEndpoints([PARTNER_AGENT]);
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-row-a1'));
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('includeDisabled=1'))).toBe(true);
  });

  it('keeps a disabled agent out of the live list and offers it in a Disabled section', async () => {
    mockEndpoints([PARTNER_AGENT, DISABLED_AGENT]);
    render(<AiAgentsPage />);

    const list = await screen.findByTestId('ai-agents-list');
    expect(within(list).getByTestId('ai-agent-row-a1')).toBeInTheDocument();
    expect(within(list).queryByTestId('ai-agent-row-a9')).toBeNull();

    const section = screen.getByTestId('ai-agents-disabled-section');
    expect(within(section).getByTestId('ai-agent-disabled-row-a9')).toBeInTheDocument();
    // Collapsed by default — a retired agent must not compete with the live ones.
    expect(section).not.toHaveAttribute('open');
  });

  it('re-enables a disabled agent and reloads the list', async () => {
    mockEnableEndpoints([PARTNER_AGENT, DISABLED_AGENT], () =>
      Promise.resolve(json({ data: { ...DISABLED_AGENT, disabledAt: null } })));
    render(<AiAgentsPage />);

    await screen.findByTestId('ai-agents-disabled-section');
    fireEvent.click(screen.getByTestId('ai-agent-reenable-a9'));

    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([url, init]) =>
          String(url) === '/ai/agents/a9/enable' && (init as RequestInit | undefined)?.method === 'POST'),
      ).toBe(true),
    );
  });

  it('shows an all-disabled state, not the first-run panel, when every agent is disabled', async () => {
    // The first-run panel used to render whenever the LIVE list was empty, so
    // an operator who had just disabled their only agent was told "No agents
    // yet" while runs and a partner-wide schedule still existed.
    mockEndpoints([DISABLED_AGENT]);
    render(<AiAgentsPage />);

    expect(await screen.findByTestId('ai-agents-all-disabled')).toBeInTheDocument();
    expect(screen.queryByTestId('ai-agents-empty')).toBeNull();
    // The section is open, because it is the only thing on the page.
    expect(screen.getByTestId('ai-agents-disabled-section')).toHaveAttribute('open');
    // Same one-CTA-at-a-time rule as the first-run panel.
    expect(screen.queryByTestId('ai-agent-create-button')).toBeNull();
    expect(screen.getByTestId('ai-agents-all-disabled-create')).toBeInTheDocument();
  });
});

describe('AiAgentsPage row affordances (#4187 UI critique)', () => {
  it('links each row to that agent’s runs', async () => {
    mockEndpoints([PARTNER_AGENT]);
    render(<AiAgentsPage />);

    const link = await screen.findByTestId('ai-agent-runs-link-a1');
    expect(link).toHaveAttribute('href', '/ai-agents/runs#agent=a1');
  });

  it('shows the last run outcome when the list carries one', async () => {
    mockEndpoints([{ ...PARTNER_AGENT, lastRunAt: '2026-08-30T12:00:00.000Z', lastRunStatus: 'failed' }]);
    render(<AiAgentsPage />);

    const badge = await screen.findByTestId('ai-agent-lastrun-a1');
    expect(badge).toHaveTextContent('Failed');
  });

  it('says so plainly when an agent has never run', async () => {
    mockEndpoints([PARTNER_AGENT]);
    render(<AiAgentsPage />);

    expect(await screen.findByTestId('ai-agent-lastrun-a1')).toHaveTextContent('Never run');
  });

  it('renders the kind badge through the shared badge system, not a bespoke bg-muted pill', async () => {
    // Two idioms in one row (`span.rounded.bg-muted` beside `badgeClass`) read
    // as two different kinds of information; the muted pill also measured
    // 4.2:1 in light mode.
    mockEndpoints([PARTNER_AGENT]);
    render(<AiAgentsPage />);

    const kind = await screen.findByTestId('ai-agent-kind-badge-a1');
    expect(kind.className).toContain('rounded-full');
    expect(kind.className).toMatch(/dark:/);
    expect(kind.className).not.toContain('bg-muted');
  });
});

describe('AiAgentsPage deep link (#4187 UI critique)', () => {
  beforeEach(() => {
    window.location.hash = '';
  });

  it('opens the edit drawer for the agent named in the hash', async () => {
    window.location.hash = '#agent=a2';
    mockEndpoints([PARTNER_AGENT, ORG_AGENT]);
    render(<AiAgentsPage />);

    expect(await screen.findByTestId('ai-agent-editor-drawer')).toBeInTheDocument();
    expect(await screen.findByDisplayValue('Org patcher')).toBeInTheDocument();
  });

  it('ignores a hash naming an agent this session cannot see', async () => {
    window.location.hash = '#agent=nope';
    mockEndpoints([PARTNER_AGENT]);
    render(<AiAgentsPage />);

    await screen.findByTestId('ai-agent-row-a1');
    expect(screen.queryByTestId('ai-agent-editor-drawer')).toBeNull();
    expect(screen.getByTestId('ai-agents-linked-agent')).toHaveTextContent('The linked agent no longer exists, or you cannot see it.');
  });

  // Review finding 6: the list carries disabled rows (`includeDisabled=1`), so
  // a stale link could open the full editor on a soft-deleted agent — every
  // field live, Save pointed at a PATCH the server refuses outright.
  it('does not open the editor for a soft-deleted agent named in the hash', async () => {
    window.location.hash = `#agent=${DISABLED_AGENT.id}`;
    mockEndpoints([PARTNER_AGENT, DISABLED_AGENT]);
    render(<AiAgentsPage />);

    const section = await screen.findByTestId('ai-agents-disabled-section');
    expect(screen.queryByTestId('ai-agent-editor-drawer')).toBeNull();
    expect(screen.getByTestId('ai-agents-linked-agent')).toHaveTextContent(`The linked agent “${DISABLED_AGENT.name}” is disabled.`);
    expect(section).toHaveAttribute('open');
  });

  it('says nothing about a linked agent it can open', async () => {
    window.location.hash = '#agent=a2';
    mockEndpoints([PARTNER_AGENT, ORG_AGENT]);
    render(<AiAgentsPage />);
    await screen.findByTestId('ai-agent-editor-drawer');
    expect(screen.queryByTestId('ai-agents-linked-agent')).toBeNull();
  });

  // Same finding: the deep link is ONE-SHOT. The latch that stops every list
  // reload from re-opening the drawer also meant the hash stayed in the URL
  // forever — so closing the editor left a link that could never re-open it,
  // and a browser reload landed straight back on the drawer.
  it('clears the hash when the deep-linked editor is closed', async () => {
    window.location.hash = '#agent=a2';
    mockEndpoints([PARTNER_AGENT, ORG_AGENT]);
    render(<AiAgentsPage />);

    await screen.findByTestId('ai-agent-editor-drawer');
    fireEvent.click(screen.getByTestId('ai-agent-cancel'));

    await waitFor(() => expect(screen.queryByTestId('ai-agent-editor-drawer')).toBeNull());
    expect(window.location.hash).toBe('');
    // And it stays closed: clearing the applied-hash latch must not let the
    // effect immediately re-open what the operator just dismissed.
    await waitFor(() => screen.getByTestId('ai-agent-row-a2'));
    expect(screen.queryByTestId('ai-agent-editor-drawer')).toBeNull();
  });

  // Task 13 (#5051): the guided create flow and the edit drawer are mutually
  // exclusive. A hash change while the flow is open must not silently
  // discard the in-progress draft and pop the drawer open underneath/over it.
  it('does not mount the edit drawer for a hash change while the create flow is open', async () => {
    mockEndpoints([PARTNER_AGENT, ORG_AGENT]);
    render(<AiAgentsPage />);

    await screen.findByTestId('ai-agents-list');
    fireEvent.click(screen.getByTestId('ai-agent-create-button'));
    await screen.findByTestId('agent-create-flow');

    window.location.hash = '#agent=a2';
    window.dispatchEvent(new HashChangeEvent('hashchange'));

    expect(screen.queryByTestId('ai-agent-editor-drawer')).toBeNull();
    expect(screen.getByTestId('agent-create-flow')).toBeInTheDocument();
  });
});

describe('AiAgentsPage re-enable (#4187 UI critique round 2)', () => {
  // Review finding 5: `enablingId` is read from the render that produced the
  // handler, so it is still null on the second half of a double-click — the
  // same failure ConfirmDialog's own latch comment documents. Two POSTs, and
  // the second 409s `agent_not_disabled` on the row the first just restored,
  // so the operator gets a success toast AND an error toast.
  it('fires exactly one POST for a double-clicked Re-enable', async () => {
    let resolveEnable: (value: Response) => void = () => {};
    mockEnableEndpoints([PARTNER_AGENT, DISABLED_AGENT], () =>
      new Promise<Response>((resolve) => { resolveEnable = resolve; }));
    render(<AiAgentsPage />);

    await screen.findByTestId('ai-agents-disabled-section');
    const button = screen.getByTestId('ai-agent-reenable-a9');
    // Raw dispatches inside ONE act scope, not two `fireEvent.click`s: RTL
    // flushes React between fireEvents, which hands the second click a
    // freshly-rendered handler and so cannot reproduce a double-click at all.
    // A real double-click runs both handlers off the SAME render — where
    // `enablingId` is still null and `disabled={enablingId !== null}` is still
    // false — which is exactly what the ref latch is for.
    await act(async () => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const enableCalls = () => fetchMock.mock.calls.filter(
      ([url, init]) => String(url) === '/ai/agents/a9/enable' && (init as RequestInit | undefined)?.method === 'POST',
    );
    await waitFor(() => expect(enableCalls()).toHaveLength(1));
    resolveEnable(json({ data: { ...DISABLED_AGENT, disabledAt: null } }));
    await waitFor(() => expect(enableCalls()).toHaveLength(1));
  });
});

describe('AiAgentForm act card, roles and schedule drafts (#4187 UI critique)', () => {
  it('marks the selected Act card with a warning ring, not the same primary ring as Off/Shadow', async () => {
    mockActEndpoints();
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));

    const act = await screen.findByTestId('ai-agent-mode-act');
    const shadow = screen.getByTestId('ai-agent-mode-shadow');
    expect(shadow.className).toContain('ring-primary');

    fireEvent.click(act);
    expect(act).toHaveAttribute('aria-checked', 'true');
    expect(act.className).toContain('ring-warning-strong');
    expect(act.className).not.toContain('ring-primary');
  });

  it('groups notification roles under Partner and Organization', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url === '/ai/agents/policy-decidable-keys') return Promise.resolve(json({ data: [] }));
      if (url.startsWith('/ai/agents/schedules')) return Promise.resolve(json({ data: [] }));
      if (url.startsWith('/ai/agents')) return Promise.resolve(json({ data: [PARTNER_AGENT] }));
      if (url === '/roles') {
        return Promise.resolve(json({
          data: [
            { id: 'r-1', name: 'Partner Admin', scope: 'partner' },
            { id: 'r-2', name: 'Org Admin', scope: 'organization' },
            { id: 'r-3', name: 'Partner Tech', scope: 'partner' },
          ],
        }));
      }
      return Promise.resolve(json({ data: [] }));
    });
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));

    const partnerGroup = await screen.findByTestId('ai-agent-roles-partner');
    const orgGroup = screen.getByTestId('ai-agent-roles-organization');
    expect(within(partnerGroup).getByTestId('ai-agent-role-r-1')).toBeInTheDocument();
    expect(within(partnerGroup).getByTestId('ai-agent-role-r-3')).toBeInTheDocument();
    expect(within(orgGroup).getByTestId('ai-agent-role-r-2')).toBeInTheDocument();
    // Every control survives the regrouping.
    expect(screen.getAllByTestId(/^ai-agent-role-/)).toHaveLength(3);
  });

  /** Opens agent a1's editor and dirties its schedule draft. */
  async function openDirtySchedule(): Promise<void> {
    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(await screen.findByTestId('ai-agent-schedule-add'));
    expect(await screen.findByTestId('ai-agent-schedule-editor')).toBeInTheDocument();
    // Review finding 3: OPENING the editor is not an edit. Dirty is the first
    // field CHANGE, so this is what actually arms the guard.
    fireEvent.change(screen.getByTestId('ai-agent-schedule-cron'), { target: { value: '0 * * * *' } });
    await screen.findByTestId('ai-agent-schedule-dirty');
  }

  it('blocks the outer Save while an edited schedule draft is unsaved', async () => {
    mockEndpoints([PARTNER_AGENT]);
    render(<AiAgentsPage />);
    await openDirtySchedule();

    fireEvent.click(screen.getByTestId('ai-agent-save'));
    expect(
      fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH'),
    ).toBe(false);

    // Cancelling the schedule draft clears the block.
    fireEvent.click(screen.getByTestId('ai-agent-schedule-cancel'));
    await waitFor(() => expect(screen.queryByTestId('ai-agent-schedule-dirty')).toBeNull());
    expect(screen.getByTestId('ai-agent-save')).not.toBeDisabled();
  });

  // Review finding 3: `hasDraft = draft !== null` latched the parent dirty the
  // moment the editor opened, so merely LOOKING at a schedule wedged the
  // agent's own Save and (before finding 2) its Cancel too.
  it('does not treat an opened-but-untouched schedule draft as unsaved work', async () => {
    mockEndpoints([PARTNER_AGENT]);
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(await screen.findByTestId('ai-agent-schedule-add'));
    expect(await screen.findByTestId('ai-agent-schedule-editor')).toBeInTheDocument();

    expect(screen.queryByTestId('ai-agent-schedule-dirty')).toBeNull();
    expect(screen.getByTestId('ai-agent-save')).not.toBeDisabled();
  });
});

describe('AiAgentsPage unsaved-schedule close guard (#4187 UI critique round 2)', () => {
  /** Opens agent a1's editor and dirties its schedule draft. */
  async function openDirtySchedule(): Promise<void> {
    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(await screen.findByTestId('ai-agent-schedule-add'));
    fireEvent.change(await screen.findByTestId('ai-agent-schedule-cron'), { target: { value: '0 * * * *' } });
    await screen.findByTestId('ai-agent-schedule-dirty');
  }

  // Review finding 2: the guard disabled the form's own Cancel button and
  // nothing else, so Escape, the drawer's X and a backdrop click all threw the
  // unsaved schedule away without a word — the loudest affordance was the one
  // blocked, the reflexive ones were not.
  it('ignores Escape and the drawer X while a schedule draft is unsaved', async () => {
    mockEndpoints([PARTNER_AGENT]);
    render(<AiAgentsPage />);
    await openDirtySchedule();

    fireEvent.keyDown(screen.getByTestId('ai-agent-editor-drawer'), { key: 'Escape' });
    expect(screen.getByTestId('ai-agent-editor-drawer')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('ai-agent-editor-drawer-close'));
    expect(screen.getByTestId('ai-agent-editor-drawer')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('ai-agent-editor-drawer-backdrop'));
    expect(screen.getByTestId('ai-agent-editor-drawer')).toBeInTheDocument();

    // And the drawer says why, in a described-by node rather than a tooltip.
    expect(screen.getByTestId('ai-agent-editor-drawer-close-blocked')).toBeInTheDocument();
  });

  // Cancel is the deliberate exit, so it must WORK — it just has to ask first.
  it('asks before discarding an unsaved schedule, then closes on confirm', async () => {
    mockEndpoints([PARTNER_AGENT]);
    render(<AiAgentsPage />);
    await openDirtySchedule();

    const cancel = screen.getByTestId('ai-agent-cancel');
    expect(cancel).not.toBeDisabled();
    fireEvent.click(cancel);

    // Still open — the click opened a confirmation, it did not discard.
    expect(screen.getByTestId('ai-agent-editor-drawer')).toBeInTheDocument();
    fireEvent.click(await screen.findByTestId('ai-agent-discard-schedule-confirm'));

    await waitFor(() => expect(screen.queryByTestId('ai-agent-editor-drawer')).toBeNull());
  });

  it('keeps the editor open when the discard prompt is dismissed', async () => {
    mockEndpoints([PARTNER_AGENT]);
    render(<AiAgentsPage />);
    await openDirtySchedule();

    fireEvent.click(screen.getByTestId('ai-agent-cancel'));
    // Scoped to the dialog's own footer: "Cancel" is also the form's and the
    // schedule editor's button label.
    const confirm = await screen.findByTestId('ai-agent-discard-schedule-confirm');
    fireEvent.click(within(confirm.parentElement!).getByRole('button', { name: 'Cancel' }));

    expect(screen.getByTestId('ai-agent-editor-drawer')).toBeInTheDocument();
    expect(screen.getByTestId('ai-agent-schedule-editor')).toBeInTheDocument();
  });

  it('asks before Cancel discards an edited agent, and blocks the other ways out with the reason', async () => {
    mockEndpoints([PARTNER_AGENT]);
    render(<AiAgentsPage />);
    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));
    const name = await screen.findByTestId('ai-agent-name');
    const stored = (name as HTMLInputElement).value;
    fireEvent.change(name, { target: { value: 'Night watch' } });

    fireEvent.keyDown(screen.getByTestId('ai-agent-editor-drawer'), { key: 'Escape' });
    fireEvent.click(screen.getByTestId('ai-agent-editor-drawer-backdrop'));
    expect(screen.getByTestId('ai-agent-name')).toHaveValue('Night watch');
    expect(screen.getByTestId('ai-agent-editor-drawer-close-blocked')).toHaveTextContent('agent');
    const leave = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leave);
    expect(leave.defaultPrevented).toBe(true);
    // The agent's own Save is what the edit is for: it stays live.
    expect(screen.getByTestId('ai-agent-save')).not.toBeDisabled();

    // Taking the edit back leaves nothing to ask about.
    fireEvent.change(name, { target: { value: stored } });
    expect(screen.queryByTestId('ai-agent-editor-drawer-close-blocked')).toBeNull();

    fireEvent.change(name, { target: { value: 'Night watch' } });
    fireEvent.click(screen.getByTestId('ai-agent-cancel'));
    expect(screen.getByTestId('ai-agent-editor-drawer')).toBeInTheDocument();
    fireEvent.click(await screen.findByTestId('ai-agent-discard-confirm'));
    await waitFor(() => expect(screen.queryByTestId('ai-agent-editor-drawer')).toBeNull());
  });

  it('a link to another agent does not take the place of an edited one, then or later', async () => {
    mockEndpoints([PARTNER_AGENT, { ...PARTNER_AGENT, id: 'a2', name: 'Second agent' }]);
    render(<AiAgentsPage />);
    fireEvent.click(await screen.findByTestId('ai-agent-edit-a1'));
    const name = await screen.findByTestId('ai-agent-name');
    const stored = (name as HTMLInputElement).value;
    fireEvent.change(name, { target: { value: 'Night watch' } });
    window.history.replaceState(null, '', '#agent=a2');
    act(() => { window.dispatchEvent(new HashChangeEvent('hashchange')); });
    expect(screen.getByTestId('ai-agent-name')).toHaveValue('Night watch');
    fireEvent.change(name, { target: { value: stored } });
    expect(screen.getByTestId('ai-agent-name')).toHaveValue(stored);
    window.history.replaceState(null, '', window.location.pathname);
  });

  it('closes straight away when nothing is unsaved', async () => {
    mockEndpoints([PARTNER_AGENT]);
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));
    await screen.findByTestId('ai-agent-editor-drawer');

    fireEvent.click(screen.getByTestId('ai-agent-cancel'));
    await waitFor(() => expect(screen.queryByTestId('ai-agent-editor-drawer')).toBeNull());
  });
});

describe('AiAgentsPage mode roving contract and disable focus (#4187 UI critique round 2)', () => {
  // Review finding 4: `onModeKeyDown` derived its starting index from
  // `draft.mode`, not from the option that actually had focus. Focus on Off
  // with Shadow selected therefore made ArrowRight jump to ACT — the one card
  // that authorizes unattended changes on a customer machine — while the user
  // was looking at the card before Shadow.
  it('moves selection from the FOCUSED option, not from the stored mode', async () => {
    mockActEndpoints();
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));

    // PARTNER_AGENT is stored as `shadow`; focus the option BEFORE it.
    const off = await screen.findByTestId('ai-agent-mode-off');
    off.focus();
    fireEvent.keyDown(off, { key: 'ArrowRight' });

    expect(screen.getByTestId('ai-agent-mode-shadow')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('ai-agent-mode-act')).toHaveAttribute('aria-checked', 'false');
  });

  // Review finding 7: the dialog was torn down synchronously on confirm, so
  // its focus-restore fired at a Disable button that the same click had just
  // disabled — `.focus()` on a disabled button is a no-op and focus fell to
  // <body>, dropping the keyboard user out of the drawer mid-action.
  it('keeps the confirmation mounted while the disable is in flight', async () => {
    let resolveDelete: (value: Response) => void = () => {};
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/ai/agents/policy-decidable-keys') return Promise.resolve(json({ data: [] }));
      if (init?.method === 'DELETE') return new Promise<Response>((resolve) => { resolveDelete = resolve; });
      if (url.startsWith('/ai/agents/schedules')) return Promise.resolve(json({ data: [] }));
      if (url.startsWith('/ai/agents')) return Promise.resolve(json({ data: [PARTNER_AGENT] }));
      return Promise.resolve(json({ data: [] }));
    });
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    // Focused explicitly: `fireEvent.click` does not move focus in jsdom, and
    // the drawer captures `document.activeElement` as its restore target — so
    // without this there is nothing for the restore to aim at and the last
    // assertion would fail for a reason that has nothing to do with the fix.
    screen.getByTestId('ai-agent-edit-a1').focus();
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(await screen.findByTestId('ai-agent-disable'));

    const confirm = await screen.findByTestId('ai-agent-disable-confirm');
    fireEvent.click(confirm);

    // In flight: the dialog is STILL MOUNTED, showing its own progress state.
    // It used to be torn down on the first line of the handler.
    expect(screen.getByTestId('ai-agent-disable-confirm')).toBeInTheDocument();
    expect(screen.getByTestId('ai-agent-disable-confirm')).toHaveTextContent('Processing');

    resolveDelete(json({ data: { ...PARTNER_AGENT, disabledAt: '2026-09-02T00:00:00.000Z' } }));
    await waitFor(() => expect(screen.queryByTestId('ai-agent-disable-confirm')).toBeNull());

    // And when everything unwinds, focus lands on a LIVE element — the row's
    // Edit button, the drawer's own captured trigger. The old ordering had the
    // dialog restore focus to a Disable button that `saving` had just
    // disabled, which is a no-op, so the keyboard user ended up on <body>.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('ai-agent-edit-a1')));
  });
});

// ---------------------------------------------------------------------------
// #4187 UI critique 3 — the running-state badge, the findings-to-review
// badge, the all-disabled CTA, and the shared PageHeader.
// ---------------------------------------------------------------------------

describe('AiAgentsPage running-state badge (#4187 UI critique 3)', () => {
  it('never labels the on/off switch "Enabled"/"Disabled" — that is the Disabled SECTION\'s own name', async () => {
    mockEndpoints([{ ...PARTNER_AGENT, enabled: false }]);
    render(<AiAgentsPage />);

    const badge = await screen.findByTestId('ai-agent-running-badge-a1');
    expect(badge).toHaveTextContent('Not running');
    expect(badge).not.toHaveTextContent('Disabled');
  });

  it('labels a live, running agent "Running"', async () => {
    mockEndpoints([PARTNER_AGENT]);
    render(<AiAgentsPage />);

    expect(await screen.findByTestId('ai-agent-running-badge-a1')).toHaveTextContent('Running');
  });

  // Paper cut 22 (2026-09-19 sweep): when the row's own on/off badge and the
  // last-run outcome badge both read "Running" (an enabled agent with an
  // in-flight run), the row printed "Running | Running" with nothing visibly
  // distinguishing the two concepts — only an aria-label told them apart.
  it('visibly labels the on/off badge and the last-run badge when both happen to read "Running"', async () => {
    mockEndpoints([{
      ...PARTNER_AGENT,
      lastRunAt: '2026-08-30T12:00:00.000Z',
      lastRunStatus: 'running',
    }]);
    render(<AiAgentsPage />);

    const row = await screen.findByTestId('ai-agent-row-a1');
    expect(within(row).getByTestId('ai-agent-running-badge-a1')).toHaveTextContent('Running');
    expect(within(row).getByTestId('ai-agent-lastrun-a1')).toHaveTextContent('Running');

    // A sighted user must see two DIFFERENT visible labels next to the two
    // "Running" badges, not just an aria-label a screen reader alone hears.
    const runningLabel = within(row).getByTestId('ai-agent-running-badge-label-a1');
    const lastRunLabel = within(row).getByTestId('ai-agent-lastrun-badge-label-a1');
    expect(runningLabel).toBeVisible();
    expect(lastRunLabel).toBeVisible();
    expect(runningLabel.textContent).not.toBe(lastRunLabel.textContent);
  });

  it('shows a one-time "switched off, review its policy" note on the row a Re-enable just restored', async () => {
    // A STATEFUL mock, unlike `mockEnableEndpoints` (whose list fetch always
    // replays the same static fixture): the reload `reenable()` triggers
    // after a successful POST has to actually observe the row having moved
    // out of `disabledAt`, or this test could not tell the note apart from
    // one that just never goes away.
    let stored: Array<Record<string, unknown>> = [PARTNER_AGENT, DISABLED_AGENT];
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/ai/agents/policy-decidable-keys') return Promise.resolve(json({ data: [] }));
      if (url === '/ai/agents/a9/enable' && init?.method === 'POST') {
        stored = stored.map((row) => (row.id === 'a9' ? { ...row, disabledAt: null } : row));
        return Promise.resolve(json({ data: stored.find((row) => row.id === 'a9') }));
      }
      if (url.startsWith('/ai/agents/schedules')) return Promise.resolve(json({ data: [] }));
      if (url.startsWith('/ai/agents')) return Promise.resolve(json({ data: stored }));
      if (url === '/roles') return Promise.resolve(json({ data: [] }));
      return Promise.resolve(json({ data: [] }));
    });
    render(<AiAgentsPage />);

    await screen.findByTestId('ai-agents-disabled-section');
    fireEvent.click(screen.getByTestId('ai-agent-reenable-a9'));

    // The restored row moves into the live list — enabled: false, per the
    // dialog's own promise ("it comes back switched off") — and carries the note.
    const note = await screen.findByTestId('ai-agent-reenabled-note-a9');
    expect(note).toHaveTextContent('Restored, switched off. Review its policy, then turn it on.');
    expect(within(await screen.findByTestId('ai-agents-list')).getByTestId('ai-agent-row-a9')).toBeInTheDocument();

    // Dismissed by the next state change — opening the editor.
    fireEvent.click(screen.getByTestId('ai-agent-edit-a9'));
    await waitFor(() => expect(screen.queryByTestId('ai-agent-reenabled-note-a9')).toBeNull());
  });
});

describe('AiAgentsPage findings-to-review badge (#4187 UI critique 3, P0)', () => {
  const LAST_RUN = {
    lastRunAt: '2026-08-30T12:00:00.000Z',
    lastRunStatus: 'completed' as const,
    lastRunFindingsToReview: 3,
    lastRunId: 'run-9',
    lastRunOrgId: 'org-1',
  };

  it('opens the run itself from the findings and from the last run', async () => {
    mockEndpoints([{ ...PARTNER_AGENT, ...LAST_RUN }]);
    render(<AiAgentsPage />);

    expect(await screen.findByRole('link', { name: '3 findings to review' })).toHaveAttribute('href', '/ai-agents/runs/run-9');
    expect(screen.getByRole('link', { name: /^Last run / })).toHaveAttribute('href', '/ai-agents/runs/run-9');
  });

  it('names the organization of the run while the header names another one', async () => {
    orgState.current = {
      ...orgState.current,
      currentOrgId: 'org-2',
      allOrgs: false,
      organizations: [{ id: 'org-1', name: 'Acme' }, { id: 'org-2', name: 'Globex' }],
    };
    mockEndpoints([{ ...PARTNER_AGENT, ...LAST_RUN }]);
    render(<AiAgentsPage />);

    expect(await screen.findByTestId('ai-agent-lastrun-org-a1')).toHaveTextContent('Acme');
    expect(screen.getByRole('link', { name: '3 findings to review' })).toHaveAttribute('href', '/ai-agents/runs/run-9');
  });

  it('names no organization where the header or the row names it already', async () => {
    orgState.current = { ...orgState.current, currentOrgId: 'org-1', allOrgs: false };
    mockEndpoints([{ ...PARTNER_AGENT, ...LAST_RUN }]);
    const { unmount } = render(<AiAgentsPage />);
    await screen.findByTestId('ai-agent-lastrun-a1');
    expect(screen.queryByTestId('ai-agent-lastrun-org-a1')).toBeNull();
    unmount();

    orgState.current = { ...orgState.current, currentOrgId: null, allOrgs: true };
    mockEndpoints([{ ...ORG_AGENT, ...LAST_RUN }]);
    render(<AiAgentsPage />);
    await screen.findByTestId('ai-agent-lastrun-a2');
    expect(screen.queryByTestId('ai-agent-lastrun-org-a2')).toBeNull();
  });

  it('says "Blocked" for a last run that was blocked', async () => {
    mockEndpoints([{ ...PARTNER_AGENT, ...LAST_RUN, lastRunStatus: 'blocked' }]);
    render(<AiAgentsPage />);

    expect(await screen.findByLabelText('Last run outcome: Blocked')).toHaveTextContent(/^Blocked$/);
  });

  it('keeps the link to the agent\'s runs when the server names no run', async () => {
    mockEndpoints([{
      ...PARTNER_AGENT,
      lastRunAt: '2026-08-30T12:00:00.000Z',
      lastRunStatus: 'completed',
      lastRunFindingsToReview: 3,
    }]);
    render(<AiAgentsPage />);

    const badge = await screen.findByTestId('ai-agent-findings-badge-a1');
    expect(badge).toHaveTextContent('3 findings to review');
    expect(badge).toHaveAttribute('href', '/ai-agents/runs#agent=a1');
  });

  it('does not render the badge when there is nothing left to review', async () => {
    mockEndpoints([{
      ...PARTNER_AGENT,
      lastRunAt: '2026-08-30T12:00:00.000Z',
      lastRunStatus: 'completed',
      lastRunFindingsToReview: 0,
    }]);
    render(<AiAgentsPage />);

    await screen.findByTestId('ai-agent-lastrun-a1');
    expect(screen.queryByTestId('ai-agent-findings-badge-a1')).toBeNull();
  });

  it('does not render the badge when the list DTO carries no findings count at all', async () => {
    mockEndpoints([PARTNER_AGENT]);
    render(<AiAgentsPage />);

    await screen.findByTestId('ai-agent-lastrun-a1');
    expect(screen.queryByTestId('ai-agent-findings-badge-a1')).toBeNull();
  });
});

// #13236 W2 (T2.13) — the API counts, per list row, the operations of
// capabilities the operator chose in full that the agent does not hold
// (`ungrantedOperationCount`; null = not computed). The row says so.
describe('AiAgentsPage ungranted operations badge (#13236 W2)', () => {
  it('a row with ungrantedOperationCount 2 reads exactly "2 ungranted operations to review"', async () => {
    mockEndpoints([{ ...PARTNER_AGENT, toolCapabilitiesChosen: ['tickets'], ungrantedOperationCount: 2 }]);
    render(<AiAgentsPage />);

    const badge = await screen.findByTestId('ai-agent-ungranted-ops-badge-a1');
    expect(badge.textContent).toBe('2 ungranted operations to review');
    expect(within(screen.getByTestId('ai-agent-row-a1')).getByTestId('ai-agent-ungranted-ops-badge-a1')).toBe(badge);
  });

  it('a row with ungrantedOperationCount 1 uses the singular', async () => {
    mockEndpoints([{ ...ORG_AGENT, hasPartnerBaseline: true, ungrantedOperationCount: 1 }]);
    render(<AiAgentsPage />);
    expect((await screen.findByTestId('ai-agent-ungranted-ops-badge-a2')).textContent).toBe('1 ungranted operation to review');
  });

  it.each([
    ['0', { ungrantedOperationCount: 0 }],
    ['null', { ungrantedOperationCount: null }],
    ['absent', {}],
  ])('no badge when the count is %s', async (_label, extra) => {
    mockEndpoints([{ ...PARTNER_AGENT, ...extra }]);
    render(<AiAgentsPage />);
    await screen.findByTestId('ai-agent-row-a1');
    expect(screen.queryByTestId('ai-agent-ungranted-ops-badge-a1')).toBeNull();
  });
});

describe('AiAgentsPage all-disabled primary CTA (#4187 UI critique 3)', () => {
  it('focuses the first Re-enable button rather than pointing straight at "New agent"', async () => {
    mockEndpoints([DISABLED_AGENT]);
    render(<AiAgentsPage />);

    await screen.findByTestId('ai-agents-all-disabled');
    fireEvent.click(screen.getByTestId('ai-agents-all-disabled-reenable'));

    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('ai-agent-reenable-a9')));
    // "New agent" is still offered, as the secondary action.
    expect(screen.getByTestId('ai-agents-all-disabled-create')).toBeInTheDocument();
  });
});

describe('AiAgentsPage header (#4187 UI critique 3)', () => {
  it('renders the page title through the shared PageHeader', async () => {
    mockEndpoints([PARTNER_AGENT]);
    render(<AiAgentsPage />);

    const header = await screen.findByTestId('ai-agents-page-header');
    expect(within(header).getByRole('heading', { level: 1, name: 'AI Agents' })).toBeInTheDocument();
  });
});

// Task 13 (#5051): the guided create flow replaces the drawer for CREATE;
// EDIT is unaffected. The flow's own step navigation, validation gates and
// POST body are covered by AgentCreateFlow.test.tsx directly — this is the
// page-wiring contract only.
describe('AiAgentsPage create/edit wiring (Task 13, #5051)', () => {
  it('"New agent" opens the guided create flow in place of the list, and Cancel returns to it', async () => {
    mockEndpoints([PARTNER_AGENT]);
    render(<AiAgentsPage />);

    await waitFor(() => expect(screen.queryByTestId('ai-agents-loading')).toBeNull());
    expect(screen.queryByTestId('agent-create-flow')).toBeNull();
    expect(screen.getByTestId('ai-agents-list')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('ai-agent-create-button'));
    expect(await screen.findByTestId('agent-create-flow')).toBeInTheDocument();
    // The list — and the header's own create button — are gone while the
    // flow is open, not merely hidden behind it.
    expect(screen.queryByTestId('ai-agents-list')).toBeNull();
    expect(screen.queryByTestId('ai-agent-create-button')).toBeNull();

    fireEvent.click(screen.getByTestId('agent-create-flow-cancel'));
    await waitFor(() => expect(screen.queryByTestId('agent-create-flow')).toBeNull());
    expect(screen.getByTestId('ai-agents-list')).toBeInTheDocument();
  });

  it.each(['at once', 'after the question about what was typed'])('Cancel %s puts the focus on the heading of the page', async (how) => {
    mockEndpoints([PARTNER_AGENT]);
    const user = userEvent.setup();
    render(<AiAgentsPage />);
    await user.click(await screen.findByTestId('ai-agent-create-button'));
    if (how !== 'at once') await user.type(await screen.findByTestId('ai-agent-name'), 'Night watch');
    await user.click(await screen.findByTestId('agent-create-flow-cancel'));
    if (how !== 'at once') await user.click(await screen.findByTestId('agent-create-flow-discard-confirm'));

    await waitFor(() => expect(screen.queryByTestId('agent-create-flow')).toBeNull());
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveFocus());
  });

  it('Edit still opens AiAgentForm in the Drawer, never the guided flow', async () => {
    mockEndpoints([PARTNER_AGENT]);
    render(<AiAgentsPage />);

    await waitFor(() => screen.getByTestId('ai-agent-edit-a1'));
    fireEvent.click(screen.getByTestId('ai-agent-edit-a1'));

    expect(await screen.findByTestId('ai-agent-editor-drawer')).toBeInTheDocument();
    expect(screen.getByTestId('ai-agent-editor')).toBeInTheDocument();
    expect(screen.queryByTestId('agent-create-flow')).toBeNull();
  });

  it('reloads the list and highlights the new row once the flow reports a created agent', async () => {
    const created = { ...PARTNER_AGENT, id: 'new-agent', kind: 'patch' as const, name: 'New patch bot' };
    let listCall = 0;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/ai/agents/policy-decidable-keys') return Promise.resolve(json({ data: [] }));
      if (url === '/ai/agents/tool-catalog') return Promise.resolve(json({ data: null }));
      if (url.startsWith('/ai/agents/ceiling')) return Promise.resolve(json({ data: null }));
      if (url.startsWith('/ai/agents/schedules')) return Promise.resolve(json({ data: [] }));
      if (url === '/ai/agents' && init?.method === 'POST') return Promise.resolve(json({ data: created }, true, 201));
      if (url.startsWith('/ai/agents')) {
        listCall += 1;
        return Promise.resolve(json({ data: listCall === 1 ? [PARTNER_AGENT] : [PARTNER_AGENT, created] }));
      }
      if (url === '/roles') return Promise.resolve(json({ data: [] }));
      return Promise.resolve(json({ data: [] }));
    });
    render(<AiAgentsPage />);

    await waitFor(() => expect(screen.queryByTestId('ai-agents-loading')).toBeNull());
    fireEvent.click(screen.getByTestId('ai-agent-create-button'));
    await screen.findByTestId('agent-create-flow');

    fireEvent.change(await screen.findByTestId('ai-agent-name'), { target: { value: 'New patch bot' } });
    fireEvent.click(screen.getByTestId('ai-agent-kind-card-patch'));
    fireEvent.click(screen.getByTestId('agent-create-flow-next')); // Purpose -> What it does
    fireEvent.click(screen.getByTestId('agent-create-flow-next')); // What it does -> Safety
    fireEvent.click(screen.getByTestId('agent-create-flow-next')); // Safety -> Review
    const create = await screen.findByTestId('agent-create-flow-create');
    create.focus();
    fireEvent.click(create);

    await waitFor(() => expect(screen.queryByTestId('agent-create-flow')).toBeNull());
    expect(await screen.findByTestId('ai-agent-row-new-agent')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveFocus());
  });
});

/**
 * #5380 — on US prod two agents read "Running" for hours while
 * `BREEZE_AI_AGENTS_ENABLED` was unset, so every trigger was a silent no-op
 * and there was nothing to watch. The badge reported a config bit; the page
 * had no idea whether the subsystem was even on.
 */
describe('AiAgentsPage — subsystem disabled (#5380)', () => {
  const SYSTEM_OFF = {
    enabled: false,
    envFlagEnabled: false,
    envFlagName: 'BREEZE_AI_AGENTS_ENABLED',
    killSwitchEngaged: false,
    skips: null,
  };

  it('shows no subsystem banner when the subsystem is enabled', async () => {
    mockEndpoints([PARTNER_AGENT]);
    render(<AiAgentsPage />);

    await screen.findByTestId('ai-agents-list');
    expect(screen.queryByTestId('ai-agents-subsystem-disabled')).toBeNull();
  });

  it('banners the disabled subsystem and names the env var a self-hoster must set', async () => {
    mockEndpoints([PARTNER_AGENT], SYSTEM_OFF);
    render(<AiAgentsPage />);

    const banner = await screen.findByTestId('ai-agents-subsystem-disabled');
    expect(banner.textContent).toContain('BREEZE_AI_AGENTS_ENABLED');
  });

  it('does NOT render an enabled agent as "Running" while the subsystem is off', async () => {
    mockEndpoints([PARTNER_AGENT], SYSTEM_OFF);
    render(<AiAgentsPage />);

    await screen.findByTestId('ai-agents-list');
    const badge = screen.getByTestId(`ai-agent-running-badge-${PARTNER_AGENT.id}`);
    // The row is still enabled — the badge must say so without claiming the
    // agent is live.
    expect(badge.textContent).not.toBe('Running');
    expect(badge.textContent).toContain('inactive');
  });

  it('still says "Running" for an enabled agent when the subsystem is on', async () => {
    mockEndpoints([PARTNER_AGENT]);
    render(<AiAgentsPage />);

    await screen.findByTestId('ai-agents-list');
    expect(screen.getByTestId(`ai-agent-running-badge-${PARTNER_AGENT.id}`).textContent).toBe('Running');
  });

  it('attributes the outage to the admin kill switch when that is what is engaged', async () => {
    mockEndpoints([PARTNER_AGENT], { ...SYSTEM_OFF, envFlagEnabled: true, killSwitchEngaged: true });
    render(<AiAgentsPage />);

    const banner = await screen.findByTestId('ai-agents-subsystem-disabled');
    // The env var is set here, so telling the operator to set it would send
    // them down the wrong path.
    expect(banner.textContent).not.toContain('BREEZE_AI_AGENTS_ENABLED');
    expect(screen.getByTestId('ai-agents-subsystem-killswitch')).toBeInTheDocument();
  });

  // #5381 — the skip trace. Without it the banner says the subsystem is off
  // but not that anything was actually dropped because of it.
  it('reports how many triggers were skipped, and for what reason', async () => {
    mockEndpoints([PARTNER_AGENT], {
      ...SYSTEM_OFF,
      skips: {
        retentionHours: 48,
        total: 17,
        reasons: [
          { reason: 'kill_switch_off', count: 15, firstAt: null, lastAt: '2026-09-09T12:00:00.000Z' },
          { reason: 'cooldown', count: 2, firstAt: null, lastAt: '2026-09-09T11:00:00.000Z' },
        ],
      },
    });
    render(<AiAgentsPage />);

    const skips = await screen.findByTestId('ai-agents-skip-trace');
    expect(skips).toHaveTextContent(
      '17 trigger(s) skipped recently — agents were switched off on this server (15), the agent was still in its cooldown (2)',
    );
  });

  it('names every cause of a skip reason that the server gives for several', async () => {
    mockEndpoints([PARTNER_AGENT], {
      ...SYSTEM_OFF,
      skips: {
        retentionHours: 48,
        total: 6,
        reasons: [
          { reason: 'org_budget_exceeded', count: 3, firstAt: null, lastAt: null },
          { reason: 'workspace_capability_missing', count: 2, firstAt: null, lastAt: null },
          { reason: 'analysis_region_unavailable', count: 1, firstAt: null, lastAt: null },
        ],
      },
    });
    render(<AiAgentsPage />);

    expect(await screen.findByTestId('ai-agents-skip-trace')).toHaveTextContent(
      '— AI is off for this organization, or its budget or credits are used up (3), '
      + 'the agent may not use the analysis tools (2), this server has no valid region set for analysis (1)',
    );
  });

  it('shows a skip reason this page has no words for as readable text', async () => {
    mockEndpoints([PARTNER_AGENT], {
      ...SYSTEM_OFF,
      skips: {
        retentionHours: 48,
        total: 4,
        reasons: [{ reason: 'some_later_reason', count: 4, firstAt: null, lastAt: null }],
      },
    });
    render(<AiAgentsPage />);

    expect(await screen.findByTestId('ai-agents-skip-trace')).toHaveTextContent('— some later reason (4)');
  });

  it('renders no skip trace when the counter store could not answer', async () => {
    mockEndpoints([PARTNER_AGENT], { ...SYSTEM_OFF, skips: null });
    render(<AiAgentsPage />);

    await screen.findByTestId('ai-agents-subsystem-disabled');
    // `null` is UNKNOWN, not zero — inventing "0 skipped" would be the same
    // false reassurance the issue is about.
    expect(screen.queryByTestId('ai-agents-skip-trace')).toBeNull();
  });

  it('ignores a malformed system block rather than mis-rendering one', async () => {
    // `enabled` is the field every branch reads. A block that does not answer
    // it is "not reported" — guessing from a partial shape would be its own
    // false alarm.
    mockEndpoints([PARTNER_AGENT], { envFlagEnabled: false, envFlagName: 'X', skips: null });
    render(<AiAgentsPage />);

    await screen.findByTestId('ai-agents-list');
    expect(screen.queryByTestId('ai-agents-subsystem-disabled')).toBeNull();
    expect(screen.getByTestId(`ai-agent-running-badge-${PARTNER_AGENT.id}`).textContent).toBe('Running');
  });

  it('survives an older API that does not return the system block at all', async () => {
    mockEndpoints([PARTNER_AGENT], undefined);
    render(<AiAgentsPage />);

    await screen.findByTestId('ai-agents-list');
    expect(screen.queryByTestId('ai-agents-subsystem-disabled')).toBeNull();
    expect(screen.getByTestId(`ai-agent-running-badge-${PARTNER_AGENT.id}`).textContent).toBe('Running');
  });
});

describe('AiAgentsPage — Wisp card (W08 #9921)', () => {
  it('hosts the partner "Wisp enabled" switch (settings rule 9: its one home)', async () => {
    mockEndpoints([PARTNER_AGENT]);
    render(<AiAgentsPage />);
    expect(await screen.findByTestId('wisp-partner-switch-card-mock')).toBeInTheDocument();
  });
});

describe('AiAgentsPage report links (#10135)', () => {
  it('links research to fix memory and designer to fleet design in the kind glossary only', async () => {
    mockEndpoints([]);
    render(<AiAgentsPage />);
    const glossary = await screen.findByTestId('ai-agents-kind-glossary');

    const research = within(glossary).getByTestId('ai-agents-kind-link-research');
    expect(research).toHaveAttribute('href', '/ai-agents/fix-memory');
    expect(research).toHaveTextContent('Open fix memory');
    const designer = within(glossary).getByTestId('ai-agents-kind-link-designer');
    expect(designer).toHaveAttribute('href', '/ai-agents/fleet-design');
    expect(designer).toHaveTextContent('Open fleet design');

    // triage / patch / helpdesk rows carry no report link
    expect(within(glossary).getAllByRole('link')).toHaveLength(2);
  });

  it('shows the same links beside research and designer agent rows, none on other kinds', async () => {
    mockEndpoints([
      PARTNER_AGENT,
      { ...PARTNER_AGENT, id: 'r1', kind: 'research', name: 'Researcher' },
      { ...PARTNER_AGENT, id: 'd1', kind: 'designer', name: 'Designer' },
    ]);
    render(<AiAgentsPage />);
    const researchRow = await screen.findByTestId('ai-agent-row-r1');
    expect(within(researchRow).getByTestId('ai-agents-kind-link-research')).toHaveAttribute('href', '/ai-agents/fix-memory');
    expect(within(screen.getByTestId('ai-agent-row-d1')).getByTestId('ai-agents-kind-link-designer')).toHaveAttribute(
      'href',
      '/ai-agents/fleet-design',
    );
    const triageRow = within(screen.getByTestId('ai-agent-row-a1'));
    expect(triageRow.queryByTestId('ai-agents-kind-link-research')).toBeNull();
    expect(triageRow.queryByTestId('ai-agents-kind-link-designer')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// #12950 — which run type used the day's budget. The list route reports each
// agent's spend today per org, split by the three capped shares; the card says
// it so a refused run can be explained.
// ---------------------------------------------------------------------------
describe('AiAgentsPage — spend today (#12950)', () => {
  const SPENT_A = {
    orgId: 'org-1', orgName: 'Acme', totalCents: 57,
    byShare: { verdict: 15, alert_triage: 25, assessment: 7, other: 10 },
  };
  const SPENT_B = {
    orgId: 'org-2', orgName: 'Globex', totalCents: 30,
    byShare: { verdict: 0, alert_triage: 0, assessment: 0, other: 30 },
  };

  it("shows each org's spend today split by run type, with the share rule", async () => {
    mockEndpoints([{ ...PARTNER_AGENT, spendToday: [SPENT_A] }]);
    render(<AiAgentsPage />);

    const line = await screen.findByTestId('ai-agent-spend-today-a1-org-1');
    expect(line).toHaveTextContent('Acme');
    expect(line).toHaveTextContent('$0.57');
    expect(line).toHaveTextContent('alert verdicts $0.15');
    expect(line).toHaveTextContent('alert triage $0.25');
    expect(line).toHaveTextContent('Wisp assessments $0.07');
    expect(line).toHaveTextContent('other runs $0.10');
    expect(screen.getByTestId('ai-agent-spend-today-a1')).toHaveTextContent('40%');
  });

  it('says only the total when no capped run type spent anything', async () => {
    mockEndpoints([{ ...PARTNER_AGENT, spendToday: [SPENT_B] }]);
    render(<AiAgentsPage />);

    const line = await screen.findByTestId('ai-agent-spend-today-a1-org-2');
    expect(line).toHaveTextContent('Globex');
    expect(line).toHaveTextContent('$0.30');
    expect(line).not.toHaveTextContent('alert verdicts');
    expect(screen.getByTestId('ai-agent-spend-today-a1')).not.toHaveTextContent('40%');
  });

  it('shows nothing when nothing was spent, or the server did not report it', async () => {
    mockEndpoints([{ ...PARTNER_AGENT, spendToday: [] }, { ...ORG_AGENT }]);
    render(<AiAgentsPage />);

    await screen.findByTestId('ai-agent-row-a1');
    expect(screen.queryByTestId(/^ai-agent-spend-today-/)).toBeNull();
  });

  it('narrows to the selected org when one is selected', async () => {
    orgState.current = { ...orgState.current, currentOrgId: 'org-2', allOrgs: false };
    mockEndpoints([{ ...PARTNER_AGENT, spendToday: [SPENT_A, SPENT_B] }]);
    render(<AiAgentsPage />);

    expect(await screen.findByTestId('ai-agent-spend-today-a1-org-2')).toBeInTheDocument();
    expect(screen.queryByTestId('ai-agent-spend-today-a1-org-1')).toBeNull();
  });
});

// #13237 W1.6 — the high-impact header confirmation opens inside the editor
// drawer, which owns Escape (AiAgentsPage.tsx). Escape must close the
// confirmation only; the drawer closes on the next Escape.
describe('AiAgentsPage — high-impact confirmation inside the editor drawer (#13237)', () => {
  const op = (key: string, action: string, readOnly = false) => ({
    key,
    action,
    tier: readOnly ? 1 : 3,
    readOnly,
    policyDecidable: false,
    actEligible: false,
    actRequiresAuthorizedScripts: false,
  });
  const TOOL_CATALOG = {
    capabilities: [
      { id: 'services_startup', tone: 'high' as const },
      { id: 'scripts_commands', tone: 'standard' as const },
    ],
    tools: [
      {
        name: 'manage_services',
        capability: 'services_startup',
        tier: 3,
        readOnly: false,
        operations: [op('manage_services:list', 'list', true), op('manage_services:restart', 'restart'), op('manage_services:stop', 'stop')],
      },
    ],
    presets: { triage: ['manage_services:restart'], patch: [], helpdesk: [], designer: [], research: [], troubleshoot: [] },
    unreachableTools: [],
  };

  it('Escape closes the confirmation and leaves the drawer open; a second Escape closes the drawer', async () => {
    mockEndpoints([PARTNER_AGENT]);
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/ai/agents/tool-catalog') return Promise.resolve(json({ data: TOOL_CATALOG }));
      if (url.startsWith('/flows?')) return Promise.resolve(json({ flows: [], total: 0 }));
      return base(url, init);
    });
    // Let the in-memory list and catalog requests settle before interacting
    // with the drawer. The checkbox click itself opens the dialog synchronously.
    await act(async () => { render(<AiAgentsPage />); });
    await act(async () => { fireEvent.click(screen.getByTestId('ai-agent-edit-a1')); });

    const highCap = TOOL_CATALOG.capabilities.find((c) => c.tone === 'high')!.id;
    const headerBox = screen.getByTestId(`capability-checkbox-${highCap}`);
    expect(headerBox).toBeEnabled();
    expect(headerBox).not.toBeChecked();
    fireEvent.click(headerBox);
    const confirmation = screen.getByTestId('capability-high-impact-confirm');

    fireEvent.keyDown(confirmation, { key: 'Escape' });
    expect(screen.queryByTestId('capability-high-impact-confirm')).toBeNull();
    expect(screen.getByTestId('ai-agent-editor-drawer')).toBeInTheDocument();
    expect((screen.getByTestId(`capability-checkbox-${highCap}`) as HTMLInputElement).checked).toBe(false);

    fireEvent.keyDown(screen.getByTestId('ai-agent-editor-drawer'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('ai-agent-editor-drawer')).toBeNull());
  });
});
