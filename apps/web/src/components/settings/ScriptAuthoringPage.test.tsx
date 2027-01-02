import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, within, waitFor, fireEvent } from '@testing-library/react';

const fetchWithAuth = vi.fn();
// Who may open an organization has its own test (recordLinks.test.tsx).
vi.mock('@/hooks/useOpensRecords', () => ({ useOpensRecords: () => ({ org: true, site: true }) }));
vi.mock('../../stores/auth', () => ({
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }),
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  registerOrgIdProvider: vi.fn(),
}));

const orgScopeState: { scope: 'org' | 'all'; orgId: string | null } = { scope: 'org', orgId: 'org-1' };
const session = vi.hoisted(() => ({ jwt: { status: 'resolved', claims: { scope: 'partner' as string } } as { status: string; claims?: { scope: string } } }));
vi.mock('@/lib/authScope', () => ({ useJwtClaims: () => session.jwt }));
vi.mock('@/hooks/useOrgScope', () => ({
  useOrgScope: () => ({
    ready: true,
    status: 'resolved',
    scope: orgScopeState.scope,
    orgId: orgScopeState.orgId,
    org: orgScopeState.orgId ? { id: orgScopeState.orgId, name: 'Acme' } : null,
    error: null,
  }),
}));

const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

const { mintStepUpGrant, StepUpMintError } = vi.hoisted(() => {
  const mintStepUpGrant = vi.fn();
  class StepUpMintError extends Error {
    code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
      this.name = 'StepUpMintError';
    }
  }
  return { mintStepUpGrant, StepUpMintError };
});
vi.mock('../../lib/mfaStepUp', () => ({
  mintStepUpGrant: (...a: unknown[]) => mintStepUpGrant(...a),
  StepUpMintError,
}));

import ScriptAuthoringPage from './ScriptAuthoringPage';
import { asksBeforeLeaving } from './unsavedFormsFixture';

function renderPage() {
  const { container, ...utils } = render(<ScriptAuthoringPage />);
  return { container, ...utils, ...within(container) };
}

function jsonRes(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

const EFFECTIVE = {
  proposingEnabled: true,
  unattendedEnabled: false,
  maxUnattendedRiskTier: 'low' as const,
  unattendedAllowedClasses: ['temp_files', 'printing'],
  maxUnattendedPerHour: 10,
};

const LANE_CLOSED = {
  state: 'closed' as const,
  consecutiveFailedVerifications: 0,
  openedAt: null,
  openedReason: null,
  resetAt: null,
};

const LANE_OPEN = {
  state: 'open' as const,
  consecutiveFailedVerifications: 3,
  openedAt: '2026-09-10T00:00:00.000Z',
  openedReason: 'Three consecutive unattended verifications failed.',
  resetAt: null,
};

function orgGetBody(overrides: Partial<{ policy: unknown; effective: unknown; partnerCeilingPresent: boolean; laneState: unknown }> = {}) {
  return {
    policy: null,
    effective: EFFECTIVE,
    partnerCeilingPresent: true,
    laneState: LANE_CLOSED,
    ...overrides,
  };
}

function partnerGetBody(canManage: boolean, policy: unknown = null) {
  return { policy, canManage, partnerId: PARTNER_ID };
}

const PARTNER_ID = '22222222-2222-4222-8222-222222222222';
const MCP_CEILING_URL = '/partner/ai/script-policy/mcp-proposal-ceiling';
const STEP_UP_403 = { error: 'Step-up required', code: 'STEP_UP_REQUIRED' };

/** A PUT handler that 403s STEP_UP_REQUIRED unless the body carries a grant —
 *  what a 2FA-on API answers for an enabling/widening save. */
function grantGatedPut(init: RequestInit): Promise<Response> {
  const body = JSON.parse(String(init.body));
  return Promise.resolve(body.stepUpGrant ? jsonRes({ policy: body }, 200) : jsonRes(STEP_UP_403, 403));
}

function putCalls(url: string) {
  return fetchWithAuth.mock.calls
    .filter(([u, init]) => u === url && (init as RequestInit | undefined)?.method === 'PUT')
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Record<string, any>);
}

const PARTNER_POLICY_ALLOWED = {
  ownerScope: 'partner',
  proposingEnabled: true,
  unattendedAllowed: true,
  maxUnattendedRiskTier: 'low',
  unattendedAllowedClasses: ['temp_files'],
  maxUnattendedPerHour: 5,
  protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
  unattendedEnabledAt: null,
};

function mockRoutes(opts: {
  org?: unknown;
  orgStatus?: number;
  partner?: unknown;
  partnerStatus?: number;
  usersMe?: unknown;
  passkeys?: unknown;
  orgPutGated?: boolean;
  partnerPutGated?: boolean;
  mcpPutGated?: boolean;
}) {
  const {
    org = orgGetBody(),
    orgStatus = 200,
    partner = partnerGetBody(false),
    partnerStatus = 200,
    usersMe = { mfaMethod: null },
    passkeys = { passkeys: [{ id: 'pk-1' }] },
    orgPutGated = false,
    partnerPutGated = false,
    mcpPutGated = false,
  } = opts;

  fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
    if (url === '/ai/script-policy' && (!init || init.method === undefined)) {
      return Promise.resolve(jsonRes(org, orgStatus));
    }
    if (url === '/ai/script-policy' && init?.method === 'PUT') {
      if (orgPutGated) return grantGatedPut(init);
      return Promise.resolve(jsonRes({ policy: JSON.parse(String(init.body)) }, 200));
    }
    if (url === '/partner/ai/script-policy' && (!init || init.method === undefined)) {
      return Promise.resolve(jsonRes(partner, partnerStatus));
    }
    if (url === '/partner/ai/script-policy' && init?.method === 'PUT') {
      if (partnerPutGated) return grantGatedPut(init);
      return Promise.resolve(jsonRes({ policy: JSON.parse(String(init.body)) }, 200));
    }
    if (url === MCP_CEILING_URL && init?.method === 'PUT') {
      if (mcpPutGated) return grantGatedPut(init);
      return Promise.resolve(jsonRes({ policy: JSON.parse(String(init.body)) }, 200));
    }
    if (url === '/ai/script-lane/reset') {
      return Promise.resolve(jsonRes({ laneState: LANE_CLOSED }, 200));
    }
    if (url === '/users/me') return Promise.resolve(jsonRes(usersMe));
    if (url === '/auth/passkeys') return Promise.resolve(jsonRes(passkeys));
    return Promise.resolve(jsonRes({}, 404));
  });
}

beforeEach(() => {
  session.jwt = { status: 'resolved', claims: { scope: 'partner' } };
  fetchWithAuth.mockReset();
  showToast.mockReset();
  mintStepUpGrant.mockReset();
  mintStepUpGrant.mockResolvedValue('grant-1');
  orgScopeState.scope = 'org';
  orgScopeState.orgId = 'org-1';
});

