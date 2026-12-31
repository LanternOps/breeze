import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));

// Pin the org-scope selectors so the page doesn't try to read a real store —
// same pattern as AlertsPage.test.tsx. Defaults to a single org selected
// (not fleet view); a test flips both to exercise the Organization column.
let mockCurrentOrgId: string | null = 'org-1';
let mockAllOrgs = false;
const mockOrganizations = [{ id: 'org-2', name: 'Zenith Dental' }, { id: 'org-1', name: 'Acme Corp' }];
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: Object.assign(
    (selector: (s: unknown) => unknown) =>
      selector({ currentOrgId: mockCurrentOrgId, allOrgs: mockAllOrgs, organizations: mockOrganizations, organizationsLoaded: true, error: null }),
    { getState: () => ({ currentOrgId: mockCurrentOrgId }) },
  ),
}));

// #12951: the Stop control is offered only to a viewer with `ai_agents:write`.
let mockCanWriteAgents = true;
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({
    permissions: [],
    can: (resource: string, action: string) => resource === 'ai_agents' && action === 'write' && mockCanWriteAgents,
  }),
}));
vi.mock('../shared/Toast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../shared/Toast')>()),
  showToast: vi.fn(),
}));
const applyOrgSwitchMock = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/lib/orgSwitch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orgSwitch')>()),
  applyOrgSwitch: applyOrgSwitchMock,
}));

import RunsListPage from './RunsListPage';
import { orgSwitchKeptHash } from '@/lib/orgSwitch';
import { fetchWithAuth } from '../../stores/auth';
import germanSettings from '../../locales/de-DE/settings.json';
import { showToast } from '../shared/Toast';

const fetchMock = vi.mocked(fetchWithAuth);

