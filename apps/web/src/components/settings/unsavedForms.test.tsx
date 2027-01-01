import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useHashTab } from '../../lib/useHashState';
import { UnsavedFormsContext, useUnsavedForm, useUnsavedForms } from './unsavedForms';
import { asksBeforeLeaving } from './unsavedFormsFixture';

function Card({ name }: { name: string }) {
  const [text, setText] = useState('');
  useUnsavedForm(text !== '');
  return <input aria-label={name} value={text} onChange={(e) => setText(e.target.value)} />;
}

function Page() {
  const [tab] = useHashTab(['one', 'two'] as const, 'one');
  const { register, leaveView, leaveViewDialog } = useUnsavedForms({ view: tab, viewOf: (hash) => (hash === 'two' ? 'two' : 'one') });
  return (
    <UnsavedFormsContext.Provider value={register}>
      <p data-testid="tab">{tab}</p>
      <button type="button" onClick={() => leaveView(() => { window.location.hash = '#two'; })}>Show two</button>
      {tab === 'one' ? <><Card name="First" /><Card name="Second" /></> : <Card name="Third" />}
      {leaveViewDialog}
    </UnsavedFormsContext.Provider>
  );
}

const type = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } });

describe('useUnsavedForms', () => {
  beforeEach(async () => {
    window.location.hash = '#one';
    // Its hashchange event comes later; the page must not get it.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  afterEach(() => {
    window.location.hash = '';
  });

  it('asks before leaving while any card holds edits, and not after they were taken back', () => {
    render(<Page />);
    expect(asksBeforeLeaving()).toBe(false);
    type('First', 'a');
    type('Second', 'b');
    type('First', '');
    expect(asksBeforeLeaving()).toBe(true);
    type('Second', '');
    expect(asksBeforeLeaving()).toBe(false);
  });

  describe('a hash that shows another view', () => {
    it('asks first; refused, the edits stay and the hash is put back', async () => {
      render(<Page />);
      type('First', 'a');
      act(() => { window.location.hash = '#two'; });
      expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
      expect(window.location.hash).toBe('#one');
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByTestId('settings-discard-dialog')).toBeNull());
      expect(screen.getByTestId('tab')).toHaveTextContent('one');
      expect(screen.getByLabelText('First')).toHaveValue('a');
    });

    it('confirmed, the view changes and nothing is unsaved any more', async () => {
      render(<Page />);
      type('First', 'a');
      act(() => { window.location.hash = '#two'; });
      fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
      await waitFor(() => expect(screen.getByTestId('tab')).toHaveTextContent('two'));
      expect(window.location.hash).toBe('#two');
      expect(asksBeforeLeaving()).toBe(false);
    });

    // Chromium calls the listeners on window in the order they were added, capture or not.
    // The page listens from its layout effect, so before the guard.
    it('asks in a browser that calls the page before the guard', async () => {
      const { addEventListener, removeEventListener } = window;
      const inOrder = (original: typeof addEventListener) => (name: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) =>
        original.call(window, name, listener, name === 'hashchange' ? true : options);
      vi.spyOn(window, 'addEventListener').mockImplementation(inOrder(addEventListener));
      vi.spyOn(window, 'removeEventListener').mockImplementation(inOrder(removeEventListener as typeof addEventListener));
      // Our own committed file, which every layout loads before anything else listens.
      // eslint-disable-next-line no-new-func -- executes the trusted file under test
      new Function(readFileSync(join(process.cwd(), 'public/same-page-history.js'), 'utf8'))();
      const { unmount } = render(<Page />);
      try {
        type('First', 'a');
        act(() => { window.location.hash = '#two'; });
        expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
        expect(window.location.hash).toBe('#one');
        expect(screen.getByLabelText('First')).toHaveValue('a');
        fireEvent.click(screen.getByTestId('settings-discard-confirm'));
        await waitFor(() => expect(screen.getByTestId('tab')).toHaveTextContent('two'));
      } finally {
        unmount();
        vi.restoreAllMocks();
        delete (window as { __breezeSamePageHistory?: unknown }).__breezeSamePageHistory;
      }
    });

    describe('Back', () => {
      /** The page's first entry shows tab one without a hash, as after a load; tab two is on top of it. */
      const openTwo = async () => {
        window.history.pushState({ index: 1 }, '', window.location.pathname);
        render(<Page />);
        fireEvent.click(screen.getByRole('button', { name: 'Show two' }));
        await waitFor(() => expect(screen.getByTestId('tab')).toHaveTextContent('two'));
        type('Third', 'a');
      };
      const cancel = async () => {
        fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
        await waitFor(() => expect(screen.queryByTestId('settings-discard-dialog')).toBeNull());
      };

      it('asks again each time after Cancel, and the page stays (#15860)', async () => {
        await openTwo();
        const entries = window.history.length;
        for (let step = 0; step < 3; step += 1) {
          act(() => { window.history.back(); });
          expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
          expect(window.location.hash).toBe('#two');
          await cancel();
          expect(screen.getByLabelText('Third')).toHaveValue('a');
        }
        expect(window.history.length).toBe(entries);
      });

      it('confirmed, it is where Back leads, without an empty hash or a second question', async () => {
        await openTwo();
        act(() => { window.history.back(); });
        fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
        await waitFor(() => expect(screen.getByTestId('tab')).toHaveTextContent('one'));
        expect(window.location.href).not.toContain('#');
        expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
      });
    });

    it('gives the entry that Back came to the state the router needs, before it rewrites the address', async () => {
      render(<Page />);
      type('First', 'a');
      // A plain write makes an entry without a state.
      act(() => { window.location.hash = '#two'; });
      await screen.findByTestId('settings-discard-dialog');
      expect(window.history.state).toMatchObject({ index: expect.any(Number) });
    });

    it('asks once when the page itself changes the view and the hash', async () => {
      render(<Page />);
      type('First', 'a');
      fireEvent.click(screen.getByRole('button', { name: 'Show two' }));
      const confirm = await screen.findByTestId('settings-discard-confirm');
      const oldURL = window.location.href;
      // Browsers report the new hash before React has drawn the other view, so the card still
      // counts as edited. act() draws first; here the report comes at the end of the click.
      document.addEventListener('click', () => {
        window.dispatchEvent(new HashChangeEvent('hashchange', { oldURL, newURL: window.location.href }));
      }, { once: true });
      fireEvent.click(confirm);
      expect(window.location.hash).toBe('#two');
      await waitFor(() => expect(screen.getByTestId('tab')).toHaveTextContent('two'));
      expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
      expect(window.location.hash).toBe('#two');
    });

    it('asks again for the next change after a confirmed one', async () => {
      render(<Page />);
      fireEvent.click(screen.getByRole('button', { name: 'Show two' }));
      await waitFor(() => expect(screen.getByTestId('tab')).toHaveTextContent('two'));
      act(() => { window.location.hash = '#one'; });
      type('First', await screen.findByLabelText('First') && 'a');
      act(() => { window.location.hash = '#two'; });
      expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
      expect(window.location.hash).toBe('#one');
    });

    it('does not ask without edits', async () => {
      render(<Page />);
      act(() => { window.location.hash = '#two'; });
      await waitFor(() => expect(screen.getByTestId('tab')).toHaveTextContent('two'));
      expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
    });
  });
});
