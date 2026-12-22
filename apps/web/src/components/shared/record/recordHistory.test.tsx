/** Back and Forward between two entries of one record stay with it. The router itself runs in a browser only; a listener stands for it. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, render, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, beforeEach, expect, it, vi } from 'vitest';
import { replaceUrl, URL_CHANGE_EVENT } from '@/lib/replaceUrl';
import { RecordHeader } from './RecordHeader';
import { useRecordHash } from './recordTabHash';

const SCRIPT = readFileSync(join(process.cwd(), 'public/same-page-history.js'), 'utf8');
type HookWindow = typeof window & { __breezeSamePageHistory?: unknown };
const router = vi.fn();

/** What the browser does on a step: the address first, then popstate, then hashchange. */
const step = (url: string, state: unknown = { index: 1, scrollX: 0, scrollY: 0 }) =>
  act(() => {
    window.history.replaceState(state, '', url);
    window.dispatchEvent(new PopStateEvent('popstate', { state }));
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });

beforeEach(() => {
  delete (window as HookWindow).__breezeSamePageHistory;
  // Our own committed file read from disk: executes the shipped script under test.
  // eslint-disable-next-line no-new-func -- executes the trusted file under test
  new Function(SCRIPT)();
  window.addEventListener('popstate', router, true);
  router.mockClear();
  window.history.replaceState({ index: 1 }, '', '/things/a');
});
afterEach(() => {
  window.removeEventListener('popstate', router, true);
  document.dispatchEvent(new Event('astro:after-swap')); // no navigation is left under way
});

it('the router does not see the step, and the tab is read from the hash', () => {
  const urlChanged = vi.fn();
  window.addEventListener(URL_CHANGE_EVENT, urlChanged);
  const { result } = renderHook(() => useRecordHash());
  act(() => result.current.openTab('runs'));
  step('/things/a');
  expect(router).not.toHaveBeenCalled();
  expect(result.current.hash).toBe('');
  step('/things/a#runs');
  expect(router).not.toHaveBeenCalled();
  expect(result.current.hash).toBe('runs');
  expect(urlChanged).toHaveBeenCalledTimes(2); // for what mirrors the address
  window.removeEventListener(URL_CHANGE_EVENT, urlChanged);
});

it('puts back the scroll position of the entry, as the router does', () => {
  const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
  renderHook(() => useRecordHash());
  step('/things/a#runs', { index: 1, scrollX: 0, scrollY: 240 });
  expect(scrollTo).toHaveBeenCalledWith({ left: 0, top: 240, behavior: 'instant' });
  scrollTo.mockRestore();
});

it.each([
  ['another page', '/things'],
  ['another record', '/things/b#runs'],
  ['another query', '/things/a?view=2#runs'],
])('a step to %s is left to the router', (_name, url) => {
  renderHook(() => useRecordHash());
  step(url);
  expect(router).toHaveBeenCalledTimes(1);
});

it('follows a page that rewrites its own address', () => {
  renderHook(() => useRecordHash());
  act(() => replaceUrl('/things/a?view=2'));
  step('/things/a?view=2#runs');
  expect(router).not.toHaveBeenCalled();
  step('/things/a#runs');
  expect(router).toHaveBeenCalledTimes(1);
});

it('leaves an entry without state, which the router ignores itself, to everyone', () => {
  renderHook(() => useRecordHash());
  step('/things/a#runs', null);
  expect(router).toHaveBeenCalledTimes(1);
});

it('leaves the step to the router while it is on its way to another page, so that Back stops that', () => {
  renderHook(() => useRecordHash());
  const navigation = new AbortController();
  document.dispatchEvent(Object.assign(new Event('astro:before-preparation'), { signal: navigation.signal }));
  step('/things/a#runs');
  expect(router).toHaveBeenCalledTimes(1);
  navigation.abort(); // what the router does then
  step('/things/a');
  expect(router).toHaveBeenCalledTimes(1);
});

const HEADER = <RecordHeader kind="policy" id="a" record={{}} spec={{ title: 'Baseline', scope: { orgId: null }, actions: [] }} can={() => true} testId="rec" />;
/** The router on its way to another page. */
const leave = (init?: EventInit) => {
  const navigation = new AbortController();
  document.dispatchEvent(Object.assign(new Event('astro:before-preparation', init), { signal: navigation.signal }));
  return navigation;
};

it('a render while the address is already that of the page to come does not make it the record', () => {
  const hook = renderHook(() => useRecordHash());
  const navigation = leave();
  step('/things');
  hook.rerender();
  act(() => void window.dispatchEvent(new Event(URL_CHANGE_EVENT)));
  navigation.abort(); // Forward again: the record stays
  step('/things/a');
  router.mockClear();
  step('/things');
  expect(router).toHaveBeenCalledTimes(1);
});

it('a navigation that was prevented is not under way', () => {
  renderHook(() => useRecordHash());
  const refuse = (event: Event) => event.preventDefault();
  document.addEventListener('astro:before-preparation', refuse);
  leave({ cancelable: true });
  document.removeEventListener('astro:before-preparation', refuse);
  step('/things/a#runs');
  expect(router).not.toHaveBeenCalled();
});