const json = (payload: unknown, ok = true, status = 200): Response =>
  ({ ok, status, statusText: 'OK', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const RUN_1 = {
  schemaVersion: 1 as const,
  id: 'run-1',
  agentId: 'a1',
  agentName: 'Triage',
  orgId: 'org-1',
  orgName: 'Acme Corp',
  deviceId: 'd1',
  status: 'completed' as const,
  triggerKind: 'alert' as const,
  profile: 'full' as const,
  runVerdict: 'remediated' as const,
  queuedAt: '2026-08-20T10:00:00.000Z',
  startedAt: '2026-08-20T10:01:00.000Z' as string | null,
  finishedAt: '2026-08-20T10:05:00.000Z',
  costCents: 42,
  findingsToReview: 0,
  summaryExcerpt: null as string | null,
};

const RUN_2 = {
  schemaVersion: 1 as const,
  id: 'run-2',
  agentId: 'a1',
  agentName: 'Triage',
  orgId: 'org-1',
  orgName: 'Acme Corp',
  deviceId: null,
  status: 'failed' as const,
  triggerKind: 'manual' as const,
  profile: 'full' as const,
  runVerdict: null,
  queuedAt: '2026-08-19T10:00:00.000Z',
  startedAt: '2026-08-19T10:00:30.000Z' as string | null,
  finishedAt: null,
  costCents: 0,
  findingsToReview: 0,
  summaryExcerpt: null as string | null,
};

function mockEndpoints(opts: {
  runs?: unknown[];
  nextCursor?: string | null;
  agents?: unknown[];
  runsOk?: boolean;
  runsStatus?: number;
} = {}) {
  const {
    runs = [RUN_1, RUN_2],
    nextCursor = null,
    agents = [{ id: 'a1', name: 'Triage', kind: 'triage' }],
    runsOk = true,
    runsStatus = 200,
  } = opts;
  fetchMock.mockImplementation((url: string) => {
    if (url.startsWith('/ai/agents/runs')) {
      return Promise.resolve(json({ data: runs, nextCursor }, runsOk, runsStatus));
    }
    if (url.startsWith('/ai/agents')) {
      return Promise.resolve(json({ data: agents }));
    }
    return Promise.resolve(json({ data: [] }));
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  mockCanWriteAgents = true;
  vi.mocked(showToast).mockReset();
  mockCurrentOrgId = 'org-1';
  mockAllOrgs = false;
  localStorage.clear();
  // The filters live in the address.
  window.history.pushState({}, '', '/');
});

describe('RunsListPage', () => {
  it('loads and renders the runs list', async () => {
    mockEndpoints();
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument());
    expect(screen.getByTestId('runs-list-row-run-2')).toBeInTheDocument();
  });

  it('renders a translated trigger label for an anomaly-triggered run (wave 6 PR 4, #3828)', async () => {
    mockEndpoints({ runs: [{ ...RUN_1, id: 'run-3', triggerKind: 'anomaly' as const }] });
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-3')).toBeInTheDocument());
    expect(screen.getByTestId('runs-list-row-run-3')).toHaveTextContent('Anomaly');
  });

  it('labels a blocked run (AI model registry W03) and treats it as terminal, not live', async () => {
    mockEndpoints({ runs: [{ ...RUN_1, id: 'run-b', status: 'blocked' as const, runVerdict: null }] });
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-b')).toBeInTheDocument());
    expect(screen.getByTestId('runs-list-row-run-b')).toHaveTextContent('Blocked');
    expect(screen.queryByTestId('run-live-indicator')).not.toBeInTheDocument();
  });

  it('shows an error state when the list fails to load', async () => {
    mockEndpoints({ runsOk: false, runsStatus: 500 });
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-error')).toBeInTheDocument());
  });

  it('shows the empty state when there are no runs, with a description and a link to configure agents', async () => {
    mockEndpoints({ runs: [] });
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-empty')).toBeInTheDocument());
    expect(screen.getByText('No runs yet.')).toBeInTheDocument();
    expect(screen.getByText(/will appear here/i)).toBeInTheDocument();
    const link = screen.getByText('Configure AI agents');
    expect(link).toHaveAttribute('href', '/settings/ai-agents');
  });

  it('shows a Clear filters action in the filtered-empty state instead of the settings link', async () => {
    // Filter chrome is only visible once there is something to filter (see
    // "RunsListPage filter chrome" below) or a filter is already active, so
    // this starts from a non-empty list and filters it down to zero.
    mockEndpoints();
    render(<RunsListPage />);
    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument());

    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/ai/agents/runs')) {
        expect(url).toContain('status=failed');
        return Promise.resolve(json({ data: [], nextCursor: null }));
      }
      return Promise.resolve(json({ data: [] }));
    });
    fireEvent.change(screen.getByTestId('runs-list-filter-status'), { target: { value: 'failed' } });
    await waitFor(() => expect(screen.getByText('No runs match these filters.')).toBeInTheDocument());
    expect(screen.queryByText('Configure AI agents')).not.toBeInTheDocument();
    expect(screen.getAllByText('Clear filters').length).toBeGreaterThan(0);
    // The filter select itself must stay visible so the user can change it
    // back — only a truly empty, unfiltered list hides the filter chrome.
    expect(screen.getByTestId('runs-list-filter-status')).toBeInTheDocument();
  });

  it('shows a Load more button when a nextCursor is returned, and appends on click', async () => {
    mockEndpoints({ runs: [RUN_1], nextCursor: 'cursor-a' });
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument());
    const loadMore = screen.getByTestId('runs-list-load-more');
    expect(loadMore).toBeInTheDocument();

    // Next page: no further cursor, and returns run-2 so we can see it appended
    // rather than replacing run-1.
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/ai/agents/runs')) {
        expect(url).toContain('cursor=cursor-a');
        return Promise.resolve(json({ data: [RUN_2], nextCursor: null }));
      }
      return Promise.resolve(json({ data: [] }));
    });
    fireEvent.click(loadMore);

    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-2')).toBeInTheDocument());
    // The first page's row must still be present — append, not replace.
    expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument();
    expect(screen.queryByTestId('runs-list-load-more')).not.toBeInTheDocument();
  });

  it('refetches page 1 with the status filter applied when changed', async () => {
    mockEndpoints();
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument());

    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/ai/agents/runs')) {
        expect(url).toContain('status=failed');
        return Promise.resolve(json({ data: [RUN_2], nextCursor: null }));
      }
      return Promise.resolve(json({ data: [] }));
    });
    fireEvent.change(screen.getByTestId('runs-list-filter-status'), { target: { value: 'failed' } });

    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-2')).toBeInTheDocument());
    expect(screen.queryByTestId('runs-list-row-run-1')).not.toBeInTheDocument();
  });

  it('links each row to its run detail page', async () => {
    mockEndpoints();
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument());
    const link = screen.getByTestId('runs-list-row-link-run-1');
    expect(link).toHaveAttribute('href', '/ai-agents/runs/run-1');
  });

  // Review finding #2: the column was mislabeled "Target" while its cell
  // renders `orgName` — the list DTO carries no device hostname to target,
  // only the organization — so the header reverts to "Organization"
  // (`common:labels.organization`), always visible in fleet view or not.
  it('shows an Organization column with each row\'s orgName, in fleet view or not', async () => {
    mockCurrentOrgId = null;
    mockAllOrgs = true;
    mockEndpoints();
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument());
    expect(screen.getByRole('columnheader', { name: 'Organization' })).toBeInTheDocument();
    // Scoped to the table: the mobile card view (jsdom renders both markup
    // blocks regardless of the `hidden`/`md:hidden` CSS that shows only one
    // per viewport — see "RunsListPage mobile cards") also shows the org
    // name once per row, so an unscoped count would double.
    expect(within(screen.getByTestId('runs-list-table-wrapper')).getAllByText('Acme Corp')).toHaveLength(2);
    // A long name is cut, not the last columns; the whole of it is the title.
    expect(within(screen.getByTestId('runs-list-row-run-1')).getByText('Acme Corp').closest('td')).toHaveClass('max-w-48');
    expect(within(screen.getByTestId('runs-list-row-run-1')).getByText('Acme Corp').closest('td')).toHaveAttribute('title', 'Acme Corp');
  });

  it('links the organization of a run, in the table and on the card, without opening the run', async () => {
    mockEndpoints({ runs: [RUN_1, { ...RUN_1, id: 'run-8', orgName: null }] });
    render(<RunsListPage />);
    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument());
    for (const id of ['runs-list-row-run-1', 'runs-list-card-run-1']) {
      expect(within(screen.getByTestId(id)).getByRole('link', { name: 'Acme Corp' }))
        .toHaveAttribute('href', `/organizations/${RUN_1.orgId}`);
    }
    // No name in the answer: no link that says nothing.
    expect(within(screen.getByTestId('runs-list-row-run-8')).queryByTestId('org-record-link')).toBeNull();
  });

  // Phase 2 wave P2-2 (#4189, Task 14) — a sweep-profile run is a fleet-wide
  // scheduled read, not a device incident, so it reads very differently from
  // the alert/anomaly runs beside it in the list.
  it('badges a sweep-profile run beside its verdict', async () => {
    mockEndpoints({ runs: [{ ...RUN_1, id: 'run-9', profile: 'sweep' as const }] });
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-9')).toBeInTheDocument());
    expect(screen.getByTestId('ai-agent-run-profile-sweep-run-9')).toHaveTextContent('Sweep');
  });

  it('omits the sweep badge for every other run profile', async () => {
    mockEndpoints({ runs: [{ ...RUN_1, id: 'run-8', profile: 'verdict' as const }, RUN_2] });
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-8')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-agent-run-profile-sweep-run-8')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ai-agent-run-profile-sweep-run-2')).not.toBeInTheDocument();
  });

  // Phase 2 wave P2-3 (#4190) — a narrative-profile run is the weekly org
  // report, not a device outcome; the badge is what tells the two apart.
  it('badges a narrative-profile run beside its verdict', async () => {
    mockEndpoints({ runs: [{ ...RUN_1, id: 'run-7', profile: 'narrative' as const }] });
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-table')).toBeInTheDocument());
    expect(screen.getByTestId('ai-agent-run-profile-narrative-run-7')).toHaveTextContent('Weekly report');
    // The two profile badges are mutually exclusive.
    expect(screen.queryByTestId('ai-agent-run-profile-sweep-run-7')).not.toBeInTheDocument();
  });

  it('omits the narrative badge for every other run profile', async () => {
    mockEndpoints({ runs: [{ ...RUN_1, id: 'run-6', profile: 'sweep' as const }, RUN_2] });
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-table')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-agent-run-profile-narrative-run-6')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ai-agent-run-profile-narrative-run-2')).not.toBeInTheDocument();
  });

  // P2-4 (#4191, Task 12) — a triage-profile run is a ticket outcome, not a
  // device incident; the badge is what tells the two apart in a mixed list,
  // same as the sweep/narrative badges above.
  it('badges a triage-profile run beside its verdict', async () => {
    mockEndpoints({ runs: [{ ...RUN_1, id: 'run-5', profile: 'triage' as const }] });
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-table')).toBeInTheDocument());
    expect(screen.getByTestId('ai-agent-run-profile-triage-run-5')).toBeInTheDocument();
    // The three profile badges are mutually exclusive.
    expect(screen.queryByTestId('ai-agent-run-profile-sweep-run-5')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ai-agent-run-profile-narrative-run-5')).not.toBeInTheDocument();
  });

  it('omits the triage badge for every other run profile', async () => {
    mockEndpoints({ runs: [{ ...RUN_1, id: 'run-4', profile: 'sweep' as const }, RUN_2] });
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-table')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-agent-run-profile-triage-run-4')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ai-agent-run-profile-triage-run-2')).not.toBeInTheDocument();
  });

  // Fleet Designer (W01) — a design-profile run is a fleet-wide report, not a
  // device outcome; same "tell it apart in a mixed list" rationale as the
  // sweep/narrative/triage badges above.
  it('badges a design-profile run beside its verdict', async () => {
    mockEndpoints({ runs: [{ ...RUN_1, id: 'run-10', profile: 'design' as const }] });
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-table')).toBeInTheDocument());
    expect(screen.getByTestId('ai-agent-run-profile-design-run-10')).toHaveTextContent('Fleet design');
    // The four profile badges are mutually exclusive.
    expect(screen.queryByTestId('ai-agent-run-profile-sweep-run-10')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ai-agent-run-profile-narrative-run-10')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ai-agent-run-profile-triage-run-10')).not.toBeInTheDocument();
  });

  it('omits the design badge for every other run profile', async () => {
    mockEndpoints({ runs: [{ ...RUN_1, id: 'run-11', profile: 'sweep' as const }, RUN_2] });
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-table')).toBeInTheDocument());
    expect(screen.queryByTestId('ai-agent-run-profile-design-run-11')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ai-agent-run-profile-design-run-2')).not.toBeInTheDocument();
  });

  // Review finding #2: Organization is not fleet-view-only.
  it('shows the Organization column even when a single org is selected', async () => {
    mockEndpoints();
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument());
    expect(screen.getByRole('columnheader', { name: 'Organization' })).toBeInTheDocument();
    expect(screen.getAllByText('Acme Corp').length).toBeGreaterThan(0);
  });
});

