import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Panel } from './Panel';

afterEach(cleanup);

function panel(onClose = () => {}, children = <button type="button">Undo</button>) {
  return (
    <Panel title="Changes" closeLabel="Close changes" testId="panel" closeTestId="close" onClose={onClose}>
      {children}
    </Panel>
  );
}

describe('Panel', () => {
  it('keeps Tab inside, in both directions', () => {
    render(panel());
    const close = screen.getByTestId('close');
    const undo = screen.getByText('Undo');
    undo.focus();
    fireEvent.keyDown(undo, { key: 'Tab' });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(undo);
  });

  it('Escape and Tab still work after the pressed button is gone (Undo becomes "Reverted")', () => {
    const onClose = vi.fn();
    const { rerender } = render(panel(onClose));
    screen.getByText('Undo').focus();
    rerender(panel(onClose, <span>Reverted</span>));
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(document.body, { key: 'Tab' });
    expect(document.activeElement).toBe(screen.getByTestId('close'));
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('leaves the keyboard alone while the sign-in screen lies over the pane', () => {
    const onClose = vi.fn();
    const both = (over: boolean) => (
      <>
        <div inert={over}>{panel(onClose)}</div>
        {over && <button type="button">Sign in with Microsoft</button>}
      </>
    );
    const { rerender } = render(both(false));
    rerender(both(true));
    const signIn = screen.getByText('Sign in with Microsoft');
    signIn.focus();
    expect(fireEvent.keyDown(signIn, { key: 'Tab' })).toBe(true); // not prevented: the browser moves on
    expect(document.activeElement).toBe(signIn);
    fireEvent.keyDown(signIn, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();

    rerender(both(false));
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
