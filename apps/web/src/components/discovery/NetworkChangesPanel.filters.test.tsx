import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import NetworkChangesPanel from './NetworkChangesPanel';
import { fetchWithAuth } from '../../stores/auth';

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
const show = async (props: Partial<Parameters<typeof NetworkChangesPanel>[0]> = {}) => {
  const view = render(<NetworkChangesPanel currentOrgId="org-1" siteOptions={SITES} {...props} />);
  await waitFor(() => expect(reads().length).toBeGreaterThan(0));
  await screen.findByRole('option', { name: 'HQ sweep' });
  return view;
};

describe('NetworkChangesPanel: filters live in the address', () => {
  it('a filter survives a reload, and the first read has it already', async () => {
    const view = await show();
    fireEvent.change(screen.getByLabelText('Profile'), { target: { value: 'p-1' } });
    await waitFor(() => expect(reads().at(-1)).toMatchObject({ profileId: 'p-1' }));
    expect(window.location.hash).toBe('#changes&changes.profile=p-1');
    view.unmount();
    fetchMock.mockClear();
    await show();
    expect(reads()).toHaveLength(1);
    expect(reads()[0]).toMatchObject({ profileId: 'p-1', acknowledged: 'false' });
    expect(screen.getByLabelText('Profile')).toHaveValue('p-1');
  });

  it('reads type, state and start time from the address', async () => {
    const since = '2026-12-01T08:30:00.000Z';
    window.history.replaceState(null, '', `/discovery#changes&changes.type=rogue_device&changes.ack=all&changes.since=${encodeURIComponent(since)}`);
    const { container } = await show();
    expect(reads()[0]).toMatchObject({ eventType: 'rogue_device', since });
    expect(reads()[0]).not.toHaveProperty('acknowledged');
    const field = container.querySelector<HTMLInputElement>('input[type="datetime-local"]')!;
    expect(new Date(field.value).toISOString()).toBe(since);
  });

  it('ignores values it does not know', async () => {
    window.history.replaceState(null, '', '/discovery#changes&changes.type=nope&changes.ack=nope&changes.since=nope');
    await show();
    expect(reads()[0]).toEqual({ orgId: 'org-1', acknowledged: 'false', limit: '200' });
  });

  it.each(['+275760-09-13T00:00:00.000Z', '0002-01-05T10:00:00.000Z'])('takes no start time outside the years of the field: %s', async (since) => {
    window.history.replaceState(null, '', `/discovery#changes&changes.since=${encodeURIComponent(since)}`);
    const { container } = await show();
    expect(reads()[0]).not.toHaveProperty('since');
    expect(container.querySelector<HTMLInputElement>('input[type="datetime-local"]')).toHaveValue('');
  });

  it('a newer start time from the address takes the place of the one that was typed', async () => {
    const { container } = await show();
    const since = container.querySelector<HTMLInputElement>('input[type="datetime-local"]')!;
    fireEvent.change(since, { target: { value: '2026-01-05T10:00' } });
    window.location.hash = `#changes&changes.since=${encodeURIComponent(new Date('2026-03-04T11:00').toISOString())}`;
    await waitFor(() => expect(since).toHaveValue('2026-03-04T11:00'));
    window.history.back();
    await waitFor(() => expect(since).toHaveValue('2026-01-05T10:00'));
  });

  it('after an action it reads with the filters that are set now', async () => {
    rows = [{ id: 'ev-1', orgId: 'org-1', siteId: 's-1', baselineId: BASELINE, eventType: 'new_device', ipAddress: '10.0.0.9',
      acknowledged: false, detectedAt: '2026-12-01T00:00:00.000Z', createdAt: '2026-12-01T00:00:00.000Z' }];
    const route = fetchMock.getMockImplementation()!;
    let answer: (response: Response) => void = () => {};
    fetchMock.mockImplementation((url, init) => (init?.method === 'POST' ? new Promise((resolve) => { answer = resolve; }) : route(url, init)));
    await show();
    fireEvent.click((await screen.findAllByRole('button', { name: 'Ack' }))[0]!);
    fireEvent.change(screen.getByLabelText('Profile'), { target: { value: 'p-1' } });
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
    await waitFor(() => expect(screen.getByLabelText('Profile')).toHaveDisplayValue('Profile name not available'));
  });

  it('a profile that is gone is not shown as "All profiles"', async () => {
    window.history.replaceState(null, '', '/discovery#changes&changes.profile=p-9');
    await show();
    expect(reads()[0]).toMatchObject({ profileId: 'p-9' });
    await waitFor(() => expect(screen.getByLabelText('Profile')).toHaveDisplayValue('Unknown profile'));
  });
});

