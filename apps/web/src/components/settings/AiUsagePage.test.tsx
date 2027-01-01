import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, within, waitFor, act } from '@testing-library/react';

const fetchWithAuth = vi.fn();
const viewer = vi.hoisted(() => ({ user: { id: 'viewer', name: 'Sam Reed', permissions: [{ resource: 'users', action: 'read' }] } }));
// Who may open an organization has its own test (recordLinks.test.tsx).
vi.mock('@/hooks/useOpensRecords', () => ({ useOpensRecords: () => ({ org: true, site: true }) }));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  useAuthStore: (select: (s: typeof viewer) => unknown) => select(viewer),
}));
const orgState: { currentOrgId: string | null } = { currentOrgId: null };
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (select?: (state: unknown) => unknown) => {
    const state = { currentOrgId: orgState.currentOrgId, organizations: [{ id: 'org-9', name: 'Acme' }] };
    return select ? select(state) : state;
  },
}));

import AiUsagePage from './AiUsagePage';
import { useFeaturesStore } from '../../stores/featuresStore';

// Every test below scopes its queries to its OWN render's container via
// `within(container)` instead of the shared `screen` (which binds to
// `document.body`). Under real suite-order/CPU-load conditions a previous
// test's `cleanup()` can still be settling when this test's body starts (both
// are async and RTL's afterEach isn't guaranteed to have unmounted yet), so a
// global `screen` query can silently match the PRIOR test's still-mounted
// instance instead of this one. Scoping to `container` makes every query
// order-independent regardless of how fast a neighbouring test's teardown
// runs (#4601).
function renderPage() {
  const { container, ...utils } = render(<AiUsagePage />);
  return { container, ...utils, ...within(container) };
}

