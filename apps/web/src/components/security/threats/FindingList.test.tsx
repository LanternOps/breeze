import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_FINDING_STATES, type FindingActionName, type FindingRow } from '@breeze/shared';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import type { ObjectAction } from '../../shared/list/types';
import { encodeListFilter } from '../../shared/list/listFilterCodec';
import { ALL_STATES, filterOf } from './findingFilters';
import { EXAMPLE_DEVICE, EXAMPLE_ORG, exampleAnswer, exampleRow } from './threatsTestKit';

// ─── The server ─────────────────────────────────────────────────────────

type Reply = { status: number; body: unknown };
const server = vi.hoisted(() => ({ reply: (_url: URL): unknown => null }));
const asked: URL[] = [];
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  // A plain function: vitest fails a test whose spy records an AbortError.
  fetchWithAuth: async (path: string) => {
    const url = new URL(path, 'http://x');
    if (url.pathname !== '/security/findings') return { ok: true, status: 200, json: async () => ({ data: [], pagination: { page: 1, limit: 50, total: 0 } }) };
    asked.push(url);
    const { status, body } = (await server.reply(url)) as Reply;
    return { ok: status < 400, status, json: async () => body };
  },
}));
vi.mock('@/lib/listPreferences', () => ({ saveListPreferences: vi.fn(async () => undefined) }));

// ─── The other parts, by their signatures: these tests hold whatever they become ───

const parts = vi.hoisted(() => ({
  actions: [] as unknown[],
  pending: new Map<string, string>(),
  changed: () => {},
  rowOf: (_key: string): unknown => undefined,
  drawerClose: () => {},
  incidentChanged: () => {},
  drawerFixed: null as unknown,
}));
vi.mock('./findingActions', () => ({
  useFindingActions: ({ rowOf, onChanged }: { rowOf(key: string): unknown; onChanged(): void }) => {
    Object.assign(parts, { rowOf, changed: onChanged });
    return { actions: parts.actions, dialog: <p>the action question</p>, pendingOf: (key: string) => parts.pending.get(key) ?? null };
  },
}));
vi.mock('./incidentAction', () => ({
  useIncidentAction: ({ onChanged }: { onChanged(): void }) => {
    parts.incidentChanged = onChanged;
    return { actions: [], dialog: <p>the incident question</p>, incidentOf: (row: FindingRow) => row.incident };
  },
}));
vi.mock('./FindingDrawer', () => ({
  FindingDrawer: ({ findingKey, orgId, deviceId, onClose, onChanged }: { findingKey: string | null; orgId?: string; deviceId?: string; onClose(): void; onChanged(): void }) => {
    parts.drawerFixed = { orgId, deviceId };
    return findingKey === null ? null : (
      <div data-testid="drawer">
        {findingKey}
        <button type="button" onClick={onClose}>Close drawer</button>
        <button type="button" onClick={onChanged}>Sent from drawer</button>
      </div>
    );
  },
}));

import { FindingList, type FindingListProps } from './FindingList';

// ─── Helpers ────────────────────────────────────────────────────────────

const OTHER_ORG = { id: '0a000000-0000-4000-8000-000000000002', name: 'Second Org' };
const BREEZE = exampleRow('breeze');
const S1 = exampleRow('s1');

const answers = (rows: FindingRow[], over?: Parameters<typeof exampleAnswer>[1]) => {
  server.reply = () => ({ status: 200, body: exampleAnswer(rows, over) });
};
const standOn = (org: { id: string } | null) =>
  useOrgStore.setState({ currentOrgId: org?.id ?? null, allOrgs: org === null, error: null, organizationsLoaded: true, organizations: [EXAMPLE_ORG, OTHER_ORG] } as never);
