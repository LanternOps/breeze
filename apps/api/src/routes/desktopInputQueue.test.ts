import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DESKTOP_INPUT_BUCKET_CAPACITY,
  DESKTOP_INPUT_MAX_AGE_MS,
  DESKTOP_INPUT_MAX_WAITING,
  DESKTOP_INPUT_MAX_EXTRA_RELEASES,
  DESKTOP_INPUT_PER_SEC,
  DesktopInputQueue,
  type DesktopInputLink,
} from './desktopInputQueue';

interface Ev { type: string; key?: string; button?: string; x?: number }

function setup() {
  const sent: Ev[] = [];
  const link = { state: 'ready' as DesktopInputLink, accepts: true };
  const onRefusing = vi.fn();
  const onError = vi.fn();
  const onLateClick = vi.fn();
  const queue = new DesktopInputQueue<Ev>({
    link: () => link.state,
    send: (event) => {
      if (!link.accepts) return false;
      sent.push(event);
      return true;
    },
    onRefusing,
    onLateClick,
    onError,
  });
  return { queue, sent, link, onRefusing, onLateClick, onError };
}

const press = (n: number): Ev => ({ type: 'key_press', key: `k${n}` });

/** Fill the bucket's burst and then the whole waiting line. */
function fill(queue: DesktopInputQueue<Ev>): void {
  for (let i = 0; i < DESKTOP_INPUT_BUCKET_CAPACITY + DESKTOP_INPUT_MAX_WAITING; i++) {
    expect(queue.offer(press(i))).toBe('taken');
  }
}