describe('ScriptAuthoringPage', () => {
  it('renders the partner ceiling card and the org grant card', async () => {
    mockRoutes({});
    const { getByTestId } = renderPage();
    await waitFor(() => expect(getByTestId('script-authoring-org-card')).toBeInTheDocument());
    expect(getByTestId('script-authoring-partner-card')).toBeInTheDocument();
  });

  it('disables a class the partner ceiling does not allow, and says why', async () => {
    mockRoutes({});
    const { getByTestId } = renderPage();
    await waitFor(() => expect(getByTestId('script-authoring-org-card')).toBeInTheDocument());

    // "packages" is not in EFFECTIVE.unattendedAllowedClasses, so the partner
    // ceiling forbids it even though it isn't hard-denied.
    const checkbox = getByTestId('script-class-packages') as HTMLInputElement;
    expect(checkbox.disabled).toBe(true);
    const reason = getByTestId('script-class-packages-reason');
    expect(reason.textContent?.toLowerCase()).toContain('partner');
  });

  it('never offers a hard-denied class as selectable', async () => {
    mockRoutes({});
    const { getByTestId } = renderPage();
    await waitFor(() => expect(getByTestId('script-authoring-org-card')).toBeInTheDocument());

    const checkbox = getByTestId('script-class-credentials') as HTMLInputElement;
    expect(checkbox.disabled).toBe(true);
  });

  it('mints a step-up grant before enabling, and sends it with the PUT', async () => {
    mockRoutes({ usersMe: { mfaMethod: null }, passkeys: { passkeys: [{ id: 'pk-1' }] } });
    const { getByTestId } = renderPage();
    await waitFor(() => expect(getByTestId('script-authoring-org-card')).toBeInTheDocument());

    fireEvent.click(getByTestId('script-unattended-enabled'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/users/me'));

    fireEvent.click(getByTestId('script-authoring-save'));

    await waitFor(() => expect(mintStepUpGrant).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'ai_script_lane_grant' }),
    ));

    await waitFor(() => {
      const putCall = fetchWithAuth.mock.calls.find(
        ([url, init]) => url === '/ai/script-policy' && (init as RequestInit | undefined)?.method === 'PUT',
      );
      expect(putCall).toBeDefined();
      const body = JSON.parse(String((putCall![1] as RequestInit).body));
      expect(body).toEqual(expect.objectContaining({ unattendedEnabled: true, stepUpGrant: 'grant-1' }));
    });
  });

  it('binds the enable grant to the exact values the PUT saves, so the server digest matches (#7873)', async () => {
    mockRoutes({ usersMe: { mfaMethod: null }, passkeys: { passkeys: [{ id: 'pk-1' }] } });
    const { getByTestId } = renderPage();
    await waitFor(() => expect(getByTestId('script-authoring-org-card')).toBeInTheDocument());

    fireEvent.click(getByTestId('script-unattended-enabled'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/users/me'));
    fireEvent.click(getByTestId('script-authoring-save'));

    let putBody: Record<string, any> | undefined;
    await waitFor(() => {
      const putCall = fetchWithAuth.mock.calls.find(
        ([url, init]) => url === '/ai/script-policy' && (init as RequestInit | undefined)?.method === 'PUT',
      );
      expect(putCall).toBeDefined();
      putBody = JSON.parse(String((putCall![1] as RequestInit).body));
    });

    // The server's enable branch hashes the FULL effective values being saved
    // into the grant digest; a grant minted without them never matches.
    expect(mintStepUpGrant).toHaveBeenCalledTimes(1);
    const { resource } = mintStepUpGrant.mock.calls[0]![0] as { resource: Record<string, unknown> };
    const pr = putBody!.protectedResources as Record<string, string[]>;
    expect(resource).toEqual({
      orgId: 'org-1',
      unattendedEnabled: true,
      widening: {
        maxUnattendedRiskTier: putBody!.maxUnattendedRiskTier,
        unattendedAllowedClasses: putBody!.unattendedAllowedClasses,
        maxUnattendedPerHour: putBody!.maxUnattendedPerHour,
        protectedResourcesEmptied: Object.values(pr).every((list) => list.length === 0),
        protectedResources: pr,
        proposingEnabled: putBody!.proposingEnabled,
      },
    });
  });

  it('does not mint a grant when turning the lane off', async () => {
    mockRoutes({
      org: orgGetBody({ policy: {
        ownerScope: 'organization',
        proposingEnabled: true,
        unattendedEnabled: true,
        maxUnattendedRiskTier: 'low',
        unattendedAllowedClasses: ['temp_files'],
        maxUnattendedPerHour: 5,
        protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
        unattendedEnabledAt: '2026-09-01T00:00:00.000Z',
      } }),
    });
    const { getByTestId } = renderPage();
    await waitFor(() => expect(getByTestId('script-authoring-org-card')).toBeInTheDocument());

    const checkbox = getByTestId('script-unattended-enabled') as HTMLInputElement;
    expect(checkbox.checked).toBe(true);
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(false);

    fireEvent.click(getByTestId('script-authoring-save'));

    await waitFor(() => {
      const putCall = fetchWithAuth.mock.calls.find(
        ([url, init]) => url === '/ai/script-policy' && (init as RequestInit | undefined)?.method === 'PUT',
      );
      expect(putCall).toBeDefined();
      const body = JSON.parse(String((putCall![1] as RequestInit).body));
      expect(body.unattendedEnabled).toBe(false);
      expect(body.stepUpGrant).toBeUndefined();
    });
    expect(mintStepUpGrant).not.toHaveBeenCalled();
  });

  it('omits unattendedEnabled from a save that leaves an already-enabled lane on (#7873)', async () => {
    // The server treats `unattendedEnabled: true` in a body as the enable
    // transition and demands a step-up grant for it. Re-sending the unchanged
    // value would 403 every later save of an enabled lane, even a tightening one.
    mockRoutes({
      org: orgGetBody({ policy: {
        ownerScope: 'organization',
        proposingEnabled: true,
        unattendedEnabled: true,
        maxUnattendedRiskTier: 'low',
        unattendedAllowedClasses: ['temp_files'],
        maxUnattendedPerHour: 5,
        protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
        unattendedEnabledAt: '2026-09-01T00:00:00.000Z',
      } }),
    });
    const { getByTestId } = renderPage();
    await waitFor(() => expect(getByTestId('script-authoring-org-card')).toBeInTheDocument());
    expect((getByTestId('script-unattended-enabled') as HTMLInputElement).checked).toBe(true);

    fireEvent.click(getByTestId('script-authoring-save'));

    await waitFor(() => {
      const putCall = fetchWithAuth.mock.calls.find(
        ([url, init]) => url === '/ai/script-policy' && (init as RequestInit | undefined)?.method === 'PUT',
      );
      expect(putCall).toBeDefined();
      const body = JSON.parse(String((putCall![1] as RequestInit).body));
      expect(body).not.toHaveProperty('unattendedEnabled');
      expect(body.stepUpGrant).toBeUndefined();
      expect(body.maxUnattendedPerHour).toBe(5);
    });
    expect(mintStepUpGrant).not.toHaveBeenCalled();
  });

  it('shows the paused banner with the reason and a reset button when the lane is open', async () => {
    mockRoutes({ org: orgGetBody({ laneState: LANE_OPEN }) });
    const { getByTestId } = renderPage();
    await waitFor(() => expect(getByTestId('script-lane-banner')).toBeInTheDocument());
    expect(getByTestId('script-lane-banner').textContent).toContain(LANE_OPEN.openedReason);
    expect(getByTestId('script-lane-reset')).toBeInTheDocument();
  });

  it('hides the reset button when the lane is closed', async () => {
    mockRoutes({ org: orgGetBody({ laneState: LANE_CLOSED }) });
    const { queryByTestId, getByTestId } = renderPage();
    await waitFor(() => expect(getByTestId('script-authoring-org-card')).toBeInTheDocument());
    expect(queryByTestId('script-lane-banner')).toBeNull();
    expect(queryByTestId('script-lane-reset')).toBeNull();
  });

  it('asks a TOTP approver for a code before resetting an open lane, and sends it', async () => {
    mockRoutes({
      org: orgGetBody({
        laneState: LANE_OPEN,
        policy: {
          ownerScope: 'organization',
          proposingEnabled: true,
          unattendedEnabled: true,
          maxUnattendedRiskTier: 'low',
          unattendedAllowedClasses: ['temp_files'],
          maxUnattendedPerHour: 5,
          protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
          unattendedEnabledAt: '2026-09-01T00:00:00.000Z',
        },
      }),
      usersMe: { mfaMethod: 'totp' },
      passkeys: { passkeys: [] },
    });
    const { getByTestId } = renderPage();
    await waitFor(() => expect(getByTestId('script-lane-banner')).toBeInTheDocument());

    // First click resolves the factor and reveals the code box — it must NOT
    // mint with an empty code (issue #5683: the mint 400s `Invalid code`).
    fireEvent.click(getByTestId('script-lane-reset'));

    const codeInput = await waitFor(() =>
      within(getByTestId('script-lane-banner')).getByTestId('approver-stepup-code'),
    ) as HTMLInputElement;
    expect(mintStepUpGrant).not.toHaveBeenCalled();

    fireEvent.change(codeInput, { target: { value: '123456' } });
    fireEvent.click(getByTestId('script-lane-reset'));

    await waitFor(() => expect(mintStepUpGrant).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'ai_script_lane_grant',
        reauth: { method: 'totp', code: '123456' },
      }),
    ));

    await waitFor(() => {
      const resetCall = fetchWithAuth.mock.calls.find(([url]) => url === '/ai/script-lane/reset');
      expect(resetCall).toBeDefined();
      expect(JSON.parse(String((resetCall![1] as RequestInit).body))).toEqual({ stepUpGrant: 'grant-1' });
    });
  });

  it('disables the reset button while it resolves the reauth factor', async () => {
    let releaseUsersMe: (() => void) | null = null;
    const usersMeGate = new Promise<void>((resolve) => { releaseUsersMe = resolve; });
    mockRoutes({
      org: orgGetBody({ laneState: LANE_OPEN }),
      usersMe: { mfaMethod: 'totp' },
      passkeys: { passkeys: [] },
    });
    const base = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/users/me') { await usersMeGate; }
      return base(url, init);
    });

    const { getByTestId } = renderPage();
    await waitFor(() => expect(getByTestId('script-lane-banner')).toBeInTheDocument());

    fireEvent.click(getByTestId('script-lane-reset'));
    // The factor round trip happens BEFORE the mint, so the button must read as
    // busy for it — otherwise a double-click fires concurrent resets (#5683).
    await waitFor(() => expect((getByTestId('script-lane-reset') as HTMLButtonElement).disabled).toBe(true));
    releaseUsersMe!();
    await waitFor(() => expect((getByTestId('script-lane-reset') as HTMLButtonElement).disabled).toBe(false));
    expect(mintStepUpGrant).not.toHaveBeenCalled();
  });

  it('surfaces a save failure instead of failing silently', async () => {
    mockRoutes({});
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/ai/script-policy' && init?.method === 'PUT') {
        return Promise.resolve(jsonRes({ error: 'above_partner_ceiling', field: 'maxUnattendedPerHour' }, 422));
      }
      if (url === '/ai/script-policy') return Promise.resolve(jsonRes(orgGetBody()));
      if (url === '/partner/ai/script-policy') return Promise.resolve(jsonRes(partnerGetBody(false)));
      return Promise.resolve(jsonRes({}, 404));
    });
    const { getByTestId } = renderPage();
    await waitFor(() => expect(getByTestId('script-authoring-org-card')).toBeInTheDocument());

    fireEvent.click(getByTestId('script-authoring-save'));

    await waitFor(() => expect(getByTestId('script-org-error')).toBeInTheDocument());
  });

  it('renders the partner card read-only for an org-scoped user', async () => {
    mockRoutes({ partnerStatus: 403, partner: { error: 'forbidden' } });
    const { getByTestId, queryByTestId } = renderPage();
    await waitFor(() => expect(getByTestId('script-authoring-partner-card')).toBeInTheDocument());
    expect(queryByTestId('script-partner-save')).toBeNull();
  });

  const partnerReads = () => fetchWithAuth.mock.calls.filter(([url]) => url === '/partner/ai/script-policy');

  it('does not ask for the partner policy as a person of an organization, whom the server refuses', async () => {
    session.jwt = { status: 'resolved', claims: { scope: 'organization' } };
    mockRoutes({ partnerStatus: 403, partner: { error: 'forbidden' } });
    const { findByTestId, getByTestId, queryByTestId } = renderPage();
    await findByTestId('script-authoring-org-name');
    expect(getByTestId('script-authoring-partner-card')).toHaveTextContent('Only a partner administrator with full organization access');
    expect(queryByTestId('script-partner-read-error')).toBeNull();
    expect(queryByTestId('script-partner-save')).toBeNull();
    expect(partnerReads()).toEqual([]);
  });

  it('waits until it is known who asks', async () => {
    session.jwt = { status: 'unresolved' };
    mockRoutes({});
    const view = render(<ScriptAuthoringPage />);
    await act(async () => {});
    expect(partnerReads()).toEqual([]);
    session.jwt = { status: 'resolved', claims: { scope: 'partner' } };
    view.rerender(<ScriptAuthoringPage />);
    await within(view.container).findByTestId('script-authoring-org-name');
    expect(partnerReads()).toHaveLength(1);
  });

  it('warns about a missing partner ceiling in the ink of a warning', async () => {
    mockRoutes({ org: orgGetBody({ partnerCeilingPresent: false }) });
    const { findByText } = renderPage();
    expect(await findByText(/has not granted a ceiling yet/)).toHaveClass('text-warning-ink');
  });

  describe('when the partner ceiling cannot be read', () => {
    const RIGHTS = /Only a partner administrator/;
    it.each([
      ['an error answer', () => Promise.resolve(jsonRes({ error: 'boom' }, 500))],
      ['no answer', () => Promise.reject(new Error('network'))],
    ])('says so with Retry and no words about rights (%s), and keeps what was typed for the organization', async (_why, failure) => {
      mockRoutes({ partner: partnerGetBody(true) });
      const base = fetchWithAuth.getMockImplementation()!;
      let broken = true;
      fetchWithAuth.mockImplementation((url: string, init?: RequestInit) =>
        broken && url === '/partner/ai/script-policy' ? failure() : base(url, init));
      const { findByTestId, getByTestId, queryByTestId, queryByText } = renderPage();
      expect(await findByTestId('script-partner-read-error')).toHaveTextContent('The partner ceiling could not be read.');
      expect(queryByText(RIGHTS)).toBeNull();
      expect(queryByTestId('script-authoring-error')).toBeNull();

      fireEvent.change(getByTestId('script-max-per-hour'), { target: { value: '3' } });
      broken = false;
      fireEvent.click(getByTestId('script-partner-read-error-retry'));
      expect(await findByTestId('script-partner-save')).toBeInTheDocument();
      expect(queryByTestId('script-partner-read-error')).toBeNull();
      expect(getByTestId('script-max-per-hour')).toHaveValue(3);
      expect(fetchWithAuth.mock.calls.filter(([url]) => url === '/ai/script-policy')).toHaveLength(1);
    });

    it.each([
      ['the server refuses the read', { partnerStatus: 403, partner: { error: 'forbidden' } }],
      ['the server says that the caller may not change it', { partner: partnerGetBody(false) }],
    ])('speaks of rights only when %s', async (_why, routes) => {
      mockRoutes(routes);
      const { findByText, queryByTestId } = renderPage();
      expect(await findByText(RIGHTS)).toBeInTheDocument();
      expect(queryByTestId('script-partner-read-error')).toBeNull();
    });

    it('says nothing about rights to somebody who may change it', async () => {
      mockRoutes({ partner: partnerGetBody(true) });
      const { findByTestId, queryByText } = renderPage();
      await findByTestId('script-partner-save');
      expect(queryByText(RIGHTS)).toBeNull();
    });
  });

  it('takes a 400 for a caller without a partner as "may not change", without Retry', async () => {
    mockRoutes({ partnerStatus: 400, partner: { error: 'Partner context required' } });
    const { findByText, queryByTestId } = renderPage();
    expect(await findByText(/Only a partner administrator/)).toBeInTheDocument();
    expect(queryByTestId('script-partner-read-error')).toBeNull();
  });

  it('gives a caller who may not change the ceiling a form that cannot be edited', async () => {
    mockRoutes({ partner: partnerGetBody(false, PARTNER_POLICY_ALLOWED) });
    const { findByTestId, queryByTestId } = renderPage();
    const card = await findByTestId('script-authoring-partner-card');
    const fields = [...card.querySelectorAll<HTMLInputElement>('input, select, textarea')];
    expect(fields.length).toBeGreaterThan(0);
    for (const field of fields) expect(field).toBeDisabled();
    expect(queryByTestId('script-partner-save')).toBeNull();
  });

  describe('when the organization changes', () => {
    /** Answers each GET of `url` with the next of `answers`, the rest as mocked before. */
    const answerInTurn = (url: string, ...answers: Array<() => Promise<Response>>) => {
      const base = fetchWithAuth.getMockImplementation()!;
      let n = 0;
      fetchWithAuth.mockImplementation((u: string, init?: RequestInit) =>
        u === url && init?.method === undefined && n < answers.length ? answers[n++]!() : base(u, init));
    };
    const switchOrg = (rerender: (ui: React.ReactElement) => void, orgId: string | null) => {
      orgScopeState.orgId = orgId;
      orgScopeState.scope = orgId ? 'org' : 'all';
      rerender(<ScriptAuthoringPage />);
    };

    it('lets the newest answer about the partner win', async () => {
      mockRoutes({ partner: partnerGetBody(true) });
      let late!: () => void;
      answerInTurn('/partner/ai/script-policy', () => new Promise((resolve) => { late = () => resolve(jsonRes(partnerGetBody(false))); }));
      const { findByTestId, getByTestId, rerender } = renderPage();
      await waitFor(() => expect(late).toBeDefined());
      switchOrg(rerender, 'org-2');
      await findByTestId('script-partner-save');
      await act(async () => late());
      expect(getByTestId('script-partner-save')).toBeInTheDocument();
    });

    it('does not keep the earlier access when the next read about the partner fails', async () => {
      mockRoutes({ partner: partnerGetBody(true) });
      const { findByTestId, queryByTestId, rerender } = renderPage();
      await findByTestId('script-partner-save');
      answerInTurn('/partner/ai/script-policy', async () => jsonRes({}, 500));
      switchOrg(rerender, 'org-2');
      await findByTestId('script-partner-read-error');
      expect(queryByTestId('script-partner-save')).toBeNull();
    });

    it.each([
      ['its read fails', async () => jsonRes({}, 500)],
      ['its read gets no answer', () => Promise.reject(new Error('network'))],
    ])('takes the form of the earlier one away when %s', async (_why, failure) => {
      mockRoutes({ partner: partnerGetBody(true) });
      const { findByTestId, queryByTestId, queryByText, rerender } = renderPage();
      fireEvent.change(await findByTestId('script-max-per-hour'), { target: { value: '3' } });
      answerInTurn('/ai/script-policy', failure);
      switchOrg(rerender, 'org-2');
      await findByTestId('script-authoring-error');
      expect(queryByTestId('script-max-per-hour')).toBeNull();
      expect(queryByTestId('script-authoring-save')).toBeNull();
      // One is selected; its settings could not be read.
      expect(queryByText(/select an organization/i)).toBeNull();
    });

    it('keeps the edits of the same organization when the read after a partner save fails', async () => {
      mockRoutes({ partner: partnerGetBody(true) });
      const { findByTestId } = renderPage();
      fireEvent.change(await findByTestId('script-max-per-hour'), { target: { value: '3' } });
      answerInTurn('/ai/script-policy', async () => jsonRes({}, 500));
      fireEvent.click(await findByTestId('script-partner-save'));
      await findByTestId('script-authoring-error');
      expect(await findByTestId('script-max-per-hour')).toHaveValue(3);
    });

    it('names the organization of the form in its read, its save and its reset', async () => {
      mockRoutes({ partner: partnerGetBody(true), org: orgGetBody({ laneState: LANE_OPEN }) });
      const { findByTestId } = renderPage();
      fireEvent.click(await findByTestId('script-authoring-save'));
      await waitFor(() => expect(putCalls('/ai/script-policy')).toHaveLength(1));
      fireEvent.click(await findByTestId('script-lane-reset'));
      await waitFor(() => expect(fetchWithAuth.mock.calls.some(([u]) => u === '/ai/script-lane/reset')).toBe(true));
      const calls = fetchWithAuth.mock.calls.filter(([u]) => String(u).startsWith('/ai/script-'));
      for (const [, init] of calls) expect(init).toMatchObject({ orgIdOverride: 'org-1' });
    });

    /** Holds the PUT of `url` back until the returned function is called. */
    const holdPut = (url: string, res: () => Response) => {
      const base = fetchWithAuth.getMockImplementation()!;
      let answer: (() => void) | undefined;
      fetchWithAuth.mockImplementation((u: string, init?: RequestInit) =>
        u === url && init?.method === 'PUT' ? new Promise((resolve) => { answer = () => resolve(res()); }) : base(u, init));
      return async () => {
        await waitFor(() => expect(answer).toBeDefined());
        await act(async () => answer!());
      };
    };

    it('reads the organization chosen by then when a partner save ends after the change', async () => {
      mockRoutes({ partner: partnerGetBody(true) });
      const answer = holdPut('/partner/ai/script-policy', () => jsonRes({ policy: null }));
      const { findByTestId, rerender } = renderPage();
      fireEvent.click(await findByTestId('script-partner-save'));
      answerInTurn('/ai/script-policy', async () => jsonRes({}, 500));
      switchOrg(rerender, 'org-2');
      await findByTestId('script-authoring-error');
      await answer();
      expect(await findByTestId('script-authoring-save')).toBeInTheDocument();
      const reads = fetchWithAuth.mock.calls.filter(([u, i]) => u === '/ai/script-policy' && i?.method === undefined);
      expect(reads.at(-1)![1]).toMatchObject({ orgIdOverride: 'org-2' });
    });

    it('opens no step-up for the next organization, and says that nothing was saved', async () => {
      mockRoutes({ partner: partnerGetBody(true), usersMe: { mfaMethod: 'totp' }, passkeys: { passkeys: [] } });
      const answer = holdPut('/ai/script-policy', () => jsonRes(STEP_UP_403, 403));
      let factor!: () => void;
      answerInTurn('/users/me', () => new Promise((resolve) => { factor = () => resolve(jsonRes({ mfaMethod: 'totp' })); }));
      const { findByTestId, queryByTestId, rerender } = renderPage();
      fireEvent.click(await findByTestId('script-authoring-save'));
      await answer();
      await waitFor(() => expect(factor).toBeDefined());
      switchOrg(rerender, 'org-2');
      await act(async () => factor());
      await waitFor(() => expect(showToast).toHaveBeenCalledWith({ message: expect.stringMatching(/nothing was saved/i), type: 'warning' }));
      await findByTestId('script-authoring-save');
      expect(queryByTestId('script-org-stepup')).toBeNull();
      expect(putCalls('/ai/script-policy')).toHaveLength(1);
    });

    it('does not save the values of the earlier one when it changes during the step-up', async () => {
      mockRoutes({ partner: partnerGetBody(true) });
      let grant!: (id: string) => void;
      mintStepUpGrant.mockImplementation(() => new Promise((resolve) => { grant = resolve; }));
      const { findByTestId, rerender } = renderPage();
      fireEvent.click(await findByTestId('script-unattended-enabled'));
      await waitFor(() => expect(fetchWithAuth.mock.calls.some(([u]) => u === '/users/me')).toBe(true));
      fireEvent.click(await findByTestId('script-authoring-save'));
      await waitFor(() => expect(mintStepUpGrant).toHaveBeenCalled());
      switchOrg(rerender, 'org-2');
      await act(async () => grant('grant-1'));
      await findByTestId('script-authoring-save');
      expect(putCalls('/ai/script-policy')).toEqual([]);
    });
  });

  it('drops an answer for the organization chosen before', async () => {
    mockRoutes({ partner: partnerGetBody(true) });
    const base = fetchWithAuth.getMockImplementation()!;
    let answerFirst!: () => void;
    let reads = 0;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
      if (url !== '/ai/script-policy' || ++reads > 1) return base(url, init);
      return new Promise((resolve) => { answerFirst = () => resolve(jsonRes({ error: 'boom' }, 500)); });
    });
    const { findByTestId, queryByTestId, rerender } = renderPage();
    await waitFor(() => expect(reads).toBe(1));
    orgScopeState.orgId = 'org-2';
    rerender(<ScriptAuthoringPage />);
    expect(await findByTestId('script-max-per-hour')).toBeInTheDocument();
    await act(async () => answerFirst());
    expect(queryByTestId('script-authoring-error')).toBeNull();
  });

  it('replaces both reviewer model fields with the script_reviewer pointer', async () => {
    mockRoutes({ partner: partnerGetBody(true) });
    const { getByTestId, queryByTestId, findAllByTestId } = renderPage();
    await waitFor(() => expect(getByTestId('script-authoring-org-card')).toBeInTheDocument());
    expect(queryByTestId('script-reviewer-model')).toBeNull();
    expect(document.querySelectorAll('input[type="text"]:not([data-testid])').length).toBe(0);
    // One pointer in the org card, one in the partner card.
    expect((await findAllByTestId('model-defaults-link-script_reviewer')).length).toBe(2);
  });

  it('org and partner saves no longer send reviewerModel', async () => {
    mockRoutes({ partner: partnerGetBody(true) });
    const { getByTestId } = renderPage();
    await waitFor(() => expect(getByTestId('script-authoring-org-card')).toBeInTheDocument());

    fireEvent.click(getByTestId('script-authoring-save'));
    await waitFor(() => expect(fetchWithAuth.mock.calls.some(
      ([url, init]) => url === '/ai/script-policy' && (init as RequestInit | undefined)?.method === 'PUT')).toBe(true));
    fireEvent.click(getByTestId('script-partner-save'));
    await waitFor(() => expect(fetchWithAuth.mock.calls.some(
      ([url, init]) => url === '/partner/ai/script-policy' && (init as RequestInit | undefined)?.method === 'PUT')).toBe(true));

    for (const target of ['/ai/script-policy', '/partner/ai/script-policy']) {
      const put = fetchWithAuth.mock.calls.find(([url, init]) => url === target && (init as RequestInit | undefined)?.method === 'PUT');
      const body = JSON.parse(String((put![1] as RequestInit).body));
      expect(body).toHaveProperty('maxUnattendedPerHour');
      expect(body).not.toHaveProperty('reviewerModel');
    }
  });

  describe('partner ceiling step-up (#8112)', () => {
    it('reveals the TOTP code box when the server asks for step-up, then mints a ceiling grant bound to the saved values', async () => {
      mockRoutes({ partner: partnerGetBody(true), partnerPutGated: true, usersMe: { mfaMethod: 'totp' }, passkeys: { passkeys: [] } });
      const { getByTestId, queryByTestId } = renderPage();
      await waitFor(() => expect(getByTestId('script-partner-save')).toBeInTheDocument());

      fireEvent.click(getByTestId('script-partner-unattended-allowed'));
      fireEvent.click(getByTestId('script-partner-save'));

      // First attempt carries no grant; the 403 opens the prompt, not a toast.
      await waitFor(() => expect(getByTestId('script-partner-stepup')).toBeInTheDocument());
      expect(putCalls('/partner/ai/script-policy')[0]).not.toHaveProperty('stepUpGrant');
      expect(showToast).not.toHaveBeenCalled();
      expect(queryByTestId('script-partner-error')).toBeNull();
      expect(mintStepUpGrant).not.toHaveBeenCalled();

      // Saving with an empty code does nothing — the box is already showing.
      fireEvent.click(getByTestId('script-partner-save'));
      expect(mintStepUpGrant).not.toHaveBeenCalled();

      fireEvent.change(within(getByTestId('script-partner-stepup')).getByTestId('approver-stepup-code'), { target: { value: '123456' } });
      fireEvent.click(getByTestId('script-partner-save'));

      await waitFor(() => expect(putCalls('/partner/ai/script-policy')).toHaveLength(2));
      const second = putCalls('/partner/ai/script-policy')[1]!;
      expect(second).toMatchObject({ unattendedAllowed: true, stepUpGrant: 'grant-1' });
      expect(mintStepUpGrant).toHaveBeenCalledTimes(1);
      expect(mintStepUpGrant).toHaveBeenCalledWith({
        operation: 'ai_partner_script_ceiling_grant',
        reauth: { method: 'totp', code: '123456' },
        resource: {
          partnerId: PARTNER_ID,
          unattendedAllowed: true,
          widening: {
            maxUnattendedRiskTier: second.maxUnattendedRiskTier,
            unattendedAllowedClasses: second.unattendedAllowedClasses,
            maxUnattendedPerHour: second.maxUnattendedPerHour,
            protectedResourcesEmptied: true,
            protectedResources: second.protectedResources,
            proposingEnabled: second.proposingEnabled,
          },
        },
      });
      await waitFor(() => expect(queryByTestId('script-partner-stepup')).toBeNull());
    });

    it('a passkey approver gets the ceremony note and the grant mints with the passkey', async () => {
      mockRoutes({ partner: partnerGetBody(true), partnerPutGated: true, usersMe: { mfaMethod: null }, passkeys: { passkeys: [{ id: 'pk-1' }] } });
      const { getByTestId } = renderPage();
      await waitFor(() => expect(getByTestId('script-partner-save')).toBeInTheDocument());

      fireEvent.click(getByTestId('script-partner-unattended-allowed'));
      fireEvent.click(getByTestId('script-partner-save'));
      await waitFor(() => expect(within(getByTestId('script-partner-stepup')).getByTestId('approver-stepup-passkey-note')).toBeInTheDocument());

      fireEvent.click(getByTestId('script-partner-save'));
      await waitFor(() => expect(putCalls('/partner/ai/script-policy')).toHaveLength(2));
      expect(mintStepUpGrant).toHaveBeenCalledWith(expect.objectContaining({
        operation: 'ai_partner_script_ceiling_grant',
        reauth: { method: 'passkey' },
      }));
      expect(putCalls('/partner/ai/script-policy')[1]).toMatchObject({ stepUpGrant: 'grant-1' });
    });

    it('Enter in the code field saves, and a wrong code is said in words', async () => {
      mockRoutes({ partner: partnerGetBody(true), partnerPutGated: true, usersMe: { mfaMethod: 'totp' }, passkeys: { passkeys: [] } });
      mintStepUpGrant.mockRejectedValueOnce(Object.assign(new Error('Invalid credentials'), { responseCode: 'mfa_proof_invalid' }));
      const { getByTestId } = renderPage();
      await waitFor(() => expect(getByTestId('script-partner-save')).toBeInTheDocument());
      fireEvent.click(getByTestId('script-partner-unattended-allowed'));
      fireEvent.click(getByTestId('script-partner-save'));
      await waitFor(() => expect(getByTestId('script-partner-stepup')).toBeInTheDocument());
      const input = within(getByTestId('script-partner-stepup')).getByTestId('approver-stepup-code');
      fireEvent.change(input, { target: { value: '123456' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(getByTestId('script-partner-error')).toHaveTextContent(/^This code is wrong\./));
    });

    it('binds a widening save of an already-allowed ceiling to the widening delta, and omits the unchanged switch', async () => {
      mockRoutes({ partner: partnerGetBody(true, PARTNER_POLICY_ALLOWED), partnerPutGated: true, usersMe: { mfaMethod: 'totp' }, passkeys: { passkeys: [] } });
      const { getByTestId } = renderPage();
      await waitFor(() => expect(getByTestId('script-partner-save')).toBeInTheDocument());

      fireEvent.click(getByTestId('script-partner-class-printing'));
      fireEvent.click(getByTestId('script-partner-save'));
      await waitFor(() => expect(getByTestId('script-partner-stepup')).toBeInTheDocument());
      fireEvent.change(within(getByTestId('script-partner-stepup')).getByTestId('approver-stepup-code'), { target: { value: '654321' } });
      fireEvent.click(getByTestId('script-partner-save'));

      await waitFor(() => expect(putCalls('/partner/ai/script-policy')).toHaveLength(2));
      for (const body of putCalls('/partner/ai/script-policy')) expect(body).not.toHaveProperty('unattendedAllowed');
      const { resource } = mintStepUpGrant.mock.calls[0]![0] as { resource: Record<string, unknown> };
      expect(resource).toEqual({
        partnerId: PARTNER_ID,
        unattendedAllowed: true,
        widening: {
          maxUnattendedRiskTier: 'low',
          unattendedAllowedClasses: ['temp_files', 'printing'],
          maxUnattendedPerHour: 5,
          // The widen branch hashes the non-empty → empty TRANSITION, which
          // did not happen here — not "is empty" as the enable branch does.
          protectedResourcesEmptied: false,
          protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
          proposingEnabled: true,
        },
      });
    });

    it('a non-widening save of an allowed ceiling goes straight through with no grant', async () => {
      mockRoutes({ partner: partnerGetBody(true, PARTNER_POLICY_ALLOWED) });
      const { getByTestId } = renderPage();
      await waitFor(() => expect(getByTestId('script-partner-save')).toBeInTheDocument());

      fireEvent.click(getByTestId('script-partner-save'));
      await waitFor(() => expect(putCalls('/partner/ai/script-policy')).toHaveLength(1));
      const body = putCalls('/partner/ai/script-policy')[0]!;
      expect(body).not.toHaveProperty('unattendedAllowed');
      expect(body).not.toHaveProperty('stepUpGrant');
      expect(mintStepUpGrant).not.toHaveBeenCalled();
    });

    it('a 2FA-off deployment (no STEP_UP_REQUIRED) enables the ceiling in one save with no prompt', async () => {
      mockRoutes({ partner: partnerGetBody(true) });
      const { getByTestId, queryByTestId } = renderPage();
      await waitFor(() => expect(getByTestId('script-partner-save')).toBeInTheDocument());

      fireEvent.click(getByTestId('script-partner-unattended-allowed'));
      fireEvent.click(getByTestId('script-partner-save'));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
      expect(putCalls('/partner/ai/script-policy')).toHaveLength(1);
      expect(putCalls('/partner/ai/script-policy')[0]).toMatchObject({ unattendedAllowed: true });
      expect(mintStepUpGrant).not.toHaveBeenCalled();
      expect(queryByTestId('script-partner-stepup')).toBeNull();
    });

    it('surfaces a repeat STEP_UP_REQUIRED instead of silently re-opening the prompt', async () => {
      // No partnerId from the GET (version skew): the page cannot build a grant,
      // so the second Save is grant-less again and the server 403s again.
      mockRoutes({ partner: { ...partnerGetBody(true), partnerId: undefined }, partnerPutGated: true, usersMe: { mfaMethod: null }, passkeys: { passkeys: [{ id: 'pk-1' }] } });
      const { getByTestId } = renderPage();
      await waitFor(() => expect(getByTestId('script-partner-save')).toBeInTheDocument());

      fireEvent.click(getByTestId('script-partner-unattended-allowed'));
      fireEvent.click(getByTestId('script-partner-save'));
      await waitFor(() => expect(getByTestId('script-partner-stepup')).toBeInTheDocument());
      expect(showToast).not.toHaveBeenCalled();

      fireEvent.click(getByTestId('script-partner-save'));
      await waitFor(() => expect(putCalls('/partner/ai/script-policy')).toHaveLength(2));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
      expect(getByTestId('script-partner-error')).toBeInTheDocument();
      expect(mintStepUpGrant).not.toHaveBeenCalled();
    });

    it('does not blame the account when factor discovery itself fails', async () => {
      mockRoutes({ partner: partnerGetBody(true), partnerPutGated: true, usersMe: { mfaMethod: 'totp' } });
      const base = fetchWithAuth.getMockImplementation()!;
      fetchWithAuth.mockImplementation((url: string, init?: RequestInit) =>
        url === '/users/me' ? Promise.resolve(jsonRes({}, 500)) : base(url, init));
      const { getByTestId } = renderPage();
      await waitFor(() => expect(getByTestId('script-partner-save')).toBeInTheDocument());

      fireEvent.click(getByTestId('script-partner-unattended-allowed'));
      fireEvent.click(getByTestId('script-partner-save'));
      await waitFor(() => expect(getByTestId('script-partner-error')).toBeInTheDocument());
      expect(getByTestId('script-partner-error').textContent).not.toMatch(/authenticator app or passkey/);
    });

    it('tells an account with no usable factor why instead of showing an unusable prompt', async () => {
      mockRoutes({ partner: partnerGetBody(true), partnerPutGated: true, usersMe: { mfaMethod: null }, passkeys: { passkeys: [] } });
      const { getByTestId, queryByTestId } = renderPage();
      await waitFor(() => expect(getByTestId('script-partner-save')).toBeInTheDocument());

      fireEvent.click(getByTestId('script-partner-unattended-allowed'));
      fireEvent.click(getByTestId('script-partner-save'));
      await waitFor(() => expect(getByTestId('script-partner-error')).toBeInTheDocument());
      expect(queryByTestId('script-partner-stepup')).toBeNull();
      expect(mintStepUpGrant).not.toHaveBeenCalled();
    });

    it('clears the typed code when the save fails after the grant minted (#12888)', async () => {
      mockRoutes({ partner: partnerGetBody(true), partnerPutGated: true, usersMe: { mfaMethod: 'totp' }, passkeys: { passkeys: [] } });
      const base = fetchWithAuth.getMockImplementation()!;
      fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
        if (url === '/partner/ai/script-policy' && init?.method === 'PUT' && JSON.parse(String(init.body)).stepUpGrant) {
          return Promise.resolve(jsonRes({ error: 'boom' }, 500));
        }
        return base(url, init);
      });
      const { getByTestId } = renderPage();
      await waitFor(() => expect(getByTestId('script-partner-save')).toBeInTheDocument());

      fireEvent.click(getByTestId('script-partner-unattended-allowed'));
      fireEvent.click(getByTestId('script-partner-save'));
      await waitFor(() => expect(getByTestId('script-partner-stepup')).toBeInTheDocument());
      const input = within(getByTestId('script-partner-stepup')).getByTestId('approver-stepup-code') as HTMLInputElement;
      fireEvent.change(input, { target: { value: '123456' } });
      fireEvent.click(getByTestId('script-partner-save'));

      await waitFor(() => expect(getByTestId('script-partner-error')).toBeInTheDocument());
      expect(input.value).toBe('');
    });

    it('shows a mint failure beside the partner Save with a toast, and clears the typed code (#12888)', async () => {
      mockRoutes({ partner: partnerGetBody(true), partnerPutGated: true, usersMe: { mfaMethod: 'totp' }, passkeys: { passkeys: [] } });
      mintStepUpGrant.mockRejectedValueOnce(new StepUpMintError('invalid', 'Code rejected'));
      const { getByTestId } = renderPage();
      await waitFor(() => expect(getByTestId('script-partner-save')).toBeInTheDocument());

      fireEvent.click(getByTestId('script-partner-unattended-allowed'));
      fireEvent.click(getByTestId('script-partner-save'));
      await waitFor(() => expect(getByTestId('script-partner-stepup')).toBeInTheDocument());
      const input = within(getByTestId('script-partner-stepup')).getByTestId('approver-stepup-code') as HTMLInputElement;
      fireEvent.change(input, { target: { value: '123456' } });
      fireEvent.click(getByTestId('script-partner-save'));

      await waitFor(() => expect(getByTestId('script-partner-error')).toHaveAttribute('role', 'alert'));
      expect(getByTestId('script-partner-error').textContent).toBe('Code rejected');
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
      expect(input.value).toBe('');
    });
  });

  // #12776: the card sits far below the page banner, so its step-up failures
  // must render in the card itself.
  describe('MCP proposal ceiling step-up errors (#12776)', () => {
    async function saveCeiling(utils: ReturnType<typeof renderPage>) {
      const save = utils.getByTestId('script-mcp-ceiling-save');
      expect(save).toBeEnabled();
      // All routes resolve in memory. Flush the 403 and both factor reads
      // in the same act so assertions see the completed save attempt.
      await act(async () => { fireEvent.click(save); });
    }

    async function raiseCeiling() {
      const utils = await act(async () => renderPage());
      const select = utils.getByTestId('script-mcp-ceiling-select');
      expect(select).toHaveValue('none');
      fireEvent.change(select, { target: { value: 'low' } });
      expect(select).toHaveValue('low');
      await saveCeiling(utils);

      expect(putCalls(MCP_CEILING_URL)).toEqual([{ mcpUnattendedProposalMaxRisk: 'low' }]);
      expect(fetchWithAuth).toHaveBeenCalledWith('/users/me');
      expect(fetchWithAuth).toHaveBeenCalledWith('/auth/passkeys');
      return utils;
    }

    it('tells an account with no usable factor why inside the card, and reverts the select', async () => {
      mockRoutes({ partner: partnerGetBody(true), mcpPutGated: true, usersMe: { mfaMethod: null }, passkeys: { passkeys: [] } });
      const utils = await raiseCeiling();

      const error = utils.getByTestId('script-mcp-ceiling-error');
      expect(error.textContent).toMatch(/authenticator app or passkey/);
      expect(utils.queryByTestId('script-authoring-error')).toBeNull();
      expect(utils.getByTestId('script-mcp-ceiling-select')).toHaveValue('none');
      expect(utils.getByTestId('script-mcp-ceiling-save')).toBeDisabled();
      expect(utils.queryByTestId('script-mcp-ceiling-stepup')).toBeNull();
      expect(mintStepUpGrant).not.toHaveBeenCalled();

      // The explanation belongs to the abandoned choice; a new one clears it.
      fireEvent.change(utils.getByTestId('script-mcp-ceiling-select'), { target: { value: 'medium' } });
      expect(utils.queryByTestId('script-mcp-ceiling-error')).toBeNull();
    });

    it('shows a factor discovery failure inside the card and keeps the choice for a retry', async () => {
      mockRoutes({ partner: partnerGetBody(true), mcpPutGated: true, usersMe: { mfaMethod: 'totp' }, passkeys: { passkeys: [] } });
      const base = fetchWithAuth.getMockImplementation()!;
      let usersMeFails = true;
      fetchWithAuth.mockImplementation((url: string, init?: RequestInit) =>
        url === '/users/me' && usersMeFails ? Promise.resolve(jsonRes({}, 500)) : base(url, init));
      const utils = await raiseCeiling();

      const error = utils.getByTestId('script-mcp-ceiling-error');
      expect(error.textContent).toBe('Those settings could not be saved.');
      expect(utils.queryByTestId('script-authoring-error')).toBeNull();
      expect(utils.getByTestId('script-mcp-ceiling-select')).toHaveValue('low');

      usersMeFails = false;
      await saveCeiling(utils);
      expect(utils.getByTestId('script-mcp-ceiling-stepup')).toBeInTheDocument();
      expect(utils.queryByTestId('script-mcp-ceiling-error')).toBeNull();
    });

    it('opens the prompt in the card, then mints a grant bound to the new ceiling and saves with it', async () => {
      mockRoutes({ partner: partnerGetBody(true), mcpPutGated: true, usersMe: { mfaMethod: 'totp' }, passkeys: { passkeys: [] } });
      const utils = await raiseCeiling();

      const prompt = utils.getByTestId('script-mcp-ceiling-stepup');
      expect(utils.queryByTestId('script-mcp-ceiling-error')).toBeNull();
      expect(utils.queryByTestId('script-authoring-error')).toBeNull();
      expect(showToast).not.toHaveBeenCalled();

      fireEvent.change(within(prompt).getByTestId('approver-stepup-code'), { target: { value: '123456' } });
      await saveCeiling(utils);

      expect(putCalls(MCP_CEILING_URL)).toHaveLength(2);
      expect(putCalls(MCP_CEILING_URL)[1]).toEqual({ mcpUnattendedProposalMaxRisk: 'low', stepUpGrant: 'grant-1' });
      expect(mintStepUpGrant).toHaveBeenCalledWith({
        operation: 'ai_partner_mcp_proposal_ceiling',
        reauth: { method: 'totp', code: '123456' },
        resource: { partnerId: PARTNER_ID, mcpUnattendedProposalMaxRisk: 'low' },
      });
    });
  });

  it('reveals the org step-up on a WIDENING save the server gates, and binds the grant to the widening delta (#8096)', async () => {
    mockRoutes({
      org: orgGetBody({ policy: {
        ownerScope: 'organization',
        proposingEnabled: true,
        unattendedEnabled: true,
        maxUnattendedRiskTier: 'low',
        unattendedAllowedClasses: ['temp_files'],
        maxUnattendedPerHour: 5,
        protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
        unattendedEnabledAt: '2026-09-01T00:00:00.000Z',
      } }),
      orgPutGated: true,
      usersMe: { mfaMethod: 'totp' },
      passkeys: { passkeys: [] },
    });
    const { getByTestId } = renderPage();
    await waitFor(() => expect(getByTestId('script-authoring-org-card')).toBeInTheDocument());

    fireEvent.click(getByTestId('script-class-printing'));
    fireEvent.click(getByTestId('script-authoring-save'));
    await waitFor(() => expect(getByTestId('script-org-stepup')).toBeInTheDocument());
    expect(showToast).not.toHaveBeenCalled();
    expect(mintStepUpGrant).not.toHaveBeenCalled();

    fireEvent.change(within(getByTestId('script-org-stepup')).getByTestId('approver-stepup-code'), { target: { value: '111222' } });
    fireEvent.click(getByTestId('script-authoring-save'));
    await waitFor(() => expect(putCalls('/ai/script-policy')).toHaveLength(2));
    expect(putCalls('/ai/script-policy')[1]).toMatchObject({ stepUpGrant: 'grant-1' });
    expect(putCalls('/ai/script-policy')[1]).not.toHaveProperty('unattendedEnabled');
    expect(mintStepUpGrant).toHaveBeenCalledWith({
      operation: 'ai_script_lane_grant',
      reauth: { method: 'totp', code: '111222' },
      resource: {
        orgId: 'org-1',
        unattendedEnabled: true,
        widening: {
          maxUnattendedRiskTier: 'low',
          unattendedAllowedClasses: ['temp_files', 'printing'],
          maxUnattendedPerHour: 5,
          protectedResourcesEmptied: false,
          protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
          proposingEnabled: true,
        },
      },
    });
  });
  it('asks for the step-up when a save removes one protected entry while another remains, and binds the grant to that save', async () => {
    mockRoutes({
      org: orgGetBody({ policy: {
        ownerScope: 'organization',
        proposingEnabled: true,
        unattendedEnabled: true,
        maxUnattendedRiskTier: 'low',
        unattendedAllowedClasses: ['temp_files'],
        maxUnattendedPerHour: 5,
        protectedResources: { services: ['Spooler', 'WinDefend'], paths: [], registryKeys: [], deviceTags: [] },
        unattendedEnabledAt: '2026-09-01T00:00:00.000Z',
      } }),
      orgPutGated: true,
      usersMe: { mfaMethod: 'totp' },
      passkeys: { passkeys: [] },
    });
    const { getByTestId } = renderPage();
    await waitFor(() => expect(getByTestId('script-authoring-org-card')).toBeInTheDocument());

    fireEvent.change(getByTestId('script-protected-services'), { target: { value: 'Spooler' } });
    fireEvent.click(getByTestId('script-authoring-save'));
    await waitFor(() => expect(getByTestId('script-org-stepup')).toBeInTheDocument());

    fireEvent.change(within(getByTestId('script-org-stepup')).getByTestId('approver-stepup-code'), { target: { value: '333444' } });
    fireEvent.click(getByTestId('script-authoring-save'));
    await waitFor(() => expect(putCalls('/ai/script-policy')).toHaveLength(2));
    expect(putCalls('/ai/script-policy')[1]).toMatchObject({
      stepUpGrant: 'grant-1',
      protectedResources: { services: ['Spooler'] },
    });
    expect(mintStepUpGrant).toHaveBeenCalledWith({
      operation: 'ai_script_lane_grant',
      reauth: { method: 'totp', code: '333444' },
      resource: {
        orgId: 'org-1',
        unattendedEnabled: true,
        widening: {
          maxUnattendedRiskTier: 'low',
          unattendedAllowedClasses: ['temp_files'],
          maxUnattendedPerHour: 5,
          protectedResourcesEmptied: false,
          // The entries the save keeps, so the grant cannot approve a different removal.
          protectedResources: { services: ['Spooler'], paths: [], registryKeys: [], deviceTags: [] },
          proposingEnabled: true,
        },
      },
    });
  });
});

