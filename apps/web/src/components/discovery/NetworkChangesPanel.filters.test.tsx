import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { formatHeldDateTime } from '@/lib/filterDateTime';
import NetworkChangesPanel from './NetworkChangesPanel';
import { fetchWithAuth } from '../../stores/auth';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import { rowAction } from './rowActionsTestKit';

vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('./NetworkChangeDetailModal', () => ({ default: () => null }));

const fetchMock = vi.mocked(fetchWithAuth);
const res = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as unknown as Response;
const BASELINE = 'aaaaaaaa-0000-4000-8000-000000000001';
const SITES = [{ id: 's-1', name: 'HQ' }, { id: 's-2', name: 'Branch' }];

let rows: unknown[];
beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/discovery#changes');
  rows = [];
  fetchMock.mockImplementation(async (url) =>
    String(url).startsWith('/discovery/profiles')
      ? res({ data: [{ id: 'p-1', name: 'HQ sweep', alertSettings: { enabled: true, alertOnNew: true } }] })
      : res({ data: rows, pagination: { total: rows.length } }));
});

const reads = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/network/changes?'))
  .map((url) => Object.fromEntries(new URLSearchParams(url.split('?')[1])));
type Held = [field: string, value: string];
/** The address of the list with these conditions. */
const address = (...conditions: Held[]) => `#changes&changes.filters=${encodeListFilter({
  operator: 'AND', conditions: conditions.map(([field, value]) => ({ field, operator: field === 'since' ? 'greaterThanOrEquals' : 'equals', value })),
})}`;
const active = () => screen.getByTestId('network-changes-filter-active');
const since = (iso: string) => `Since ${formatHeldDateTime(iso)}`;
/** Adds a filter as a person does: the field, its value, Apply. */
const add = async (field: string) => {
  fireEvent.click(screen.getByTestId('network-changes-filter-add'));
  fireEvent.click(await screen.findByTestId(`network-changes-filter-field-${field}`));
};
const chooseSince = async (value: string) => {
  await add('since');
  fireEvent.change(await screen.findByTestId('value-date-input'), { target: { value } });
  fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
};
const show = async (props: Partial<Parameters<typeof NetworkChangesPanel>[0]> = {}) => {
  const view = render(<NetworkChangesPanel currentOrgId="org-1" siteOptions={SITES} {...props} />);
  await waitFor(() => expect(reads().length).toBeGreaterThan(0));
  await waitFor(() => expect(screen.queryByTestId('network-changes-state-loading')).toBeNull());
  return view;
};

