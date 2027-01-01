import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import RichTextEditor from './RichTextEditor';

// TipTap/ProseMirror wire up clipboard + drag handlers when the EditorView is
// constructed. jsdom ships neither constructor, so provide minimal no-op
// polyfills here (test-file scoped — keep the blast radius local per brief).
class FakeDataTransfer {
  items = [] as unknown[];
  files = [] as unknown[];
  getData() {
    return '';
  }
  setData() {}
}
if (typeof (globalThis as { ClipboardEvent?: unknown }).ClipboardEvent === 'undefined') {
  class ClipboardEventPolyfill extends Event {
    clipboardData = new FakeDataTransfer();
    constructor(type: string, init?: EventInit) {
      super(type, init);
    }
  }
  (globalThis as { ClipboardEvent?: unknown }).ClipboardEvent = ClipboardEventPolyfill;
}
if (typeof (globalThis as { DragEvent?: unknown }).DragEvent === 'undefined') {
  class DragEventPolyfill extends Event {
    dataTransfer = new FakeDataTransfer();
    constructor(type: string, init?: EventInit) {
      super(type, init);
    }
  }
  (globalThis as { DragEvent?: unknown }).DragEvent = DragEventPolyfill;
}

// ProseMirror computes caret coordinates (scrollToSelection) after every
// command via getClientRects(); jsdom implements neither getClientRects nor
// getBoundingClientRect on Range/Text, so stub empty rects (test-file scoped).
const emptyRect = () =>
  ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;
const emptyRectList = () =>
  ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
