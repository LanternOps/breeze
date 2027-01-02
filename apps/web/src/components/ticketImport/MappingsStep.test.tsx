import '@/lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const { fetchMock, toastMock, userState, orgState } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  toastMock: vi.fn(),
  userState: { id: 'user-me' as string },
  orgState: {
    organizations: [
      { id: '11111111-1111-4111-8111-111111111111', name: 'Acme', status: 'active' },
      { id: '22222222-2222-4222-8222-222222222222', name: 'Initech', status: 'active' },
      { id: 'pool', name: 'Unassigned', status: 'active', type: 'unassigned_pool' },
    ],
    fetchOrganizations: vi.fn(async () => undefined),
  },
}));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: fetchMock,
  useAuthStore: (selector: (s: { user: { id: string } }) => unknown) => selector({ user: { id: userState.id } }),
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: typeof orgState) => unknown) => selector(orgState),
}));
vi.mock('../shared/Toast', () => ({ showToast: toastMock }));

import MappingsStep, { defaultPriority } from './MappingsStep';
import PreflightStep from './PreflightStep';
import { ORG_A, ORG_B, SOURCE_ID, json, preflight, sourceDetail } from './testFixtures';

const CATEGORY = '66666666-6666-4666-8666-666666666666';

function route(put: () => Response = () => json(200, { data: {} })) {
  fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
    if (url === '/ticket-categories') return json(200, { data: [{ id: CATEGORY, name: 'Hardware' }, { id: 'x', name: 'Old', isActive: false }] });
    if (url === `/ticket-imports/sources/${SOURCE_ID}/mappings` && init?.method === 'PUT') return put();
    if (url === `/ticket-imports/sources/${SOURCE_ID}/preflight` && init?.method === 'POST') return json(200, { data: preflight() });
    return json(404, { error: 'unrouted' });
  });
}
/** Save waits for the ticket categories. */
const saveReady = () => waitFor(() => expect(screen.getByTestId('ticket-import-mappings-save')).toBeEnabled());
const putBody = () => {
  const call = fetchMock.mock.calls.find(([, init]) => (init as { method?: string })?.method === 'PUT');
  return call ? JSON.parse((call[1] as { body: string }).body) : null;
};

/** The closed field of a source organization, and choosing from its list. */
const mapped = (key: string) => screen.getByTestId(`ticket-import-mappings-org-${key}-trigger`);
const choose = (key: string, orgId: string) => {
  fireEvent.click(mapped(key));
  fireEvent.click(screen.getByTestId(`ticket-import-mappings-org-${key}-option-${orgId}`));
};

beforeEach(() => {
  vi.clearAllMocks();
  userState.id = 'user-me';
});

describe('defaultPriority (#8313 W6)', () => {
  it('follows the module default: the seeded names, anything else normal', () => {
    expect(defaultPriority('1 low')).toBe('low');
    expect(defaultPriority('2 normal')).toBe('normal');
    expect(defaultPriority('3 high')).toBe('high');
    expect(defaultPriority('VIP')).toBe('normal');
  });
});

