import { createEvent, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
    expect(mark()).toHaveAttribute('aria-expanded', 'false');
    expect(mark()).not.toHaveAttribute('title');
    expect(mark()).toHaveClass('mt-1', 'focus-visible:ring-2');
    expect(popover()).toBeNull();

    await userEvent.click(mark());
    expect(mark()).toHaveAttribute('aria-expanded', 'true');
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
    expect(mark()).toHaveAttribute('aria-expanded', 'false');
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

  it('follows the mark when its list scrolls, and closes when the mark scrolls out of sight', async () => {
    let top = 100;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid === 'audit-correction-popover') return rect({ left: 0, top: 0, width: 256, height: 60 });
      if (this.dataset.testid === 'list') return rect({ left: 0, top: 50, width: 390, height: 300 });
      if (this.dataset.testid === 'other') return rect({ left: 500, top: 0, width: 100, height: 100 });
      return rect({ left: 40, top, width: 120, height: 22 });
    });
    render(
      <>
        <div data-testid="list"><AuditCorrectionMark outcome="not_saved" sentence={SENTENCE} /></div>
        <div data-testid="other" />
      </>,
    );
    await userEvent.click(mark());
    top = 80;
    fireEvent.scroll(screen.getByTestId('list'));
    expect(popover()).toHaveStyle({ top: '106px' });
    top = 90;
    fireEvent(window, new Event('resize'));
    expect(popover()).toHaveStyle({ top: '116px' });
    // Another part of the page that scrolls says nothing about the mark.
    fireEvent.scroll(screen.getByTestId('other'));
    expect(popover()).not.toBeNull();
    top = 20;
    fireEvent.scroll(screen.getByTestId('list'));
    expect(popover()).toBeNull();
  });
});
