import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useListFocus } from './useListFocus';

let keep!: () => void;
function List() {
  const focus = useListFocus('Flows');
  keep = focus.keep;
  return <div ref={focus.ref} data-testid="list"><button data-testid="row">Row</button></div>;
}

/** Long enough for the frame the hook looks in. */
const frames = () => act(() => new Promise((resolve) => setTimeout(resolve, 80)));
/** What had the focus goes, as a closed dialog or the bulk bar does. */
const lose = () => {
  const gone = document.body.appendChild(document.createElement('button'));
  gone.focus();
  gone.remove();
};

let focused: string[] = [];
const note = (event: FocusEvent) => focused.push((event.target as HTMLElement).dataset.testid ?? '');
beforeEach(() => {
  focused = [];
  document.addEventListener('focusin', note);
});
afterEach(() => {
  document.removeEventListener('focusin', note);
  document.querySelectorAll('[aria-modal]').forEach((el) => el.remove());
});

describe('useListFocus', () => {
  it('puts lost focus on the list, by its name, without scrolling to it', async () => {
    render(<List />);
    const list = screen.getByTestId('list');
    const focus = vi.spyOn(list, 'focus');
    keep();
    lose();
    await frames();
    expect(list).toHaveFocus();
    expect(list).toHaveAttribute('aria-label', 'Flows');
    expect(focus.mock.calls).toEqual([[{ preventScroll: true }]]);
    screen.getByTestId('row').focus();
    expect(list).not.toHaveAttribute('tabindex');
  });

  it('leaves the focus to a dialog that gives it back to a button when it closes', async () => {
    render(<List />);
    keep();
    lose();
    // The dialog does this in an effect, after the page was changed.
    await new Promise((resolve) => setTimeout(resolve, 0));
    screen.getByTestId('row').focus();
    await frames();
    expect(focused.filter((name) => name !== '')).toEqual(['row']);
  });

  it('takes nothing from a question that is open', async () => {
    render(<List />);
    const modal = document.body.appendChild(document.createElement('div'));
    modal.setAttribute('aria-modal', 'true');
    keep();
    lose();
    await frames();
    expect(document.body).toHaveFocus();
    modal.remove();
    await frames();
    expect(screen.getByTestId('list')).toHaveFocus();
  });

  it.each(['pointerdown', 'keydown', 'wheel', 'touchmove'])('ends its watch on %s, also when it was about to look', async (type) => {
    render(<List />);
    keep();
    lose();
    await new Promise((resolve) => setTimeout(resolve, 0)); // it saw the change, and waits for its frame
    document.body.dispatchEvent(new Event(type, { bubbles: true }));
    await frames();
    expect(document.body).toHaveFocus();
    lose();
    await frames();
    expect(document.body).toHaveFocus();
  });
});