it('a header that mounts during a navigation leaves the step to the router too', () => {
  renderHook(() => useRecordHash());
  leave();
  render(HEADER);
  step('/things/a#runs');
  expect(router).toHaveBeenCalledTimes(1);
});

it('a record that opens after a navigation keeps its own steps', () => {
  const first = renderHook(() => useRecordHash());
  leave();
  first.unmount();
  document.dispatchEvent(new Event('astro:after-swap'));
  renderHook(() => useRecordHash());
  step('/things/a#runs');
  expect(router).not.toHaveBeenCalled();
});

describe('an entry of another page that the router ignored: the record stays under its address', () => {
  const learn = () => act(() => void window.dispatchEvent(new Event(URL_CHANGE_EVENT)));

  it.each([
    ['a render', (hook: { rerender(): void }) => hook.rerender()],
    ['a change of the address', learn],
    ['a header that mounts then', () => void render(HEADER)],
  ])('%s does not make that address the record, and the next step back is the router\'s', (_name, happens) => {
    const hook = renderHook(() => useRecordHash());
    step('/things#x', null);
    happens(hook);
    router.mockClear();
    step('/things');
    expect(router).toHaveBeenCalledTimes(1);
  });

  it('the way forward to the record is a step on it again', () => {
    const hook = renderHook(() => useRecordHash());
    step('/things#x', null);
    hook.rerender();
    router.mockClear();
    step('/things/a');
    expect(router).not.toHaveBeenCalled();
    act(() => replaceUrl('/things/a?view=2')); // and its address is learned again
    step('/things/a?view=2#runs');
    expect(router).not.toHaveBeenCalled();
  });
});

describe('a step while the router loads another record', () => {
  it.each([
    ['', '/things/a'],
    [' after a tab change', '/things/a#runs'],
  ])('Back to it, then Forward before it arrives, reaches the router, and the record keeps its own steps%s', (_name, forward) => {
    const hook = renderHook(() => useRecordHash());
    if (forward.endsWith('#runs')) act(() => hook.result.current.openTab('runs'));
    step('/things/b');
    const load = leave();
    hook.rerender();
    router.mockClear();
    step(forward);
    expect(router).toHaveBeenCalledTimes(1); // it stops the load
    load.abort();
    hook.rerender();
    router.mockClear();
    step('/things/a#devices');
    expect(router).not.toHaveBeenCalled();
    step('/things/b');
    expect(router).toHaveBeenCalledTimes(1);
  });

  it('Back between two tabs after a click on the other record reaches the router, which stops the load', () => {
    const hook = renderHook(() => useRecordHash());
    act(() => hook.result.current.openTab('runs'));
    const load = leave();
    step('/things/a');
    expect(router).toHaveBeenCalledTimes(1);
    expect(hook.result.current.hash).toBe('');
    load.abort();
    step('/things/a#runs');
    expect(router).toHaveBeenCalledTimes(1);
  });
});

it('ends with the page', () => {
  renderHook(() => useRecordHash()).unmount();
  step('/things/a#runs');
  expect(router).toHaveBeenCalledTimes(1);
});

describe('an entry without router state, which the router would skip on the way back', () => {
  const header = () =>
    render(<RecordHeader kind="policy" id="a" record={{}} spec={{ title: 'Baseline', scope: { orgId: null }, actions: [] }} can={() => true} testId="rec" />);

  it.each([
    ['a page that keeps its tab in the hash', () => void renderHook(() => useRecordHash())],
    ['a page that has only the header of the layout', () => void header()],
  ])('gets it after a raw hash write on %s', async (_name, mount) => {
    mount();
    window.location.hash = '#runs';
    expect(window.history.state ?? null).toBeNull(); // jsdom: undefined
    await waitFor(() => expect(window.history.state ?? null).not.toBeNull());
    expect(window.history.state).toHaveProperty('index');
    expect(window.location.hash).toBe('#runs');
  });

  it('gets it before the router leaves the page, whoever pushed it', () => {
    header();
    window.history.pushState(null, '', '/things/a#runs');
    document.dispatchEvent(new Event('astro:before-preparation'));
    expect(window.history.state).toHaveProperty('index');
  });

  it('gets it when the hash was written before the page was there', () => {
    window.history.replaceState(null, '', '/things/a#runs');
    header();
    expect(window.history.state).toHaveProperty('index');
  });

  it('an entry that has a state keeps it', async () => {
    header();
    window.history.replaceState({ index: 7, mark: 'x' }, '');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    expect(window.history.state).toEqual({ index: 7, mark: 'x' });
  });
});

it('a page that has only the header keeps its steps, also after its address was written without an event', () => {
  const spec = { title: 'Baseline', scope: { orgId: null }, actions: [] };
  const header = <RecordHeader kind="policy" id="a" record={{}} spec={spec} can={() => true} testId="rec" />;
  const view = render(header);
  window.history.replaceState({ index: 1 }, '', '/things/created');
  view.rerender(<RecordHeader kind="policy" id="a" record={{}} spec={{ ...spec }} can={() => true} testId="rec" />);
  step('/things/created#runs');
  expect(router).not.toHaveBeenCalled();
});
