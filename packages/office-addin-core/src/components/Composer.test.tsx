import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor } from '@testing-library/react';
import { Composer } from './Composer';
import type { WorkbookContextKind } from '../api/types';

afterEach(cleanup);

/**
 * Composer is host-NEUTRAL: it takes the selection fns
 * (`captureSelectionAddress` / `subscribeSelectionChanged`) as props (threaded
 * from ChatPane via the Excel adapter) and never imports `Excel.*` or the
 * concrete `excelHostAdapter` itself. The selection chip is driven by the
 * injected `useSelectionAddress` rhythm.
 */
function selectionProps(address: string | undefined) {
  return {
    captureSelectionAddress: vi.fn(async () => address),
    subscribeSelectionChanged: vi.fn(() => () => undefined),
  };
}

const baseProps = {
  draft: '',
  busy: false,
  contextKind: 'selection' as WorkbookContextKind,
  onDraftChange: () => {},
  onContextKindChange: () => {},
  onSend: () => {},
};

describe('Composer: Stop in the place of Send', () => {
  const pane = (props: object) => <Composer {...baseProps} {...selectionProps(undefined)} {...props} />;

  it('is a button of its own, as large as Send, and does not send the form', () => {
    const onStop = vi.fn();
    const onSend = vi.fn();
    const { rerender } = render(pane({ draft: 'next question', onSend }));
    const size = (el: HTMLElement) => el.className.split(' ').filter((c) => /^(w-|p[xy]?-|text-sm|self-)/.test(c));
    const sendSize = size(screen.getByRole('button', { name: 'Send' }));
    expect(sendSize).toContain('w-16');
    rerender(pane({ draft: 'next question', busy: true, canStop: true, onStop, onSend }));
    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
    const stop = screen.getByRole('button', { name: 'Stop answer' }) as HTMLButtonElement;
    expect(size(stop)).toEqual(sendSize);
    expect(stop.type).toBe('button');
    fireEvent.click(stop);
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();
  });

  it('the second click of a double click on Send does not stop the answer', () => {
    const onStop = vi.fn();
    render(pane({ busy: true, canStop: true, onStop }));
    fireEvent.click(screen.getByTestId('composer-stop'), { detail: 2 });
    expect(onStop).not.toHaveBeenCalled();
  });

  it('is off only while its own request is under way, also when the answer has ended meanwhile', () => {
    const { rerender } = render(pane({ busy: true, canStop: true, stopping: true }));
    expect((screen.getByTestId('composer-stop') as HTMLButtonElement).disabled).toBe(true);
    rerender(pane({ busy: true, canStop: true }));
    expect((screen.getByTestId('composer-stop') as HTMLButtonElement).disabled).toBe(false);
  });

  it('when the answer has ended, the focus goes from Stop to the text field', () => {
    const { rerender } = render(pane({ busy: true, canStop: true }));
    screen.getByTestId('composer-stop').focus();
    fireEvent.click(screen.getByTestId('composer-stop'));
    rerender(pane({ busy: true, canStop: true, stopping: true }));
    // A browser takes the focus from a button that is switched off; jsdom does not.
    screen.getByTestId('composer-stop').blur();
    rerender(pane({ busy: true, canStop: true }));
    expect(document.activeElement).toBe(screen.getByTestId('composer-stop'));
    rerender(pane({}));
    expect(document.activeElement).toBe(screen.getByTestId('composer-input'));
  });

  it('but not when the person has gone somewhere else, in the pane or in the document', () => {
    const { rerender } = render(pane({ busy: true, canStop: true }));
    screen.getByTestId('composer-stop').focus();
    screen.getByTestId('context-select').focus();
    rerender(pane({}));
    expect(document.activeElement).toBe(screen.getByTestId('context-select'));

    rerender(pane({ busy: true, canStop: true }));
    screen.getByTestId('composer-stop').focus();
    const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    rerender(pane({}));
    hasFocus.mockRestore();
    expect(document.activeElement).not.toBe(screen.getByTestId('composer-input'));
  });
});

