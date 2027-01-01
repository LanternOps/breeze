import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { SearchBox } from './SearchBox';

const box = (props: Partial<Parameters<typeof SearchBox>[0]> = {}) => {
  render(<SearchBox value="" onChange={vi.fn()} scope="Search pears" testId="pears-search" {...props} />);
  const field = screen.getByRole('textbox', { name: 'Search pears' });
  return { field, frame: field.parentElement! };
};

describe('SearchBox', () => {
  it.each([['in a filter bar', {}], ['in its own frame', { framed: true }]])('a press on the icon or beside the text goes into the field, %s', async (_name, props) => {
    const { field, frame } = box(props);
    await userEvent.click(frame.querySelector('svg')!);
    expect(field).toHaveFocus();
    field.blur();
    await userEvent.click(frame);
    expect(field).toHaveFocus();
  });

  it('a press beside the text loses nothing that was typed, and sends it once', async () => {
    const onChange = vi.fn();
    const { field, frame } = box({ onChange });
    await userEvent.type(field, 'kiwi');
    await userEvent.click(frame);
    expect(field).toHaveValue('kiwi');
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(onChange.mock.calls).toEqual([['kiwi']]);
  });

  it('draws no frame inside a filter bar, which has one', () => {
    const { frame } = box();
    expect(frame.className).not.toMatch(/\bborder\b|\bbg-background\b|focus-within/);
    expect(frame).toHaveClass('max-sm:min-h-10', 'sm:w-44', 'sm:max-w-96', 'sm:grow', 'xl:w-56');
  });

  it('framed, it looks like the choices beside it: border, background, focus ring, 40 px, and the whole width of a phone', () => {
    const { frame } = box({ framed: true });
    expect(frame).toHaveClass('h-10', 'border', 'bg-background', 'focus-within:ring-2', 'w-full', 'sm:w-60');
    expect(frame.className).not.toContain('sm:max-w-96');
  });

  it('a page can give the frame another width and height', () => {
    const { frame } = box({ framed: true, className: 'sm:h-9 sm:w-96' });
    expect(frame).toHaveClass('h-10', 'sm:h-9', 'sm:w-96');
    expect(frame).not.toHaveClass('sm:w-60');
  });
});
