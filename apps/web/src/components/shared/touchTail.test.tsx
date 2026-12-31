// After an item was chosen by touch, a second tap at the same place does nothing for
// 500 ms, whatever the browser counts: iPhones are said to report `detail` 1 for both.
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ActionMenu, type ActionMenuItem } from './ActionMenu';

type Pointer = 'touch' | 'pen' | 'mouse';
const SPOT = { clientX: 200, clientY: 300 };
const AWAY = { clientX: 100, clientY: 300 };

const heard = vi.fn();
const HEARD = ['pointerdown', 'pointerup', 'touchstart', 'touchend', 'mousedown', 'mouseup', 'click'];
const listen = (event: Event) => heard(event.type);

const down = (el: Element, at = SPOT, pointer: Pointer = 'touch') => {
  fireEvent.pointerDown(el, { ...at, pointerType: pointer });
  if (pointer !== 'mouse') fireEvent.touchStart(el, { changedTouches: [{ identifier: 0, target: el, ...at }] });
};
const up = (el: Element, at = SPOT, pointer: Pointer = 'touch', detail = 1) => {
  fireEvent.pointerUp(el, { ...at, pointerType: pointer });
  if (pointer !== 'mouse') fireEvent.touchEnd(el, { changedTouches: [{ identifier: 0, target: el, ...at }] });
  fireEvent.mouseDown(el, { ...at, detail });
  fireEvent.mouseUp(el, { ...at, detail });
  // As some browsers send it: a plain mouse event that does not say what pressed.
  return fireEvent(el, new MouseEvent('click', { bubbles: true, cancelable: true, ...at, detail }));
};
const tap = (el: Element, at = SPOT, pointer: Pointer = 'touch', detail = 1) => {
  down(el, at, pointer);
  return up(el, at, pointer, detail);
};
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

const send = vi.fn();
const cancel = vi.fn();
function Page({ item, gone = false }: { item?: Partial<ActionMenuItem>; gone?: boolean }) {
  const [asking, setAsking] = useState(false);
  return (
    <>
      {!(gone && asking) && (
        <ActionMenu label="More actions" items={[{ id: 'reboot', label: 'Reboot', onSelect: () => setAsking(true), ...item }]} />
      )}
      {asking && <button type="button" onClick={send}>Confirm</button>}
      {asking && <button type="button" onClick={cancel}>Cancel</button>}
      <a href="#under" onClick={send}>under</a>
    </>
  );
}
const open = () => fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
const item = () => screen.getByRole('menuitem');
const confirm = () => screen.getByText('Confirm');

