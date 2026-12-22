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
    if (/\/scripts$/.test(url)) return new Response(JSON.stringify({ data: [] }));
    return new Response('{}', { status: 404 });
  }),
}));
vi.mock('../../lib/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/permissions')>()),
  usePermissions: () => ({ permissions: [], can: () => true }),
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
const show = () => {
  const id = window.location.pathname.split('/').pop()!;
  const element = <DeviceDetailPage key={id} deviceId={id} />;
  if (page) page.rerender(element);
  else page = render(element);
};
const router = (event: PopStateEvent) => {
  if ((event.state ?? null) === null) return;
  routed.push(window.location.pathname + window.location.hash);
  act(show);
};
const visit = async (path: string) => {
  history.pushState({ index: 1, scrollX: 0, scrollY: 0 }, '', path);
  act(show);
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
