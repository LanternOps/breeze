import { configure } from '@testing-library/react';
import { afterAll, beforeAll } from 'vitest';

/** The tests of a file see what a desktop window draws: the table, and not the cards of a phone. jsdom has no widths. */
export function onDesktop(): void {
  let style: HTMLStyleElement;
  beforeAll(() => {
    style = document.head.appendChild(document.createElement('style'));
    style.textContent = '.sm\\:hidden { display: none; }';
    configure({ defaultIgnore: 'script, style, .sm\\:hidden *' });
  });
  afterAll(() => {
    style.remove();
    configure({ defaultIgnore: 'script, style' });
  });
}