// Review finding #1 — columns: Started (relative + absolute), Duration, and
// Cost moved behind a "Show cost" toggle that defaults off and persists.
describe('RunsListPage columns', () => {
  it('renders Started as a visible relative time with the absolute time in dateTime/title/sr-only text', async () => {
    mockEndpoints({ runs: [RUN_1] });
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument());
    const time = screen.getByTestId('runs-list-row-run-1').querySelector('time');
    expect(time).not.toBeNull();
    expect(time).toHaveAttribute('dateTime', RUN_1.startedAt);
    const title = time!.getAttribute('title');
    expect(title).toBeTruthy();
    // Review finding #4: `<time>` maps to the ARIA `generic` role, which
    // PROHIBITS naming — `aria-label` is stripped from the accessibility
    // tree, not merely redundant with `title`. The absolute timestamp must
    // instead be exposed as real text content (an `sr-only` span), which a
    // `generic` element's flattened text still carries to assistive tech.
    expect(time).not.toHaveAttribute('aria-label');
    const srOnly = time!.querySelector('.sr-only');
    expect(srOnly).not.toBeNull();
    expect(srOnly!.textContent).toContain(title);
    // The visible text is relative, not the raw ISO timestamp.
    expect(time!.textContent).not.toBe(RUN_1.startedAt);
  });

  it('computes Duration from the start, not from the time in the queue', async () => {
    const run = {
      ...RUN_1,
      queuedAt: '2026-08-20T09:00:00.000Z',
      startedAt: '2026-08-20T10:00:00.000Z',
      finishedAt: '2026-08-20T10:05:12.000Z',
    };
    mockEndpoints({ runs: [run] });
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument());
    expect(screen.getByTestId('runs-list-row-run-1')).toHaveTextContent('5m 12s');
  });

  it('says that a queued run has not started, instead of showing when it was queued', async () => {
    mockEndpoints({ runs: [{ ...RUN_1, status: 'queued', startedAt: null, finishedAt: null }] });
    render(<RunsListPage />);

    const row = await screen.findByTestId('runs-list-row-run-1');
    expect(row).toHaveTextContent('Not started');
    expect(row.querySelector('time')).toBeNull();
  });

  it('shows a Duration column header even for a run that has not finished', async () => {
    mockEndpoints({ runs: [RUN_2] }); // RUN_2.finishedAt is null.
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-2')).toBeInTheDocument());
    expect(screen.getByRole('columnheader', { name: 'Duration' })).toBeInTheDocument();
  });

  it('hides the Cost column by default and reveals it via the Show cost toggle', async () => {
    mockEndpoints({ runs: [RUN_1] });
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument());
    expect(screen.queryByRole('columnheader', { name: 'Cost' })).not.toBeInTheDocument();
    expect(screen.getByTestId('runs-list-toggle-cost')).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(screen.getByTestId('runs-list-toggle-cost'));

    await waitFor(() => expect(screen.getByRole('columnheader', { name: 'Cost' })).toBeInTheDocument());
    expect(screen.getByTestId('runs-list-toggle-cost')).toHaveAttribute('aria-pressed', 'true');
  });

  it('persists the Show cost preference in localStorage across a remount', async () => {
    mockEndpoints({ runs: [RUN_1] });
    const { unmount } = render(<RunsListPage />);
    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('runs-list-toggle-cost'));
    await waitFor(() => expect(screen.getByRole('columnheader', { name: 'Cost' })).toBeInTheDocument());
    unmount();

    render(<RunsListPage />);
    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole('columnheader', { name: 'Cost' })).toBeInTheDocument());
  });
});

// Review finding #2 — deep link from the agents list: `?agentId=` (legacy)
// and `#agent=<id>` (repo's hash-for-transient-UI-state convention) both
// pre-select the agent filter; the hash wins when both are present.
describe('RunsListPage agent deep link', () => {
  afterEach(() => {
    window.history.pushState({}, '', '/');
  });

  it('pre-selects the agent filter from the #agent=<id> hash', async () => {
    window.history.pushState({}, '', '/ai-agents/runs#agent=a1');
    mockEndpoints();
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-filter-agent')).toHaveValue('a1'));
    await waitFor(() => {
      const runsCall = fetchMock.mock.calls.find(([url]) => (url as string).startsWith('/ai/agents/runs'));
      expect(runsCall?.[0]).toContain('agentId=a1');
    });
  });

  it('pre-selects the agent filter from the legacy ?agentId= query param when there is no hash', async () => {
    window.history.pushState({}, '', '/ai-agents/runs?agentId=a1');
    mockEndpoints();
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-filter-agent')).toHaveValue('a1'));
  });

  it('prefers the #agent hash over the legacy ?agentId= query param when both are present', async () => {
    window.history.pushState({}, '', '/ai-agents/runs?agentId=a2#agent=a1');
    mockEndpoints();
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-filter-agent')).toHaveValue('a1'));
  });

  it('leaves the agent filter unset when neither the hash nor the query param is present', async () => {
    window.history.pushState({}, '', '/ai-agents/runs');
    mockEndpoints();
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument());
    expect(screen.getByTestId('runs-list-filter-agent')).toHaveValue('');
  });

  // Review finding #1: a malformed percent-escape in the hash used to throw
  // inside `decodeURIComponent`, uncaught, inside the mount layout effect —
  // before the gated first fetch ever ran, so the page rendered blank
  // forever. The bad hash must degrade to "no deep link" instead.
  it('does not blank the page when the hash has a malformed percent-escape', async () => {
    window.history.pushState({}, '', '/ai-agents/runs#agent=%');
    mockEndpoints();
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument());
    expect(screen.getByTestId('runs-list-filter-agent')).toHaveValue('');
  });

  // Review finding #5: the previous `if (fromUrl !== undefined)` guard meant
  // a `hashchange` that removed the hash (fromUrl becomes undefined) never
  // cleared an already-applied filter. `applyDeepLink` now always sets the
  // filter (falling back to '').
  it('clears the agent filter when the #agent hash is removed', async () => {
    window.history.pushState({}, '', '/ai-agents/runs#agent=a1');
    mockEndpoints();
    render(<RunsListPage />);
    await waitFor(() => expect(screen.getByTestId('runs-list-filter-agent')).toHaveValue('a1'));

    window.history.pushState({}, '', '/ai-agents/runs');
    fireEvent(window, new Event('hashchange'));

    await waitFor(() => expect(screen.getByTestId('runs-list-filter-agent')).toHaveValue(''));
  });
});

// Review finding #3 — a deep-linked agent id that matches nothing in the
// loaded agents list (a stale link, a deleted/renamed agent, or a
// partner-wide agent invisible under this caller's RLS context) used to
// desync the filter: the dropdown fell back to its first option ("All
// agents") while `agentFilter` state still held the unmatched id, so every
// request kept sending an `agentId` the UI no longer visibly reflected.
describe('RunsListPage agent filter desync', () => {
  afterEach(() => {
    window.history.pushState({}, '', '/');
  });

  it('drops a deep-linked agent filter that matches no loaded agent option, and clears the hash', async () => {
    window.history.pushState({}, '', '/ai-agents/runs#agent=ghost-agent');
    mockEndpoints(); // agents: [{ id: 'a1', ... }] — no 'ghost-agent'.
    render(<RunsListPage />);

    // The deep link applies immediately, before the agents list resolves —
    // there is no `<option value="ghost-agent">` yet for the `<select>` to
    // reflect (a mismatched controlled value renders as unselected), so the
    // applied state is observed through the outgoing runs request instead.
    await waitFor(() => {
      const runsCall = fetchMock.mock.calls.find(([url]) => (url as string).startsWith('/ai/agents/runs'));
      expect(runsCall?.[0]).toContain('agentId=ghost-agent');
    });

    // Once the agents list has genuinely loaded, the unmatched filter is
    // dropped and the dropdown falls back to "All agents" for real.
    await waitFor(() => expect(screen.getByTestId('runs-list-filter-agent')).toHaveValue(''));
    expect(window.location.hash).toBe('');
  });

  it('keeps a deep-linked agent filter that DOES match a loaded agent option', async () => {
    window.history.pushState({}, '', '/ai-agents/runs#agent=a1');
    mockEndpoints(); // agents: [{ id: 'a1', ... }]
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-filter-agent')).toHaveValue('a1'));
    // Give the agents-loaded validation effect a tick to run — it must not
    // clear a filter that legitimately matches.
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId('runs-list-filter-agent')).toHaveValue('a1');
  });

  it('does not drop the filter while the agents list has not yet loaded (fetch failure)', async () => {
    window.history.pushState({}, '', '/ai-agents/runs#agent=a1');
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/ai/agents/runs')) return Promise.resolve(json({ data: [], nextCursor: null }));
      if (url.startsWith('/ai/agents')) return Promise.reject(new Error('network error'));
      return Promise.resolve(json({ data: [] }));
    });
    render(<RunsListPage />);

    // The agents list never loads (no `<option value="a1">` to reflect), so
    // the applied filter is observed via the outgoing runs request and the
    // "Clear filters" affordance — both state-driven, not select-DOM-driven.
    await waitFor(() => {
      const runsCall = fetchMock.mock.calls.find(([url]) => (url as string).startsWith('/ai/agents/runs'));
      expect(runsCall?.[0]).toContain('agentId=a1');
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // The agents fetch failed — we never confirmed the filter is invalid, so
    // it must not be cleared out from under the deep link.
    expect(screen.getByTestId('runs-list-clear-filters')).toBeInTheDocument();
  });
});