describe('ScriptAuthoringPage maturity label', () => {
  it('the heading carries the script_ai Beta badge', async () => {
    mockRoutes({});
    const { getByTestId, getByRole, findByTestId } = renderPage();
    await findByTestId('maturity-badge-script_ai');
    expect(getByRole('heading', { level: 1 })).toContainElement(getByTestId('maturity-badge-script_ai'));
  });
});

describe('ScriptAuthoringPage: leaving the page', () => {
  it('asks while a setting is changed, and not once it is put back', async () => {
    mockRoutes({ partner: partnerGetBody(true) });
    const page = renderPage();
    const resources = await page.findAllByRole('textbox');
    expect(asksBeforeLeaving()).toBe(false);
    const before = (resources[0] as HTMLTextAreaElement).value;
    fireEvent.change(resources[0]!, { target: { value: 'example-service' } });
    expect(asksBeforeLeaving()).toBe(true);
    fireEvent.change(resources[0]!, { target: { value: before } });
    expect(asksBeforeLeaving()).toBe(false);
  });

  it('asks while the MCP ceiling is changed', async () => {
    mockRoutes({ partner: partnerGetBody(true) });
    const page = renderPage();
    const ceiling = await page.findByTestId('script-mcp-ceiling-select');
    // The card takes its saved value in an effect after it is drawn: a change before that would be replaced.
    await act(async () => {});
    fireEvent.change(ceiling, { target: { value: 'low' } });
    expect(asksBeforeLeaving()).toBe(true);
    fireEvent.change(ceiling, { target: { value: 'none' } });
    expect(asksBeforeLeaving()).toBe(false);
  });
});

