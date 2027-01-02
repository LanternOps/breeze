// The three forms of the Delivery page: what may be saved, and what happens to unsaved text when the address moves.
import '@/lib/i18n';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../stores/auth', () => ({ useAuthStore: (select: (state: unknown) => unknown) => select({ user: { permissions: [{ resource: 'alerts', action: 'write' }] } }), fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../stores/orgStore', () => {
  const state = { currentOrgId: 'org-1' };
  return { useOrgStore: Object.assign((select?: (s: typeof state) => unknown) => (select ? select(state) : state), { getState: () => state }) };
});
vi.mock('@/hooks/useDefaultOwnerScope', () => ({ useDefaultOwnerScope: () => ({ isPartnerScope: false, defaultOwnerScope: 'organization' }) }));
vi.mock('./AlertsTabStrip', () => ({ default: () => null }));
import { fetchWithAuth } from '../../stores/auth';
import DeliveryPage from './DeliveryPage';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const channel = (type: string, config: object) => ({ id: 'ch-1', orgId: 'org-1', name: 'Ops', type, enabled: true, config, createdAt: '', updatedAt: '' });
const rule = { id: 'r-1', orgId: 'org-1', partnerId: null, name: 'Night shift', priority: 5, enabled: true, isDefault: false, conditions: {}, channelIds: ['ch-1'], escalationPolicyId: null };
const policy = { id: 'ep-1', orgId: 'org-1', partnerId: null, name: 'On-call', steps: [{ delayMinutes: 5, channelIds: ['ch-1'], userIds: [] }] };
/** A stored secret as the API returns it, and a secret that is not set. */
const stored = { redacted: true, hasSecret: true, masked: '********' };
const unset = { ...stored, hasSecret: false };

let channels: unknown[];
beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/alerts/delivery');
  channels = [channel('email', { recipients: ['a@example.com'] })];
  fetchMock.mockImplementation(async (url) => {
    const rail = /rail=(\w+)/.exec(String(url))?.[1];
    if (rail) return json({ data: rail === 'channels' ? channels : rail === 'routing' ? [rule] : rail === 'escalation' ? [policy] : [], inherited: [] });
    if (String(url).includes('/delivery/resolve')) return json({ source: 'none', channelIds: [], skippedChannelIds: [], escalationPolicyId: null, description: { channels: [], escalationPolicy: null, owner: null } });
    return json({ success: true, data: [] });
  });
});
const go = (hash: string) => act(async () => {
  window.history.replaceState(null, '', `/alerts/delivery${hash}`);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
});