const signIn = (...permissions: string[]) => useAuthStore.setState({
  user: { id: 'u1', email: 'u@example.com', name: 'U', permissions: permissions.map((p) => ({ resource: p.split(':')[0], action: p.split(':')[1] })) },
} as never);
const show = (over: Partial<FindingListProps> = {}) => render(<FindingList listId="security-threats" testId="findings" {...over} />);
/** The table; the list draws every row a second time as a phone card. */
const table = () => within(screen.getByTestId('findings-table'));
const loaded = async (title = BREEZE.title) => { await waitFor(() => expect(table().getByText(title)).toBeInTheDocument()); };
const headers = () => table().getAllByRole('columnheader').map((th) => th.textContent).filter((text) => text !== '' && !/^actions$/i.test(text ?? ''));
const last = () => asked.at(-1)!.searchParams;
const chip = (id: string) => screen.getByTestId(`findings-filter-quick-${id}`);
const isOn = (id: string) => chip(id).getAttribute('aria-pressed') === 'true';
const listHash = (filter: Parameters<typeof filterOf>[0]) => `#findings.filters=${encodeURIComponent(encodeListFilter(filterOf(filter))!)}`;
const quarantine = (): ObjectAction<FindingRow, string> => ({
  id: 'quarantine', label: 'Quarantine', surfaces: ['row', 'bulk'], appliesTo: () => true, run: vi.fn(async () => undefined),
});

beforeEach(() => {
  asked.length = 0;
  parts.actions = [];
  parts.pending.clear();
  window.history.replaceState(null, '', '/security/threats');
  localStorage.clear();
  signIn('*:*');
  standOn(null);
  answers([BREEZE, S1]);
});
afterEach(cleanup);

// ─── What it shows ──────────────────────────────────────────────────────

describe('columns', () => {
  it('names the organization of a row with all organizations', async () => {
    show();
    await loaded();
    expect(headers()).toEqual(['Threat', 'Severity', 'State', 'Source', 'Device', 'Organization', 'Incident', 'Found']);
    expect(table().getAllByRole('link', { name: EXAMPLE_ORG.name })).toHaveLength(2);
  });

  it('leaves it out with one organization', async () => {
    standOn(EXAMPLE_ORG);
    show();
    await loaded();
    expect(headers()).toEqual(['Threat', 'Severity', 'State', 'Source', 'Device', 'Incident', 'Found']);
  });

  it('offers the rest to choose', async () => {
    show();
    await loaded();
    fireEvent.click(screen.getByTestId('findings-columns-trigger'));
    const hidden = within(screen.getByTestId('findings-columns-hidden'));
    for (const label of ['Category', 'Process', 'Site', 'Closed']) expect(hidden.getByText(label)).toBeInTheDocument();
    fireEvent.click(hidden.getByText('Closed'));
    expect(await table().findByRole('columnheader', { name: /Closed/ })).toBeInTheDocument();
  });

  it('sorts by severity and by when it was found, and by nothing else', async () => {
    show();
    await loaded();
    const sortable = table().getAllByRole('columnheader').filter((th) => within(th).queryByRole('button')).map((th) => th.textContent);
    expect(sortable).toEqual(['Severity', 'Found']);
    expect(Object.fromEntries(last())).toMatchObject({ sort: 'severity', dir: 'desc' });
  });

  it('says what a row is', async () => {
    show();
    await loaded();
    const row = within(table().getByText(BREEZE.title).closest('tr')!);
    expect(row.getByText(BREEZE.filePath!)).toBeInTheDocument();
    expect(row.getByText('High')).toBeInTheDocument();
    expect(row.getByText('Breeze')).toBeInTheDocument();
    expect(row.getByRole('link', { name: EXAMPLE_DEVICE.displayName })).toHaveAttribute('href', `/devices/${EXAMPLE_DEVICE.id}`);
    expect(row.getByText(formatDateTime(BREEZE.foundAt))).toBeInTheDocument();
  });

  it("gives the source's own word only where it differs", async () => {
    const plain = exampleRow('huntress');
    answers([BREEZE, plain]);
    show();
    await loaded();
    expect(table().getByTestId(`finding-state-${BREEZE.key}`)).toHaveTextContent(/^OpenDetected$/);
    expect(table().getByTestId(`finding-state-${plain.key}`)).toHaveTextContent(/^Open$/);
  });

  it('draws a row that has next to nothing', async () => {
    const bare = exampleRow('edr', { device: null, filePath: null, disconnected: true });
    answers([bare]);
    show();
    await loaded(bare.title);
    const row = within(table().getByText(bare.title).closest('tr')!);
    expect(row.getByText('Disconnected')).toBeInTheDocument();
    expect(row.getByText(/This threat is not linked to a device/)).toBeInTheDocument();
  });

  it('draws phone cards with the same facts', async () => {
    show();
    await loaded();
    const card = within(screen.getByTestId(`findings-cards-card-${S1.key}`));
    expect(card.getByText(S1.title)).toBeInTheDocument();
    expect(card.getByText('Critical')).toBeInTheDocument();
    expect(card.getByText('SentinelOne')).toBeInTheDocument();
  });
});

