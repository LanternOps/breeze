import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type ReactNode } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import ReadFailed from './ReadFailed';

/** A screen reader reads an alert when something is put into it, also the same words again. */
let observer: MutationObserver | null = null;
function announcements(): () => number {
  let count = 0;
  const take = (records: MutationRecord[]) => {
    // What one change puts in is read once.
    if (records.some((r) => r.type === 'characterData' || r.addedNodes.length > 0)) count += 1;
  };
  observer = new MutationObserver(take);
  observer.observe(screen.getByRole('alert'), { childList: true, characterData: true, subtree: true });
  return () => {
    take(observer!.takeRecords());
    return count;
  };
}
afterEach(() => observer?.disconnect());

const retry = () => screen.getByRole('button', { name: 'Retry' });
const text = 'The sites could not be read.';

describe('ReadFailed, when Retry fails again', () => {
  it('is announced once for a host that returns the promise of the read, and looks the same', async () => {
    let fail!: () => void;
    const user = userEvent.setup();
    render(<ReadFailed message={text} onRetry={() => new Promise<void>((resolve) => { fail = resolve; })} />);
    const before = screen.getByRole('alert').textContent;
    const said = announcements();
    const button = retry();
    button.focus();
    await user.keyboard('{Enter}');
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(said()).toBe(0);
    await act(async () => fail());
    expect(said()).toBe(1);
    expect(screen.getByRole('alert').textContent).toBe(before);
    expect(retry()).toBe(button);
    expect(button).toHaveFocus();

    await user.keyboard('{Enter}');
    await act(async () => fail());
    expect(said()).toBe(2);
  });

  it('is announced for a host that says `retrying`, after the answer and not at the press', async () => {
    const user = userEvent.setup();
    const notice = (retrying: boolean) => <ReadFailed message={text} onRetry={() => undefined} retrying={retrying} />;
    const { rerender } = render(notice(false));
    const said = announcements();
    await user.click(retry());
    expect(said()).toBe(0);
    rerender(notice(true));
    expect(said()).toBe(0);
    rerender(notice(false));
    expect(said()).toBe(1);
  });

  it('a refresh that nobody asked for says nothing', () => {
    const notice = (retrying: boolean) => <ReadFailed message={text} onRetry={() => undefined} retrying={retrying} />;
    const { rerender } = render(notice(false));
    const said = announcements();
    rerender(notice(true));
    rerender(notice(false));
    expect(said()).toBe(0);
  });

  it.each<[string, (n: number) => ReactNode]>([
    ['other words', (n) => `Failed ${n} times.`],
    ['a message with a key of its own', (n) => <span key={n}>{text}</span>],
  ])('is not announced twice for a host that brings %s', async (_name, messageOf) => {
    function Host() {
      const [failures, setFailures] = useState(1);
      return <ReadFailed message={messageOf(failures)} onRetry={async () => { await Promise.resolve(); setFailures((n) => n + 1); await Promise.resolve(); }} />;
    }
    const user = userEvent.setup();
    render(<Host />);
    const said = announcements();
    await user.click(retry());
    await act(async () => {});
    expect(said()).toBe(1);
  });

  it('leaves a message alone in which the person has the focus', async () => {
    let fail!: () => void;
    const user = userEvent.setup();
    render(<ReadFailed message={<a href="#flow">Flow</a>} onRetry={() => new Promise<void>((resolve) => { fail = resolve; })} />);
    await user.click(retry());
    const link = screen.getByRole('link', { name: 'Flow' });
    link.focus();
    await act(async () => fail());
    expect(link).toHaveFocus();
  });
});