describe('MappingsStep (#8313 W6)', () => {
  it('suggests orgs by exact name, then saves the maps, the fallback and the options with contacts off by default', async () => {
    route();
    const onSaved = vi.fn();
    const onContinue = vi.fn();
    render(<MappingsStep source={sourceDetail()} preflight={preflight()} onPreflight={vi.fn()} onSaved={onSaved} onContinue={onContinue} />);
    // Acme matches by name; Globex has no Breeze org and stays skipped.
    expect(mapped('1')).toHaveTextContent('Acme');
    expect(mapped('2')).toHaveTextContent('Skip');
    // The unassigned pool is never offered.
    expect([...screen.getByTestId('ticket-import-mappings-fallback').querySelectorAll('option')].map((o) => o.textContent)).toEqual(['No fallback', 'Acme', 'Initech']);
    expect(screen.getByTestId('ticket-import-mappings-create-contacts')).not.toBeChecked();
    expect(screen.queryByTestId('ticket-import-mappings-updated-since')).toBeNull();

    fireEvent.change(screen.getByTestId('ticket-import-mappings-fallback'), { target: { value: ORG_B } });
    await waitFor(() => expect(screen.getByTestId('ticket-import-mappings-group-10').querySelectorAll('option')).toHaveLength(2));
    fireEvent.change(screen.getByTestId('ticket-import-mappings-group-10'), { target: { value: CATEGORY } });
    fireEvent.change(screen.getByTestId('ticket-import-mappings-priority-4'), { target: { value: 'urgent' } });
    fireEvent.change(screen.getByTestId('ticket-import-mappings-state-9'), { target: { value: 'pending' } });
    fireEvent.click(screen.getByTestId('ticket-import-mappings-save'));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(onContinue).toHaveBeenCalled();

    expect(putBody()).toEqual({
      orgs: [
        { sourceOrgKey: '1', sourceOrgName: 'Acme', orgId: ORG_A },
        { sourceOrgKey: null, sourceOrgName: null, orgId: ORG_B },
      ],
      categories: [{ sourceGroupKey: '10', sourceGroupName: 'Support', categoryId: CATEGORY }],
      options: {
        priorityMap: { 1: 'low', 2: 'normal', 3: 'high', 4: 'urgent' },
        stateMap: { 9: { status: 'pending', name: 'waiting (open)' } },
        systemArticles: 'skip',
        timeAccountingNote: true,
        timeUnitLabel: 'minutes',
        createRequesterContacts: false,
      },
    });
  });

  it('sends "Create missing requester contacts" with its "updated since" date only when on', async () => {
    route();
    render(<MappingsStep source={sourceDetail()} preflight={preflight()} onPreflight={vi.fn()} onSaved={vi.fn()} onContinue={vi.fn()} />);
    fireEvent.click(screen.getByTestId('ticket-import-mappings-create-contacts'));
    fireEvent.change(screen.getByTestId('ticket-import-mappings-updated-since'), { target: { value: '2025-01-01' } });
    await saveReady();
    fireEvent.click(screen.getByTestId('ticket-import-mappings-save'));
    await waitFor(() => expect(putBody()).not.toBeNull());
    expect(putBody().options).toMatchObject({ createRequesterContacts: true, createRequesterContactsUpdatedSince: '2025-01-01' });

    fetchMock.mockClear();
    fireEvent.click(screen.getByTestId('ticket-import-mappings-create-contacts'));
    fireEvent.click(screen.getByTestId('ticket-import-mappings-save'));
    await waitFor(() => expect(putBody()).not.toBeNull());
    expect(putBody().options.createRequesterContacts).toBe(false);
    expect(putBody().options).not.toHaveProperty('createRequesterContactsUpdatedSince');
  });

  it('keeps saved mappings and options instead of suggesting', () => {
    route();
    render(<MappingsStep
      source={sourceDetail({
        options: { createRequesterContacts: true, createRequesterContactsUpdatedSince: '2024-06-01', priorityMap: { 4: 'high' }, systemArticles: 'internal_note' },
        mappings: { orgs: [{ sourceOrgKey: '2', sourceOrgName: 'Globex', orgId: ORG_B }], categories: [] },
      })}
      preflight={preflight()} onPreflight={vi.fn()} onSaved={vi.fn()} onContinue={vi.fn()} />);
    expect(mapped('1')).toHaveTextContent('Skip');
    expect(mapped('2')).toHaveTextContent('Initech');
    expect(screen.getByTestId('ticket-import-mappings-priority-4')).toHaveValue('high');
    expect(screen.getByTestId('ticket-import-mappings-create-contacts')).toBeChecked();
    expect(screen.getByTestId('ticket-import-mappings-updated-since')).toHaveValue('2024-06-01');
    expect(screen.getByTestId('ticket-import-mappings-system-articles')).toHaveValue('internal_note');
  });

  it('is read-only for a non-owner and while a run is active', () => {
    route();
    userState.id = 'someone-else';
    const { unmount } = render(<MappingsStep source={sourceDetail()} preflight={preflight()} onPreflight={vi.fn()} onSaved={vi.fn()} onContinue={vi.fn()} />);
    expect(screen.getByTestId('ticket-import-mappings-not-owner')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-import-mappings-save')).toBeDisabled();
    unmount();
    userState.id = 'user-me';
    render(<MappingsStep source={sourceDetail({ activeRunId: 'run-1' })} preflight={preflight()} onPreflight={vi.fn()} onSaved={vi.fn()} onContinue={vi.fn()} />);
    expect(screen.getByTestId('ticket-import-mappings-locked')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-import-mappings-save')).toBeDisabled();
  });

  it('a failed load of the catalog can be repeated', async () => {
    route();
    const base = fetchMock.getMockImplementation()!;
    let down = true;
    fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => (down && url.endsWith('/preflight') ? json(502, { error: 'down' }) : base(url, init)));
    const onPreflight = vi.fn();
    render(<MappingsStep source={sourceDetail()} preflight={null} onPreflight={onPreflight} onSaved={vi.fn()} onContinue={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('ticket-import-mappings-load')).toBeEnabled());
    expect(onPreflight).not.toHaveBeenCalled();
    down = false;
    fireEvent.click(screen.getByTestId('ticket-import-mappings-load'));
    await waitFor(() => expect(onPreflight).toHaveBeenCalledTimes(1));
  });

  it('with a revoked token, says why the mappings cannot be loaded', async () => {
    route();
    render(<MappingsStep source={sourceDetail({ hasCredentials: false })} preflight={null} onPreflight={vi.fn()} onSaved={vi.fn()} onContinue={vi.fn()} />);
    expect(screen.getByTestId('ticket-import-mappings-load')).toBeDisabled();
    expect(screen.getByText('The token is revoked. Reconnect the source in the Connect step first.')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/preflight'))).toBe(false);
  });

  it('without a catalog (after a reload), loads it by itself, once', async () => {
    route();
    const onPreflight = vi.fn();
    const view = <MappingsStep source={sourceDetail()} preflight={null} onPreflight={onPreflight} onSaved={vi.fn()} onContinue={vi.fn()} />;
    const { rerender } = render(view);
    rerender(view);
    await waitFor(() => expect(onPreflight).toHaveBeenCalledWith(expect.objectContaining({ objectStorage: { configured: true } })));
    expect(onPreflight).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/preflight'))).toHaveLength(1);
  });

  it('after a failure reads the catalog only on a click, also when the step is opened again', async () => {
    route();
    fetchMock.mockImplementation(async (url: string) => (url.endsWith('/preflight') ? json(502, { error: 'down' }) : json(200, { data: [] })));
    const asked = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/preflight')).length;
    const view = () => render(<MappingsStep source={sourceDetail({ id: 'source-that-is-down' })} preflight={null} onPreflight={vi.fn()} onSaved={vi.fn()} onContinue={vi.fn()} />);
    const first = view();
    await waitFor(() => expect(toastMock).toHaveBeenCalledTimes(1));
    first.unmount();
    view();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(asked()).toBe(1);
    expect(toastMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('ticket-import-mappings-load')).toBeEnabled();
    fireEvent.click(screen.getByTestId('ticket-import-mappings-load'));
    await waitFor(() => expect(asked()).toBe(2));
  });

  it('takes the answer of a preflight that already runs in the Preflight step', async () => {
    let answer = (_: Response) => {};
    fetchMock.mockImplementation((url: string) => (url.endsWith('/preflight') ? new Promise<Response>((resolve) => { answer = resolve; }) : Promise.resolve(json(200, { data: [] }))));
    const source = sourceDetail({ id: 'source-that-is-slow' });
    const other = render(<PreflightStep source={source} preflight={null} onPreflight={vi.fn()} onContinue={vi.fn()} />);
    fireEvent.click(screen.getByTestId('ticket-import-preflight-run'));
    other.unmount();
    const onPreflight = vi.fn();
    render(<MappingsStep source={source} preflight={null} onPreflight={onPreflight} onSaved={vi.fn()} onContinue={vi.fn()} />);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/preflight'))).toHaveLength(1);
    answer(json(200, { data: preflight() }));
    await waitFor(() => expect(onPreflight).toHaveBeenCalledTimes(1));
  });

  it('a save refused while a run started meanwhile says why', async () => {
    route(() => json(409, { error: 'locked', code: 'TICKET_IMPORT_MAPPING_LOCKED' }));
    const onSaved = vi.fn();
    render(<MappingsStep source={sourceDetail()} preflight={preflight()} onPreflight={vi.fn()} onSaved={onSaved} onContinue={vi.fn()} />);
    await saveReady();
    fireEvent.click(screen.getByTestId('ticket-import-mappings-save'));
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error', message: 'The mappings are locked while a run is in progress.',
    })));
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('keeps a saved map of an org the source no longer lists, unless removed', async () => {
    route();
    const gone = { sourceOrgKey: '99', sourceOrgName: 'Old Customer', orgId: ORG_A };
    const { unmount } = render(<MappingsStep source={sourceDetail({ mappings: { orgs: [gone], categories: [] } })}
      preflight={preflight()} onPreflight={vi.fn()} onSaved={vi.fn()} onContinue={vi.fn()} />);
    expect(screen.getByTestId('ticket-import-mappings-gone-orgs')).toHaveTextContent('Old Customer (no longer in the source)');
    expect(mapped('99')).toHaveTextContent('Acme');
    await saveReady();
    fireEvent.click(screen.getByTestId('ticket-import-mappings-save'));
    await waitFor(() => expect(putBody()).not.toBeNull());
    expect(putBody().orgs).toContainEqual(gone);
    unmount();

    fetchMock.mockClear();
    render(<MappingsStep source={sourceDetail({ mappings: { orgs: [gone], categories: [] } })}
      preflight={preflight()} onPreflight={vi.fn()} onSaved={vi.fn()} onContinue={vi.fn()} />);
    choose('99', '');
    await saveReady();
    fireEvent.click(screen.getByTestId('ticket-import-mappings-save'));
    await waitFor(() => expect(putBody()).not.toBeNull());
    expect(putBody().orgs.some((o: { sourceOrgKey: string | null }) => o.sourceOrgKey === '99')).toBe(false);
  });

  describe('when the ticket categories cannot be read', () => {
    const saved = sourceDetail({ mappings: { orgs: [], categories: [{ sourceGroupKey: '10', sourceGroupName: 'Support', categoryId: CATEGORY }] } });
    const failWith = (answer: () => Response | null) => {
      route();
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
        if (url !== '/ticket-categories') return base(url, init);
        return answer() ?? base(url, init);
      });
    };

    it.each([
      ['a 500', () => json(500, { error: 'boom' })],
      ['no answer', () => { throw new TypeError('Failed to fetch'); }],
    ])('says so instead of offering only "No category", holds Save, and goes on after Retry (%s)', async (_name, fail) => {
      let down = true;
      failWith(() => (down ? fail() : null));
      render(<MappingsStep source={saved} preflight={preflight()} onPreflight={vi.fn()} onSaved={vi.fn()} onContinue={vi.fn()} />);
      expect(await screen.findByText(/Could not load the ticket categories/)).toBeInTheDocument();
      expect(screen.queryByText('No category')).toBeNull();
      expect(screen.getByTestId('ticket-import-mappings-save')).toBeDisabled();
      down = false;
      fetchMock.mockClear();
      const retry = screen.getByRole('button', { name: 'Retry' });
      retry.focus();
      fireEvent.click(retry);
      fireEvent.click(retry);
      await waitFor(() => expect(screen.getByTestId('ticket-import-mappings-group-10')).toHaveValue(CATEGORY));
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/ticket-categories']);
      expect(screen.queryByText(/Could not load the ticket categories/)).toBeNull();
      expect(document.body).not.toHaveFocus();
      expect(screen.getByTestId('ticket-import-mappings-save')).toBeEnabled();
    });

    it('a refusal offers no Retry, says what is saved, and keeps the saved category', async () => {
      failWith(() => json(403, { error: 'no' }));
      render(<MappingsStep source={saved} preflight={preflight()} onPreflight={vi.fn()} onSaved={vi.fn()} onContinue={vi.fn()} />);
      expect(await screen.findByText(/other groups import their tickets without one/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
      expect(screen.queryByText('No category')).toBeNull();
      fireEvent.click(screen.getByTestId('ticket-import-mappings-save'));
      await waitFor(() => expect(putBody()).not.toBeNull());
      expect(putBody().categories).toEqual([{ sourceGroupKey: '10', sourceGroupName: 'Support', categoryId: CATEGORY }]);
    });
  });
});