beforeEach(() => {
  vi.useFakeTimers();
  [send, cancel, heard].forEach((fn) => fn.mockClear());
});
afterEach(async () => {
  await wait(2_000);
  HEARD.forEach((type) => document.removeEventListener(type, listen, true));
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('ActionMenu: a second tap at the same place', () => {
  it.each([120, 300, 450])('%i ms later presses nothing, though the browser counts a new press', async (gap) => {
    render(<Page />);
    open();
    tap(item());
    await wait(gap);
    HEARD.forEach((type) => document.addEventListener(type, listen, true));
    tap(confirm(), { clientX: SPOT.clientX - 20, clientY: SPOT.clientY + 20 });
    expect(send).not.toHaveBeenCalled();
    expect(heard, 'nobody gets a part of it').not.toHaveBeenCalled();
  });

  it('700 ms later presses once', async () => {
    render(<Page />);
    open();
    tap(item());
    await wait(700);
    tap(confirm());
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('works after one that was swallowed, when the time is over', async () => {
    render(<Page />);
    open();
    tap(item());
    await wait(200);
    tap(confirm());
    await wait(320);
    tap(confirm());
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('that starts in time and is let go later is swallowed whole', async () => {
    render(<Page />);
    open();
    tap(item());
    await wait(450);
    down(confirm());
    await wait(300);
    up(confirm());
    expect(send).not.toHaveBeenCalled();
    tap(confirm());
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('with a pen is swallowed too', async () => {
    render(<Page />);
    open();
    tap(item(), SPOT, 'pen');
    await wait(450);
    tap(confirm(), SPOT, 'pen');
    expect(send).not.toHaveBeenCalled();
  });

  it('is swallowed when the menu went with the choice', async () => {
    render(<Page gone />);
    open();
    tap(item());
    expect(screen.queryByRole('button', { name: 'More actions' })).toBeNull();
    await wait(300);
    tap(confirm());
    expect(send).not.toHaveBeenCalled();
  });

  it('does not follow a link that is drawn there', async () => {
    render(<Page />);
    open();
    tap(item());
    await wait(300);
    expect(tap(screen.getByText('under')), 'default prevented').toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('ActionMenu: what goes on as before', () => {
  it('a tap at another place 100 ms later works at once, and leaves the first place guarded', async () => {
    render(<Page />);
    open();
    tap(item());
    await wait(100);
    tap(screen.getByText('Cancel'), AWAY);
    expect(cancel).toHaveBeenCalledTimes(1);
    await wait(100);
    tap(confirm());
    expect(send).not.toHaveBeenCalled();
  });

  it.each([25, -25])('a tap %i px away is another place', async (by) => {
    render(<Page />);
    open();
    tap(item());
    await wait(100);
    tap(confirm(), { clientX: SPOT.clientX, clientY: SPOT.clientY + by });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a mouse: a new press at the same place works at once', async () => {
    render(<Page />);
    open();
    tap(item(), SPOT, 'mouse');
    await wait(100);
    tap(confirm(), SPOT, 'mouse');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a mouse used after a finger works at once', async () => {
    render(<Page />);
    open();
    tap(item());
    await wait(100);
    tap(confirm(), SPOT, 'mouse');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('the keyboard: on the item, and on the question after a tap', async () => {
    render(<Page />);
    open();
    fireEvent.keyDown(item(), { key: 'Enter' });
    fireEvent.click(item(), { ...SPOT, detail: 0 });
    tap(confirm());
    expect(send).toHaveBeenCalledTimes(1);
    open();
    tap(item());
    fireEvent.click(confirm(), { ...SPOT, detail: 0 });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('an item that is a link is followed with one tap', () => {
    render(<Page item={{ href: '#there' }} />);
    open();
    tap(item());
    expect(window.location.hash).toBe('#there');
  });

  it('scrolling that starts there is not blocked', async () => {
    render(<Page />);
    open();
    tap(item());
    await wait(100);
    expect(fireEvent.pointerDown(confirm(), { ...SPOT, pointerType: 'touch' })).toBe(true);
    expect(fireEvent.touchStart(confirm(), { changedTouches: [{ identifier: 0, target: confirm(), ...SPOT }] })).toBe(true);
    expect(fireEvent.touchMove(confirm(), { changedTouches: [{ identifier: 0, target: confirm(), ...AWAY }] })).toBe(true);
    fireEvent.pointerCancel(confirm(), { ...SPOT, pointerType: 'touch' });
    await wait(500);
    tap(confirm());
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('ActionMenu: what pressed is not known', () => {
  const bareClick = (el: Element) => fireEvent(el, new MouseEvent('click', { bubbles: true, cancelable: true, ...SPOT, detail: 1 }));
  it.each([
    { coarse: true, times: 0 },
    { coarse: false, times: 1 },
  ])('(pointer: coarse) = $coarse decides', async ({ coarse, times }) => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: coarse && query === '(pointer: coarse)', addEventListener() {}, removeEventListener() {} }));
    render(<Page />);
    open();
    bareClick(item());
    await wait(300);
    bareClick(confirm());
    expect(send).toHaveBeenCalledTimes(times);
  });
});

describe('ActionMenu: the guard goes', () => {
  /** What is registered on window and document between two moments, less what was taken off again. */
  function watch() {
    const live: string[] = [];
    const spies = [window, document].flatMap((target) => {
      const add = target.addEventListener.bind(target) as (...args: unknown[]) => void;
      const remove = target.removeEventListener.bind(target) as (...args: unknown[]) => void;
      return [
      vi.spyOn(target, 'addEventListener').mockImplementation(((type: string, ...rest: unknown[]) => {
        live.push(type);
        add(type, ...rest);
      }) as never),
      vi.spyOn(target, 'removeEventListener').mockImplementation(((type: string, ...rest: unknown[]) => {
        const at = live.indexOf(type);
        if (at >= 0) live.splice(at, 1);
        remove(type, ...rest);
      }) as never),
    ]; });
    return { live, stop: () => spies.forEach((spy) => spy.mockRestore()) };
  }
  // The guard of a double press by its count waits for the next press; it is not this one.
  const COUNTED = ['mousedown', 'mouseup', 'click', 'dblclick'];
  const left = (live: string[]) => {
    const rest = [...live];
    for (const type of COUNTED) rest.splice(rest.indexOf(type), 1);
    return rest;
  };

  it('after its time, with nothing left registered', async () => {
    render(<Page />);
    open();
    const { live, stop } = watch();
    tap(item());
    expect(left(live)).toContain('pointerdown');
    await wait(499);
    expect(left(live)).toContain('pointerdown');
    await wait(1);
    expect(left(live)).toEqual([]);
    stop();
  });

  it('after its time and the end of a tap it was swallowing', async () => {
    render(<Page />);
    open();
    const { live, stop } = watch();
    tap(item());
    await wait(400);
    down(confirm());
    await wait(5_000);
    expect(left(live), 'the finger is still down').toContain('click');
    fireEvent.pointerUp(confirm(), { ...SPOT, pointerType: 'touch' });
    await wait(1_000);
    expect(left(live)).toEqual([]);
    stop();
  });

  it('after its time, when the tap it swallowed never became a click', async () => {
    render(<Page />);
    open();
    const { live, stop } = watch();
    tap(item());
    await wait(450);
    down(confirm());
    fireEvent.pointerUp(confirm(), { ...SPOT, pointerType: 'touch' });
    await wait(500);
    expect(left(live)).toEqual([]);
    stop();
  });

  it('for a key, as soon as the tap it swallowed is over', async () => {
    render(<Page />);
    open();
    tap(item());
    await wait(100);
    tap(confirm());
    fireEvent.click(confirm(), { ...SPOT, detail: 0 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    { how: 'to another page of the app', leave: () => document.dispatchEvent(new Event('astro:after-swap')) },
    { how: 'to another site', leave: () => window.dispatchEvent(new Event('pagehide')) },
  ])('when the page is left $how', async ({ leave }) => {
    render(<Page />);
    open();
    tap(item());
    await wait(100);
    leave();
    tap(confirm());
    expect(send).toHaveBeenCalledTimes(1);
  });
});
