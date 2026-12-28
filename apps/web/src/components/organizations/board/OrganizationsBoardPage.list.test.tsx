// The organizations list as a shared list: every column sorts, the rows are paged, the columns are
// chosen, filters combine, and all of it is in the address.
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import OrganizationsBoardPage, { ROW_HIGHLIGHT_MS } from './OrganizationsBoardPage';
import { fetchWithAuth } from '@/stores/auth';
import { parseListHash } from '@/components/shared/list';
import { ALL_CAPS, ALPHA, ARCHIVED_ORG, BETA, GAMMA, flush, jsonResponse, mockBoardApi, readinessFor, renderedRowIds, signInForBoard } from './boardTestKit';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));
const navigateTo = vi.hoisted(() => vi.fn());
vi.mock('@/lib/navigation', () => ({ navigateTo }));
vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved' as const, claims: { scope: 'partner', orgId: null, partnerId: 'partner-1' } }),
  getJwtClaims: () => ({ scope: 'partner', orgId: null, partnerId: 'partner-1' }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const desktop = () => within(screen.getByTestId('responsive-table-desktop'));
const open = async (hash = '') => {
  window.location.hash = hash;
  const view = render(<OrganizationsBoardPage />);
  await flush(400);
  return view;
};
const address = () => parseListHash(window.location.hash);
const click = async (testId: string) => {
  fireEvent.click(screen.getByTestId(testId));
  await flush(400);
};
const search = async (value: string) => {
  fireEvent.change(screen.getByTestId('org-board-search'), { target: { value } });
  await flush(400);
};
const sortBy = async (column: string) => {
  fireEvent.click(desktop().getByTestId(`org-board-table-sort-${column}`));
  await flush();
};

/** ALPHA has no site; BETA (trial) has no site, no contact email and 2 open tickets; GAMMA is complete. */
const READINESS = {
  [ALPHA.id]: readinessFor(ALPHA, { setup: { sites: 0 } }),
  [BETA.id]: readinessFor(BETA, {
    setup: { sites: 0, policyAssigned: false },
    account: { primaryContact: { name: 'Bob', email: null, phone: '1', mobile: null } },
    tickets: { open: 2, awaitingCustomer: 0, slaBreached: 0 },
  }),
  [GAMMA.id]: readinessFor(GAMMA, { setup: { devices: 1 } }),
};
const MANY = Array.from({ length: 60 }, (_, i) => ({
  ...ALPHA, id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`, name: `Org ${String(i + 1).padStart(2, '0')}`,
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-13T12:00:00.000Z'));
  fetchMock.mockReset();
  navigateTo.mockReset();
  window.localStorage.clear();
  signInForBoard();
});
afterEach(() => {
  window.location.hash = '';
  vi.useRealTimers();
});

describe('organizations list: sorting', () => {
  it.each([
    ['name', [ALPHA.id, BETA.id, GAMMA.id]],
    ['setup', [GAMMA.id, ALPHA.id, BETA.id]],
    ['tickets', [ALPHA.id, GAMMA.id, BETA.id]],
  ])('the header of %s sorts both ways, and a new visit keeps the choice', async (column, ascending) => {
    mockBoardApi(fetchMock, { orgs: [GAMMA, BETA, ALPHA].reverse(), readiness: READINESS });
    const first = await open();
    await sortBy(column);
    expect(renderedRowIds()).toEqual(ascending);
    await sortBy(column);
    expect(renderedRowIds()[0]).toBe(ascending[2]);
    expect(address().sort).toEqual({ key: column, dir: 'desc' });
    first.unmount();
    await open();
    expect(renderedRowIds()[0]).toBe(ascending[2]);
  });

  it('the Order column goes back to the order the partner chose', async () => {
    mockBoardApi(fetchMock, { orgs: [GAMMA, ALPHA, BETA] });
    await open('#sort=name.asc');
    expect(renderedRowIds()).toEqual([ALPHA.id, BETA.id, GAMMA.id]);
    expect(desktop().queryByTestId('org-board-drag-handle')).toBeNull();
    await sortBy('order');
    expect(renderedRowIds()).toEqual([GAMMA.id, ALPHA.id, BETA.id]);
    expect(desktop().getAllByTestId('org-board-drag-handle')).toHaveLength(3);
  });
});

describe('organizations list: pages', () => {
  it('shows 50 of 60, and the address of the second page opens it again', async () => {
    mockBoardApi(fetchMock, { orgs: MANY });
    const first = await open();
    expect(renderedRowIds()).toHaveLength(50);
    fireEvent.click(screen.getByRole('button', { name: /next/i }));
    await flush();
    expect(renderedRowIds()).toEqual(MANY.slice(50).map((org) => org.id));
    const link = window.location.hash;
    first.unmount();
    await open(link);
    expect(renderedRowIds()).toEqual(MANY.slice(50).map((org) => org.id));
  });

  it('a link to one organization opens the page it is on, focused and highlighted for a moment', async () => {
    mockBoardApi(fetchMock, { orgs: MANY });
    await open(`#${MANY[54]!.id}`);
    const row = desktop().getByTestId(`org-board-table-row-${MANY[54]!.id}`);
    expect(row).toHaveAttribute('data-highlighted', 'true');
    expect(desktop().getByTestId(`org-board-name-${MANY[54]!.id}`)).toHaveFocus();
    await flush(ROW_HIGHLIGHT_MS);
    expect(row).not.toHaveAttribute('data-highlighted');
  });

  it('an organization moved over the end of a page is followed, with its handle in focus', async () => {
    mockBoardApi(fetchMock, { orgs: MANY });
    await open();
    fireEvent.keyDown(desktop().getByRole('button', { name: 'Reorder Org 50' }), { key: 'ArrowDown' });
    await flush();
    expect(renderedRowIds()[0]).toBe(MANY[49]!.id);
    expect(address().page).toBe(2);
    expect(desktop().getByRole('button', { name: 'Reorder Org 50' })).toHaveFocus();
  });
});