// Critique finding #4 — the whole row is a click target, not just the
// agent-name link, and clicking the link itself must not double-navigate.
describe('RunsListPage row navigation', () => {
  function withMockedLocation() {
    const realLocation = window.location;
    const assign = vi.fn();
    Object.defineProperty(window, 'location', { configurable: true, value: { ...realLocation, assign } });
    return {
      assign,
      restore: () => Object.defineProperty(window, 'location', { configurable: true, value: realLocation }),
    };
  }

  it('navigates to the run detail page when clicking anywhere in the row', async () => {
    mockEndpoints();
    const { assign, restore } = withMockedLocation();
    try {
      render(<RunsListPage />);
      await waitFor(() => expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument());

      fireEvent.click(screen.getByTestId('runs-list-row-run-1'));
      expect(assign).toHaveBeenCalledWith('/ai-agents/runs/run-1');
    } finally {
      restore();
    }
  });

  it('does not double-navigate when the agent-name link itself is clicked', async () => {
    mockEndpoints();
    const { assign, restore } = withMockedLocation();
    try {
      render(<RunsListPage />);
      await waitFor(() => expect(screen.getByTestId('runs-list-row-link-run-1')).toBeInTheDocument());

      fireEvent.click(screen.getByTestId('runs-list-row-link-run-1'));
      // The link's own click handler stops propagation, so the row's
      // click-anywhere handler must not also fire.
      expect(assign).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });
});

// Critique finding #8 — a single "Clear filters" affordance, shown only
// when a filter is active.
describe('RunsListPage clear filters', () => {
  it('hides the clear-filters control when no filter is active', async () => {
    mockEndpoints();
    render(<RunsListPage />);
    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument());

    expect(screen.queryByTestId('runs-list-clear-filters')).not.toBeInTheDocument();
  });

  it('shows the control once a filter is active, and clears both filters on click', async () => {
    mockEndpoints();
    render(<RunsListPage />);
    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument());

    fireEvent.change(screen.getByTestId('runs-list-filter-status'), { target: { value: 'failed' } });
    await waitFor(() => expect(screen.getByTestId('runs-list-clear-filters')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('runs-list-clear-filters'));
    await waitFor(() => expect(screen.queryByTestId('runs-list-clear-filters')).not.toBeInTheDocument());
    expect(screen.getByTestId('runs-list-filter-status')).toHaveValue('');
    expect(screen.getByTestId('runs-list-filter-agent')).toHaveValue('');
  });
});