describe('NetworkChangesPanel: filters live in the address', () => {
  it('a filter survives a reload, and the first read has it already', async () => {
    const view = await show();
    // The only profile there is needs no second choice.
    await add('profile');
    await waitFor(() => expect(reads().at(-1)).toMatchObject({ profileId: 'p-1' }));
    expect(window.location.hash).toBe(address(['profile', 'p-1']));
    view.unmount();
    fetchMock.mockClear();
    await show();
    expect(reads()).toHaveLength(1);
    expect(reads()[0]).toMatchObject({ profileId: 'p-1', acknowledged: 'false' });
    await waitFor(() => expect(active()).toHaveTextContent('Profile is HQ sweep'));
  });

  it('reads type, state and start time from the address', async () => {
    const time = '2026-12-01T08:30:00.000Z';
    window.history.replaceState(null, '', `/discovery#changes&changes.type=rogue_device&changes.ack=all&changes.since=${encodeURIComponent(time)}`);
    await show();
    expect(reads()[0]).toMatchObject({ eventType: 'rogue_device', since: time });
    expect(reads()[0]).not.toHaveProperty('acknowledged');
    for (const text of ['Event Type is Rogue', 'Status is All', since(time)]) expect(active()).toHaveTextContent(text);
  });

  it('ignores values it does not know', async () => {
    window.history.replaceState(null, '', '/discovery#changes&changes.type=nope&changes.ack=nope&changes.since=nope');
    await show();
    expect(reads()[0]).toEqual({ orgId: 'org-1', acknowledged: 'false', limit: '200' });
  });

  it.each(['+275760-09-13T00:00:00.000Z', '0002-01-05T10:00:00.000Z'])('takes no start time outside the years of the field: %s', async (time) => {
    window.history.replaceState(null, '', `/discovery#changes&changes.since=${encodeURIComponent(time)}`);
    await show();
    expect(reads()[0]).not.toHaveProperty('since');
    expect(active()).not.toHaveTextContent('Since');
  });

  it('takes a start time from its field, and another one from the address', async () => {
    await show();
    await chooseSince('2026-01-05T10:00');
    const typed = new Date('2026-01-05T10:00').toISOString();
    await waitFor(() => expect(reads().at(-1)).toMatchObject({ since: typed }));
    expect(active()).toHaveTextContent(since(typed));
    const linked = new Date('2026-03-04T11:00').toISOString();
    window.location.hash = `#changes&changes.since=${encodeURIComponent(linked)}`;
    await waitFor(() => expect(active()).toHaveTextContent(since(linked)));
    expect(reads().at(-1)).toMatchObject({ since: linked });
  });

  it('after an action it reads with the filters that are set now', async () => {
    rows = [{ id: 'ev-1', orgId: 'org-1', siteId: 's-1', baselineId: BASELINE, eventType: 'new_device', ipAddress: '10.0.0.9',
      acknowledged: false, detectedAt: '2026-12-01T00:00:00.000Z', createdAt: '2026-12-01T00:00:00.000Z' }];
    const route = fetchMock.getMockImplementation()!;
    let answer: (response: Response) => void = () => {};
    fetchMock.mockImplementation((url, init) => (init?.method === 'POST' ? new Promise((resolve) => { answer = resolve; }) : route(url, init)));
    await show();
    fireEvent.click(rowAction('Acknowledge'));
    act(() => { window.location.hash = address(['profile', 'p-1']); });
    await waitFor(() => expect(reads().at(-1)).toMatchObject({ profileId: 'p-1' }));
    const before = reads().length;
    answer(res({}));
    await waitFor(() => expect(reads().length).toBeGreaterThan(before));
    expect(reads().at(-1)).toMatchObject({ profileId: 'p-1' });
  });

  it('a profile whose list could not be read is not called unknown', async () => {
    window.history.replaceState(null, '', '/discovery#changes&changes.profile=p-9');
    fetchMock.mockImplementation(async (url) => (String(url).startsWith('/discovery/profiles')
      ? ({ ok: false, status: 500, json: async () => ({}) }) as unknown as Response : res({ data: [], pagination: { total: 0 } })));
    render(<NetworkChangesPanel currentOrgId="org-1" siteOptions={SITES} />);
    await waitFor(() => expect(active()).toHaveTextContent('Profile is Profile name not available'));
  });

  it('a profile that is gone is still named as the filter', async () => {
    window.history.replaceState(null, '', '/discovery#changes&changes.profile=p-9');
    await show();
    expect(reads()[0]).toMatchObject({ profileId: 'p-9' });
    await waitFor(() => expect(active()).toHaveTextContent('Profile is Unknown profile'));
  });
});

