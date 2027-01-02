import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

const navigate = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock('astro:transitions/client', () => ({ navigate }));

import { navigateTo } from '@/lib/navigation';
import { confirmLeave } from '@/lib/unsavedWork';
import { useUnsavedGuard } from './partnerSettings/useUnsavedGuard';
import { UnsavedFormsContext, useUnsavedForm, useUnsavedForms } from './unsavedForms';
import { useDiscardGuard } from './useDiscardGuard';

const TITLE = 'Discard unsaved changes?';
const QUESTION = `${TITLE} What you entered has not been saved. Closing the window discards it.`;

type Props = Partial<Parameters<typeof useDiscardGuard>[0]> & { dirty: boolean; onSaved?: () => void };

/** A window with the guard. `save` is what such a window does once the answer is there. */
function Window({ onSaved, onClose = () => {}, ...guard }: Props) {
  const { requestClose, discardDialog, release } = useDiscardGuard({ ...guard, onClose });
  return (
    <>
      <button type="button" onClick={requestClose}>close</button>
      <button type="button" onClick={() => { release(); onSaved?.(); }}>save</button>
      {discardDialog}
    </>
  );
}

/** Whether the browser would show its own prompt. */
function browserAsks(): boolean {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

describe('useDiscardGuard and the page', () => {
  let confirm: MockInstance<typeof window.confirm>;
  beforeEach(() => {
    history.replaceState({ index: 0 }, '', '/devices');
    navigate.mockReset().mockResolvedValue(undefined);
    confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  });
  afterEach(() => vi.restoreAllMocks());

  it('asks the question of the window, once, before a link leaves the page', () => {
    render(<><Window dirty /><a href="/alerts">Alerts</a></>);
    const stays = !fireEvent.click(screen.getByText('Alerts'));
    expect(stays).toBe(true);
    expect(confirm.mock.calls).toEqual([[QUESTION]]);
  });

  it('asks before Back leaves the page', () => {
    history.pushState({ index: 1 }, '', '/scripts');
    render(<Window dirty />);
    history.replaceState({ index: 0 }, '', '/devices');
    window.dispatchEvent(new PopStateEvent('popstate', { state: { index: 0 } }));
    expect(confirm.mock.calls).toEqual([[QUESTION]]);
    expect(location.pathname).toBe('/scripts');
  });

  it('asks before code leaves the page, and before a reload', async () => {
    render(<Window dirty />);
    await expect(navigateTo('/alerts')).resolves.toBe('stayed');
    expect(navigate).not.toHaveBeenCalled();
    expect(browserAsks()).toBe(true);
  });

  it('asks with the words the window has of its own', () => {
    render(<Window dirty question={{ title: 'Close without the key?', message: 'It is shown once.', confirmLabel: 'Close' }} />);
    confirmLeave();
    expect(confirm.mock.calls).toEqual([['Close without the key? It is shown once.']]);
  });

  it('asks while a request is on its way too', () => {
    render(<Window dirty busy />);
    expect(confirmLeave()).toBe(false);
  });

  it('holds nothing without input, and nothing once the window is gone', () => {
    const view = render(<Window dirty={false} />);
    expect(confirmLeave()).toBe(true);
    expect(browserAsks()).toBe(false);
    view.rerender(<Window dirty />);
    expect(browserAsks()).toBe(true);
    view.unmount();
    expect(confirmLeave()).toBe(true);
    expect(browserAsks()).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('asks once when the page registers the same text', () => {
    function Page() {
      useUnsavedGuard(true, 'Leave the page?');
      return <Window dirty />;
    }
    render(<Page />);
    confirmLeave();
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('leaves the page to others for a question about something other than closing', () => {
    render(<Window dirty holdsPage={false} />);
    expect(confirmLeave()).toBe(true);
    fireEvent.click(screen.getByText('close'));
    expect(screen.getByText(TITLE)).toBeInTheDocument();
  });

  it('does not ask a second time when a confirmed discard leaves the page', () => {
    const onClose = vi.fn(() => void navigateTo('/scripts'));
    render(<Window dirty onClose={onClose} />);
    fireEvent.click(screen.getByText('close'));
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
    // The full load of a slow answer must not raise the browser's prompt either.
    expect(browserAsks()).toBe(false);
  });

  it('does not ask about text that was just saved, before the window had time to close', () => {
    render(<Window dirty onSaved={() => void navigateTo('/scripts')} />);
    fireEvent.click(screen.getByText('save'));
    expect(confirm).not.toHaveBeenCalled();
    expect(browserAsks()).toBe(false);
  });

  it('asks again for the text that is typed after a save', () => {
    const view = render(<Window dirty />);
    fireEvent.click(screen.getByText('save'));
    view.rerender(<Window dirty />);
    expect(confirmLeave()).toBe(true);
    view.rerender(<Window dirty={false} />);
    view.rerender(<Window dirty />);
    expect(confirmLeave()).toBe(false);
  });
});

describe('useDiscardGuard and another hash of the same page', () => {
  const heard = vi.fn();
  /** The page's own listener, added before the guard as on a real page. */
  const onHash = () => heard(window.location.hash);
  const asked = () => screen.queryByTestId('settings-discard-dialog');
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  const back = async () => { act(() => history.back()); await settle(); };
  const cancel = async () => {
    fireEvent.keyDown(asked()!, { key: 'Escape' });
    await waitFor(() => expect(asked()).toBeNull());
  };

  beforeEach(async () => {
    history.replaceState({ index: 0 }, '', '/devices#list');
    history.pushState({ index: 1 }, '', '/devices#window');
    await settle();
    heard.mockReset();
    window.addEventListener('hashchange', onHash);
  });
  afterEach(() => window.removeEventListener('hashchange', onHash));

  it.each([
    ['a tab was chosen before the text was typed', () => { window.location.hash = 'other'; }, () => {}],
    ['the page wrote its address without a word', () => {}, () => { history.replaceState(null, '', '#other'); }],
  ])('closing asks at every attempt, also after %s', async (_name, before, typed) => {
    const onClose = vi.fn();
    const view = render(<Window dirty={false} onClose={onClose} />);
    act(before);
    await settle();
    view.rerender(<Window dirty onClose={onClose} />);
    act(typed);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      fireEvent.click(screen.getByText('close'));
      expect(asked()).not.toBeNull();
      await cancel();
    }
    expect(onClose).not.toHaveBeenCalled();
  });

  it('Back asks in the dialog of the window; refused, the page hears nothing and the next Back asks again', async () => {
    const onClose = vi.fn();
    render(<Window dirty onClose={onClose} />);
    for (let i = 0; i < 2; i += 1) {
      await back();
      expect(asked()).not.toBeNull();
      expect(window.location.hash).toBe('#window');
      await cancel();
    }
    expect(heard).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('confirmed, the page takes the step once and is not asked again', async () => {
    const onClose = vi.fn();
    render(<Window dirty onClose={onClose} />);
    await back();
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    await settle();
    expect(window.location.hash).toBe('#list');
    expect(heard.mock.calls).toEqual([['#list']]);
    expect(asked()).toBeNull();
    // The page closes the window; its own way to close may write another address.
    expect(onClose).not.toHaveBeenCalled();
  });

  it('asks before a page that shows the other record at the popstate', async () => {
    // Our own committed file, which every layout loads before anything else listens.
    // eslint-disable-next-line no-new-func -- executes the trusted file under test
    new Function(readFileSync(join(process.cwd(), 'public/same-page-history.js'), 'utf8'))();
    const popped = vi.fn();
    history.replaceState({ index: 1, ticket: 'a' }, '');
    const { unmount } = render(<Window dirty />);
    window.addEventListener('popstate', popped);
    try {
      await back();
      expect(asked()).not.toBeNull();
      expect(popped).not.toHaveBeenCalled();
      // What the page noted on its entry is still there.
      expect(history.state).toMatchObject({ ticket: 'a' });
    } finally {
      window.removeEventListener('popstate', popped);
      unmount();
      delete (window as { __breezeSamePageHistory?: unknown }).__breezeSamePageHistory;
    }
  });

  it.each<[string, Partial<Props>]>([
    ['nothing is typed', { dirty: false }],
    ['the window stays open', { closesOnHash: false }],
    ['this change leaves the window open', { closesOnHash: (next, current) => !(next === 'list' && current === 'window') }],
    ['the page asks itself', { holdsPage: false }],
  ])('does not ask when %s', async (_why, props) => {
    render(<Window dirty {...props} />);
    await back();
    expect(asked()).toBeNull();
    expect(heard.mock.calls).toEqual([['#list']]);
  });

  it('does not hold the step for a window that does not draw its question', async () => {
    const Mute = () => { useDiscardGuard({ dirty: true, onClose: () => {} }); return null; };
    render(<Mute />);
    await back();
    expect(heard.mock.calls).toEqual([['#list']]);
  });

  it('stays without a question while a request is on its way', async () => {
    render(<Window dirty busy />);
    await back();
    expect(asked()).toBeNull();
    expect(window.location.hash).toBe('#window');
    expect(heard).not.toHaveBeenCalled();
  });

  it('only the upper one of two windows asks, and its answer counts for both', async () => {
    const question = { title: 'Upper?', message: '', confirmLabel: 'Discard' };
    const view = render(<><Window dirty /><Window dirty={false} question={question} /></>);
    view.rerender(<><Window dirty /><Window dirty question={question} /></>);
    await back();
    expect(screen.getAllByTestId('settings-discard-dialog')).toHaveLength(1);
    expect(screen.getByRole('dialog', { name: 'Upper?' })).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    await settle();
    expect(heard.mock.calls).toEqual([['#list']]);
    expect(asked()).toBeNull();
  });

  it('a window that saved and then writes the address is not asked', async () => {
    render(<Window dirty onSaved={() => { window.location.hash = 'list'; }} />);
    fireEvent.click(screen.getByText('save'));
    await settle();
    expect(asked()).toBeNull();
    expect(heard.mock.calls).toEqual([['#list']]);
  });

  it('a list that says it wrote its own filter is not asked', () => {
    render(<Window dirty />);
    history.replaceState(history.state, '', '/devices#window&page=2');
    act(() => { window.dispatchEvent(new HashChangeEvent('hashchange')); });
    expect(asked()).toBeNull();
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('closing after a refused Back closes the window and leaves the address', async () => {
    const onClose = vi.fn();
    render(<Window dirty onClose={onClose} />);
    await back();
    await cancel();
    fireEvent.click(screen.getByText('close'));
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    await settle();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(window.location.hash).toBe('#window');
  });

  it('the router that loads the page again for the step does not ask a second time', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<Window dirty />);
    await back();
    window.addEventListener('popstate', () => document.dispatchEvent(new Event('astro:before-preparation', { cancelable: true })), { once: true });
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    await settle();
    expect(confirm).not.toHaveBeenCalled();
    expect(window.location.hash).toBe('#list');
    vi.restoreAllMocks();
  });

  it('the page is held again as soon as the answered step is over', async () => {
    render(<Window dirty />);
    await back();
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    await settle();
    expect(window.location.hash).toBe('#list');
    const leave = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leave);
    expect(leave.defaultPrevented).toBe(true);
  });

  it('a page that closes the window itself for the step is not asked again', async () => {
    const onClose = vi.fn();
    render(<Window dirty onClose={onClose} />);
    await back();
    const close = () => fireEvent.click(screen.getByText('close'));
    window.addEventListener('popstate', close, { once: true });
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    await settle();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(asked()).toBeNull();
  });

  it('a link in the window that wrote the address asks once, and the address stays', async () => {
    const onClose = vi.fn();
    render(<Window dirty onClose={onClose} />);
    act(() => { window.location.hash = 'contacts'; });
    fireEvent.click(screen.getByText('close'));
    await settle();
    expect(window.location.hash).toBe('#contacts');
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('another search, filter, order or page of the list behind it is not asked about', async () => {
    render(<Window dirty />);
    act(() => { window.location.hash = '#window&q=b&checks.page=2&sort=name.asc&checks.group=g-1&class=network'; });
    await settle();
    expect(asked()).toBeNull();
    act(() => { window.location.hash = '#window&q=b&site=a'; });
    await settle();
    expect(asked()).not.toBeNull();
  });
});

describe('a window on a tab whose cards the page knows', () => {
  function Form({ busy }: { busy: boolean }) {
    useUnsavedForm(true);
    return <Window dirty busy={busy} question={{ title: 'Window?', message: '', confirmLabel: 'Discard' }} />;
  }
  function Page({ busy }: { busy: boolean }) {
    const { register, leaveViewDialog } = useUnsavedForms({ view: 'window', viewOf: (hash) => hash });
    return <UnsavedFormsContext.Provider value={register}><Form busy={busy} />{leaveViewDialog}</UnsavedFormsContext.Provider>;
  }

  it.each([[false, ['Window?']], [true, []]])('with a request on its way: %s, the questions are %s', async (busy, titles) => {
    history.replaceState({ index: 0 }, '', '/devices#list');
    history.pushState({ index: 1 }, '', '/devices#window');
    render(<Page busy={busy} />);
    act(() => history.back());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(screen.queryAllByRole('dialog').map((dialog) => dialog.getAttribute('aria-label') ?? dialog.textContent!.slice(0, 7))).toEqual(titles);
    expect(window.location.hash).toBe('#window');
  });
});