describe('the Incident column', () => {
  it('links to the incident', async () => {
    answers([exampleRow('breeze', { incident: { id: 'i-1' } })]);
    show();
    await loaded();
    expect(table().getByRole('link', { name: 'View incident' })).toHaveAttribute('href', '/incidents/i-1');
  });

  it('without alerts:read it says that there is one, without a link', async () => {
    signIn('devices:read');
    answers([exampleRow('breeze', { hasIncident: true, incident: null })]);
    show();
    await loaded();
    expect(table().getByText('Has an incident')).toBeInTheDocument();
    expect(table().queryByRole('link', { name: 'View incident' })).toBeNull();
  });
});

describe('the five states', () => {
  it('loading', async () => {
    server.reply = () => new Promise(() => {});
    show();
    expect(await screen.findByTestId('findings-state-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('findings-empty')).toBeNull();
  });

  it('empty: it names what was looked at', async () => {
    answers([]);
    show();
    expect(await screen.findByTestId('findings-empty')).toHaveTextContent(/^No open threatsSources: Breeze scans\./);
  });

  it('nothing matches: it speaks of the filter, and clears it', async () => {
    answers([]);
    window.location.hash = listHash({ severity: ['critical'] });
    show();
    expect(await screen.findByText('No threats match')).toBeInTheDocument();
    answers([BREEZE]);
    fireEvent.click(screen.getByTestId('findings-empty-clear'));
    await loaded();
    expect(last().has('severity')).toBe(false);
  });

  it('failed: Retry reads again', async () => {
    server.reply = () => ({ status: 500, body: null });
    show();
    const retry = await screen.findByTestId('findings-state-retry');
    expect(screen.queryByTestId('findings-empty')).toBeNull();
    answers([BREEZE]);
    fireEvent.click(retry);
    await loaded();
  });

  it('no access: only that, and no Retry', async () => {
    server.reply = () => ({ status: 403, body: { error: 'Forbidden' } });
    show();
    expect(await screen.findByTestId('findings-state-forbidden')).toBeInTheDocument();
    expect(screen.queryByTestId('findings-state-retry')).toBeNull();
    expect(screen.queryByTestId('findings-filter')).toBeNull();
  });
});

it('a server without the route: its text and Retry, no empty text', async () => {
  server.reply = () => ({ status: 404, body: { error: 'Not Found' } });
  show();
  expect(await screen.findByText('This server does not have the combined threat list yet. Try again after the update.')).toBeInTheDocument();
  expect(screen.getByTestId('findings-state-retry')).toBeInTheDocument();
  expect(screen.queryByText(/No open threats/)).toBeNull();
});

// ─── The filter ─────────────────────────────────────────────────────────

describe('the first visit', () => {
  it('Open is on, and nothing is written into the filter', async () => {
    show();
    await loaded();
    expect(isOn('open')).toBe(true);
    expect(last().get('state')).toBe(DEFAULT_FINDING_STATES.join(','));
    expect(window.location.hash).not.toContain('findings.filters');
  });

  it('the quick filters have their counts', async () => {
    answers([BREEZE, S1, exampleRow('huntress', { state: 'in_progress' }), exampleRow('edr', { state: 'contained', incident: { id: 'i-1' } })]);
    show();
    await loaded();
    expect(['open', 'contained', 'critical', 'no-incident'].map((id) => chip(id).textContent)).toEqual(['Open (3)', 'Contained (1)', 'Critical (1)', 'No incident (3)']);
  });

  it('another filter beside it leaves Open on, and is the only one written', async () => {
    show();
    await loaded();
    fireEvent.click(chip('critical'));
    await waitFor(() => expect(last().get('severity')).toBe('critical'));
    expect(last().get('state')).toBe(DEFAULT_FINDING_STATES.join(','));
    expect(isOn('open')).toBe(true);
    expect(window.location.hash).toContain(listHash({ severity: ['critical'] }).slice(1));
  });
});

describe('states', () => {
  it('Show all states asks for all four, and goes', async () => {
    show();
    await loaded();
    fireEvent.click(screen.getByTestId('findings-show-all-states'));
    await waitFor(() => expect(last().get('state')).toBe(ALL_STATES.join(',')));
    expect(isOn('open')).toBe(false);
    expect(isOn('contained')).toBe(false);
    expect(screen.queryByTestId('findings-show-all-states')).toBeNull();
    expect(screen.getByTestId('findings-filter-chip-state')).toHaveTextContent('All states');
  });

  it('Contained takes the place of Open, and Open that of Contained', async () => {
    show();
    await loaded();
    fireEvent.click(chip('contained'));
    await waitFor(() => expect(last().get('state')).toBe('contained'));
    expect([isOn('open'), isOn('contained')]).toEqual([false, true]);
    fireEvent.click(chip('open'));
    await waitFor(() => expect(last().get('state')).toBe(DEFAULT_FINDING_STATES.join(',')));
    expect([isOn('open'), isOn('contained')]).toEqual([true, false]);
    expect(window.location.hash).not.toContain('findings.filters');
  });

  it('turning Open off shows every state', async () => {
    show();
    await loaded();
    fireEvent.click(chip('open'));
    await waitFor(() => expect(last().get('state')).toBe(ALL_STATES.join(',')));
  });

  it('turning Open off does so too when a link wrote it into the filter', async () => {
    window.location.hash = listHash({ state: [...DEFAULT_FINDING_STATES] });
    show();
    await loaded();
    fireEvent.click(chip('open'));
    await waitFor(() => expect(last().get('state')).toBe(ALL_STATES.join(',')));
  });

  it('the focus stays in the list when the button that was pressed goes', async () => {
    show();
    await loaded();
    const button = screen.getByTestId('findings-show-all-states');
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(button).not.toBeInTheDocument());
    expect(document.activeElement).toBe(screen.getByRole('group', { name: 'Threats' }));
  });

  it('a stored word of the source stands alone: Open is not on beside it', async () => {
    window.location.hash = listHash({ status: ['allowed'] });
    show();
    await loaded();
    expect(isOn('open')).toBe(false);
    expect(last().get('status')).toBe('allowed');
    expect(last().has('state')).toBe(false);
  });
});

it('a filter that the list cannot send holds it, and nothing is asked', async () => {
  window.location.hash = `#findings.filters=${encodeURIComponent(encodeListFilter({ operator: 'AND', conditions: [{ field: 'nope', operator: 'equals', value: 'x' }] })!)}`;
  show();
  expect(await screen.findByTestId('findings-state-unreadable')).toBeInTheDocument();
  expect(asked).toHaveLength(0);
  expect(isOn('open')).toBe(false);
});

it('a filter of ids reads by name', async () => {
  window.location.hash = `#findings.filters=${encodeURIComponent(encodeListFilter({ operator: 'AND', conditions: [
    { field: 'orgId', operator: 'equals', value: EXAMPLE_ORG.id }, { field: 'deviceId', operator: 'equals', value: EXAMPLE_DEVICE.id },
  ] })!)}`;
  show();
  await loaded();
  expect(screen.getByTestId('findings-filter-chip-orgId')).toHaveTextContent('Organization is Example Org');
  expect(screen.getByTestId('findings-filter-chip-deviceId')).toHaveTextContent('Device is Front desk');
});

describe('the sources', () => {
  const s1Gone = { source: 'sentinelone', connected: false, lastSyncAt: null, stale: null, partial: null, hiddenDisconnected: 12 };

  it('Show them adds the disconnected ones to the filter as it is', async () => {
    answers([BREEZE], { sources: [s1Gone] });
    window.location.hash = listHash({ severity: ['high'] });
    show();
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: 'Show them.' }));
    await waitFor(() => expect(last().get('disconnected')).toBe('true'));
    expect(last().get('severity')).toBe('high');
    expect(last().get('state')).toBe(DEFAULT_FINDING_STATES.join(','));
  });

  it('go with the list when it may not be read any more', async () => {
    answers([BREEZE], { sources: [s1Gone] });
    show();
    await loaded();
    server.reply = () => ({ status: 403, body: null });
    fireEvent.click(chip('critical'));
    await screen.findByTestId('findings-state-forbidden');
    await waitFor(() => expect(screen.queryByTestId('findings-notes')).toBeNull());
  });
});