describe('NetworkChangesPanel: no change matches the filters', () => {
  /** What stands in the place of the rows, apart from the filter bar. */
  const empty = () => within(screen.getAllByText(/No (unacknowledged )?change events/)[0]!.parentElement!);
  const findInEmpty = async (name: string) => { await screen.findByText(/No change events match/); return empty().getByRole('button', { name }); };
  const quiet = { id: 'p-1', name: 'HQ sweep', alertSettings: { enabled: false } };
  const answerProfiles = (profiles: unknown[]) => fetchMock.mockImplementation(async (url) => (String(url).startsWith('/discovery/profiles')
    ? res({ data: profiles }) : res({ data: [], pagination: { total: 0 } })));

  it.each([['alerting off', [quiet]], ['alerting on', [{ ...quiet, alertSettings: { enabled: true } }]]])('without a filter it leads to the acknowledged ones, and only then says that none are recorded (%s)', async (_name, profiles) => {
    answerProfiles(profiles);
    window.history.replaceState(null, '', '/discovery#changes');
    render(<NetworkChangesPanel currentOrgId="org-1" siteOptions={SITES} />);
    expect(await screen.findByText('No unacknowledged change events.')).toBeInTheDocument();
    fireEvent.click(empty().getByRole('button', { name: 'Show acknowledged too' }));
    expect(await screen.findByText('No change events recorded yet.')).toBeInTheDocument();
    expect(window.location.hash).toBe(address(['state', 'all']));
    expect(reads().at(-1)).not.toHaveProperty('acknowledged');
  });

  it.each([
    ['Since', `changes.since=${encodeURIComponent('2026-12-01T08:30:00.000Z')}`],
    ['Profile', 'changes.profile=p-1'],
    ['Event type', 'changes.type=rogue_device'],
    ['Acknowledged', 'changes.ack=true'],
    ['Baseline', `changes.baseline=${BASELINE}`],
  ])('%s: says that none match, and clears the filter', async (_name, filter) => {
    answerProfiles([quiet]);
    window.history.replaceState(null, '', `/discovery#changes&${filter}`);
    render(<NetworkChangesPanel currentOrgId="org-1" siteOptions={SITES} />);
    expect(await screen.findByText('No change events match the selected filters.')).toBeInTheDocument();
    expect(screen.queryByText('No change events recorded yet.')).not.toBeInTheDocument();
    fireEvent.click(empty().getByRole('button', { name: 'Clear filters' }));
    // Without a filter the list holds the unacknowledged ones only, so it says no more than that.
    expect(await screen.findByText('No unacknowledged change events.')).toBeInTheDocument();
    expect(screen.queryByText('No change events recorded yet.')).not.toBeInTheDocument();
    expect(window.location.hash).toBe('#changes');
    expect(reads().at(-1)).toEqual({ orgId: 'org-1', acknowledged: 'false', limit: expect.any(String) });
    expect(screen.queryByRole('button', { name: 'Clear filters' })).not.toBeInTheDocument();
  });

  it('Site: says that none match, and hands the clearing to the page', async () => {
    answerProfiles([quiet]);
    const onSiteChange = vi.fn();
    render(<NetworkChangesPanel currentOrgId="org-1" siteOptions={SITES} siteId="s-1" onSiteChange={onSiteChange} />);
    fireEvent.click(await findInEmpty('Clear filters'));
    expect(onSiteChange).toHaveBeenCalledWith(null, true);
  });

  it('without any profile, a filter is still named as the reason', async () => {
    answerProfiles([]);
    window.history.replaceState(null, '', '/discovery#changes&changes.type=rogue_device');
    render(<NetworkChangesPanel currentOrgId="org-1" siteOptions={SITES} />);
    fireEvent.click(await findInEmpty('Clear filters'));
    expect(await screen.findByTestId('changes-no-profiles-hint')).toBeInTheDocument();
  });

  it('a filtered profile that records nothing is still named', async () => {
    answerProfiles([quiet]);
    window.history.replaceState(null, '', '/discovery#changes&changes.profile=p-1');
    render(<NetworkChangesPanel currentOrgId="org-1" siteOptions={SITES} />);
    expect(await screen.findByText(/“HQ sweep”/)).toBeInTheDocument();
  });
});

