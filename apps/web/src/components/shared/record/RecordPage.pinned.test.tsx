/** What a document (invoice, quote) needs of the layout: a header that stays in view, and an editor that outlives its tab. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { useEffect, useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
    // On a phone it took half the window: there it scrolls away with the page.
    expect(block).toHaveClass('sticky', 'max-sm:static');
    // So it did in a low window (286 of 600 px for a quote in German).
    expect(block).toHaveClass('[@media(max-height:699px)]:static');
    expect(block).toContainElement(screen.getByTestId('doc-title'));
    expect(block).toContainElement(screen.getByTestId('doc-tabs'));
    expect(block).not.toContainElement(screen.getByRole('tabpanel'));
    // Every line of it is taken from the document below: no card around it.
    expect(screen.getByTestId('doc-header')).not.toHaveClass('p-6');
  });

  it('reaches up no further than the distance below the notices of the frame, at any width', () => {
    render(page({ pinned: true }));
    // jsdom has no layout: `mb-4` under a notice (the line about MFA), so `-mt-4` here and no more from `md:` on.
    const pulled = screen.getByTestId('doc-pinned').className.split(/\s+/).filter((name) => name.includes('-mt-'));
    expect(pulled).toEqual(['-mt-4']);
    for (const notice of ['auth/MfaPolicyOffBanner', 'auth/MfaEnrollmentGraceBanner', 'trust/TrustProbationBanner', 'devices/MigrationRequiredBanner']) {
      expect(readFileSync(join(process.cwd(), `src/components/${notice}.tsx`), 'utf8'), notice).toMatch(/\bmb-4\b/);
    }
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

describe('the keyboard under a pinned header', () => {
  /** The browser brings a focused element into view inside the scroll-padding: what the header covers is not view.
   *  8 px more leave room for the focus ring. */
  let height = 0;
  let position = 'sticky';
  let observers: { callback: () => void; of?: Element }[] = [];
  const resized = (testId: string) => observers.filter((o) => o.of === screen.getByTestId(testId)).forEach((o) => o.callback());
  beforeEach(() => {
    height = 240;
    position = 'sticky';
    observers = [];
    // jsdom knows no Tailwind: the style sheet of the page says whether the header stays.
    const computed = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => (
      (element as HTMLElement).dataset.testid === 'doc-pinned' ? ({ position } as CSSStyleDeclaration) : computed(element, pseudo)
    ));
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === 'doc-pinned' ? height : 0;
    });
    vi.stubGlobal('ResizeObserver', class {
      entry: (typeof observers)[number];
      constructor(callback: () => void) { observers.push(this.entry = { callback }); }
      observe(element: Element) { this.entry.of ??= element; }
      disconnect() {}
    });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('keeps what gets the focus below the header, also when the header grows', () => {
    render(page({ pinned: true }));
    const main = screen.getByRole('main');
    expect(main.style.scrollPaddingTop).toBe('248px');
    height = 320;
    act(() => resized('doc-pinned'));
    expect(main.style.scrollPaddingTop).toBe('328px');
  });

  it('keeps no place for a header that scrolls away, as on a phone, also when the window is turned', () => {
    position = 'static';
    render(page({ pinned: true }));
    const main = screen.getByRole('main');
    expect(main.style.scrollPaddingTop).toBe('');
    position = 'sticky';
    act(() => resized('doc-pinned'));
    expect(main.style.scrollPaddingTop).toBe('248px');
    position = 'static';
    act(() => resized('doc-pinned'));
    expect(main.style.scrollPaddingTop).toBe('');
  });

  it('follows a window that only gets lower: the header keeps its size then, and tells nothing', () => {
    render(page({ pinned: true }));
    const main = screen.getByRole('main');
    expect(main.style.scrollPaddingTop).toBe('248px');
    position = 'static';
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(main.style.scrollPaddingTop).toBe('');
    position = 'sticky';
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(main.style.scrollPaddingTop).toBe('248px');
  });

  it('gives the place back when the page goes', () => {
    const view = render(<main><div>{null}</div></main>);
    view.rerender(page({ pinned: true }));
    const main = screen.getByRole('main');
    expect(main.style.scrollPaddingTop).toBe('248px');
    view.rerender(<main><p>Another page</p></main>);
    expect(main.style.scrollPaddingTop).toBe('');
  });

  it('leaves the page alone without a pinned header', () => {
    render(page());
    expect(screen.getByRole('main').style.scrollPaddingTop).toBe('');
  });
});

it('a status can carry a class of its own (a void document is struck through)', () => {
  render(page());
  expect(screen.getByTestId('doc-status')).toHaveClass('line-through');
});
