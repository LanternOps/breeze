// The organizations list keeps its place: moving rows and what is refused, the page and the sorting
// in the address, a switch of the organization, and answers that arrive late.
import { createEvent, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterCondition } from '@breeze/shared';
import OrganizationsBoardPage from './OrganizationsBoardPage';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { parseListHash } from '@/components/shared/list';
import { encodeListFilter } from '@/components/shared/list/listFilterCodec';
import { ALL_CAPS, ALPHA, ARCHIVED_ORG, BETA, DRAINING_ORG, GAMMA, flush, jsonResponse, mockBoardApi, readinessFor, renderedRowIds, signInForBoard } from './boardTestKit';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
  waitForPendingRefresh: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));
const navigateTo = vi.hoisted(() => vi.fn());
vi.mock('@/lib/navigation', () => ({ navigateTo }));
const session = vi.hoisted(() => ({ scope: 'partner' as 'partner' | 'system' }));
vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved' as const, claims: { scope: session.scope, orgId: null, partnerId: null } }),
  getJwtClaims: () => ({ scope: session.scope, orgId: null, partnerId: null }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const PARTNER = '11111111-1111-4111-8111-111111111111';
const desktop = () => within(screen.getByTestId('responsive-table-desktop'));
const rowOf = (id: string) => desktop().getByTestId(`org-board-table-row-${id}`);
const cardOf = (id: string) => screen.getByTestId(`org-board-cards-card-${id}`);
const handleOf = (name: string) => desktop().getByRole('button', { name: `Reorder ${name}` });
const address = () => parseListHash(window.location.hash);
const open = async (hash = '') => {
  window.location.hash = hash;
  const view = render(<OrganizationsBoardPage />);
  await flush(400);
  return view;
};
const click = async (testId: string) => {
  fireEvent.click(screen.getByTestId(testId));
  await flush(400);
};
const type = (value: string) => fireEvent.change(screen.getByTestId('org-board-search'), { target: { value } });
const filterLink = (...conditions: FilterCondition[]) => `#filters=${encodeListFilter({ operator: 'AND', conditions })}`;
const is = (field: string, value: unknown, operator: FilterCondition['operator'] = 'equals') => ({ field, operator, value }) as FilterCondition;
/** Holds the answers to the requests that `when` picks until `release` is called. */
function holdAnswers(when: (url: string) => boolean) {
  const route = fetchMock.getMockImplementation()!;
  const waiting: Array<() => void> = [];
  const hold = { on: true, release: async () => { hold.on = false; waiting.splice(0).forEach((go) => go()); await flush(400); } };
  fetchMock.mockImplementation(async (input, init) => {
    if (!hold.on || !when(String(input))) return route(input, init);
    const answer = await route(input, init); // what the server says now, told later
    await new Promise<void>((resolve) => { waiting.push(resolve); });
    return answer;
  });
  return hold;
}
const ofArchive = (url: string) => url.includes('includeArchived');

const MANY = Array.from({ length: 60 }, (_, i) => ({
  ...ALPHA, partnerId: PARTNER, id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`, name: `Org ${String(i + 1).padStart(2, '0')}`,
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-13T12:00:00.000Z'));
  fetchMock.mockReset();
  navigateTo.mockReset();
  session.scope = 'partner';
  window.localStorage.clear();
  signInForBoard();
});
afterEach(() => {
  window.history.replaceState(null, '', '/');
  vi.useRealTimers();
});

describe('organizations list: which rows can be dragged', () => {
  it('those of the table in the partner\'s own order, and no phone card', async () => {
    mockBoardApi(fetchMock);
    await open();
    expect(rowOf(ALPHA.id)).toHaveAttribute('draggable', 'true');
    expect(cardOf(ALPHA.id)).not.toHaveAttribute('draggable');
    fireEvent.click(desktop().getByTestId('org-board-table-sort-name'));
    await flush();
    expect(rowOf(ALPHA.id)).not.toHaveAttribute('draggable');
  });

  it('none while an order is being saved', async () => {
    let answer: (r: Response) => void = () => {};
    mockBoardApi(fetchMock, { onOrder: () => new Promise((resolve) => { answer = resolve; }) });
    await open();
    fireEvent.keyDown(handleOf('Alpha Ltd'), { key: 'ArrowDown' });
    await flush();
    expect(rowOf(BETA.id)).toHaveAttribute('draggable', 'false');
    answer(jsonResponse({ ok: true }));
    await flush();
    expect(rowOf(BETA.id)).toHaveAttribute('draggable', 'true');
  });

  it('none for a person who may not change the order', async () => {
    mockBoardApi(fetchMock);
    useAuthStore.setState({ user: { id: 'u-1', permissions: [{ resource: '*', action: '*' }], canManagePartnerWide: false } as never });
    await open();
    expect(rowOf(ALPHA.id)).not.toHaveAttribute('draggable');
  });

  it('the mark for the drop goes when the pointer leaves the rows', async () => {
    mockBoardApi(fetchMock);
    await open();
    const dataTransfer = { effectAllowed: '', setData: vi.fn(), dropEffect: '' };
    fireEvent.dragStart(rowOf(ALPHA.id), { dataTransfer });
    fireEvent.dragOver(rowOf(BETA.id), { dataTransfer });
    const leaveFor = (target: Element) => {
      const event = createEvent.dragLeave(rowOf(BETA.id), { dataTransfer });
      Object.defineProperty(event, 'relatedTarget', { value: target }); // jsdom leaves it out of drag events
      fireEvent(rowOf(BETA.id), event);
    };
    leaveFor(within(rowOf(BETA.id)).getByTestId(`org-board-name-${BETA.id}`));
    expect(rowOf(BETA.id)).toHaveAttribute('data-drop-target', 'true');
    leaveFor(screen.getByTestId('org-board-search'));
    expect(rowOf(BETA.id)).not.toHaveAttribute('data-drop-target');
  });
});

describe('organizations list: a move by key that is not saved', () => {
  const refuse = () => jsonResponse({ error: 'Forbidden' }, false, 403);
  const said = () => screen.getByTestId('org-board-reorder-announcement').textContent;

  it('says so, and no longer that the organization was moved', async () => {
    mockBoardApi(fetchMock, { onOrder: refuse });
    await open();
    fireEvent.keyDown(handleOf('Alpha Ltd'), { key: 'ArrowDown' });
    expect(said()).toContain('moved to position 2 of 3');
    await flush();
    expect(renderedRowIds()).toEqual([ALPHA.id, BETA.id, GAMMA.id]);
    expect(said()).toBe('Alpha Ltd was not moved: the new order was not saved.');
  });

  it('keeps saying that it was moved when the server has the new order after all', async () => {
    const api = mockBoardApi(fetchMock, { onOrder: () => { api.state.orgs = [BETA, ALPHA, GAMMA]; throw new Error('connection reset'); } });
    await open();
    fireEvent.keyDown(handleOf('Alpha Ltd'), { key: 'ArrowDown' });
    await flush();
    expect(said()).toContain('moved to position 2 of 3');
  });

  it('over the end of a page, goes back to the page and the handle of the organization', async () => {
    let answer: (r: Response) => void = () => {};
    mockBoardApi(fetchMock, { orgs: MANY, onOrder: () => new Promise((resolve) => { answer = resolve; }) });
    await open();
    fireEvent.keyDown(handleOf('Org 50'), { key: 'ArrowDown' });
    await flush();
    expect(address().page).toBe(2);
    answer(refuse());
    await flush();
    expect(address().page).toBe(1);
    expect(renderedRowIds().at(-1)).toBe(MANY[49]!.id);
    expect(handleOf('Org 50')).toHaveFocus();
  });

  it('does not take a person back who has gone on to something else', async () => {
    let answer: (r: Response) => void = () => {};
    mockBoardApi(fetchMock, { orgs: MANY, onOrder: () => new Promise((resolve) => { answer = resolve; }) });
    await open();
    fireEvent.keyDown(handleOf('Org 50'), { key: 'ArrowDown' });
    await flush();
    screen.getByTestId('org-board-search').focus();
    type('Org 5');
    answer(refuse());
    await flush();
    expect(address().search).toBe('Org 5');
    expect(screen.getByTestId('org-board-search')).toHaveFocus();
  });
});

describe('organizations list: the address', () => {
  it('a system session opens the page the link names', async () => {
    session.scope = 'system';
    mockBoardApi(fetchMock, { orgs: MANY });
    await open('#page=2');
    expect(address().page).toBe(2);
    expect(renderedRowIds()).toEqual(MANY.slice(50).map((org) => org.id));
  });

  it('a sorting by a column that does not exist gives way to the partner\'s order, with its handles', async () => {
    mockBoardApi(fetchMock);
    await open('#sort=foo.asc');
    expect(address().sort).toEqual({ key: 'order', dir: 'asc' });
    expect(desktop().getAllByTestId('org-board-drag-handle')).toHaveLength(3);
  });

  it.each(['tickets', 'integrations'])('so does a sorting by %s for a person without its figures', async (key) => {
    mockBoardApi(fetchMock, { capabilities: { ...ALL_CAPS, tickets: false, integrations: false } });
    await open(`#sort=${key}.desc`);
    expect(address().sort).toEqual({ key: 'order', dir: 'asc' });
  });

  it('"Work here" and the switch in the header keep page, filter and search', async () => {
    mockBoardApi(fetchMock, { orgs: MANY });
    const hash = `${filterLink(is('status', 'active'))}&q=Org&page=2`;
    const view = await open(hash);
    // The router swaps the page: the address without the hash, then the page anew.
    navigateTo.mockImplementation(async (target: string) => {
      view.unmount();
      window.history.replaceState(null, '', target);
      document.dispatchEvent(new Event('astro:after-swap'));
      return 'soft';
    });
    fireEvent.click(desktop().getByTestId(`org-board-menu-${MANY[55]!.id}`));
    await click(`org-board-action-workHere-${MANY[55]!.id}`);
    expect(navigateTo).toHaveBeenCalled();
    expect(address()).toMatchObject({ page: 2, search: 'Org' });
    render(<OrganizationsBoardPage />);
    await flush(400);
    expect(renderedRowIds()).toEqual(MANY.slice(50).map((org) => org.id));
  });

  it('is left alone once it is that of another page', async () => {
    mockBoardApi(fetchMock);
    await open();
    window.history.replaceState(null, '', `/devices#filter=trial`);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await flush();
    expect(window.location.hash).toBe('#filter=trial');
  });
});

