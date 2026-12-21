import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
const showToastMock = vi.hoisted(() => vi.fn());
vi.mock('../../shared/Toast', () => ({ showToast: showToastMock }));

import { softwareRemovalTitleKey, type SoftwareRemovalTitleSummary } from '@breeze/shared';
import { useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { parseListHash } from '../../shared/list/useListHashState';
import { readDrawerHash, SOFTWARE_APP_DEVICES_HASH_PREFIX } from '../softwareDeviceList';
import { titleRowId, type SoftwareTitleRow } from '../titles/types';
import {
  knownTitleRemovalSummary,
  resetTitleRemovalSummaryForTests,
  TitleRemovalStatus,
} from './TitleRemovalStatus';

const ORG = '00000000-0000-4000-8000-000000000001';
const RUN = '00000000-0000-4000-8000-0000000000aa';

function row(overrides: Partial<SoftwareTitleRow> = {}): SoftwareTitleRow {
  return {
    name: 'Zoom',
    vendor: 'Zoom Video',
    deviceCount: 4,
    versions: [],
    firstSeen: null,
    lastSeen: null,
    policyStatus: 'blocked',
    ...overrides,
  };
}

function json(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

function summary(over: Partial<SoftwareRemovalTitleSummary> = {}): SoftwareRemovalTitleSummary {
  return { activeRunIds: [], counts: {}, keepRemoving: false, recentFailures: 0, ...over };
}

/** Answers every summary request with `byName[title.name]` (an empty summary when absent). */
function serveSummaries(byName: Record<string, SoftwareRemovalTitleSummary>) {
  fetchMock.mockImplementation(async (url: string, init: { body: string }) => {
    if (url !== '/software-inventory/removals/summary') throw new Error(`unexpected ${url}`);
    const { titles } = JSON.parse(init.body) as { titles: Array<{ name: string; vendor?: string }> };
    const data = Object.fromEntries(
      titles.map((t) => [softwareRemovalTitleKey(t.name, t.vendor), byName[t.name] ?? summary()]),
    );
    return json({ data });
  });
}

const summaryCalls = () => fetchMock.mock.calls.filter(([url]) => url === '/software-inventory/removals/summary');

function grant(...perms: Array<[string, string]>) {
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: perms.map(([resource, action]) => ({ resource, action })) },
  } as never);
}

