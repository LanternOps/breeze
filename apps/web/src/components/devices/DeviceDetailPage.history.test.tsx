/**
 * Back and Forward between devices. The router ignores an entry without state,
 * so an entry this page leaves without one shows another device than its address.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceDetailPage from './DeviceDetailPage';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(async (url: string) => {
    const id = /^\/devices\/(device-[ab])$/.exec(url)?.[1];
    if (id) return new Response(JSON.stringify({ id, hostname: `host-${id}`, osType: 'linux', status: 'online', orgId: 'org-1' }));
    if (/\/scripts\?output=excerpt$/.test(url)) return new Response(JSON.stringify({ data: [] }));
    return new Response('{}', { status: 404 });
  }),
}));
vi.mock('../../lib/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/permissions')>()),
  usePermissions: () => ({ permissions: [{ resource: '*', action: '*' }], can: () => true }),
}));
vi.mock('../../hooks/useEventStream', () => ({ useEventStream: () => ({ subscribe: () => {}, unsubscribe: () => {} }) }));
vi.mock('../remote/ActiveSessionsBanner', () => ({ default: () => null }));
vi.mock('./DeviceOverviewState', () => ({ default: () => null }));
vi.mock('./DeviceInfoTab', () => ({ default: () => null }));
vi.mock('./DeviceAssetRecord', () => ({ default: () => null }));

// jsdom gives a plain write of the hash `undefined` where a browser gives null.
const entryState = () => window.history.state ?? null;

/** As Astro's router does: an entry without state is not its business, any other one is a navigation. */
let page: ReturnType<typeof render> | undefined;
let routed: string[] = [];
let shown = '';
const show = () => {
  const id = shown.split('/').pop()!;
  const element = <DeviceDetailPage key={id} deviceId={id} />;
  if (page) page.rerender(element);
  else page = render(element);
};
let loading: AbortController | undefined;
let arrive: (() => void) | undefined;
/** Swaps the page of `path` in, unless another step stops the load first. `slow`: only once `arrive` is called. */
const load = async (path: string, { slow = false, loaded = () => {} } = {}) => {
  loading?.abort();
  const own = (loading = new AbortController());
  document.dispatchEvent(Object.assign(new Event('astro:before-preparation'), { signal: own.signal }));
  if (slow) await new Promise<void>((resolve) => { arrive = resolve; });
  if (own.signal.aborted) return;
  loaded();
  shown = path;
  act(show);
  document.dispatchEvent(new Event('astro:after-swap'));
};
let slowSteps = false;
const router = (event: PopStateEvent) => {
  if ((event.state ?? null) === null) return;
  const { pathname } = window.location;
  routed.push(pathname + window.location.hash);
  void load(pathname, { slow: slowSteps && pathname !== shown });
};
/** A link: the address changes when the page has arrived. */
const follow = (path: string, slow = false) =>
  load(path.split('#')[0]!, { slow, loaded: () => history.pushState({ index: 1, scrollX: 0, scrollY: 0 }, '', path) });
const visit = async (path: string) => {
  await follow(path);
  await shows(path.split(/[/#]/)[2]!);
};
/** The events of a write of the hash are queued; let them run. */
const settled = () => act(() => new Promise<void>((resolve) => { setTimeout(resolve, 20); }));
const shows = async (id: string) => {
  await waitFor(() => expect(window.location.pathname).toBe(`/devices/${id}`));
  expect(await screen.findByRole('heading', { level: 1, name: `host-${id}` })).toBeInTheDocument();
};

beforeEach(() => {
  page = undefined;
  routed = [];
  shown = '';
  slowSteps = false;
  loading = arrive = undefined;
  delete (window as { __breezeSamePageHistory?: unknown }).__breezeSamePageHistory;
  // The shipped script every layout loads ahead of the router.
  // eslint-disable-next-line no-new-func -- our own committed file
  new Function(readFileSync(join(process.cwd(), 'public/same-page-history.js'), 'utf8'))();
  window.addEventListener('popstate', router);
});
afterEach(() => {
  window.removeEventListener('popstate', router);
  history.replaceState(null, '', '/');
});

describe('Back to a device shows the device in the address', () => {
  it.each<[name: string, start: string, write: () => Promise<void>, hash: string]>([
    ['All runs', '#scripts', async () => { fireEvent.click(await screen.findByTestId('device-scripts-view-all')); }, '#scripts/view=all'],
    ['Edit details', '', async () => {
      await userEvent.click(screen.getByTestId('device-actions-menu'));
      await userEvent.click(screen.getByRole('menuitem', { name: 'Edit details' }));
    }, '#details'],
  ])('after "%s"', async (_name, start, write, hash) => {
    await visit(`/devices/device-a${start}`);
    await write();
    await waitFor(() => expect(window.location.hash).toBe(hash));
    await settled();
    await visit('/devices/device-b');
    history.back();
    await shows('device-a');
    expect(window.location.hash).toBe(hash);
    history.forward();
    await shows('device-b');
  });

  const openTab = async (tab: string) => {
    fireEvent.click(screen.getByTestId('device-tab-more'));
    fireEvent.click(screen.getByTestId(`device-tab-${tab}`));
    await settled();
  };
  /** B arrives late, if nothing stopped it. */
  const late = async () => {
    await act(async () => arrive?.());
    await settled();
  };

  it.each([['', async () => {}], [' after a tab change on it', () => openTab('scripts')]])(
    'Forward while the other device still loads stays with this one%s',
    async (_name, change) => {
      await visit('/devices/device-b');
      await visit('/devices/device-a');
      await change();
      slowSteps = true;
      const back = async () => { history.back(); await settled(); };
      await back();
      if (window.location.pathname.endsWith('device-a')) await back();
      expect(window.location.pathname).toBe('/devices/device-b');
      expect(arrive).toBeDefined();
      history.forward();
      await settled();
      expect(window.location.pathname).toBe('/devices/device-a');
      await late();
      await shows('device-a');
    },
  );

  it('Back between tabs stops the load of a device that was clicked', async () => {
    await visit('/devices/device-a');
    await openTab('scripts');
    void follow('/devices/device-b', true);
    history.back();
    await settled();
    await late();
    await shows('device-a');
    expect(window.location.hash).toBe('');
  });

  it('Back between tabs is not a navigation', async () => {
    await visit('/devices/device-a');
    await openTab('scripts');
    history.back();
    await settled();
    expect(window.location.hash).toBe('');
    expect(routed).toEqual([]);
  });

  it('a tab click leaves an entry with state at once', async () => {
    await visit('/devices/device-a');
    fireEvent.click(screen.getByTestId('device-tab-more'));
    fireEvent.click(screen.getByTestId('device-tab-scripts'));
    expect(window.location.hash).toBe('#scripts');
    expect(entryState()).toMatchObject({ index: 0 });
  });

  it('any other write of the hash gets state too, and is not a navigation', async () => {
    await visit('/devices/device-a');
    window.location.hash = 'hardware';
    expect(entryState()).toBeNull();
    await waitFor(() => expect(entryState()).toMatchObject({ index: 0 }));
    expect(routed).toEqual([]);
  });

  it('leaves the entry of another page alone', async () => {
    await visit('/devices/device-a');
    history.replaceState(null, '', '/elsewhere');
    window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
    expect(entryState()).toBeNull();
  });
});