// Critique finding #1 — a non-terminal row must update on its own: the page
// polls page 1 every 10s while any visible row is live, merging fresh rows
// in by id, stops once every row is terminal, and pauses while hidden.
describe('RunsListPage polling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  });

  it('polls every 10s while a row is non-terminal and merges the fresh status in', async () => {
    mockEndpoints({ runs: [{ ...RUN_1, status: 'running' as const }] });
    render(<RunsListPage />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('runs-list-row-run-1')).toHaveTextContent('Running');
    expect(screen.getByTestId('run-live-indicator')).toBeInTheDocument();

    mockEndpoints({ runs: [{ ...RUN_1, status: 'completed' as const }] });
    await act(async () => {
      vi.advanceTimersByTime(10_000);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByTestId('runs-list-row-run-1')).toHaveTextContent('Completed');
    expect(screen.queryByTestId('run-live-indicator')).not.toBeInTheDocument();
  });

  // Review finding P2-1 (#4187 critique): a filtered, all-terminal result set
  // is inert (the filter itself pins the rows it can contain), so it keeps
  // the pre-fix "stop entirely" behavior. The unfiltered idle-poll cases are
  // covered below.
  it('does not poll when filtered and every visible row is already terminal', async () => {
    mockEndpoints(); // RUN_1 completed, RUN_2 failed — both terminal.
    render(<RunsListPage />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument();

    fireEvent.change(screen.getByTestId('runs-list-filter-status'), { target: { value: 'failed' } });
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

  // Review finding P2-1 (#4187 critique): merging by id alone can never
  // surface a run that started after the initial page load — polling must
  // also stay alive with nothing on screen, at a slower idle cadence, and
  // prepend ids it hasn't seen yet.
  it('keeps a slow idle poll on the unfiltered page-1 view even when nothing is live, and prepends a newly started run', async () => {
    mockEndpoints(); // RUN_1 completed, RUN_2 failed — both terminal, unfiltered.
    render(<RunsListPage />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument();
    const callsAfterLoad = fetchMock.mock.calls.length;

    // Under 30s: idle cadence hasn't elapsed yet, no extra poll.
    await act(async () => {
      vi.advanceTimersByTime(10_000);
      await Promise.resolve();
    });
    expect(fetchMock.mock.calls.length).toBe(callsAfterLoad);

    // A run that started after the initial load — not merged into the
    // existing rows by id, so a naive merge-by-id poll would drop it.
    const RUN_3 = { ...RUN_1, id: 'run-3', status: 'running' as const, queuedAt: '2026-08-21T10:00:00.000Z' };
    mockEndpoints({ runs: [RUN_3, RUN_1, RUN_2] });

    await act(async () => {
      vi.advanceTimersByTime(20_000); // total 30s — the idle cadence.
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchMock.mock.calls.length).toBeGreaterThan(callsAfterLoad);
    expect(screen.getByTestId('runs-list-row-run-3')).toBeInTheDocument();
    expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument();
    expect(screen.getByTestId('runs-list-row-run-2')).toBeInTheDocument();
    // Prepended: run-3 renders before run-1 in the table.
    const rows = screen.getAllByRole('row').map((row) => row.getAttribute('data-testid'));
    expect(rows.indexOf('runs-list-row-run-3')).toBeLessThan(rows.indexOf('runs-list-row-run-1'));
  });

  it('polls at the fast 10s cadence (not the 30s idle cadence) once a row is live', async () => {
    mockEndpoints({ runs: [{ ...RUN_1, status: 'running' as const }] });
    render(<RunsListPage />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument();
    const callsAfterLoad = fetchMock.mock.calls.length;

    await act(async () => {
      vi.advanceTimersByTime(10_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchMock.mock.calls.length).toBeGreaterThan(callsAfterLoad);
  });

  // Review finding P2-2 (#4187 critique): overlapping poll responses must
  // apply in request order, not resolution order.
  it('discards a stale poll response that resolves after a newer one', async () => {
    mockEndpoints({ runs: [{ ...RUN_1, status: 'running' as const }] });
    render(<RunsListPage />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument();

    let resolveOlder!: (value: Response) => void;
    let resolveNewer!: (value: Response) => void;
    const responses = [
      new Promise<Response>((resolve) => {
        resolveOlder = resolve;
      }),
      new Promise<Response>((resolve) => {
        resolveNewer = resolve;
      }),
    ];
    let call = 0;
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/ai/agents/runs')) {
        return responses[call++] ?? Promise.resolve(json({ data: [], nextCursor: null }));
      }
      return Promise.resolve(json({ data: [] }));
    });

    // Two poll ticks fire back to back (10s cadence while live) before either
    // response resolves.
    await act(async () => {
      vi.advanceTimersByTime(10_000);
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(10_000);
      await Promise.resolve();
    });

    // Resolve the NEWER request first with a fresh status, then the OLDER
    // request with a stale one — the stale one must not win.
    resolveNewer(json({ data: [{ ...RUN_1, status: 'completed' as const }], nextCursor: null }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    resolveOlder(json({ data: [{ ...RUN_1, status: 'running' as const }], nextCursor: null }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByTestId('runs-list-row-run-1')).toHaveTextContent('Completed');
  });

  it('pauses polling while the document is hidden', async () => {
    mockEndpoints({ runs: [{ ...RUN_1, status: 'running' as const }] });
    render(<RunsListPage />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    const callsAfterLoad = fetchMock.mock.calls.length;

    await act(async () => {
      vi.advanceTimersByTime(10_000);
      await Promise.resolve();
    });

    expect(fetchMock.mock.calls.length).toBe(callsAfterLoad);
  });
});

// UI critique finding #1 — the Verdict cell must not say "No action needed"
// while findings are still waiting on a human, mirroring RunDetailPage's
// `verdictUnderstatesFindings` override.
describe('RunsListPage findings-to-review override', () => {
  it('shows a warning "findings to review" badge instead of a no_action verdict, with the real verdict demoted to secondary text', async () => {
    mockEndpoints({
      runs: [{ ...RUN_1, runVerdict: 'no_action' as const, findingsToReview: 3 }],
    });
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-findings-badge-run-1')).toBeInTheDocument());
    expect(screen.getByTestId('runs-list-findings-badge-run-1')).toHaveTextContent('3 findings to review');
    expect(screen.getByTestId('runs-list-verdict-secondary-run-1')).toHaveTextContent('No action needed');
  });

  it('overrides any non-failure verdict (not just no_action) when findings are outstanding', async () => {
    mockEndpoints({
      runs: [{ ...RUN_1, runVerdict: 'remediated' as const, findingsToReview: 1 }],
    });
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-findings-badge-run-1')).toBeInTheDocument());
    expect(screen.getByTestId('runs-list-findings-badge-run-1')).toHaveTextContent('1 finding to review');
    expect(screen.getByTestId('runs-list-verdict-secondary-run-1')).toBeInTheDocument();
  });

  it('does not override a needs_attention (failure) verdict, which already signals review is needed', async () => {
    mockEndpoints({
      runs: [{ ...RUN_1, runVerdict: 'needs_attention' as const, findingsToReview: 2 }],
    });
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument());
    expect(screen.queryByTestId('runs-list-findings-badge-run-1')).not.toBeInTheDocument();
    expect(within(screen.getByTestId('runs-list-row-run-1')).getByText('Needs attention')).toBeInTheDocument();
  });

  it('renders the plain verdict badge with no override when there are no findings to review', async () => {
    mockEndpoints({
      runs: [{ ...RUN_1, runVerdict: 'no_action' as const, findingsToReview: 0 }],
    });
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument());
    expect(screen.queryByTestId('runs-list-findings-badge-run-1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('runs-list-verdict-secondary-run-1')).not.toBeInTheDocument();
    expect(within(screen.getByTestId('runs-list-row-run-1')).getByText('No action needed')).toBeInTheDocument();
  });
});

// UI critique finding #2 — a one-line muted excerpt of the agent's own
// summary, so triage can end at the list without opening every run.
describe('RunsListPage summary excerpt', () => {
  it('renders the summary excerpt under the agent name, truncated with line-clamp', async () => {
    mockEndpoints({
      runs: [{ ...RUN_1, summaryExcerpt: 'Disk usage on WEB-01 crossed 90% and was cleared.' }],
    });
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-summary-run-1')).toBeInTheDocument());
    expect(screen.getByTestId('runs-list-summary-run-1')).toHaveTextContent(
      'Disk usage on WEB-01 crossed 90% and was cleared.',
    );
    expect(screen.getByTestId('runs-list-summary-run-1').className).toContain('line-clamp-1');
  });

  it('renders no excerpt line when summaryExcerpt is null', async () => {
    mockEndpoints({ runs: [{ ...RUN_1, summaryExcerpt: null }] });
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument());
    expect(screen.queryByTestId('runs-list-summary-run-1')).not.toBeInTheDocument();
  });
});

// UI critique finding #3 — below `md`, the table degrades into stacked
// cards (mirroring RunDetailPage's SweepFindingCard pattern) rather than a
// horizontally-scrolling table. Exactly one of the two markup blocks is
// displayed — and therefore in the a11y tree — at any given viewport.
describe('RunsListPage mobile cards', () => {
  it('renders a stacked card per run with agent, org, status, excerpt, and a meta line', async () => {
    mockEndpoints({
      runs: [
        {
          ...RUN_1,
          summaryExcerpt: 'Disk usage on WEB-01 crossed 90% and was cleared.',
        },
      ],
    });
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-card-run-1')).toBeInTheDocument());
    const card = screen.getByTestId('runs-list-card-run-1');
    expect(card).toHaveTextContent('Triage');
    expect(card).toHaveTextContent('Acme Corp');
    expect(card).toHaveTextContent('Completed');
    expect(card).toHaveTextContent('Disk usage on WEB-01 crossed 90% and was cleared.');
  });

  it('keeps the table markup hidden below md and the card markup hidden from md up', async () => {
    mockEndpoints({ runs: [RUN_1] });
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-table')).toBeInTheDocument());
    const tableWrapper = screen.getByTestId('runs-list-table').closest('[data-testid="runs-list-table-wrapper"]');
    expect(tableWrapper).not.toBeNull();
    expect(tableWrapper!.className).toContain('hidden');
    expect(tableWrapper!.className).toContain('md:block');

    const cardsWrapper = screen.getByTestId('runs-list-cards');
    expect(cardsWrapper.className).toContain('md:hidden');
  });

  it('badges a sweep-profile run on its mobile card too', async () => {
    mockEndpoints({ runs: [{ ...RUN_1, profile: 'sweep' as const }] });
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-card-run-1')).toBeInTheDocument());
    expect(screen.getByTestId('runs-list-card-profile-sweep-run-1')).toHaveTextContent('Sweep');
  });

  it('navigates to the run detail page when a card is clicked', async () => {
    mockEndpoints({ runs: [RUN_1] });
    const realLocation = window.location;
    const assign = vi.fn();
    Object.defineProperty(window, 'location', { configurable: true, value: { ...realLocation, assign } });
    try {
      render(<RunsListPage />);
      await waitFor(() => expect(screen.getByTestId('runs-list-card-run-1')).toBeInTheDocument());
      fireEvent.click(screen.getByTestId('runs-list-card-run-1'));
      expect(assign).toHaveBeenCalledWith('/ai-agents/runs/run-1');
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: realLocation });
    }
  });
});

// UI critique finding #4 — nothing to filter yet, so hide the filter chrome
// above a truly empty, unfiltered list.
describe('RunsListPage filter chrome visibility', () => {
  it('hides the agent/status filters and the cost toggle when there are zero runs and no filter is active', async () => {
    mockEndpoints({ runs: [] });
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-empty')).toBeInTheDocument());
    expect(screen.queryByTestId('runs-list-filter-agent')).not.toBeInTheDocument();
    expect(screen.queryByTestId('runs-list-filter-status')).not.toBeInTheDocument();
    expect(screen.queryByTestId('runs-list-toggle-cost')).not.toBeInTheDocument();
  });

  it('keeps the filter chrome visible once any run exists', async () => {
    mockEndpoints();
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument());
    expect(screen.getByTestId('runs-list-filter-agent')).toBeInTheDocument();
    expect(screen.getByTestId('runs-list-toggle-cost')).toBeInTheDocument();
  });

  it('keeps the filter chrome visible with zero runs when a deep-linked filter is already active', async () => {
    window.history.pushState({}, '', '/ai-agents/runs#agent=a1');
    mockEndpoints({ runs: [] });
    try {
      render(<RunsListPage />);
      await waitFor(() => expect(screen.getByTestId('runs-list-filter-agent')).toHaveValue('a1'));
    } finally {
      window.history.pushState({}, '', '/');
    }
  });
});

// UI critique finding #5 — "Show cost" must read as clearly ON, not merely
// muted/disabled-looking, once pressed, in both themes.
describe('RunsListPage cost toggle styling', () => {
  it('applies a distinct pressed style once Show cost is toggled on', async () => {
    mockEndpoints({ runs: [RUN_1] });
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-toggle-cost')).toBeInTheDocument());
    const toggle = screen.getByTestId('runs-list-toggle-cost');
    const idleClassName = toggle.className;
    expect(idleClassName).not.toContain('text-primary');

    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute('aria-pressed', 'true'));
    expect(toggle.className).not.toBe(idleClassName);
    expect(toggle.className).toContain('text-primary');
  });
});

// UI critique finding #7 — "Running" (status) and "Sweep" (profile) both
// used the `info` blue tone, so colour no longer singled out status. Profile
// chips move to `muted` so status alone carries colour.
describe('RunsListPage profile chip colour semantics', () => {
  it('does not give the sweep profile chip the info/blue tone used by a running status', async () => {
    mockEndpoints({ runs: [{ ...RUN_1, profile: 'sweep' as const }] });
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('ai-agent-run-profile-sweep-run-1')).toBeInTheDocument());
    expect(screen.getByTestId('ai-agent-run-profile-sweep-run-1').className).not.toContain('blue');
  });
});

// UI critique finding #6 — a load-more failure must use its own dedicated
// copy, not the page-1 load error string.
describe('RunsListPage load-more error copy', () => {
  it('shows the load-more-specific error message when appending a page fails', async () => {
    mockEndpoints({ runs: [RUN_1], nextCursor: 'cursor-a' });
    render(<RunsListPage />);
    await waitFor(() => expect(screen.getByTestId('runs-list-load-more')).toBeInTheDocument());

    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/ai/agents/runs')) return Promise.resolve(json({}, false, 500));
      return Promise.resolve(json({ data: [] }));
    });
    fireEvent.click(screen.getByTestId('runs-list-load-more'));

    await waitFor(() => expect(screen.getByTestId('runs-list-load-more-error')).toBeInTheDocument());
    expect(screen.getByTestId('runs-list-load-more-error')).toHaveTextContent('Could not load more runs.');
  });
});

describe('RunsListPage report header links (#10135)', () => {
  it('shows only the fix memory link for a research agent', async () => {
    mockEndpoints({ agents: [{ id: 'r1', name: 'Researcher', kind: 'research' }] });
    render(<RunsListPage />);
    expect(await screen.findByTestId('runs-link-fix-memory')).toHaveAttribute('href', '/ai-agents/fix-memory');
    expect(screen.getByTestId('runs-link-fix-memory')).toHaveTextContent('Fix memory');
    expect(screen.queryByTestId('runs-link-fleet-design')).toBeNull();
  });

  it('shows only the fleet design link for a designer agent', async () => {
    mockEndpoints({ agents: [{ id: 'd1', name: 'Designer', kind: 'designer' }] });
    render(<RunsListPage />);
    expect(await screen.findByTestId('runs-link-fleet-design')).toHaveAttribute('href', '/ai-agents/fleet-design');
    expect(screen.getByTestId('runs-link-fleet-design')).toHaveTextContent('Fleet design');
    expect(screen.queryByTestId('runs-link-fix-memory')).toBeNull();
  });

  it('shows neither link without such agents, or when the agents fetch fails', async () => {
    mockEndpoints();
    const { unmount } = render(<RunsListPage />);
    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument());
    expect(screen.queryByTestId('runs-link-fix-memory')).toBeNull();
    expect(screen.queryByTestId('runs-link-fleet-design')).toBeNull();
    unmount();

    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/ai/agents/runs')) return Promise.resolve(json({ data: [RUN_1], nextCursor: null }));
      if (url.startsWith('/ai/agents')) return Promise.resolve(json({}, false, 500));
      return Promise.resolve(json({ data: [] }));
    });
    render(<RunsListPage />);
    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument());
    expect(screen.queryByTestId('runs-link-fix-memory')).toBeNull();
    expect(screen.queryByTestId('runs-link-fleet-design')).toBeNull();
  });
});

