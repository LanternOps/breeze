// apps/web/src/components/organizations/board/OrganizationsBoardPage.unchecked.test.tsx
// What the page says about organizations whose check did not land, and about a
// merge whose progress could not be read.
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import OrganizationsBoardPage from './OrganizationsBoardPage';
import { MERGE_POLL_INTERVAL_MS, MERGE_POLL_MAX_FAILURES } from '@/components/settings/MergeOrgModal';
import { fetchWithAuth } from '@/stores/auth';
import { orgConfigPolicies } from '@/lib/orgLinks';
import { ALL_CAPS, ALPHA, BETA, GAMMA, flush, jsonResponse, mockBoardApi, readinessFor, renderedRowIds, type BoardApiOptions, signInForBoard } from './boardTestKit';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
}));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));
const navigateTo = vi.hoisted(() => vi.fn());
vi.mock('@/lib/navigation', () => ({ navigateTo }));
const applyOrgSwitchMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/orgSwitch', () => ({ applyOrgSwitch: applyOrgSwitchMock, keepHashAcrossOrgSwitch: () => () => {} }));
// The workspace (OrgSwitcher) selection and the partner's Service Management
// mode, read through store selectors; mutate per test before rendering.
const store = vi.hoisted(() => ({
  currentOrgId: null as string | null,
  organizations: [] as Array<{ id: string; name: string }>,
  serviceManagementMode: 'native' as 'native' | 'external' | 'off',
  fetchOrganizations: vi.fn().mockResolvedValue(undefined),
  selectOrganization: vi.fn(),
  selectAllOrgs: vi.fn(),
}));
vi.mock('@/stores/orgStore', () => ({
  useOrgStore: Object.assign((selector?: (s: typeof store) => unknown) => (selector ? selector(store) : undefined), {
    getState: () => store,
  }),
}));
// Partner-scope gating (merge) and the tickets:write gate (New ticket).
const auth = vi.hoisted(() => ({
  scope: 'partner' as 'system' | 'partner' | 'organization' | null,
  permissions: [{ resource: '*', action: '*' }] as Array<{ resource: string; action: string }>,
}));
vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved' as const, claims: { scope: auth.scope, orgId: null, partnerId: 'partner-1' } }),
  getJwtClaims: () => ({ scope: auth.scope, orgId: null, partnerId: 'partner-1' }),
}));
vi.mock('@/lib/permissions', () => ({
  hasPermission: () => true,
  usePermissions: () => ({
    permissions: auth.permissions,
    can: (resource: string, action: string) =>
      auth.permissions.some((p) => (p.resource === resource || p.resource === '*') && (p.action === action || p.action === '*')),
  }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const count = (id: string) => screen.getByTestId(id).textContent;

/** The check answers for ALPHA (no site, 2 open tickets) and leaves BETA and GAMMA out until `complete()`. */
function partlyChecked(opts: BoardApiOptions = {}) {
  let whole = false;
  const readiness = {
    [ALPHA.id]: readinessFor(ALPHA, { setup: { sites: 0 }, tickets: { open: 2, awaitingCustomer: 0, slaBreached: 1 } }),
    [BETA.id]: readinessFor(BETA, { setup: { sites: 0 } }),
    [GAMMA.id]: readinessFor(GAMMA, { setup: { devices: 1 } }),
  };
  const api = mockBoardApi(fetchMock, {
    ...opts,
    readiness,
    onReadiness: () =>
      whole
        ? undefined
        : jsonResponse({ partnerId: 'partner-1', capabilities: ALL_CAPS, serviceManagementMode: 'native', orgs: [readiness[ALPHA.id]] }),
  });
  return { ...api, complete: () => { whole = true; } };
}

beforeEach(() => {
  signInForBoard();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-13T12:00:00.000Z'));
  fetchMock.mockReset();
  applyOrgSwitchMock.mockReset();
  store.currentOrgId = null;
  store.selectOrganization.mockReset();
  navigateTo.mockReset();
  store.currentOrgId = null;
  window.location.hash = '';
  window.localStorage.clear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
});

describe('OrganizationsBoardPage: a role without the permission', () => {
  const refused = () => jsonResponse({ error: 'Forbidden' }, false, 403);

  it('says that access to the list is missing, without a retry', async () => {
    mockBoardApi(fetchMock);
    fetchMock.mockImplementation(async () => refused());
    render(<OrganizationsBoardPage />);
    await flush();
    expect(screen.getByTestId('org-board-denied')).toHaveTextContent('Access denied');
    expect(screen.queryByText('Try again')).not.toBeInTheDocument();
  });

  it('says that access to the check is missing, without a retry, in the band and in a filter that needs it', async () => {
    mockBoardApi(fetchMock, { onReadiness: refused });
    window.location.hash = '#lens=both&filter=setupIncomplete';
    render(<OrganizationsBoardPage />);
    await flush();
    expect(screen.getByTestId('org-board-band-denied')).toHaveTextContent('You do not have access to the readiness of these organizations.');
    expect(screen.queryByTestId('org-board-band-retry')).not.toBeInTheDocument();
    expect(screen.getByTestId('org-board-unchecked')).toHaveTextContent('You do not have access');
    expect(screen.queryByTestId('org-board-unchecked-retry')).not.toBeInTheDocument();
    expect(screen.queryByText(/could not be checked/)).not.toBeInTheDocument();
  });

  it('keeps the retry when only some of the checks were refused', async () => {
    const orgs = Array.from({ length: 201 }, (_, i) => ({ ...ALPHA, id: `org-${i}`, name: `Org ${i}` }));
    mockBoardApi(fetchMock, { orgs, onReadiness: (_ids, call) => (call === 1 ? refused() : jsonResponse({}, false, 500)) });
    render(<OrganizationsBoardPage />);
    await flush();
    expect(screen.getByTestId('org-board-band-retry')).toBeInTheDocument();
    expect(screen.queryByTestId('org-board-band-denied')).not.toBeInTheDocument();
  });
});

describe('OrganizationsBoardPage: organizations that could not be checked', () => {
  it('marks every number that leaves them out, and only those', async () => {
    const api = partlyChecked();
    render(<OrganizationsBoardPage />);
    await flush();
    expect(count('org-board-band-setupIncomplete-count')).toBe('1+');
    expect(count('org-board-band-accountMissing-count')).toBe('0+');
    expect(count('org-board-band-openTickets-count')).toBe('1+');
    // A chip says a number only when it is the whole number.
    expect(count('org-board-filter-setupIncomplete')).toBe('Setup incomplete');
    expect(screen.getByTestId('org-board-band-openTickets')).toHaveTextContent('Tickets: 2+ open, 1+ SLA breached');
    expect(screen.getByTestId('org-board-footer')).toHaveTextContent('2+ open tickets');
    // Known from the list itself.
    expect(count('org-board-band-all-count')).toBe('3');
    expect(count('org-board-filter-trial')).toBe('Trial (1)');
    expect(screen.getByTestId('org-board-band-partial')).toHaveTextContent('Numbers with a + leave them out.');

    api.complete();
    fireEvent.click(screen.getByTestId('org-board-band-retry'));
    await flush();
    expect(api.readinessCalls[1]).toEqual([BETA.id, GAMMA.id]);
    expect(count('org-board-band-setupIncomplete-count')).toBe('2');
    expect(screen.queryByTestId('org-board-band-partial')).toBeNull();
  });

  it('shows a dash, not a zero, when no organization could be checked', async () => {
    mockBoardApi(fetchMock, { onReadiness: () => jsonResponse({ error: 'boom' }, false, 500) });
    render(<OrganizationsBoardPage />);
    await flush();
    expect(count('org-board-band-setupIncomplete-count')).toBe('—');
    expect(count('org-board-filter-setupIncomplete')).toBe('Setup incomplete');
  });

  it('a filter says how many could not be checked, with Retry', async () => {
    const api = partlyChecked();
    render(<OrganizationsBoardPage />);
    await flush();
    expect(screen.queryByTestId('org-board-unchecked')).toBeNull();
    fireEvent.click(screen.getByTestId('org-board-filter-setupIncomplete'));
    expect(renderedRowIds()).toEqual([ALPHA.id]);
    expect(screen.getByTestId('org-board-unchecked')).toHaveTextContent('2 organizations could not be checked');

    api.complete();
    fireEvent.click(screen.getByTestId('org-board-unchecked-retry'));
    await flush();
    expect(screen.queryByTestId('org-board-unchecked')).toBeNull();
    expect(renderedRowIds()).toEqual([ALPHA.id, BETA.id]);
  });

  it('without a match it does not say that no organization matches', async () => {
    partlyChecked();
    render(<OrganizationsBoardPage />);
    await flush();
    fireEvent.click(screen.getByTestId('org-board-filter-accountMissing'));
    expect(screen.getByTestId('org-board-state-no-match')).toHaveTextContent('checked organizations');
    expect(screen.getByTestId('org-board-unchecked')).toBeInTheDocument();
    expect(screen.getByTestId('org-board-state-clear-filters')).toBeInTheDocument();
  });

  it('a search says so too, because contacts come from the check; Trial does not need it', async () => {
    partlyChecked();
    render(<OrganizationsBoardPage />);
    await flush();
    fireEvent.change(screen.getByTestId('org-board-search'), { target: { value: 'zzz' } });
    expect(screen.getByTestId('org-board-unchecked')).toHaveTextContent('2 organizations could not be checked');
    fireEvent.change(screen.getByTestId('org-board-search'), { target: { value: '' } });
    fireEvent.click(screen.getByTestId('org-board-filter-trial'));
    expect(renderedRowIds()).toEqual([BETA.id]);
    expect(screen.queryByTestId('org-board-unchecked')).toBeNull();
  });

  it('while the check runs, a filter loads instead of saying that nothing matches', async () => {
    window.location.hash = 'lens=both&filter=setupIncomplete';
    mockBoardApi(fetchMock, { onReadiness: () => new Promise<Response>(() => undefined) });
    render(<OrganizationsBoardPage />);
    await flush();
    await flush(400);
    expect(screen.queryByTestId('org-board-state-no-match')).toBeNull();
    expect(screen.getByTestId('org-board-state-loading')).toBeInTheDocument();
  });
});

describe('OrganizationsBoardPage: footer and repair links', () => {
  it('"active organizations" counts the active ones', async () => {
    mockBoardApi(fetchMock);
    render(<OrganizationsBoardPage />);
    await flush();
    expect(screen.getByTestId('org-board-footer')).toHaveTextContent('2 active organizations');
  });

  it('No policy assigned opens the policies of that organization, No backup configured switches to it first', async () => {
    mockBoardApi(fetchMock, {
      capabilities: { ...ALL_CAPS, backup: true },
      readiness: { [ALPHA.id]: readinessFor(ALPHA, { setup: { policyAssigned: false, backupApplicable: true, backupConfigured: false } }) },
    });
    render(<OrganizationsBoardPage />);
    await flush();
    const alpha = within(within(screen.getByTestId('responsive-table-desktop')).getByTestId(`org-board-table-row-${ALPHA.id}`));
    expect(alpha.getByTestId('org-board-chip-noPolicy').getAttribute('href')).toBe(orgConfigPolicies(ALPHA.id));

    const backup = alpha.getByTestId('org-board-chip-noBackup');
    expect(fireEvent.click(backup)).toBe(false);
    expect(applyOrgSwitchMock).toHaveBeenCalledWith(ALPHA.id, expect.stringContaining(ALPHA.name), '/backup');

    store.currentOrgId = ALPHA.id;
    fireEvent.click(backup);
    expect(applyOrgSwitchMock).toHaveBeenCalledTimes(1);
    expect(navigateTo).toHaveBeenCalledWith('/backup');
  });
});

describe('OrganizationsBoardPage: a merge whose progress could not be read', () => {
  /** Merges ALPHA into BETA, lets every progress read fail and closes the dialog; `run` is what a later read answers. */
  async function closeWithUnknownProgress(status = 503, beforeClose?: (state: ReturnType<typeof mockBoardApi>['state']) => void) {
    const api = mockBoardApi(fetchMock);
    const route = fetchMock.getMockImplementation()!;
    const run = { answer: null as object | null, status };
    fetchMock.mockImplementation((async (input: string, init?: RequestInit) =>
      String(input).includes('/merge-runs/')
        ? run.answer ? jsonResponse(run.answer) : jsonResponse({}, false, run.status)
        : route(input, init)) as never);
    render(<OrganizationsBoardPage />);
    await flush();
    const merge = async (loser = ALPHA) => {
      fireEvent.click(within(screen.getByTestId('responsive-table-desktop')).getByTestId(`org-board-menu-${loser.id}`));
      fireEvent.click(screen.getByTestId(/^org-board-action-merge-/));
      await flush();
      fireEvent.change(screen.getByTestId('org-merge-survivor-select'), { target: { value: BETA.id } });
      await flush();
      fireEvent.change(screen.getByTestId('org-merge-confirm-input'), { target: { value: loser.name } });
      fireEvent.click(screen.getByTestId('org-merge-submit'));
    };
    await merge();
    for (let i = 0; i < MERGE_POLL_MAX_FAILURES; i += 1) await flush(MERGE_POLL_INTERVAL_MS);
    beforeClose?.(api.state);
    fireEvent.click(screen.getByTestId('org-merge-progress-close'));
    const notice = () => screen.getByTestId('org-board-merge-notice');
    const check = async () => {
      fireEvent.click(screen.getByTestId('org-board-merge-notice-refresh'));
      await flush();
    };
    return { api, run, notice, check, merge };
  }

  it('after closing the dialog, the page says that the merge goes on, also once the organization has left the list', async () => {
    const { api, run, notice, check } = await closeWithUnknownProgress();
    expect(screen.queryByTestId('org-merge-modal')).toBeNull();
    expect(notice()).toHaveTextContent(ALPHA.name);
    expect(notice()).toHaveTextContent(BETA.name);
    expect(notice()).toHaveTextContent('could not be read');

    // The organization leaves the list when the merge starts, long before it is done.
    api.state.orgs = [BETA, GAMMA];
    run.answer = { state: 'active' };
    await check();
    expect(renderedRowIds()).toEqual([BETA.id, GAMMA.id]);
    expect(notice()).toHaveTextContent(`${ALPHA.name} is still being merged into ${BETA.name}.`);

    run.answer = { state: 'completed', result: { tables: {}, warnings: [], mergeEventId: 'e1' } };
    await check();
    expect(notice()).toHaveTextContent(`${ALPHA.name} was merged into ${BETA.name}.`);
    expect(screen.queryByTestId('org-board-merge-notice-refresh')).toBeNull();
    fireEvent.click(screen.getByTestId('org-board-merge-notice-dismiss'));
    expect(screen.queryByTestId('org-board-merge-notice')).toBeNull();
  });

  it('keeps the selection while the merged organization is still in the list', async () => {
    store.currentOrgId = ALPHA.id;
    const { run, check } = await closeWithUnknownProgress();
    run.answer = { state: 'failed', failedReason: 'x' };
    await check();
    expect(store.selectOrganization).not.toHaveBeenCalled();
  });

  it('moves the selection to the surviving organization once the merged one has left the list', async () => {
    store.currentOrgId = ALPHA.id;
    const { api, run, check } = await closeWithUnknownProgress();
    api.state.orgs = [BETA, GAMMA];
    run.answer = { state: 'active' };
    store.fetchOrganizations.mockClear();
    await check();
    expect(store.selectOrganization).toHaveBeenCalledWith(BETA.id);
    expect(store.selectOrganization.mock.invocationCallOrder[0]).toBeLessThan(store.fetchOrganizations.mock.invocationCallOrder[0]!);
  });

  it.each([
    ['failed', { state: 'failed', failedReason: 'The surviving organization was archived' }, `${ALPHA.name} was not merged into ${BETA.name}.`],
    ['has no run any more', null, 'is not known'],
  ])('a merge that ran, moved the selection and then %s: says that the organization is back and where the selection went', async (_name, answer, text) => {
    store.currentOrgId = ALPHA.id;
    store.selectOrganization.mockImplementation((id: string) => { store.currentOrgId = id; });
    const { api, run, notice, check } = await closeWithUnknownProgress();
    const before = api.state.orgs;
    api.state.orgs = [BETA, GAMMA];
    run.answer = { state: 'active' };
    await check();
    expect(store.currentOrgId).toBe(BETA.id);
    expect(notice()).not.toHaveTextContent('list again');

    api.state.orgs = before;
    run.answer = answer;
    run.status = 404;
    await check();
    expect(renderedRowIds()).toContain(ALPHA.id);
    expect(notice()).toHaveTextContent(text);
    expect(notice()).toHaveTextContent(`${ALPHA.name} is in the organization list again. Your selection moved to ${BETA.name} while the merge ran.`);
    expect(notice()).not.toHaveTextContent('was merged into');
    // The person keeps the selection they have now.
    expect(store.currentOrgId).toBe(BETA.id);
  });

  it('says only that the organization is back when the selection was another one', async () => {
    store.currentOrgId = GAMMA.id;
    const { api, run, notice, check } = await closeWithUnknownProgress();
    const before = api.state.orgs;
    api.state.orgs = [BETA, GAMMA];
    run.answer = { state: 'active' };
    await check();
    api.state.orgs = before;
    run.answer = { state: 'failed' };
    await check();
    expect(notice()).toHaveTextContent(`${ALPHA.name} is in the organization list again.`);
    expect(notice()).not.toHaveTextContent('selection');
  });

  it('does not say "again" for an organization that never left the list', async () => {
    const { run, notice, check } = await closeWithUnknownProgress();
    run.answer = { state: 'failed' };
    await check();
    expect(notice()).not.toHaveTextContent('again');
  });

  it('says that the merge failed, and why, instead of "goes on"', async () => {
    const { run, notice, check } = await closeWithUnknownProgress();
    run.answer = { state: 'failed', failedReason: 'The surviving organization was archived' };
    await check();
    expect(notice()).toHaveTextContent(`${ALPHA.name} was not merged into ${BETA.name}.`);
    expect(notice()).toHaveTextContent('The surviving organization was archived');
    expect(notice()).not.toHaveTextContent('goes on');
  });

  it('keeps the notice when the progress still cannot be read', async () => {
    const { api, notice, check } = await closeWithUnknownProgress();
    api.state.orgs = [BETA, GAMMA];
    await check();
    expect(notice()).toHaveTextContent('could not be read');
    expect(screen.getByTestId('org-board-merge-notice-refresh')).toBeInTheDocument();
  });

  it('clears the notice when a new merge of that organization starts, and says nothing old once it is done', async () => {
    const { run, notice, check, merge } = await closeWithUnknownProgress();
    run.answer = { state: 'failed', failedReason: 'The surviving organization was archived' };
    await check();
    expect(notice()).toHaveTextContent('was not merged');

    run.answer = { state: 'active' };
    await merge();
    await flush();
    expect(screen.getByTestId('org-merge-progress')).toBeInTheDocument();
    expect(screen.queryByTestId('org-board-merge-notice')).toBeNull();

    run.answer = { state: 'completed', result: { tables: {}, warnings: [], mergeEventId: 'e1' } };
    await flush(MERGE_POLL_INTERVAL_MS);
    fireEvent.click(screen.getByTestId('org-merge-close'));
    expect(screen.queryByTestId('org-board-merge-notice')).toBeNull();
  });

  it('a second merge of that organization that is closed too gets a new notice, not the old result', async () => {
    const { run, notice, check, merge } = await closeWithUnknownProgress();
    run.answer = { state: 'failed', failedReason: 'The surviving organization was archived' };
    await check();
    run.answer = null;
    await merge();
    for (let i = 0; i < MERGE_POLL_MAX_FAILURES; i += 1) await flush(MERGE_POLL_INTERVAL_MS);
    fireEvent.click(screen.getByTestId('org-merge-progress-close'));
    expect(notice()).toHaveTextContent('could not be read');
    expect(notice()).not.toHaveTextContent('was not merged');
  });

  it('keeps the notice when another organization is merged', async () => {
    const { run, notice, merge } = await closeWithUnknownProgress();
    run.answer = { state: 'active' };
    await merge(GAMMA);
    await flush();
    expect(notice()).toHaveTextContent(ALPHA.name);
  });

  it('says that the result is not known when the server has no run of the merge any more, and offers no further check', async () => {
    const { api, run, notice, check } = await closeWithUnknownProgress();
    run.status = 404;
    api.state.orgs = [BETA, GAMMA];
    await check();
    expect(notice()).toHaveTextContent(`The result of merging ${ALPHA.name} into ${BETA.name} is not known`);
    expect(notice()).toHaveTextContent('organization list');
    expect(notice()).not.toHaveTextContent('goes on');
    expect(screen.queryByTestId('org-board-merge-notice-refresh')).toBeNull();
    expect(renderedRowIds()).toEqual([BETA.id, GAMMA.id]);
    fireEvent.click(screen.getByTestId('org-board-merge-notice-dismiss'));
    expect(screen.queryByTestId('org-board-merge-notice')).toBeNull();
  });

  it('a dialog that was closed on such an answer leaves that notice, and the list is read again', async () => {
    const { api, notice } = await closeWithUnknownProgress(404, (state) => { state.orgs = [BETA, GAMMA]; });
    await flush();
    expect(notice()).toHaveTextContent('is not known');
    expect(screen.queryByTestId('org-board-merge-notice-refresh')).toBeNull();
    expect(api.state.orgs).toHaveLength(2);
    expect(renderedRowIds()).toEqual([BETA.id, GAMMA.id]);
  });
});
