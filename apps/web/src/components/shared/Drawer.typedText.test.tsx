import '@/lib/i18n';
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';

// As every page does: before the modules that listen to the history.
await vi.hoisted(async () => {
  const { readFileSync } = await import('node:fs');
  // eslint-disable-next-line no-new-func -- executes our own committed file
  new Function(readFileSync(`${process.cwd()}/public/same-page-history.js`, 'utf8'))();
  // jsdom has no Navigation API. By it the drawer knows that the page has just added an entry.
  Object.assign(window, { navigation: Object.assign(new EventTarget(), { currentEntry: null, entries: () => [] }) });
});
import { replaceUrl, seedRouterHistoryState } from '@/lib/replaceUrl';
import { useHashState } from '@/lib/useHashState';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { Dialog } from './Dialog';
import { Drawer } from './Drawer';
import { arriveAt, historySettled, onPhone } from './historyTestKit';

const openRecord = () => {
  const from = { url: window.location.href };
  window.location.hash = 'finding=1';
  seedRouterHistoryState();
  (window as unknown as { navigation: EventTarget }).navigation.dispatchEvent(Object.assign(new Event('currententrychange'), { navigationType: 'push', from }));
};

/**
 * Typed text in a drawer whose record is in the address, on a phone: the
 * question before text is lost (`lib/unsavedWork.ts`) and the drawer's entry in
 * the history (`drawerBack.ts`) together, both as they are.
 */
function Findings() {
  const [open, setOpen] = useHashState<boolean>(false, (hash) => hash.replace('#', '') === 'finding=1');
  const [note, setNote] = useState('');
  const close = () => { setOpen(false); setNote(''); replaceUrl('/fleet#findings'); };
  const { requestClose, discardDialog } = useDiscardGuard({ dirty: open && note !== '', onClose: () => setNote('') });
  return (
    <>
      <button type="button" onClick={() => { setOpen(true); openRecord(); }}>row</button>
      <Drawer open={open} title="finding" dataTestId="finding" onClose={close}>
        <a href="/organizations/1" onClick={(event) => event.preventDefault()}>organization</a>
        <Dialog open={open} title="dismiss" onClose={requestClose}><input aria-label="note" value={note} onChange={(event) => setNote(event.target.value)} /></Dialog>
      </Drawer>
      {discardDialog}
    </>
  );
}

let wide: () => void;
let confirm: MockInstance<typeof window.confirm>;
const load = vi.fn<() => Promise<void>>();
/** A press on the link, and what the router makes of it when nobody held the press. */
const pressLink = async () => {
  const link = screen.getByText('organization');
  let held = true;
  link.addEventListener('click', () => { held = false; }, { once: true });
  fireEvent.click(link);
  if (held) return;
  const event = Object.assign(new Event('astro:before-preparation', { cancelable: true }), { navigationType: 'push', loader: load });
  document.dispatchEvent(event);
  const loaded = event.loader();
  await historySettled();
  await loaded;
};

beforeEach(async () => {
  wide = onPhone();
  arriveAt('/fleet#findings');
  confirm = vi.spyOn(window, 'confirm');
  load.mockReset().mockResolvedValue(undefined);
  render(<Findings />);
  act(() => screen.getByText('row').click());
  await historySettled();
  fireEvent.change(screen.getByLabelText('note'), { target: { value: 'known' } });
});
afterEach(async () => {
  document.dispatchEvent(new Event('astro:after-swap'));
  cleanup();
  await historySettled();
  confirm.mockRestore();
  wide();
});

it('a link asks once, and after Leave the next page loads from the address of the list', async () => {
  confirm.mockReturnValue(true);
  const from = vi.fn();
  load.mockImplementation(async () => { from(window.location.hash); });
  await pressLink();
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
  expect(from.mock.calls).toEqual([['#findings']]);
});

it('after Keep everything is as it was: the text, the address, and one entry', async () => {
  confirm.mockReturnValue(false);
  const before = history.length;
  await pressLink();
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(load).not.toHaveBeenCalled();
  expect(screen.getByLabelText('note')).toHaveValue('known');
  expect(window.location.hash).toBe('#finding=1');
  expect(history.length).toBe(before);
});

it('Back asks in the page, and after Discard ends on the list', async () => {
  window.history.back();
  await historySettled();
  expect(window.location.hash).toBe('#finding=1');
  fireEvent.click(screen.getByTestId('settings-discard-confirm'));
  await historySettled();
  await historySettled();
  expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
  expect(screen.queryByTestId('finding')).toBeNull();
  expect(window.location.hash).toBe('#findings');
  expect(confirm).not.toHaveBeenCalled();
});

it('a later step to another hash is asked about again', async () => {
  confirm.mockReturnValue(false);
  await pressLink();
  window.history.back();
  await historySettled();
  expect(screen.getByTestId('settings-discard-dialog')).toBeInTheDocument();
});

it("a drawer's own step back is not asked about for the text in another window", async () => {
  cleanup();
  await historySettled();
  arriveAt('/fleet#findings');
  /** Closes without writing the address: the step back does that. */
  function Plain() {
    const [open, setOpen] = useState(false);
    const [typed, setTyped] = useState(false);
    const { discardDialog } = useDiscardGuard({ dirty: typed, onClose: () => {} });
    return (
      <>
        <button type="button" onClick={() => { setOpen(true); openRecord(); }}>plain</button>
        <button type="button" onClick={() => setTyped(true)}>type</button>
        <Drawer open={open} title="plain" dataTestId="plain" onClose={() => setOpen(false)}><p>text</p></Drawer>
        {discardDialog}
      </>
    );
  }
  render(<Plain />);
  act(() => screen.getByText('plain').click());
  await historySettled();
  act(() => screen.getByText('type').click());
  fireEvent.click(screen.getByTestId('plain-close'));
  await historySettled();
  expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
  // The next step is the person's, and is asked about.
  act(() => { window.location.hash = 'other'; });
  await historySettled();
  expect(screen.getByTestId('settings-discard-dialog')).toBeInTheDocument();
});

it('hears its own step to an entry that has no state, as a plain link to a tab makes one', async () => {
  cleanup();
  await historySettled();
  window.history.pushState(null, '', '/fleet#plain');
  function Row() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button type="button" onClick={() => { setOpen(true); openRecord(); }}>plain</button>
        <Drawer open={open} title="plain" dataTestId="plain" onClose={() => { setOpen(false); replaceUrl('/fleet#plain'); }}><p>text</p></Drawer>
      </>
    );
  }
  render(<Row />);
  act(() => screen.getByText('plain').click());
  await historySettled();
  const popped = vi.fn();
  window.addEventListener('popstate', popped);
  fireEvent.click(screen.getByTestId('plain-close'));
  await historySettled();
  window.removeEventListener('popstate', popped);
  // The router does not hear of it, and would load the page again.
  expect(popped).not.toHaveBeenCalled();
  expect(window.location.hash).toBe('#plain');
});