describe('organizations list: columns', () => {
  it('a column can be hidden and another one shown, and a new visit keeps both', async () => {
    mockBoardApi(fetchMock, { readiness: READINESS });
    const first = await open();
    fireEvent.click(screen.getByTestId('org-board-columns-trigger'));
    fireEvent.click(within(screen.getByTestId('org-board-columns-option-account')).getByRole('checkbox'));
    fireEvent.click(within(screen.getByTestId('org-board-columns-option-status')).getByRole('checkbox'));
    const check = () => {
      expect(desktop().queryByRole('columnheader', { name: 'Account data' })).toBeNull();
      expect(desktop().getByRole('columnheader', { name: 'Status' })).toBeInTheDocument();
    };
    check();
    first.unmount();
    await open();
    check();
  });
});

describe('organizations list: filters', () => {
  it('two filters narrow the list together, and the address opens both again', async () => {
    mockBoardApi(fetchMock, { readiness: READINESS });
    const first = await open();
    await click('org-board-filter-setupIncomplete');
    expect(renderedRowIds()).toEqual([ALPHA.id, BETA.id]);
    await click('org-board-filter-trial');
    expect(renderedRowIds()).toEqual([BETA.id]);
    const link = window.location.hash;
    first.unmount();
    await open(link);
    expect(renderedRowIds()).toEqual([BETA.id]);
    expect(screen.getByTestId('org-board-filter-setupIncomplete')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('org-board-filter-trial')).toHaveAttribute('aria-pressed', 'true');
  });

  it('a chip counts the rows it would leave beside what is already chosen', async () => {
    mockBoardApi(fetchMock, { readiness: READINESS });
    await open();
    expect(screen.getByTestId('org-board-filter-setupIncomplete')).toHaveTextContent('2');
    await click('org-board-filter-trial');
    expect(screen.getByTestId('org-board-filter-setupIncomplete')).toHaveTextContent('1');
    expect(screen.getByTestId('org-board-filter-trial')).toHaveTextContent('1');
  });

  it('a figure above the list opens exactly the organizations it counts, whatever was chosen before', async () => {
    mockBoardApi(fetchMock, { readiness: READINESS });
    await open();
    await click('org-board-filter-trial');
    await search('beta');
    expect(screen.getByTestId('org-board-band-setupIncomplete-count')).toHaveTextContent('2');
    expect(screen.getByTestId('org-board-band-all')).toHaveAttribute('aria-pressed', 'false');
    await click('org-board-band-setupIncomplete');
    expect(renderedRowIds()).toEqual([ALPHA.id, BETA.id]);
    expect(screen.getByTestId('org-board-search')).toHaveValue('');
    expect(screen.getByTestId('org-board-band-setupIncomplete')).toHaveAttribute('aria-pressed', 'true');
    await click('org-board-band-all');
    expect(renderedRowIds()).toHaveLength(3);
  });

  it('archived organizations can be shown beside live ones', async () => {
    mockBoardApi(fetchMock, { archivedOrgs: [ARCHIVED_ORG] });
    await open('#filter=archived');
    expect(renderedRowIds()).toEqual([ARCHIVED_ORG.id]);
    await click('org-board-filter-archived');
    expect(renderedRowIds()).toEqual([ALPHA.id, BETA.id, GAMMA.id]);
  });

  it('a filter this person has no figures for is refused with a way out, not answered with an empty list', async () => {
    mockBoardApi(fetchMock, { readiness: READINESS, capabilities: { ...ALL_CAPS, tickets: false } });
    await open('#lens=both&filter=openTickets');
    expect(screen.getByTestId('org-board-state-unreadable')).toBeInTheDocument();
    await click('org-board-state-clear-filters');
    expect(renderedRowIds()).toHaveLength(3);
  });

  it('says that the archived organizations could not be read, and reads them again', async () => {
    mockBoardApi(fetchMock, { archivedOrgs: [ARCHIVED_ORG] });
    const route = fetchMock.getMockImplementation()!;
    let broken = true;
    fetchMock.mockImplementation(async (input, init) =>
      broken && String(input).includes('includeArchived') ? jsonResponse({}, false, 500) : route(input, init));
    await open('#filter=archived');
    expect(screen.getByTestId('org-board-state-error')).toHaveTextContent('Failed to load archived organizations');
    broken = false;
    await click('org-board-state-retry');
    expect(renderedRowIds()).toEqual([ARCHIVED_ORG.id]);
  });
});