// ─── Actions ────────────────────────────────────────────────────────────

describe('actions', () => {
  it('one under way is shown until the state changes', async () => {
    show();
    await loaded();
    parts.pending.set(BREEZE.key, 'quarantine' satisfies FindingActionName);
    act(() => parts.changed());
    await waitFor(() => expect(table().getByTestId(`finding-state-${BREEZE.key}`)).toHaveTextContent(/^OpenQuarantine sent$/));
    const contained = exampleRow('breeze', { state: 'contained' });
    answers([contained, S1]);
    parts.pending.clear();
    act(() => parts.changed());
    await waitFor(() => expect(table().getByTestId(`finding-state-${BREEZE.key}`)).toHaveTextContent(/^ContainedQuarantined$/));
  });

  const failure = { action: 'quarantine', at: '2026-12-02T10:00:00.000Z' } as const;
  it('a last try that failed is said, with its action and time', async () => {
    answers([{ ...BREEZE, lastActionFailure: failure }, { ...S1, lastActionFailure: null }]);
    show();
    await loaded();
    expect(table().getByTestId(`finding-state-${BREEZE.key}`)).toHaveTextContent(`Last try failed: Quarantine, ${formatDateTime(failure.at)}`);
    expect(table().getByTestId(`finding-state-${S1.key}`)).not.toHaveTextContent('failed');
  });

  it('an action that is under way takes the place of the try before it', async () => {
    answers([{ ...BREEZE, lastActionFailure: failure }]);
    parts.pending.set(BREEZE.key, 'quarantine');
    show();
    await loaded();
    expect(table().getByTestId(`finding-state-${BREEZE.key}`)).toHaveTextContent(/^OpenQuarantine sent$/);
  });

  it('draws both questions, once', async () => {
    show();
    await loaded();
    expect(screen.getAllByText('the action question')).toHaveLength(1);
    expect(screen.getAllByText('the incident question')).toHaveLength(1);
  });

  it('has no boxes without an action for several', async () => {
    show();
    await loaded();
    expect(table().queryAllByRole('checkbox')).toHaveLength(0);
  });

  it('has none for a person who may not run it', async () => {
    signIn('devices:read');
    parts.actions = [{ ...quarantine(), permission: 'devices:execute' }];
    show();
    await loaded();
    expect(table().queryAllByRole('checkbox')).toHaveLength(0);
  });

  it('ticks stay over pages, and no "select all matching"', async () => {
    const action = quarantine();
    parts.actions = [action];
    server.reply = (url) => ({
      status: 200,
      body: exampleAnswer([url.searchParams.get('page') === '2' ? S1 : BREEZE], { pagination: { page: Number(url.searchParams.get('page')), limit: 50, total: 51 } }),
    });
    show();
    await loaded();
    // The whole page: the moment another list offers all that match.
    fireEvent.click(table().getAllByRole('checkbox')[0]!);
    expect(screen.queryByTestId('findings-select-all-matching')).toBeNull();
    fireEvent.click(screen.getByTestId('findings-pager-next'));
    await loaded(S1.title);
    fireEvent.click(table().getByRole('checkbox', { name: new RegExp(S1.title) }));
    fireEvent.click(screen.getByTestId('findings-bulk-action-quarantine'));
    await waitFor(() => expect(action.run).toHaveBeenCalledTimes(1));
    expect(action.run).toHaveBeenCalledWith(expect.objectContaining({ mode: 'ids', ids: [BREEZE.key, S1.key] }));
    // The page of the first one is gone; what was read of it is not.
    expect(parts.rowOf(BREEZE.key)).toEqual(BREEZE);
  });
});