describe('organizations list: archived organizations', () => {
  it('a restored one does not come back with an answer that was asked for before', async () => {
    mockBoardApi(fetchMock, { archivedOrgs: [ARCHIVED_ORG, DRAINING_ORG] });
    await open('#filter=archived');
    const late = holdAnswers(ofArchive);
    type('Delta');
    await flush(400);
    const restored: string[] = [];
    const route = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input).endsWith('/restore')) restored.push(ARCHIVED_ORG.id);
      if (ofArchive(String(input)) && restored.length) return jsonResponse({ data: [ALPHA, BETA, GAMMA], archivedTruncated: false });
      return route(input, init);
    });
    fireEvent.click(desktop().getByTestId(`org-board-menu-${ARCHIVED_ORG.id}`));
    fireEvent.click(screen.getByTestId(`org-board-action-restore-${ARCHIVED_ORG.id}`));
    await flush(400);
    await late.release();
    expect(screen.queryByTestId(`org-board-table-row-${ARCHIVED_ORG.id}`)).toBeNull();
    expect(screen.getByTestId('org-board-state-no-match')).toBeInTheDocument();
  });

  it('after a restore without an answer, the next one waits until the organizations are read again', async () => {
    mockBoardApi(fetchMock, { archivedOrgs: [ARCHIVED_ORG, DRAINING_ORG], onRestore: () => ({ body: null, status: 502 }) });
    await open('#filter=archived');
    const late = holdAnswers((url) => url.startsWith('/orgs/organizations?') && !ofArchive(url));
    fireEvent.click(desktop().getByTestId(`org-board-menu-${ARCHIVED_ORG.id}`));
    fireEvent.click(screen.getByTestId(`org-board-action-restore-${ARCHIVED_ORG.id}`));
    await flush(400);
    // An older answer would take the next restored organization out of the list again.
    const next = () => screen.getByTestId(`org-board-action-restore-${DRAINING_ORG.id}`);
    fireEvent.click(desktop().getByTestId(`org-board-menu-${DRAINING_ORG.id}`));
    expect(next()).toHaveAttribute('aria-disabled', 'true');
    await late.release();
    expect(next()).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('a new search does not say "no match" before the archive was asked', async () => {
    mockBoardApi(fetchMock, { archivedOrgs: [ARCHIVED_ORG] });
    await open('#filter=archived&q=nobody');
    expect(screen.getByTestId('org-board-state-no-match')).toBeInTheDocument();
    const late = holdAnswers(ofArchive);
    type('Delta');
    for (const wait of [0, 200, 400]) {
      await flush(wait);
      expect(screen.queryByTestId('org-board-state-no-match')).toBeNull();
    }
    expect(screen.getByTestId('org-board-state-loading')).toBeInTheDocument();
    await late.release();
    expect(renderedRowIds()).toEqual([ARCHIVED_ORG.id]);
  });

  it('is not listed as complete: nobody checked it', async () => {
    mockBoardApi(fetchMock, { archivedOrgs: [ARCHIVED_ORG] });
    await open(filterLink(is('status', ['active', 'archived'], 'in'), is('setupIncomplete', false)));
    expect(renderedRowIds()).toEqual([ALPHA.id]);
  });

  it('is among those whose status is not "active"', async () => {
    mockBoardApi(fetchMock, { archivedOrgs: [ARCHIVED_ORG] });
    await open(filterLink(is('status', 'active', 'notEquals')));
    expect(renderedRowIds()).toEqual([BETA.id, ARCHIVED_ORG.id]);
  });

  it('says beside the live rows that the archived ones could not be read', async () => {
    mockBoardApi(fetchMock);
    const route = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => (ofArchive(String(input)) ? jsonResponse({}, false, 500) : route(input, init)));
    await open(filterLink(is('status', ['trial', 'archived'], 'in')));
    expect(renderedRowIds()).toEqual([BETA.id]);
    expect(screen.getByTestId('org-board-archived-error')).toHaveTextContent('Failed to load archived organizations');
  });

  it('a second restore waits for the first, and says why', async () => {
    mockBoardApi(fetchMock, { archivedOrgs: [ARCHIVED_ORG, { ...DRAINING_ORG, status: 'archived' }] });
    await open('#filter=archived');
    const late = holdAnswers((url) => url.endsWith('/restore'));
    fireEvent.click(desktop().getByTestId(`org-board-menu-${ARCHIVED_ORG.id}`));
    fireEvent.click(screen.getByTestId(`org-board-action-restore-${ARCHIVED_ORG.id}`));
    await flush();
    fireEvent.click(desktop().getByTestId(`org-board-menu-${DRAINING_ORG.id}`));
    const second = screen.getByTestId(`org-board-action-restore-${DRAINING_ORG.id}`);
    expect(second).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('menu')).toHaveTextContent('Restoring');
    fireEvent.click(second);
    await flush();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/restore'))).toHaveLength(1);
    await late.release();
  });

  it('a system session does not show one as a live organization that the archive did not name', async () => {
    session.scope = 'system';
    const unnamed = { ...ARCHIVED_ORG, id: DRAINING_ORG.id, partnerId: PARTNER, archived: undefined };
    mockBoardApi(fetchMock, { orgs: [{ ...ALPHA, partnerId: PARTNER } as never, unnamed], archivedOrgs: [ARCHIVED_ORG], archivedTruncated: true });
    await open('#filter=archived');
    expect(renderedRowIds()).toEqual([ARCHIVED_ORG.id]);
  });
});

