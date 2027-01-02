import { act, fireEvent, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useClickOutside } from './useClickOutside';

const onOutside = vi.fn();

function Panel({ open = true }: { open?: boolean }) {
  const panel = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useClickOutside(open, [panel, button], onOutside);
  return (
    <>
      <button ref={button} type="button">Open</button>
      {open && <div ref={panel}>Panel<iframe title="inner" /></div>}
      <iframe title="help" />
      <p>Page</p>
    </>
  );
}

/** What a browser does with a press into a frame: no press here, the frame takes the focus and the window loses it. */
const pressInto = (title: string) => act(() => {
  screen.getByTitle(title).focus();
  window.dispatchEvent(new Event('blur'));
  vi.runAllTimers();
});

beforeEach(() => { vi.useFakeTimers(); onOutside.mockReset(); });
afterEach(() => { vi.useRealTimers(); });

it('is told of a press beside all of the elements, with what was pressed', () => {
  render(<Panel />);
  fireEvent.mouseDown(screen.getByText('Panel'));
  fireEvent.mouseDown(screen.getByText('Open'));
  expect(onOutside).not.toHaveBeenCalled();
  fireEvent.mouseDown(screen.getByText('Page'));
  expect(onOutside).toHaveBeenCalledExactlyOnceWith(screen.getByText('Page'));
});

it('is told of a press into a frame beside it, and not of one into its own frame', () => {
  render(<Panel />);
  pressInto('inner');
  expect(onOutside).not.toHaveBeenCalled();
  pressInto('help');
  expect(onOutside).toHaveBeenCalledExactlyOnceWith(screen.getByTitle('help'));
});

it('takes no notice when the window loses the focus to another program', () => {
  render(<Panel />);
  act(() => { screen.getByText('Open').focus(); window.dispatchEvent(new Event('blur')); vi.runAllTimers(); });
  expect(onOutside).not.toHaveBeenCalled();
});

it('listens only while it is open, also for a press that is not answered yet', () => {
  const view = render(<Panel />);
  act(() => { screen.getByTitle('help').focus(); window.dispatchEvent(new Event('blur')); });
  view.rerender(<Panel open={false} />);
  act(() => { vi.runAllTimers(); });
  pressInto('help');
  fireEvent.mouseDown(screen.getByText('Page'));
  expect(onOutside).not.toHaveBeenCalled();
});

it('with `pointerdown` also hears a press that a part of the page keeps to itself, and no `mousedown`', () => {
  function Note() {
    const panel = useRef<HTMLDivElement>(null);
    useClickOutside(true, panel, onOutside, { press: 'pointerdown' });
    return <><div ref={panel}>Note</div><div onPointerDown={(event) => event.stopPropagation()}>Map</div></>;
  }
  render(<Note />);
  fireEvent.mouseDown(screen.getByText('Map'));
  expect(onOutside).not.toHaveBeenCalled();
  fireEvent.pointerDown(screen.getByText('Note'));
  fireEvent.pointerDown(screen.getByText('Map'));
  expect(onOutside).toHaveBeenCalledExactlyOnceWith(screen.getByText('Map'));
});