// ─── The address ────────────────────────────────────────────────────────

describe('the address', () => {
  it('reload with page, sort, filter and drawer in the address', async () => {
    server.reply = () => ({ status: 200, body: exampleAnswer([BREEZE], { pagination: { page: 2, limit: 25, total: 26 } }) });
    window.location.hash = `${listHash({ severity: ['high'] })}&findings.sort=detectedAt.asc&findings.page=2&findings.size=25&open=${encodeURIComponent(S1.key)}`;
    show();
    await loaded();
    expect(asked).toHaveLength(1);
    expect(Object.fromEntries(last())).toMatchObject({ severity: 'high', sort: 'detectedAt', dir: 'asc', page: '2', limit: '25' });
    // Also one that is not on the page.
    expect(screen.getByTestId('drawer')).toHaveTextContent(S1.key);
    expect(window.location.hash).toContain('findings.page=2');
  });

  it('Back closes the drawer, and the list stays as it was', async () => {
    show();
    await loaded();
    const before = window.location.hash;
    const entries = window.history.length;
    fireEvent.click(table().getByTestId(`finding-open-${BREEZE.key}`));
    expect(window.history.length).toBe(entries + 1);
    expect(screen.getByTestId('drawer')).toHaveTextContent(BREEZE.key);
    expect(window.location.hash).toContain(`open=${encodeURIComponent(BREEZE.key)}`);
    act(() => window.history.back());
    await waitFor(() => expect(screen.queryByTestId('drawer')).toBeNull());
    expect(window.location.hash).toBe(before);
    expect(asked).toHaveLength(1);
  });

  it('closing it takes it out of the address and leaves the rest', async () => {
    window.location.hash = `${listHash({ severity: ['high'] })}&open=${encodeURIComponent(BREEZE.key)}`;
    show();
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: 'Close drawer' }));
    expect(screen.queryByTestId('drawer')).toBeNull();
    expect(window.location.hash).not.toContain('open=');
    expect(window.location.hash).toContain('findings.filters=');
  });

  it('something sent from the drawer reads the list again', async () => {
    window.location.hash = `#open=${encodeURIComponent(BREEZE.key)}`;
    show();
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: 'Sent from drawer' }));
    await waitFor(() => expect(asked).toHaveLength(2));
  });

  it('a key that is none opens nothing', async () => {
    window.location.hash = '#open=nothing';
    show();
    await loaded();
    expect(screen.queryByTestId('drawer')).toBeNull();
  });
});