describe('NetworkChangesPanel: the changes of one baseline', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', `/discovery#changes/site/s-1&changes.baseline=${BASELINE}`);
    rows = [{ id: 'ev-1', orgId: 'org-1', siteId: 's-1', baselineId: BASELINE, baselineSubnet: '10.0.0.0/24', eventType: 'new_device',
      ipAddress: '10.0.0.9', acknowledged: false, detectedAt: '2026-12-01T00:00:00.000Z', createdAt: '2026-12-01T00:00:00.000Z' }];
  });

  it('asks for that baseline alone, says so, and offers all changes', async () => {
    await show({ siteId: 's-1', onSiteChange: vi.fn() });
    expect(reads()[0]).toMatchObject({ baselineId: BASELINE, siteId: 's-1' });
    await waitFor(() => expect(active()).toHaveTextContent('Baseline is 10.0.0.0/24'));
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter: Baseline is 10.0.0.0/24' }));
    await waitFor(() => expect(reads().at(-1)).not.toHaveProperty('baselineId'));
    expect(window.location.hash).toBe('#changes/site/s-1');
  });

  it('an empty answer is said to be about the filter, not about profiles', async () => {
    rows = [];
    await show({ siteId: 's-1', onSiteChange: vi.fn() });
    expect(active()).toHaveTextContent('Changes of one baseline');
    expect((await screen.findAllByText('No change events match the selected filters.')).length).toBeGreaterThan(0);
  });

  it('leaves the baseline of the old site to the page, so Back still finds it', async () => {
    const onSiteChange = vi.fn();
    await show({ siteId: 's-1', onSiteChange });
    const before = window.location.hash;
    expect(active()).toHaveTextContent('Baseline is');
    fireEvent.change(screen.getByLabelText('Site'), { target: { value: 's-2' } });
    expect(onSiteChange).toHaveBeenCalledWith('s-2');
    expect(window.location.hash).toBe(before);
    fireEvent.click(screen.getByTestId('network-changes-filter-clear'));
    expect(onSiteChange).toHaveBeenLastCalledWith(null, true);
    expect(window.location.hash).toBe(before);
  });

  it('offers no Apply for a year that is still being typed', async () => {
    await show();
    const before = window.location.hash;
    await chooseSince('0002-01-05T10:00');
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();
    expect(window.location.hash).toBe(before);
  });
});

describe('NetworkChangesPanel: what the bar says without a filter', () => {
  it('names the state it starts with, and taken out it shows the acknowledged ones too', async () => {
    await show();
    expect(active()).toHaveTextContent('Status is Unacknowledged');
    expect(window.location.hash).toBe('#changes');
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter: Status is Unacknowledged' }));
    await waitFor(() => expect(reads().at(-1)).not.toHaveProperty('acknowledged'));
    expect(window.location.hash).toBe(address(['state', 'all']));
    // Without that choice it starts as it did.
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter: Status is All' }));
    await waitFor(() => expect(reads().at(-1)).toMatchObject({ acknowledged: 'false' }));
    expect(window.location.hash).toBe('#changes');
  });

  it('a type is one press, beside the state', async () => {
    await show();
    fireEvent.click(screen.getByRole('button', { name: 'Rogue' }));
    await waitFor(() => expect(reads().at(-1)).toMatchObject({ acknowledged: 'false', eventType: 'rogue_device' }));
    expect(window.location.hash).toBe(address(['type', 'rogue_device']));
  });

  it('a filter it cannot send reads nothing, and says so', async () => {
    window.history.replaceState(null, '', `/discovery#changes&changes.filters=${encodeListFilter({ operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'x' }] })}`);
    render(<NetworkChangesPanel currentOrgId="org-1" siteOptions={SITES} />);
    expect(await screen.findByTestId('network-changes-state-unreadable')).toBeInTheDocument();
    expect(reads()).toEqual([]);
  });
});

describe('NetworkChangesPanel: the keyboard focus', () => {
  it('stays in the list after Clear filters', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/discovery#changes&changes.type=rogue_device');
    await show();
    const clear = within((await screen.findByText(/No change events match/)).parentElement!).getByRole('button', { name: 'Clear filters' });
    clear.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(clear).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId('network-changes')).toHaveFocus());
  });
});
