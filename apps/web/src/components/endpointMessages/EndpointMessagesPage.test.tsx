import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { LOCALE_STORAGE_KEY } from '@/lib/appearance';
import { i18n } from '@/lib/i18n';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import EndpointMessagesPage from './EndpointMessagesPage';
import { fetchWithAuth } from '@/stores/auth';
import { ActionError, runAction } from '@/lib/runAction';
import { useOrgStore } from '@/stores/orgStore';

const scrollWithinNearest = vi.hoisted(() => vi.fn<typeof import('@/lib/scrollWithin').scrollWithinNearest>(() => true));
vi.mock('@/lib/scrollWithin', () => ({ scrollWithinNearest }));

const granted = vi.hoisted(() => new Set<string>());

vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => granted.has(`${r}:${a}`) }),
}));

vi.mock('@/stores/auth', async () => {
  const actual = await vi.importActual<typeof import('@/stores/auth')>('@/stores/auth');
  return { ...actual, fetchWithAuth: vi.fn() };
});

vi.mock('@/lib/runAction', async () => {
  const actual = await vi.importActual<typeof import('@/lib/runAction')>('@/lib/runAction');
  return {
    ...actual,
    runAction: vi.fn(async (opts: { request: () => Promise<Response> }) => {
      const res = await opts.request();
      const data = await res.json();
      if (!res.ok) throw new actual.ActionError('failed', res.status, undefined, data);
      return data;
    }),
  };
});

const fetchMock = vi.mocked(fetchWithAuth);
const runActionMock = vi.mocked(runAction);

const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function item(over: Record<string, unknown> = {}) {
  return {
    id: 'm1', orgId: 'o1', batchId: 'b1', title: 'Reboot tonight', severity: 'warning', requiresAck: false,
    createdBy: 'u1', createdAt: '2026-10-10T10:00:00.000Z', expiresAt: '2026-10-11T10:00:00.000Z',
    retractedAt: null, bodyPurged: false, aiInitiated: false, resendOfId: null, deviceCount: 3,
    statusCounts: { displayed: 1, failed: 1, expired: 1 }, retractOpen: 0, ...over,
  };
}

function delivery(over: Record<string, unknown> = {}) {
  return {
    id: 'd1', deviceId: 'dev1', hostname: 'host-1', siteId: 's1', status: 'displayed', surface: 'assist',
    errorCode: null, deliveredAt: '2026-10-10T10:01:00.000Z', displayedAt: '2026-10-10T10:02:00.000Z',
    acknowledgedAt: null, dismissedAt: null, retractedAt: null, retractState: null,
    receipts: [{ sessionUsername: 'alice', eventType: 'displayed', occurredAt: '2026-10-10T10:02:00.000Z' }], ...over,
  };
}

function detail(over: Record<string, unknown> = {}) {
  return {
    ...item(), body: 'Please save your work.',
    deliveries: [
      delivery(),
      delivery({ id: 'd2', deviceId: 'dev2', hostname: 'host-2', status: 'failed', surface: null, errorCode: 'agent_unsupported', receipts: [] }),
      delivery({ id: 'd3', deviceId: 'dev3', hostname: 'host-3', status: 'expired', receipts: [] }),
    ],
    ...over,
  };
}