// ─── Whose threats ──────────────────────────────────────────────────────

describe('the organization switcher', () => {
  it('the request waits until it has settled', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: false, error: null, organizationsLoaded: false, organizations: [] } as never);
    show();
    await act(async () => { await new Promise((done) => setTimeout(done, 20)); });
    expect(asked).toHaveLength(0);
    act(() => standOn(EXAMPLE_ORG));
    await loaded();
    expect(asked).toHaveLength(1);
    expect(last().get('orgId')).toBe(EXAMPLE_ORG.id);
  });

  it('changes the request, drops the organization of the filter and closes the drawer', async () => {
    window.location.hash = `#findings.filters=${encodeURIComponent(encodeListFilter({ operator: 'AND', conditions: [
      { field: 'orgId', operator: 'equals', value: EXAMPLE_ORG.id }, { field: 'severity', operator: 'equals', value: 'high' },
    ] })!)}&open=${encodeURIComponent(BREEZE.key)}`;
    show();
    await loaded();
    expect(last().get('orgId')).toBe(EXAMPLE_ORG.id);
    const before = asked.length;
    const other = exampleRow('huntress', { orgId: OTHER_ORG.id, orgName: OTHER_ORG.name });
    answers([other]);
    act(() => standOn(OTHER_ORG));
    await loaded(other.title);
    // Never the old organization again.
    expect(asked.slice(before).map((url) => url.searchParams.get('orgId'))).toEqual([OTHER_ORG.id]);
    expect(last().get('severity')).toBe('high');
    expect(screen.queryByTestId('findings-filter-chip-orgId')).toBeNull();
    expect(screen.queryByTestId('drawer')).toBeNull();
  });

  it('the notes and counts of the organization before are not shown', async () => {
    answers([BREEZE], { sources: [{ source: 'sentinelone', connected: false, lastSyncAt: null, stale: null, partial: null, hiddenDisconnected: 12 }] });
    show();
    await loaded();
    expect(screen.getByTestId('findings-notes')).toBeInTheDocument();
    server.reply = () => new Promise(() => {});
    act(() => standOn(OTHER_ORG));
    expect(screen.queryByTestId('findings-notes')).toBeNull();
    expect(chip('open')).toHaveTextContent(/^Open$/);
  });
});