describe('a stored channel can be renamed', () => {
  const rename = async (type: string, config: object) => {
    channels = [channel(type, config)];
    window.history.replaceState(null, '', '/alerts/delivery#channel=ch-1');
    render(<DeliveryPage />);
    const drawer = await screen.findByTestId('channel-drawer');
    fireEvent.change(within(drawer).getByDisplayValue('Ops'), { target: { value: 'Ops 2' } });
    return drawer;
  };
  const save = async (drawer: HTMLElement) => {
    fireEvent.click(within(drawer).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(true));
    return JSON.parse(String(fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT')![1]!.body)) as { name: string; config: Record<string, unknown> };
  };

  it.each([
    ['routingKey', { routingKey: stored }],
    ['integrationKey', { integrationKey: stored }],
    ['integrationKey', { routingKey: unset, integrationKey: stored }],
    ['routingKey', { routingKey: stored, integrationKey: stored }],
  ])('PagerDuty: the key in use (%s) stays, and a new key replaces that one', async (name, config) => {
    const drawer = await rename('pagerduty', config);
    const sent = await save(drawer);
    expect(sent.name).toBe('Ops 2');
    expect(sent.config).toMatchObject({ [name]: '********' });
    fetchMock.mockClear();
    await go('#channel=ch-1');
    const again = await screen.findByTestId('channel-drawer');
    fireEvent.change(within(again).getByLabelText('Integration Key'), { target: { value: 'new-key' } });
    const other = name === 'routingKey' ? 'integrationKey' : 'routingKey';
    const { config: next } = await save(again);
    expect(next[name]).toBe('new-key');
    expect(next).not.toHaveProperty(other);
  });

  it.each([
    ['one address as text', { recipients: 'a@example.com' }],
    ['addresses under "to"', { to: ['a@example.com'] }],
  ])('email: %s', async (_name, config) => {
    expect((await save(await rename('email', config))).config).toEqual({ recipients: ['a@example.com'] });
  });

  it('a webhook that signs in with an API key keeps it', async () => {
    const drawer = await rename('webhook', { url: stored, method: 'POST', authType: 'api_key', apiKeyHeader: 'X-Key', apiKeyValue: stored });
    expect(within(drawer).getByDisplayValue('API key')).toBeInTheDocument();
    expect((await save(drawer)).config).toMatchObject({ authType: 'api_key', apiKeyHeader: 'X-Key' });
  });
});

describe('the address moves while a form holds unsaved text', () => {
  const FORMS = [
    ['channel', 'ch-1', 'channel-drawer', 'Ops', 'channel-discard'],
    ['rule', 'r-1', 'routing-rule-drawer', 'Night shift', 'routing-discard'],
    ['escalation', 'ep-1', 'escalation-policy-drawer', 'On-call', 'escalation-discard'],
  ] as const;
  const typeInto = async (key: string, id: string, drawerId: string, name: string) => {
    window.history.replaceState(null, '', `/alerts/delivery#preview/low/all/all&${key}=${id}`);
    render(<DeliveryPage />);
    const drawer = await screen.findByTestId(drawerId);
    fireEvent.change(within(drawer).getByDisplayValue(name), { target: { value: 'Typed' } });
    await act(async () => {});
    return drawer;
  };

  it.each(FORMS)('%s: Back asks, and Cancel keeps the text and the address', async (key, id, drawerId, name, question) => {
    // Two real steps in the history; neither comes from a rule on the page.
    await act(async () => { window.location.hash = '#preview/high/all/all'; });
    await act(async () => { window.location.hash = `#preview/low/all/all&${key}=${id}`; });
    await typeInto(key, id, drawerId, name);
    await act(async () => window.history.back());
    const dialog = await screen.findByTestId(`${question}-dialog`);
    expect(screen.getByDisplayValue('Typed')).toBeInTheDocument();
    fireEvent.click(within(dialog.closest<HTMLElement>('[role="dialog"]')!).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId(`${question}-dialog`)).toBeNull());
    expect(screen.getByDisplayValue('Typed')).toBeInTheDocument();
    expect(window.location.hash).toBe(`#preview/low/all/all&${key}=${id}`);
  });

  it.each(FORMS)('%s: closes once the person agrees, and at once when nothing was typed', async (key, id, drawerId, name, question) => {
    await typeInto(key, id, drawerId, name);
    await go('');
    fireEvent.click(await screen.findByTestId(`${question}-confirm`));
    await waitFor(() => expect(screen.queryByTestId(drawerId)).toBeNull());
    expect(window.location.hash).toBe('');
    await go(`#${key}=${id}`);
    expect(within(await screen.findByTestId(drawerId)).getByDisplayValue(name)).toBeInTheDocument();
    await go('');
    expect(screen.queryByTestId(drawerId)).toBeNull();
    expect(screen.queryByTestId(`${question}-dialog`)).toBeNull();
  });

  it.each(FORMS)('%s: a way off the page asks as well', async (key, id, drawerId, name) => {
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await typeInto(key, id, drawerId, name);
    const leave = new Event('astro:before-preparation', { cancelable: true });
    document.dispatchEvent(leave);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(leave.defaultPrevented).toBe(true);
    ask.mockRestore();
  });

  it('the choice of the preview adds no step to the history', async () => {
    render(<DeliveryPage />);
    await screen.findByTestId('routing-row-r-1');
    const steps = window.history.length;
    fireEvent.change(screen.getByTestId('delivery-preview-severity'), { target: { value: 'low' } });
    expect(window.location.hash).toBe('#preview/low/all/all');
    expect(window.history.length).toBe(steps);
  });
});

describe('a link typed into the address of the open page, then Back', () => {
  type HookWindow = typeof window & { __breezeSamePageHistory?: unknown };
  let router: { loads: number; stop: () => void };
  let browserAsks: number;
  let ask: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    delete (window as HookWindow).__breezeSamePageHistory;
    // Our own committed file: the script that every layout loads before the router.
    // eslint-disable-next-line no-new-func -- executes the trusted file under test
    new Function(readFileSync(join(process.cwd(), 'public/same-page-history.js'), 'utf8'))();
    browserAsks = 0;
    // As Astro's router: a step onto an entry with a state is a navigation, and one that is refused becomes a full load.
    const onPop = (event: PopStateEvent) => {
      if (!event.state) return;
      router.loads += 1;
      if (document.dispatchEvent(new Event('astro:before-preparation', { cancelable: true }))) return;
      if (!window.dispatchEvent(new Event('beforeunload', { cancelable: true }))) browserAsks += 1;
    };
    window.addEventListener('popstate', onPop);
    router = { loads: 0, stop: () => window.removeEventListener('popstate', onPop) };
    ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
  });
  afterEach(() => {
    router.stop();
    // The router's load is over; without it the next test starts in the middle of one.
    document.dispatchEvent(new Event('astro:after-swap'));
    delete (window as HookWindow).__breezeSamePageHistory;
  });

  const typeLinkAndText = async (hash: string, drawerId: string, name: string) => {
    window.history.replaceState({ index: 1, scrollX: 0, scrollY: 0 }, '', '/alerts/delivery');
    render(<DeliveryPage />);
    await screen.findByTestId('routing-row-r-1');
    await act(async () => { window.location.hash = hash; });
    const drawer = await screen.findByTestId(drawerId);
    fireEvent.change(within(drawer).getByDisplayValue(name), { target: { value: 'Typed' } });
    await act(async () => {});
  };

  it.each([
    ['channel', '#channel=ch-1', 'channel-drawer', 'Ops', 'channel-discard'],
    ['rule', '#rule=r-1', 'routing-rule-drawer', 'Night shift', 'routing-discard'],
    ['escalation policy', '#escalation=ep-1', 'escalation-policy-drawer', 'On-call', 'escalation-discard'],
  ])('%s: one question; Cancel keeps the text, and Back is not trapped', async (_what, hash, drawerId, name, question) => {
    await typeLinkAndText(hash, drawerId, name);
    await act(async () => window.history.back());
    const dialog = (await screen.findByTestId(`${question}-dialog`)).closest<HTMLElement>('[role="dialog"]')!;
    expect(ask).not.toHaveBeenCalled();
    expect(browserAsks).toBe(0);
    expect(router.loads).toBe(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(window.location.hash).toBe(hash));
    expect(screen.getByDisplayValue('Typed')).toBeInTheDocument();
    // The next Back leaves the page: the question of the page, once, and yes lets it go.
    ask.mockReturnValue(true);
    window.history.replaceState({ index: 0, scrollX: 0, scrollY: 0 }, '', '/alerts');
    await act(async () => { window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state })); });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(router.loads).toBe(1);
    expect(browserAsks).toBe(0);
  });

  it('closes the form on the first Back once the person agrees', async () => {
    await typeLinkAndText('#channel=ch-1', 'channel-drawer', 'Ops');
    await act(async () => window.history.back());
    fireEvent.click(await screen.findByTestId('channel-discard-confirm'));
    await waitFor(() => expect(screen.queryByTestId('channel-drawer')).toBeNull());
    expect(window.location.hash).toBe('');
    expect(ask).not.toHaveBeenCalled();
    expect(router.loads).toBe(0);
  });
});

