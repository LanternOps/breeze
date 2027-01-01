import { fireEvent, render, screen } from '@testing-library/react';
import { useRef, useState } from 'react';
import { expect, it, vi } from 'vitest';
import { Dialog } from '../components/shared/Dialog';
import { useDialogReturnFocus } from './useDialogReturnFocus';

vi.mock('../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));

function Table({ rows }: { rows: string[] }) {
  const [asked, setAsked] = useState<string | null>(null);
  const noteButton = useDialogReturnFocus(asked !== null, asked !== null);
  return (
    <div onClickCapture={noteButton}>
      <section><h3>Other table</h3></section>
      <section>
        <h3>Updates</h3>
        {rows.map((r) => <button key={r} type="button" onClick={() => setAsked(r)}>Install {r}</button>)}
      </section>
      <Dialog open={asked !== null} onClose={() => setAsked(null)} title="Install?">
        <button type="button">Inside</button>
      </Dialog>
    </div>
  );
}
const escape = () => fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });

it('returns to the button that asked, also after a press on a button in the dialog', () => {
  render(<Table rows={['A', 'B']} />);
  fireEvent.click(screen.getByText('Install B'));
  fireEvent.click(screen.getByText('Inside'));
  escape();
  expect(screen.getByText('Install B')).toHaveFocus();
});

it('goes to the heading of its table when the row is gone', () => {
  const view = render(<Table rows={['A', 'B']} />);
  fireEvent.click(screen.getByText('Install B'));
  view.rerender(<Table rows={['A']} />);
  escape();
  expect(screen.getByRole('heading', { name: 'Updates' })).toHaveFocus();
});

function Panel({ linked, home }: { linked: boolean; home: boolean }) {
  const [asked, setAsked] = useState(false);
  const after = useRef<HTMLParagraphElement>(null);
  const noteButton = useDialogReturnFocus(asked, asked, home ? after : undefined);
  return (
    <div data-testid="panel" onClickCapture={noteButton}>
      {linked
        ? <section><h3>Group</h3><button type="button" onClick={() => setAsked(true)}>Remove</button></section>
        : <p ref={after}>In no group</p>}
      <Dialog open={asked} onClose={() => setAsked(false)} title="Remove?">
        <button type="button">Inside</button>
      </Dialog>
    </div>
  );
}

it.each([[true, 'In no group'], [false, null]])('goes to what stands there when the heading is gone too (home given: %s)', (home, text) => {
  const view = render(<Panel linked home={home} />);
  fireEvent.click(screen.getByText('Remove'));
  view.rerender(<Panel linked={false} home={home} />);
  escape();
  expect(text ? screen.getByText(text) : screen.getByTestId('panel')).toHaveFocus();
});