describe('fixed to a device', () => {
  const fixed = { deviceId: EXAMPLE_DEVICE.id, orgId: EXAMPLE_ORG.id, presetChip: { label: 'Front desk' } };

  it('asks for it, whatever the header stands on', async () => {
    standOn(OTHER_ORG);
    show(fixed);
    await loaded();
    expect(Object.fromEntries(last())).toMatchObject({ orgId: EXAMPLE_ORG.id, deviceId: EXAMPLE_DEVICE.id });
    expect(screen.getByTestId('findings-filter-preset')).toHaveTextContent('Front desk');
  });

  it('does not wait for the header', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: false, organizationsLoaded: false, organizations: [] } as never);
    show(fixed);
    await loaded();
  });

  it('is empty, not without a match, when the device has none', async () => {
    answers([]);
    show(fixed);
    expect(await screen.findByText('No open threats')).toBeInTheDocument();
  });
});

describe('the columns on the record of a device', () => {
  const ofDevice = { deviceId: EXAMPLE_DEVICE.id, orgId: EXAMPLE_ORG.id, listId: 'device-threats' };
  const SHORT = ['Threat', 'Severity', 'State', 'Source', 'Incident', 'Found'];

  it.each([{ name: 'all organizations', org: null }, { name: 'one', org: EXAMPLE_ORG }])('the device and its organization are not named in every row, with $name in the header', async ({ org }) => {
    standOn(org);
    show(ofDevice);
    await loaded();
    expect(headers()).toEqual(SHORT);
  });

  it('a person can add them', async () => {
    show(ofDevice);
    await loaded();
    fireEvent.click(screen.getByTestId('findings-columns-trigger'));
    for (const name of ['Device', 'Organization']) fireEvent.click(within(screen.getByTestId('findings-columns-hidden')).getByText(name));
    await waitFor(() => expect(headers()).toEqual(expect.arrayContaining([...SHORT, 'Device', 'Organization'])));
  });

  it('what a person stored stays', async () => {
    useAuthStore.setState({
      user: { id: 'u1', permissions: [{ resource: '*', action: '*' }], preferences: { lists: { 'device-threats': { v: 1, pageSize: 50, columns: [
        { id: 'threat', visible: true }, { id: 'device', visible: true }, { id: 'organization', visible: true }, { id: 'severity', visible: false },
      ] } } } } as never,
      preferencesUnread: false,
    } as never);
    show(ofDevice);
    await loaded();
    expect(headers().slice(0, 3)).toEqual(['Threat', 'Device', 'Organization']);
    expect(headers()).not.toContain('Severity');
  });
});

