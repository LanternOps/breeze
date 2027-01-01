import { render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useStickyScrollPadding } from './useStickyScrollPadding';

const heights: Record<string, number> = {};
let observed: (() => void) | null = null;
const disconnect = vi.fn();

function Harness() {
  const root = useRef<HTMLDivElement>(null);
  const top = useRef<HTMLDivElement>(null);
  const bottom = useRef<HTMLDivElement>(null);
  useStickyScrollPadding(root, top, bottom, []);
  return <div ref={root} data-testid="root"><div ref={top} data-testid="top" /><div ref={bottom} data-testid="bottom" /></div>;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  observed = null;
});

describe('useStickyScrollPadding (#14081)', () => {
  it('follows the pinned bars as they resize (the composer opening on focus) and stops on unmount', () => {
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return heights[this.dataset.testid ?? ''] ?? 0;
    });
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: () => void) { observed = cb; }
      observe() {}
      disconnect = disconnect;
    });
    heights.top = 41;
    heights.bottom = 106;
    const view = render(<Harness />);
    const root = view.getByTestId('root');
    expect(root.style.scrollPaddingTop).toBe('41px');
    expect(root.style.scrollPaddingBottom).toBe('106px');

    heights.bottom = 240;
    observed?.();
    expect(root.style.scrollPaddingBottom).toBe('240px');
    // What sticks to the bottom inside the workbench stands over the composer.
    expect(root.style.getPropertyValue('--pinned-bottom')).toBe('240px');

    view.unmount();
    expect(disconnect).toHaveBeenCalled();
  });
});
