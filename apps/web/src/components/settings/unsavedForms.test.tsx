import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
  const { register, leaveViewDialog } = useUnsavedForms({ view: tab, viewOf: (hash) => (hash === 'two' ? 'two' : 'one') });
  return (
    <UnsavedFormsContext.Provider value={register}>
      <p data-testid="tab">{tab}</p>
      {tab === 'one' && <><Card name="First" /><Card name="Second" /></>}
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

    it('does not ask without edits', async () => {
      render(<Page />);
      act(() => { window.location.hash = '#two'; });
      await waitFor(() => expect(screen.getByTestId('tab')).toHaveTextContent('two'));
      expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
    });
  });
});