// #12951 — a person can stop a queued or running run from the list.
describe('RunsListPage stop control', () => {
  const CANCEL_URL = '/ai/agents/runs/run-1/cancel';

  function mockStop(opts: { initial: Record<string, unknown>; afterStop: Record<string, unknown>; cancel: Response }) {
    let stopped = false;
    fetchMock.mockImplementation((url: string) => {
      if (url === CANCEL_URL) {
        stopped = true;
        return Promise.resolve(opts.cancel);
      }
      if (url.startsWith('/ai/agents/runs')) {
        return Promise.resolve(json({ data: [stopped ? opts.afterStop : opts.initial, RUN_2], nextCursor: null }));
      }
      if (url.startsWith('/ai/agents')) return Promise.resolve(json({ data: [{ id: 'a1', name: 'Triage', kind: 'triage' }] }));
      return Promise.resolve(json({ data: [] }));
    });
  }

  const listGets = () => fetchMock.mock.calls.filter(([url]) => url.startsWith('/ai/agents/runs?'));

  it.each(['queued', 'running', 'awaiting_approval'] as const)('offers Stop on a %s row and card', async (status) => {
    mockEndpoints({ runs: [{ ...RUN_1, status, finishedAt: null }] });
    render(<RunsListPage />);
    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument());
    expect(screen.getByTestId('runs-list-row-stop-run-1')).toHaveTextContent('Stop');
    expect(screen.getByTestId('runs-list-card-stop-run-1')).toHaveTextContent('Stop');
  });

  it.each(['completed', 'failed', 'cancelled'] as const)('offers no Stop on a %s row', async (status) => {
    mockEndpoints({ runs: [{ ...RUN_1, status }] });
    render(<RunsListPage />);
    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument());
    expect(screen.queryByTestId('runs-list-row-stop-run-1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('runs-list-card-stop-run-1')).not.toBeInTheDocument();
  });

  it('offers no Stop to a viewer without ai_agents:write', async () => {
    mockCanWriteAgents = false;
    mockEndpoints({ runs: [{ ...RUN_1, status: 'running', finishedAt: null }] });
    render(<RunsListPage />);
    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument());
    expect(screen.queryByTestId('runs-list-row-stop-run-1')).not.toBeInTheDocument();
  });

  it('asks first without opening the run, then POSTs the cancel and re-reads the list', async () => {
    mockStop({
      initial: { ...RUN_1, status: 'running', finishedAt: null },
      afterStop: { ...RUN_1, status: 'cancelled' },
      cancel: json({ data: { runId: 'run-1', status: 'cancelled', previousStatus: 'running' } }),
    });
    const realLocation = window.location;
    const assign = vi.fn();
    Object.defineProperty(window, 'location', { configurable: true, value: { ...realLocation, assign } });
    try {
      render(<RunsListPage />);
      await waitFor(() => expect(screen.getByTestId('runs-list-row-stop-run-1')).toBeInTheDocument());

      fireEvent.click(screen.getByTestId('runs-list-row-stop-run-1'));
      // The row's click-anywhere navigation must not fire, and nothing is sent yet.
      expect(assign).not.toHaveBeenCalled();
      expect(fetchMock.mock.calls.some(([url]) => url === CANCEL_URL)).toBe(false);
      expect(await screen.findByTestId('run-stop-dialog')).toHaveTextContent('next step');
      const getsBefore = listGets().length;

      fireEvent.click(screen.getByTestId('run-stop-confirm'));

      await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === CANCEL_URL)).toBe(true));
      expect(fetchMock.mock.calls.find(([url]) => url === CANCEL_URL)?.[1]?.method).toBe('POST');
      await waitFor(() => expect(listGets().length).toBeGreaterThan(getsBefore));
      await waitFor(() => expect(screen.queryByTestId('runs-list-row-stop-run-1')).not.toBeInTheDocument());
      expect(screen.getByTestId('runs-list-row-run-1')).toHaveTextContent('Cancelled');
      expect(assign).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: realLocation });
    }
  });

  it('mentions the approver for an awaiting_approval run', async () => {
    mockEndpoints({ runs: [{ ...RUN_1, status: 'awaiting_approval', finishedAt: null }] });
    render(<RunsListPage />);
    await waitFor(() => expect(screen.getByTestId('runs-list-card-stop-run-1')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('runs-list-card-stop-run-1'));
    expect(await screen.findByTestId('run-stop-dialog')).toHaveTextContent('approver');
  });

  it('re-reads the list without an error toast when the run had already finished (409 run_not_live)', async () => {
    mockStop({
      initial: { ...RUN_1, status: 'queued', finishedAt: null },
      afterStop: { ...RUN_1, status: 'completed' },
      cancel: json({ error: 'Run is not live', code: 'run_not_live', status: 'completed' }, false, 409),
    });
    render(<RunsListPage />);
    await waitFor(() => expect(screen.getByTestId('runs-list-row-stop-run-1')).toBeInTheDocument());
    const getsBefore = listGets().length;
    fireEvent.click(screen.getByTestId('runs-list-row-stop-run-1'));
    fireEvent.click(await screen.findByTestId('run-stop-confirm'));

    await waitFor(() => expect(listGets().length).toBeGreaterThan(getsBefore));
    await waitFor(() => expect(screen.queryByTestId('runs-list-row-stop-run-1')).not.toBeInTheDocument());
    expect(vi.mocked(showToast).mock.calls.some(([toast]) => toast.type === 'error')).toBe(false);
  });

  // #13285 — a run that failed before the model answered reviewed nothing.
  it.each([
    ['failed', null],
    ['failed', 'no_action' as const], // a row stored before the API fix
    ['cancelled', 'no_action' as const],
  ])('a %s run with stored verdict %s never reads "No action needed"', async (status, verdict) => {
    mockEndpoints({
      runs: [{ ...RUN_1, status: status as 'failed', runVerdict: verdict as 'no_action' | null, findingsToReview: 0 }],
    });
    render(<RunsListPage />);

    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument());
    const row = screen.getByTestId('runs-list-row-run-1');
    expect(within(row).queryByText('No action needed')).not.toBeInTheDocument();
    expect(within(row).queryByText('Pending')).not.toBeInTheDocument();
    expect(within(screen.getByTestId('runs-list-verdict-run-1')).getByText('No verdict')).toBeInTheDocument();
  });

  it('still shows "No action needed" for a COMPLETED run (the branch the fix must not touch)', async () => {
    mockEndpoints({ runs: [{ ...RUN_1, status: 'completed' as const, runVerdict: 'no_action' as const }] });
    render(<RunsListPage />);
    await waitFor(() => expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument());
    expect(within(screen.getByTestId('runs-list-verdict-run-1')).getByText('No action needed')).toBeInTheDocument();
  });
});

