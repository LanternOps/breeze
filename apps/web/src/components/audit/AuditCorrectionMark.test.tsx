import { createEvent, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { AuditCorrectionMark } from './AuditCorrectionMark';

const LABEL = 'Request not saved';
const SENTENCE = 'The request that recorded this did not save its database changes.';

const mark = () => screen.getByRole('button', { name: LABEL, description: SENTENCE });
const popover = () => screen.queryByTestId('audit-correction-popover');
const show = () => render(
  <>
    <AuditCorrectionMark outcome="not_saved" sentence={SENTENCE} className="mt-1" />
    <button type="button">Next</button>
    <p>Elsewhere</p>
  </>,
);

const rect = (r: { left: number; top: number; width: number; height: number }): DOMRect =>
  ({ ...r, x: r.left, y: r.top, right: r.left + r.width, bottom: r.top + r.height, toJSON: () => r }) as DOMRect;

afterEach(() => vi.restoreAllMocks());

describe('AuditCorrectionMark without a sentence', () => {
  it('is a plain badge', () => {
    render(<AuditCorrectionMark outcome="unknown" />);
    expect(screen.getByTestId('audit-correction-mark')).toHaveTextContent(/^Request outcome unknown$/);
    expect(screen.queryByRole('button')).toBeNull();
    fireEvent.click(screen.getByTestId('audit-correction-mark'));
    expect(popover()).toBeNull();
  });
});

describe('AuditCorrectionMark with a sentence', () => {
  it('is a button named by the label and described by the sentence, closed and open', async () => {
    show();
    expect(mark()).toBe(screen.getByTestId('audit-correction-mark'));
    expect(mark()).toHaveAttribute('type', 'button');
    // The popover adds nothing for a screen reader, so no state is announced for it.
    expect(mark()).not.toHaveAttribute('aria-expanded');
    // The sentence is the description only, not text to read in the button as well.
    expect(within(mark()).getByText(SENTENCE)).toHaveAttribute('aria-hidden', 'true');
    expect(mark()).not.toHaveAttribute('title');
    expect(mark()).toHaveClass('mt-1', 'focus-visible:ring-2');
    expect(popover()).toBeNull();

    await userEvent.click(mark());
    expect(mark()).not.toHaveAttribute('aria-expanded');
    expect(popover()).toHaveTextContent(SENTENCE);
    // Screen readers have the sentence as the description; the panel does not say it again.
    expect(popover()).toHaveAttribute('aria-hidden', 'true');
  });

  it.each(['{Enter}', ' '])('opens and closes with the key "%s"', async (key) => {
    show();
    await userEvent.tab();
    expect(mark()).toHaveFocus();
    await userEvent.keyboard(key);
    expect(popover()).toHaveTextContent(SENTENCE);
    await userEvent.keyboard(key);
    expect(popover()).toBeNull();
    expect(mark()).toHaveFocus();
  });

  it('closes on Escape, keeps the focus, and leaves the layer around it open', async () => {
    const outer = vi.fn();
    document.addEventListener('keydown', outer);
    show();
    await userEvent.tab();
    await userEvent.keyboard('{Enter}');
    outer.mockClear();
    await userEvent.keyboard('{Escape}');
    expect(popover()).toBeNull();
    expect(mark()).toHaveFocus();
    expect(outer).not.toHaveBeenCalled();
    // Closed, it leaves Escape to the page.
    await userEvent.keyboard('{Escape}');
    expect(outer).toHaveBeenCalledTimes(1);
    document.removeEventListener('keydown', outer);
  });

  it('puts the focus back on the mark on Escape after a press on the text of the popover', async () => {
    show();
    await userEvent.click(mark());
    await userEvent.click(popover()!);
    expect(document.body).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(popover()).toBeNull();
    expect(mark()).toHaveFocus();
  });

  it.each([undefined, 'max-w-full whitespace-normal px-2 py-0.5', 'min-h-0'])('is at least 24 px tall with the classes "%s"', (className) => {
    const { rerender } = render(<AuditCorrectionMark outcome="not_saved" sentence={SENTENCE} className={className} />);
    expect(mark()).toHaveClass('min-h-6');
    rerender(<AuditCorrectionMark outcome="not_saved" className={className} />);
    expect(screen.getByTestId('audit-correction-mark')).not.toHaveClass('min-h-6');
  });

  it('closes on a second click and on a press outside, not on a press in the panel', async () => {
    show();
    await userEvent.click(mark());
    await userEvent.click(mark());
    expect(popover()).toBeNull();

    await userEvent.click(mark());
    await userEvent.click(popover()!);
    expect(popover()).not.toBeNull();
    await userEvent.click(screen.getByText('Elsewhere'));
    expect(popover()).toBeNull();
  });

  it('opens and closes by touch', async () => {
    show();
    const user = userEvent.setup();
    const tap = (target: Element) => user.pointer({ keys: '[TouchA]', target });
    await tap(mark());
    expect(popover()).not.toBeNull();
    await tap(mark());
    expect(popover()).toBeNull();
    await tap(mark());
    await tap(screen.getByText('Elsewhere'));
    expect(popover()).toBeNull();
  });

  it('closes when Tab moves on', async () => {
    show();
    await userEvent.tab();
    await userEvent.keyboard('{Enter}');
    await userEvent.tab();
    expect(screen.getByRole('button', { name: 'Next' })).toHaveFocus();
    expect(popover()).toBeNull();
  });

  it('keeps clicks and its keys from the row around it, also those in the panel', async () => {
    const onClick = vi.fn();
    const onKey = vi.fn();
    render(
      <div onClick={onClick} onKeyDown={onKey} onKeyUp={onKey}>
        <AuditCorrectionMark outcome="not_saved" sentence={SENTENCE} />
      </div>,
    );
    await userEvent.click(mark());
    await userEvent.click(popover()!);
    await userEvent.keyboard('{Escape}');
    mark().focus();
    onKey.mockClear();
    await userEvent.keyboard('{Enter}');
    await userEvent.keyboard(' ');
    expect(onClick).not.toHaveBeenCalled();
    expect(onKey).not.toHaveBeenCalled();
    // Any other key is the page's.
    const down = createEvent.keyDown(mark(), { key: 'ArrowDown' });
    fireEvent(mark(), down);
    expect(onKey).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['below the mark', { left: 40, top: 100 }, { left: '40px', top: '126px' }],
    ['inside the right edge', { left: 300, top: 100 }, { left: '126px', top: '126px' }],
    ['inside the left edge', { left: -50, top: 100 }, { left: '8px', top: '126px' }],
    ['above the mark at the bottom', { left: 40, top: 770 }, { left: '40px', top: '706px' }],
  ])('at 390 px width it stands %s, outside every scroll container', async (_name, at, expected) => {
    vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(390);
    vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === 'audit-correction-popover'
        ? rect({ left: 0, top: 0, width: 256, height: 60 })
        : rect({ ...at, width: 120, height: 22 });
    });
    const { container } = render(
      <div style={{ overflowX: 'auto' }}><AuditCorrectionMark outcome="not_saved" sentence={SENTENCE} /></div>,
    );
    await userEvent.click(mark());
    expect(container.contains(popover())).toBe(false);
    expect(popover()).toHaveStyle({ position: 'fixed', ...expected });
  });

  describe('when its list or the page scrolls', () => {
    // jsdom has no layout: the mark is 120 by 22 px at `at`, and only what lies in `seen` can be hit.
    let at: { left: number; top: number };
    let seen: { left: number; top: number; right: number; bottom: number };
    beforeEach(() => {
      at = { left: 40, top: 100 };
      seen = { left: 0, top: 50, right: 390, bottom: 800 };
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        return this.dataset.testid === 'audit-correction-popover'
          ? rect({ left: 0, top: 0, width: 256, height: 60 })
          : rect({ ...at, width: 120, height: 22 });
      });
      vi.spyOn(document, 'elementsFromPoint').mockImplementation((x, y) => {
        const hit = x >= seen.left && x < seen.right && y >= seen.top && y < seen.bottom
          && x >= at.left && x < at.left + 120 && y >= at.top && y < at.top + 22;
        // The popover, still at its earlier place, lies over the mark. The icon is a part of the mark.
        return [...(popover() ? [popover()!] : []), ...(hit ? [mark().querySelector('svg')!, mark()] : []), document.body];
      });
    });
    const open = async () => {
      render(<div data-testid="list"><AuditCorrectionMark outcome="not_saved" sentence={SENTENCE} /></div>);
      await userEvent.click(mark());
      expect(popover()).not.toBeNull();
    };
    const scroll = (to: Partial<typeof at>) => {
      at = { ...at, ...to };
      fireEvent.scroll(screen.getByTestId('list'));
    };

    it('follows a mark that stays in full view', async () => {
      await open();
      scroll({ top: 80 });
      expect(popover()).toHaveStyle({ top: '106px' });
      at.top = 90;
      fireEvent(window, new Event('resize'));
      expect(popover()).toHaveStyle({ top: '116px' });
    });

    it.each([
      ['is cut off at the left', { left: -20 }],
      ['is cut off at the right', { left: 300 }],
      ['is all but gone', { left: -117 }],
      ['is partly under a sticky bar', { top: 40 }],
      ['is all under a sticky bar', { top: 10 }],
      ['is partly below the window', { top: 790 }],
    ])('closes when the mark %s', async (_name, to) => {
      await open();
      scroll(to);
      expect(popover()).toBeNull();
    });

    it('closes when a smaller window cuts the mark off', async () => {
      await open();
      seen.right = 100;
      fireEvent(window, new Event('resize'));
      expect(popover()).toBeNull();
    });

    it('stays open while the browser scrolls a mark that was cut off into view, and closes when it leaves again', async () => {
      at.left = -60;
      await open();
      scroll({ left: -30 });
      expect(popover()).not.toBeNull();
      scroll({ left: 10 });
      expect(popover()).not.toBeNull();
      scroll({ left: -5 });
      expect(popover()).toBeNull();
    });
  });
});