describe('a drawer with typed text is closed', () => {
  const DRAWERS = [
    ['a rule', 'rule=r-1', 'routing-rule-drawer', 'Night shift', 'routing-discard'],
    ['an escalation policy', 'escalation=ep-1', 'escalation-policy-drawer', 'On-call', 'escalation-discard'],
    ['a new rule', 'routing-add-rule', 'routing-rule-drawer', '', 'routing-discard'],
    ['a new escalation policy', 'escalation-new', 'escalation-policy-drawer', '', 'escalation-discard'],
    ['the "Everything else" row', 'routing-default-edit', 'routing-rule-drawer', null, 'routing-discard'],
  ] as const;
  const openDrawer = async (how: string, drawerId: string) => {
    const link = how.includes('=');
    window.history.replaceState(null, '', `/alerts/delivery${link ? `#${how}` : ''}`);
    render(<DeliveryPage />);
    if (!link) fireEvent.click(await screen.findByTestId(how));
    return screen.findByTestId(drawerId);
  };
  const change = async (drawer: HTMLElement, name: string | null) => {
    if (name === null) fireEvent.click(within(drawer).getByTestId('routing-rule-channel-ch-1'));
    else fireEvent.change(within(drawer).getByTestId(/^(routing-rule|escalation)-name$/), { target: { value: 'Typed' } });
    await act(async () => {});
  };
  const WAYS = {
    Escape: (drawer: HTMLElement) => fireEvent.keyDown(drawer, { key: 'Escape' }),
    Cancel: (drawer: HTMLElement, id: string) => fireEvent.click(within(drawer).getByTestId(`${id}-cancel`)),
  };

  it.each(DRAWERS.flatMap((row) => (['Escape', 'Cancel'] as const).map((way) => [way, ...row] as const)))(
    '%s in %s asks once; Cancel keeps the text, agreeing closes', async (way, _what, how, drawerId, name, question) => {
      const drawer = await openDrawer(how, drawerId);
      await change(drawer, name);
      WAYS[way](drawer, drawerId);
      const dialog = (await screen.findByTestId(`${question}-dialog`)).closest<HTMLElement>('[role="dialog"]')!;
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByTestId(`${question}-dialog`)).toBeNull());
      if (name === null) expect(within(drawer).getByTestId('routing-rule-channel-ch-1')).toBeChecked();
      else expect(within(drawer).getByDisplayValue('Typed')).toBeInTheDocument();
      WAYS[way](drawer, drawerId);
      fireEvent.click(await screen.findByTestId(`${question}-confirm`));
      await waitFor(() => expect(screen.queryByTestId(drawerId)).toBeNull());
      expect(screen.queryByTestId(`${question}-dialog`)).toBeNull();
      expect(window.location.hash).toBe('');
    });

  it.each(DRAWERS)('%s: closes without a question when nothing was changed', async (_what, how, drawerId, _name, question) => {
    const drawer = await openDrawer(how, drawerId);
    await act(async () => {});
    fireEvent.keyDown(drawer, { key: 'Escape' });
    expect(screen.queryByTestId(drawerId)).toBeNull();
    expect(screen.queryByTestId(`${question}-dialog`)).toBeNull();
  });
});

it.each([
  ['channel', 'channel-link-failed'],
  ['rule', 'routing-link-failed'],
  ['escalation', 'escalation-link-failed'],
])('a link to a %s that is not in the list says so', async (key, testId) => {
  window.history.replaceState(null, '', `/alerts/delivery#${key}=gone`);
  render(<DeliveryPage />);
  expect(await screen.findByTestId(testId)).toHaveTextContent('could not be opened');
  await go('');
  expect(screen.queryByTestId(testId)).toBeNull();
});