describe('DesktopInputQueue', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('sends at once while the rate allows it', () => {
    const { queue, sent } = setup();
    queue.offer(press(1));
    expect(sent).toEqual([press(1)]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('delivers 500 events offered at once completely, in order, no faster than the ceiling', () => {
    const { queue, sent } = setup();
    const events = Array.from({ length: 500 }, (_, i) => press(i));
    for (const event of events) queue.offer(event);
    expect(sent).toHaveLength(DESKTOP_INPUT_BUCKET_CAPACITY);

    vi.advanceTimersByTime(1000);
    expect(sent.length).toBeGreaterThan(DESKTOP_INPUT_BUCKET_CAPACITY + DESKTOP_INPUT_PER_SEC / 2);
    expect(sent.length).toBeLessThanOrEqual(DESKTOP_INPUT_BUCKET_CAPACITY + DESKTOP_INPUT_PER_SEC);

    vi.advanceTimersByTime(30_000);
    expect(sent).toEqual(events);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps only the newest of consecutive waiting moves, and keeps a move before the click after it', () => {
    const { queue, sent } = setup();
    for (let i = 0; i < DESKTOP_INPUT_BUCKET_CAPACITY; i++) queue.offer(press(i));
    sent.length = 0;
    queue.offer({ type: 'mouse_move', x: 1 });
    queue.offer({ type: 'mouse_move', x: 2 });
    queue.offer({ type: 'mouse_down', x: 2, button: 'left' });
    queue.offer({ type: 'mousemove', x: 3 });
    queue.offer({ type: 'mouse_move', x: 4 });
    queue.offer({ type: 'mouse_up', x: 4, button: 'left' });
    vi.advanceTimersByTime(1000);
    expect(sent.map((e) => `${e.type}@${e.x}`)).toEqual([
      'mouse_move@2', 'mouse_down@2', 'mouse_move@4', 'mouse_up@4',
    ]);
  });

  it('is not filled by a mouse that moves during a paste', () => {
    const { queue, sent, onRefusing } = setup();
    // 50 keys and 100 moves a second for a minute.
    for (let i = 0; i < 3000; i++) {
      queue.offer(press(i));
      queue.offer({ type: 'mouse_move', x: 2 * i });
      queue.offer({ type: 'mouse_move', x: 2 * i + 1 });
      vi.advanceTimersByTime(20);
    }
    vi.advanceTimersByTime(5_000);
    expect(onRefusing).not.toHaveBeenCalled();
    expect(sent.filter((e) => e.type === 'key_press').map((e) => e.key)).toEqual(
      Array.from({ length: 3000 }, (_, i) => `k${i}`),
    );
    expect(sent.filter((e) => e.type === 'mouse_move').at(-1)?.x).toBe(5999);
  });

  it('refuses presses at the bound, still delivers every release, and says so once', () => {
    const { queue, sent, onRefusing } = setup();
    fill(queue);
    expect(queue.offer({ type: 'key_down', key: 'a' })).toBe('refused');
    expect(queue.offer({ type: 'mouse_scroll' })).toBe('refused');
    expect(queue.offer({ type: 'mouse_move', x: 9 })).toBe('refused');
    expect(queue.offer({ type: 'key_up', key: 'shift' })).toBe('taken');
    expect(queue.offer({ type: 'mouse_up', button: 'left' })).toBe('taken');
    expect(queue.offer({ type: 'key_down', key: 'b' })).toBe('refused');
    expect(onRefusing).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(120_000);
    expect(sent).toHaveLength(DESKTOP_INPUT_BUCKET_CAPACITY + DESKTOP_INPUT_MAX_WAITING + 2);
    expect(sent.slice(-2).map((e) => e.type)).toEqual(['key_up', 'mouse_up']);
  });

  it('takes presses again only once everything waiting has gone out', () => {
    const { queue, sent } = setup();
    fill(queue);
    expect(queue.offer(press(-1))).toBe('refused');
    // Half drained: letting single presses through now would type fragments.
    vi.advanceTimersByTime((DESKTOP_INPUT_MAX_WAITING / DESKTOP_INPUT_PER_SEC) * 500);
    expect(queue.offer(press(-2))).toBe('refused');
    vi.advanceTimersByTime(120_000);
    expect(queue.offer(press(-3))).toBe('taken');
    expect(sent.at(-1)).toEqual(press(-3));
  });

  it('merges a repeated release that already waits, so releases cannot grow without end', () => {
    const { queue, sent } = setup();
    fill(queue);
    queue.offer(press(-1));
    for (let i = 0; i < 5000; i++) {
      expect(queue.offer({ type: 'key_up', key: 'shift' })).toBe('taken');
    }
    vi.advanceTimersByTime(120_000);
    expect(sent.filter((e) => e.type === 'key_up')).toHaveLength(1);
  });

  it('reports a flood when more different releases wait than any keyboard has', () => {
    const { queue } = setup();
    fill(queue);
    queue.offer(press(-1));
    for (let i = 0; i < DESKTOP_INPUT_MAX_EXTRA_RELEASES; i++) {
      expect(queue.offer({ type: 'key_up', key: `x${i}` })).toBe('taken');
    }
    expect(queue.offer({ type: 'key_up', key: 'one-more' })).toBe('flood');
  });

  it('holds input while the link is paused and delivers it afterwards', () => {
    const { queue, sent, link } = setup();
    link.state = 'paused';
    queue.offer({ type: 'key_down', key: 'a' });
    queue.offer({ type: 'key_up', key: 'a' });
    vi.advanceTimersByTime(100);
    expect(sent).toEqual([]);
    link.state = 'ready';
    vi.advanceTimersByTime(100);
    expect(sent.map((e) => e.type)).toEqual(['key_down', 'key_up']);
  });

  it('forgets everything, timer included, when cleared, when the link is gone and when a send fails', () => {
    for (const end of ['clear', 'gone', 'send'] as const) {
      const { queue, sent, link } = setup();
      for (let i = 0; i < 200; i++) queue.offer(press(i));
      const before = sent.length;
      if (end === 'clear') queue.clear();
      if (end === 'gone') link.state = 'gone';
      if (end === 'send') link.accepts = false;
      vi.advanceTimersByTime(60_000);
      link.state = 'ready';
      link.accepts = true;
      vi.advanceTimersByTime(60_000);
      expect(sent).toHaveLength(before);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  describe('how old input may get', () => {
    const click = (x: number): Ev[] => [
      { type: 'mouse_down', button: 'left', x }, { type: 'mouse_up', button: 'left', x },
    ];

    it('a pause that ends before the limit loses nothing', () => {
      const { queue, sent, link, onRefusing } = setup();
      link.state = 'paused';
      for (const event of click(1)) queue.offer(event);
      vi.advanceTimersByTime(DESKTOP_INPUT_MAX_AGE_MS - 100);
      link.state = 'ready';
      vi.advanceTimersByTime(50);
      expect(sent).toEqual(click(1));
      expect(onRefusing).not.toHaveBeenCalled();
    });

    it('a longer pause drops all but the releases, refuses presses until it ends, and says so once', () => {
      const { queue, sent, link, onRefusing } = setup();
      link.state = 'paused';
      for (const event of [{ type: 'key_down', key: 'a' }, ...click(1), { type: 'key_up', key: 'a' }, { type: 'mouse_move', x: 5 }]) {
        queue.offer(event);
      }
      vi.advanceTimersByTime(DESKTOP_INPUT_MAX_AGE_MS + 100);
      expect(onRefusing).toHaveBeenCalledTimes(1);
      expect(queue.offer({ type: 'mouse_down', button: 'left' })).toBe('refused');
      expect(queue.offer({ type: 'key_down', key: 'b' })).toBe('refused');
      expect(queue.offer({ type: 'mouse_move', x: 6 })).toBe('refused');
      expect(queue.offer({ type: 'key_up', key: 'shift' })).toBe('taken');
      vi.advanceTimersByTime(8_000);
      link.state = 'ready';
      // At once, not only at the queue's next look at the link.
      expect(queue.offer({ type: 'key_down', key: 'c' })).toBe('taken');
      vi.advanceTimersByTime(100);
      expect(sent.map((e) => `${e.type}:${e.key ?? e.button}`)).toEqual([
        'mouse_up:left', 'key_up:a', 'key_up:shift', 'key_down:c',
      ]);
      expect(onRefusing).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('still refuses when nothing was left waiting, and measures the next pause from its own start', () => {
      const { queue, sent, link, onRefusing } = setup();
      link.state = 'paused';
      queue.offer(press(1));
      vi.advanceTimersByTime(DESKTOP_INPUT_MAX_AGE_MS + 1_000);
      expect(queue.offer(press(2))).toBe('refused');
      link.state = 'ready';
      vi.advanceTimersByTime(100);
      link.state = 'paused';
      vi.advanceTimersByTime(5_000);
      expect(queue.offer(press(3))).toBe('taken');
      link.state = 'ready';
      vi.advanceTimersByTime(100);
      expect(sent).toEqual([press(3)]);
      expect(onRefusing).toHaveBeenCalledTimes(1);
    });

    it('a pause on a full line does not tell the viewer a second time', () => {
      const { queue, link, onRefusing } = setup();
      fill(queue);
      queue.offer(press(-1));
      link.state = 'paused';
      vi.advanceTimersByTime(DESKTOP_INPUT_MAX_AGE_MS + 100);
      expect(onRefusing).toHaveBeenCalledTimes(1);
      link.state = 'ready';
      expect(queue.offer(press(-2))).toBe('taken');
    });

    it.each(['mouse_down', 'mousedown', 'click', 'dblclick', 'wheel', 'mouse_scroll'])(
      'skips a %s that waited too long behind a paste, and keeps the paste whole', (type) => {
        const { queue, sent } = setup();
        for (let i = 0; i < 500; i++) queue.offer(press(i));
        queue.offer({ type, x: 1 });
        queue.offer({ type: 'mouse_up', x: 1 });
        vi.advanceTimersByTime(20_000);
        expect(sent).toEqual([...Array.from({ length: 500 }, (_, i) => press(i)), { type: 'mouse_up', x: 1 }]);
      });

    it('tells the viewer about skipped clicks once, and not about wheel steps (#15126)', () => {
      const { queue, sent, onLateClick, onRefusing } = setup();
      const lateBehindPaste = (...events: Ev[]) => {
        for (let i = 0; i < 500; i++) queue.offer(press(i));
        for (const event of events) queue.offer(event);
        vi.advanceTimersByTime(20_000);
      };
      lateBehindPaste({ type: 'wheel' }, { type: 'mouse_scroll' });
      expect(onLateClick).not.toHaveBeenCalled();
      lateBehindPaste(...click(1), ...click(2));
      expect(onLateClick).toHaveBeenCalledTimes(1);
      // The next one is news again.
      lateBehindPaste(...click(3));
      expect(onLateClick).toHaveBeenCalledTimes(2);
      expect(sent.some((e) => e.type === 'mouse_down')).toBe(false);
      expect(onRefusing).not.toHaveBeenCalled();
    });

    it('sends a click that waited less than the limit', () => {
      const { queue, sent } = setup();
      for (let i = 0; i < DESKTOP_INPUT_BUCKET_CAPACITY + 60; i++) queue.offer(press(i));
      for (const event of click(1)) queue.offer(event);
      vi.advanceTimersByTime(3_000);
      expect(sent.slice(-2)).toEqual(click(1));
    });
  });

  it('hands an error from a timed send to onError instead of throwing it into the process', () => {
    let fail = false;
    const onError = vi.fn();
    const queue = new DesktopInputQueue<Ev>({
      link: () => 'ready',
      send: () => { if (fail) throw new Error('boom'); return true; },
      onRefusing: () => undefined,
      onLateClick: () => undefined,
      onError,
    });
    for (let i = 0; i < 100; i++) queue.offer(press(i));
    fail = true;
    expect(() => vi.advanceTimersByTime(1000)).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
