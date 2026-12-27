import { useRef, useState } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { Dialog } from '../Dialog';
import { useListFocus } from './useListFocus';

let setRows: (rows: string[]) => void;
let setGeneration: (n: number) => void;
let setHeading: (on: boolean) => void;
let setMore: (on: boolean) => void;

/** `onAct` runs when a row's button is pressed. */
function List({ onAct = () => {} }: { onAct?: (row: string) => void }) {
  const root = useRef<HTMLDivElement>(null);
  const [rows, updateRows] = useState(['a', 'b', 'c']);
  const [generation, updateGeneration] = useState(0);
  const [heading, updateHeading] = useState(true);
  const [more, updateMore] = useState(true);
  [setRows, setGeneration, setHeading, setMore] = [updateRows, updateGeneration, updateHeading, updateMore];
  useListFocus(root, 'Things');
  return (
    <>
      <button type="button">outside</button>
      <div ref={root} data-testid="root">
        {heading && <h2>Things</h2>}
        <ul key={generation}>
          {rows.map((id) => (
            <li key={id} data-focus-row={id}>
              <input type="checkbox" aria-label={`Select ${id}`} />
              <a href="#x" data-focus-first="">{id}</a>
              <button type="button" onClick={() => onAct(id)}>Act</button>
            </li>
          ))}
        </ul>
        {more && <button type="button" onClick={() => { setRows([...rows, 'd', 'e']); setMore(false); }}>Load more</button>}
      </div>
    </>
  );
}

const act = (row: string) => screen.getByRole('link', { name: row }).parentElement!.querySelector('button')!;
const settle = () => new Promise((resolve) => { setTimeout(resolve, 120); });

describe('useListFocus', () => {
  let user: ReturnType<typeof userEvent.setup>;
  beforeEach(() => { user = userEvent.setup(); });
  const press = async (el: HTMLElement) => {
    el.focus();
    await user.keyboard('{Enter}');
  };

  it('finds the same control of the same row in a list that is drawn again', async () => {
    render(<List onAct={() => setGeneration(1)} />);
    const before = act('b');
    await press(before);
    expect(before).not.toBeInTheDocument();
    await waitFor(() => expect(act('b')).toHaveFocus());
  });

  it('waits on the heading while the rows are being read, then goes to the row', async () => {
    render(<List onAct={() => setRows([])} />);
    await press(act('b'));
    await waitFor(() => expect(screen.getByRole('heading')).toHaveFocus());
    setRows(['a', 'b', 'c']);
    await waitFor(() => expect(act('b')).toHaveFocus());
    expect(screen.getByRole('heading')).not.toHaveAttribute('tabindex');
  });

  it.each([
    ['the row that took its place', 'b', 'c'],
    ['the last row when it was the last', 'c', 'b'],
  ])('goes to %s', async (_case, gone, next) => {
    render(<List onAct={(row) => setRows(['a', 'b', 'c'].filter((id) => id !== row))} />);
    await press(act(gone));
    await waitFor(() => expect(screen.getByRole('link', { name: next })).toHaveFocus());
  });

  it('goes to the first new row from a control under the rows', async () => {
    render(<List />);
    await press(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(screen.getByRole('link', { name: 'd' })).toHaveFocus());
  });

  it('goes to the list itself, by its name, when it has neither heading nor search', async () => {
    render(<List onAct={() => { setHeading(false); setRows([]); }} />);
    await press(act('a'));
    const group = await screen.findByRole('group', { name: 'Things' });
    await waitFor(() => expect(group).toHaveFocus());
    await user.click(screen.getByRole('button', { name: 'outside' }));
    expect(screen.queryByRole('group')).toBeNull();
  });

  it('works for a pressed button that the browser did not focus', async () => {
    render(<List onAct={() => setGeneration(1)} />);
    const button = act('b');
    button.addEventListener('mousedown', (event) => event.preventDefault());
    await user.click(button);
    await waitFor(() => expect(act('b')).toHaveFocus());
  });

  it('leaves the focus alone where the person put it', async () => {
    render(<List />);
    act('b').focus();
    await user.click(screen.getByRole('button', { name: 'outside' }));
    setGeneration(1);
    await settle();
    expect(screen.getByRole('button', { name: 'outside' })).toHaveFocus();
  });

  it('takes nothing back after a press on empty page', async () => {
    render(<List />);
    act('b').focus();
    await user.click(document.body);
    setGeneration(1);
    await settle();
    expect(document.body).toHaveFocus();
  });

  it('does nothing while a dialog is open, and takes over when it closes without its opener', async () => {
    function Page() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <List onAct={() => setOpen(true)} />
          <Dialog open={open} onClose={() => setOpen(false)} title="Sure?"><button type="button" onClick={() => setRows(['a', 'c'])}>Yes</button></Dialog>
        </>
      );
    }
    render(<Page />);
    await press(act('b'));
    const yes = screen.getByRole('button', { name: 'Yes' });
    await waitFor(() => expect(yes).toHaveFocus());
    await user.keyboard('{Enter}');
    await settle();
    expect(yes).toHaveFocus();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.getByRole('link', { name: 'c' })).toHaveFocus());
  });
});
