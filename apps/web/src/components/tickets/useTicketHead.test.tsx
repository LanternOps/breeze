import { render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scrollWithinNearest } from '../../lib/scrollWithin';
import { useTicketHead } from './useTicketHead';

vi.mock('../../lib/scrollWithin', () => ({ scrollWithinNearest: vi.fn() }));

// Heights that were measured in a browser at 1280x800, with "Log time" open.
const MEASURED = { root: 645, head: 203, tabs: 0, zone: 588 };
let heights: Record<string, number> = {};
let observers: (() => void)[] = [];
const resized = () => observers.forEach((callback) => callback());

function Harness({ formOpen = true }: { formOpen?: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  const head = useRef<HTMLDivElement>(null);
  const tabs = useRef<HTMLDivElement>(null);
  const zone = useRef<HTMLDivElement>(null);
  useTicketHead(root, head, tabs, zone, []);
  return (
    <div ref={root} data-testid="root">
      <div ref={head} data-testid="head" />
      <div ref={tabs} data-testid="tabs" />
      <div ref={zone} data-testid="zone" data-pinned={!formOpen}>
        <div data-testid="ticket-composer-panels"><form data-testid="form"><input aria-label="Day" /><input aria-label="Minutes" /></form></div>
      </div>
    </div>
  );
}

function draw({ windowHeight = 800, formOpen = true, ...over }: Partial<typeof MEASURED> & { windowHeight?: number; formOpen?: boolean } = {}) {
  heights = { ...MEASURED, ...over };
  const height = function (this: Element) { return heights[(this as HTMLElement).dataset.testid ?? ''] ?? 0; };
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(height);
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(height);
  vi.stubGlobal('innerHeight', windowHeight);
  vi.stubGlobal('ResizeObserver', class { constructor(callback: () => void) { observers.push(callback); } observe() {} disconnect() {} });
  return render(<Harness formOpen={formOpen} />);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.mocked(scrollWithinNearest).mockClear();
  observers = [];
});

describe('the head of a ticket that stays in view', () => {
  it('stays from 800 px of height on, and what gets the focus lands below it', () => {
    const view = draw();
    expect(view.getByTestId('head').dataset.stays).toBe('true');
    expect(view.getByTestId('root').style.scrollPaddingTop).toBe('203px');
    // The bars write the padding again when they change their size: the head still counts.
    resized();
    expect(view.getByTestId('root').style.scrollPaddingTop).toBe('203px');
  });

  it('goes with the page in a lower window, also when the window only now gets lower', () => {
    const view = draw();
    vi.stubGlobal('innerHeight', 799);
    resized();
    expect(view.getByTestId('head').dataset.stays).toBe('false');
    expect(view.getByTestId('root').style.scrollPaddingTop).toBe('0px');
  });

  it('puts the tab bar below it, and back to the top with it', () => {
    const view = draw({ tabs: 46 });
    expect(view.getByTestId('tabs').style.top).toBe('203px');
    expect(view.getByTestId('root').style.scrollPaddingTop).toBe('249px');
    heights.head = 381;
    resized();
    expect(view.getByTestId('tabs').style.top).toBe('');
    expect(view.getByTestId('root').style.scrollPaddingTop).toBe('46px');
  });

  it('never takes more than half together with the tabs and a pinned answer box', () => {
    const view = draw({ root: 800, tabs: 46, zone: 152, head: 202, formOpen: false });
    expect(view.getByTestId('head').dataset.stays).toBe('true');
    heights.head = 203;
    resized();
    expect(view.getByTestId('head').dataset.stays).toBe('false');
  });
});

describe('a form that grows after it opened', () => {
  const place = (view: ReturnType<typeof draw>, top: number) => {
    vi.spyOn(view.getByTestId('form'), 'getBoundingClientRect').mockReturnValue({ top } as DOMRect);
  };

  it('is brought back below the head while its first field has the focus', () => {
    const view = draw();
    view.getByLabelText('Day').focus();
    place(view, 139);
    resized();
    expect(scrollWithinNearest).toHaveBeenCalledExactlyOnceWith(view.getByTestId('form'));
  });

  it('is left where it is when nothing covers it, and when the person went on in it', () => {
    const view = draw();
    view.getByLabelText('Day').focus();
    place(view, 203);
    resized();
    view.getByLabelText('Minutes').focus();
    place(view, 139);
    resized();
    expect(scrollWithinNearest).not.toHaveBeenCalled();
  });
});
