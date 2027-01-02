import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { listSourceFiles, WEB_SRC } from '@/lib/__tests__/uiCoherenceGuard';
import { seedRouterHistoryState } from '@/lib/replaceUrl';
import { Drawer } from './Drawer';
import { ConfirmDialog } from './ConfirmDialog';

/**
 * Below `sm` a drawer covers the page, and Back closes it instead of leaving the
 * page. jsdom has a history with real steps; what Astro's router and a phone
 * make of them is looked at in a browser.
 */
const start = window.matchMedia;
const windowIs = (phone: boolean) => {
  window.matchMedia = ((query: string) => ({ matches: phone && query.includes('max-width'), media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
};
/** History steps of jsdom are tasks. Not in `act`: it would hold back what React does between two of them. */
const react = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
const settled = async () => {
  react.IS_REACT_ACT_ENVIRONMENT = false;
  await new Promise((done) => setTimeout(done, 40));
  react.IS_REACT_ACT_ENVIRONMENT = true;
};
const back = async () => { history.back(); await settled(); };
const here = () => `${location.pathname}${location.hash}`;
const entries = () => history.length;

function Page({ names = ['one'], onClose }: { names?: string[]; onClose?: (name: string) => void }) {
  const [open, setOpen] = useState<string[]>([]);
  return (
    <>
      {names.map((name) => <button key={name} type="button" onClick={() => setOpen([...open, name])}>{name}</button>)}
      <button type="button" onClick={() => setOpen([])}>none</button>
      {names.map((name) => (
        <Drawer key={name} open={open.includes(name)} title={name} dataTestId={name} onClose={() => { if (onClose) onClose(name); else setOpen((now) => now.filter((n) => n !== name)); }}>
          <p>text</p>
        </Drawer>
      ))}
    </>
  );
}
const press = async (name: string) => { act(() => screen.getByText(name, { selector: 'button' }).click()); await settled(); };
const shut = async (name: string) => { act(() => screen.getByTestId(`${name}-close`).click()); await settled(); };

beforeEach(() => {
  windowIs(true);
  history.pushState({ index: 0 }, '', '/before');
  history.pushState({ index: 1 }, '', '/list');
});
afterEach(async () => {
  cleanup();
  await settled();
  window.matchMedia = start;
});

describe('Back on a phone', () => {
  it('closes the drawer and stays on the page; the next one leaves it', async () => {
    render(<Page />);
    await press('one');
    await back();
    expect(screen.queryByTestId('one')).toBeNull();
    expect(here()).toBe('/list');
    await back();
    expect(here()).toBe('/before');
  });

  it('after the close button, the first Back leaves the page', async () => {
    render(<Page />);
    await press('one');
    await shut('one');
    expect(here()).toBe('/list');
    await back();
    expect(here()).toBe('/before');
  });

  it('keeps the address that the page wrote when it closed', async () => {
    history.replaceState(history.state, '', '/list#item');
    function Item() {
      const [open, setOpen] = useState(true);
      return <Drawer open={open} title="item" dataTestId="item" onClose={() => { setOpen(false); history.replaceState(history.state, '', '/list'); }}><p>text</p></Drawer>;
    }
    render(<Item />);
    await settled();
    await shut('item');
    expect(here()).toBe('/list');
    await back();
    expect(here()).toBe('/before');
  });

  // As the lists do that keep their open row in the address (useEdrList, useDeviceDetails).
  it.each([['Back', back], ['the close button', () => shut('item')]])('gives no second entry to a drawer that has one of its page: %s', async (_name, leave) => {
    function Row() {
      const [open, setOpen] = useState(false);
      useEffect(() => {
        const follow = () => setOpen(location.hash === '#item');
        window.addEventListener('hashchange', follow);
        return () => window.removeEventListener('hashchange', follow);
      }, []);
      const close = () => { setOpen(false); history.back(); };
      return (
        <>
          <button type="button" onClick={() => { setOpen(true); history.pushState({ ...history.state, rowOpened: 'item' }, '', '/list#item'); }}>row</button>
          <Drawer open={open} title="item" dataTestId="item" onClose={close}><p>text</p></Drawer>
        </>
      );
    }
    render(<Row />);
    const before = history.length;
    await press('row');
    expect(history.length).toBe(before + 1);
    await leave();
    await settled();
    expect(screen.queryByTestId('item')).toBeNull();
    expect(here()).toBe('/list');
    await back();
    expect(here()).toBe('/before');
  });

  // As ContactsCard: the address opens the drawer, and both opening and closing add an entry.
  // PatchesPage gives the entry its state at once (`seed`).
  it.each([
    ['Back', back, false], ['the close button', () => shut('item'), false],
    ['Back, with a state', back, true], ['the close button, with a state', () => shut('item'), true],
  ])('a drawer whose page writes the address on closing is not opened again: %s', async (_name, leave, seed) => {
    const write = (hash: string) => { location.hash = hash; if (seed) seedRouterHistoryState(); };
    function Contact() {
      const [open, setOpen] = useState(false);
      useEffect(() => {
        const follow = () => setOpen(location.hash === '#item');
        window.addEventListener('hashchange', follow);
        return () => window.removeEventListener('hashchange', follow);
      }, []);
      return (
        <>
          <button type="button" onClick={() => { write('item'); setOpen(true); }}>row</button>
          <Drawer open={open} title="item" dataTestId="item" onClose={() => { setOpen(false); write('list'); }}><p>text</p></Drawer>
        </>
      );
    }
    render(<Contact />);
    await press('row');
    await leave();
    expect(here()).toBe('/list#list');
    await back();
    expect(screen.queryByTestId('item')).toBeNull();
    expect(here()).toBe('/list');
    await back();
    expect(here()).toBe('/before');
  });

  it('a hash that is written while the drawer is open does not close it', async () => {
    render(<Page />);
    await press('one');
    location.hash = 'tab';
    await settled();
    expect(screen.getByTestId('one')).toBeInTheDocument();
    expect(here()).toBe('/list#tab');
  });

  it('closes the upper of two drawers, then the lower one', async () => {
    render(<Page names={['one', 'two']} />);
    await press('one');
    await press('two');
    await back();
    expect(screen.queryByTestId('two')).toBeNull();
    expect(screen.getByTestId('one')).toBeInTheDocument();
    await back();
    expect(screen.queryByTestId('one')).toBeNull();
    expect(here()).toBe('/list');
    await back();
    expect(here()).toBe('/before');
  });

  it('two that close at once take both entries with them', async () => {
    render(<Page names={['one', 'two']} />);
    await press('one');
    await press('two');
    await press('none');
    await back();
    expect(here()).toBe('/before');
  });

  it('a drawer that asks first stays, and Back asks again instead of leaving the page', async () => {
    const asked = vi.fn();
    render(<Page onClose={asked} />);
    await press('one');
    await back();
    await back();
    expect(asked).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('one')).toBeInTheDocument();
    expect(here()).toBe('/list');
  });

  it('does nothing while the drawer may not close, or a question stands over it', async () => {
    const onClose = vi.fn();
    const { rerender } = render(<Drawer open closeDisabled title="t" onClose={onClose}><p>text</p></Drawer>);
    await settled();
    await back();
    rerender(<><Drawer open title="t" onClose={onClose}><p>text</p></Drawer><ConfirmDialog open title="Sure?" message="m" onClose={() => {}} onConfirm={() => {}} /></>);
    await back();
    expect(onClose).not.toHaveBeenCalled();
    expect(here()).toBe('/list');
  });

  it('takes away the entry before the page of a link in the drawer loads', async () => {
    render(<Page />);
    await press('one');
    const load = vi.fn(async () => { expect(history.state).toEqual({ index: 1 }); });
    const event = Object.assign(new Event('astro:before-preparation'), { navigationType: 'push', loader: load, signal: new AbortController().signal });
    document.dispatchEvent(event);
    await event.loader();
    expect(load).toHaveBeenCalledOnce();
    document.dispatchEvent(new Event('astro:after-swap'));
  });

  it('a link that closes the drawer as well goes back once', async () => {
    render(<Page />);
    await press('one');
    act(() => screen.getByTestId('one-close').click());
    await Promise.resolve();
    const load = vi.fn(async () => { expect(history.state).toEqual({ index: 1 }); });
    const event = Object.assign(new Event('astro:before-preparation'), { navigationType: 'push', loader: load, signal: new AbortController().signal });
    document.dispatchEvent(event);
    await event.loader();
    expect(load).toHaveBeenCalledOnce();
    expect(here()).toBe('/list');
    document.dispatchEvent(new Event('astro:after-swap'));
  });

  it('a page that the browser puts back as it was has its entry again', async () => {
    render(<Page />);
    await press('one');
    const event = Object.assign(new Event('astro:before-preparation', { cancelable: true }), { navigationType: 'push', loader: async () => {} });
    document.dispatchEvent(event);
    await event.loader();
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    await back();
    expect(screen.queryByTestId('one')).toBeNull();
    expect(here()).toBe('/list');
  });

  it('a stopped load leaves the drawer with its entry', async () => {
    render(<Page />);
    await press('one');
    const stop = new AbortController();
    const event = Object.assign(new Event('astro:before-preparation'), { navigationType: 'push', loader: async () => {}, signal: stop.signal });
    document.dispatchEvent(event);
    await event.loader();
    stop.abort();
    await settled();
    await back();
    expect(screen.queryByTestId('one')).toBeNull();
    expect(here()).toBe('/list');
  });
});

describe('a reload of a phone page with an open drawer', () => {
  const MARKED = { index: 1, breezeDrawers: [`${location.origin}/list`] };
  const pageLoads = async () => { act(() => { document.dispatchEvent(new Event('astro:page-load')); }); await settled(); };
  /** Waits for a request before it opens what the address names. */
  function Late() {
    const [open, setOpen] = useState(false);
    useEffect(() => {
      const timer = setTimeout(() => setOpen(location.hash === '#item'), 60);
      return () => clearTimeout(timer);
    }, []);
    return <Drawer open={open} title="item" dataTestId="item" onClose={() => { setOpen(false); history.replaceState(history.state, '', '/list'); }}><p>text</p></Drawer>;
  }

  it('keeps the address of a record that is still being read, and adds no second entry for it', async () => {
    history.pushState(MARKED, '', '/list#item');
    const before = entries();
    render(<Late />);
    await pageLoads();
    expect(here()).toBe('/list#item');
    await settled();
    await settled();
    expect(screen.getByTestId('item')).toBeInTheDocument();
    expect(entries()).toBe(before);
    await back();
    expect(screen.queryByTestId('item')).toBeNull();
    expect(here()).toBe('/list');
    await back();
    expect(here()).toBe('/before');
  });

  it('takes away the entry of a drawer that is in no address', async () => {
    history.pushState(MARKED, '', '/list');
    await pageLoads();
    await back();
    expect(here()).toBe('/before');
  });

  it('of two, takes away the entry of the upper one only', async () => {
    history.pushState(MARKED, '', '/list#item');
    history.pushState({ index: 1, breezeDrawers: [`${location.origin}/list`, `${location.origin}/list#item`] }, '', '/list#item');
    render(<Late />);
    await pageLoads();
    await settled();
    await settled();
    expect(screen.getByTestId('item')).toBeInTheDocument();
    await shut('item');
    expect(here()).toBe('/list');
    await back();
    expect(here()).toBe('/before');
  });
});

/** Steps back in the history, but not from a drawer. */
const NO_DRAWER = ['components/tickets/useTicketQueueHash.ts'];

it('the pages that keep an entry of their own mark it in the way that the drawer looks for', () => {
  const wrong: string[] = [];
  let pages = 0;
  for (const file of listSourceFiles(['.ts', '.tsx']).filter((name) => name.startsWith('components/') && !NO_DRAWER.includes(name))) {
    const code = readFileSync(join(WEB_SRC, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    if (!code.includes('history.back()')) continue;
    pages += 1;
    // The names that are set on an entry: `markHistoryEntry({ [NAME]: … })`, `pushUrl(…, { [NAME]: … })`.
    const marks = [...code.matchAll(/\{ \[(\w+)\]: [\w.]+ \}\)/g)]
      .map(([, name]) => code.match(new RegExp(`const ${name} = ["'](\\w+)["']`))?.[1] ?? name!);
    if (marks.length === 0 || marks.some((mark) => !mark.endsWith('Opened'))) wrong.push(`${file}: ${marks.join(', ') || 'no mark'}`);
  }
  expect(pages).toBeGreaterThan(7);
  expect(wrong).toEqual([]);
});

it('in a wide window the history is not touched', async () => {
  windowIs(false);
  const before = entries();
  render(<Page />);
  await press('one');
  expect(entries()).toBe(before);
  await back();
  expect(here()).toBe('/before');
});
