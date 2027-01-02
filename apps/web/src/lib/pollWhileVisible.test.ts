import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pollWhileVisible } from './pollWhileVisible';

const MINUTE = 60_000;
let hidden = false;
const show = (visible: boolean) => {
  hidden = !visible;
  document.dispatchEvent(new Event('visibilitychange'));
};
const poll = vi.fn();
let stop: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  hidden = false;
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  poll.mockReset();
});
afterEach(() => {
  stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('pollWhileVisible', () => {
  it('polls a visible tab on every interval', () => {
    stop = pollWhileVisible(poll, MINUTE);
    vi.advanceTimersByTime(3 * MINUTE);
    expect(poll.mock.calls).toEqual([[1], [1], [1]]);
  });

  it('does not poll a hidden tab, and catches up once when it is shown again', () => {
    stop = pollWhileVisible(poll, MINUTE);
    show(false);
    vi.advanceTimersByTime(60 * MINUTE);
    expect(poll).not.toHaveBeenCalled();
    show(true);
    expect(poll.mock.calls).toEqual([[60]]);
    vi.advanceTimersByTime(MINUTE);
    expect(poll.mock.calls).toEqual([[60], [1]]);
  });

  it('waits a full interval after the catch-up', () => {
    stop = pollWhileVisible(poll, MINUTE);
    show(false);
    vi.advanceTimersByTime(1.9 * MINUTE);
    show(true);
    vi.advanceTimersByTime(0.9 * MINUTE);
    show(false);
    show(true);
    expect(poll).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(0.1 * MINUTE);
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it('counts real time across repeated short looks', () => {
    stop = pollWhileVisible(poll, MINUTE);
    for (let i = 0; i < 5; i++) {
      show(false);
      vi.advanceTimersByTime(1.9 * MINUTE);
      show(true);
    }
    expect(poll.mock.calls).toEqual([[1], [2], [2], [2], [2]]); // 9 of 9.5 minutes
  });

  it('catches up when timers were frozen, and survives a clock set back', () => {
    stop = pollWhileVisible(poll, MINUTE);
    show(false);
    vi.setSystemTime(Date.now() + 60 * MINUTE);
    show(true);
    expect(poll.mock.calls).toEqual([[60]]);
    vi.setSystemTime(Date.now() - 24 * 60 * MINUTE);
    vi.advanceTimersByTime(2 * MINUTE);
    expect(poll.mock.calls).toEqual([[60], [1], [1]]);
  });

  it('adds no request when the user switches back and forth quickly', () => {
    stop = pollWhileVisible(poll, MINUTE);
    for (let i = 0; i < 20; i++) { show(false); show(true); }
    expect(poll).not.toHaveBeenCalled();
    show(false);
    vi.advanceTimersByTime(MINUTE);
    for (let i = 0; i < 20; i++) { show(true); show(false); }
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it('waits for the first look at a tab opened in the background', () => {
    hidden = true;
    stop = pollWhileVisible(poll, MINUTE);
    vi.advanceTimersByTime(5 * MINUTE);
    expect(poll).not.toHaveBeenCalled();
    show(true);
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it('stays stopped when it was stopped while hidden', () => {
    stop = pollWhileVisible(poll, MINUTE);
    show(false);
    vi.advanceTimersByTime(5 * MINUTE);
    stop();
    show(true);
    vi.advanceTimersByTime(5 * MINUTE);
    expect(poll).not.toHaveBeenCalled();
  });
});