describe('MappingsStep — many source organizations', () => {
  const many = () => {
    const base = preflight();
    return preflight({ catalog: { ...base.catalog, orgs: [
      { key: '1', name: 'Acme', active: true }, { key: '2', name: 'Globex', active: true }, { key: '3', name: 'Umbrella', active: true },
    ] } });
  };
  const rows = () => [...screen.getByTestId('ticket-import-mappings-org-rows').querySelectorAll(':scope > div > span')].map((el) => el.textContent);

  it('finds a row by its source name or by the organization it is mapped to, and saves the hidden rows too', async () => {
    route();
    render(<MappingsStep source={sourceDetail()} preflight={many()} onPreflight={vi.fn()} onSaved={vi.fn()} onContinue={vi.fn()} />);
    choose('2', ORG_B);
    const search = screen.getByRole('searchbox', { name: 'Search organizations' });
    fireEvent.change(search, { target: { value: 'umbr' } });
    expect(rows()).toEqual(['Umbrella']);
    // Globex goes to Initech.
    fireEvent.change(search, { target: { value: 'INITECH' } });
    expect(rows()).toEqual(['Globex']);
    await saveReady();
    fireEvent.click(screen.getByTestId('ticket-import-mappings-save'));
    await waitFor(() => expect(putBody()).not.toBeNull());
    expect(putBody().orgs.map((o: { sourceOrgKey: string }) => o.sourceOrgKey)).toEqual(['1', '2']);
  });

  it('keeps a row in place while its organization is being chosen, and says when nothing matches', () => {
    route();
    render(<MappingsStep source={sourceDetail()} preflight={many()} onPreflight={vi.fn()} onSaved={vi.fn()} onContinue={vi.fn()} />);
    const search = screen.getByRole('searchbox', { name: 'Search organizations' });
    fireEvent.change(search, { target: { value: 'umbr' } });
    choose('3', ORG_A);
    expect(rows()).toEqual(['Umbrella']);
    fireEvent.change(search, { target: { value: 'nobody' } });
    expect(rows()).toEqual([]);
    expect(screen.getByText('No organization matches this search.')).toBeInTheDocument();
  });

  it('shows only those not mapped on request, and keeps a row in place while its organization is being chosen', () => {
    route();
    render(<MappingsStep source={sourceDetail()} preflight={many()} onPreflight={vi.fn()} onSaved={vi.fn()} onContinue={vi.fn()} />);
    const only = screen.getByRole('checkbox', { name: 'Only not mapped' });
    fireEvent.click(only);
    expect(rows()).toEqual(['Globex', 'Umbrella']);
    choose('2', ORG_B);
    expect(rows()).toEqual(['Globex', 'Umbrella']);
    expect(mapped('2')).toHaveTextContent('Initech');
    // Together with the search.
    const search = screen.getByRole('searchbox', { name: 'Search organizations' });
    fireEvent.change(search, { target: { value: 'umb' } });
    expect(rows()).toEqual(['Umbrella']);
    fireEvent.change(search, { target: { value: '' } });
    fireEvent.click(only);
    expect(rows()).toEqual(['Acme', 'Globex', 'Umbrella']);
    choose('3', ORG_A);
    fireEvent.click(only);
    expect(rows()).toEqual([]);
    expect(screen.getByText('Every organization is mapped.')).toBeInTheDocument();
  });

  it('shows one that somebody else took the mapping from, also while only those not mapped are shown', async () => {
    route();
    const preflight = many();
    const props = { preflight, onPreflight: vi.fn(), onSaved: vi.fn(), onContinue: vi.fn() };
    const mappedTo = (...names: Array<[string, string]>) => ({ orgs: names.map(([sourceOrgKey, sourceOrgName]) => ({ sourceOrgKey, sourceOrgName, orgId: ORG_A })), categories: [] });
    const all = sourceDetail({ mappings: mappedTo(['1', 'Acme'], ['2', 'Globex'], ['3', 'Umbrella']) });
    const { rerender } = render(<MappingsStep {...props} source={all} />);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Only not mapped' }));
    expect(rows()).toEqual([]);
    rerender(<MappingsStep {...props} source={{ ...all, updatedAt: '2026-12-31T00:00:00.000Z', mappings: mappedTo(['1', 'Acme'], ['3', 'Umbrella']) }} />);
    await waitFor(() => expect(rows()).toEqual(['Globex']));
    expect(screen.queryByText('Every organization is mapped.')).toBeNull();
  });

  it('draws the organizations to choose from only while a list is open, names the row and its choice, and searches them', () => {
    route();
    const { container } = render(<MappingsStep source={sourceDetail()} preflight={many()} onPreflight={vi.fn()} onSaved={vi.fn()} onContinue={vi.fn()} />);
    expect(container.querySelectorAll('[data-testid="ticket-import-mappings-org-rows"] option')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Umbrella: Skip' }));
    expect(screen.getAllByRole('option').filter((o) => o.tagName === 'LI').map((o) => o.textContent)).toEqual(['Skip', 'Acme', 'Initech']);
    fireEvent.change(screen.getByTestId('ticket-import-mappings-org-3-search'), { target: { value: 'init' } });
    fireEvent.keyDown(screen.getByTestId('ticket-import-mappings-org-3-search'), { key: 'Enter' });
    expect(screen.getByRole('button', { name: 'Umbrella: Initech' })).toHaveFocus();
  });

  it('keeps choices that are not saved when a newer catalog arrives, and lists its new organizations', async () => {
    route();
    const step = (catalog: ReturnType<typeof preflight>) => <MappingsStep source={sourceDetail()} preflight={catalog} onPreflight={vi.fn()} onSaved={vi.fn()} onContinue={vi.fn()} />;
    const { rerender } = render(step(many()));
    choose('2', ORG_B);
    const newer = many();
    newer.catalog.orgs.push({ key: '4', name: 'Hooli', active: true });
    rerender(step(newer));
    expect(rows()).toEqual(['Acme', 'Globex', 'Umbrella', 'Hooli']);
    expect(mapped('2')).toHaveTextContent('Initech');
  });

  it('takes no change while it saves, and does not go on for a person who left meanwhile', async () => {
    let answer = (_: Response) => {};
    route();
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: { method?: string }) => (init?.method === 'PUT' ? new Promise<Response>((resolve) => { answer = resolve; }) : base(url, init)));
    const onContinue = vi.fn();
    const onSaved = vi.fn();
    const { unmount } = render(<MappingsStep source={sourceDetail()} preflight={many()} onPreflight={vi.fn()} onSaved={onSaved} onContinue={onContinue} />);
    await saveReady();
    fireEvent.click(screen.getByTestId('ticket-import-mappings-save'));
    expect(mapped('2')).toBeDisabled();
    unmount();
    answer(json(200, { data: {} }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(onContinue).not.toHaveBeenCalled();
  });

  it('can be searched by a person who may not change the mappings', () => {
    route();
    userState.id = 'someone-else';
    render(<MappingsStep source={sourceDetail()} preflight={many()} onPreflight={vi.fn()} onSaved={vi.fn()} onContinue={vi.fn()} />);
    expect(screen.getByRole('searchbox', { name: 'Search organizations' })).toBeEnabled();
  });
});

describe('MappingsStep — choices that are not saved yet', () => {
  it('stay when the source or the organizations are read again', async () => {
    route();
    const p = preflight();
    const view = (over = {}) => <MappingsStep source={sourceDetail(over)} preflight={p} onPreflight={vi.fn()} onSaved={vi.fn()} onContinue={vi.fn()} />;
    const { rerender } = render(view());
    choose('2', ORG_B);
    rerender(view({ updatedAt: '2026-11-02T10:00:00.000Z' }));
    expect(mapped('2')).toHaveTextContent('Initech');
    const before = orgState.organizations;
    orgState.organizations = [...before, { id: 'org-new', name: 'Newcomer', status: 'active' }];
    rerender(view({ updatedAt: '2026-11-02T10:00:00.000Z' }));
    expect(mapped('2')).toHaveTextContent('Initech');
    orgState.organizations = before;
  });
  describe('when somebody changed the stored mappings meanwhile', () => {
    const CHANGED = 'The saved mappings were changed after you opened them. If you save now, your choices replace them.';
    const p = preflight();
    const theirs = { mappings: { orgs: [{ sourceOrgKey: '1', sourceOrgName: 'Acme', orgId: ORG_B }], categories: [] }, updatedAt: '2026-11-02T10:00:00.000Z' };
    const view = (over = {}, onSaved = vi.fn()) => <MappingsStep source={sourceDetail(over)} preflight={p} onPreflight={vi.fn()} onSaved={onSaved} onContinue={vi.fn()} />;
    const chooseMine = () => choose('2', ORG_B);

    it('says before the save that it would replace them, and loads the stored ones on request', async () => {
      route();
      const { rerender } = render(view());
      chooseMine();
      expect(screen.queryByText(CHANGED)).toBeNull();
      rerender(view(theirs));
      expect(screen.getByText(CHANGED)).toBeInTheDocument();
      expect(mapped('2')).toHaveTextContent('Initech');
      fireEvent.click(screen.getByRole('button', { name: 'Discard my choices and load the saved mappings' }));
      expect(mapped('1')).toHaveTextContent('Initech');
      expect(mapped('2')).toHaveTextContent('Skip');
      expect(screen.queryByText(CHANGED)).toBeNull();
      expect(putBody()).toBeNull();
    });

    it('still says so after a newer catalog, and takes the choices of the person who saves all the same', async () => {
      route(() => json(200, { data: sourceDetail() }));
      const { rerender } = render(view());
      chooseMine();
      rerender(view(theirs));
      rerender(<MappingsStep source={sourceDetail(theirs)} preflight={preflight()} onPreflight={vi.fn()} onSaved={vi.fn()} onContinue={vi.fn()} />);
      expect(screen.getByText(CHANGED)).toBeInTheDocument();
      await saveReady();
      fireEvent.click(screen.getByTestId('ticket-import-mappings-save'));
      await waitFor(() => expect(putBody()).not.toBeNull());
      expect(putBody().orgs.map((o: { orgId: string }) => o.orgId)).toEqual([ORG_A, ORG_B]);
      await waitFor(() => expect(screen.queryByText(CHANGED)).toBeNull());
    });

    it('does not take the own save for a change by somebody else', async () => {
      const mine = { mappings: { orgs: [{ sourceOrgKey: '1', sourceOrgName: 'Acme', orgId: ORG_A }, { sourceOrgKey: '2', sourceOrgName: 'Globex', orgId: ORG_B }], categories: [] }, updatedAt: '2026-11-03T10:00:00.000Z' };
      route(() => json(200, { data: sourceDetail(mine) }));
      const onSaved = vi.fn();
      const { rerender } = render(view({}, onSaved));
      chooseMine();
      await saveReady();
      fireEvent.click(screen.getByTestId('ticket-import-mappings-save'));
      await waitFor(() => expect(onSaved).toHaveBeenCalled());
      await saveReady();
      // Changed again before the page has read what was saved.
      choose('2', '');
      rerender(view(mine));
      expect(mapped('2')).toHaveTextContent('Skip');
      expect(screen.queryByText(CHANGED)).toBeNull();
    });

    it('says nothing when only something else of the source changed', () => {
      route();
      const { rerender } = render(view());
      chooseMine();
      rerender(view({ updatedAt: '2026-11-02T10:00:00.000Z', label: 'Renamed' }));
      expect(screen.queryByText(CHANGED)).toBeNull();
    });
  });
});
