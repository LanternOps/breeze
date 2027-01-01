/** What a document (invoice, quote) needs of the layout: a header that stays in view, and an editor that outlives its tab. */
import { useEffect, useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RecordPage } from './RecordPage';
import type { RecordTab } from './types';

vi.mock('@/stores/aiStore', () => ({ useAiStore: (select: (s: unknown) => unknown) => select({ setPageContext: () => undefined }) }));

const gone = vi.fn();
function Editor() {
  const [text, setText] = useState('');
  useEffect(() => gone, []);
  return <input aria-label="Line" value={text} onChange={(e) => setText(e.target.value)} />;
}

const RECORD = {};
const tabs = (withEditor: boolean): RecordTab<object>[] => [
  ...(withEditor ? [{ id: 'editor', label: 'Editor', icon: null, keepMounted: true, render: () => <Editor /> }] : []),
  { id: 'preview', label: 'Preview', icon: null, render: () => <p>The document</p> },
];

const page = ({ pinned, withEditor = true }: { pinned?: boolean; withEditor?: boolean } = {}) => (
  <main>
    <RecordPage<object>
      kind="invoice"
      id="a"
      object="invoice"
      home={{ href: '/', label: 'Home' }}
      testId="doc"
      record={RECORD}
      status="ready"
      pinned={pinned}
      breadcrumbs={() => [{ label: 'Invoices', href: '/billing/invoices' }, { label: 'INV-1' }]}
      header={() => ({
        title: 'INV-1',
        status: { label: 'Void', role: 'neutral', className: 'line-through' },
        scope: { orgId: null },
        actions: [],
      })}
      tabs={() => tabs(withEditor)}
      tabStripTestId="doc-tabs"
    />
  </main>
);

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(2000);
  window.history.replaceState(null, '', '/x');
});

describe('a tab that stays mounted', () => {
  it('keeps what was typed while another tab is open, out of sight and out of reach', () => {
    render(page());
    fireEvent.change(screen.getByRole('textbox', { name: 'Line' }), { target: { value: 'Half-typed' } });
    fireEvent.click(screen.getByTestId('doc-tab-preview'));
    expect(screen.getByText('The document')).toBeVisible();
    expect(screen.getByLabelText('Line')).not.toBeVisible();
    // Only the selected panel is one for assistive technology.
    expect(screen.getAllByRole('tabpanel')).toHaveLength(1);
    fireEvent.click(screen.getByTestId('doc-tab-editor'));
    expect(screen.getByRole('textbox', { name: 'Line' })).toHaveValue('Half-typed');
    expect(screen.queryByText('The document')).toBeNull();
    expect(gone).not.toHaveBeenCalled();
  });

  it('goes with its tab', () => {
    const view = render(page());
    view.rerender(page({ withEditor: false }));
    expect(screen.queryByLabelText('Line')).toBeNull();
    expect(gone).toHaveBeenCalledTimes(1);
  });
});

describe('a pinned header', () => {
  it('holds the title, the actions and the tabs in one block that stays in view, and not the content', () => {
    render(page({ pinned: true }));
    const block = screen.getByTestId('doc-pinned');
    expect(block).toHaveClass('sticky');
    expect(block).toContainElement(screen.getByTestId('doc-title'));
    expect(block).toContainElement(screen.getByTestId('doc-tabs'));
    expect(block).not.toContainElement(screen.getByRole('tabpanel'));
    // Every line of it is taken from the document below: no card around it.
    expect(screen.getByTestId('doc-header')).not.toHaveClass('p-6');
  });

  it('is not there unless the page asks', () => {
    render(page());
    expect(screen.queryByTestId('doc-pinned')).toBeNull();
    expect(screen.getByTestId('doc-header')).toHaveClass('p-6');
  });

  it('starts another tab at its top, and leaves the place alone otherwise', () => {
    const view = render(page({ pinned: true }));
    const scrollTo = vi.fn();
    screen.getByRole('main').scrollTo = scrollTo;
    view.rerender(page({ pinned: true }));
    expect(scrollTo).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('doc-tab-preview'));
    expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 0 });
  });
});

it('a status can carry a class of its own (a void document is struck through)', () => {
  render(page());
  expect(screen.getByTestId('doc-status')).toHaveClass('line-through');
});