describe('ScriptAuthoringPage: a save leaves the other cards alone', () => {
  const ORG_POLICY = {
    ownerScope: 'organization', proposingEnabled: true, unattendedEnabled: false, maxUnattendedRiskTier: 'low',
    unattendedAllowedClasses: ['temp_files'], maxUnattendedPerHour: 5,
    protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] }, unattendedEnabledAt: null,
  };
  const ORG_URL = '/ai/script-policy';
  const PARTNER_URL = '/partner/ai/script-policy';
  const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });

  /** A server that keeps what is saved; `change` lets somebody else change it. */
  function mockServer() {
    const stored: Record<string, any> = { org: { ...ORG_POLICY }, partner: { ...PARTNER_POLICY_ALLOWED }, effective: { ...EFFECTIVE } };
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      const put = init?.method === 'PUT' ? JSON.parse(String(init.body)) : null;
      if (url === ORG_URL) {
        if (put) return jsonRes({ policy: (stored.org = { ...stored.org, ...put }) });
        return jsonRes(orgGetBody({ policy: stored.org, effective: stored.effective }));
      }
      if (url === PARTNER_URL || url === MCP_CEILING_URL) {
        if (put) return jsonRes({ policy: (stored.partner = { ...stored.partner, ...put }) });
        return jsonRes(partnerGetBody(true, stored.partner));
      }
      return jsonRes({}, 404);
    });
    return stored;
  }
  const reads = (url: string) => fetchWithAuth.mock.calls.filter(([u, init]) => u === url && init?.method === undefined).length;
  const savedTimes = (n: number) => waitFor(() =>
    expect(showToast.mock.calls.filter(([toast]) => toast.type === 'success')).toHaveLength(n));

  it('keeps what was typed for the organization when the partner card is saved', async () => {
    mockServer();
    const { findByTestId, getByTestId } = renderPage();
    type(await findByTestId('script-max-per-hour'), '3');
    type(getByTestId('script-protected-services'), 'Spooler');
    fireEvent.click(getByTestId('script-partner-save'));
    await savedTimes(1);
    await waitFor(() => expect(getByTestId('script-partner-save')).toBeEnabled());
    expect(getByTestId('script-max-per-hour')).toHaveValue(3);
    expect(getByTestId('script-protected-services')).toHaveValue('Spooler');
    expect(asksBeforeLeaving()).toBe(true);
  });

  it('keeps what was typed for the partner when the organization card is saved', async () => {
    mockServer();
    const { findByTestId, getByTestId } = renderPage();
    type(await findByTestId('script-partner-max-per-hour'), '7');
    fireEvent.click(getByTestId('script-authoring-save'));
    await savedTimes(1);
    await waitFor(() => expect(getByTestId('script-authoring-save')).toBeEnabled());
    expect(getByTestId('script-partner-max-per-hour')).toHaveValue(7);
    expect(reads(PARTNER_URL)).toBe(1);
    expect(asksBeforeLeaving()).toBe(true);
  });

  it('saves both changed cards one after the other, each with what was typed', async () => {
    const stored = mockServer();
    const { findByTestId, getByTestId } = renderPage();
    type(await findByTestId('script-partner-max-per-hour'), '7');
    type(getByTestId('script-max-per-hour'), '3');
    fireEvent.click(getByTestId('script-partner-save'));
    await savedTimes(1);
    await waitFor(() => expect(getByTestId('script-partner-save')).toBeEnabled());
    expect(getByTestId('script-partner-max-per-hour')).toHaveValue(7);
    fireEvent.click(getByTestId('script-authoring-save'));
    await savedTimes(2);
    await waitFor(() => expect(getByTestId('script-authoring-save')).toBeEnabled());
    expect(stored.partner.maxUnattendedPerHour).toBe(7);
    expect(stored.org.maxUnattendedPerHour).toBe(3);
    expect(asksBeforeLeaving()).toBe(false);
  });

  it('shows the new ceiling to an organization card that has unsaved edits', async () => {
    const stored = mockServer();
    const { findByTestId, getByTestId } = renderPage();
    type(await findByTestId('script-max-per-hour'), '3');
    expect(getByTestId('script-class-packages')).toBeDisabled();
    fireEvent.click(getByTestId('script-partner-class-packages'));
    stored.effective = { ...EFFECTIVE, unattendedAllowedClasses: ['temp_files', 'printing', 'packages'] };
    fireEvent.click(getByTestId('script-partner-save'));
    await waitFor(() => expect(getByTestId('script-class-packages')).toBeEnabled());
    expect(getByTestId('script-max-per-hour')).toHaveValue(3);
  });

  it('takes the newer values of an organization card that nobody changed', async () => {
    const stored = mockServer();
    const { findByTestId, getByTestId } = renderPage();
    expect(await findByTestId('script-max-per-hour')).toHaveValue(5);
    stored.org = { ...stored.org, maxUnattendedPerHour: 2 };
    fireEvent.click(getByTestId('script-partner-save'));
    await waitFor(() => expect(getByTestId('script-max-per-hour')).toHaveValue(2));
  });

  it('keeps what is typed while the save of the same card runs', async () => {
    mockServer();
    const { findByTestId, getByTestId } = renderPage();
    type(await findByTestId('script-max-per-hour'), '3');
    fireEvent.click(getByTestId('script-authoring-save'));
    type(getByTestId('script-protected-services'), 'Spooler');
    await savedTimes(1);
    await waitFor(() => expect(getByTestId('script-authoring-save')).toBeEnabled());
    expect(getByTestId('script-max-per-hour')).toHaveValue(3);
    expect(getByTestId('script-protected-services')).toHaveValue('Spooler');
  });

  describe('while the read after a save still runs', () => {
    /** Every read from now on waits for the test. */
    function holdReads() {
      const answer = fetchWithAuth.getMockImplementation()!;
      const held: Array<{ url: string; end: () => Promise<void> }> = [];
      fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
        if (init?.method) return answer(url, init);
        const then = answer(url, init) as Promise<Response>;
        return new Promise((resolve) => {
          held.push({ url, end: () => act(async () => { resolve(await then); }) });
        });
      });
      return held;
    }

    it('the organization card is free, and what is typed and saved next is what stays', async () => {
      const stored = mockServer();
      const { findByTestId, getByTestId } = renderPage();
      type(await findByTestId('script-max-per-hour'), '3');
      const held = holdReads();
      fireEvent.click(getByTestId('script-authoring-save'));
      fireEvent.click(getByTestId('script-authoring-save'));
      await savedTimes(1);
      await waitFor(() => expect(getByTestId('script-authoring-save')).toBeEnabled());
      expect(held).toHaveLength(1);
      expect(putCalls(ORG_URL)).toHaveLength(1);
      expect(asksBeforeLeaving()).toBe(false);

      type(getByTestId('script-max-per-hour'), '4');
      fireEvent.click(getByTestId('script-authoring-save'));
      await savedTimes(2);
      expect(stored.org.maxUnattendedPerHour).toBe(4);
      await held[1]!.end();
      await held[0]!.end();
      expect(getByTestId('script-max-per-hour')).toHaveValue(4);
      expect(asksBeforeLeaving()).toBe(false);
    });

    it('the partner card is free, and what is typed meanwhile stays', async () => {
      mockServer();
      const { findByTestId, getByTestId } = renderPage();
      type(await findByTestId('script-partner-max-per-hour'), '7');
      const held = holdReads();
      fireEvent.click(getByTestId('script-partner-save'));
      await savedTimes(1);
      await waitFor(() => expect(getByTestId('script-partner-save')).toBeEnabled());
      expect(held.map(({ url }) => url).sort()).toEqual([ORG_URL, PARTNER_URL]);
      expect(putCalls(PARTNER_URL)).toHaveLength(1);
      expect(asksBeforeLeaving()).toBe(false);
      type(getByTestId('script-partner-max-per-hour'), '8');
      for (const read of held) await read.end();
      expect(getByTestId('script-partner-max-per-hour')).toHaveValue(8);
    });

    it('the MCP ceiling is free with the new value, which is not sent again', async () => {
      const stored = mockServer();
      const { findByTestId, getByTestId } = renderPage();
      const select = await findByTestId('script-mcp-ceiling-select');
      type(select, 'low');
      const held = holdReads();
      fireEvent.click(getByTestId('script-mcp-ceiling-save'));
      await savedTimes(1);
      await waitFor(() => expect(select).toBeEnabled());
      expect(held).toHaveLength(1);
      expect(select).toHaveValue('low');
      expect(getByTestId('script-mcp-ceiling-save')).toBeDisabled();
      expect(asksBeforeLeaving()).toBe(false);

      type(select, 'medium');
      fireEvent.click(getByTestId('script-mcp-ceiling-save'));
      await savedTimes(2);
      expect(stored.partner.mcpUnattendedProposalMaxRisk).toBe('medium');
      await held[1]!.end();
      await held[0]!.end();
      expect(select).toHaveValue('medium');
      expect(putCalls(MCP_CEILING_URL)).toHaveLength(2);
    });
  });

  it('keeps the typed limits and the chosen MCP ceiling when the other of the two is saved', async () => {
    const stored = mockServer();
    const { findByTestId, getByTestId } = renderPage();
    type(await findByTestId('script-mcp-ceiling-select'), 'low');
    fireEvent.click(getByTestId('script-partner-save'));
    await savedTimes(1);
    await waitFor(() => expect(getByTestId('script-partner-save')).toBeEnabled());
    expect(getByTestId('script-mcp-ceiling-select')).toHaveValue('low');

    type(getByTestId('script-partner-max-per-hour'), '7');
    fireEvent.click(getByTestId('script-mcp-ceiling-save'));
    await savedTimes(2);
    await waitFor(() => expect(getByTestId('script-mcp-ceiling-select')).toBeEnabled());
    expect(stored.partner.mcpUnattendedProposalMaxRisk).toBe('low');
    expect(getByTestId('script-mcp-ceiling-select')).toHaveValue('low');
    expect(getByTestId('script-mcp-ceiling-save')).toBeDisabled();
    expect(getByTestId('script-partner-max-per-hour')).toHaveValue(7);
  });

  it('keeps what was typed for the partner when a later read of it fails, until Retry', async () => {
    mockServer();
    const { findByTestId, getByTestId, rerender } = renderPage();
    type(await findByTestId('script-partner-max-per-hour'), '7');
    const base = fetchWithAuth.getMockImplementation()!;
    let broken = true;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) =>
      broken && url === PARTNER_URL ? Promise.resolve(jsonRes({}, 500)) : base(url, init));
    orgScopeState.orgId = 'org-2';
    rerender(<ScriptAuthoringPage />);
    await findByTestId('script-partner-read-error');
    expect(asksBeforeLeaving()).toBe(true);
    broken = false;
    fireEvent.click(getByTestId('script-partner-read-error-retry'));
    await findByTestId('script-partner-save');
    expect(getByTestId('script-partner-max-per-hour')).toHaveValue(7);
  });

  const service = (name: string) => ({ services: [name], paths: [], registryKeys: [], deviceTags: [] });

  it('keeps the edits of a card and takes what somebody else stored in its other fields', async () => {
    const stored = mockServer();
    const { findByTestId, getByTestId } = renderPage();
    type(await findByTestId('script-max-per-hour'), '3');
    stored.org = { ...stored.org, protectedResources: service('Spooler') };
    fireEvent.click(getByTestId('script-partner-save'));
    await waitFor(() => expect(getByTestId('script-protected-services')).toHaveValue('Spooler'));
    expect(getByTestId('script-max-per-hour')).toHaveValue(3);

    await waitFor(() => expect(getByTestId('script-partner-save')).toBeEnabled());
    fireEvent.click(getByTestId('script-authoring-save'));
    await savedTimes(2);
    expect(stored.org).toMatchObject({ maxUnattendedPerHour: 3, protectedResources: service('Spooler') });
  });

  it('keeps the edits of the partner card and takes what somebody else stored in its other fields', async () => {
    const stored = mockServer();
    const { findByTestId, getByTestId } = renderPage();
    type(await findByTestId('script-partner-max-per-hour'), '7');
    type(getByTestId('script-mcp-ceiling-select'), 'low');
    stored.partner = { ...stored.partner, protectedResources: service('Spooler') };
    fireEvent.click(getByTestId('script-mcp-ceiling-save'));
    await waitFor(() => expect(getByTestId('script-partner-protected-services')).toHaveValue('Spooler'));
    expect(getByTestId('script-partner-max-per-hour')).toHaveValue(7);
  });

  it('shows the stored values after a save that ends when its organization was left and chosen again', async () => {
    mockServer();
    const { findByTestId, getByTestId, rerender } = renderPage();
    type(await findByTestId('script-max-per-hour'), '3');
    const base = fetchWithAuth.getMockImplementation()!;
    let finishSave = () => {};
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => (init?.method === 'PUT'
      ? new Promise((resolve) => { finishSave = () => resolve(base(url, init)); })
      : base(url, init)));
    fireEvent.click(getByTestId('script-authoring-save'));
    for (const org of ['org-2', 'org-1']) {
      orgScopeState.orgId = org;
      rerender(<ScriptAuthoringPage />);
      expect(await findByTestId('script-max-per-hour')).toHaveValue(5);
    }
    // The read after the save answers later than the page shows the save.
    let answer = () => {};
    const slow = new Promise<void>((resolve) => { answer = resolve; });
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      await slow;
      return base(url, init);
    });
    await act(async () => finishSave());
    await act(async () => answer());
    await waitFor(() => expect(getByTestId('script-max-per-hour')).toHaveValue(3));
    expect(asksBeforeLeaving()).toBe(false);
  });

  it('keeps the chosen MCP ceiling when somebody else stored another one and the partner card is saved', async () => {
    const stored = mockServer();
    const { findByTestId, getByTestId } = renderPage();
    type(await findByTestId('script-mcp-ceiling-select'), 'low');
    stored.partner = { ...stored.partner, mcpUnattendedProposalMaxRisk: 'medium' };
    fireEvent.click(getByTestId('script-partner-save'));
    await savedTimes(1);
    await waitFor(() => expect(getByTestId('script-partner-save')).toBeEnabled());
    expect(getByTestId('script-mcp-ceiling-select')).toHaveValue('low');
    expect(asksBeforeLeaving()).toBe(true);

    fireEvent.click(getByTestId('script-mcp-ceiling-save'));
    await savedTimes(2);
    expect(stored.partner.mcpUnattendedProposalMaxRisk).toBe('low');
    await waitFor(() => expect(getByTestId('script-mcp-ceiling-select')).toBeEnabled());
    expect(getByTestId('script-mcp-ceiling-select')).toHaveValue('low');
    expect(asksBeforeLeaving()).toBe(false);
  });

  it('shows the MCP ceiling that somebody else stored when nobody chose one and the partner card is saved', async () => {
    const stored = mockServer();
    const { findByTestId, getByTestId } = renderPage();
    expect(await findByTestId('script-mcp-ceiling-select')).toHaveValue('none');
    stored.partner = { ...stored.partner, mcpUnattendedProposalMaxRisk: 'medium' };
    fireEvent.click(getByTestId('script-partner-save'));
    await savedTimes(1);
    await waitFor(() => expect(getByTestId('script-mcp-ceiling-select')).toHaveValue('medium'));
    expect(asksBeforeLeaving()).toBe(false);

    // The value shown before is a choice now, and can be saved.
    type(getByTestId('script-mcp-ceiling-select'), 'none');
    expect(getByTestId('script-mcp-ceiling-save')).toBeEnabled();
  });

  it('keeps the chosen MCP ceiling when the partner card was saved and cannot be read again', async () => {
    mockServer();
    const { findByTestId, getByTestId, queryByTestId } = renderPage();
    type(await findByTestId('script-partner-max-per-hour'), '7');
    type(getByTestId('script-mcp-ceiling-select'), 'low');
    const base = fetchWithAuth.getMockImplementation()!;
    let broken = true;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) =>
      broken && url === PARTNER_URL && !init?.method ? Promise.resolve(jsonRes({}, 500)) : base(url, init));
    fireEvent.click(getByTestId('script-partner-save'));
    await findByTestId('script-partner-read-error');
    broken = false;
    fireEvent.click(getByTestId('script-partner-read-error-retry'));
    await findByTestId('script-partner-save');
    expect(queryByTestId('script-partner-read-error')).toBeNull();
    expect(getByTestId('script-mcp-ceiling-select')).toHaveValue('low');
    expect(getByTestId('script-partner-max-per-hour')).toHaveValue(7);
  });
});

describe('the organization card', () => {
  it('names the organization it is about', async () => {
    mockRoutes({});
    const { findByTestId } = renderPage();
    const name = await findByTestId('script-authoring-org-name');
    expect(name).toHaveTextContent('Acme');
    expect(within(name).getByRole('link')).toHaveAttribute('href', '/organizations/org-1');
  });
});
