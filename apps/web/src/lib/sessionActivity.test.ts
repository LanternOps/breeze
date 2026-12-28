import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/auth';
import {
  SHARED_ACTIVITY_KEY, SHARED_ACTIVITY_WRITE_INTERVAL_MS, createSharedActivityWriter, recordDeliberateActivity,
} from './sessionActivity';

const stored = () => localStorage.getItem(SHARED_ACTIVITY_KEY);

/** An event of the browser: jsdom marks every dispatched event as scripted. */
function trusted(type: string): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  // isTrusted is an own, unforgeable property; a proxy cannot be dispatched.
  return Object.create(event, { isTrusted: { value: true }, type: { value: type } }) as Event;
}

/** Takes the listeners the module puts on window, to call them with an event of the browser. */
function listenersOf(start: () => () => void) {
  const added = new Map<string, { listener: (event: Event) => void; options: unknown }>();
  vi.spyOn(window, 'addEventListener').mockImplementation(((type: string, listener: (event: Event) => void, options: unknown) => {
    added.set(type, { listener, options });
  }) as never);
  const removed: string[] = [];
  vi.spyOn(window, 'removeEventListener').mockImplementation(((type: string) => { removed.push(type); }) as never);
  return { added, removed, stop: start() };
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  useAuthStore.setState({ isAuthenticated: true });
});
afterEach(() => vi.useRealTimers());

describe('createSharedActivityWriter', () => {
  it('writes the time at most once per interval', () => {
    const write = createSharedActivityWriter();
    const start = Date.now();
    write(start);
    write(start + SHARED_ACTIVITY_WRITE_INTERVAL_MS - 1);
    expect(stored()).toBe(String(start));
    write(start + SHARED_ACTIVITY_WRITE_INTERVAL_MS);
    expect(stored()).toBe(String(start + SHARED_ACTIVITY_WRITE_INTERVAL_MS));
  });

  it('survives a storage that refuses', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    expect(() => createSharedActivityWriter()(Date.now())).not.toThrow();
  });
});

describe('recordDeliberateActivity', () => {
  it.each(['mousedown', 'pointerdown', 'keydown', 'touchstart'])('%s by the person is recorded', (type) => {
    const { added } = listenersOf(recordDeliberateActivity);
    added.get(type)!.listener(trusted(type));
    expect(stored()).toBe(String(Date.now()));
  });

  it('sees input before a component can stop it, and never delays it', () => {
    const { added } = listenersOf(recordDeliberateActivity);
    for (const { options } of added.values()) expect(options).toEqual({ capture: true, passive: true });
  });

  it('a scripted event is not recorded', () => {
    const { added } = listenersOf(recordDeliberateActivity);
    added.get('keydown')!.listener(new Event('keydown'));
    expect(stored()).toBeNull();
  });

  // Only AdminSessionManager knows the budget, so only it can tell whether these may count.
  it('listens to no passive signal', () => {
    const { added } = listenersOf(recordDeliberateActivity);
    expect([...added.keys()].sort()).toEqual(['keydown', 'mousedown', 'pointerdown', 'touchstart']);
  });

  it('records nothing while nobody is signed in', () => {
    const { added } = listenersOf(recordDeliberateActivity);
    useAuthStore.setState({ isAuthenticated: false });
    added.get('keydown')!.listener(trusted('keydown'));
    expect(stored()).toBeNull();
  });

  it('stops', () => {
    const { added, removed, stop } = listenersOf(recordDeliberateActivity);
    stop();
    expect(removed.sort()).toEqual([...added.keys()].sort());
  });
});
