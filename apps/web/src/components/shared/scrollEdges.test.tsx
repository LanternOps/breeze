import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useEdgeStrip } from './scrollEdges';

const TABS = ['one', 'two', 'three', 'four'];
const TAB = 100;
const WINDOW = 250;

function Strip({ open, content = 'en' }: { open: string; content?: string }) {
  const strip = useEdgeStrip(content, open);
  return (
    <nav ref={strip.ref} className={strip.shade} data-testid="strip">
      {TABS.map((tab) => <a key={tab} href={`#${tab}`} aria-current={tab === open ? 'page' : undefined}>{tab}</a>)}
    </nav>
  );
}

/** Four tabs of 100 px each in a window of 250 px; jsdom lays nothing out. */
function layOut() {
  const left = new WeakMap<object, number>();
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(WINDOW);
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(TABS.length * TAB);
  vi.spyOn(Element.prototype, 'scrollLeft', 'get').mockImplementation(function (this: Element) { return left.get(this) ?? 0; });
  vi.spyOn(Element.prototype, 'scrollLeft', 'set').mockImplementation(function (this: Element, value: number) { left.set(this, Math.min(value, TABS.length * TAB - WINDOW)); });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const at = TABS.indexOf(this.textContent ?? '');
    const start = at < 0 ? 0 : at * TAB - (this.parentElement?.scrollLeft ?? 0);
    return { left: start, right: start + (at < 0 ? WINDOW : TAB) } as DOMRect;
  });
}
afterEach(() => { vi.restoreAllMocks(); });

const strip = () => screen.getByTestId('strip');

describe('useEdgeStrip', () => {
  it('shades the edge that has more behind it, and follows the strip', () => {
    layOut();
    render(<Strip open="one" />);
    expect(strip().className).toContain('to_left');
    expect(strip().className).not.toContain('to_right');
    strip().scrollLeft = 150;
    fireEvent.scroll(strip());
    expect(strip().className).toContain('to_right');
    expect(strip().className).not.toContain('to_left');
  });

  it('shows the open entry whole, at first and when another one opens', () => {
    layOut();
    const { rerender } = render(<Strip open="four" />);
    expect(strip().scrollLeft).toBe(150);
    rerender(<Strip open="one" />);
    expect(strip().scrollLeft).toBe(0);
  });

  it('looks again when the words change', () => {
    layOut();
    const { rerender } = render(<Strip open="four" />);
    strip().scrollLeft = 0;
    rerender(<Strip open="four" content="de-DE" />);
    expect(strip().scrollLeft).toBe(150);
  });
});
