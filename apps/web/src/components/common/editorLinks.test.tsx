/** The link button of the two text editors: what ends up in the text, and the window that asks for the address. */
import { useState } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Editor } from '@tiptap/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pageAsks } from '@/lib/__tests__/windowAsks';
import { Dialog } from '../shared/Dialog';
import { Drawer } from '../shared/Drawer';
import InlineRichTextEditor from './InlineRichTextEditor';
import RichTextEditor from './RichTextEditor';

// jsdom has no layout; ProseMirror asks for it when it scrolls to the cursor.
const rect = () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;
for (const proto of [Range.prototype, Text.prototype, Element.prototype] as unknown as Array<Record<string, unknown>>) {
  proto.getClientRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} });
  proto.getBoundingClientRect = rect;
}
document.elementFromPoint ??= () => null;

const A = (href: string, text: string) => `<a target="_blank" rel="noopener noreferrer" href="${href}">${text}</a>`;
const EDITORS = {
  block: { Component: RichTextEditor, button: 'rte-link' },
  inline: { Component: InlineRichTextEditor, button: 'text-link' },
} as const;
type Kind = keyof typeof EDITORS;

const onChange = vi.fn();
const text = () => screen.getByTestId('text');
const editor = () => (text() as unknown as { editor: Editor }).editor;
const html = () => onChange.mock.calls.at(-1)?.[0] as string | undefined;
function show(kind: Kind, value: string) {
  const { Component } = EDITORS[kind];
  return render(<Component value={value} onChange={onChange} ariaLabel="Text" testId="text" />);
}
const mark = (from: number, to = from) => act(() => { editor().commands.setTextSelection({ from, to }); });
const press = (kind: Kind) => fireEvent.click(screen.getByTestId(EDITORS[kind].button));

const field = () => screen.getByLabelText('Address') as HTMLInputElement;
const typeAddress = (address: string) => fireEvent.change(field(), { target: { value: address } });
const linkWindow = () => screen.queryByTestId('link-dialog');

/** Presses Link and answers with the address. */
function link(kind: Kind, address: string) {
  press(kind);
  typeAddress(address);
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
}

beforeEach(() => {
  for (const ask of ['prompt', 'alert'] as const) vi.spyOn(window, ask).mockImplementation(() => { throw new Error('A browser window asked'); });
});
afterEach(() => { onChange.mockReset(); vi.restoreAllMocks(); });

describe('what the link button writes', () => {
  it('links the words that were marked', () => {
    show('block', '<p>Hello world</p>');
    mark(7, 12);
    link('block', ' https://example.com/a ');
    expect(html()).toBe(`<p>Hello ${A('https://example.com/a', 'world')}</p>`);
  });

  it('changes the whole link under the cursor', () => {
    show('block', `<p>See ${A('https://old.example.com', 'our page')} now</p>`);
    mark(8);
    link('block', 'https://new.example.com');
    expect(html()).toBe(`<p>See ${A('https://new.example.com', 'our page')} now</p>`);
  });

  it('an empty address removes the link under the cursor', () => {
    show('block', `<p>See ${A('https://old.example.com', 'our page')} now</p>`);
    mark(8);
    link('block', ' ');
    expect(html()).toBe('<p>See our page now</p>');
  });

  it('inline: links the whole text, whatever is marked', () => {
    show('inline', '<p>Hello world</p>');
    mark(7, 12);
    link('inline', 'https://example.com/a');
    expect(html()).toBe(`<p>${A('https://example.com/a', 'Hello world')}</p>`);
  });

  it('inline: an empty address removes every link', () => {
    show('inline', `<p>${A('https://old.example.com', 'Hello')} world</p>`);
    mark(2);
    link('inline', '');
    expect(html()).toBe('<p>Hello world</p>');
  });
});