describe('organizations list: rows', () => {
  it('a click on a phone card opens the record', async () => {
    mockBoardApi(fetchMock);
    await open();
    fireEvent.click(cardOf(BETA.id));
    expect(navigateTo).toHaveBeenCalledExactlyOnceWith(`/organizations/${BETA.id}`);
  });

  it('a long name is cut, and can be read whole in its title', async () => {
    const name = 'Northwind Traders International Holdings and Partners';
    mockBoardApi(fetchMock, { orgs: [{ ...ALPHA, name }] });
    await open();
    const link = desktop().getByTestId(`org-board-name-${ALPHA.id}`);
    expect(link).toHaveClass('sm:max-w-36', 'xl:max-w-56', '2xl:max-w-xs');
    expect(link.closest('[title]')).toHaveAttribute('title', name);
  });

  it('those with the same number of tickets are in order of their name, both ways', async () => {
    const readiness = { [BETA.id]: readinessFor(BETA, { tickets: { open: 2, awaitingCustomer: 0, slaBreached: 0 } }) };
    mockBoardApi(fetchMock, { orgs: [GAMMA, BETA, ALPHA], readiness });
    await open('#sort=tickets.desc');
    expect(renderedRowIds()).toEqual([BETA.id, ALPHA.id, GAMMA.id]);
    fireEvent.click(desktop().getByTestId('org-board-table-sort-tickets'));
    await flush();
    expect(renderedRowIds()).toEqual([ALPHA.id, GAMMA.id, BETA.id]);
  });

  it('a chip says no number of what is still being checked', async () => {
    mockBoardApi(fetchMock);
    const late = holdAnswers((url) => url.includes('account-readiness'));
    await open();
    expect(screen.getByTestId('org-board-filter-setupIncomplete')).toHaveTextContent(/^Setup incomplete$/);
    expect(screen.getByTestId('org-board-filter-trial')).toHaveTextContent('Trial (1)');
    await late.release();
    expect(screen.getByTestId('org-board-filter-setupIncomplete')).toHaveTextContent('Setup incomplete (1)');
  });
});

it('the page says how to move an organization over the end of a page', async () => {
  mockBoardApi(fetchMock);
  await open();
  expect(screen.getByTestId('org-board-footer')).toHaveTextContent('drag a row within its page, or use the arrow keys on its handle, also to go to another page');
  expect(handleOf('Alpha Ltd')).toHaveAccessibleDescription(/next or previous page/);
});
