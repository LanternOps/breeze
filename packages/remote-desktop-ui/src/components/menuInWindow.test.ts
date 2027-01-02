import { describe, expect, it, vi } from 'vitest';
import { keepInWindow } from './menuInWindow';

function menuAt(left: number, width: number, top = 100) {
  const menu = document.createElement('div');
  vi.spyOn(menu, 'getBoundingClientRect').mockReturnValue(new DOMRect(left, top, width, 300));
  vi.stubGlobal('innerWidth', 640);
  vi.stubGlobal('innerHeight', 400);
  keepInWindow(menu);
  vi.unstubAllGlobals();
  return menu.style;
}

describe('a menu of the bar', () => {
  it.each([
    ['in the window', 100, 240, '0px'],
    ['over the right edge', 426, 240, '-34px'],
    ['over the left edge', -98, 256, '106px'],
  ])('%s', (_what, left, width, shift) => {
    expect(menuAt(left, width).translate.split(' ')[0]).toBe(shift);
  });

  it('scrolls when it is higher than the room below it', () => {
    const style = menuAt(100, 240, 95);
    expect([style.maxHeight, style.overflowY]).toEqual(['297px', 'auto']);
  });

  it('does nothing when the menu closes', () => {
    expect(() => keepInWindow(null)).not.toThrow();
  });
});