function route(map: Record<string, () => Response>) {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url}`;
    const hit = Object.entries(map).find(([k]) => key.startsWith(k));
    if (!hit) throw new Error(`unexpected request ${key}`);
    return hit[1]();
  });
}

describe('EndpointMessagesPage', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    runActionMock.mockClear();
    granted.clear();
    granted.add('endpoint_messages:read');
    granted.add('endpoint_messages:send');
    window.history.replaceState(null, '', '/endpoint-messages');
  });

  it('writes the date of a message in the format of the console', async () => {
    route({ 'GET /endpoint-messages?': () => json({ items: [item()], nextCursor: null }) });
    window.localStorage.setItem(LOCALE_STORAGE_KEY, 'de-DE');
    await act(() => i18n.changeLanguage('de-DE'));
    try {
      render(<EndpointMessagesPage />);
      expect(await screen.findByTestId('endpoint-message-row-m1')).toHaveTextContent('10.10.2026');
    } finally {
      window.localStorage.removeItem(LOCALE_STORAGE_KEY); await act(() => i18n.changeLanguage('en'));
    }
  });

  it('lists batches with severity, device count, status summary and badges; purged title is a placeholder', async () => {
    route({
      'GET /endpoint-messages?': () =>
        json({
          items: [
            item(),
            item({ id: 'm2', title: null, bodyPurged: true, retractedAt: '2026-10-10T12:00:00.000Z', aiInitiated: true, statusCounts: { retracted: 3 } }),
          ],
          nextCursor: null,
        }),
    });
    render(<EndpointMessagesPage />);
    const first = await screen.findByTestId('endpoint-message-row-m1');
    expect(first.textContent).toContain('Reboot tonight');
    expect(first.textContent).toContain('Warning');
    expect(first.textContent).toContain('Devices: 3');
    expect(first.textContent).toContain('Failed 1');
    const second = screen.getByTestId('endpoint-message-row-m2');
    expect(second.textContent).toContain('(content removed)');
    expect(within(second).getByText('Retracted')).toBeTruthy();
    expect(within(second).getByText('AI')).toBeTruthy();
    expect(screen.queryByTestId('endpoint-message-load-more')).toBeNull();
  });

  it('pages with nextCursor', async () => {
    route({
      'GET /endpoint-messages?limit=50&cursor=c1': () => json({ items: [item({ id: 'm9', title: 'Second page' })], nextCursor: null }),
      'GET /endpoint-messages?': () => json({ items: [item()], nextCursor: 'c1' }),
    });
    render(<EndpointMessagesPage />);
    await userEvent.click(await screen.findByTestId('endpoint-message-load-more'));
    await screen.findByTestId('endpoint-message-row-m9');
    expect(screen.getByTestId('endpoint-message-row-m1')).toBeTruthy();
  });

  it('selecting a batch writes it to the hash and shows body plus the per-device table', async () => {
    route({
      'GET /endpoint-messages/m1': () => json(detail()),
      'GET /endpoint-messages?': () => json({ items: [item()], nextCursor: null }),
    });
    render(<EndpointMessagesPage />);
    await userEvent.click(await screen.findByTestId('endpoint-message-row-m1'));
    expect(window.location.hash).toBe('#m1');
    await screen.findByTestId('endpoint-message-body');
    expect(screen.getByTestId('endpoint-message-body').textContent).toBe('Please save your work.');
    const row = screen.getByTestId('endpoint-delivery-row-d1');
    expect(row.textContent).toContain('host-1');
    expect(row.textContent).toContain('Displayed');
    expect(row.textContent).toContain('Assist card');
    expect(row.textContent).toContain('alice');
    expect(screen.getByTestId('endpoint-delivery-row-d2').textContent).toContain('The agent on this device does not support messages yet.');
  });

  it('opens the batch named in the hash on load, and shows a purge notice for purged bodies', async () => {
    window.history.replaceState(null, '', '/endpoint-messages#m1');
    route({
      'GET /endpoint-messages/m1': () => json(detail({ title: null, body: null, bodyPurged: true })),
      'GET /endpoint-messages?': () => json({ items: [item({ title: null, bodyPurged: true })], nextCursor: null }),
    });
    render(<EndpointMessagesPage />);
    await screen.findByTestId('endpoint-message-purged');
    expect(screen.queryByTestId('endpoint-message-body')).toBeNull();
    expect(screen.queryByTestId('endpoint-message-resend')).toBeNull();
  });

  it('retract asks for confirmation, then POSTs through runAction and refreshes the detail', async () => {
    window.history.replaceState(null, '', '/endpoint-messages#m1');
    let retracted = false;
    route({
      'POST /endpoint-messages/m1/retract': () => {
        retracted = true;
        return json({ id: 'm1', retractedAt: '2026-10-10T13:00:00.000Z', alreadyRetracted: false, results: [{ deviceId: 'dev1', status: 'retracted', via: 'command' }] });
      },
      'GET /endpoint-messages/m1': () => json(detail(retracted ? { retractedAt: '2026-10-10T13:00:00.000Z' } : {})),
      'GET /endpoint-messages?': () => json({ items: [item()], nextCursor: null }),
    });
    render(<EndpointMessagesPage />);
    await userEvent.click(await screen.findByTestId('endpoint-message-retract'));
    expect(retracted).toBe(false);
    expect(runActionMock).not.toHaveBeenCalled();
    await userEvent.click(await screen.findByTestId('endpoint-message-retract-confirm'));
    await waitFor(() => expect(runActionMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByTestId('endpoint-message-retract')).toBeNull());
  });

  it('hides Retract when already retracted', async () => {
    window.history.replaceState(null, '', '/endpoint-messages#m1');
    route({
      'GET /endpoint-messages/m1': () => json(detail({ retractedAt: '2026-10-10T13:00:00.000Z' })),
      'GET /endpoint-messages?': () => json({ items: [item()], nextCursor: null }),
    });
    render(<EndpointMessagesPage />);
    await screen.findByTestId('endpoint-message-body');
    expect(screen.queryByTestId('endpoint-message-retract')).toBeNull();
    expect(screen.queryByTestId('endpoint-message-resend')).toBeNull();
  });

  it('resend posts a fresh uuid through runAction and only shows with failed/expired devices', async () => {
    window.history.replaceState(null, '', '/endpoint-messages#m1');
    route({
      'POST /endpoint-messages/m1/resend': () => json({ batchId: 'b2', deviceCount: 2, results: [] }),
      'GET /endpoint-messages/m1': () => json(detail()),
      'GET /endpoint-messages?': () => json({ items: [item()], nextCursor: null }),
    });
    render(<EndpointMessagesPage />);
    await userEvent.click(await screen.findByTestId('endpoint-message-resend'));
    await waitFor(() => expect(runActionMock).toHaveBeenCalledTimes(1));
    const call = fetchMock.mock.calls.find(([u]) => u === '/endpoint-messages/m1/resend')!;
    expect(JSON.parse(String((call[1] as RequestInit).body)).messageId).toMatch(UUID);
  });

  it('hides Resend when nothing failed or expired', async () => {
    window.history.replaceState(null, '', '/endpoint-messages#m1');
    route({
      'GET /endpoint-messages/m1': () => json(detail({ deliveries: [delivery()], statusCounts: { displayed: 1 } })),
      'GET /endpoint-messages?': () => json({ items: [item({ statusCounts: { displayed: 1 } })], nextCursor: null }),
    });
    render(<EndpointMessagesPage />);
    await screen.findByTestId('endpoint-message-retract');
    expect(screen.queryByTestId('endpoint-message-resend')).toBeNull();
  });

  it('hides the action buttons without endpoint_messages:send', async () => {
    granted.delete('endpoint_messages:send');
    window.history.replaceState(null, '', '/endpoint-messages#m1');
    route({
      'GET /endpoint-messages/m1': () => json(detail()),
      'GET /endpoint-messages?': () => json({ items: [item()], nextCursor: null }),
    });
    render(<EndpointMessagesPage />);
    await screen.findByTestId('endpoint-message-body');
    expect(screen.queryByTestId('endpoint-message-retract')).toBeNull();
    expect(screen.queryByTestId('endpoint-message-resend')).toBeNull();
  });

  it('a refused list says "Access denied" for the page, without Retry', async () => {
    route({ 'GET /endpoint-messages?': () => json({ error: 'Forbidden' }, 403) });
    render(<EndpointMessagesPage />);
    expect(await screen.findByTestId('endpoint-messages-no-access')).toHaveTextContent('Access denied');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('any other failure of the list has Retry, which reads again', async () => {
    let status = 500;
    route({ 'GET /endpoint-messages?': () => json({ items: [item()], nextCursor: null }, status) });
    render(<EndpointMessagesPage />);
    const retry = await screen.findByTestId('endpoint-messages-error-retry');
    status = 200;
    await userEvent.click(retry);
    expect(await screen.findByTestId('endpoint-message-row-m1')).toBeInTheDocument();
    expect(screen.queryByTestId('endpoint-messages-error')).toBeNull();
  });

  it.each([[403, 'Access denied', 0], [500, 'could not', 1]])('a message whose read answers %i', async (status, words, retries) => {
    window.history.replaceState(null, '', '/endpoint-messages#m1');
    route({
      'GET /endpoint-messages/m1': () => json({}, status),
      'GET /endpoint-messages?': () => json({ items: [item()], nextCursor: null }),
    });
    render(<EndpointMessagesPage />);
    expect(await screen.findByTestId('endpoint-message-error')).toHaveTextContent(new RegExp(words, 'i'));
    expect(screen.queryAllByTestId('endpoint-message-error-retry')).toHaveLength(retries);
  });

  it('shows a no-access notice and makes no requests without endpoint_messages:read', async () => {
    granted.clear();
    render(<EndpointMessagesPage />);
    expect(await screen.findByTestId('endpoint-messages-no-access')).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe('says "retracted" only when the device answered', () => {
    const AT = '2026-10-10T13:00:00.000Z';
    const show = (over: Record<string, unknown>) => {
      window.history.replaceState(null, '', '/endpoint-messages#m1');
      const m = { retractedAt: AT, ...over };
      route({
        'GET /endpoint-messages/m1': () => json(detail(m)),
        'GET /endpoint-messages?': () => json({ items: [item(m)], nextCursor: null }),
      });
      render(<EndpointMessagesPage />);
      return screen.findByTestId('endpoint-message-detail');
    };
    const gone = (retractState: string, over: Record<string, unknown> = {}) =>
      delivery({ status: 'retracted', retractedAt: AT, retractState, ...over });

    it.each([
      ['confirmed', 0, 'Retracted'],
      ['waiting', 1, 'Retract sent, no answer yet'],
      ['failed', 1, 'Retract failed'],
      ['unknown', 1, 'Retract sent, answer not known'],
    ])('a %s retract', async (state, retractOpen, text) => {
      const view = await show({ statusCounts: { retracted: 1 }, retractOpen, deliveries: [gone(state, { errorCode: state === 'failed' ? 'retract_failed' : null })] });
      const cells = within(within(view).getByTestId('endpoint-delivery-row-d1')).getAllByRole('cell');
      expect(cells[1]!.textContent).toBe(text);
      expect(view).not.toHaveTextContent('retract_failed');
      const badge = retractOpen === 0 ? 'Retracted' : 'Retract requested';
      expect(within(view).getByTestId('endpoint-message-retract-badge').textContent).toBe(badge);
      expect(within(screen.getByTestId('endpoint-message-row-m1')).getByTestId('endpoint-message-retract-badge').textContent).toBe(badge);
      if (state === 'failed') expect(cells[3]).toHaveTextContent('It may still be on screen');
    });

    it('counts the confirmed and the unconfirmed apart', async () => {
      const view = await show({ statusCounts: { retracted: 3, failed: 1 }, retractOpen: 2, deliveries: [gone('confirmed')] });
      expect(within(view).getByText('Retracted 1 · Retract not confirmed 2 · Failed 1')).toBeInTheDocument();
    });

    it('a device that still shows the message keeps the badge from saying "Retracted"', async () => {
      const view = await show({ statusCounts: { retracted: 1, displayed: 1 }, retractOpen: 0, deliveries: [gone('confirmed')] });
      expect(within(view).getByTestId('endpoint-message-retract-badge').textContent).toBe('Retract requested');
    });

    it.each([
      [[{ via: 'command' }, { via: 'cancelled' }], /^Retract sent\. Devices that have not answered yet: 1\.$/],
      [[{ via: 'cancelled' }, { via: 'not_sent' }], /^Message retracted\.$/],
      [[{ via: 'command' }, { status: 'failed', errorCode: 'agent_unsupported' }], /not answered yet: 1\..*could not be updated: 1\./],
      [[{ status: 'failed', errorCode: 'agent_unsupported' }], /1/],
    ])('the notice after %j', async (results, text) => {
      window.history.replaceState(null, '', '/endpoint-messages#m1');
      const answer = { id: 'm1', retractedAt: AT, alreadyRetracted: false, results: results.map((r, i) => ({ deviceId: `dev${i}`, status: 'retracted', ...r })) };
      route({
        'POST /endpoint-messages/m1/retract': () => json(answer),
        'GET /endpoint-messages/m1': () => json(detail()),
        'GET /endpoint-messages?': () => json({ items: [item()], nextCursor: null }),
      });
      render(<EndpointMessagesPage />);
      await userEvent.click(await screen.findByTestId('endpoint-message-retract'));
      await userEvent.click(await screen.findByTestId('endpoint-message-retract-confirm'));
      await waitFor(() => expect(runActionMock).toHaveBeenCalled());
      const { successMessage } = runActionMock.mock.calls.at(-1)![0] as unknown as { successMessage: (d: unknown) => string };
      expect(successMessage(answer)).toMatch(text);
    });
  });
});

describe('EndpointMessagesPage organizations and refusals', () => {
  const ORGS = [{ id: 'o1', name: 'First Customer' }, { id: 'o2', name: 'Second Customer' }];

  beforeEach(() => {
    fetchMock.mockReset();
    runActionMock.mockClear();
    granted.clear();
    granted.add('endpoint_messages:read');
    granted.add('endpoint_messages:send');
    window.history.replaceState(null, '', '/endpoint-messages');
    route({
      'GET /endpoint-messages/m1': () => json(detail()),
      'GET /endpoint-messages?': () => json({ items: [item(), item({ id: 'm2', orgId: 'o2' })], nextCursor: null }),
    });
  });
  afterEach(() => { useOrgStore.setState({ currentOrgId: null, allOrgs: false, organizations: [] }); });

  it('names the organization of each message with all organizations in view', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: ORGS as never });
    render(<EndpointMessagesPage />);
    expect(await screen.findByTestId('endpoint-message-row-m1')).toHaveTextContent('First Customer');
    expect(screen.getByTestId('endpoint-message-row-m2')).toHaveTextContent('Second Customer');
    await userEvent.click(screen.getByTestId('endpoint-message-row-m1'));
    expect(await screen.findByTestId('endpoint-message-detail')).toHaveTextContent('First Customer');
  });

  it('does not repeat the organization when only that one is in view', async () => {
    useOrgStore.setState({ currentOrgId: 'o1', allOrgs: false, organizations: ORGS as never });
    render(<EndpointMessagesPage />);
    await userEvent.click(await screen.findByTestId('endpoint-message-row-m1'));
    await screen.findByTestId('endpoint-message-detail');
    expect(screen.queryByText('First Customer')).toBeNull();
  });

  it.each([
    ['endpoint-message-resend', 'nothing_to_resend', 'No failed or expired devices to resend to.'],
    ['endpoint-message-resend', 'feature_disabled', 'Endpoint messaging is not enabled for this organization.'],
    ['endpoint-message-resend', 'rate_limited', 'Too many messages sent recently. Try again later.'],
    ['endpoint-message-resend', 'not_found', 'This message was not found.'],
    ['endpoint-message-retract', 'site_restricted', 'This message went to devices at sites that you cannot access, so you cannot retract it.'],
    ['endpoint-message-retract', 'not_found', 'This message was not found.'],
  ])('%s: a refusal with %s is told in words', async (button, code, words) => {
    runActionMock.mockRejectedValueOnce(new ActionError('refused', 400, undefined, { error: code }));
    render(<EndpointMessagesPage />);
    await userEvent.click(await screen.findByTestId('endpoint-message-row-m1'));
    await userEvent.click(await screen.findByTestId(button));
    if (button.endsWith('retract')) await userEvent.click(await screen.findByTestId('endpoint-message-retract-confirm'));
    await waitFor(() => expect(runActionMock).toHaveBeenCalled());
    const { friendly } = runActionMock.mock.calls[0]![0] as { friendly?: (code: string) => string | undefined };
    expect(friendly?.(code)).toBe(words);
    expect(friendly?.('a_code_of_a_newer_server')).toBeUndefined();
  });
});

describe('EndpointMessagesPage below lg, where the message stands under the list', () => {
  let wide = false;
  /** Answers of `GET /endpoint-messages/<id>` that the test holds back. */
  let answers: Record<string, (body: Response) => void>;

  beforeEach(() => {
    wide = false;
    answers = {};
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(min-width: 1024px)' && wide, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    fetchMock.mockReset();
    scrollWithinNearest.mockClear();
    granted.clear();
    granted.add('endpoint_messages:read');
    window.history.replaceState(null, '', '/endpoint-messages');
    fetchMock.mockImplementation(async (url: string) => {
      const id = /^\/endpoint-messages\/(\w+)$/.exec(url)?.[1];
      if (id) return new Promise<Response>((resolve) => { answers[id] = resolve; });
      return json({ items: [item(), item({ id: 'm2', title: 'Second' })], nextCursor: null });
    });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  const press = async (id: string) => userEvent.click(await screen.findByTestId(`endpoint-message-row-${id}`));
  const answer = (id: string, body: Response) => act(async () => answers[id]!(body));
  const message = () => screen.getByTestId('endpoint-message-shown');

  it('brings the pressed message into view and gives it the focus, and "Back to the list" leads back', async () => {
    render(<EndpointMessagesPage />);
    await press('m1');
    // At once, so that a slow answer does not look like nothing happened.
    expect(scrollWithinNearest).toHaveBeenLastCalledWith(message(), { block: 'start' });
    await answer('m1', json(detail()));
    expect(screen.getByTestId('endpoint-message-detail')).toBeInTheDocument();
    expect(scrollWithinNearest).toHaveBeenCalledTimes(2);
    expect(message()).toHaveFocus();
    expect(message()).toHaveAccessibleName('Reboot tonight');
    await userEvent.click(screen.getByRole('button', { name: 'Back to the list' }));
    const row = screen.getByTestId('endpoint-message-row-m1');
    expect(row).toHaveFocus();
    expect(scrollWithinNearest).toHaveBeenLastCalledWith(row);
    // The same message again: nothing is read, and it is shown all the same.
    await press('m1');
    expect(message()).toHaveFocus();
  });

  it('a late answer leaves a person alone who went back or somewhere else', async () => {
    render(<EndpointMessagesPage />);
    await press('m1');
    await userEvent.click(screen.getByRole('button', { name: 'Back to the list' }));
    scrollWithinNearest.mockClear();
    await answer('m1', json(detail()));
    expect(screen.getByTestId('endpoint-message-row-m1')).toHaveFocus();
    expect(scrollWithinNearest).not.toHaveBeenCalled();

    await press('m2');
    scrollWithinNearest.mockClear();
    act(() => screen.getByTestId('endpoint-message-row-m1').focus());
    await answer('m2', json(detail({ id: 'm2', title: 'Second' })));
    expect(screen.getByTestId('endpoint-message-row-m1')).toHaveFocus();
    expect(scrollWithinNearest).not.toHaveBeenCalled();
  });

  it.each(['wheel', 'touchMove'] as const)('a late answer leaves a person alone who scrolled away (%s)', async (scrolled) => {
    render(<EndpointMessagesPage />);
    await press('m1');
    scrollWithinNearest.mockClear();
    fireEvent[scrolled](screen.getByTestId('endpoint-message-row-m1'));
    await answer('m1', json(detail()));
    expect(screen.getByTestId('endpoint-message-detail')).toBeInTheDocument();
    expect(scrollWithinNearest).not.toHaveBeenCalled();
    expect(message()).not.toHaveFocus();
  });

  it('Back to another address before the answer leads nowhere', async () => {
    render(<EndpointMessagesPage />);
    await press('m1');
    scrollWithinNearest.mockClear();
    act(() => {
      window.history.replaceState(null, '', '/endpoint-messages');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(screen.queryByTestId('endpoint-message-back')).toBeNull();
    expect(scrollWithinNearest).not.toHaveBeenCalled();
    expect(message()).not.toHaveFocus();
  });

  it('"Back to the list" also leads to a list without that message', async () => {
    window.history.replaceState(null, '', '/endpoint-messages#m9');
    render(<EndpointMessagesPage />);
    await screen.findByTestId('endpoint-message-row-m1');
    await userEvent.click(screen.getByRole('button', { name: 'Back to the list' }));
    const list = screen.getByTestId('endpoint-message-list');
    expect(list).toHaveFocus();
    expect(scrollWithinNearest).toHaveBeenLastCalledWith(list, { block: 'start' });
    // jsdom has no layout: without this track the longest title makes the list wider than the window.
    expect(list.parentElement).toHaveClass('grid-cols-[minmax(0,1fr)]');
  });

  it.each([['could not be read', 500, 'Could not load this message.'], ['is not there any more', 404, 'This message was not found.']])('also for a message that %s', async (_what, status, name) => {
    render(<EndpointMessagesPage />);
    await press('m1');
    await answer('m1', json({}, status));
    expect(message()).toHaveFocus();
    expect(message()).toHaveAccessibleName(name);
  });

  it('opened from its address, or beside the list, nothing moves', async () => {
    window.history.replaceState(null, '', '/endpoint-messages#m1');
    const { unmount } = render(<EndpointMessagesPage />);
    await waitFor(() => expect(answers.m1).toBeDefined());
    await answer('m1', json(detail()));
    expect(document.body).toHaveFocus();
    unmount();

    wide = true;
    render(<EndpointMessagesPage />);
    await press('m2');
    await answer('m2', json(detail({ id: 'm2' })));
    expect(screen.getByTestId('endpoint-message-row-m2')).toHaveFocus();
    expect(scrollWithinNearest).not.toHaveBeenCalled();
  });
});