describe.each(['block', 'inline'] as const)('the link window of the %s editor', (kind) => {
  it.each([
    ['no link', '<p>Hello</p>'],
    ['a link', `<p>${A('https://old.example.com', 'Hello')}</p>`],
  ])('with %s, a pasted address takes the place of what stands in the field', async (_what, value) => {
    const user = userEvent.setup();
    show(kind, value);
    mark(1, 6);
    press(kind);
    await waitFor(() => expect(field()).toHaveFocus());
    await user.paste('https://new.example.com');
    expect(field()).toHaveValue('https://new.example.com');
  });

  it('takes a variable of a template as the address', () => {
    show(kind, '<p>Hello</p>');
    mark(1, 6);
    link(kind, '{{link}}');
    expect(html()).toContain('href="{{link}}"');
  });

  it('an address that was stored before and is not changed is not refused', () => {
    show(kind, `<p>${A('/terms', 'Hello')}</p>`);
    mark(2);
    press(kind);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(linkWindow()).toBeNull();
    expect(editor().getHTML()).toBe(`<p>${A('/terms', 'Hello')}</p>`);
  });

  it('keys pressed in the window do not reach the page behind it', () => {
    const onKeyDown = vi.fn();
    const { Component } = EDITORS[kind];
    render(<div onKeyDown={onKeyDown}><Component value="<p>Hello</p>" onChange={onChange} ariaLabel="Text" testId="text" /></div>);
    press(kind);
    fireEvent.keyDown(field(), { key: 'ArrowDown', altKey: true });
    expect(onKeyDown).not.toHaveBeenCalled();
  });

  it.each(['Save', 'Cancel', 'Remove link'])('on a phone, %s does not count as leaving the text', async (answer) => {
    // There TipTap moves the focus at once, while the window is still open.
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Linux; Android 14)');
    const saved = vi.fn();
    const { Component } = EDITORS[kind];
    render(<div onBlur={saved}><Component value={`<p>${A('https://old.example.com', 'Hello')}</p>`} onChange={onChange} ariaLabel="Text" testId="text" /></div>);
    act(() => text().focus());
    mark(2);
    press(kind);
    await waitFor(() => expect(field()).toHaveFocus());
    const button = screen.getByRole('button', { name: answer });
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(text()).toHaveFocus());
    expect(saved).not.toHaveBeenCalled();
    act(() => text().blur());
    expect(saved).toHaveBeenCalledTimes(1);
  });

  it('opens in the address, which starts with https:// when there is no link, and offers no Remove', async () => {
    show(kind, '<p>Hello world</p>');
    press(kind);
    expect(screen.getByRole('dialog', { name: 'Add a link' })).toBeInTheDocument();
    expect(field()).toHaveValue('https://');
    await waitFor(() => expect(field()).toHaveFocus());
    expect(screen.queryByRole('button', { name: 'Remove link' })).toBeNull();
  });

  it('shows the address of the link that is there, and removes it', async () => {
    show(kind, `<p>See ${A('https://old.example.com', 'our page')} now</p>`);
    mark(8);
    press(kind);
    expect(screen.getByRole('dialog', { name: 'Change the link' })).toBeInTheDocument();
    expect(field()).toHaveValue('https://old.example.com');
    fireEvent.click(screen.getByRole('button', { name: 'Remove link' }));
    expect(html()).toBe('<p>See our page now</p>');
    expect(linkWindow()).toBeNull();
    await waitFor(() => expect(text()).toHaveFocus());
  });

  it('Enter in the address saves', () => {
    show(kind, '<p>Hello</p>');
    mark(1, 6);
    press(kind);
    typeAddress('https://example.com');
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(html()).toBe(`<p>${A('https://example.com', 'Hello')}</p>`);
    expect(linkWindow()).toBeNull();
  });

  it.each(['mailto:someone@example.com', 'javascript:alert(1)', '//evil.example', 'https://', 'http:// ', 'example.com', 'https://https://example.com'])(
    'refuses %s beside the field, keeps it there and links nothing', (address) => {
      show(kind, '<p>Hello</p>');
      mark(1, 6);
      link(kind, address);
      expect(field()).toHaveValue(address);
      expect(field()).toHaveAttribute('aria-invalid', 'true');
      expect(field()).toHaveAccessibleDescription('Only http:// and https:// links are allowed');
      expect(onChange).not.toHaveBeenCalled();
      // The next key takes the message away, and a right address is taken.
      typeAddress('https://example.com');
      expect(field()).not.toHaveAttribute('aria-invalid', 'true');
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(html()).toContain('href="https://example.com"');
    },
  );

  it('Cancel changes nothing, and the focus and the marked words are as before', async () => {
    show(kind, '<p>Hello world</p>');
    mark(7, 12);
    // By keyboard the button has the focus, not the text.
    screen.getByTestId(EDITORS[kind].button).focus();
    press(kind);
    await waitFor(() => expect(field()).toHaveFocus());
    typeAddress('https://example.com');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    expect(linkWindow()).toBeNull();
    await waitFor(() => expect(text()).toHaveFocus());
    expect(editor().state.selection).toMatchObject({ from: 7, to: 12 });
    expect(onChange).not.toHaveBeenCalled();
  });

  it.each([
    ['a dialog', (onClose: () => void, children: React.ReactNode) => <Dialog open onClose={onClose} title="Around it">{children}</Dialog>],
    ['a drawer', (onClose: () => void, children: React.ReactNode) => <Drawer open onClose={onClose} title="Around it">{children}</Drawer>],
  ] as const)('in %s, Escape closes the link window only', async (_where, around) => {
    const onClose = vi.fn();
    const { Component } = EDITORS[kind];
    render(around(onClose, <Component value="<p>Hello</p>" onChange={onChange} ariaLabel="Text" testId="text" />));
    await screen.findByTestId('text');
    press(kind);
    await waitFor(() => expect(field()).toHaveFocus());
    fireEvent.keyDown(field(), { key: 'Escape' });
    expect(linkWindow()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() => expect(text()).toHaveFocus());
    fireEvent.keyDown(text(), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('each way out asks once an address was typed, and closes at once before', async () => {
    show(kind, '<p>Hello</p>');
    const panel = () => linkWindow()!.closest('[role="dialog"]')!;
    for (const leave of [
      () => fireEvent.keyDown(field(), { key: 'Escape' }),
      () => fireEvent.click(panel().parentElement!),
      () => fireEvent.click(within(panel() as HTMLElement).getByRole('button', { name: 'Cancel' })),
    ]) {
      press(kind);
      typeAddress('https://example.com/long');
      leave();
      fireEvent.keyDown(screen.getByTestId('settings-discard-dialog'), { key: 'Escape' });
      await waitFor(() => expect(screen.queryByTestId('settings-discard-dialog')).toBeNull());
      expect(field()).toHaveValue('https://example.com/long');
      expect(pageAsks()).toBe(true);
      typeAddress('https://');
      expect(pageAsks()).toBe(false);
      leave();
      expect(linkWindow()).toBeNull();
    }
  });

  it('a page that saves when the text is left does not save while the window is open, and the marked words get the link', async () => {
    // As a quote's text block: it saves on blur, and the server's text comes back in `value`.
    const saved = vi.fn();
    function Page() {
      const [value, setValue] = useState('<p>Hello world</p>');
      const { Component } = EDITORS[kind];
      return (
        <div onBlur={saved}>
          <Component value={value} onChange={(next) => { onChange(next); setValue(next); }} ariaLabel="Text" testId="text" />
          <button type="button" onClick={() => setValue('<p>Hello there world</p>')}>Server answers</button>
        </div>
      );
    }
    render(<Page />);
    act(() => text().focus());
    mark(7, 12);
    press(kind);
    await waitFor(() => expect(field()).toHaveFocus());
    expect(saved).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Server answers'));
    typeAddress('https://example.com');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Save' }));
    const linked = kind === 'block' ? `<p>Hello ${A('https://example.com', 'world')}</p>` : `<p>${A('https://example.com', 'Hello world')}</p>`;
    expect(html()).toBe(linked);
    expect(editor().getHTML()).toBe(linked);
    await waitFor(() => expect(text()).toHaveFocus());
    act(() => text().blur());
    expect(saved).toHaveBeenCalled();
  });

  it('takes a text that came while the window was open once it is cancelled', async () => {
    const { rerender } = show(kind, '<p>Hello</p>');
    press(kind);
    const { Component } = EDITORS[kind];
    rerender(<Component value="<p>Newer</p>" onChange={onChange} ariaLabel="Text" testId="text" />);
    expect(text()).toHaveTextContent('Hello');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(text()).toHaveTextContent('Newer'));
  });
});