function jsonRes(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

function usageBody(billedTo?: 'platform' | 'partner_key', catalogEndpointName?: string | null) {
  return {
    daily: { inputTokens: 10, outputTokens: 20, totalCostCents: 5, messageCount: 1 },
    monthly: { inputTokens: 100, outputTokens: 200, totalCostCents: 50, messageCount: 10 },
    budget: null,
    ...(billedTo ? { billedTo } : {}),
    ...(catalogEndpointName !== undefined ? { catalogEndpointName } : {}),
  };
}

function mockUsage(billedTo?: 'platform' | 'partner_key', catalogEndpointName?: string | null) {
  fetchWithAuth.mockImplementation((url: string) => {
    if (url === '/ai/usage') return Promise.resolve(jsonRes(usageBody(billedTo, catalogEndpointName)));
    if (url.startsWith('/ai/admin/sessions')) return Promise.resolve(jsonRes({ data: [] }));
    return Promise.resolve(jsonRes({ data: [] }));
  });
}

beforeEach(() => {
  fetchWithAuth.mockReset();
});

describe('AiUsagePage model breakdown', () => {
  it('mounts the usage breakdown scoped to the selected org, above Recent Sessions', async () => {
    orgState.currentOrgId = 'org-9';
    mockUsage();
    const { getByTestId, getByText } = renderPage();
    await waitFor(() => expect(getByText('Recent Sessions')).toBeInTheDocument());
    const card = getByTestId('ai-usage-breakdown');
    expect(card.compareDocumentPosition(getByText('Recent Sessions')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The card mounts in the same async commit that renders Recent Sessions, and
    // fetches from a passive effect React may flush a task later — so wait for the
    // request rather than asserting it synchronously (CI flake on PR #7701).
    await waitFor(() => expect(
      fetchWithAuth.mock.calls.some(([u]) => /^\/ai\/models\/usage\?groupBy=model.*orgId=org-9/.test(String(u))),
    ).toBe(true));
    orgState.currentOrgId = null;
  });
});

describe('AiUsagePage billedTo indicator', () => {
  it('renders the partner-key billing note when usage is billed to the partner key', async () => {
    mockUsage('partner_key');
    const { getByTestId } = renderPage();

    await waitFor(() => expect(getByTestId('ai-usage-billed-to-note')).toBeInTheDocument());
    expect(getByTestId('ai-usage-billed-to-note').textContent)
      .toContain('Billed to your key — AI usage goes to your own Anthropic account, not Breeze AI credits');
  });

  it('does not render the note when usage is billed to the platform', async () => {
    mockUsage('platform');
    const { getByText, queryByTestId } = renderPage();

    await waitFor(() => expect(getByText('Recent Sessions')).toBeInTheDocument());
    expect(queryByTestId('ai-usage-billed-to-note')).toBeNull();
  });

  it('does not render the note when the response omits billedTo (older API)', async () => {
    mockUsage(undefined);
    const { getByText, queryByTestId } = renderPage();

    await waitFor(() => expect(getByText('Recent Sessions')).toBeInTheDocument());
    expect(queryByTestId('ai-usage-billed-to-note')).toBeNull();
  });

  it('names the catalog endpoint when session provenance carries one (#3922 W4)', async () => {
    mockUsage('partner_key', 'OpenRouter');
    const { getByTestId } = renderPage();

    await waitFor(() => expect(getByTestId('ai-usage-billed-to-note')).toBeInTheDocument());
    expect(getByTestId('ai-usage-billed-to-note').textContent).toContain('OpenRouter');
  });

  it('falls back to the generic partner-key note when no catalog endpoint is named', async () => {
    mockUsage('partner_key', null);
    const { getByTestId } = renderPage();

    await waitFor(() => expect(getByTestId('ai-usage-billed-to-note')).toBeInTheDocument());
    expect(getByTestId('ai-usage-billed-to-note').textContent)
      .toContain('Billed to your key — AI usage goes to your own Anthropic account, not Breeze AI credits');
  });
});

// #4388 W04: the credits StatCard only appears when the API actually sent a
// cached partner balance: the existing `usageBody()` fixture never sets it,
// so every other describe block in this file keeps proving the card stays
// hidden by default.
describe('AiUsagePage credits stat card (#4388 W04)', () => {
  function mockUsageWithCredits(credits: { remaining: number; includedBalance: number; purchasedBalance: number; fetchedAt: string } | null) {
    fetchWithAuth.mockImplementation((url: string) => {
      if (url === '/ai/usage') return Promise.resolve(jsonRes({ ...usageBody(), credits }));
      if (url.startsWith('/ai/admin/sessions')) return Promise.resolve(jsonRes({ data: [] }));
      return Promise.resolve(jsonRes({ data: [] }));
    });
  }

  it('renders the credits remaining stat card when usage.credits is present', async () => {
    mockUsageWithCredits({ remaining: 1240, includedBalance: 0, purchasedBalance: 1240, fetchedAt: '2026-09-01T00:00:00.000Z' });
    const { getByText } = renderPage();

    await waitFor(() => expect(getByText('Breeze AI credits remaining')).toBeInTheDocument());
    expect(getByText('1,240')).toBeInTheDocument();
  });

  // A zero balance is exactly when the card matters most: the object is
  // present, so the card must render "0" rather than vanish the way a
  // truthiness check on `remaining` would make it.
  it('still renders the card, showing 0, when the balance is exhausted', async () => {
    mockUsageWithCredits({ remaining: 0, includedBalance: 0, purchasedBalance: 0, fetchedAt: '2026-09-01T00:00:00.000Z' });
    const { getByText } = renderPage();

    await waitFor(() => expect(getByText('Breeze AI credits remaining')).toBeInTheDocument());
    expect(getByText('0')).toBeInTheDocument();
  });

  it('does not render the credits stat card when usage.credits is null', async () => {
    mockUsageWithCredits(null);
    const { getByText, queryByText } = renderPage();

    await waitFor(() => expect(getByText('Recent Sessions')).toBeInTheDocument());
    expect(queryByText('Breeze AI credits remaining')).toBeNull();
  });

  it('does not render the credits stat card when the response omits credits (older API)', async () => {
    mockUsage('platform');
    const { getByText, queryByText } = renderPage();

    await waitFor(() => expect(getByText('Recent Sessions')).toBeInTheDocument());
    expect(queryByText('Breeze AI credits remaining')).toBeNull();
  });
});

describe('AiUsagePage effective-settings parallel fetch', () => {
  beforeEach(() => {
    orgState.currentOrgId = 'org-1';
  });

  afterEach(() => {
    orgState.currentOrgId = null;
  });

  it('dispatches the effective-settings request up front, not after usage/sessions resolve', async () => {
    let resolveUsage!: (v: Response) => void;
    const usagePromise = new Promise<Response>((resolve) => { resolveUsage = resolve; });
    let resolveSessions!: (v: Response) => void;
    const sessionsPromise = new Promise<Response>((resolve) => { resolveSessions = resolve; });
    let resolveEff!: (v: Response) => void;
    const effPromise = new Promise<Response>((resolve) => { resolveEff = resolve; });

    fetchWithAuth.mockImplementation((url: string) => {
      if (url === '/ai/usage') return usagePromise;
      if (url.startsWith('/ai/admin/sessions')) return sessionsPromise;
      if (url === '/orgs/organizations/org-1/effective-settings') return effPromise;
      return Promise.resolve(jsonRes({}));
    });

    renderPage();

    // Flush a microtask tick without resolving any of the three promises, so
    // this only passes if effective-settings was requested in the same
    // up-front batch as usage/sessions rather than chained after them.
    await act(async () => { await Promise.resolve(); });

    const calledUrls = fetchWithAuth.mock.calls.map((c) => c[0]);
    expect(calledUrls).toContain('/orgs/organizations/org-1/effective-settings');

    // Clean up so no promise is left dangling across tests.
    resolveUsage(jsonRes(usageBody()));
    resolveSessions(jsonRes({ data: [] }));
    resolveEff(jsonRes({ locked: [] }));
    await act(async () => { await Promise.resolve(); });
  });
});

// #6004: the org budget FORM moved to the org settings AI tab. What is left
// here is a read-only panel whose job is to say where each effective value
// comes from — and, crucially, a page that can never issue a budget PUT.
describe('AiUsagePage effective budget panel (#6004)', () => {
  const EFFECTIVE_DEFAULTS = {
    enabled: true,
    monthlyBudgetCents: null,
    dailyBudgetCents: null,
    maxTurnsPerSession: 50,
    messagesPerMinutePerUser: 20,
    messagesPerHourPerOrg: 200,
    approvalMode: 'per_step',
    alertThresholdPercents: [50, 80, 95],
  };

  function mockOrg(aiBudgets: Record<string, unknown>, locked: string[] = []) {
    fetchWithAuth.mockImplementation((url: string) => {
      if (url === '/ai/usage') return Promise.resolve(jsonRes(usageBody('platform')));
      if (url.startsWith('/ai/admin/sessions')) return Promise.resolve(jsonRes({ data: [] }));
      if (url === '/orgs/organizations/org-1/effective-settings') {
        return Promise.resolve(jsonRes({ effective: { aiBudgets }, locked }));
      }
      return Promise.resolve(jsonRes({}));
    });
  }

  beforeEach(() => { orgState.currentOrgId = 'org-1'; });
  afterEach(() => { orgState.currentOrgId = null; });

  it('no longer renders the Budget Configuration form', async () => {
    mockOrg(EFFECTIVE_DEFAULTS);
    const { findByTestId, queryByText, queryByTestId } = renderPage();

    await findByTestId('ai-effective-budget');
    expect(queryByText('Budget Configuration')).toBeNull();
    expect(queryByTestId('ai-budget-save')).toBeNull();
    expect(queryByTestId('ai-budget-thresholds-input')).toBeNull();
  });

  it('renders each field\'s effective value, not just its provenance', async () => {
    mockOrg({
      ...EFFECTIVE_DEFAULTS,
      enabled: false,
      approvalMode: 'auto_approve',
      dailyBudgetCents: 1250,
      alertThresholdPercents: [60, 90],
    });
    const { findByTestId, getByTestId } = renderPage();

    expect((await findByTestId('ai-effective-budget-value-enabled')).textContent).toBe('Disabled');
    expect(getByTestId('ai-effective-budget-value-approvalMode').textContent).toBe('Auto Approve');
    expect(getByTestId('ai-effective-budget-value-dailyBudgetCents').textContent).toContain('12.50');
    expect(getByTestId('ai-effective-budget-value-monthlyBudgetCents').textContent).toBe('No limit');
    expect(getByTestId('ai-effective-budget-value-alertThresholdPercents').textContent).toBe('60%, 90%');
    expect(getByTestId('ai-effective-budget-value-maxTurnsPerSession').textContent).toBe('50');
  });

  it('renders an empty threshold ladder as off rather than as a blank cell', async () => {
    mockOrg({ ...EFFECTIVE_DEFAULTS, alertThresholdPercents: [] });
    const { findByTestId } = renderPage();

    expect((await findByTestId('ai-effective-budget-value-alertThresholdPercents')).textContent).toBe('Off');
  });

  it('marks a partner-locked field as partner-sourced and links to the partner tab', async () => {
    mockOrg({ ...EFFECTIVE_DEFAULTS, monthlyBudgetCents: 9900 }, ['aiBudgets.monthlyBudgetCents']);
    const { findByTestId } = renderPage();

    const chip = await findByTestId('ai-effective-budget-source-monthlyBudgetCents');
    expect(chip.textContent).toContain('Set by partner');
    expect(chip.getAttribute('href')).toBe('/settings/partner#ai-budgets');
    expect((await findByTestId('ai-effective-budget-value-monthlyBudgetCents')).textContent).toContain('99');
  });

  it('marks an org-set field as organization-sourced and links to the org AI tab', async () => {
    mockOrg({ ...EFFECTIVE_DEFAULTS, maxTurnsPerSession: 12 });
    const { findByTestId } = renderPage();

    const chip = await findByTestId('ai-effective-budget-source-maxTurnsPerSession');
    expect(chip.textContent).toContain('Set by organization');
    expect(chip.getAttribute('href')).toBe('/settings/organizations/org-1#ai');
  });

  it('marks an untouched field as coming from the defaults, with no link', async () => {
    mockOrg(EFFECTIVE_DEFAULTS);
    const { findByTestId } = renderPage();

    const chip = await findByTestId('ai-effective-budget-source-messagesPerHourPerOrg');
    expect(chip.textContent).toContain('Default');
    expect(chip.tagName).not.toBe('A');
  });

  // #13578 — an organization user without organizations:read gets only the
  // session timeout from effective-settings. No aiBudgets is not "every value
  // is the default": the panel says the budget is unavailable.
  it('an answer without aiBudgets reads as unavailable, never as the defaults', async () => {
    fetchWithAuth.mockImplementation((url: string) => {
      if (url === '/ai/usage') return Promise.resolve(jsonRes(usageBody('platform')));
      if (url.startsWith('/ai/admin/sessions')) return Promise.resolve(jsonRes({ data: [] }));
      if (url === '/orgs/organizations/org-1/effective-settings') {
        return Promise.resolve(jsonRes({ effective: { security: { sessionTimeout: 45 } } }));
      }
      return Promise.resolve(jsonRes({ data: [] }));
    });
    const { findByTestId, queryByTestId } = renderPage();

    expect(await findByTestId('ai-effective-budget-unavailable')).toBeTruthy();
    expect(queryByTestId('ai-effective-budget-source-messagesPerHourPerOrg')).toBeNull();
  });
});

describe('AiUsagePage with the switcher on All organizations (#6004)', () => {
  beforeEach(() => { orgState.currentOrgId = null; });

  it('prompts for an org instead of rendering a form, and never PUTs a budget', async () => {
    mockUsage('platform');
    const { findByTestId, queryByTestId, queryByText } = renderPage();

    const prompt = await findByTestId('ai-usage-select-org-prompt');
    expect(prompt.textContent).toContain('Select an organization');
    expect(within(prompt).getByRole('link').getAttribute('href')).toBe('/settings/partner#ai-budgets');

    expect(queryByTestId('ai-effective-budget')).toBeNull();
    expect(queryByTestId('ai-budget-save')).toBeNull();
    expect(queryByText('Budget Configuration')).toBeNull();

    // The 400 in the report came from a Save this page can no longer issue.
    const puts = fetchWithAuth.mock.calls.filter(
      ([, init]) => (init as RequestInit | undefined)?.method === 'PUT',
    );
    expect(puts).toEqual([]);
  });
});

describe('AiUsagePage when effective settings cannot be read (#6004)', () => {
  beforeEach(() => { orgState.currentOrgId = 'org-1'; });
  afterEach(() => { orgState.currentOrgId = null; });

  it('names the failure instead of showing the All-organizations prompt', async () => {
    fetchWithAuth.mockImplementation((url: string) => {
      if (url === '/ai/usage') return Promise.resolve(jsonRes(usageBody('platform')));
      if (url.startsWith('/ai/admin/sessions')) return Promise.resolve(jsonRes({ data: [] }));
      if (url === '/orgs/organizations/org-1/effective-settings') return Promise.reject(new Error('boom'));
      return Promise.resolve(jsonRes({}));
    });
    const { findByTestId, queryByTestId } = renderPage();

    await findByTestId('ai-effective-budget-unavailable');
    expect(queryByTestId('ai-usage-select-org-prompt')).toBeNull();
    expect(queryByTestId('ai-effective-budget')).toBeNull();
  });
});

describe('AiUsagePage fired-alert badge vs the current effective budget (sweep E8)', () => {
  const EFFECTIVE_DEFAULTS = {
    enabled: true,
    monthlyBudgetCents: null,
    dailyBudgetCents: null,
    maxTurnsPerSession: 50,
    messagesPerMinutePerUser: 20,
    messagesPerHourPerOrg: 200,
    approvalMode: 'per_step',
    alertThresholdPercents: [50, 80, 95],
  };

  function usageWithFired(fired: Array<{ period: string; periodKey: string; thresholdPct: number; createdAt: string; deliveredAt: string | null }>) {
    return { ...usageBody('platform'), alerts: { fired } };
  }

  function mockOrg(aiBudgets: Record<string, unknown>, fired: Array<{ period: string; periodKey: string; thresholdPct: number; createdAt: string; deliveredAt: string | null }>) {
    fetchWithAuth.mockImplementation((url: string) => {
      if (url === '/ai/usage') return Promise.resolve(jsonRes(usageWithFired(fired)));
      if (url.startsWith('/ai/admin/sessions')) return Promise.resolve(jsonRes({ data: [] }));
      if (url === '/orgs/organizations/org-1/effective-settings') {
        return Promise.resolve(jsonRes({ effective: { aiBudgets }, locked: [] }));
      }
      return Promise.resolve(jsonRes({}));
    });
  }

  const MONTHLY_80 = { period: 'monthly', periodKey: '2026-09', thresholdPct: 80, createdAt: '2026-09-24T00:00:00.000Z', deliveredAt: null };

  beforeEach(() => { orgState.currentOrgId = 'org-1'; });
  afterEach(() => { orgState.currentOrgId = null; });

  it('hides a fired monthly badge once the effective monthly budget reads "No limit"', async () => {
    mockOrg(EFFECTIVE_DEFAULTS, [MONTHLY_80]);
    const { findByTestId, queryByTestId } = renderPage();

    // Wait for the effective-budget panel (confirms the "No limit" fetch
    // resolved) before asserting the badge is gone — otherwise this could
    // pass on the pre-fix render before effectiveBudget ever loads.
    await findByTestId('ai-effective-budget-value-monthlyBudgetCents');
    expect(queryByTestId('ai-budget-fired-rungs')).toBeNull();
  });

  it('still shows a fired monthly badge when the effective monthly budget is set', async () => {
    mockOrg({ ...EFFECTIVE_DEFAULTS, monthlyBudgetCents: 9900 }, [MONTHLY_80]);
    const { findByTestId } = renderPage();

    const badge = await findByTestId('ai-budget-fired-rungs');
    expect(badge.textContent).toContain('80% monthly alert sent');
  });
});

// #9450: Buy credits next to the balance, hosted billing only.
describe('AiUsagePage Buy credits link (#9450)', () => {
  const setHosted = (billing: boolean) =>
    useFeaturesStore.setState({ features: { ...useFeaturesStore.getState().features, billing }, loaded: true });

  function mockCredits() {
    fetchWithAuth.mockImplementation((url: string) => {
      if (url === '/ai/usage') {
        return Promise.resolve(jsonRes({ ...usageBody(), credits: { remaining: 0, includedBalance: 0, purchasedBalance: 0, fetchedAt: '2026-09-01T00:00:00.000Z' } }));
      }
      return Promise.resolve(jsonRes({ data: [] }));
    });
  }

  it('links to the billing credits page when hosted billing is configured', async () => {
    setHosted(true);
    mockCredits();
    const { getByText, getByRole } = renderPage();
    await waitFor(() => expect(getByText('Breeze AI credits remaining')).toBeInTheDocument());
    expect(getByRole('link', { name: 'Buy credits' })).toHaveAttribute('href', '/billing/credits');
  });

  it('shows no link when billing is not configured (self-hosted)', async () => {
    setHosted(false);
    mockCredits();
    const { getByText, queryByRole } = renderPage();
    await waitFor(() => expect(getByText('Breeze AI credits remaining')).toBeInTheDocument());
    expect(queryByRole('link', { name: 'Buy credits' })).toBeNull();
  });

  it('renders the four stat-card labels from translation keys', async () => {
    mockUsage();
    const r = renderPage();
    await waitFor(() => expect(r.getByText('Today\'s cost')).toBeTruthy());
    expect(r.getByText('Monthly cost')).toBeTruthy();
    expect(r.getByText('Messages today')).toBeTruthy();
    expect(r.getByText('Tokens this month')).toBeTruthy();
  });

});

describe('AiUsagePage sessions removed by retention (#4342 W4)', () => {
  const session = (over: Record<string, unknown>) => ({
    id: 's-1', userId: 'u-1', title: null, model: 'claude', turnCount: 3, totalCostCents: 12, status: 'closed',
    flaggedAt: null, flaggedBy: null, flagReason: null, createdAt: '2026-01-02T03:04:05Z', ...over,
  });
  function mockSessions(rows: unknown[]) {
    fetchWithAuth.mockImplementation((url: string) => {
      if (url === '/ai/usage') return Promise.resolve(jsonRes(usageBody()));
      if (url.startsWith('/ai/admin/sessions')) return Promise.resolve(jsonRes({ data: rows }));
      return Promise.resolve(jsonRes({ data: [] }));
    });
  }

  it('labels a purged session "Removed by retention" instead of Untitled', async () => {
    mockSessions([session({ transcriptPurgedAt: '2027-02-01T03:15:00Z' })]);
    const r = renderPage();
    await waitFor(() => expect(r.getByTestId('ai-usage-session-title-s-1')).toHaveTextContent('Removed by retention'));
    expect(r.getByTestId('ai-usage-session-title-s-1')).not.toHaveTextContent('Untitled');
  });

  it('says the state of a conversation, and why it is flagged, in words', async () => {
    mockSessions([session({ status: 'expired', flaggedAt: '2026-01-03T00:00:00Z' })]);
    const r = renderPage();
    expect(await r.findByTestId('ai-usage-session-status-s-1')).toHaveTextContent(/^Expired$/);
    expect(r.getByTestId('ai-usage-session-flag-s-1')).not.toHaveAttribute('title');
  });

  it('keeps Untitled when the session was not purged', async () => {
    mockSessions([session({ transcriptPurgedAt: null })]);
    const r = renderPage();
    await waitFor(() => expect(r.getByTestId('ai-usage-session-title-s-1')).toHaveTextContent('Untitled'));
    expect(r.getByTestId('ai-usage-session-title-s-1')).not.toHaveTextContent('Removed by retention');
  });
});

describe('AiUsagePage says what it shows', () => {
  const rows = (n: number) => Array.from({ length: n }, (_, i) => ({
    id: `s${i}`, userId: 'u', title: `Chat ${i}`, model: 'claude-x', turnCount: 1, totalCostCents: 1, status: 'closed',
    flaggedAt: null, flaggedBy: null, flagReason: null, createdAt: '2026-10-20T10:00:00.000Z',
  }));
  const mockSessions = (n: number) => fetchWithAuth.mockImplementation((url: string) => Promise.resolve(jsonRes(
    url === '/ai/usage' ? usageBody() : { data: url.startsWith('/ai/admin/sessions') ? rows(n) : [] })));
  afterEach(() => { orgState.currentOrgId = null; });

  it('names the organization', async () => {
    orgState.currentOrgId = 'org-9';
    mockSessions(0);
    const { findByTestId } = renderPage();
    expect(within(await findByTestId('ai-usage-organization')).getByRole('link', { name: 'Acme' })).toHaveAttribute('href', '/organizations/org-9');
  });

  it('shows 50 conversations and says that older ones are left out', async () => {
    orgState.currentOrgId = 'org-9';
    mockSessions(51);
    const { findByTestId, queryByTestId } = renderPage();
    expect(await findByTestId('ai-usage-sessions-truncated')).toHaveTextContent('Only the 50 newest conversations are listed.');
    expect(queryByTestId('ai-usage-session-title-s49')).toBeInTheDocument();
    expect(queryByTestId('ai-usage-session-title-s50')).not.toBeInTheDocument();
  });

  it('does not say so when all 50 are there', async () => {
    orgState.currentOrgId = 'org-9';
    mockSessions(50);
    const { findByTestId, queryByTestId } = renderPage();
    await findByTestId('ai-usage-session-title-s49');
    expect(queryByTestId('ai-usage-sessions-truncated')).not.toBeInTheDocument();
    expect(queryByTestId('ai-usage-sessions-more')).not.toBeInTheDocument();
  });

  /** Serves `total` conversations by `limit` and `offset`, as the route does. */
  const servePages = (total: number, answer?: (offset: number) => Promise<Response> | undefined) =>
    fetchWithAuth.mockImplementation((url: string) => {
      if (url === '/ai/usage') return Promise.resolve(jsonRes(usageBody()));
      if (!url.startsWith('/ai/admin/sessions')) return Promise.resolve(jsonRes({ data: [] }));
      const query = new URL(url, 'http://x').searchParams;
      const offset = Number(query.get('offset') ?? 0);
      return answer?.(offset) ?? Promise.resolve(jsonRes({ data: rows(total).slice(offset, offset + Number(query.get('limit'))) }));
    });

  it('loads older conversations until all of them are listed', async () => {
    orgState.currentOrgId = 'org-9';
    servePages(70);
    const { findByTestId, getByTestId, queryByTestId, container } = renderPage();
    fireEvent.click(await findByTestId('ai-usage-sessions-more'));
    await findByTestId('ai-usage-session-title-s69');
    expect(getByTestId('ai-usage-session-title-s0')).toBeInTheDocument();
    expect(container.querySelectorAll('[data-testid^="ai-usage-session-title-"]')).toHaveLength(70);
    expect(queryByTestId('ai-usage-sessions-truncated')).not.toBeInTheDocument();
  });

  it('goes on from where the last part ended', async () => {
    orgState.currentOrgId = 'org-9';
    servePages(130);
    const { findByTestId, container, queryByTestId } = renderPage();
    fireEvent.click(await findByTestId('ai-usage-sessions-more'));
    await findByTestId('ai-usage-session-title-s99');
    fireEvent.click(await findByTestId('ai-usage-sessions-more'));
    await findByTestId('ai-usage-session-title-s129');
    expect(container.querySelectorAll('[data-testid^="ai-usage-session-title-"]')).toHaveLength(130);
    expect(queryByTestId('ai-usage-sessions-more')).not.toBeInTheDocument();
  });

  it.each([[403, false], [500, true]])('says that the names could not be loaded only when Retry can help (%i)', async (status, said) => {
    orgState.currentOrgId = 'org-9';
    fetchWithAuth.mockImplementation((url: string) => Promise.resolve(
      url === '/users' ? jsonRes({ error: 'x' }, status)
        : jsonRes(url === '/ai/usage' ? usageBody() : { data: url.startsWith('/ai/admin/sessions') ? rows(1) : [] })));
    const { findByText, queryByTestId } = renderPage();
    await findByText('Name not available');
    expect(queryByTestId('ai-usage-people-failed') !== null).toBe(said);
  });

  it('lists a conversation once, also when a new one moved the others down', async () => {
    orgState.currentOrgId = 'org-9';
    servePages(70, (offset) => (offset > 0 ? Promise.resolve(jsonRes({ data: rows(70).slice(offset - 1, offset + 50) })) : undefined));
    const { findByTestId, container } = renderPage();
    fireEvent.click(await findByTestId('ai-usage-sessions-more'));
    await findByTestId('ai-usage-session-title-s69');
    expect(container.querySelectorAll('[data-testid^="ai-usage-session-title-"]')).toHaveLength(70);
  });

  it('keeps the list when the older ones cannot be read, and tries again', async () => {
    orgState.currentOrgId = 'org-9';
    let broken = true;
    servePages(70, (offset) => (offset > 0 && broken ? Promise.resolve(jsonRes({}, 500)) : undefined));
    const { findByTestId, getByTestId } = renderPage();
    fireEvent.click(await findByTestId('ai-usage-sessions-more'));
    expect(await findByTestId('ai-usage-sessions-more-failed')).toHaveTextContent('The older conversations could not be loaded');
    expect(getByTestId('ai-usage-session-title-s0')).toBeInTheDocument();
    broken = false;
    fireEvent.click(within(getByTestId('ai-usage-sessions-more-failed')).getByRole('button'));
    expect(await findByTestId('ai-usage-session-title-s69')).toBeInTheDocument();
  });

  describe('sorted on the server', () => {
    const asked = () => fetchWithAuth.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/ai/admin/sessions'))
      .map((url) => new URL(url, 'http://x').searchParams).map((q) => `${q.get('sort') ?? ''}:${q.get('order') ?? ''}:${q.get('offset') ?? 0}${q.get('flagged') ? ':flagged' : ''}`);

    it('a press on a header reads the first part in that order; the next part and the flagged ones keep it', async () => {
      orgState.currentOrgId = 'org-9';
      servePages(70);
      const { findByTestId, getByTestId, getByRole, queryByText, container } = renderPage();
      const header = await findByTestId('ai-usage-sessions-sort-cost');
      expect(asked()).toEqual(['::0']);
      fireEvent.click(getByTestId('ai-usage-sessions-more'));
      await findByTestId('ai-usage-session-title-s69');
      header.focus();
      fireEvent.click(header);
      await waitFor(() => expect(header.closest('th')).toHaveAttribute('aria-sort', 'ascending'));
      // The table stayed, and with it the place of the keyboard.
      expect(header).toHaveFocus();
      expect(container.querySelectorAll('[data-testid^="ai-usage-session-title-"]')).toHaveLength(50);
      expect(getByTestId('ai-usage-sessions-truncated')).toHaveTextContent('The first 50 conversations in this order are listed.');
      expect(queryByText('Load older')).toBeNull();
      fireEvent.click(getByTestId('ai-usage-sessions-more'));
      await findByTestId('ai-usage-session-title-s69');
      fireEvent.click(getByRole('checkbox'));
      await waitFor(() => expect(asked().at(-1)).toBe('cost:asc:0:flagged'));
      expect((await findByTestId('ai-usage-sessions-sort-cost')).closest('th')).toHaveAttribute('aria-sort', 'ascending');
      expect(asked()).toEqual(['::0', '::50', 'cost:asc:0', 'cost:asc:50', 'cost:asc:0:flagged']);
    });

    it('offers every column that the server sorts; the person, whose name the list does not hold, is none', async () => {
      orgState.currentOrgId = 'org-9';
      servePages(1);
      const { findByTestId, getByTestId, queryByRole } = renderPage();
      await findByTestId('ai-usage-sessions-sort-title');
      for (const key of ['title', 'model', 'turns', 'cost', 'status', 'flaggedAt', 'createdAt']) {
        fireEvent.click(getByTestId(`ai-usage-sessions-sort-${key}`));
        await waitFor(() => expect(asked().at(-1)).toBe(`${key}:asc:0`));
      }
      expect(queryByRole('button', { name: 'Sort by User' })).toBeNull();
    });

    it('only the newest order counts, also over older conversations that are on their way', async () => {
      orgState.currentOrgId = 'org-9';
      const waiting: Record<string, (r: Response) => void> = {};
      servePages(70);
      const serve = fetchWithAuth.getMockImplementation()!;
      fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
        const q = new URL(url, 'http://x').searchParams;
        const name = q.get('offset') ? 'older' : q.get('sort');
        return name ? new Promise((resolve) => { waiting[name] = resolve; }) : serve(url, init);
      });
      const { findByTestId, getByTestId, queryByTestId } = renderPage();
      const row = (id: string) => ({ ...rows(1)[0]!, id });
      fireEvent.click(await findByTestId('ai-usage-sessions-more'));
      fireEvent.click(getByTestId('ai-usage-sessions-sort-cost'));
      fireEvent.click(getByTestId('ai-usage-sessions-sort-turns'));
      await act(async () => { waiting.turns!(jsonRes({ data: [row('by-turns')] })); });
      expect(await findByTestId('ai-usage-session-title-by-turns')).toBeInTheDocument();
      await act(async () => { waiting.cost!(jsonRes({ data: [row('by-cost')] })); waiting.older!(jsonRes({ data: [row('old')] })); });
      expect(queryByTestId('ai-usage-session-title-by-cost')).toBeNull();
      expect(queryByTestId('ai-usage-session-title-old')).toBeNull();
      expect(getByTestId('ai-usage-sessions-sort-turns').closest('th')).toHaveAttribute('aria-sort', 'ascending');
    });

    it('an order that cannot be read leaves the list and its order, says so, and tries again', async () => {
      orgState.currentOrgId = 'org-9';
      let broken = true;
      servePages(3);
      const serve = fetchWithAuth.getMockImplementation()!;
      fetchWithAuth.mockImplementation((url: string, init?: RequestInit) =>
        (broken && url.includes('sort=') ? Promise.resolve(jsonRes({}, 500)) : serve(url, init)));
      const { findByTestId, getByTestId, queryByTestId } = renderPage();
      fireEvent.click(await findByTestId('ai-usage-sessions-sort-title'));
      const notice = await findByTestId('ai-usage-sessions-more-failed');
      expect(notice).toHaveTextContent('The AI sessions could not be loaded');
      expect(getByTestId('ai-usage-session-title-s0')).toBeInTheDocument();
      expect(getByTestId('ai-usage-sessions-sort-title').closest('th')).toHaveAttribute('aria-sort', 'none');
      broken = false;
      fireEvent.click(within(notice).getByRole('button'));
      await waitFor(() => expect(getByTestId('ai-usage-sessions-sort-title').closest('th')).toHaveAttribute('aria-sort', 'ascending'));
      expect(queryByTestId('ai-usage-sessions-more-failed')).toBeNull();
    });
  });

  it('never adds older conversations of the list shown before', async () => {
    orgState.currentOrgId = 'org-9';
    let release: (r: Response) => void = () => {};
    servePages(70, (offset) => (offset > 0 ? new Promise((resolve) => { release = resolve; }) : undefined));
    const { findByTestId, getByRole, queryByTestId } = renderPage();
    fireEvent.click(await findByTestId('ai-usage-sessions-more'));
    fireEvent.click(getByRole('checkbox'));
    await waitFor(() => expect(fetchWithAuth.mock.calls.some(([url]) => String(url).includes('flagged=true'))).toBe(true));
    await findByTestId('ai-usage-session-title-s0');
    await act(async () => { release(jsonRes({ data: rows(70).slice(50) })); });
    expect(queryByTestId('ai-usage-session-title-s69')).not.toBeInTheDocument();
  });

  it('says whose conversation it is', async () => {
    orgState.currentOrgId = 'org-9';
    const [first] = rows(1);
    fetchWithAuth.mockImplementation((url: string) => Promise.resolve(jsonRes(
      url === '/ai/usage' ? usageBody()
        : url === '/users' ? { data: [{ id: 'u1', name: 'Robin Vale' }] }
          : { data: url.startsWith('/ai/admin/sessions') ? [
            { ...first, id: 'a', userId: 'u1' }, { ...first, id: 'b', userId: 'viewer' }, { ...first, id: 'c', userId: 'gone' }, { ...first, id: 'd', userId: null },
          ] : [] })));
    const { findByTestId, findByRole } = renderPage();
    expect(await findByRole('link', { name: 'Robin Vale' })).toHaveAttribute('href', '/settings/users#u1');
    expect(await findByTestId('ai-usage-session-person-b')).toHaveTextContent('Sam Reed');
    expect(await findByTestId('ai-usage-session-person-c')).toHaveTextContent('Name not available');
    expect(await findByTestId('ai-usage-session-person-d')).toHaveTextContent('—');
  });

  it('does not call a conversation untitled when its title is held back', async () => {
    orgState.currentOrgId = 'org-9';
    const [first] = rows(1);
    fetchWithAuth.mockImplementation((url: string) => Promise.resolve(jsonRes(
      url === '/ai/usage' ? usageBody() : { data: url.startsWith('/ai/admin/sessions') ? [{ ...first, id: 'a', title: null, contentWithheld: true }] : [] })));
    const { findByTestId } = renderPage();
    expect(await findByTestId('ai-usage-session-title-a')).toHaveTextContent('Title not shown');
  });
});
