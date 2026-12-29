/** What follows a heading that only stands in for the record's. The header's own cases are in RecordHeader.focus.test.tsx. */
import { useRef } from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { useFocusAfterAction } from './useFocusAfterAction';

type Step = 'start' | 'waiting' | 'done';

function Page({ step }: { step: Step }) {
  const root = useRef<HTMLDivElement>(null);
  const keepFocus = useFocusAfterAction(root);
  return (
    <div ref={root}>
      {step === 'start' && <button type="button" onClick={keepFocus}>Start</button>}
      {step === 'waiting' && <h1 key="stand-in" data-stand-in-heading="">Thing</h1>}
      {step === 'done' && <h1 key="own">Thing a</h1>}
      <button type="button">Other</button>
    </div>
  );
}

const waiting = async () => {
  const view = render(<Page step="start" />);
  await userEvent.click(screen.getByRole('button', { name: 'Start' }));
  view.rerender(<Page step="waiting" />);
  await waitFor(() => expect(screen.getByRole('heading', { name: 'Thing' })).toHaveFocus());
  return view;
};
/** Longer than the hook waits before it places focus. */
const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 120)); });

describe('useFocusAfterAction: a stand-in heading', () => {
  it('goes on to the heading that replaces it', async () => {
    const view = await waiting();
    view.rerender(<Page step="done" />);
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Thing a' })).toHaveFocus());
  });

  it('leaves focus where the viewer put it meanwhile', async () => {
    const view = await waiting();
    await userEvent.tab();
    expect(screen.getByRole('button', { name: 'Other' })).toHaveFocus();
    view.rerender(<Page step="done" />);
    await settle();
    expect(screen.getByRole('button', { name: 'Other' })).toHaveFocus();
  });

  it('ends with a press on the page', async () => {
    const view = await waiting();
    await userEvent.click(document.body);
    view.rerender(<Page step="done" />);
    await settle();
    expect(document.body).toHaveFocus();
  });
});