describe('NetworkChangesPanel: no change matches the filters', () => {
  const quiet = { id: 'p-1', name: 'HQ sweep', alertSettings: { enabled: false } };
  const answerProfiles = (profiles: unknown[]) => fetchMock.mockImplementation(async (url) => (String(url).startsWith('/discovery/profiles')
    ? res({ data: profiles }) : res({ data: [], pagination: { total: 0 } })));
  const desktop = () => within(screen.getByTestId('responsive-table-desktop'));

  it.each([['alerting off', [quiet]], ['alerting on', [{ ...quiet, alertSettings: { enabled: true } }]]])('without a filter it leads to the acknowledged ones, and only then says that none are recorded (%s)', async (_name, profiles) => {
    answerProfiles(profiles);
    window.history.replaceState(null, '', '/discovery#changes');
    render(<NetworkChangesPanel currentOrgId="org-1" siteOptions={SITES} />);
    expect(await desktop().findByText('No unacknowledged change events.')).toBeInTheDocument();
    fireEvent.click(desktop().getByRole('button', { name: 'Show acknowledged too' }));
    expect(await desktop().findByText('No change events recorded yet.')).toBeInTheDocument();
    expect(window.location.hash).toBe('#changes&changes.ack=all');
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
    expect(await desktop().findByText('No change events match the selected filters.')).toBeInTheDocument();
    expect(desktop().queryByText('No change events recorded yet.')).not.toBeInTheDocument();
    fireEvent.click(desktop().getByRole('button', { name: 'Clear filters' }));
    // Without a filter the list holds the unacknowledged ones only, so it says no more than that.
    expect(await desktop().findByText('No unacknowledged change events.')).toBeInTheDocument();
    expect(desktop().queryByText('No change events recorded yet.')).not.toBeInTheDocument();
    expect(window.location.hash).toBe('#changes');
    expect(reads().at(-1)).toEqual({ orgId: 'org-1', acknowledged: 'false', limit: expect.any(String) });
    expect(desktop().queryByRole('button', { name: 'Clear filters' })).not.toBeInTheDocument();
  });

  it('Site: says that none match, and hands the clearing to the page', async () => {
    answerProfiles([quiet]);
    const onSiteChange = vi.fn();
    render(<NetworkChangesPanel currentOrgId="org-1" siteOptions={SITES} siteId="s-1" onSiteChange={onSiteChange} />);
    fireEvent.click(await desktop().findByRole('button', { name: 'Clear filters' }));
    expect(onSiteChange).toHaveBeenCalledWith(null, true);
  });

  it('without any profile, a filter is still named as the reason', async () => {
    answerProfiles([]);
    window.history.replaceState(null, '', '/discovery#changes&changes.type=rogue_device');
    render(<NetworkChangesPanel currentOrgId="org-1" siteOptions={SITES} />);
    fireEvent.click(await desktop().findByRole('button', { name: 'Clear filters' }));
    expect(await desktop().findByTestId('changes-no-profiles-hint')).toBeInTheDocument();
  });

  it('a filtered profile that records nothing is still named', async () => {
    answerProfiles([quiet]);
    window.history.replaceState(null, '', '/discovery#changes&changes.profile=p-1');
    render(<NetworkChangesPanel currentOrgId="org-1" siteOptions={SITES} />);
    expect(await desktop().findByText(/“HQ sweep”/)).toBeInTheDocument();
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
    expect(await screen.findByText('Only changes of the baseline 10.0.0.0/24 are shown.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show all changes' }));
    await waitFor(() => expect(reads().at(-1)).not.toHaveProperty('baselineId'));
    expect(window.location.hash).toBe('#changes/site/s-1');
  });

  it('an empty answer is said to be about the filter, not about profiles', async () => {
    rows = [];
    await show({ siteId: 's-1', onSiteChange: vi.fn() });
    expect(screen.getByText('Only changes of one baseline are shown.')).toBeInTheDocument();
    expect((await screen.findAllByText('No change events match the selected filters.')).length).toBeGreaterThan(0);
  });

  it('leaves the baseline of the old site to the page, so Back still finds it', async () => {
    const onSiteChange = vi.fn();
    await show({ siteId: 's-1', onSiteChange });
    const before = window.location.hash;
    expect(before).toContain('changes.baseline=');
    fireEvent.change(screen.getByLabelText('Site'), { target: { value: 's-2' } });
    expect(onSiteChange).toHaveBeenCalledWith('s-2');
    expect(window.location.hash).toBe(before);
    fireEvent.click(screen.getByRole('button', { name: 'Reset filters' }));
    expect(onSiteChange).toHaveBeenLastCalledWith(null, true);
    expect(window.location.hash).toBe(before);
  });

  it('keeps a date as it is typed, and filters only by a whole one', async () => {
    await show();
    const since = document.querySelector<HTMLInputElement>('input[type="datetime-local"]')!;
    fireEvent.change(since, { target: { value: '0002-01-05T10:00' } });
    expect(since.value).toBe('0002-01-05T10:00');
    expect(window.location.hash).not.toContain('since');
    fireEvent.change(since, { target: { value: '2026-01-05T10:00' } });
    fireEvent.blur(since);
    expect(since.value).toBe('2026-01-05T10:00');
    expect(decodeURIComponent(window.location.hash)).toContain(`changes.since=${new Date('2026-01-05T10:00').toISOString()}`);
  });
});

describe('NetworkChangesPanel: the keyboard focus', () => {
  it('goes to the heading after Clear filters', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/discovery#changes&changes.type=rogue_device');
    await show();
    const clear = await within(screen.getByTestId('responsive-table-desktop')).findByRole('button', { name: 'Clear filters' });
    clear.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(clear).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole('heading', { level: 2 })).toHaveFocus());
  });
});