describe('Composer', () => {
  it('renders the composer input and send button', () => {
    render(<Composer {...baseProps} {...selectionProps(undefined)} />);
    expect(screen.getByTestId('composer-input')).toBeTruthy();
    expect(screen.getByTestId('composer-send')).toBeTruthy();
  });

  it('reads the injected selection address and shows it in the context chip', async () => {
    const props = selectionProps('Sheet1!B2');
    render(<Composer {...baseProps} {...props} />);
    await waitFor(() =>
      expect(screen.getByTestId('context-chip').textContent).toContain('B2'),
    );
    expect(props.captureSelectionAddress).toHaveBeenCalled();
    expect(props.subscribeSelectionChanged).toHaveBeenCalled();
  });

  it('shows the sheet name in the chip when contextKind is sheet', async () => {
    render(
      <Composer {...baseProps} contextKind="sheet" {...selectionProps('Budget!A1:B2')} />,
    );
    await waitFor(() =>
      expect(screen.getByTestId('context-chip').textContent).toContain('Budget'),
    );
  });

  it('shows "(none)" when contextKind is none', () => {
    render(<Composer {...baseProps} contextKind="none" {...selectionProps('Sheet1!B2')} />);
    expect(screen.getByTestId('context-chip').textContent).toContain('(none)');
  });

  it('calls onSend when the form is submitted', () => {
    const onSend = vi.fn();
    render(
      <Composer
        {...baseProps}
        draft="hello"
        onSend={onSend}
        {...selectionProps(undefined)}
      />,
    );
    fireEvent.click(screen.getByTestId('composer-send'));
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('calls onDraftChange as the user types', () => {
    const onDraftChange = vi.fn();
    render(
      <Composer {...baseProps} onDraftChange={onDraftChange} {...selectionProps(undefined)} />,
    );
    fireEvent.change(screen.getByTestId('composer-input'), { target: { value: 'hi' } });
    expect(onDraftChange).toHaveBeenCalledWith('hi');
  });

  it('uses the Excel default context options and placeholder when none are provided', () => {
    render(<Composer {...baseProps} {...selectionProps(undefined)} />);
    const options = Array.from(
      screen.getByTestId('context-select').querySelectorAll('option'),
    ).map((o) => o.textContent);
    expect(options).toEqual(['Selection', 'Whole sheet', '(none)']);
    expect(screen.getByTestId('composer-input').getAttribute('placeholder')).toBe(
      'Ask anything about this workbook…',
    );
  });

  it('does not crash when the selection label is not an Excel address (Excel default)', async () => {
    // Regression: a host that inherits the Excel default chip but whose label is
    // a "Slide 2"/text snippet (e.g. PowerPoint missing formatContextChip) used
    // to throw `Unsupported address` inside parseAddress → blank pane. The chip
    // must render the snippet instead of throwing.
    const props = selectionProps('Slide 2');
    expect(() => render(<Composer {...baseProps} {...props} />)).not.toThrow();
    await waitFor(() =>
      expect(screen.getByTestId('context-chip').textContent).toContain('Slide 2'),
    );
  });

  it('uses a host-supplied formatContextChip instead of the Excel address default', async () => {
    // Word's label is a free-text snippet, not a range — the host formatter must
    // win so the chip shows the snippet verbatim (no `parseAddress`/`stripSheet`).
    const formatContextChip = vi.fn(
      (kind: WorkbookContextKind, label: string | undefined) =>
        kind === 'none' ? 'No document data' : label ? `Selection: ${label}` : 'Selection',
    );
    render(
      <Composer
        {...baseProps}
        {...selectionProps('Hello! World')}
        formatContextChip={formatContextChip}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId('context-chip').textContent).toBe('Selection: Hello! World'),
    );
    // The Excel default would have stripped everything before the `!` → "World".
    expect(screen.getByTestId('context-chip').textContent).not.toContain('Sheet');
    expect(formatContextChip).toHaveBeenCalledWith('selection', 'Hello! World');
  });

  it('puts an explanatory tooltip on the context picker and chip', () => {
    render(<Composer {...baseProps} {...selectionProps(undefined)} documentNoun="email" />);
    const title = screen.getByTestId('context-select').getAttribute('title');
    expect(title).toBe(
      'Choose what goes with your question. With "(none)" nothing of this email is added to it. The assistant can still read the open email when it needs it.',
    );
    expect(screen.getByTestId('context-chip').getAttribute('title')).toBe(title);
  });

  it('the text field has a visible label, and the picker a short name', () => {
    render(<Composer {...baseProps} {...selectionProps(undefined)} />);
    expect(screen.getByLabelText('Your question')).toBe(screen.getByTestId('composer-input'));
    expect(screen.getByLabelText('Send with your question')).toBe(screen.getByTestId('context-select'));
  });

  it('renders host-supplied contextOptions and composerPlaceholder when provided', () => {
    const contextOptions = [
      { value: 'selection' as WorkbookContextKind, label: 'This email' },
      { value: 'none' as WorkbookContextKind, label: 'No email data' },
    ];
    render(
      <Composer
        {...baseProps}
        {...selectionProps(undefined)}
        contextOptions={contextOptions}
        composerPlaceholder="Ask about this email…"
      />,
    );
    const options = Array.from(
      screen.getByTestId('context-select').querySelectorAll('option'),
    ).map((o) => o.textContent);
    expect(options).toEqual(['This email', 'No email data']);
    expect(screen.getByTestId('composer-input').getAttribute('placeholder')).toBe(
      'Ask about this email…',
    );
  });
});