for (const proto of [Range.prototype, Text.prototype, Element.prototype]) {
  (proto as unknown as { getClientRects: () => DOMRectList }).getClientRects = emptyRectList;
  (proto as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = emptyRect;
}

const TOOLBAR_TESTIDS = [
  'rte-bold',
  'rte-italic',
  'rte-underline',
  'rte-h3',
  'rte-h4',
  'rte-bullet-list',
  'rte-ordered-list',
  'rte-link',
  'rte-insert-table',
];

describe('RichTextEditor', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('renders all toolbar buttons by data-testid', () => {
    render(
      <RichTextEditor value="" onChange={() => {}} ariaLabel="Proposal text" testId="rte-test" />,
    );
    for (const testId of TOOLBAR_TESTIDS) {
      expect(screen.getByTestId(testId)).toBeInTheDocument();
    }
  });

  it('pairs the prose typography class with dark:prose-invert (#7177)', () => {
    render(
      <RichTextEditor value="<p>Hello</p>" onChange={() => {}} ariaLabel="Proposal text" testId="rte-test" />,
    );
    const editable = screen.getByTestId('rte-test');
    expect(editable).toHaveClass('prose');
    expect(editable).toHaveClass('dark:prose-invert');
  });

  it('exposes the editable region with the provided aria-label and testId', () => {
    render(
      <RichTextEditor value="<p>Hello</p>" onChange={() => {}} ariaLabel="Proposal text" testId="rte-test" />,
    );
    const editable = screen.getByTestId('rte-test');
    expect(editable).toHaveAttribute('contenteditable', 'true');
    expect(editable).toHaveAttribute('aria-label', 'Proposal text');
    expect(editable.textContent).toContain('Hello');
  });

  it('emits subset HTML through onChange when a toolbar command runs', async () => {
    const onChange = vi.fn();
    render(
      <RichTextEditor value="<p>Hello</p>" onChange={onChange} ariaLabel="Proposal text" testId="rte-test" />,
    );
    fireEvent.click(screen.getByTestId('rte-bullet-list'));
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    const emitted = onChange.mock.calls.at(-1)?.[0] as string;
    expect(emitted).toContain('<ul>');
    // Nothing outside the sanitizer subset should ever be produced.
    expect(emitted).not.toMatch(/<script|<blockquote|<pre|<code|<hr/);
  });

  it('normalizes marks to the subset (strong/em/u), never <b>/<i>', () => {
    // Legacy-style tags must parse into the sanitizer subset: <b> -> <strong>,
    // <i> -> <em>. This proves the editor can never re-emit the disallowed tags.
    render(
      <RichTextEditor
        value="<p><b>Bold</b> <i>Ital</i> <u>Und</u></p>"
        onChange={() => {}}
        ariaLabel="Proposal text"
        testId="rte-test"
      />,
    );
    const editable = screen.getByTestId('rte-test');
    expect(editable.querySelector('strong')).not.toBeNull();
    expect(editable.querySelector('em')).not.toBeNull();
    expect(editable.querySelector('u')).not.toBeNull();
    expect(editable.querySelector('b')).toBeNull();
    expect(editable.querySelector('i')).toBeNull();
  });

  it('rejects a non-http(s) link scheme (mailto:) with a message in the window and sets no link', async () => {
    const address = 'mailto:evil@example.com';
    const onChange = vi.fn();
    render(
      <RichTextEditor value="<p>Hello</p>" onChange={onChange} ariaLabel="Proposal text" testId="rte-test" />,
    );

    fireEvent.click(screen.getByTestId('rte-link'));
    // An input drops line breaks itself; the scheme is refused all the same.
    fireEvent.change(screen.getByTestId('link-dialog-address'), { target: { value: address } });
    fireEvent.click(screen.getByTestId('link-dialog-save'));

    expect(screen.getByRole('alert')).toHaveTextContent('Only http:// and https:// links are allowed');
    // The disallowed scheme must never make it into emitted HTML.
    const emitted = onChange.mock.calls.map((c) => c[0] as string).join('');
    expect(emitted).not.toContain('mailto:');
  });

  it.each([
    ['a tab', 'java\tscript:alert(1)'],
    ['a newline', 'java\nscript:alert(1)'],
    ['a leading control character', '\u0001javascript:alert(1)'],
    ['an inner zero-width space', 'java\u200bscript:alert(1)'],
    ['an inner no-break space', 'java\u00a0script:alert(1)'],
    ['an inner ideographic space', 'java\u3000script:alert(1)'],
    ['a leading byte-order mark', '\ufeffjavascript:alert(1)'],
  ])('refuses a link whose scheme is split by %s, as the server does', async (_label, address) => {
    const onChange = vi.fn();
    render(
      <RichTextEditor value="<p>Hello</p>" onChange={onChange} ariaLabel="Proposal text" testId="rte-test" />,
    );

    fireEvent.click(screen.getByTestId('rte-link'));
    // An input drops line breaks itself; the scheme is refused all the same.
    fireEvent.change(screen.getByTestId('link-dialog-address'), { target: { value: address } });
    fireEvent.click(screen.getByTestId('link-dialog-save'));

    expect(screen.getByRole('alert')).toHaveTextContent('Only http:// and https:// links are allowed');
    const emitted = onChange.mock.calls.map((c) => c[0] as string).join('');
    expect(emitted).not.toContain('script:');
  });

  it('rejects a protocol-relative link (//host) with a message in the window and sets no link', async () => {
    // The server sanitizer (richTextSanitize.ts, allowProtocolRelative:false)
    // strips `//evil.example`, so the editor must reject it up front rather than
    // accept a link the server will silently drop.
    const address = '//evil.example';
    const onChange = vi.fn();
    render(
      <RichTextEditor value="<p>Hello</p>" onChange={onChange} ariaLabel="Proposal text" testId="rte-test" />,
    );

    fireEvent.click(screen.getByTestId('rte-link'));
    // An input drops line breaks itself; the scheme is refused all the same.
    fireEvent.change(screen.getByTestId('link-dialog-address'), { target: { value: address } });
    fireEvent.click(screen.getByTestId('link-dialog-save'));

    expect(screen.getByRole('alert')).toHaveTextContent('Only http:// and https:// links are allowed');
    const emitted = onChange.mock.calls.map((c) => c[0] as string).join('');
    expect(emitted).not.toContain('//evil.example');
  });

  it('renders links with rel="noopener noreferrer" (no nofollow) matching the server sanitizer', () => {
    // TipTap's Link default adds a trailing `nofollow`; the sanitizer stores
    // rel="noopener noreferrer". The editor is configured to emit the sanitizer's
    // exact rel so a link-bearing block settles to "saved" instead of re-PATCHing.
    render(
      <RichTextEditor
        value='<p><a href="https://ex.com">Link</a></p>'
        onChange={() => {}}
        ariaLabel="Proposal text"
        testId="rte-test"
      />,
    );
    const anchor = screen.getByTestId('rte-test').querySelector('a');
    expect(anchor).not.toBeNull();
    expect(anchor?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(anchor?.getAttribute('rel')).not.toContain('nofollow');
  });

  it('strips content outside the allowed subset (blockquote/code)', () => {
    render(
      <RichTextEditor
        value="<blockquote><p>Quote</p></blockquote><pre><code>x=1</code></pre><p>Body</p>"
        onChange={() => {}}
        ariaLabel="Proposal text"
        testId="rte-test"
      />,
    );
    const editable = screen.getByTestId('rte-test');
    expect(editable.querySelector('blockquote')).toBeNull();
    expect(editable.querySelector('pre')).toBeNull();
    expect(editable.querySelector('code')).toBeNull();
    expect(editable.textContent).toContain('Body');
  });

  // Issue #3484: tables are part of the subset now. What matters here is that
  // the editor emits EXACTLY the shape the API sanitizer keeps — anything else
  // (an inline width style, a <colgroup>, default colspan/rowspan attributes, a
  // <p> wrapper inside a cell) is rewritten server-side, which leaves the block
  // permanently dirty and toasts a bogus "markup removed" warning on every blur.
  describe('tables (#3484)', () => {
    it('emits attribute-free <table><tbody><tr><th|td> with no colgroup or width style', async () => {
      const onChange = vi.fn();
      render(
        <RichTextEditor value="<p>Hello</p>" onChange={onChange} ariaLabel="Proposal text" testId="rte-test" />,
      );

      fireEvent.click(screen.getByTestId('rte-insert-table'));
      await waitFor(() => expect(onChange).toHaveBeenCalled());
      const emitted = onChange.mock.calls.at(-1)?.[0] as string;

      expect(emitted).toContain('<table><tbody><tr><th></th>');
      expect(emitted).not.toMatch(/<colgroup|<col\b/);
      expect(emitted).not.toMatch(/<table[^>]+>/); // no attributes on <table>
      expect(emitted).not.toMatch(/<(?:td|th)[^>]+>/); // no colspan/rowspan/colwidth
      // Cells are inline-only: no paragraph wrapper for the sanitizer to flatten.
      expect(emitted).not.toMatch(/<(?:td|th)><p>/);
    });

    it('reveals row/column controls only while the caret is inside a table', async () => {
      render(
        <RichTextEditor value="<p>Hello</p>" onChange={() => {}} ariaLabel="Proposal text" testId="rte-test" />,
      );
      expect(screen.queryByTestId('rte-table-add-row')).toBeNull();

      fireEvent.click(screen.getByTestId('rte-insert-table'));

      await waitFor(() => expect(screen.getByTestId('rte-table-add-row')).toBeInTheDocument());
      for (const testId of ['rte-table-delete-row', 'rte-table-add-column', 'rte-table-delete-column', 'rte-table-delete']) {
        expect(screen.getByTestId(testId)).toBeInTheDocument();
      }
    });

    it('splits a merged (colspan) cell instead of desyncing the model from the DOM', () => {
      // A Word/Google-Docs table routinely carries colspan. TipTap parses it
      // into a real span on the node, so suppressing the attribute at render
      // time alone would draw fewer <td>s than the model spans — misaligning
      // the table in the editor and desyncing cell hit-testing. Clamping on
      // parse makes prosemirror-tables pad the row into a proper grid instead.
      const onChange = vi.fn();
      render(
        <RichTextEditor
          value="<table><tbody><tr><td colspan='2'>merged</td></tr><tr><td>b</td><td>c</td></tr></tbody></table>"
          onChange={onChange}
          ariaLabel="Proposal text"
          testId="rte-test"
        />,
      );
      const rows = screen.getByTestId('rte-test').querySelectorAll('tr');
      expect(rows).toHaveLength(2);
      // Every row is rendered with the same physical cell count.
      expect(rows[0]!.querySelectorAll('td')).toHaveLength(rows[1]!.querySelectorAll('td').length);
      expect(rows[0]!.querySelector('td')?.getAttribute('colspan')).toBeNull();
      expect(screen.getByTestId('rte-test').textContent).toContain('merged');
    });

    it('renders a stored table value instead of collapsing it to text', () => {
      render(
        <RichTextEditor
          value="<table><thead><tr><th>Item</th><th>Price</th></tr></thead><tbody><tr><td>Setup</td><td>$500</td></tr></tbody></table>"
          onChange={() => {}}
          ariaLabel="Proposal text"
          testId="rte-test"
        />,
      );
      const editable = screen.getByTestId('rte-test');
      expect(editable.querySelector('table')).not.toBeNull();
      expect(editable.querySelectorAll('tr')).toHaveLength(2);
      expect(editable.querySelector('th')?.textContent).toBe('Item');
      expect(editable.textContent).toContain('$500');
    });
  });
});
