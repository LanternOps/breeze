import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { formatDateTime } from '@/lib/dateTimeFormat';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
const showToastMock = vi.hoisted(() => vi.fn());
vi.mock('../../shared/Toast', () => ({ showToast: showToastMock }));

import {
  SOFTWARE_REMOVAL_SUMMARY_MAX_TITLES,
  softwareRemovalTitleKey,
  type SoftwareRemovalTitleSummary,
} from '@breeze/shared';
import { useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { replaceUrl } from '../../../lib/replaceUrl';
import { parseListHash } from '../../shared/list/useListHashState';
import { readDrawerHash, SOFTWARE_APP_DEVICES_HASH_PREFIX } from '../softwareDeviceList';
import { titleRowId, type SoftwareTitleRow } from '../titles/types';
import {
  knownTitleRemovalSummary,
  resetTitleRemovalSummaryForTests,
  TitleRemovalNotice,
  TitleRemovalSiteContext,
  TitleRemovalStatus,
  TitleRowsCurrentContext,
  useTitleRemovalPolling,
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
  return {
    activeRunIds: [], counts: {}, stoppedCounts: {}, finishedCounts: {}, automatic: {}, keepRemoving: false, recentFailures: 0, refusal: null, ...over,
  };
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

  it('under a site, asks for that site\'s counts and keeps them apart from the organization\'s (#14786)', async () => {
    const SITE = '00000000-0000-4000-8000-000000000051';
    serveSummaries({ Zoom: summary({ counts: { queued: 1 } }) });
    render(
      <>
        <TitleRemovalSiteContext.Provider value={SITE}>
          <TitleRemovalStatus row={row()} />
        </TitleRemovalSiteContext.Provider>
        <TitleRemovalStatus row={row()} />
      </>,
    );
    await waitFor(() => expect(summaryCalls()).toHaveLength(2));
    const bodies = summaryCalls().map(([, init]) => JSON.parse(init.body));
    expect(bodies).toContainEqual({ orgId: ORG, siteId: SITE, titles: [{ name: 'Zoom', vendor: 'Zoom Video' }] });
    expect(bodies).toContainEqual({ orgId: ORG, titles: [{ name: 'Zoom', vendor: 'Zoom Video' }] });
    await waitFor(() => expect(knownTitleRemovalSummary(ORG, row(), SITE)).toBeDefined());
    expect(knownTitleRemovalSummary(ORG, row())).toBeDefined();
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

  it('shows the counts of a running removal it may not stop (one that also reaches devices outside the site in view), without Stop', async () => {
    serveSummaries({ Zoom: summary({ activeRunIds: [], counts: { queued: 1 }, recentFailures: 4 }) });
    render(<TitleRemovalStatus row={row()} />);
    const line = await screen.findByTestId(`software-title-removal-${titleRowId(row())}`);
    expect(line).toHaveTextContent('Removing:1 queued');
    expect(screen.queryByTestId('software-title-removal-stop')).toBeNull();
    // Failures of the last day are the line for a title with nothing running.
    expect(screen.queryByTestId('software-title-removal-failures')).toBeNull();
  });

  it('draws nothing while the summary loads, when it fails, or when there is nothing to say', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let answer!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answer = resolve; }));
    const { container, unmount } = render(<TitleRemovalStatus row={row()} />);
    await waitFor(() => expect(summaryCalls()).toHaveLength(1));
    expect(container).toBeEmptyDOMElement();
    answer(json({ error: 'boom' }, 500));
    await waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
    unmount();

    fetchMock.mockRejectedValueOnce(new Error('offline'));
    const failed = render(<TitleRemovalStatus row={row()} />);
    await waitFor(() => expect(warn).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(failed.container).toBeEmptyDOMElement();
    failed.unmount();

    serveSummaries({ Zoom: summary() });
    const quiet = render(<TitleRemovalStatus row={row()} />);
    await waitFor(() => expect(knownTitleRemovalSummary(ORG, row())).toBeDefined());
    await act(async () => {});
    expect(quiet.container).toBeEmptyDOMElement();
    warn.mockRestore();
  });

  describe('the notice above the list', () => {
    const page = (...names: string[]) => (
      <>
        <TitleRemovalNotice />
        {names.map((name) => <TitleRemovalStatus key={name} row={row({ name })} />)}
      </>
    );
    const NOTICE = 'software-title-removal-failed';

    it.each([
      ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
      ['a server fault', () => Promise.resolve(json({ error: 'boom' }, 500))],
      ['an answer without data', () => Promise.resolve(json({}))],
    ])('says once that %s left the status unread, and Retry reads the titles again in one request', async (_name, failure) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      fetchMock.mockImplementationOnce(failure as never);
      render(page('A', 'B'));
      const notice = await screen.findByTestId(NOTICE);
      expect(screen.getAllByTestId(NOTICE)).toHaveLength(1);
      serveSummaries({ A: summary({ activeRunIds: [RUN], counts: { queued: 5 } }) });
      const retry = within(notice).getByRole('button');
      fireEvent.click(retry);
      fireEvent.click(retry);
      expect(screen.getByTestId(NOTICE)).toBeInTheDocument();
      expect(await screen.findByText('5 queued')).toBeInTheDocument();
      expect(screen.queryByTestId(NOTICE)).toBeNull();
      expect(summaryCalls()).toHaveLength(2);
      expect(JSON.parse(summaryCalls()[1]![1].body).titles).toHaveLength(2);
      warn.mockRestore();
    });

    it('a refusal says that access is missing, without Retry', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      fetchMock.mockResolvedValueOnce(json({ error: 'Permission denied' }, 403));
      render(page('A'));
      expect(within(await screen.findByTestId('software-title-removal-denied')).queryByRole('button')).toBeNull();
      expect(screen.queryByTestId(NOTICE)).toBeNull();
      warn.mockRestore();
    });

    it('goes when the titles it is about leave the page', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      fetchMock.mockResolvedValueOnce(json({ error: 'boom' }, 500));
      const { rerender } = render(page('A'));
      await screen.findByTestId(NOTICE);
      serveSummaries({});
      rerender(page('B'));
      await waitFor(() => expect(screen.queryByTestId(NOTICE)).toBeNull());
      warn.mockRestore();
    });
  });

  it('splits a page above the summary cap and gives each row its own answer', async () => {
    const count = SOFTWARE_REMOVAL_SUMMARY_MAX_TITLES + 2;
    const names = Array.from({ length: count }, (_, i) => `App ${i}`);
    // The last title's chunk fails; every other row still gets its own counts.
    fetchMock.mockImplementation(async (_url: string, init: { body: string }) => {
      const { titles } = JSON.parse(init.body) as { titles: Array<{ name: string; vendor?: string }> };
      if (titles.some((t) => t.name === names[count - 1])) return json({ error: 'boom' }, 500);
      const data = Object.fromEntries(
        titles.map((t) => [softwareRemovalTitleKey(t.name, t.vendor), summary({ activeRunIds: [RUN], counts: { queued: Number(t.name.slice(4)) + 1 } })]),
      );
      return json({ data });
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(<>{names.map((name) => <TitleRemovalStatus key={name} row={row({ name })} />)}</>);
    await waitFor(() => expect(summaryCalls()).toHaveLength(2));
    const sizes = summaryCalls().map(([, init]) => (JSON.parse(init.body) as { titles: unknown[] }).titles.length);
    expect(sizes).toEqual([SOFTWARE_REMOVAL_SUMMARY_MAX_TITLES, 2]);
    const first = await screen.findByTestId(`software-title-removal-${titleRowId(row({ name: 'App 0' }))}`);
    expect(first).toHaveTextContent('1 queued');
    expect(await screen.findByTestId(`software-title-removal-${titleRowId(row({ name: 'App 150' }))}`)).toHaveTextContent('151 queued');
    await waitFor(() => expect(warn).toHaveBeenCalled());
    expect(screen.queryByTestId(`software-title-removal-${titleRowId(row({ name: names[count - 1] }))}`)).not.toBeInTheDocument();
    warn.mockRestore();
  });

  it('with all organizations selected asks without an organization', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: true } as never);
    serveSummaries({ Zoom: summary({ keepRemoving: true }) });
    render(<TitleRemovalStatus row={row()} />);
    await screen.findByTestId('software-title-removal-keep');
    const [, init] = summaryCalls()[0]!;
    expect(init.orgIdOverride).toBeNull();
    expect(JSON.parse(init.body)).toEqual({ titles: [{ name: 'Zoom', vendor: 'Zoom Video' }] });
    expect(knownTitleRemovalSummary(null, row())?.keepRemoving).toBe(true);
    useOrgStore.setState({ allOrgs: false } as never);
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

  const drawerFilter = () => parseListHash(window.location.hash, { hashPrefix: SOFTWARE_APP_DEVICES_HASH_PREFIX }).filter;

  it('the removed count is text, not a link: the drawer lists only devices that report the title (#14796)', async () => {
    serveSummaries({ Zoom: summary({ activeRunIds: [RUN], counts: { queued: 1, removed: 3, found_again: 1 } }) });
    render(<TitleRemovalStatus row={row()} />);
    const removed = await screen.findByTestId('software-title-removal-count-removed');
    expect(removed).toHaveTextContent('3 removed');
    expect(removed.tagName).toBe('SPAN');
    expect(within(removed).queryByRole('button')).toBeNull();

    const again = screen.getByTestId('software-title-removal-count-found_again');
    expect(again).toHaveTextContent('1 found again');
    fireEvent.click(again);
    expect(drawerFilter()).toEqual({ operator: 'AND', conditions: [{ field: 'softwareRemoval.status', operator: 'in', value: ['found_again'] }] });
  });

  it('a stopped removal keeps its waiting devices on the line and says it was stopped (#14796)', async () => {
    serveSummaries({ Zoom: summary({ stoppedCounts: { uninstalled: 6 }, recentFailures: 1 }) });
    render(<TitleRemovalStatus row={row()} />);
    const stopped = await screen.findByTestId('software-title-removal-stopped');
    expect(stopped).toHaveTextContent('Removal stopped:6 uninstalled, waiting for inventory');
    expect(screen.getByTestId('software-title-removal-failures')).toHaveTextContent('1 failed in the last 24 hours');
    expect(screen.queryByTestId('software-title-removal-stop')).toBeNull();
    fireEvent.click(within(stopped).getByRole('button'));
    expect(drawerFilter()).toEqual({ operator: 'AND', conditions: [{ field: 'softwareRemoval.status', operator: 'in', value: ['uninstalled'] }] });
  });

  it('a finished removal keeps its devices that wait for inventory on the line (#14840)', async () => {
    serveSummaries({ Zoom: summary({ finishedCounts: { uninstalled: 2 } }) });
    render(<TitleRemovalStatus row={row()} />);
    const finished = await screen.findByTestId('software-title-removal-finished');
    expect(finished).toHaveTextContent('Removal finished:2 uninstalled, waiting for inventory');
    expect(screen.queryByTestId('software-title-removal-stopped')).toBeNull();
    fireEvent.click(within(finished).getByRole('button'));
    expect(drawerFilter()).toEqual({ operator: 'AND', conditions: [{ field: 'softwareRemoval.status', operator: 'in', value: ['uninstalled'] }] });
  });

  it('automatic uninstalls have their own line, apart from a person\'s removal (#14796)', async () => {
    serveSummaries({ Zoom: summary({ activeRunIds: [RUN], counts: { queued: 5 }, automatic: { queued: 2, running: 1, failed: 3 }, keepRemoving: true }) });
    render(<TitleRemovalStatus row={row()} />);
    const automatic = await screen.findByTestId('software-title-removal-automatic');
    expect(automatic).toHaveTextContent('Automatic:2 queued·1 running·3 failed in the last 24 hours');
    fireEvent.click(within(automatic).getByTestId('software-title-removal-automatic-queued'));
    expect(drawerFilter()).toEqual({ operator: 'AND', conditions: [{ field: 'softwareRemoval.automatic', operator: 'in', value: ['queued'] }] });
  });

  it('says an automatic uninstall waits for a maintenance window, and until when (#14841)', async () => {
    const until = '2026-12-22T14:00:00.000Z';
    serveSummaries({ Zoom: summary({ automatic: { queued: 1, waiting: 2 }, automaticWaitingUntil: until }) });
    render(<TitleRemovalStatus row={row()} />);
    const waiting = await screen.findByTestId('software-title-removal-automatic-waiting');
    expect(waiting).toHaveTextContent(`2 waiting for a maintenance window (ends ${formatDateTime(until)})`);
    fireEvent.click(waiting);
    expect(drawerFilter()).toEqual({ operator: 'AND', conditions: [{ field: 'softwareRemoval.automatic', operator: 'in', value: ['waiting'] }] });
  });

  it('names no end when the devices wait for different windows (#14841)', async () => {
    serveSummaries({ Zoom: summary({ automatic: { waiting: 2 }, automaticWaitingUntil: null }) });
    render(<TitleRemovalStatus row={row()} />);
    expect(await screen.findByTestId('software-title-removal-automatic')).toHaveTextContent(/^Automatic:2 waiting for a maintenance window$/);
  });

  it('draws the line for automatic uninstalls alone', async () => {
    serveSummaries({ Zoom: summary({ automatic: { queued: 2 } }) });
    render(<TitleRemovalStatus row={row()} />);
    expect(await screen.findByTestId(`software-title-removal-${titleRowId(row())}`)).toHaveTextContent('Automatic:2 queued');
  });

  it.each([
    ['on', { keepRemovingEnforced: true, keepRemovingGaveUp: 0 }, 'Keep removing: on · "Default Blocklist"'],
    ['on, from an API that says no more', {}, 'Keep removing: on · "Default Blocklist"'],
    ['on a list that is not active', { keepRemovingInactive: true, keepRemovingEnforced: false }, 'Keep removing: on, but nothing is removed until this list is active again: "Default Blocklist"'],
    ['on while enforcement is off', { keepRemovingEnforced: false }, 'Keep removing: on, but enforcement is off, so nothing is removed · "Default Blocklist"'],
    ['given up on one device', { keepRemovingEnforced: true, keepRemovingGaveUp: 1 }, 'Keep removing: on, gave up on 1 device · "Default Blocklist"'],
    ['given up on many', { keepRemovingEnforced: true, keepRemovingGaveUp: 1200 }, 'Keep removing: on, gave up on 1,200 devices · "Default Blocklist"'],
    ['on the Default Allowlist', { keepRemovingLists: ['Default Allowlist'], keepRemovingEnforced: true }, 'Keep removing: on · "Default Allowlist"'],
    ['on both lists', { keepRemovingLists: ['Default Allowlist', 'Default Blocklist'], keepRemovingEnforced: true }, 'Keep removing: on · "Default Allowlist", "Default Blocklist"'],
    ['on an allowlist that is not active', { keepRemovingLists: ['Default Allowlist'], keepRemovingInactive: true, keepRemovingEnforced: false }, 'Keep removing: on, but nothing is removed until this list is active again: "Default Allowlist"'],
    ['on two lists that are not active', { keepRemovingLists: ['Default Allowlist', 'Default Blocklist'], keepRemovingInactive: true, keepRemovingEnforced: false }, 'Keep removing: on, but nothing is removed until one of these lists is active again: "Default Allowlist", "Default Blocklist"'],
  ])('Keep removing says what is true: %s', async (_name, over, text) => {
    serveSummaries({ Zoom: summary({ keepRemoving: true, ...over }) });
    render(<TitleRemovalStatus row={row()} />);
    expect((await screen.findByTestId('software-title-removal-keep')).textContent).toBe(text);
  });

  describe('while something is under way (every 15 seconds)', () => {
    const onPoll = vi.fn();
    const Page = () => {
      useTitleRemovalPolling(onPoll);
      return <TitleRemovalStatus row={row()} />;
    };
    const setHidden = (hidden: boolean) => Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
    beforeEach(() => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      onPoll.mockReset();
    });
    afterEach(() => {
      setHidden(false);
      vi.useRealTimers();
    });
    const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

    it('reads the line and the list again, keeps the line meanwhile, and stops when nothing is under way', async () => {
      serveSummaries({ Zoom: summary({ activeRunIds: [RUN], counts: { queued: 3, running: 4 } }) });
      render(<Page />);
      await screen.findByText('3 queued');
      expect(onPoll).not.toHaveBeenCalled();

      let answer!: (r: Response) => void;
      fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answer = resolve; }));
      await pass(15_100);
      expect(onPoll).toHaveBeenCalledTimes(1);
      expect(summaryCalls()).toHaveLength(2);
      expect(screen.getByText('3 queued')).toBeInTheDocument();
      answer(json({ data: { [softwareRemovalTitleKey('Zoom', 'Zoom Video')]: summary({ activeRunIds: [RUN], counts: { running: 1, removed: 6 } }) } }));
      await screen.findByText('6 removed');

      serveSummaries({ Zoom: summary({ keepRemoving: true }) });
      await pass(15_000);
      await waitFor(() => expect(screen.queryByText('6 removed')).toBeNull());
      const calls = summaryCalls().length;
      await pass(60_000);
      expect(summaryCalls()).toHaveLength(calls);
    });

    it.each(['queued', 'running', 'waiting'] as const)('an automatic uninstall that is %s counts as under way', async (state) => {
      serveSummaries({ Zoom: summary({ automatic: { [state]: 1 } }) });
      render(<Page />);
      await screen.findByTestId('software-title-removal-automatic');
      await pass(15_100);
      expect(onPoll).toHaveBeenCalledTimes(1);
    });

    it('waits in a hidden tab and while a dialog is open', async () => {
      serveSummaries({ Zoom: summary({ activeRunIds: [RUN], counts: { queued: 3 } }) });
      render(<Page />);
      await screen.findByText('3 queued');
      setHidden(true);
      await pass(30_100);
      setHidden(false);
      fireEvent.click(screen.getByTestId('software-title-removal-stop'));
      await pass(30_000);
      expect(summaryCalls()).toHaveLength(1);
      expect(onPoll).not.toHaveBeenCalled();
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByTestId('software-title-removal-stop-dialog')).toBeNull());
      await pass(15_100);
      expect(onPoll).toHaveBeenCalled();
    });

    it('a read that fails keeps the last counts on the line, with the notice above', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      serveSummaries({ Zoom: summary({ activeRunIds: [RUN], counts: { queued: 3 } }) });
      render(<><TitleRemovalNotice /><Page /></>);
      await screen.findByText('3 queued');
      fetchMock.mockResolvedValueOnce(json({ error: 'boom' }, 500));
      await pass(15_100);
      expect(await screen.findByTestId('software-title-removal-failed')).toBeInTheDocument();
      expect(screen.getByText('3 queued')).toBeInTheDocument();
      expect(knownTitleRemovalSummary(ORG, row())).toBeDefined();
      warn.mockRestore();
    });
  });

  it('the question of Stop removal goes away when the list shows another set of titles', async () => {
    serveSummaries({ Zoom: summary({ activeRunIds: [RUN], counts: { queued: 2 } }) });
    render(<TitleRemovalStatus row={row()} />);
    fireEvent.click(await screen.findByTestId('software-title-removal-stop'));
    expect(screen.getByTestId('software-title-removal-stop-dialog')).toBeInTheDocument();
    act(() => replaceUrl('/software#inventory&sort=name.asc'));
    expect(screen.getByTestId('software-title-removal-stop-dialog')).toBeInTheDocument();
    act(() => replaceUrl('/software#inventory&sort=name.asc&q=zoo'));
    expect(screen.queryByTestId('software-title-removal-stop-dialog')).toBeNull();
  });

  it('Stop removal waits while the rows on screen are not those of the filter', async () => {
    serveSummaries({ Zoom: summary({ activeRunIds: [RUN], counts: { queued: 2 } }) });
    const at = (current: boolean) => (
      <TitleRowsCurrentContext.Provider value={current}><TitleRemovalStatus row={row()} /></TitleRowsCurrentContext.Provider>
    );
    const view = render(at(false));
    const stop = await screen.findByTestId('software-title-removal-stop');
    expect(stop).toHaveAttribute('aria-disabled', 'true');
    expect(stop).toHaveAttribute('title', 'Not available until the list has loaded.');
    fireEvent.click(stop);
    expect(screen.queryByTestId('software-title-removal-stop-dialog')).toBeNull();
    view.rerender(at(true));
    fireEvent.click(screen.getByTestId('software-title-removal-stop'));
    expect(screen.getByTestId('software-title-removal-stop-dialog')).toBeInTheDocument();
  });

  it("Stop removal asks first, then stops the row's active runs and reads the line again", async () => {
    serveSummaries({ Zoom: summary({ activeRunIds: [RUN], counts: { queued: 2 } }) });
    render(<TitleRemovalStatus row={row()} />);
    fireEvent.click(await screen.findByTestId('software-title-removal-stop'));
    expect(screen.getByTestId('software-title-removal-stop-dialog')).toHaveTextContent('Stop the removal of "Zoom"?');

    const stop = vi.fn(async (_url: string, _init: { body: string }) => json({ runs: [{ runId: RUN, cancelled: 2, stopped: true }] }));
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

  it('a refused Stop removal shows the server message and reads the line again', async () => {
    serveSummaries({ Zoom: summary({ activeRunIds: [RUN], counts: { queued: 2 } }) });
    render(<TitleRemovalStatus row={row()} />);
    fireEvent.click(await screen.findByTestId('software-title-removal-stop'));
    const summaries = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init: { body: string }) =>
      url === '/software-inventory/removals/stop' ? json({ error: 'Removal not found' }, 404) : summaries(url, init),
    );
    fireEvent.click(screen.getByTestId('software-title-removal-stop-confirm'));
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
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
