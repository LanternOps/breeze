import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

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
  useOrgStore: (selector?: (state: typeof orgState.current) => unknown) =>
    selector ? selector(orgState.current) : orgState.current,
}));

import AutomationEditPage from './AutomationEditPage';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';

const fetchMock = vi.mocked(fetchWithAuth);

const ORG = '22222222-2222-4222-8222-222222222222';

const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: 'x', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const automation = (over: Record<string, unknown>) => ({
  id: 'automation-1',
  name: 'Tidy up',
  trigger: { type: 'manual' },
  conditions: { type: 'groups', groupIds: ['g-1'] },
  actions: [{ type: 'run_script', scriptId: 's1' }],
  onFailure: 'stop',
  notificationTargets: { channelIds: [] },
  managedByAgentId: null,
  ...over,
});

function mockEndpoints(row: unknown, put?: Response, verdicts?: () => Response) {
  fetchMock.mockImplementation((url: string, init?: RequestInit) => {
    if (url === '/automations/automation-1' && init?.method === 'PUT') return Promise.resolve(put ?? json({}));
    if (url === '/groups/execution-verdicts' && verdicts) return Promise.resolve(verdicts());
    if (url === '/automations/automation-1') return Promise.resolve(json({ automation: row }));
    if (url === '/device-groups?ownerScope=partner') {
      return Promise.resolve(json({ data: [{ id: 'p-1', name: 'All web servers', type: 'dynamic', ownerScope: 'partner', filterFieldsUsed: [], deviceCount: 9 }] }));
    }
    if (url.startsWith('/device-groups') || url === '/groups') {
      return Promise.resolve(json({ data: [{ id: 'g-1', name: 'Front desk', type: 'static', filterFieldsUsed: [], deviceCount: 2 }] }));
    }
    return Promise.resolve(json({ data: [] }));
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.mocked(navigateTo).mockReset();
  orgState.current = { ...orgState.current, currentOrgId: null };
});

describe('AutomationEditPage group targets (#8599)', () => {
  it('scopes the group picker to the stored owner org and keeps a saved groups target', async () => {
    mockEndpoints(automation({ orgId: ORG, partnerId: null }));
    render(<AutomationEditPage automationId="automation-1" />);

    expect(await screen.findByRole('checkbox', { name: /Front desk/ })).toBeChecked();
    expect(fetchMock.mock.calls.some(([url]) => url === `/device-groups?orgId=${ORG}`)).toBe(true);
    expect(screen.queryByTestId('automation-target-partner-blocked')).toBeNull();
  });

  it('shows a blocking notice for a stored partner-wide automation that targets an organization group', async () => {
    mockEndpoints(automation({ orgId: null, partnerId: 'p-1' }));
    render(<AutomationEditPage automationId="automation-1" />);

    expect(await screen.findByTestId('automation-target-partner-blocked')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Save Changes/i })).toBeDisabled();
  });

  it('renders an INVALID_TARGET rejection as a readable error', async () => {
    mockEndpoints(
      automation({ orgId: ORG, partnerId: null }),
      json(
        { error: 'Device group(s) not found in this automation\'s organization: g-9', code: 'INVALID_TARGET', groupIds: ['g-9'] },
        400,
      ),
    );
    render(<AutomationEditPage automationId="automation-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Save Changes/i }));

    await waitFor(() => {
      expect(screen.getByText(/The device target is invalid/i)).toBeInTheDocument();
    });
    expect(screen.getByText(/g-9/)).toBeInTheDocument();
  });
});

