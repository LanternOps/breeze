/** Where focus is when an action has ended. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { ConfirmDialog } from '../ConfirmDialog';
import { RecordHeader } from './RecordHeader';
import type { RecordAction } from './types';

vi.mock('../Toast', () => ({ showToast: vi.fn() }));

const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 80))));
const heading = () => screen.getByRole('heading', { level: 1 });
const button = { appliesTo: () => true as const, surfaces: ['record' as const] };

let setActions: (next: RecordAction<object>[]) => void;
function Page({ initial, extra }: { initial: RecordAction<object>[]; extra?: React.ReactNode }) {
  const [actions, set] = useState(initial);
  setActions = set;
  return (
    <>
      <RecordHeader kind="org" id="r" record={{}} spec={{ title: 'Acme Corp', scope: { orgId: null }, actions }} can={() => true} testId="rec" />
      {extra}
      <button type="button">elsewhere</button>
    </>
  );
}
const choose = (id: string) => {
  const more = screen.getByTestId('rec-more');
  more.focus();
  fireEvent.click(more);
  fireEvent.click(screen.getByTestId(`rec-action-${id}`));
};
const archive = (run: RecordAction<object>['run']): RecordAction<object> => ({ ...button, id: 'archive', label: 'Archive', run: run! });

afterEach(() => vi.restoreAllMocks());

describe('RecordHeader: focus after an action', () => {
  it('goes to the heading when the menu went with its last action', async () => {
    render(<Page initial={[archive(async () => setActions([]))]} />);
    choose('archive');
    await waitFor(() => expect(heading()).toHaveFocus());
    expect(screen.queryByTestId('rec-more')).toBeNull();
    // Focus was lent to the heading, a click on it does not take it afterwards.
    act(() => screen.getByRole('button', { name: 'elsewhere' }).focus());
    expect(heading()).not.toHaveAttribute('tabindex');
  });

  it('also when the record is read again only after the action has ended', async () => {
    render(<Page initial={[archive(async () => undefined)]} />);
    choose('archive');
    await settle();
    expect(screen.getByTestId('rec-more')).toHaveFocus();
    act(() => setActions([]));
    await waitFor(() => expect(heading()).toHaveFocus());
  });

  it('does not scroll there: the viewer may have scrolled on', async () => {
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');
    render(<Page initial={[archive(async () => setActions([]))]} />);
    choose('archive');
    await waitFor(() => expect(heading()).toHaveFocus());
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
  });

  it('waits for a dialog that gives focus back a moment after it went', async () => {
    const dialog = document.body.appendChild(document.createElement('div'));
    dialog.innerHTML = '<div role="dialog" aria-modal="true"><button>in it</button></div>';
    render(<Page initial={[archive(async () => undefined)]} />);
    const headingFocused = vi.fn();
    heading().addEventListener('focus', headingFocused);
    choose('archive');
    act(() => dialog.querySelector('button')!.focus());
    dialog.remove();
    await act(async () => void (await new Promise((done) => setTimeout(done, 15))));
    act(() => screen.getByTestId('rec-more').focus());
    await settle();
    expect(headingFocused).not.toHaveBeenCalled();
    expect(screen.getByTestId('rec-more')).toHaveFocus();
    act(() => setActions([])); // still watched: a later read takes the menu
    await waitFor(() => expect(heading()).toHaveFocus());
  });

  it('goes to the heading when the button in front went', async () => {
    render(<Page initial={[{ ...archive(async () => setActions([])), primary: true }]} />);
    const front = screen.getByTestId('rec-action-archive');
    front.focus();
    fireEvent.click(front);
    await waitFor(() => expect(heading()).toHaveFocus());
  });

  it("goes to the heading after the shell's own question", async () => {
    render(<Page initial={[{ ...archive(async () => setActions([])), confirm: 'destructive', confirmation: {} }]} />);
    choose('archive');
    await waitFor(() => expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement));
    fireEvent.click(screen.getByTestId('rec-confirm'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(heading()).toHaveFocus());
  });

  function OwnDialog({ open, onClose }: { open: boolean; onClose(): void }) {
    return <ConfirmDialog open={open} onClose={onClose} onConfirm={onClose} title="Archived" message="Done" confirmTestId="close-result" />;
  }
  function WithOwnDialog() {
    const [open, setOpen] = useState(false);
    return (
      <Page
        initial={[{ ...archive(async () => setOpen(true)), confirm: 'destructive', confirmation: 'own' }]}
        extra={<OwnDialog open={open} onClose={() => setOpen(false)} />}
      />
    );
  }

  it.each([
    ['its button', () => fireEvent.click(screen.getByTestId('close-result'))],
    ['a click beside it', () => {
      const backdrop = screen.getByRole('dialog').parentElement!;
      fireEvent.pointerDown(backdrop);
      fireEvent.click(backdrop);
    }],
  ])('leaves focus in a dialog of the page while it shows its result, and takes it to the heading when %s closes it', async (_how, close) => {
    render(<WithOwnDialog />);
    choose('archive');
    await waitFor(() => expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement));
    act(() => setActions([])); // the record behind it is archived now
    await settle();
    expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement);
    close();
    await waitFor(() => expect(heading()).toHaveFocus());
  });

  it('a dialog that closes with the menu still there gives focus back to it, and the heading never has it', async () => {
    render(<WithOwnDialog />);
    const focused = vi.fn();
    heading().addEventListener('focus', focused);
    choose('archive');
    await waitFor(() => expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement));
    fireEvent.click(screen.getByTestId('close-result'));
    await settle();
    expect(screen.getByTestId('rec-more')).toHaveFocus();
    expect(focused).not.toHaveBeenCalled();
  });

  it('leaves a viewer alone who has moved on', async () => {
    render(<Page initial={[archive(async () => undefined)]} />);
    choose('archive');
    await settle();
    act(() => screen.getByRole('button', { name: 'elsewhere' }).focus());
    act(() => setActions([]));
    await settle();
    expect(screen.getByRole('button', { name: 'elsewhere' })).toHaveFocus();
    act(() => (document.activeElement as HTMLElement).blur());
    await settle();
    expect(document.body).toHaveFocus();
  });

  it('does nothing without an action, or when the viewer has clicked into the page since', async () => {
    const view = render(<Page initial={[archive(async () => undefined)]} />);
    screen.getByTestId('rec-more').focus();
    act(() => setActions([]));
    await settle();
    expect(document.body).toHaveFocus();
    view.unmount();

    render(<Page initial={[archive(async () => undefined)]} />);
    choose('archive');
    fireEvent.pointerDown(document.body);
    act(() => setActions([]));
    await settle();
    expect(document.body).toHaveFocus();
  });

  it('ends when focus goes to another control, also when that one goes later', async () => {
    const other = document.body.appendChild(document.createElement('button'));
    render(<Page initial={[archive(async () => undefined)]} />);
    choose('archive');
    await settle();
    act(() => other.focus());
    other.remove();
    await settle();
    expect(document.body).toHaveFocus();
  });

  it('does not begin for an action that is blocked', async () => {
    render(<Page initial={[{ ...archive(async () => undefined), primary: true, blockedReason: 'A change is running.' }]} />);
    const front = screen.getByTestId('rec-action-archive');
    front.focus();
    fireEvent.click(front);
    act(() => setActions([]));
    await settle();
    expect(front).not.toBeInTheDocument();
    expect(document.body).toHaveFocus();
  });

  it('stays on the button in front while its action is under way, and a press does not start it again', async () => {
    const run = vi.fn(async () => undefined);
    const step = (busy: boolean): RecordAction<object> => ({ ...archive(run), primary: true, busy });
    render(<Page initial={[step(false)]} />);
    const front = screen.getByTestId('rec-action-archive');
    front.focus();
    act(() => setActions([step(true)]));
    expect(front).toHaveAttribute('aria-busy', 'true');
    expect(front).toHaveFocus();
    fireEvent.click(front);
    expect(run).not.toHaveBeenCalled();
    act(() => setActions([step(false)]));
    expect(front).not.toHaveAttribute('aria-busy');
    fireEvent.click(front);
    expect(run).toHaveBeenCalledTimes(1);
    await settle();
  });

  it('a question that is open when its action comes under way does not start it again', async () => {
    const run = vi.fn(async () => undefined);
    const step = (busy: boolean): RecordAction<object> => ({ ...archive(run), primary: true, confirm: 'warning', confirmation: { message: 'Sure?' }, busy });
    render(<Page initial={[step(false)]} />);
    fireEvent.click(screen.getByTestId('rec-action-archive'));
    act(() => setActions([step(true)]));
    fireEvent.click(screen.getByTestId('rec-confirm'));
    await settle();
    expect(run).not.toHaveBeenCalled();
    expect(screen.queryByTestId('rec-confirm')).toBeNull();
  });
});
