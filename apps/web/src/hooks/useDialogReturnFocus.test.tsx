import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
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