describe('TitleRemovalStatus', () => {
  beforeEach(() => {
    resetTitleRemovalSummaryForTests();
    fetchMock.mockReset();
    showToastMock.mockReset();
    grant(['devices', 'read'], ['devices', 'execute']);
    useOrgStore.setState({ currentOrgId: ORG } as never);
    window.history.replaceState(null, '', '/software#inventory');
  });
  afterEach(() => {
    useOrgStore.setState({ currentOrgId: null } as never);
  });

  it('asks for a whole page of titles in one summary request', async () => {
    serveSummaries({});
    const rows = [row({ name: 'A' }), row({ name: 'B', vendor: null }), row({ name: 'C' })];
    render(<>{rows.map((r) => <TitleRemovalStatus key={r.name} row={r} />)}</>);
    await waitFor(() => expect(summaryCalls()).toHaveLength(1));
    const [, init] = summaryCalls()[0]!;
    expect(init).toMatchObject({ method: 'POST', orgIdOverride: ORG });
    expect(JSON.parse(init.body)).toEqual({
      orgId: ORG,
      titles: [{ name: 'A', vendor: 'Zoom Video' }, { name: 'B' }, { name: 'C', vendor: 'Zoom Video' }],
    });
  });

  it('shows the active removal counts and Keep removing: on', async () => {
    serveSummaries({
      Zoom: summary({ activeRunIds: [RUN], counts: { queued: 12, running: 3, removed: 40, failed: 2 }, keepRemoving: true }),
    });
    render(<TitleRemovalStatus row={row()} />);
    const line = await screen.findByTestId(`software-title-removal-${titleRowId(row())}`);
    expect(line).toHaveTextContent('Removing:12 queued·3 running·40 removed·2 failed');
    expect(within(line).getByTestId('software-title-removal-keep')).toHaveTextContent('Keep removing: on');
  });

  it('draws nothing while the summary loads, when it fails, or when there is nothing to say', async () => {
    let answer!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answer = resolve; }));
    const { container, unmount } = render(<TitleRemovalStatus row={row()} />);
    await waitFor(() => expect(summaryCalls()).toHaveLength(1));
    expect(container).toBeEmptyDOMElement();
    answer(json({ error: 'boom' }, 500));
    await waitFor(() => expect(knownTitleRemovalSummary(ORG, row())).toBeUndefined());
    expect(container).toBeEmptyDOMElement();
    expect(container.textContent).not.toContain('0');
    unmount();

    resetTitleRemovalSummaryForTests();
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    const failed = render(<TitleRemovalStatus row={row()} />);
    await waitFor(() => expect(summaryCalls()).toHaveLength(2));
    expect(failed.container).toBeEmptyDOMElement();
    failed.unmount();

    serveSummaries({ Zoom: summary() });
    const quiet = render(<TitleRemovalStatus row={row()} />);
    await waitFor(() => expect(knownTitleRemovalSummary(ORG, row())).toBeDefined());
    expect(quiet.container).toBeEmptyDOMElement();
  });

  it('a count opens the drawer filtered to that state', async () => {
    serveSummaries({ Zoom: summary({ activeRunIds: [RUN], counts: { queued: 12, failed: 2 } }) });
    render(<TitleRemovalStatus row={row()} />);
    fireEvent.click(await screen.findByTestId('software-title-removal-count-failed'));
    const hash = window.location.hash;
    expect(readDrawerHash(hash)).toEqual({ name: 'Zoom', vendor: 'Zoom Video' });
    expect(parseListHash(hash, { hashPrefix: SOFTWARE_APP_DEVICES_HASH_PREFIX }).filter).toEqual({
      operator: 'AND',
      conditions: [{ field: 'softwareRemoval.status', operator: 'in', value: ['failed'] }],
    });
  });

  it('recent failures of a title with no active run open the drawer on the devices that did not lose it', async () => {
    serveSummaries({ Zoom: summary({ keepRemoving: true, recentFailures: 5 }) });
    render(<TitleRemovalStatus row={row()} />);
    fireEvent.click(await screen.findByTestId('software-title-removal-failures'));
    expect(screen.getByTestId('software-title-removal-failures')).toHaveTextContent('5 failed in the last 24 hours');
    expect(parseListHash(window.location.hash, { hashPrefix: SOFTWARE_APP_DEVICES_HASH_PREFIX }).filter).toEqual({
      operator: 'AND',
      conditions: [{ field: 'softwareRemoval.status', operator: 'in', value: ['failed', 'expired', 'still_present'] }],
    });
  });

  it("Stop removal asks first, then stops the row's active runs and reads the line again", async () => {
    serveSummaries({ Zoom: summary({ activeRunIds: [RUN], counts: { queued: 2 } }) });
    render(<TitleRemovalStatus row={row()} />);
    fireEvent.click(await screen.findByTestId('software-title-removal-stop'));
    expect(screen.getByTestId('software-title-removal-stop-dialog')).toHaveTextContent('Stop removing "Zoom"?');

    const stop = vi.fn(async () => json({ runs: [{ runId: RUN, cancelled: 2, stopped: true }] }));
    const summaries = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init: { body: string }) =>
      url === '/software-inventory/removals/stop' ? stop(url, init) : summaries(url, init),
    );
    fireEvent.click(screen.getByTestId('software-title-removal-stop-confirm'));
    await waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
    expect(stop).toHaveBeenCalledWith('/software-inventory/removals/stop', {
      method: 'POST',
      orgIdOverride: ORG,
      body: JSON.stringify({ runIds: [RUN] }),
    });
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith({ type: 'success', message: 'Removal stopped: 2 uninstalls cancelled.' }));
    await waitFor(() => expect(summaryCalls()).toHaveLength(2));
  });

  it('offers no Stop removal without devices.execute', async () => {
    grant(['devices', 'read']);
    serveSummaries({ Zoom: summary({ activeRunIds: [RUN], counts: { queued: 2 } }) });
    render(<TitleRemovalStatus row={row()} />);
    await screen.findByTestId('software-title-removal-count-queued');
    expect(screen.queryByTestId('software-title-removal-stop')).not.toBeInTheDocument();
  });

  it('remembers the last answer per organization and title for the row actions', async () => {
    serveSummaries({ Zoom: summary({ keepRemoving: true }) });
    render(<TitleRemovalStatus row={row()} />);
    await screen.findByTestId('software-title-removal-keep');
    expect(knownTitleRemovalSummary(ORG, { name: 'zoom', vendor: 'ZOOM VIDEO' })?.keepRemoving).toBe(true);
    expect(knownTitleRemovalSummary(null, row())).toBeUndefined();
  });
});