describe('organizations list: links from before', () => {
  it.each([
    ['#lens=setup&filter=setupIncomplete&sort=name', [ALPHA.id, BETA.id]],
    ['#lens=both&filter=all&sort=tickets', [BETA.id, GAMMA.id, ALPHA.id]],
    ['#lens=both&filter=trial&sort=manual&q=beta', [BETA.id]],
    ['#filter=openTickets', [BETA.id]],
  ])('%s opens the same organizations', async (hash, ids) => {
    mockBoardApi(fetchMock, { orgs: [GAMMA, ALPHA, BETA], readiness: READINESS });
    await open(hash);
    expect(renderedRowIds()).toEqual(ids);
    expect(window.location.hash).not.toMatch(/lens=|filter=/);
  });

  it('also while the page is open', async () => {
    mockBoardApi(fetchMock, { readiness: READINESS });
    await open();
    window.location.hash = '#filter=trial';
    await flush(400);
    expect(renderedRowIds()).toEqual([BETA.id]);
  });
});

describe('organizations list: what a row says', () => {
  const alpha = () => within(desktop().getByTestId(`org-board-table-row-${ALPHA.id}`));

  it('the numbers of devices, sites and open tickets open their tab of the organization', async () => {
    mockBoardApi(fetchMock, {
      readiness: { [ALPHA.id]: readinessFor(ALPHA, { setup: { sites: 2 }, tickets: { open: 4, awaitingCustomer: 1, slaBreached: 3 } }) },
    });
    await open();
    for (const [name, tab] of [['3 devices', 'devices'], ['2 sites', 'sites'], ['4 open', 'tickets']]) {
      expect(alpha().getByRole('link', { name })).toHaveAttribute('href', `/organizations/${ALPHA.id}#${tab}`);
    }
    expect(alpha().getByTestId(`org-board-tickets-${ALPHA.id}`)).toHaveTextContent('1 awaiting customer3 SLA breached');
    expect(alpha().queryByText('Active')).toBeNull();
    expect(within(desktop().getByTestId(`org-board-table-row-${BETA.id}`)).getByText('Trial')).toBeInTheDocument();
  });

  it('a number is plain text for a person whose record has no such tab', async () => {
    signInForBoard([{ resource: 'organizations', action: 'read' }]);
    mockBoardApi(fetchMock);
    await open();
    expect(alpha().getByText('3 devices').closest('a')).toBeNull();
    expect(alpha().getByRole('link', { name: '1 site' })).toBeInTheDocument();
  });

  it('a number of devices that is not known is not a zero', async () => {
    mockBoardApi(fetchMock, { orgs: [{ ...ALPHA, deviceCount: undefined }] });
    await open();
    expect(alpha().queryByText(/devices?$/)).toBeNull();
  });
});

it('a click beside the links of a row opens the record; a click on one of its controls does not', async () => {
  mockBoardApi(fetchMock, { readiness: READINESS });
  await open();
  const row = desktop().getByTestId(`org-board-table-row-${ALPHA.id}`);
  fireEvent.click(within(row).getByTestId('org-board-drag-handle'));
  fireEvent.click(within(row).getByTestId('org-board-chip-noSite'));
  fireEvent.click(within(row).getByTestId(`org-board-menu-${ALPHA.id}`));
  expect(navigateTo).not.toHaveBeenCalled();
  fireEvent.click(row);
  expect(navigateTo).toHaveBeenCalledExactlyOnceWith(`/organizations/${ALPHA.id}`);
});