describe('AutomationEditPage partner group targets (#13184 W4b)', () => {
  const partnerRow = () => automation({ orgId: null, partnerId: 'partner-1', conditions: { type: 'groups', groupIds: ['p-1'] } });

  it("lists the partner's groups for a partner-wide automation and keeps its stored partner group", async () => {
    mockEndpoints(partnerRow());
    render(<AutomationEditPage automationId="automation-1" />);

    expect(await screen.findByRole('checkbox', { name: /All web servers/ })).toBeChecked();
    expect(fetchMock.mock.calls.some(([url]) => url === '/device-groups?ownerScope=partner')).toBe(true);
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/device-groups?orgId='))).toBe(false);
    expect(screen.queryByTestId('automation-target-partner-blocked')).toBeNull();
  });

  it('shows the server reason for a PARTNER_GROUP_TARGET_UNSUPPORTED refusal, not the policy-only text', async () => {
    mockEndpoints(
      partnerRow(),
      json(
        {
          error: "Device group(s) not found among this partner's device groups: p-1",
          code: 'PARTNER_GROUP_TARGET_UNSUPPORTED',
          groupIds: ['p-1'],
        },
        400,
      ),
    );
    render(<AutomationEditPage automationId="automation-1" />);
    await screen.findByRole('checkbox', { name: /All web servers/ });
    fireEvent.click(screen.getByRole('button', { name: /Save Changes/i }));

    await waitFor(() => {
      expect(screen.getByText(/The device target is invalid: Device group\(s\) not found among this partner's device groups: p-1/)).toBeInTheDocument();
    });
    expect(screen.queryByText(/partner configuration policies/i)).toBeNull();
  });

  it('shows the server reason for an INVALID_TARGET refusal of a partner-wide automation', async () => {
    mockEndpoints(
      partnerRow(),
      json(
        {
          error: "Partner-wide automations cannot target specific devices or an organization's device groups.",
          code: 'INVALID_TARGET',
          groupIds: ['g-1'],
        },
        400,
      ),
    );
    render(<AutomationEditPage automationId="automation-1" />);
    await screen.findByRole('checkbox', { name: /All web servers/ });
    fireEvent.click(screen.getByRole('button', { name: /Save Changes/i }));

    await waitFor(() => {
      expect(screen.getByText(/The device target is invalid: Partner-wide automations cannot target/)).toBeInTheDocument();
    });
  });
});

describe('AutomationEditPage save answer warnings (#13871)', () => {
  const WARNING = 'Device group g-1 was excluded from this execution target because a device group its rules reference is not available here; review the groups its rules reference.';
  const saveWith = (body: Record<string, unknown>) => json({ ...automation({ orgId: ORG, partnerId: null }), ...body });
  const unavailableVerdict = () => json({
    data: [{ groupId: 'g-1', execution: { source: 'refused', reason: 'unavailable', memberCount: 0 } }],
  });

  async function save() {
    render(<AutomationEditPage automationId="automation-1" />);
    await screen.findByRole('checkbox', { name: /Front desk/ });
    fireEvent.click(screen.getByRole('button', { name: /Save Changes/i }));
  }

  it('stays on the page and shows the group notice, with the not-available wording, when the save answer carries warnings', async () => {
    mockEndpoints(automation({ orgId: ORG, partnerId: null }), saveWith({ warnings: [WARNING] }), unavailableVerdict);
    await save();

    const panel = await screen.findByTestId('automation-save-warnings');
    await waitFor(() => {
      expect(within(panel).getByTestId('group-execution-notice-g-1')).toHaveTextContent(
        /Front desk: .*will skip this group\. .*is not available to you here/,
      );
    });
    expect(within(panel).queryByText(WARNING)).toBeNull();
    expect(navigateTo).not.toHaveBeenCalled();

    fireEvent.click(within(panel).getByRole('button', { name: 'Done' }));
    expect(navigateTo).toHaveBeenCalledWith('/jobs');
  });

  it("shows the server's warning text when the group's verdict cannot be read", async () => {
    mockEndpoints(automation({ orgId: ORG, partnerId: null }), saveWith({ warnings: [WARNING] }), () => json({ error: 'x' }, 500));
    await save();

    const panel = await screen.findByTestId('automation-save-warnings');
    expect(await within(panel).findByText(WARNING)).toBeInTheDocument();
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it("shows the server's warning text while the group's verdict is on its way", async () => {
    mockEndpoints(automation({ orgId: ORG, partnerId: null }), saveWith({ warnings: [WARNING] }), unavailableVerdict);
    render(<AutomationEditPage automationId="automation-1" />);
    await screen.findByRole('checkbox', { name: /Front desk/ });
    // Verdicts asked from here on (the panel's) never answer.
    const answered = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      url === '/groups/execution-verdicts' ? new Promise<Response>(() => {}) : answered(url, init));
    fireEvent.click(screen.getByRole('button', { name: /Save Changes/i }));

    const panel = await screen.findByTestId('automation-save-warnings');
    expect(within(panel).getByText(WARNING)).toBeInTheDocument();
  });

  it('words the warning about a kept filter from its fields, by their labels', async () => {
    const byName = { type: 'filter', filter: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'srv' }] } };
    mockEndpoints(
      automation({ orgId: ORG, partnerId: null, conditions: byName }),
      saveWith({ warnings: ['Server text (hostname).'], refusedFilterFields: ['hostname'] }),
    );
    render(<AutomationEditPage automationId="automation-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Save Changes/i }));

    const panel = await screen.findByTestId('automation-save-warnings');
    expect(panel).toHaveTextContent('details that a device reports about itself (Hostname)');
    expect(panel).not.toHaveTextContent('Server text');
  });

  it("words each group from its verdict and shows the server's text only for a group without one", async () => {
    const OTHER = 'Device group g-2 was excluded from this execution target because its rules use device-reported fields (hostname).';
    mockEndpoints(
      automation({ orgId: ORG, partnerId: null, conditions: { type: 'groups', groupIds: ['g-1', 'g-2'] } }),
      saveWith({ warnings: [WARNING, OTHER] }),
      unavailableVerdict,
    );
    await save();

    const panel = await screen.findByTestId('automation-save-warnings');
    expect(await within(panel).findByTestId('group-execution-notice-g-1')).toBeInTheDocument();
    await waitFor(() => expect(within(panel).queryByText(WARNING)).toBeNull());
    expect(within(panel).getByText(OTHER)).toBeInTheDocument();
    expect(within(panel).queryByTestId('group-execution-notice-g-2')).toBeNull();
  });

  it('goes back to the list as before when the answer has no warnings field (older API)', async () => {
    mockEndpoints(automation({ orgId: ORG, partnerId: null }), saveWith({}));
    await save();

    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/jobs'));
    expect(screen.queryByTestId('automation-save-warnings')).toBeNull();
  });
});
