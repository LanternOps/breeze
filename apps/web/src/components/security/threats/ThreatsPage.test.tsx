import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { orgSwitchKeptHash } from '@/lib/orgSwitch';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { encodeListFilter } from '../../shared/list/listFilterCodec';
import { filterOf } from './findingFilters';
import { threatsHrefFromOld } from './oldThreatLinks';
import { EXAMPLE_ORG, exampleAnswer, exampleDetail, exampleRow } from './threatsTestKit';

const asked: URL[] = [];
const server = vi.hoisted(() => ({ empty: false }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: async (path: string) => {
    const url = new URL(path, 'http://x');
    const isList = url.pathname === '/security/findings';
    if (isList) asked.push(url);
    const body = isList ? exampleAnswer(server.empty ? [] : [ROW]) : { data: exampleDetail(ROW) };
    return { ok: true, status: 200, json: async () => body };
  },
}));
vi.mock('@/lib/listPreferences', () => ({ saveListPreferences: vi.fn(async () => undefined) }));

// The actions and the drawer are the real files here, placeholders or finished.
import { ThreatsPage } from './ThreatsPage';

const ROW = exampleRow('breeze');
const PATH = '/security/threats';
const loaded = async () => { await waitFor(() => expect(within(screen.getByTestId('findings-table')).getByText(ROW.title)).toBeInTheDocument()); };
const old = `#filters=${encodeURIComponent(encodeListFilter({ operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'quarantined' }] })!)}`;