it.each([['before', 5], ['behind', 13]] as const)('with the cursor right %s a link, the window is about that link', (_where, at) => {
  show('block', `<p>See ${A('https://old.example.com', 'our page')} now</p>`);
  mark(at);
  press('block');
  expect(screen.getByRole('dialog', { name: 'Change the link' })).toBeInTheDocument();
  expect(field()).toHaveValue('https://old.example.com');
});

it('words marked right behind a link get a link of their own', () => {
  show('block', `<p>See ${A('https://old.example.com', 'our page')} now</p>`);
  mark(13, 17);
  press('block');
  expect(field()).toHaveValue('https://');
  typeAddress('https://new.example.com');
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(html()).toBe(`<p>See ${A('https://old.example.com', 'our page')}${A('https://new.example.com', ' now')}</p>`);
});

it('inline: finds a link that is not under the cursor, since it changes the whole text', () => {
  show('inline', `<p>See ${A('https://old.example.com', 'our page')} now</p>`);
  mark(1);
  press('inline');
  expect(field()).toHaveValue('https://old.example.com');
});

it('inline: an address that makes the text too long is told in the window and stays there', () => {
  render(<InlineRichTextEditor value="<p>Hello</p>" onChange={onChange} ariaLabel="Text" testId="text" maxLength={120} />);
  const long = `https://example.com/${'x'.repeat(80)}`;
  link('inline', long);
  expect(field()).toHaveValue(long);
  expect(field()).toHaveAccessibleDescription('With this address the text is too long. Use a shorter one.');
  expect(editor().getHTML()).toBe('<p>Hello</p>');
  typeAddress('https://example.com');
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(html()).toBe(`<p>${A('https://example.com', 'Hello')}</p>`);
});