describe('RunsListPage filters in the address', () => {
  beforeEach(() => window.history.pushState({}, '', '/ai-agents/runs'));
  afterEach(() => window.history.pushState({}, '', '/'));

  it('writes the chosen agent and status to the address and takes them out on clear', async () => {
    mockEndpoints();
    render(<RunsListPage />);
    await screen.findByRole('option', { name: 'Triage' });
    fireEvent.change(screen.getByTestId('runs-list-filter-agent'), { target: { value: 'a1' } });
    expect(window.location.hash).toBe('#agent=a1');
    fireEvent.change(screen.getByTestId('runs-list-filter-status'), { target: { value: 'failed' } });
    expect(window.location.hash).toBe('#agent=a1&status=failed');
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) =>
      (url as string).includes('agentId=a1') && (url as string).includes('status=failed'))).toBe(true));
    fireEvent.click(await screen.findByTestId('runs-list-clear-filters'));
    expect(window.location.hash).toBe('');
  });

  it('opens with the status of the address and follows it', async () => {
    window.history.pushState({}, '', '/ai-agents/runs#status=failed');
    mockEndpoints();
    render(<RunsListPage />);
    await waitFor(() => expect(screen.getByTestId('runs-list-filter-status')).toHaveValue('failed'));
    const firstRuns = fetchMock.mock.calls.find(([url]) => (url as string).startsWith('/ai/agents/runs'));
    expect(firstRuns?.[0]).toContain('status=failed');

    window.history.pushState({}, '', '/ai-agents/runs#status=nonsense');
    fireEvent(window, new Event('hashchange'));
    await waitFor(() => expect(screen.getByTestId('runs-list-filter-status')).toHaveValue(''));
  });

  it('keeps the status when an unknown agent is dropped', async () => {
    window.history.pushState({}, '', '/ai-agents/runs#agent=ghost&status=failed');
    mockEndpoints();
    render(<RunsListPage />);
    await waitFor(() => expect(window.location.hash).toBe('#status=failed'));
    expect(screen.getByTestId('runs-list-filter-status')).toHaveValue('failed');
  });

  it('drops the old ?agentId= once the filter is changed here', async () => {
    window.history.pushState({}, '', '/ai-agents/runs?agentId=a1');
    mockEndpoints();
    render(<RunsListPage />);
    await waitFor(() => expect(screen.getByTestId('runs-list-filter-agent')).toHaveValue('a1'));
    fireEvent.change(screen.getByTestId('runs-list-filter-agent'), { target: { value: '' } });
    expect(window.location.search).toBe('');
  });
});

describe('RunsListPage failed reads', () => {
  afterEach(() => {
    vi.useRealTimers();
    window.history.pushState({}, '', '/');
  });
  const settle = () => act(async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); });

  it('says that a live update failed, keeps the rows, and stops saying so after the next good one', async () => {
    vi.useFakeTimers();
    mockEndpoints({ runs: [{ ...RUN_1, status: 'running' as const }] });
    render(<RunsListPage />);
    await settle();
    expect(screen.queryByTestId('runs-list-refresh-failed')).not.toBeInTheDocument();

    mockEndpoints({ runsOk: false, runsStatus: 500 });
    await act(async () => { vi.advanceTimersByTime(10_000); });
    await settle();
    expect(screen.getByTestId('runs-list-refresh-failed')).toHaveTextContent('could not be updated');
    expect(screen.getByTestId('runs-list-row-run-1')).toBeInTheDocument();

    mockEndpoints({ runs: [{ ...RUN_1, status: 'completed' as const }] });
    fireEvent.click(screen.getByTestId('runs-list-refresh-retry'));
    await settle();
    expect(screen.queryByTestId('runs-list-refresh-failed')).not.toBeInTheDocument();
    expect(screen.getByTestId('runs-list-row-run-1')).toHaveTextContent('Completed');
  });

  it('says beside the filter that the agents could not be read, and reads them again', async () => {
    window.history.pushState({}, '', '/ai-agents/runs#agent=a1');
    fetchMock.mockImplementation((url: string) => Promise.resolve(
      url.startsWith('/ai/agents/runs')
        ? json({ data: [{ ...RUN_1, agentId: 'a1', agentName: 'Triage' }], nextCursor: null })
        : json({ error: 'nope' }, false, 500)));
    render(<RunsListPage />);
    expect(await screen.findByTestId('runs-list-agents-failed')).toHaveTextContent('agents could not be read');
    // The filter in force is still shown, by the name its runs carry.
    await waitFor(() => expect(screen.getByTestId('runs-list-filter-agent')).toHaveDisplayValue('Triage'));

    mockEndpoints();
    fireEvent.click(screen.getByTestId('runs-list-agents-retry'));
    await waitFor(() => expect(screen.queryByTestId('runs-list-agents-failed')).not.toBeInTheDocument());
    expect(screen.getByTestId('runs-list-filter-agent')).toHaveValue('a1');
  });
});

describe('RunsListPage trigger', () => {
  it('names and links the alert or ticket that started a run, in the table and on the card', async () => {
    mockEndpoints({ runs: [
      { ...RUN_1, triggerKind: 'alert', triggerRecord: { kind: 'alert', id: 'al-1', number: null, title: 'Disk almost full' } },
      { ...RUN_2, triggerKind: 'ticket', triggerRecord: { kind: 'ticket', id: 'ti-1', number: 'T-1042', title: 'Printer is offline' } },
    ] });
    render(<RunsListPage />);
    const row = await screen.findByTestId('runs-list-row-run-1');
    const link = within(row).getByRole('link', { name: 'Disk almost full' });
    expect(link).toHaveAttribute('href', '/alerts/al-1');
    // A long title is cut, so that it leaves room for the other columns.
    expect(link.closest('td')).toHaveClass('max-w-48');
    expect(link.closest('td')).toHaveAttribute('title', 'Disk almost full');
    expect(screen.getByTestId('runs-list-filter-agent')).toHaveClass('max-w-full');
    const card = screen.getByTestId('runs-list-card-run-2');
    expect(within(card).getByRole('link', { name: 'T-1042 Printer is offline' })).toHaveAttribute('href', '/tickets/ti-1');
    expect(card).toHaveTextContent('Ticket');
  });

  it('shows the kind alone when the record is not named', async () => {
    mockEndpoints({ runs: [{ ...RUN_1, triggerKind: 'alert', triggerRecord: null }] });
    render(<RunsListPage />);
    const row = await screen.findByTestId('runs-list-row-run-1');
    expect(row).toHaveTextContent('Alert');
    // The run and its organization; nothing for the alert.
    expect(within(row).getAllByRole('link').map((link) => link.getAttribute('href')))
      .toEqual(['/ai-agents/runs/run-1', '/organizations/org-1']);
  });
});