describe('the page around the list', () => {
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  const again = (view: ReturnType<typeof show>, refreshToken: number, over: Partial<FindingListProps> = {}) =>
    view.rerender(<FindingList listId="security-threats" testId="findings" refreshToken={refreshToken} {...over} />);
  const deferred = () => {
    let answer = (_rows: FindingRow[]) => {};
    server.reply = () => new Promise((resolve) => { answer = (rows) => resolve({ status: 200, body: exampleAnswer(rows) }); });
    return (rows: FindingRow[]) => act(async () => { answer(rows); await new Promise((resolve) => setTimeout(resolve, 30)); });
  };

  it('gives the drawer what the list is fixed to, and nothing where it is fixed to nothing', async () => {
    const view = show({ deviceId: EXAMPLE_DEVICE.id, orgId: EXAMPLE_ORG.id });
    await loaded();
    expect(parts.drawerFixed).toEqual({ deviceId: EXAMPLE_DEVICE.id, orgId: EXAMPLE_ORG.id });
    view.unmount();
    standOn(EXAMPLE_ORG);
    show();
    await loaded();
    expect(parts.drawerFixed).toEqual({ deviceId: undefined, orgId: undefined });
  });

  it('a new refreshToken reads the rows in place: the ticks and the page stay', async () => {
    parts.actions = [quarantine()];
    window.location.hash = '#findings.page=2';
    answers([BREEZE, S1], { pagination: { page: 2, limit: 50, total: 52 } });
    const view = show({ refreshToken: 0 });
    await loaded();
    fireEvent.click(table().getByRole('checkbox', { name: `Select ${BREEZE.title}` }));
    const answerNew = deferred();
    again(view, 1);
    await settle();
    expect(asked).toHaveLength(2);
    expect(last().get('page')).toBe('2');
    expect(table().getByText(BREEZE.title)).toBeInTheDocument();
    await answerNew([{ ...BREEZE, title: 'Read again' }, S1]);
    expect(table().getByText('Read again')).toBeInTheDocument();
    expect(table().getByRole('checkbox', { name: 'Select Read again' })).toBeChecked();
  });

  it('a list that could not be read is read by it too', async () => {
    server.reply = () => ({ status: 500, body: null });
    const view = show({ refreshToken: 0 });
    await screen.findByTestId('findings-state-retry');
    answers([BREEZE]);
    again(view, 1);
    await loaded();
    expect(asked).toHaveLength(2);
  });

  it.each(['a refresh', 'an action that was answered'])('%s while the rows are on their way: the older answer is not the last word', async (what) => {
    const answerOld = deferred();
    const view = show({ refreshToken: 0 });
    await settle();
    if (what === 'a refresh') again(view, 1);
    else act(() => parts.changed());
    await settle();
    server.reply = () => ({ status: 200, body: exampleAnswer([{ ...BREEZE, title: 'After it' }]) });
    await answerOld([BREEZE]);
    await loaded('After it');
    await settle();
    expect(asked).toHaveLength(2);
  });

  it('a read that fails again is not asked for without end', async () => {
    server.reply = () => ({ status: 500, body: null });
    const view = show({ refreshToken: 0 });
    await screen.findByTestId('findings-state-retry');
    again(view, 1);
    await settle();
    await settle();
    expect(asked).toHaveLength(2);
  });

  it('onChanged: once for an action of a row, for an incident and for something sent from the drawer', async () => {
    const onChanged = vi.fn();
    window.location.hash = `#open=${BREEZE.key}`;
    show({ onChanged });
    await loaded();
    expect(onChanged).not.toHaveBeenCalled();
    act(() => parts.changed());
    expect(onChanged).toHaveBeenCalledTimes(1);
    act(() => parts.incidentChanged());
    expect(onChanged).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'Sent from drawer' }));
    expect(onChanged).toHaveBeenCalledTimes(3);
  });
});