beforeEach(() => {
  asked.length = 0;
  server.empty = false;
  localStorage.clear();
  window.history.replaceState(null, '', PATH);
  useAuthStore.setState({ user: { id: 'u1', email: 'u@example.com', name: 'U', permissions: [{ resource: '*', action: '*' }] } } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [EXAMPLE_ORG] } as never);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('is the page Threats with its list', async () => {
  render(<ThreatsPage />);
  expect(screen.getByRole('heading', { level: 1, name: 'Threats' })).toBeInTheDocument();
  await loaded();
  expect(asked).toHaveLength(1);
});

describe('an old address on the page', () => {
  it('is rewritten once and causes one request', async () => {
    const expected = threatsHrefFromOld(PATH, old)!;
    window.history.replaceState(null, '', `${PATH}?from=mail${old}`);
    const rewrites = vi.spyOn(window.history, 'replaceState');
    render(<ThreatsPage />);
    await loaded();
    expect(asked).toHaveLength(1);
    expect(asked[0]!.searchParams.get('state')).toBe('contained');
    expect(asked[0]!.searchParams.get('source')).toBe('breeze');
    expect(rewrites.mock.calls.filter(([, , url]) => String(url) === expected.replace('#', '?from=mail#'))).toHaveLength(1);
    expect(window.location.search).toBe('?from=mail');
    expect(window.location.hash).not.toMatch(/[#&]filters=/);
    rewrites.mockRestore();
  });

  it('is rewritten too when it is opened on the page', async () => {
    render(<ThreatsPage />);
    await loaded();
    act(() => { window.location.hash = old; });
    await waitFor(() => expect(asked.at(-1)!.searchParams.get('state')).toBe('contained'));
    expect(asked).toHaveLength(2);
    expect(window.location.hash).not.toMatch(/[#&]filters=/);
  });

  it('leaves the address of the page before alone, on Back while this one is still there', async () => {
    render(<ThreatsPage />);
    await loaded();
    window.history.replaceState(null, '', `/devices${old}`);
    act(() => { window.dispatchEvent(new HashChangeEvent('hashchange')); });
    expect(window.location.pathname + window.location.hash).toBe(`/devices${old}`);
  });

  it('leaves a new one as it is', async () => {
    window.history.replaceState(null, '', `${PATH}#findings.filters=${encodeURIComponent(encodeListFilter(filterOf({ severity: ['high'] }))!)}`);
    render(<ThreatsPage />);
    await loaded();
    expect(asked[0]!.searchParams.get('severity')).toBe('high');
    expect(asked).toHaveLength(1);
  });
});

it('keeps the list over a switch of the organization, without its organization, page and open finding', async () => {
  const filter = { operator: 'AND' as const, conditions: [
    { field: 'orgId', operator: 'equals' as const, value: EXAMPLE_ORG.id }, { field: 'severity', operator: 'equals' as const, value: 'high' },
  ] };
  window.history.replaceState(null, '', `${PATH}#findings.filters=${encodeURIComponent(encodeListFilter(filter)!)}&findings.sort=detectedAt.desc&findings.page=3&open=breeze%3A1`);
  const { unmount } = render(<ThreatsPage />);
  const kept = new URLSearchParams(orgSwitchKeptHash()!);
  expect(kept.get('findings.filters')).toBe(encodeListFilter(filterOf({ severity: ['high'] })));
  expect(kept.get('findings.sort')).toBe('detectedAt.desc');
  expect(kept.has('findings.page')).toBe(false);
  expect(kept.has('open')).toBe(false);
  unmount();
  expect(orgSwitchKeptHash()).toBeNull();
});

describe('the state that the list starts with', () => {
  const START = 'open,in_progress';
  const state = () => asked.at(-1)!.searchParams.get('state');
  const stateChip = () => screen.getByTestId('findings-filter-chip-state');
  const clear = () => screen.queryByTestId('findings-filter-clear');
  const withFilter = (parts: Parameters<typeof filterOf>[0]) =>
    window.history.replaceState(null, '', `${PATH}#findings.filters=${encodeURIComponent(encodeListFilter(filterOf(parts))!)}`);
  const phone = () => vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('max-width'), media: q, addEventListener() {}, removeEventListener() {} }));
  const button = () => screen.getByTestId('findings-filter-filters');

  it('is shown on the first visit, and is no filter to clear', async () => {
    render(<ThreatsPage />);
    await loaded();
    expect(stateChip()).toHaveTextContent('Open or in progress');
    expect(stateChip()).toHaveAccessibleDescription('The list starts with this filter.');
    expect(clear()).toBeNull();
  });

  it('on a phone it is not counted, and another one is', async () => {
    phone();
    const { unmount } = render(<ThreatsPage />);
    await loaded();
    expect(button()).toHaveTextContent(/^Filters$/);
    unmount();
    withFilter({ severity: ['high'] });
    render(<ThreatsPage />);
    await loaded();
    expect(button()).toHaveTextContent('Filters (1 active)');
  });

  it('Clear filters takes the others out and leaves it', async () => {
    withFilter({ severity: ['high'] });
    render(<ThreatsPage />);
    await loaded();
    fireEvent.click(clear()!);
    await waitFor(() => expect(asked.at(-1)!.searchParams.has('severity')).toBe(false));
    expect(state()).toBe(START);
    expect(stateChip()).toHaveTextContent('Open or in progress');
    expect(clear()).toBeNull();
  });

  it.each([
    ['taken out', () => fireEvent.click(screen.getByTestId('findings-filter-chip-state-remove')), 'open,in_progress,contained,closed'],
    ['changed', () => fireEvent.click(screen.getByTestId('findings-filter-quick-contained')), 'contained'],
  ])('%s, it is a filter of the person, and Clear filters brings it back', async (_how, act_, asks) => {
    render(<ThreatsPage />);
    await loaded();
    act_();
    await waitFor(() => expect(state()?.split(',').sort()).toEqual(asks.split(',').sort()));
    expect(stateChip()).not.toHaveAccessibleDescription();
    fireEvent.click(clear()!);
    await waitFor(() => expect(state()).toBe(START));
    expect(stateChip()).toHaveAccessibleDescription('The list starts with this filter.');
    expect(clear()).toBeNull();
  });

  it.each([
    ['as the list has it', ['open', 'in_progress']],
    ['in another order', ['in_progress', 'open']],
  ] as const)('a link that writes it out %s says the same as none', async (_how, states) => {
    server.empty = true;
    withFilter({ state: [...states] });
    render(<ThreatsPage />);
    expect(await screen.findByTestId('findings-empty')).toHaveTextContent(/^No open threats/);
    expect(clear()).toBeNull();
    expect(screen.queryByTestId('findings-empty-clear')).toBeNull();
  });

  it('written in another order it reads the same, and taken out it leaves every state', async () => {
    withFilter({ state: ['in_progress', 'open'] });
    render(<ThreatsPage />);
    await loaded();
    expect(stateChip()).toHaveTextContent('Open or in progress');
    fireEvent.click(screen.getByTestId('findings-filter-chip-state-remove'));
    await waitFor(() => expect(state()?.split(',')).toHaveLength(4));
    expect(clear()).toBeInTheDocument();
  });

  it('changed in its editor it is a filter of the person', async () => {
    render(<ThreatsPage />);
    await loaded();
    fireEvent.click(stateChip());
    fireEvent.click(within(screen.getByTestId('findings-filter-chip-state-editor')).getByRole('checkbox', { name: 'In progress' }));
    fireEvent.click(screen.getByTestId('findings-filter-chip-state-apply'));
    await waitFor(() => expect(state()).toBe('open'));
    expect(stateChip()).not.toHaveAccessibleDescription();
    expect(clear()).toBeInTheDocument();
  });

  it('added beside a stored word of the source it is a filter of the person: the list did not start with it', async () => {
    phone();
    withFilter({ status: ['allowed'] });
    render(<ThreatsPage />);
    await loaded();
    fireEvent.click(screen.getByTestId('findings-filter-quick-open'));
    await waitFor(() => expect(state()).toBe(START));
    expect(asked.at(-1)!.searchParams.get('status')).toBe('allowed');
    expect(button()).toHaveTextContent('Filters (2 active)');
    expect(stateChip()).not.toHaveAccessibleDescription();
  });

  it('twice in a link that the list cannot send, the bar offers to clear it', async () => {
    const open = filterOf({ state: ['open', 'in_progress'] }).conditions[0]!;
    window.history.replaceState(null, '', `${PATH}#findings.filters=${encodeURIComponent(encodeListFilter({ operator: 'AND', conditions: [open, open] })!)}`);
    render(<ThreatsPage />);
    expect(await screen.findByTestId('findings-state-unreadable')).toBeInTheDocument();
    expect(clear()).toBeInTheDocument();
  });

  it('the empty text speaks of a filter only when the person set one', async () => {
    server.empty = true;
    const { unmount } = render(<ThreatsPage />);
    expect(await screen.findByTestId('findings-empty')).toHaveTextContent(/^No open threats/);
    expect(screen.queryByTestId('findings-empty-clear')).toBeNull();
    unmount();
    withFilter({ state: ['contained'] });
    render(<ThreatsPage />);
    expect(await screen.findByTestId('findings-empty')).toHaveTextContent(/^No threats match/);
    fireEvent.click(screen.getByTestId('findings-empty-clear'));
    await waitFor(() => expect(state()).toBe(START));
    expect(await screen.findByTestId('findings-empty')).toHaveTextContent(/^No open threats/);
  });
});