describe('RunsListPage organization filter', () => {
  const runsUrls = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/ai/agents/runs'));
  beforeEach(() => {
    window.history.pushState({}, '', '/ai-agents/runs');
    mockCurrentOrgId = null;
    mockAllOrgs = true;
  });
  afterEach(() => window.history.pushState({}, '', '/'));

  it('shows the runs of one organization, keeps the choice in the address and pages with it', async () => {
    mockEndpoints({ nextCursor: 'CUR1' });
    render(<RunsListPage />);
    await screen.findByTestId('runs-list-row-run-1');
    const select = screen.getByRole('combobox', { name: 'Organization' });
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['All organizations', 'Acme Corp', 'Zenith Dental']);
    expect(runsUrls()).toEqual(['/ai/agents/runs?limit=25']);

    fireEvent.change(select, { target: { value: 'org-2' } });
    expect(window.location.hash).toBe('#org=org-2');
    await waitFor(() => expect(runsUrls().at(-1)).toBe('/ai/agents/runs?limit=25&orgId=org-2'));
    fireEvent.click(await screen.findByTestId('runs-list-load-more'));
    await waitFor(() => expect(runsUrls().at(-1)).toBe('/ai/agents/runs?limit=25&orgId=org-2&cursor=CUR1'));

    fireEvent.change(screen.getByTestId('runs-list-filter-status'), { target: { value: 'failed' } });
    expect(new URLSearchParams(window.location.hash.slice(1)).get('org')).toBe('org-2');
    fireEvent.click(await screen.findByTestId('runs-list-clear-filters'));
    expect(window.location.hash).toBe('');
    expect(select).toHaveValue('');
  });

  it('opens with the organization of the address', async () => {
    window.history.pushState({}, '', '/ai-agents/runs#org=org-2');
    mockEndpoints({ runs: [] });
    render(<RunsListPage />);
    expect(await screen.findByTestId('runs-list-filter-org')).toHaveDisplayValue('Zenith Dental');
    expect(runsUrls()[0]).toBe('/ai/agents/runs?limit=25&orgId=org-2');
    expect(await screen.findByTestId('runs-list-empty')).toHaveTextContent('No runs match these filters. Change or clear the filters.');
  });

  it.each([
    ['one the person may not see', 'org-9', 403, { error: 'Access to this organization denied' }],
    ['a malformed one', 'x', 400, { success: false, error: { name: 'ZodError' } }],
  ])('says that the organization of the address cannot be shown, and clears it: %s', async (_case, org, status, body) => {
    window.history.pushState({}, '', `/ai-agents/runs#status=failed&org=${org}`);
    fetchMock.mockImplementation(async (url) => {
      if (!String(url).startsWith('/ai/agents/runs')) return json({ data: [{ id: 'a1', name: 'Triage', kind: 'triage' }] });
      return String(url).includes('orgId=') ? json(body, false, status) : json({ data: [RUN_2], nextCursor: null });
    });
    render(<RunsListPage />);
    const refused = await screen.findByTestId('runs-list-org-refused');
    expect(refused).toHaveTextContent('This organization cannot be shown.');
    expect(refused).toHaveAttribute('role', 'alert');
    expect(screen.getByTestId('runs-list-filter-org')).toHaveDisplayValue('Unknown organization');
    expect(screen.queryByTestId('runs-list-error')).toBeNull();
    fireEvent.click(within(refused).getByRole('button', { name: 'Show all organizations' }));
    await screen.findByTestId('runs-list-row-run-2');
    expect(window.location.hash).toBe('#status=failed');
  });

  it('a refusal that is not about the organization keeps its own message', async () => {
    window.history.pushState({}, '', '/ai-agents/runs#org=org-2');
    mockEndpoints({ runsOk: false, runsStatus: 403 });
    render(<RunsListPage />);
    expect(await screen.findByTestId('runs-list-error')).toBeInTheDocument();
    expect(screen.queryByTestId('runs-list-org-refused')).toBeNull();
  });

  it('keeps the organization when the agent changes, and agent and status when the organization changes', async () => {
    window.history.pushState({}, '', '/ai-agents/runs#status=failed&org=org-2');
    mockEndpoints();
    render(<RunsListPage />);
    await screen.findByRole('option', { name: 'Triage' });
    fireEvent.change(screen.getByTestId('runs-list-filter-agent'), { target: { value: 'a1' } });
    await waitFor(() => expect(runsUrls().at(-1)).toBe('/ai/agents/runs?limit=25&agentId=a1&status=failed&orgId=org-2'));
    fireEvent.change(screen.getByTestId('runs-list-filter-org'), { target: { value: 'org-1' } });
    await waitFor(() => expect(runsUrls().at(-1)).toBe('/ai/agents/runs?limit=25&agentId=a1&status=failed&orgId=org-1'));
    expect(Object.fromEntries(new URLSearchParams(window.location.hash.slice(1)))).toEqual({ agent: 'a1', status: 'failed', org: 'org-1' });
  });

  it('keeps the organization when an agent that is gone is dropped', async () => {
    window.history.pushState({}, '', '/ai-agents/runs#agent=ghost&org=org-2');
    mockEndpoints();
    render(<RunsListPage />);
    await waitFor(() => expect(window.location.hash).toBe('#org=org-2'));
    await waitFor(() => expect(runsUrls().at(-1)).toBe('/ai/agents/runs?limit=25&orgId=org-2'));
  });

  it('follows the organization of the address', async () => {
    mockEndpoints();
    render(<RunsListPage />);
    await screen.findByTestId('runs-list-row-run-1');
    window.history.pushState({}, '', '/ai-agents/runs#org=org-2');
    fireEvent(window, new Event('hashchange'));
    await waitFor(() => expect(runsUrls().at(-1)).toBe('/ai/agents/runs?limit=25&orgId=org-2'));
    expect(screen.getByTestId('runs-list-filter-org')).toHaveValue('org-2');
  });

  describe('a link for another organization than the one of the header', () => {
    beforeEach(() => {
      mockCurrentOrgId = 'org-1';
      mockAllOrgs = false;
      applyOrgSwitchMock.mockClear();
      mockEndpoints();
    });

    it('says whose runs are shown, and switches to the organization of the link with its other filters', async () => {
      window.history.pushState({}, '', '/ai-agents/runs#agent=ghost&status=failed&org=org-2');
      render(<RunsListPage />);
      await screen.findByTestId('runs-list-row-run-1');
      // Also after the agent that is gone was dropped from the address.
      await waitFor(() => expect(window.location.hash).toBe('#status=failed&org=org-2'));
      const note = screen.getByTestId('runs-list-link-org');
      expect(note).toHaveTextContent('This link is for Zenith Dental, but Acme Corp is selected in the header. You see Acme Corp.');
      fireEvent.click(within(note).getByRole('button', { name: 'Switch to Zenith Dental' }));
      expect(applyOrgSwitchMock).toHaveBeenCalledWith('org-2', 'Switched to Zenith Dental');
      // Any other organization of the header drops the filters, as before.
      expect(orgSwitchKeptHash()).toBeNull();
      mockCurrentOrgId = 'org-2';
      expect(orgSwitchKeptHash()).toBe('status=failed');
    });

    it('offers no switch to an organization that the person cannot see, and lets them stay', async () => {
      window.history.pushState({}, '', '/ai-agents/runs#org=org-9');
      render(<RunsListPage />);
      const note = await screen.findByTestId('runs-list-link-org');
      expect(note).toHaveTextContent('This link is for an organization that you cannot see. You see Acme Corp, which is selected in the header.');
      expect(within(note).getAllByRole('button').map((b) => b.textContent)).toEqual(['Stay with Acme Corp']);
      fireEvent.click(within(note).getByRole('button'));
      expect(screen.queryByTestId('runs-list-link-org')).toBeNull();
      expect(window.location.hash).toBe('');
    });

    it('says nothing when the link is for the organization of the header', async () => {
      window.history.pushState({}, '', '/ai-agents/runs#org=org-1');
      render(<RunsListPage />);
      await screen.findByTestId('runs-list-row-run-1');
      expect(screen.queryByTestId('runs-list-link-org')).toBeNull();
    });
  });

  it('in German, the hint for an empty list names the clear button by its word', () => {
    const { clearFilters, emptyFilteredDescription } = germanSettings.aiAgentsRuns.list;
    expect(clearFilters).toBe('Filter zurücksetzen');
    expect(emptyFilteredDescription).toContain('zurück');
    expect(emptyFilteredDescription).not.toMatch(/lösch/i);
  });

  it('leaves the choice to the header while one organization is selected there', async () => {
    window.history.pushState({}, '', '/ai-agents/runs#org=org-2');
    mockCurrentOrgId = 'org-1';
    mockAllOrgs = false;
    mockEndpoints();
    render(<RunsListPage />);
    await screen.findByTestId('runs-list-row-run-1');
    expect(screen.queryByTestId('runs-list-filter-org')).toBeNull();
    expect(screen.queryByTestId('runs-list-clear-filters')).toBeNull();
    expect(runsUrls()).toEqual(['/ai/agents/runs?limit=25']);
  });

  it('a live update asks for the same organization', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      window.history.pushState({}, '', '/ai-agents/runs#org=org-2');
      mockEndpoints();
      render(<RunsListPage />);
      await screen.findByTestId('runs-list-row-run-1');
      await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
      expect(runsUrls().length).toBeGreaterThan(1);
      expect(new Set(runsUrls())).toEqual(new Set(['/ai/agents/runs?limit=25&orgId=org-2']));
    } finally {
      vi.useRealTimers();
    }
  });
});
